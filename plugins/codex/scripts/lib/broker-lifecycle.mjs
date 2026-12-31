import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { retryBusy, tryLock } from "./file-lock.mjs";
import { isProcessAlive, runCommandChecked, terminateProcessTree } from "./process.mjs";
import { ensureStateDir, resolveStateDir, writeFileAtomic } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = "broker.lock";
const BROKER_START_TIMEOUT_MS = 15000;
const BROKER_REPLY_TIMEOUT_MS = 1500;

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000, isAlive = () => true) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs && isAlive()) {
    const ready = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.on("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (ready) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * Ask the broker to stop.
 * @returns {Promise<"stopped" | "busy" | "unreachable" | "unresponsive">} "busy" means another session is using it.
 */
export async function sendBrokerShutdown(endpoint) {
  return new Promise((resolve) => {
    let connected = false;
    let reply = "";
    const socket = connectToEndpoint(endpoint);
    const finish = (outcome) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("unresponsive"), BROKER_REPLY_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", (chunk) => {
      reply += chunk;
      if (reply.includes("\n")) {
        finish(/^\{"id":1,"error"/.test(reply) ? "busy" : "stopped");
      }
    });
    socket.on("error", () => finish(connected ? "stopped" : "unreachable"));
    socket.on("close", () => finish(connected ? "stopped" : "unreachable"));
  });
}

function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const { stdout } = runCommandChecked(
    process.execPath,
    [scriptPath, "launch", logFile, "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile],
    { cwd, env }
  );
  return Number.parseInt(stdout, 10);
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  ensureStateDir(cwd);
  writeFileAtomic(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`);
}

function clearBrokerSession(cwd) {
  retryBusy(() => fs.rmSync(resolveBrokerStateFile(cwd), { force: true }));
}

/** Remove the record of a stopped broker, unless another command has recorded a new one since. */
export async function forgetBrokerSession(cwd, endpoint) {
  const release = await lockBrokerStart(cwd);
  // Without the lock the old record stays. The next start replaces it.
  if (!release) {
    return;
  }
  try {
    if (loadBrokerSession(cwd)?.endpoint === endpoint) {
      clearBrokerSession(cwd);
    }
  } finally {
    release();
  }
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
  }
}

async function lockBrokerStart(cwd) {
  ensureStateDir(cwd);
  const lockFile = path.join(resolveStateDir(cwd), BROKER_LOCK_FILE);
  const deadline = Date.now() + BROKER_START_TIMEOUT_MS;
  for (;;) {
    const release = tryLock(lockFile, 2 * BROKER_START_TIMEOUT_MS);
    if (release || Date.now() >= deadline) {
      return release;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Returns the shared broker of this workspace, or null when a direct app-server has to be used. */
export async function ensureBrokerSession(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }
  // Two commands that start together must not leave one broker behind without an owner.
  const release = await lockBrokerStart(cwd);
  if (!release) {
    return null;
  }
  try {
    return await startBrokerSession(cwd, options);
  } finally {
    release();
  }
}

async function startBrokerSession(cwd, options) {
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }

  if (existing) {
    // Its endpoint does not answer, so the recorded pid may already belong to another program.
    teardownBrokerSession({
      endpoint: existing.endpoint ?? null,
      pidFile: existing.pidFile ?? null,
      logFile: existing.logFile ?? null,
      sessionDir: existing.sessionDir ?? null
    });
    clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  let pid = null;
  let ready = false;
  try {
    pid = spawnBrokerProcess({
      scriptPath,
      cwd,
      endpoint,
      pidFile,
      logFile,
      env: options.env ?? process.env
    });
    ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? BROKER_START_TIMEOUT_MS, () => isProcessAlive(pid));
  } catch {
    // Fall back to a direct app-server, which reports the actual problem.
  }
  if (!ready) {
    teardownBrokerSession({
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      pid: isProcessAlive(pid) ? pid : null,
      killProcess: options.killProcess ?? terminateProcessTree
    });
    return null;
  }

  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid
  };
  saveBrokerSession(cwd, session);
  return session;
}

function removeLeftover(filePath) {
  try {
    retryBusy(() => fs.rmSync(filePath, { force: true }), 1000);
  } catch {
    // A file that is still in use only leaves an empty session behind.
  }
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  for (const file of [pidFile, logFile]) {
    if (file) {
      removeLeftover(file);
    }
  }

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix" && fs.existsSync(target.path)) {
        fs.unlinkSync(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
