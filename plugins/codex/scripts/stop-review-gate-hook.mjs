#!/usr/bin/env bun

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { bunArguments } from "./lib/bun-args.mjs";
import { getCodexAvailability } from "./lib/codex.mjs";
import { t } from "./lib/i18n.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { PLUGIN_DATA_ENV, readReviewGate } from "./lib/state.mjs";
import { filterJobsForCurrentSession, listCurrentJobs, sortJobsNewestFirst } from "./lib/job-control.mjs";
import { STOP_REVIEW_ENV } from "./lib/text.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 14 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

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

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function buildStopReviewPrompt(input = {}) {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const tag = `claude_response_${randomBytes(8).toString("hex")}`;
  const claudeResponseBlock = lastAssistantMessage
    ? ["Previous Claude response:", `<${tag}>`, lastAssistantMessage, `</${tag}>`].join("\n")
    : "";
  return interpolateTemplate(template, {
    CLAUDE_RESPONSE_BLOCK: claudeResponseBlock
  });
}

function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  return t("stop.not_set_up", { detail: availability.detail });
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return { block: false, reason: t("stop.empty") };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { block: false, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return { block: true, reason: t("stop.issues", { reason }) };
  }

  return { block: false, reason: t("stop.unexpected") };
}

function readFailureMessage(stdout) {
  try {
    return JSON.parse(stdout)?.failure?.message ?? null;
  } catch {
    return null;
  }
}

function runStopReview(cwd, input = {}) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const childEnv = {
    ...process.env,
    [STOP_REVIEW_ENV]: "1",
    ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {})
  };
  const result = spawnSync(process.execPath, bunArguments(scriptPath, "task", "--json"), {
    cwd,
    env: childEnv,
    encoding: "utf8",
    input: prompt,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    timeout: STOP_REVIEW_TIMEOUT_MS
  });

  if (/** @type {NodeJS.ErrnoException | undefined} */ (result.error)?.code === "ETIMEDOUT") {
    return { block: false, reason: t("stop.timeout", { minutes: STOP_REVIEW_TIMEOUT_MS / 60000 }) };
  }

  if (result.status !== 0) {
    const detail = readFailureMessage(result.stdout) ?? String(result.stderr || result.error?.message || "").trim();
    return { block: false, reason: detail ? t("stop.failed_detail", { detail }) : t("stop.failed") };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return { block: false, reason: t("stop.invalid_json") };
  }
}

function main() {
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const gate = readReviewGate(workspaceRoot);

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listCurrentJobs(workspaceRoot), { sessionId: input.session_id }));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? t("stop.still_running", { id: runningJob.id })
    : null;

  if (gate.enabled !== true) {
    logNote(gate.problem);
    logNote(runningTaskNote);
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    emitDecision({ systemMessage: setupNote });
    logNote(setupNote);
    logNote(runningTaskNote);
    return;
  }

  const review = runStopReview(cwd, input);
  if (review.block) {
    emitDecision({
      decision: "block",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }
  if (review.reason) {
    emitDecision({ systemMessage: review.reason });
  }

  logNote(runningTaskNote);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
