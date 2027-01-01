#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { abortAppServerClients } from "./lib/app-server.mjs";
import { parseArgs, splitLeadingOptions, splitRawArgumentString } from "./lib/args.mjs";
import {
    buildPersistentTaskThreadName,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    interruptAppServerTurn,
    parseStructuredOutput,
    REASONING_EFFORTS,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { createOutputDirectory, resolveOutputDirectory, resolveReferenceImages, saveGeneratedImages } from "./lib/images.mjs";
import { collectAuditContext, collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  isActiveJob,
  setConfig,
  updateJob
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  listCurrentJobs,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst,
  stopJobProcess
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderImagineResult,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult,
  validateReviewResultShape
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const RETIRED_MODELS = new Set(["spark", "gpt-5.3-codex-spark"]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";
const STOP_REVIEW_TITLE = "Codex Stop Gate Review";
const INTERRUPT_TIMEOUT_MS = 10000;

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <effort>] [--language <bcp47>] [focus text]",
      "  node scripts/codex-companion.mjs audit [--wait|--background] [--model <model>] [--effort <effort>] [--language <bcp47>] [--json] [--cwd <dir>] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write] [--resume-last|--resume|--fresh] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [--prompt-file <path> | prompt]",
      "  node scripts/codex-companion.mjs imagine [--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <model>] [--effort <effort>] [--json] [--prompt-file <path> | description]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]",
      "",
      "For task, adversarial-review, audit, and imagine, put the options first. Everything after them is text."
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  if (RETIRED_MODELS.has(normalized.toLowerCase())) {
    throw new Error(
      "GPT-5.3-Codex-Spark was retired on 2026-09-14. Name another model, or leave out --model to use the Codex default."
    );
  }
  return normalized;
}

function normalizeLanguage(language) {
  if (language == null) {
    return null;
  }
  try {
    return Intl.getCanonicalLocales(language)[0];
  } catch {
    throw new Error(`"${language}" is not a language tag. Use a BCP 47 tag such as en or ja.`);
  }
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!REASONING_EFFORTS.includes(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: ${REASONING_EFFORTS.join(", ")}.`
    );
  }
  return normalized;
}

/** Slash commands pass everything they were given as one argument. */
function normalizeArgv(argv, config) {
  if (argv.length !== 1) {
    return argv;
  }
  const [raw] = argv;
  if (!raw || !raw.trim()) {
    return [];
  }
  return config.stopAtFirstPositional ? splitLeadingOptions(raw, config) : splitRawArgumentString(raw);
}

function parseCommandInput(argv, config = {}) {
  const parserConfig = {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  };
  return parseArgs(normalizeArgv(argv, parserConfig), parserConfig);
}

function resolveCommandCwd(options = {}) {
  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Directory not found: ${cwd}`);
  }
  return cwd;
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = { available: true, detail: process.version };
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
  if (!finalReport.ready) {
    process.exitCode = 1;
  }
}

function buildLanguageRule(language) {
  if (!language) {
    return "";
  }
  const name = new Intl.DisplayNames(["en"], { type: "language" }).of(language);
  return `\n\nWrite the summary, titles, bodies, recommendations, and next steps in ${name} (${language}). Keep the verdict, severities, paths, and code unchanged.`;
}

function buildAdversarialReviewPrompt(context, focusText, language) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: `${context.collectionGuidance}${buildLanguageRule(language)}`,
    REVIEW_INPUT: context.content
  });
}

const AUDIT_TARGET = { mode: "repository", label: "entire repository" };
const DEFAULT_AUDIT_FOCUS =
  "Map the architecture and trace the highest-risk execution paths, trust boundaries, failure paths, concurrency, and tests.";

function buildAuditPrompt(context, focusText, language) {
  const template = loadPromptTemplate(ROOT_DIR, "audit");
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || DEFAULT_AUDIT_FOCUS,
    REVIEW_COLLECTION_GUIDANCE: `${context.collectionGuidance}${buildLanguageRule(language)}`,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(`Codex CLI is not installed or is missing required runtime support. Install it with \`npm install -g @openai/codex\`, then rerun \`/codex:setup\`. (${availability.detail})`);
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.title !== STOP_REVIEW_TITLE &&
        !isActiveJob(job)
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJob(snapshot.job) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJob(snapshot.job),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listCurrentJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

/** A completed turn without an answer is of no use to the caller. */
function missingAnswer(text, message) {
  return String(text ?? "").trim() ? null : { status: "completed", code: "noAnswer", message };
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  const isAudit = reviewName === "Audit";
  const target = isAudit
    ? AUDIT_TARGET
    : resolveReviewTarget(request.cwd, { base: request.base, scope: request.scope });
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const failure = result.failure ?? missingAnswer(result.reviewText, "Codex finished without returning a review.");
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      },
      failure
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary, failure }
    );

    return {
      exitStatus: failure ? 1 : 0,
      errorMessage: failure?.message ?? null,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(failure?.message ?? result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = isAudit ? collectAuditContext(request.cwd, target) : collectReviewContext(request.cwd, target);
  const buildPrompt = isAudit ? buildAuditPrompt : buildAdversarialReviewPrompt;
  const prompt = buildPrompt(context, focusText, request.language);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.failure?.message ?? result.stderr
  });
  const unusable = parsed.parsed
    ? validateReviewResultShape(parsed.parsed)
    : parsed.parseError ?? `Codex did not return ${isAudit ? "an audit" : "a review"}.`;
  const failure = result.failure ?? (unusable ? { status: "completed", code: "invalidReview", message: unusable } : null);
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary,
    failure
  };

  return {
    exitStatus: failure ? 1 : 0,
    errorMessage: failure?.message ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary,
      failure: result.failure
    }),
    summary: firstMeaningfulLine(failure?.message ?? parsed.parsed?.summary, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  requireTaskRequest(request.prompt, Boolean(resumeThreadId));

  // Nobody continues a stop-gate review, so do not leave it among the user's threads.
  const persistThread = taskMetadata.title !== STOP_REVIEW_TITLE;
  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread,
    threadName: resumeThreadId || !persistThread ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const changedFiles = result.touchedFiles?.length ? ` Changed files: ${result.touchedFiles.join(", ")}` : "";
  const failure = result.failure ?? missingAnswer(rawOutput, `Codex finished without a final message.${changedFiles}`);
  const rendered = renderTaskResult(
    {
      rawOutput,
      reasoningSummary: result.reasoningSummary
    },
    {
      failure,
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary,
    failure
  };

  return {
    exitStatus: failure ? 1 : 0,
    errorMessage: failure?.message ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(failure?.message ?? rawOutput, `${taskMetadata.title} finished.`),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

/** Why the run is incomplete, or null. Other failed calls do not count, because Codex can repeat them. */
function describeImageFailure(result, savedCount) {
  if (result.failure) {
    return result.failure.message;
  }
  const limit = result.generatedImages.find((item) => item.failure?.type === "usageLimitExceeded")?.failure;
  if (limit) {
    const resetsAt = Number.isFinite(limit.resetsAt) ? ` It resets at ${new Date(limit.resetsAt * 1000).toISOString()}.` : "";
    return `The Codex image generation limit has been reached.${resetsAt}`;
  }
  if (savedCount > 0) {
    return null;
  }
  return ["Codex did not generate an image.", result.finalMessage?.trim()].filter(Boolean).join("\n");
}

async function executeImagine(request) {
  ensureCodexAvailable(request.cwd);
  const references = request.images.length
    ? [
        "The user attached these image files, in this order:",
        ...request.images.map((file) => `- ${JSON.stringify(file)}`),
        "",
        "Edit or follow them as the request says. Pass every path exactly as written in `referenced_image_paths`. If the tool cannot read a path, use `num_last_images_to_include` instead."
      ].join("\n")
    : "";
  const removeEmptyDirectory = createOutputDirectory(request.directory);
  try {
    return await generateImages(request, references);
  } finally {
    removeEmptyDirectory();
  }
}

async function generateImages(request, references) {
  const result = await runAppServerTurn(request.workspaceRoot, {
    prompt: interpolateTemplate(loadPromptTemplate(ROOT_DIR, "imagine"), {
      USER_REQUEST: request.prompt,
      ASPECT_INSTRUCTION: request.aspect ? `Ask the tool for an aspect ratio of ${request.aspect}.` : "",
      REFERENCE_INSTRUCTION: references
    }),
    images: request.images,
    model: request.model,
    effort: request.effort,
    sandbox: "read-only",
    onProgress: request.onProgress
  });

  // An image that is already generated is saved even when the turn fails later, because it used the quota.
  const generated = result.generatedImages.filter((item) => item.status !== "failed");
  const saved = saveGeneratedImages(generated, request.directory);
  const error = saved.error ?? describeImageFailure(result, saved.images.length);
  const payload = {
    status: error ? "failed" : "completed",
    error,
    images: saved.images,
    ...(saved.unsavedPaths.length ? { unsavedPaths: saved.unsavedPaths } : {})
  };
  return {
    exitStatus: error ? 1 : 0,
    errorMessage: error,
    // The thread is not kept, so there is nothing to resume.
    threadId: null,
    turnId: result.turnId,
    payload,
    rendered: renderImagineResult(payload),
    summary: firstMeaningfulLine(error, `Saved ${saved.images.length} image(s).`)
  };
}

const REVIEW_JOB_KINDS = { "Adversarial Review": "adversarial-review", Audit: "audit" };

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: REVIEW_JOB_KINDS[reviewName] ?? "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: STOP_REVIEW_TITLE,
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review" || kind === "audit") {
    return kind;
  }
  if (jobClass === "imagine") {
    return "imagine";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, jobId }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    jobId
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    if (positionals.length > 0) {
      throw new Error("Give the task either as text or with --prompt-file, not both.");
    }
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt?.trim() && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

async function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return child.pid;
}

async function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  // The worker reads this record, so it has to exist first. Until the worker runs, this process stands for it.
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: process.pid,
    pidRecordedAt: nowIso(),
    logFile
  };
  updateJob(job.workspaceRoot, job.id, queuedRecord, { details: { request }, when: () => true });
  try {
    const pid = await spawnDetachedTaskWorker(cwd, job.id);
    updateJob(job.workspaceRoot, job.id, { pid, pidRecordedAt: nowIso() }, { when: (current) => current?.status === "queued" });
  } catch (error) {
    const message = `Could not start the background task: ${error instanceof Error ? error.message : String(error)}`;
    updateJob(
      job.workspaceRoot,
      job.id,
      { status: "failed", phase: "failed", pid: null, completedAt: nowIso(), errorMessage: message },
      { when: isActiveJob }
    );
    throw new Error(message);
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    stopAtFirstPositional: true,
    valueOptions: ["base", "scope", "model", "effort", "language", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const language = normalizeLanguage(options.language);
  if (config.nativeReviewer && (effort || language)) {
    throw new Error("The built-in reviewer does not support --effort or --language. Use `/codex:adversarial-review` instead.");
  }
  const isAudit = config.reviewName === "Audit";
  if (isAudit && (options.base !== undefined || options.scope !== undefined)) {
    throw new Error(
      "An audit always covers the entire repository, so it does not support --base or --scope. To review changes, use `/codex:review` or `/codex:adversarial-review`."
    );
  }
  ensureGitRepository(cwd);
  const target = isAudit ? AUDIT_TARGET : resolveReviewTarget(cwd, { base: options.base, scope: options.scope });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model,
        effort,
        language,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    nativeReviewer: true,
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    stopAtFirstPositional: true,
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  requireTaskRequest(prompt, resumeLast);

  if (options.background) {
    ensureCodexAvailable(cwd);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      jobId: job.id
    });
    const { payload } = await enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleImagine(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    stopAtFirstPositional: true,
    valueOptions: ["model", "effort", "cwd", "prompt-file", "output", "aspect"],
    listOptions: ["image"],
    booleanOptions: ["json"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  if (options.aspect !== undefined && !/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(options.aspect)) {
    throw new Error(`Unsupported aspect ratio "${options.aspect}". Use a form such as 16:9.`);
  }
  const images = resolveReferenceImages(options.image ?? [], cwd);
  const directory = resolveOutputDirectory(options.output, cwd, workspaceRoot);
  const prompt = readTaskPrompt(cwd, options, positionals);
  if (!prompt?.trim()) {
    throw new Error("Describe the image as text, with --prompt-file, or on piped stdin.");
  }

  const job = createCompanionJob({
    prefix: "imagine",
    kind: "imagine",
    title: "Codex Imagine",
    workspaceRoot,
    jobClass: "imagine",
    summary: shorten(prompt)
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeImagine({
        cwd,
        workspaceRoot,
        model,
        effort,
        prompt: prompt.trim(),
        images,
        directory,
        aspect: options.aspect,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listCurrentJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  let timer;
  const noAnswer = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({ attempted: true, interrupted: false, detail: "no answer" });
      // An open connection would keep this command waiting too.
      abortAppServerClients(new Error("Codex did not answer the interrupt request."));
    }, INTERRUPT_TIMEOUT_MS);
  });
  // A timer that is left running would keep this command from ending.
  const interrupt = await Promise.race([interruptAppServerTurn(cwd, { threadId, turnId }), noAnswer]).finally(() =>
    clearTimeout(timer)
  );
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  if (!(await stopJobProcess(job))) {
    throw new Error(`Could not stop ${job.id}. Its process ${job.pid} is still running.`);
  }

  const completedAt = nowIso();
  const patch = {
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };
  // The job reports a failure by itself when its turn is interrupted, but an answer that arrived in time is kept.
  const cancelled = updateJob(workspaceRoot, job.id, patch, {
    details: { cancelledAt: completedAt },
    when: (current) => Boolean(current) && current.status !== "completed"
  });
  if (!cancelled) {
    throw new Error(`${job.id} finished before it could be cancelled. See /codex:result ${job.id}.`);
  }
  appendLogLine(job.logFile, "Cancelled by user.");
  const nextJob = { ...job, ...patch };

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

/** Stop Codex before this process ends, so an interrupted run does not keep using the quota. */
function stopOnSignals() {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      const running = abortAppServerClients(new Error(`Codex was stopped by ${signal}.`));
      if (stopping || running === 0) {
        process.exit(1);
      }
      stopping = true;
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 8000).unref();
    });
  }
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  const wantsHelp = argv.length === 1 && ["--help", "-h"].includes(argv[0].trim());
  if (!subcommand || ["help", "--help", "-h"].includes(subcommand) || wantsHelp) {
    printUsage();
    return;
  }
  stopOnSignals();

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "audit":
      await handleReviewCommand(argv, {
        reviewName: "Audit"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "imagine":
      await handleImagine(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
