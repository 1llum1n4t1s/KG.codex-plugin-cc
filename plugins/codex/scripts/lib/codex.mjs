/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   fileChanges: ThreadItem[],
 *   inferenceToken: number,
 *   readThreadStatus: (() => Promise<string | null>) | null,
 *   generatedImages: any[],
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient, DIRECT_ENV } from "./app-server.mjs";
import { loadBrokerSession, sendBrokerShutdown, forgetBrokerSession, teardownBrokerSession, waitForBrokerExit } from "./broker-lifecycle.mjs";
import { detectLanguage, t } from "./i18n.mjs";
import { binaryAvailable, isProcessAlive } from "./process.mjs";
import { shorten } from "./text.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;
const ACCOUNT_DETAILS_TIMEOUT_MS = 10 * 1000;
const MAX_MODEL_PAGES = 20;
const NO_PLAN_USAGE = { available: false, text: null };
const NO_ACCOUNT_DETAILS = { availableModels: [], defaultModel: null, planUsage: NO_PLAN_USAGE };
const INFERENCE_DELAY_MS = 250;
const INFERENCE_RECHECK_MS = 1500;
const UNSUBSCRIBE_TIMEOUT_MS = 5000;

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt, images = []) {
  return [
    { type: "text", text: prompt, text_elements: [] },
    ...images.map((file) => /** @type {UserInput} */ ({ type: "localImage", path: file }))
  ];
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${item.changes.length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "imageGeneration":
      return { message: "Generating an image.", phase: "running" };
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "imageGeneration":
      return { message: `Image generation ${item.status}.`, phase: "running" };
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    fileChanges: [],
    inferenceToken: 0,
    readThreadStatus: options.readThreadStatus ?? null,
    generatedImages: [],
    onProgress: options.onProgress ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      ...(state.error ? { status: "failed", error: state.error } : { status: "completed" })
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

function canInferCompletion(state) {
  return (
    !state.completed &&
    !state.finalTurn &&
    state.finalAnswerSeen &&
    state.pendingCollaborations.size === 0 &&
    state.activeSubagentTurns.size === 0
  );
}

function scheduleInferredCompletion(state, delayMs = INFERENCE_DELAY_MS) {
  if (!canInferCompletion(state)) {
    return;
  }

  clearCompletionTimer(state);
  const token = ++state.inferenceToken;
  state.completionTimer = setTimeout(async () => {
    state.completionTimer = null;
    if (!canInferCompletion(state)) {
      return;
    }
    const status = (await state.readThreadStatus?.()) ?? null;
    if (token !== state.inferenceToken || !canInferCompletion(state)) {
      return;
    }
    if (status === "active") {
      scheduleInferredCompletion(state, INFERENCE_RECHECK_MS);
      return;
    }
    if (status === "systemError") {
      state.error ??= {};
    }
    completeTurn(state, null, { inferred: true });
  }, delayMs);
  state.completionTimer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  if (message.method === "turn/started" && messageThreadId !== state.threadId) {
    return true;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    if (item.text) {
      if (!threadId || threadId === state.threadId) {
        state.lastAgentMessage = item.text;
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "imageGeneration" && lifecycle === "completed") {
    state.generatedImages.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null
            }
          : {}
      );
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error": {
      const text = message.params.error?.message ?? "unknown error";
      if (message.params.willRetry) {
        emitProgress(state.onProgress, `Codex is retrying after an error: ${text}`);
        break;
      }
      if ((message.params.threadId ?? state.threadId) !== state.threadId) {
        emitProgress(state.onProgress, `Subagent error: ${text}`);
        break;
      }
      state.error = message.params.error ?? { message: text };
      emitProgress(state.onProgress, `Codex error: ${text}`, "failed");
      break;
    }
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

async function readThreadStatus(client, threadId) {
  try {
    const response = await client.request("thread/read", { threadId, includeTurns: false });
    return response.thread?.status?.type ?? null;
  } catch {
    return client.exitResolved ? "active" : null;
  }
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, {
    ...options,
    readThreadStatus: () => readThreadStatus(client, state.threadId)
  });
  const previousHandler = client.notificationHandler;

  client.setNotificationHandler((message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }

    if (!belongsToTurn(state, message)) {
        if (previousHandler) {
          previousHandler(message);
        }
        return;
    }

    applyTurnNotification(state, message);
  });

  try {
    const response = await startRequest();
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
    }
    for (const message of state.bufferedNotifications) {
      if (belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        if (previousHandler) {
          previousHandler(message);
        }
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    void client.exitPromise.then(() => {
      const error = { message: client.exitError?.message ?? t("diag.stopped_early") };
      completeTurn(state, { ...state.finalTurn, id: state.turnId, status: "failed", error });
    });

    return await state.completion;
  } finally {
    clearCompletionTimer(state);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

function isSharedRuntimeUnavailable(error) {
  return error?.rpcCode === BROKER_BUSY_RPC_CODE || error?.sharedRuntimeLost === true;
}

async function withAppServer(cwd, fn) {
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const lost = client?.transport === "broker" && client.exitResolved && !client.turnRequested;
    const shouldRetryDirect = lost || isSharedRuntimeUnavailable(error);

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function withDirectAppServer(cwd, fn) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function comparablePath(filePath) {
  return process.platform === "win32" ? path.win32.normalize(filePath.replace(/^\\\\\?\\/, "")).toLowerCase() : filePath;
}

function importedThreadIdForSource(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  const canonicalSource = fs.realpathSync(sourcePath);
  const expectedPath = comparablePath(canonicalSource);
  const contentSha256 = sourceContentSha256(canonicalSource);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const match = records
    .filter(
      (record) =>
        typeof record?.source_path === "string" &&
        comparablePath(record.source_path) === expectedPath &&
        record?.content_sha256 === contentSha256 &&
        typeof record?.imported_thread_id === "string"
    )
    .at(-1);
  return match?.imported_thread_id ?? null;
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

async function requestExternalAgentSessionImport(client, params) {
  const previousHandler = client.notificationHandler;
  let timeout = null;
  let resolveCompleted;
  let rejectCompleted;
  const completed = new Promise((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  void completed.catch(() => {});

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      resolveCompleted();
      return;
    }
    previousHandler?.(message);
  });
  timeout = setTimeout(() => {
    rejectCompleted(new Error(t("transfer.timeout")));
  }, EXTERNAL_AGENT_IMPORT_TIMEOUT_MS);

  try {
    await client.request("externalAgentConfig/import", params);
    void client.exitPromise.then(() =>
      rejectCompleted(client.exitError ?? new Error(t("transfer.stopped")))
    );
    await completed;
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function unsubscribeThreads(client, threadIds) {
  for (const threadId of threadIds) {
    await withTimeout(client.request("thread/unsubscribe", { threadId }), UNSUBSCRIBE_TIMEOUT_MS).catch(() => {});
  }
}

async function stopUnstampedBroker(cwd) {
  const session = loadBrokerSession(cwd);
  if (!session?.endpoint || session.stamp) {
    return;
  }
  if ((await sendBrokerShutdown(session.endpoint)) === "stopped") {
    await waitForBrokerExit(session);
    const { pidFile, logFile, sessionDir } = session;
    teardownBrokerSession({ pidFile, logFile, sessionDir });
    await forgetBrokerSession(cwd, session.endpoint);
  }
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const ERROR_HINTS = new Map([
  ["usageLimitExceeded", () => t("diag.usage_limit")],
  ["unauthorized", () => t("diag.unauthorized")],
  ["contextWindowExceeded", () => t("diag.context_window")]
]);

function buildTurnFailure(turnState, stderr) {
  const status = turnState.finalTurn?.status ?? "unknown";
  if (status === "completed") {
    return null;
  }
  const error = turnState.finalTurn?.error ?? turnState.error;
  const info = error?.codexErrorInfo;
  const code = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] ?? null : null;
  const message =
    error?.message ||
    (status === "interrupted" ? t("diag.interrupted") : stderr || t("diag.ended", { status }));
  const details = [error?.additionalDetails, ERROR_HINTS.get(code)?.()].filter(
    (text) => typeof text === "string" && text.trim() && !message.includes(text)
  );
  return { status, code, message: [message, ...details].join("\n") };
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return t("auth.active_provider");
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? t("auth.chatgpt_account", { account: email }) : t("auth.chatgpt"),
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: t("auth.api_key"),
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: t("auth.provider_ready", { provider: providerLabel }),
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: t("auth.provider_login", { provider: providerLabel }),
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function listModels(client) {
  const models = [];
  let cursor = null;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const response = await client.request("model/list", { cursor, includeHidden: false });
    models.push(...response.data.filter((model) => !model.hidden));
    cursor = response.nextCursor ?? null;
    if (!cursor) {
      break;
    }
  }
  return models;
}

function formatWindowDuration(minutes) {
  const [value, unit] =
    minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return new Intl.NumberFormat(detectLanguage(), { style: "unit", unit, unitDisplay: "long" }).format(value);
}

function withResetTime(text, resetsAt) {
  if (!Number.isFinite(resetsAt)) {
    return text;
  }
  const time = new Date(resetsAt * 1000).toLocaleString(detectLanguage(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  });
  return `${text} (${t("usage.resets", { time })})`;
}

/** @param {import("./app-server-protocol").RateLimitSnapshot} limits */
function describeRateLimits(limits) {
  const lines = [];
  for (const window of [limits.primary, limits.secondary]) {
    if (!Number.isFinite(window?.usedPercent)) {
      continue;
    }
    const percent = Math.min(100, Math.max(0, Math.round(100 - window.usedPercent)));
    const text =
      window.windowDurationMins > 0
        ? t("usage.window", { duration: formatWindowDuration(window.windowDurationMins), percent })
        : t("usage.window_unknown", { percent });
    lines.push(withResetTime(text, window.resetsAt));
  }
  const spend = limits.individualLimit;
  if (spend) {
    const values = { used: spend.used, limit: spend.limit, unit: spend.unit ?? "credit", percent: spend.remainingPercent };
    lines.push(
      spend.limit === "unlimited" ? t("usage.spend_unlimited", values) : withResetTime(t("usage.spend", values), spend.resetsAt)
    );
  }
  if (limits.credits?.unlimited) {
    lines.push(t("usage.credits_unlimited"));
  } else if (limits.credits?.hasCredits && limits.credits.balance) {
    lines.push(t("usage.credits", { balance: limits.credits.balance }));
  }
  return lines;
}

async function readPlanUsage(client) {
  const response = await client.request("account/rateLimits/read", undefined);
  const main = response.rateLimits;
  const others = Object.entries(response.rateLimitsByLimitId ?? {})
    .filter(([id, limits]) => limits && id !== (main.limitId ?? "codex"))
    .sort(([left], [right]) => left.localeCompare(right));
  const text = [
    ...describeRateLimits(main),
    ...others.flatMap(([id, limits]) => describeRateLimits(limits).map((line) => `${limits.limitName || id}: ${line}`))
  ].join("\n");
  return text ? { available: true, text } : NO_PLAN_USAGE;
}

async function readAccountDetails(client, configResponse, timeoutMs) {
  const [models, planUsage] = await Promise.all([
    withTimeout(listModels(client), timeoutMs).catch(() => []),
    withTimeout(readPlanUsage(client), timeoutMs).catch(() => NO_PLAN_USAGE)
  ]);
  const nameOf = (model) => model?.model || model?.id;
  return {
    availableModels: models.map(nameOf).filter(Boolean),
    defaultModel: configResponse?.config?.model || nameOf(models.find((model) => model.isDefault)) || null,
    planUsage
  };
}

async function readCodexAccountStatus(cwd, options) {
  const client = await CodexAppServerClient.connect(cwd, options);
  try {
    const accountResponse = await client.request("account/read", { refreshToken: false });
    const configResponse = await client.request("config/read", {
      includeLayers: false,
      cwd
    });

    return {
      transport: client.transport,
      auth: buildAppServerAuthStatus(accountResponse, configResponse),
      ...(await readAccountDetails(client, configResponse, options.timeoutMs ?? ACCOUNT_DETAILS_TIMEOUT_MS))
    };
  } catch (error) {
    if (client.transport === "broker" && client.exitResolved) {
      error.sharedRuntimeLost = true;
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}


const availability = new Map();

export function getCodexAvailability(cwd) {
  const key = `${cwd}\0${process.env.PATH}`;
  if (!availability.has(key)) {
    availability.set(key, checkCodexAvailability(cwd));
  }
  return availability.get(key);
}

function checkCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: t("runtime.unavailable", { version: versionStatus.detail, detail: appServerStatus.detail })
    };
  }

  return {
    available: true,
    detail: t("runtime.available", { version: versionStatus.detail })
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const direct = env?.[DIRECT_ENV] === "1";
  const session = direct || env?.[BROKER_ENDPOINT_ENV] ? null : loadBrokerSession(cwd);
  const recorded = session && (session.pid == null || isProcessAlive(session.pid)) ? session.endpoint : null;
  const endpoint = direct ? null : env?.[BROKER_ENDPOINT_ENV] ?? recorded ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: t("runtime.shared"),
      detail: t("runtime.shared_detail"),
      endpoint
    };
  }

  return {
    mode: "direct",
    label: t("runtime.direct"),
    detail: direct
      ? t("runtime.direct_detail")
      : t("runtime.idle_detail"),
    endpoint: null
  };
}

export async function getCodexAccountStatus(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      auth: {
        available: false,
        loggedIn: false,
        detail: availability.detail,
        source: "availability",
        authMethod: null,
        verified: null,
        requiresOpenaiAuth: null,
        provider: null
      },
      ...NO_ACCOUNT_DETAILS
    };
  }

  try {
    let status = null;
    try {
      status = await readCodexAccountStatus(cwd, { ...options, reuseExistingBroker: true, matchBrokerStamp: true });
    } catch (error) {
      if (!isSharedRuntimeUnavailable(error)) {
        throw error;
      }
    }
    if (!status || (status.transport === "broker" && !status.auth.loggedIn)) {
      status = await readCodexAccountStatus(cwd, { ...options, disableBroker: true });
    }
    const { transport, ...report } = status;
    return report;
  } catch (error) {
    return {
      auth: buildAuthStatus({
        loggedIn: false,
        detail: error instanceof Error ? error.message : String(error),
        source: "app-server"
      }),
      ...NO_ACCOUNT_DETAILS
    };
  }
}

export async function interruptAppServerTurn(cwd, { threadId, turnId, transport = null }) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  if (transport === "direct" || getSessionRuntimeStatus(process.env, cwd).mode !== "shared") {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "no shared Codex runtime is active"
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { reuseExistingBroker: true });
    await client.request("turn/interrupt", { threadId, turnId });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Interrupted ${turnId} on ${threadId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(t("cli.codex_missing"));
  }

  return withAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
    const thread = await startThread(client, cwd, {
      model: options.model,
      sandbox: "read-only",
      ephemeral: true,
      threadName: options.threadName
    });
    const sourceThreadId = thread.thread.id;
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId,
      transport: client.transport
    });
    const delivery = options.delivery ?? "inline";

    const turnState = await captureTurn(
      client,
      sourceThreadId,
      () =>
        client.request("review/start", {
          threadId: sourceThreadId,
          delivery,
          target: options.target
        }),
      {
        onProgress: options.onProgress,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    await unsubscribeThreads(client, new Set([sourceThreadId, turnState.threadId]));

    return {
      status: buildResultStatus(turnState),
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      failure: buildTurnFailure(turnState, cleanCodexStderr(client.stderr)),
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function importExternalAgentSession(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(t("cli.codex_missing"));
  }
  if (!options.sourcePath) {
    throw new Error(t("transfer.no_transcript"));
  }

  return withDirectAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Importing Claude session into Codex.", "transferring");
    try {
      await requestExternalAgentSessionImport(client, externalAgentSessionMigration(options.sourcePath, cwd));
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          t("transfer.unsupported"),
          { cause: error }
        );
      }
      throw error;
    }
    const threadId = importedThreadIdForSource(options.sourcePath);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `${t("transfer.not_recorded")}${stderr ? `\n${stderr}` : ` ${t("transfer.check_logs")}`}`
      );
    }
    emitProgress(options.onProgress, `Claude session imported (${threadId}).`, "completed", { threadId });
    return {
      threadId,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(t("cli.codex_missing"));
  }

  const keepsThread = Boolean(options.persistThread || options.resumeThreadId);
  if (options.resumeThreadId) {
    await stopUnstampedBroker(cwd);
  }

  return (keepsThread ? withDirectAppServer : withAppServer)(cwd, async (client) => {
    let threadId;

    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
      const response = await resumeThread(client, options.resumeThreadId, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        ephemeral: false
      });
      threadId = response.thread.id;
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
      const response = await startThread(client, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        ephemeral: options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      });
      threadId = response.thread.id;
    }

    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId,
      transport: client.transport
    });

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error(t("diag.prompt_required"));
    }

    const turnState = await captureTurn(
      client,
      threadId,
      () =>
        client.request("turn/start", {
          threadId,
          input: buildTurnInput(prompt, options.images),
          model: options.model ?? null,
          effort: options.effort ?? null,
          outputSchema: options.outputSchema ?? null
        }),
      { onProgress: options.onProgress }
    );

    await unsubscribeThreads(client, [threadId]);

    return {
      status: buildResultStatus(turnState),
      threadId,
      turnId: turnState.turnId,
      finalMessage: turnState.lastAgentMessage,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      failure: buildTurnFailure(turnState, cleanCodexStderr(client.stderr)),
      stderr: cleanCodexStderr(client.stderr),
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      generatedImages: turnState.generatedImages
    };
  });
}

export async function findLatestTaskThread(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(t("cli.codex_missing"));
  }

  return withAppServer(cwd, async (client) => {
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer", "vscode"],
      searchTerm: TASK_THREAD_PREFIX
    });

    return (
      response.data.find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX)) ??
      null
    );
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage || t("diag.no_structured_message"),
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
