#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_EXITED_METHOD, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { JsonlFramer } from "./lib/jsonl.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 8000;

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

/**
 * Start "serve" from a short-lived process and print its pid. The broker is then
 * not a child of the command that needed it, so stopping that command's process
 * tree on Windows does not take the shared broker down with it.
 */
function launch(argv, logFile) {
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve", ...argv], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true
  });
  child.once("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
  child.once("spawn", () => process.stdout.write(`${child.pid}\n`));
  child.unref();
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand === "launch") {
    const [logFile, ...serveArgv] = argv;
    launch(serveArgv, logFile);
    return;
  }
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  let activeStreamTurn = null;
  let lastCompletedTurnId = null;
  let idleTimer = null;
  let shuttingDown = false;
  const sockets = new Set();

  function interruptTurn(turn) {
    if (turn?.threadId && turn.turnId) {
      appClient.request("turn/interrupt", turn).catch(() => {});
    }
  }

  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    if (activeStreamSocket === socket) {
      // Nobody is left to receive the result, so do not let the turn keep using the quota.
      interruptTurn(activeStreamTurn);
      activeStreamSocket = null;
      activeStreamThreadIds = null;
      activeStreamTurn = null;
    }
  }

  function scheduleIdleShutdown() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (sockets.size === 0) {
        void stop(0);
      }
    }, IDLE_TIMEOUT_MS);
  }

  function routeNotification(message) {
    if (message.method === "turn/completed") {
      lastCompletedTurnId = message.params?.turn?.id ?? null;
    }
    const target = activeRequestSocket ?? activeStreamSocket;
    if (!target) {
      return;
    }
    send(target, message);
    if (message.method === "turn/completed" && activeStreamSocket === target) {
      const threadId = message.params?.threadId ?? null;
      if (!threadId || !activeStreamThreadIds || activeStreamThreadIds.has(threadId)) {
        activeStreamSocket = null;
        activeStreamThreadIds = null;
        activeStreamTurn = null;
        if (activeRequestSocket === target) {
          activeRequestSocket = null;
        }
      }
    }
  }

  async function shutdown() {
    // Accept nobody else first: a new client would only lose its connection.
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) {
      socket.end();
      setTimeout(() => socket.destroy(), 500).unref();
    }
    await appClient.close().catch(() => {});
    await closed;
    if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
      fs.unlinkSync(listenTarget.path);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  }

  async function stop(exitCode) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    setTimeout(() => process.exit(exitCode), SHUTDOWN_TIMEOUT_MS);
    await shutdown();
    process.exit(exitCode);
  }

  appClient.setNotificationHandler(routeNotification);
  void appClient.exitPromise.then(() => {
    if (shuttingDown) {
      return;
    }
    const message = appClient.exitError?.message ?? "codex app-server stopped.";
    process.stderr.write(`${message}\n`);
    for (const socket of sockets) {
      send(socket, { method: BROKER_EXITED_METHOD, params: { message } });
    }
    void stop(1);
  });

  const server = net.createServer((socket) => {
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    clearTimeout(idleTimer);
    socket.setEncoding("utf8");
    const lines = [];
    const framer = new JsonlFramer((line) => lines.push(line));

    socket.on("data", async (chunk) => {
      framer.push(chunk);
      while (lines.length > 0) {
        const line = lines.shift();

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            id: message.id,
            result: {
              userAgent: "codex-companion-broker"
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          if (sockets.size > 1) {
            // Another session is connected. It can be between two requests of the same run.
            send(socket, { id: message.id, error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.") });
            continue;
          }
          send(socket, { id: message.id, result: {} });
          await stop(0);
          return;
        }

        if (message.id === undefined) {
          continue;
        }

        const allowInterruptDuringActiveStream =
          isInterruptRequest(message) && activeStreamSocket && activeStreamSocket !== socket && !activeRequestSocket;

        if (
          ((activeRequestSocket && activeRequestSocket !== socket) || (activeStreamSocket && activeStreamSocket !== socket)) &&
          !allowInterruptDuringActiveStream
        ) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
          });
          continue;
        }

        if (allowInterruptDuringActiveStream) {
          try {
            const result = await appClient.request(message.method, message.params ?? {});
            send(socket, { id: message.id, result });
          } catch (error) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
            });
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        activeRequestSocket = socket;

        try {
          // Some methods reject params, so do not add any.
          const result = await appClient.request(message.method, message.params);
          send(socket, { id: message.id, result });
          const turnId = result?.turn?.id ?? null;
          if (isStreaming && (turnId === null || turnId !== lastCompletedTurnId)) {
            const turn = { threadId: result?.reviewThreadId ?? message.params?.threadId ?? null, turnId };
            if (socket.destroyed) {
              interruptTurn(turn);
            } else {
              activeStreamSocket = socket;
              activeStreamThreadIds = buildStreamThreadIds(message.method, message.params ?? {}, result);
              activeStreamTurn = turn;
            }
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
        } catch (error) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
          if (activeStreamSocket === socket && !isStreaming) {
            activeStreamSocket = null;
          }
        }
      }
    });

    // "close" always follows "error".
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      if (sockets.size === 0) {
        scheduleIdleShutdown();
      }
    });
  });

  process.on("SIGTERM", () => void stop(0));
  process.on("SIGINT", () => void stop(0));

  server.on("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    void stop(1);
  });
  server.listen(listenTarget.path);
  scheduleIdleShutdown();
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
