import fs from "node:fs";

import { getSessionRuntimeStatus } from "./codex.mjs";
import { t } from "./i18n.mjs";
import { isProcessAlive, isRecordedProcess, stopProcessTree } from "./process.mjs";
import { getConfig, isActiveJob, listJobs, readJobFileOrNull, readReviewGate, resolveJobFile, updateJob } from "./state.mjs";
import { STOP_REVIEW_TITLE } from "./text.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

const verifiedPids = new Set();

function isJobProcessRunning(job) {
  if (!isProcessAlive(job.pid)) {
    return false;
  }
  const key = `${job.pid} ${job.pidRecordedAt}`;
  if (!verifiedPids.has(key)) {
    if (!isRecordedProcess(job.pid, job.pidRecordedAt)) {
      return false;
    }
    verifiedPids.add(key);
  }
  return true;
}

export async function stopJobProcess(job) {
  return !Number.isInteger(job.pid) || !isJobProcessRunning(job) || (await stopProcessTree(job.pid));
}

/**
 * @param {any} job
 * @param {{ reload: () => any, commit: (matches: (listed: any) => boolean) => boolean, stop?: (job: any) => unknown }} actions
 * @returns {Promise<"done" | "alive" | "moved">}
 */
export async function stopAndCommit(job, { reload, commit, stop = stopJobProcess }) {
  let current = job;
  for (let attempt = 0; current && attempt < 3; attempt += 1) {
    if (isActiveJob(current) || current.status === undefined) {
      if (!(await stop(current))) {
        return "alive";
      }
    }
    const stoppedPid = current.pid ?? null;
    if (commit((listed) => listed.pid == null || listed.pid === stoppedPid)) {
      return "done";
    }
    current = reload();
  }
  return "moved";
}

export function listCurrentJobs(workspaceRoot) {
  const jobs = listJobs(workspaceRoot);
  let changed = false;
  for (const job of jobs) {
    if (!isActiveJob(job) || !Number.isInteger(job.pid) || isJobProcessRunning(job)) {
      continue;
    }
    const stored = readJobFileOrNull(resolveJobFile(workspaceRoot, job.id));
    const patch =
      stored?.completedAt && !isActiveJob(stored)
        ? { status: stored.status, phase: stored.phase, completedAt: stored.completedAt }
        : {
            status: "failed",
            phase: "failed",
            completedAt: new Date().toISOString(),
            errorMessage: t("job.process_stopped")
          };
    const updated = updateJob(workspaceRoot, job.id, { ...patch, pid: null }, {
      when: (current) => isActiveJob(current) && current.pid === job.pid
    });
    changed = changed || updated;
  }
  return changed ? listJobs(workspaceRoot) : jobs;
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

export function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = options.sessionId || getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review" || job.kind === "audit") {
    return job.kind;
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const { request, ...listed } = job;
  const enriched = {
    ...listed,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  return readJobFileOrNull(resolveJobFile(workspaceRoot, jobId));
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(t("job.ambiguous", { reference }));
  }

  throw new Error(t("job.not_found", { reference }));
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const gate = readReviewGate(workspaceRoot);
  const config = { ...getConfig(workspaceRoot), stopReviewGate: gate.enabled };
  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listCurrentJobs(workspaceRoot), options));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    reviewGateProblem: gate.problem ?? null,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    needsReview: gate.enabled === true
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listCurrentJobs(workspaceRoot));
  const selected = matchJobReference(jobs, reference);
  if (!selected) {
    throw new Error(t("job.not_found", { reference }));
  }

  return {
    workspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allJobs = listCurrentJobs(workspaceRoot);
  const jobs = sortJobsNewestFirst(reference ? allJobs : filterJobsForCurrentSession(allJobs));
  const others = jobs.filter((job) => job.title !== STOP_REVIEW_TITLE);
  const candidates = others.length ? others : jobs;
  const selected = reference
    ? matchJobReference(jobs, reference)
    : candidates.find((job) => !isActiveJob(job)) ?? candidates[0];

  if (selected && isActiveJob(selected)) {
    throw new Error(t("job.unfinished", { id: selected.id, status: selected.status }));
  }
  if (selected) {
    return { workspaceRoot, job: selected };
  }

  throw new Error(t("job.none_finished"));
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listCurrentJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  if (reference) {
    const selected = matchJobReference(activeJobs, reference);
    if (!selected) {
      throw new Error(t("job.not_active", { reference }));
    }
    return { workspaceRoot, job: selected };
  }

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error(t("job.many_active"));
  }

  if (getCurrentSessionId(options)) {
    throw new Error(t("job.none_active_session"));
  }

  throw new Error(t("job.none_active"));
}
