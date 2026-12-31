#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { stopJobProcess } from "./lib/job-control.mjs";
import { terminateProcessTree, waitForProcessExit } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  forgetBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { isActiveJob, loadState, resolveStateFile, updateState } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
// Claude Code gives SessionEnd hooks 1.5 seconds. A timeout in hooks.json does not raise that for a plugin.
const SESSION_END_BUDGET_ENV = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
const SESSION_END_BUDGET_MS = 1500;
// The timeout in hooks.json.
const HOOK_TIMEOUT_MS = 5000;

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  const line = `export ${name}=${shellEscape(value)}`;
  // SessionStart also fires on resume, clear, and compact.
  const current = fs.existsSync(process.env.CLAUDE_ENV_FILE) ? fs.readFileSync(process.env.CLAUDE_ENV_FILE, "utf8") : "";
  const last = current.split(/\r?\n/).findLast((entry) => entry.startsWith(`export ${name}=`));
  if (last !== line) {
    fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `${line}\n`, "utf8");
  }
}

async function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  const sessionJobs = loadState(workspaceRoot).jobs.filter((job) => job.sessionId === sessionId);
  if (sessionJobs.length === 0) {
    return;
  }

  const removable = new Set();
  await Promise.all(
    sessionJobs.map(async (job) => {
      // Keep the record of a process that could not be stopped, so it can still be found.
      if (!isActiveJob(job) || (await stopJobProcess(job))) {
        removable.add(job.id);
      }
    })
  );

  updateState(workspaceRoot, (state) => {
    state.jobs = state.jobs.filter((job) => !removable.has(job.id));
  });
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

/**
 * Stopping jobs can take longer than the hook may run, so a separate process
 * does it. Usually it is done in time. Otherwise it goes on after the hook has ended.
 */
async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "SessionEndCleanup", cwd, input.session_id || process.env[SESSION_ID_ENV] || ""],
    // The session's directory can already be gone, for example a removed worktree.
    { cwd: os.tmpdir(), detached: true, stdio: "ignore", windowsHide: true }
  );
  const budget = Math.min(Number(process.env[SESSION_END_BUDGET_ENV]) || SESSION_END_BUDGET_MS, HOOK_TIMEOUT_MS);
  let timer;
  await new Promise((resolve, reject) => {
    timer = setTimeout(resolve, Math.max(0, budget - 500));
    child.once("exit", resolve);
    child.once("error", reject);
  }).finally(() => clearTimeout(timer));
  child.unref();
}

async function cleanUpSession(cwd, sessionId) {
  const brokerSession =
    loadBrokerSession(cwd) ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  const brokerEndpoint = brokerSession?.endpoint ?? null;
  const pidFile = brokerSession?.pidFile ?? null;
  const logFile = brokerSession?.logFile ?? null;
  const sessionDir = brokerSession?.sessionDir ?? null;
  const pid = brokerSession?.pid ?? null;

  await cleanupSessionJobs(cwd, sessionId);
  if (!brokerEndpoint) {
    return;
  }

  let outcome = await sendBrokerShutdown(brokerEndpoint);
  if (outcome === "busy") {
    // The broker may not have noticed yet that the job above is gone.
    await new Promise((resolve) => setTimeout(resolve, 300));
    outcome = await sendBrokerShutdown(brokerEndpoint);
  }
  if (outcome === "busy") {
    // Another session is using it. It stops by itself once it is idle.
    return;
  }
  const exited = outcome === "stopped" && pid !== null && (await waitForProcessExit(pid, 1500));
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    // Without an answer the recorded pid may already belong to another program.
    pid: exited || outcome === "unreachable" ? null : pid,
    killProcess: terminateProcessTree
  });
  await forgetBrokerSession(cwd, brokerEndpoint);
}

async function main() {
  if (process.argv[2] === "SessionEndCleanup") {
    await cleanUpSession(process.argv[3], process.argv[4]);
    return;
  }

  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
