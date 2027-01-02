import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
export const GITLINK_MODE = "160000";
const REDIRECTING_GIT_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_ATTR_SOURCE",
  "GIT_GLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_CONFIG",
  "GIT_DIFF_OPTS",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_IMPLICIT_WORK_TREE"
]);

const GIT_FLAGS = ["--no-optional-locks", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false"];
export const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "-O/dev/null"];
export const LOG_FLAGS = ["--no-show-signature", "--no-color", "--encoding=UTF-8"];

export function gitOptions(cwd, options) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !REDIRECTING_GIT_VARIABLES.has(process.platform === "win32" ? name.toUpperCase() : name)
    )
  );
  return { cwd, env, maxBuffer: MAX_GIT_OUTPUT_BYTES, ...options };
}

export function git(cwd, args, options = {}) {
  return runCommand("git", [...GIT_FLAGS, ...args], gitOptions(cwd, options));
}

export function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...GIT_FLAGS, ...args], gitOptions(cwd, options));
}

export function listPaths(cwd, args, options = {}) {
  return gitChecked(cwd, args, options).stdout.split("\0").filter(Boolean);
}

export function failureOf(result) {
  return result.error ?? (result.status !== 0 ? new Error(formatCommandFailure(result)) : null);
}

export function createLinkInspector(root) {
  const directories = new Map();
  const isLink = (relative) => {
    try {
      return fs.lstatSync(path.join(root, relative)).isSymbolicLink();
    } catch {
      return false;
    }
  };
  return (file) => {
    const parts = file.split("/").filter(Boolean);
    for (let length = 1; length < parts.length; length += 1) {
      const directory = parts.slice(0, length).join("/");
      if (!directories.has(directory)) {
        directories.set(directory, isLink(directory));
      }
      if (directories.get(directory)) {
        return "behind";
      }
    }
    return isLink(parts.join("/")) ? "self" : null;
  };
}
