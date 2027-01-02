import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { removeReclaimLeftovers, retryBusy, withFileLock } from "./file-lock.mjs";
import { t } from "./i18n.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
export const PLUGIN_DATA_ENV = "CODEX_COMPANION_PLUGIN_DATA";
const HOST_PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "codex-companion");
const STATE_FILE_NAME = "state.json";
const LOCK_FILE_NAME = "state.lock";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveStateRoot(), `${slug}-${hash}`);
}

function resolvePluginDataDir() {
  return process.env[PLUGIN_DATA_ENV] || process.env[HOST_PLUGIN_DATA_ENV] || null;
}

function resolveStateRoot() {
  const pluginDataDir = resolvePluginDataDir();
  return pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function privateRootProblem(stats, uid) {
  if (!stats.isDirectory() || stats.uid !== uid) {
    return "owner";
  }
  return stats.mode & 0o077 ? "mode" : null;
}

export function assertPrivateFallbackRoot() {
  if (resolvePluginDataDir() || !process.getuid) {
    return;
  }
  const stats = fs.lstatSync(FALLBACK_STATE_ROOT_DIR, { throwIfNoEntry: false });
  if (!stats) {
    return;
  }
  const problem = privateRootProblem(stats, process.getuid());
  if (problem === "owner") {
    throw new Error(t("err.state_owner", { path: FALLBACK_STATE_ROOT_DIR, variable: PLUGIN_DATA_ENV }));
  }
  if (problem === "mode") {
    fs.chmodSync(FALLBACK_STATE_ROOT_DIR, 0o700);
  }
}

export function ensureStateDir(cwd) {
  assertPrivateFallbackRoot();
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true, mode: 0o700 });
}

export function writeFileAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  const temporaryDir = path.basename(directory) === JOBS_DIR_NAME ? path.dirname(directory) : directory;
  const temporary = path.join(temporaryDir, `${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    retryBusy(() => fs.renameSync(temporary, filePath));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function withStateLock(cwd, action) {
  ensureStateDir(cwd);
  return withFileLock(path.join(resolveStateDir(cwd), LOCK_FILE_NAME), action);
}

function readStateText(stateFile) {
  try {
    return retryBusy(() => fs.readFileSync(stateFile, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function loadState(cwd, { setAside = false } = {}) {
  assertPrivateFallbackRoot();
  const stateFile = resolveStateFile(cwd);
  const text = readStateText(stateFile);
  if (text === null) {
    return defaultState();
  }
  try {
    const parsed = JSON.parse(text);
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    if (!setAside) {
      process.stderr.write(`[codex] The saved job list is unreadable: ${stateFile}\n`);
      return defaultState();
    }
    const aside = `${stateFile}.corrupt-${Date.now()}`;
    retryBusy(() => fs.renameSync(stateFile, aside));
    process.stderr.write(`[codex] The saved job list was unreadable and has been reset. The old file is ${aside}\n`);
    return defaultState();
  }
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * @returns {{ enabled: boolean | null, problem?: string }}
 */
export function readReviewGate(cwd) {
  assertPrivateFallbackRoot();
  const stateFile = resolveStateFile(cwd);
  let parsed;
  try {
    const text = readStateText(stateFile);
    if (text === null) {
      return { enabled: false };
    }
    parsed = JSON.parse(text);
  } catch {
    return { enabled: null, problem: t("gate.unreadable", { path: stateFile }) };
  }
  const config = isPlainObject(parsed) ? parsed.config ?? {} : null;
  const value = isPlainObject(config) ? config.stopReviewGate ?? false : null;
  return typeof value === "boolean" ? { enabled: value } : { enabled: null, problem: t("gate.invalid", { path: stateFile }) };
}

export function isActiveJob(job) {
  return job?.status === "queued" || job?.status === "running";
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .filter((job, index) => index < MAX_JOBS || isActiveJob(job));
}

function removeFileIfExists(filePath) {
  if (!filePath) {
    return;
  }
  try {
    retryBusy(() => fs.rmSync(filePath, { force: true }), 500);
  } catch {
  }
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => writeState(resolveStateDir(cwd), state, loadState(cwd, { setAside: true }).jobs));
}

function writeState(stateDir, state, previousJobs) {
  removeReclaimLeftovers(path.join(stateDir, LOCK_FILE_NAME));
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  writeFileAtomic(path.join(stateDir, STATE_FILE_NAME), `${JSON.stringify(nextState, null, 2)}\n`);

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeFileIfExists(path.join(stateDir, JOBS_DIR_NAME, `${job.id}.json`));
    removeFileIfExists(job.logFile);
  }
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd, { setAside: true });
    const previousJobs = [...state.jobs];
    mutate(state);
    return writeState(resolveStateDir(cwd), state, previousJobs);
  });
}

function readListOrNull(stateDir) {
  try {
    const parsed = JSON.parse(readStateText(path.join(stateDir, STATE_FILE_NAME)));
    return Array.isArray(parsed?.jobs) ? parsed : null;
  } catch {
    return null;
  }
}

export function listSessionJobs(sessionId) {
  assertPrivateFallbackRoot();
  const root = resolveStateRoot();
  if (!fs.existsSync(root)) {
    return [];
  }
  return fs.readdirSync(root).flatMap((name) => {
    const stateDir = path.join(root, name);
    const jobs = readListOrNull(stateDir)?.jobs.filter((job) => job?.sessionId === sessionId) ?? [];
    return jobs.length ? [{ stateDir, jobs }] : [];
  });
}

export function removeListedJobs(stateDir, matches) {
  return withFileLock(path.join(stateDir, LOCK_FILE_NAME), () => {
    const state = readListOrNull(stateDir);
    if (!state) {
      return null;
    }
    const jobs = state.jobs.filter((job) => !matches(job));
    return writeState(stateDir, { ...state, jobs }, state.jobs).jobs;
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

/**
 * @param {string} cwd
 * @param {string} jobId
 * @param {Record<string, unknown>} patch
 * @param {{ details?: Record<string, unknown>, when?: (job: any) => boolean }} [options]
 * @returns {boolean}
 */
export function updateJob(cwd, jobId, patch, options = {}) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd, { setAside: true });
    const index = state.jobs.findIndex((job) => job.id === jobId);
    const current = index === -1 ? null : state.jobs[index];
    if (!(options.when ?? Boolean)(current)) {
      return false;
    }
    const updatedAt = nowIso();
    const jobFile = resolveJobFile(cwd, jobId);
    const stored = readJobFileOrNull(jobFile) ?? current ?? {};
    const record = { ...stored, ...patch, ...options.details };
    if (patch.status && patch.status !== "queued") {
      delete record.request;
    }
    writeJobFile(cwd, jobId, record);

    const next = { createdAt: updatedAt, ...current, id: jobId, ...patch, updatedAt };
    const previousJobs = [...state.jobs];
    if (current) {
      state.jobs[index] = next;
    } else {
      state.jobs.unshift(next);
    }
    writeState(resolveStateDir(cwd), state, previousJobs);
    return true;
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(retryBusy(() => fs.readFileSync(jobFile, "utf8")));
}

export function readJobFileOrNull(jobFile) {
  try {
    return readJobFile(jobFile);
  } catch {
    return null;
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
