/**
 * @typedef {Error & { data?: unknown, rpcCode?: number }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { resolveSpawn } from "./executable.mjs";
import { JsonlFramer } from "./jsonl.mjs";
import { terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;
export const BROKER_EXITED_METHOD = "broker/exited";
/** Set to "1" to start a separate app-server for this command instead of sharing one. */
export const DIRECT_ENV = "CODEX_COMPANION_DIRECT";

const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const EXIT_GRACE_MS = 1000;
const CLOSE_GRACE_MS = 500;
const KILL_GRACE_MS = 3000;

/** @type {Set<AppServerClientBase>} */
const activeClients = new Set();
/** @type {Error | null} */
let abortError = null;

/** Fail every running request, stop the app-servers this process started, and refuse new ones. */
export function abortAppServerClients(error) {
  abortError = error;
  const count = activeClients.size;
  for (const client of activeClients) {
    client.abort(error);
  }
  return count;
}

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.turnRequested = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.framer = new JsonlFramer((line) => this.handleLine(line));
    this.transport = "unknown";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params) {
    if (this.closed || this.exitResolved) {
      return Promise.reject(this.exitError ?? new Error("The connection to codex app-server is closed."));
    }

    if (method === "turn/start" || method === "review/start") {
      this.turnRequested = true;
    }
    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server did not answer ${method} within ${REQUEST_TIMEOUT_MS / 1000} seconds.`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        method,
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.sendMessage({ id, method, params });
    });
  }

  notify(method, params = {}) {
    if (this.closed || this.exitResolved) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.framer.push(chunk);
  }

  abort(error) {
    this.handleExit(error);
  }

  handleLine(line) {
    if (this.exitResolved || !line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;
    activeClients.delete(this);

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
  }

  async initialize() {
    const target = resolveSpawn("codex", ["app-server"], { env: this.options.env });
    this.proc = spawn(target.file, target.args, {
      ...target.options,
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    const finish = (code, signal) => {
      const stderr = this.stderr.trim();
      const detail = this.closed
        ? null
        : createProtocolError(
            `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
          );
      this.handleExit(detail);
    };
    // "close" comes after the last output has been read. It can be missing when a leftover child keeps the pipes open.
    this.proc.on("close", finish);
    this.proc.on("exit", (code, signal) => {
      setTimeout(() => finish(code, signal), EXIT_GRACE_MS).unref?.();
    });

    // A write to a process that has just stopped is reported through its exit.
    this.proc.stdin.on("error", (error) => {
      setTimeout(() => this.handleExit(error), EXIT_GRACE_MS).unref?.();
    });

    this.proc.stdout.on("data", (chunk) => {
      this.handleChunk(chunk);
    });

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;
    await this.stopProcess(CLOSE_GRACE_MS);
    this.handleExit(null);
  }

  abort(error) {
    super.abort(error);
    void this.stopProcess(0);
  }

  isRunning() {
    return Boolean(this.proc?.pid) && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  /** Close stdin, then escalate until the process is gone. */
  async stopProcess(graceMs) {
    try {
      await this.escalate(graceMs);
    } finally {
      // A leftover child can keep these pipes open and stop this process from exiting.
      this.proc?.stdout?.destroy();
      this.proc?.stderr?.destroy();
    }
  }

  async escalate(graceMs) {
    if (!this.isRunning()) {
      return;
    }
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));
    const waitFor = (ms) => {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      });
      return Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
    };

    this.proc.stdin.end();
    if (graceMs > 0) {
      await waitFor(graceMs);
    }
    if (this.isRunning()) {
      if (process.platform === "win32") {
        try {
          // The direct child can be a wrapper, so stop the whole tree.
          terminateProcessTree(this.proc.pid);
        } catch {
          // Best effort during shutdown.
        }
      } else {
        this.proc.kill("SIGTERM");
      }
      await waitFor(KILL_GRACE_MS);
    }
    if (this.isRunning()) {
      this.proc.kill("SIGKILL");
      await waitFor(KILL_GRACE_MS);
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    await new Promise((resolve, reject) => {
      const target = parseBrokerEndpoint(this.endpoint);
      this.socket = net.createConnection({ path: target.path });
      this.socket.setEncoding("utf8");
      this.socket.on("connect", resolve);
      this.socket.on("data", (chunk) => {
        this.handleChunk(chunk);
      });
      this.socket.on("error", (error) => {
        if (!this.exitResolved) {
          reject(error);
        }
        this.handleExit(error);
      });
      this.socket.on("close", () => {
        this.handleExit(this.closed ? null : new Error("The shared Codex runtime closed the connection."));
      });
    });

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;
    if (this.socket) {
      this.socket.end();
      setTimeout(() => this.socket.destroy(), KILL_GRACE_MS).unref();
    }
    await this.exitPromise;
  }

  abort(error) {
    super.abort(error);
    // The broker interrupts the running turn when its client disconnects.
    this.socket?.destroy();
  }

  handleLine(line) {
    if (line.includes(BROKER_EXITED_METHOD)) {
      try {
        const message = JSON.parse(line);
        if (message.method === BROKER_EXITED_METHOD) {
          this.handleExit(createProtocolError(message.params?.message ?? "The shared Codex runtime stopped."));
          return;
        }
      } catch {
        // Handled as a normal line below.
      }
    }
    super.handleLine(line);
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    let brokerEndpoint = null;
    if (!options.disableBroker && process.env[DIRECT_ENV] !== "1") {
      brokerEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      if (!brokerEndpoint && options.reuseExistingBroker) {
        brokerEndpoint = loadBrokerSession(cwd)?.endpoint ?? null;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        const brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
      }
    }
    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint })
      : new SpawnedCodexAppServerClient(cwd, options);
    if (abortError) {
      throw abortError;
    }
    activeClients.add(client);
    try {
      await client.initialize();
    } catch (error) {
      await client.close().catch(() => {});
      client.handleExit(null);
      if (brokerEndpoint) {
        error.sharedRuntimeLost = true;
      }
      throw error;
    }
    return client;
  }
}
