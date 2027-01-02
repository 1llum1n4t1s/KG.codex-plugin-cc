import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { bunArguments } from "./bun-args.mjs";
import { removeReclaimLeftovers, retryBusy, tryLock } from "./file-lock.mjs";
import { binaryAvailable, isProcessAlive, runCommandChecked, terminateProcessTree, waitForProcessExit } from "./process.mjs";
import { assertPrivateFallbackRoot, ensureStateDir, resolveStateDir, writeFileAtomic } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = "broker.lock";
const BROKER_START_TIMEOUT_MS = 15000;
const BROKER_REPLY_TIMEOUT_MS = 1500;
const BROKER_LAUNCH_TIMEOUT_MS = 10000;
const BROKER_EXIT_TIMEOUT_MS = 3000;
const PROBE_CLOSE_TIMEOUT_MS = 500;
const UNEMPTIED_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM"]);
const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);

const codexVersions = new Map();

function createBrokerStamp(cwd, env = process.env) {
  const key = `${cwd}\0${env.PATH}`;
  if (!codexVersions.has(key)) {
    codexVersions.set(key, binaryAvailable("codex", ["--version"], { cwd, env }).detail);
  }
  let codexHome = path.resolve(env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  try {
    codexHome = fs.realpathSync.native(codexHome);
  } catch {
  }
  const auth = fs.statSync(path.join(codexHome, "auth.json"), { throwIfNoEntry: false });
  return {
    pluginVersion: JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8")).version ?? null,
    codexVersion: codexVersions.get(key),
    codexHome,
    auth: auth ? { mtimeMs: auth.mtimeMs, size: auth.size } : null
  };
}

export function matchesBrokerStamp(session, cwd, env) {
  return JSON.stringify(session.stamp) === JSON.stringify(createBrokerStamp(cwd, env));
}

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
      let connected = false;
      socket.on("connect", () => {
        connected = true;
        socket.end();
        setTimeout(() => socket.destroy(), PROBE_CLOSE_TIMEOUT_MS).unref();
      });
      socket.resume();
      socket.on("error", () => {});
      socket.on("close", () => resolve(connected));
    });
    if (ready) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * @returns {Promise<"stopped" | "busy" | "unreachable" | "unresponsive">}
 */
export async function sendBrokerShutdown(endpoint) {
  return new Promise((resolve) => {
    let connected = false;
    let reply = "";
    let socket;
    try {
      socket = connectToEndpoint(endpoint);
    } catch {
      resolve("unreachable");
      return;
    }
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

export async function waitForBrokerExit({ pid }) {
  if (Number.isInteger(pid)) {
    await waitForProcessExit(pid, BROKER_EXIT_TIMEOUT_MS);
  }
}

function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const args = bunArguments(scriptPath, "launch", logFile, "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile);
  const { stdout } = runCommandChecked(process.execPath, args, { cwd, env, timeout: BROKER_LAUNCH_TIMEOUT_MS });
  return Number.parseInt(stdout, 10);
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  assertPrivateFallbackRoot();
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

export async function removeOwnBrokerSession(cwd, endpoint) {
  const session = loadBrokerSession(cwd);
  if (session?.endpoint !== endpoint) {
    return;
  }
  teardownBrokerSession({ ...session, endpoint: null, pid: null });
  if (!session.sessionDir || !fs.existsSync(session.sessionDir)) {
    await forgetBrokerSession(cwd, endpoint);
  }
}

export async function forgetBrokerSession(cwd, endpoint) {
  const release = await lockBrokerStart(cwd);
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

export async function ensureBrokerSession(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  if (existing && matchesBrokerStamp(existing, cwd, options.env) && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }
  const release = await lockBrokerStart(cwd);
  if (!release) {
    return null;
  }
  try {
    removeReclaimLeftovers(path.join(resolveStateDir(cwd), BROKER_LOCK_FILE));
    return await startBrokerSession(cwd, options);
  } finally {
    release();
  }
}

async function startBrokerSession(cwd, options) {
  const existing = loadBrokerSession(cwd);
  const stamp = createBrokerStamp(cwd, options.env);
  if (existing && matchesBrokerStamp(existing, cwd, options.env)) {
    if (await isBrokerEndpointReady(existing.endpoint)) {
      return existing;
    }
  } else if (existing) {
    const outcome = await sendBrokerShutdown(existing.endpoint);
    if (outcome === "busy" || outcome === "unresponsive") {
      return null;
    }
    if (outcome === "stopped") {
      await waitForBrokerExit(existing);
    }
  }

  if (existing) {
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
    pid,
    stamp
  };
  saveBrokerSession(cwd, session);
  return session;
}

function removeLeftover(filePath) {
  try {
    retryBusy(() => fs.rmSync(filePath, { force: true }), 1000);
  } catch {
  }
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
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
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      retryBusy(() => fs.rmdirSync(resolvedSessionDir), 500, UNEMPTIED_CODES);
    } catch {
    }
  }
}
