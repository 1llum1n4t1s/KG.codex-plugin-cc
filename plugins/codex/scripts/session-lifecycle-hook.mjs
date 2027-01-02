#!/usr/bin/env bun

import fs from "node:fs";
import os from "node:os";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { stopAndCommit } from "./lib/job-control.mjs";
import { bunArguments } from "./lib/bun-args.mjs";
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
import { listSessionJobs, PLUGIN_DATA_ENV, removeListedJobs } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const SESSION_END_BUDGET_ENV = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
const SESSION_END_BUDGET_MS = 1500;
const HOOK_TIMEOUT_MS = 5000;

if (process.env.CLAUDE_PLUGIN_DATA) {
  process.env[PLUGIN_DATA_ENV] = process.env.CLAUDE_PLUGIN_DATA;
}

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
  const current = fs.existsSync(process.env.CLAUDE_ENV_FILE) ? fs.readFileSync(process.env.CLAUDE_ENV_FILE, "utf8") : "";
  const last = current.split(/\r?\n/).findLast((entry) => entry.startsWith(`export ${name}=`));
  if (last !== line) {
    fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `${line}\n`, "utf8");
  }
}

async function cleanupSessionJobs(sessionId) {
  if (!sessionId) {
    return;
  }

  await Promise.all(
    listSessionJobs(sessionId).flatMap(({ stateDir, jobs }) =>
      jobs.map((job) =>
        stopAndCommit(job, {
          reload: () =>
            listSessionJobs(sessionId)
              .find((list) => list.stateDir === stateDir)
              ?.jobs.find((item) => item.id === job.id),
          commit: (matches) => {
            const left = removeListedJobs(stateDir, (listed) => listed.id === job.id && matches(listed));
            return !left?.some((listed) => listed.id === job.id);
          }
        })
      )
    )
  );
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env.CLAUDE_PLUGIN_DATA);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const args = bunArguments(fileURLToPath(import.meta.url), "SessionEndCleanup", cwd, input.session_id || process.env[SESSION_ID_ENV] || "");
  const budget = Math.min(Number(process.env[SESSION_END_BUDGET_ENV]) || SESSION_END_BUDGET_MS, HOOK_TIMEOUT_MS);
  const child = spawn(process.execPath, args, { cwd: os.tmpdir(), detached: true, stdio: "ignore", windowsHide: true });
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

  await cleanupSessionJobs(sessionId);
  if (!brokerEndpoint) {
    return;
  }

  let outcome = await sendBrokerShutdown(brokerEndpoint);
  if (outcome === "busy") {
    await new Promise((resolve) => setTimeout(resolve, 300));
    outcome = await sendBrokerShutdown(brokerEndpoint);
  }
  if (outcome === "busy") {
    return;
  }
  const exited = outcome === "stopped" && pid !== null && (await waitForProcessExit(pid, 1500));
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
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
