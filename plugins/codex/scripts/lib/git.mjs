import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 256 * 1024;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
// Each list of an audit inventory is cut at whichever limit it reaches first.
const MAX_AUDIT_LIST_FILES = 2000;
const MAX_AUDIT_LIST_BYTES = 128 * 1024;

// The repository's own settings must not run programs, hide changes, or alter how paths are printed.
const GIT_FLAGS = ["--no-optional-locks", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false"];
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const PATCH_FLAGS = ["--binary", "--submodule=diff", ...DIFF_FLAGS];

function git(cwd, args, options = {}) {
  return runCommand("git", [...GIT_FLAGS, ...args], { cwd, maxBuffer: MAX_GIT_OUTPUT_BYTES, ...options });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...GIT_FLAGS, ...args], { cwd, maxBuffer: MAX_GIT_OUTPUT_BYTES, ...options });
}

/** Paths can contain newlines, so list them separated by NUL. */
function listPaths(cwd, args) {
  return gitChecked(cwd, args).stdout.split("\0").filter(Boolean);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT" && !fs.existsSync(cwd)) {
    throw new Error(`Directory not found: ${cwd}`);
  }
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      const name = remoteHead.slice("refs/remotes/origin/".length);
      // A fresh clone of another branch has no local branch of this name.
      const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
      return local.status === 0 ? name : `origin/${name}`;
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = listPaths(cwd, ["diff", "--cached", "--name-only", "-z", ...DIFF_FLAGS]);
  const unstaged = listPaths(cwd, ["diff", "--name-only", "-z", ...DIFF_FLAGS]);
  const untracked = listPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

/** Report a wrong ref before a run starts and uses the quota. */
function assertCommit(cwd, ref) {
  const known = !ref.startsWith("-") && git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;
  if (!known) {
    throw new Error(`Unknown base ref "${ref}". Pass an existing branch, tag, or commit.`);
  }
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    assertCommit(cwd, baseRef);
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  // Leading spaces matter in `git status --short`.
  return [`## ${title}`, "", body.trim() ? body.trimEnd() : "(none)", ""].join("\n");
}

function formatUntrackedFiles(cwd, files) {
  let remaining = MAX_UNTRACKED_TOTAL_BYTES;
  return files
    .map((file) => {
      if (remaining <= 0) {
        return `### ${file}\n(skipped: the untracked files exceed ${MAX_UNTRACKED_TOTAL_BYTES} bytes in total; read this file yourself)`;
      }
      const text = formatUntrackedFile(cwd, file);
      remaining -= Buffer.byteLength(text, "utf8");
      return text;
    })
    .join("\n\n");
}

function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    stat = fs.statSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  // The target can be outside the repository, such as a private key.
  if (fs.lstatSync(absolutePath).isSymbolicLink()) {
    return `### ${relativePath}\n(skipped: symbolic link to ${fs.readlinkSync(absolutePath)})`;
  }
  if (!stat.isFile()) {
    return `### ${relativePath}\n(skipped: not a regular file)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  let buffer;
  try {
    buffer = fs.readFileSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  const text = buffer.toString("utf8").trimEnd();
  const longestFence = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestFence + 1);
  return [`### ${relativePath}`, fence, text, fence].join("\n");
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all", "--ignore-submodules=none"]).stdout.trimEnd();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", ...PATCH_FLAGS]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", ...PATCH_FLAGS]).stdout;
    const untrackedBody = formatUntrackedFiles(cwd, state.untracked);
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached", ...DIFF_FLAGS]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat", ...DIFF_FLAGS]).stdout.trim();
    const untrackedBody = formatUntrackedFiles(cwd, state.untracked);
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = listPaths(cwd, ["diff", "--name-only", "-z", ...DIFF_FLAGS, comparison.commitRange]);
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", ...DIFF_FLAGS, comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            gitChecked(cwd, ["diff", ...PATCH_FLAGS, comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

/** A file name must not be able to start a line of its own in the prompt. */
function displayPath(file) {
  if (!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(file)) {
    return file;
  }
  return JSON.stringify(file).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function formatFileInventory(files, command, maxFiles, maxBytes) {
  const shown = [];
  let bytes = 0;
  for (const file of files) {
    const line = displayPath(file);
    bytes += Buffer.byteLength(line, "utf8") + 1;
    if (shown.length >= maxFiles || bytes > maxBytes) {
      break;
    }
    shown.push(line);
  }
  if (shown.length < files.length) {
    shown.push(
      `(Listed ${shown.length} of ${files.length} files. Find the rest yourself with read-only commands such as \`${command}\`.)`
    );
  }
  return shown.join("\n");
}

/** An audit gets an inventory instead of file contents or a diff. Codex reads the files itself. */
export function collectAuditContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const maxFiles = options.maxFiles ?? MAX_AUDIT_LIST_FILES;
  const maxBytes = options.maxBytes ?? MAX_AUDIT_LIST_BYTES;
  // An unmerged path is listed once per stage.
  const tracked = listUniqueFiles(listPaths(repoRoot, ["ls-files", "-z"]));
  const untracked = listPaths(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const hasCommit = git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]).status === 0;
  const log = hasCommit
    ? gitChecked(repoRoot, ["log", "--oneline", "--decorate", "--no-show-signature", "-n", "15"]).stdout.trim()
    : "";

  return {
    repoRoot,
    branch: getCurrentBranch(repoRoot),
    target,
    summary: `Auditing the full repository: ${tracked.length} tracked and ${untracked.length} untracked file(s).`,
    content: [
      formatSection("Tracked Files", formatFileInventory(tracked, "git ls-files", maxFiles, maxBytes)),
      formatSection(
        "Untracked Files",
        formatFileInventory(untracked, "git ls-files --others --exclude-standard", maxFiles, maxBytes)
      ),
      formatSection("Recent Commits", log)
    ].join("\n"),
    collectionGuidance:
      "The repository context below is only a file inventory without file contents. Read the files yourself with read-only commands before reporting findings."
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", ...PATCH_FLAGS],
        ["diff", ...PATCH_FLAGS]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = listPaths(repoRoot, ["diff", "--name-only", "-z", ...DIFF_FLAGS, comparison.commitRange]).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", ...PATCH_FLAGS, comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details
  };
}
