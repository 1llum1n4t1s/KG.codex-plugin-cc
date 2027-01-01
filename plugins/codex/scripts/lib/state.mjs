import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { retryBusy, withFileLock } from "./file-lock.mjs";
import { t } from "./i18n.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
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
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

/** The temporary directory is shared on Unix, so do not trust a state directory of another user. */
function assertPrivateFallbackRoot() {
  if (process.env[PLUGIN_DATA_ENV] || !process.getuid) {
    return;
  }
  const stats = fs.lstatSync(FALLBACK_STATE_ROOT_DIR, { throwIfNoEntry: false });
  if (!stats) {
    return;
  }
  if (!stats.isDirectory() || stats.uid !== process.getuid()) {
    throw new Error(t("err.state_owner", { path: FALLBACK_STATE_ROOT_DIR, variable: PLUGIN_DATA_ENV }));
  }
  if (stats.mode & 0o077) {
    fs.chmodSync(FALLBACK_STATE_ROOT_DIR, 0o700);
  }
}

export function ensureStateDir(cwd) {
  assertPrivateFallbackRoot();
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true, mode: 0o700 });
}

/** Readers see either the old or the new content, never a part of it. */
export function writeFileAtomic(filePath, content) {
  // Outside "jobs", which only holds the records themselves.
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

/** Only a writer that holds the lock may set a damaged file aside. Otherwise it could move a repaired one. */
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
    // Keep the damaged file, so its content can still be recovered.
    const aside = `${stateFile}.corrupt-${Date.now()}`;
    retryBusy(() => fs.renameSync(stateFile, aside));
    process.stderr.write(`[codex] The saved job list was unreadable and has been reset. The old file is ${aside}\n`);
    return defaultState();
  }
}

export function isActiveJob(job) {
  return job?.status === "queued" || job?.status === "running";
}

function pruneJobs(jobs) {
  // A running job stays listed, because it could not be cancelled otherwise.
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
    // A leftover log does not matter, and must not stop the job list from being saved.
  }
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => writeState(cwd, state, loadState(cwd, { setAside: true }).jobs));
}

function writeState(cwd, state, previousJobs) {
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeFileIfExists(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd, { setAside: true });
    const previousJobs = [...state.jobs];
    mutate(state);
    return writeState(cwd, state, previousJobs);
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
 * Merge a patch into the listed job and its record file in one step.
 *
 * @param {string} cwd
 * @param {string} jobId
 * @param {Record<string, unknown>} patch
 * @param {{ details?: Record<string, unknown>, when?: (job: any) => boolean }} [options]
 *   `details` only go to the record file. Nothing changes when `when` rejects the listed job.
 * @returns {boolean} whether the job was updated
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
    writeJobFile(cwd, jobId, { ...stored, ...patch, ...options.details });

    const next = { createdAt: updatedAt, ...current, id: jobId, ...patch, updatedAt };
    const previousJobs = [...state.jobs];
    if (current) {
      state.jobs[index] = next;
    } else {
      state.jobs.unshift(next);
    }
    writeState(cwd, state, previousJobs);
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

/** Returns null when the record is missing or damaged. */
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
