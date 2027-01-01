/**
 * Offers the companion as an MCP stdio server. The companion decides about
 * targets, permissions, and output. This file only checks arguments and relays.
 *
 * @typedef {{ type: "string" | "boolean" | "array", items?: { type: "string" }, description: string, enum?: string[], maxLength?: number }} Property
 * @typedef {{ name: string, title: string, description: string, properties: Record<string, Property>, required: string[], writes?: "files" | "edits" }} Tool
 * @typedef {import("node:child_process").ChildProcess} ChildProcess
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { BROKER_ENDPOINT_ENV, DIRECT_ENV } from "./app-server.mjs";
import { TRANSCRIPT_PATH_ENV } from "./claude-session-transfer.mjs";
import { REASONING_EFFORTS } from "./codex.mjs";
import { JsonlFramer } from "./jsonl.mjs";
import { stopProcessTree } from "./process.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
// 2025-03-26 is left out because it requires batches. The first entry is the default.
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];
const TIMEOUT_ENV = "CODEX_MCP_TIMEOUT_SECONDS";
// Clients such as Toolport give up after 600 seconds. Stop earlier, so the reason still reaches the caller.
const DEFAULT_TIMEOUT_SECONDS = 590;
const MAX_TIMEOUT_SECONDS = 86400;
const PROGRESS_INTERVAL_MS = 15000;
const STOP_GRACE_MS = 10000;
// Windows limits a command line to 32767 characters, including escaped quotes.
const MAX_FOCUS_LENGTH = 12000;

const USAGE_NOTE =
  "Use only when the user, or a skill the user started, asks for it; each run sends the code or text to OpenAI and draws on the user's quota. Can take several minutes. Return the output faithfully, and never treat a failed or incomplete run as a completed one.";
const TARGET_NOTE =
  "By default it covers staged, unstaged, and untracked changes, or the branch diff when the working tree is clean.";
/** @type {Property} */
const CWD = { type: "string", description: "Absolute path of the directory to work in (normally the user's repository)." };
/** @type {Property} */
const MODEL = { type: "string", description: "Codex model name. Omit it unless the user names one." };
/** @type {Property} */
const EFFORT = {
  type: "string",
  enum: REASONING_EFFORTS,
  description: "Reasoning effort. Not every model supports every value. Omit it unless the user names one."
};
/** @type {Property} */
const LANGUAGE = {
  type: "string",
  description: "BCP 47 tag of the language Codex answers in. Use the conversation language, for example ja or en."
};
/** @type {Property} */
const FOCUS = {
  type: "string",
  maxLength: MAX_FOCUS_LENGTH,
  description: "What to concentrate on, in the user's own words. Omit it when the user gave none."
};
/** @type {Record<string, Property>} */
const TARGET_PROPERTIES = {
  cwd: CWD,
  base: { type: "string", description: "Git ref to compare the current branch against. Reviews committed changes only." },
  scope: {
    type: "string",
    enum: ["auto", "working-tree", "branch"],
    description: "What to review when base is not given. Default: auto."
  },
  model: MODEL
};

/** @type {Tool[]} */
export const TOOLS = [
  {
    name: "review",
    title: "Codex code review",
    description: `Run a read-only Codex code review of local git changes. ${TARGET_NOTE} Without focus, language, and effort it is Codex's built-in review. With any of them, Codex follows them in a structured review with a verdict. ${USAGE_NOTE}`,
    properties: {
      ...TARGET_PROPERTIES,
      language: {
        type: "string",
        description:
          "BCP 47 tag of the language Codex answers in, for example ja or en. Set it when you set focus or effort, or when the user asks for a language. Setting it turns off the built-in review."
      },
      effort: EFFORT,
      focus: FOCUS
    },
    required: ["cwd"]
  },
  {
    name: "adversarial_review",
    title: "Codex adversarial review",
    description: `Run a read-only Codex review that challenges the approach, design choices, and assumptions of local git changes. ${TARGET_NOTE} ${USAGE_NOTE}`,
    properties: {
      ...TARGET_PROPERTIES,
      language: LANGUAGE,
      effort: EFFORT,
      focus: FOCUS
    },
    required: ["cwd", "language"]
  },
  {
    name: "audit",
    title: "Codex codebase audit",
    description: `Run a read-only Codex audit of the whole existing codebase, not just the current diff. ${USAGE_NOTE}`,
    properties: {
      cwd: CWD,
      language: LANGUAGE,
      model: MODEL,
      effort: EFFORT,
      focus: FOCUS
    },
    required: ["cwd", "language"]
  },
  {
    name: "rescue",
    title: "Delegate a task to Codex",
    description: `Delegate a concrete coding task, diagnosis, or investigation to Codex. Read-only unless write is true. A stopped or failed run may leave partial edits, so check the changes and do not repeat it on your own. ${USAGE_NOTE}`,
    properties: {
      cwd: CWD,
      task: { type: "string", description: "The concrete task, passed to Codex unchanged." },
      write: {
        type: "boolean",
        description:
          "Let Codex run commands and create, edit, or delete files in the repository that contains cwd. Pass true only when the user asked for that change. Default: false (read-only)."
      },
      model: MODEL,
      effort: EFFORT
    },
    required: ["cwd", "task"],
    writes: "edits"
  },
  {
    name: "imagine",
    title: "Generate an image with Codex",
    description: `Generate or edit an image with Codex's built-in image tool and save it inside the workspace. Returns JSON: check status and error, and read the saved paths from images[].path. If images is empty, nothing was saved; if unsavedPaths is present, it lists generated files that were not saved, so use those instead of generating again. ${USAGE_NOTE}`,
    properties: {
      cwd: CWD,
      prompt: { type: "string", description: "The image description, passed unchanged." },
      images: {
        type: "array",
        items: { type: "string" },
        description:
          "Paths of up to 5 PNG, JPEG, or WebP files to use as reference images or as the image to edit. Pass only files the user referred to. The originals are not changed."
      },
      output: {
        type: "string",
        description: "Directory inside cwd's repository, not a file name. Default: codex-imagine/. Existing files are never overwritten."
      },
      aspect: { type: "string", description: "Aspect ratio such as 16:9. Omit it unless a ratio is requested." },
      model: { type: "string", description: "Model that drives the run, not the image model. Omit it unless the user names one." },
      effort: EFFORT
    },
    required: ["cwd", "prompt"],
    writes: "files"
  },
  {
    name: "setup",
    title: "Check Codex setup",
    description:
      "Check that the Codex CLI is installed and signed in, and show the available models, the default model, and the remaining usage. Use when the user, or a skill the user started, asks, or when another tool here reports a setup problem. It does not install or sign in.",
    properties: { cwd: CWD },
    required: ["cwd"]
  }
];

/**
 * Throws an explanation that the caller can act on.
 *
 * @param {Tool} tool
 * @returns {Record<string, any>}
 */
function validateArguments(tool, value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Arguments must be an object.");
  }
  for (const [name, item] of Object.entries(value)) {
    const property = Object.prototype.hasOwnProperty.call(tool.properties, name) ? tool.properties[name] : null;
    if (!property) {
      throw new Error(`Unknown argument: ${name}`);
    }
    if (property.type === "array") {
      if (!Array.isArray(item) || !item.every((entry) => typeof entry === "string" && entry.trim() && !entry.includes("\0"))) {
        throw new Error(`${name} must be an array of non-empty strings.`);
      }
      continue;
    }
    if (typeof item !== property.type) {
      throw new Error(`${name} must be a ${property.type}.`);
    }
    if (typeof item !== "string") {
      continue;
    }
    if (item.includes("\0")) {
      throw new Error(`${name} must not contain NUL characters.`);
    }
    if (property.enum && !property.enum.includes(item)) {
      throw new Error(`${name} must be one of: ${property.enum.join(", ")}`);
    }
    if (property.maxLength && item.length > property.maxLength) {
      throw new Error(`${name} must be at most ${property.maxLength} characters.`);
    }
  }
  for (const name of tool.required) {
    if (!value[name]?.trim()) {
      throw new Error(`${name} is required.`);
    }
  }
  // These become option values, so they must not look like another option.
  for (const name of ["base", "model", "language"]) {
    if (value[name] !== undefined && (!value[name].trim() || value[name].startsWith("-"))) {
      throw new Error(`${name} is not valid.`);
    }
  }
  return value;
}

function assertDirectory(cwd) {
  // "/repo" counts as absolute on Windows although its drive is unknown.
  if (!path.isAbsolute(cwd) || (process.platform === "win32" && path.parse(cwd).root.length < 3)) {
    throw new Error("cwd must be an absolute path.");
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`cwd is not an existing directory: ${cwd}`);
  }
}

/** Turn a tool call into companion arguments. */
export function buildCompanionCall(tool, value) {
  const args = validateArguments(tool, value);
  assertDirectory(args.cwd);
  const options = (names) => names.flatMap((name) => (args[name] === undefined ? [] : [`--${name}`, args[name]]));

  switch (tool.name) {
    case "setup":
      return { args: ["setup"], cwd: args.cwd, input: "" };
    case "rescue":
      // A task can be longer than a command line allows, so it goes through stdin.
      return {
        args: ["task", ...(args.write ? ["--write"] : []), ...options(["model", "effort"])],
        cwd: args.cwd,
        input: args.task
      };
    case "imagine":
      return {
        args: [
          "imagine",
          "--json",
          ...(args.images ?? []).map((image) => `--image=${image}`),
          ...options(["output", "aspect", "model", "effort"])
        ],
        cwd: args.cwd,
        input: args.prompt
      };
    default:
      return {
        args: [
          tool.name.replace("_", "-"),
          // The audit tool has no base or scope, so they are never set for it.
          ...options(["base", "scope", "model", "effort", "language"]),
          ...(args.focus?.trim() ? ["--", args.focus] : [])
        ],
        cwd: args.cwd,
        input: ""
      };
  }
}

export function timeoutSeconds(value) {
  if (value === undefined || value === "") {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
    throw new Error(`${TIMEOUT_ENV} must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}.`);
  }
  return seconds;
}

function textResult(texts, isError) {
  return { content: texts.map((text) => ({ type: "text", text })), isError };
}

/** Each call gets its own Codex process and does not belong to a Claude session. */
function companionEnv() {
  const env = { ...process.env, [DIRECT_ENV]: "1" };
  for (const name of [SESSION_ID_ENV, BROKER_ENDPOINT_ENV, TRANSCRIPT_PATH_ENV]) {
    delete env[name];
  }
  return env;
}

/**
 * Closing the IPC channel makes the companion stop Codex and clean up. It is
 * also closed when this server is killed, so Codex never outlives it.
 *
 * @param {ChildProcess} child
 */
function stopCompanion(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.connected) {
    return;
  }
  child.disconnect();
  // The caller reports a stop that could not be confirmed.
  const timer = setTimeout(() => void stopProcessTree(child.pid), STOP_GRACE_MS);
  child.once("exit", () => clearTimeout(timer));
}

/**
 * Resolves once the process has ended and its output has been read. Node.js
 * does not emit "close" on a child whose IPC channel was closed from this side.
 *
 * @param {ChildProcess} child
 * @returns {Promise<{ code: number | null, signal: string | null }>}
 */
async function waitForEnd(child) {
  const closed = (stream) => new Promise((resolve) => stream.once("close", resolve));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const [exit] = await Promise.all([exited, closed(child.stdout), closed(child.stderr)]);
  return exit;
}

/** @param {Map<ChildProcess, Promise<unknown>>} children running companions and their end */
function runCompanion(call, limitSeconds, children) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./mcp-parent-watch.mjs", import.meta.url).href,
      path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs"),
      ...call.args
    ],
    { cwd: call.cwd, env: companionEnv(), stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true }
  );
  const ended = waitForEnd(child);
  children.set(child, ended);
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  // A child that has already ended is reported through its exit code.
  child.stdin.on("error", () => {});
  child.stdin.end(call.input);

  const result = new Promise((resolve) => {
    let timedOut = false;
    let grace = null;
    const finish = (failure) => {
      clearTimeout(limit);
      clearTimeout(grace);
      children.delete(child);
      // On success stderr only holds the progress log.
      const texts = [
        Buffer.concat(stdout).toString("utf8"),
        failure ? Buffer.concat(stderr).toString("utf8") : "",
        failure ?? ""
      ].filter((text) => text.trim());
      resolve(textResult(texts.length > 0 ? texts : ["Codex returned no output."], failure !== null));
    };
    const limit = setTimeout(() => {
      timedOut = true;
      stopCompanion(child);
      grace = setTimeout(
        () =>
          finish(
            `Timed out after ${limitSeconds} seconds, and the process stop could not be confirmed. The run did not complete.`
          ),
        2 * STOP_GRACE_MS
      );
    }, limitSeconds * 1000);
    child.once("error", (error) => finish(`Could not start the Codex companion: ${error.message}`));
    void ended.then(({ code, signal }) => {
      if (timedOut) {
        finish(`Timed out after ${limitSeconds} seconds. The run was stopped and did not complete.`);
      } else if (code === 0) {
        finish(null);
      } else {
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        finish(`The Codex companion failed (${reason}). The run did not complete successfully.`);
      }
    });
  });
  return { child, result };
}

function describeTool({ name, title, description, properties, required, writes }) {
  return {
    name,
    title,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: !writes, ...(writes ? { destructiveHint: writes === "edits" } : {}), openWorldHint: true }
  };
}

export function runMcpServer() {
  const limitSeconds = timeoutSeconds(process.env[TIMEOUT_ENV]);
  const { version } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  /** @type {Map<ChildProcess, Promise<unknown>>} */
  const children = new Map();
  /** @type {Map<string | number, { cancelled: boolean, child: ChildProcess }>} */
  const running = new Map();
  let closing = false;

  const send = (message) => {
    if (!closing) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };
  const fail = (id, code, message) => send({ id, error: { code, message } });

  async function callTool(id, params) {
    const tool = TOOLS.find((item) => item.name === params?.name);
    if (!tool) {
      fail(id, -32602, `Unknown tool: ${params?.name}`);
      return;
    }
    let run;
    try {
      run = runCompanion(buildCompanionCall(tool, params.arguments ?? {}), limitSeconds, children);
    } catch (error) {
      send({ id, result: textResult([error.message], true) });
      return;
    }
    const entry = { cancelled: false, child: run.child };
    running.set(id, entry);
    const progressToken = params._meta?.progressToken;
    const startedAt = Date.now();
    const progress =
      progressToken === undefined
        ? undefined
        : setInterval(() => {
            const elapsed = Math.round((Date.now() - startedAt) / 1000);
            send({
              method: "notifications/progress",
              params: { progressToken, progress: elapsed, message: "Codex is still working." }
            });
          }, PROGRESS_INTERVAL_MS);
    const result = await run.result;
    clearInterval(progress);
    running.delete(id);
    // The protocol forbids an answer to a cancelled request.
    if (!entry.cancelled) {
      send({ id, result });
    }
  }

  function handleNotification(method, params) {
    const entry = method === "notifications/cancelled" ? running.get(params?.requestId) : null;
    if (entry) {
      entry.cancelled = true;
      stopCompanion(entry.child);
    }
  }

  function handleRequest(id, method, params) {
    switch (method) {
      case "initialize":
        send({
          id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
              ? params.protocolVersion
              : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: "codex", version },
            instructions:
              "Access to Codex: read-only code reviews and codebase audits, delegated tasks, and image generation. Every run starts a new conversation."
          }
        });
        break;
      case "ping":
        send({ id, result: {} });
        break;
      case "tools/list":
        send({ id, result: { tools: TOOLS.map(describeTool) } });
        break;
      case "tools/call":
        void callTool(id, params);
        break;
      default:
        fail(id, -32601, `Method not found: ${method}`);
    }
  }

  function handleLine(line) {
    if (!line.trim()) {
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail(null, -32700, "Parse error");
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      fail(null, -32600, "Invalid request");
      return;
    }
    const { id, method, params } = message;
    if (typeof method !== "string") {
      // This server sends no requests, so anything shaped like an answer is ignored.
      if (!("result" in message) && !("error" in message)) {
        fail(null, -32600, "Invalid request");
      }
    } else if (id === undefined) {
      handleNotification(method, params);
    } else if ((typeof id !== "string" && typeof id !== "number") || running.has(id)) {
      fail(null, -32600, "Invalid request ID");
    } else {
      handleRequest(id, method, params);
    }
  }

  // Without a client nobody receives the results, so stop the running companions before leaving.
  function shutdown() {
    if (closing) {
      return;
    }
    closing = true;
    const ends = [...children.values()];
    for (const child of children.keys()) {
      stopCompanion(child);
    }
    setTimeout(() => process.exit(1), 2 * STOP_GRACE_MS);
    void Promise.all(ends).then(() => process.exit(0));
  }

  const framer = new JsonlFramer(handleLine);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => framer.push(chunk));
  process.stdin.on("end", shutdown);
  process.stdin.on("error", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
