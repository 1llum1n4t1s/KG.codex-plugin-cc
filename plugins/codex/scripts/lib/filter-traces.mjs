import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { failureOf, git, GITLINK_MODE, gitOptions, LOG_FLAGS } from "./git-run.mjs";
import { t } from "./i18n.mjs";

const OUTPUT_BYTES = 512 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30000;
const MAX_REPORTED_PLACES = 20;
const ATTRIBUTE_PATHSPECS = [":(icase,glob)**/.gitattributes"];
const LFS_COMMAND = /^(?:"[^"$`\n]*[\\/]git-lfs(?:\.exe)?"|(?:[^\s"';&|`$<>=]*[\\/])?git-lfs(?:\.exe)?|git[ \t]+lfs)(?:[ \t][^;&|`$<>\n]*)?$/;

class Unchecked extends Error {}

function run(root, args, options = {}) {
  const { env } = gitOptions(root);
  return git(root, args, {
    maxBuffer: OUTPUT_BYTES,
    timeout: GIT_TIMEOUT_MS,
    ...options,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }
  });
}

function read(root, step, args, options = {}) {
  const result = run(root, args, options);
  if (failureOf(result)) {
    throw new Unchecked(step);
  }
  return result.stdout;
}

function readOptional(root, step, args) {
  const result = run(root, args);
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Unchecked(step);
  }
  return result.status === 0 ? result.stdout : "";
}

const splitNul = (text) => text.split("\0").filter(Boolean);

function attributesOf(line) {
  const rule = line.replace(/^\uFEFF/, "").replace(/^[ \t\r]+/, "");
  if (rule.startsWith("#")) {
    return "";
  }
  const pattern = /^"(?:\\.|[^"\\])*"/.exec(rule) ?? /^[^ \t\r]*/.exec(rule);
  return rule.slice(pattern[0].length);
}

function filterNames(text) {
  const names = text
    .split("\n")
    .flatMap((line) => attributesOf(line).split(/[ \t\r]+/))
    .filter((token) => token.startsWith("filter="))
    .map((token) => token.slice("filter=".length));
  return [...new Set(names)];
}

function readFilterConfig(root) {
  const fields = splitNul(
    readOptional(root, "git config", ["config", "--null", "--show-scope", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"])
  );
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [key, ...value] = fields[index + 1].split("\n");
    entries.push({
      scope: fields[index],
      key,
      name: key.slice("filter.".length, key.lastIndexOf(".")),
      value: value.join("\n")
    });
  }
  return entries;
}

function plainLfs(entries) {
  const effective = new Map(entries.filter(({ name }) => name === "lfs").map(({ key, value }) => [key, value]));
  return [...effective.values()].every((value) => LFS_COMMAND.test(value.trim()));
}

function readAttributeFile(file, step) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return "";
    }
    throw new Unchecked(step);
  }
}

function isEnabled(value) {
  return !["", "0", "false", "no", "off"].includes((value ?? "").toLowerCase());
}

function fallbackAttributeFile(root, variable) {
  if (variable === "GIT_ATTR_SYSTEM") {
    return isEnabled(process.env.GIT_ATTR_NOSYSTEM) || process.platform === "win32" ? "" : "/etc/gitattributes";
  }
  const configured = readOptional(root, "core.attributesFile", ["config", "--type=path", "--get", "core.attributesFile"]);
  const configHome = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || os.homedir(), ".config");
  return configured.replace(/\r?\n$/, "") || path.join(configHome, "git", "attributes");
}

function attributeFile(root, variable) {
  const result = run(root, ["var", variable]);
  if (!result.error && result.status === 0) {
    return result.stdout.replace(/\r?\n$/, "");
  }
  if (!result.error && result.status === 1) {
    return "";
  }
  return fallbackAttributeFile(root, variable);
}

function outsideAttributeFiles(root) {
  const gitPath = read(root, "info/attributes", ["rev-parse", "--git-path", "info/attributes"]).trim();
  return [gitPath, attributeFile(root, "GIT_ATTR_GLOBAL"), attributeFile(root, "GIT_ATTR_SYSTEM")]
    .filter(Boolean)
    .map((file) => path.resolve(root, file));
}

function listFolders(root) {
  const files = splitNul(read(root, "files", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  const folders = new Set([""]);
  for (const file of files) {
    const parts = file.split("/").slice(0, -1);
    for (let length = 1; length <= parts.length; length += 1) {
      folders.add(parts.slice(0, length).join("/"));
    }
  }
  return [...folders];
}

function currentAttributes(root, folders) {
  const outside = outsideAttributeFiles(root).map((file) => ({ place: file, text: readAttributeFile(file, file) }));
  const inside = folders.map((folder) => {
    const place = folder ? `${folder}/.gitattributes` : ".gitattributes";
    return { place, text: readAttributeFile(path.join(root, place), place) };
  });
  return [...outside, ...inside];
}

function indexedBlobs(root) {
  return splitNul(read(root, "index", ["ls-files", "-z", "--stage", "--", ...ATTRIBUTE_PATHSPECS])).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const [mode, sha] = entry.slice(0, tab).split(" ");
    return mode.startsWith("100") ? [{ sha, place: `index ${entry.slice(tab + 1)}` }] : [];
  });
}

function historyBlobs(root) {
  const fields = read(root, "history", [
    "log",
    "--all",
    "--reflog",
    "--full-history",
    "--diff-merges=separate",
    "--root",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--no-textconv",
    "-O/dev/null",
    ...LOG_FLAGS,
    "--format=%x01%H",
    "--",
    ...ATTRIBUTE_PATHSPECS
  ]).split("\0");
  const blobs = [];
  let commit = "";
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index].replace(/^\n+/, "");
    if (field.startsWith("\x01")) {
      commit = field.slice(1, 13);
    } else if (field.startsWith(":")) {
      const [, mode, , sha] = field.slice(1).split(" ");
      const file = fields[(index += 1)];
      if (mode.startsWith("100")) {
        blobs.push({ sha, place: `commit ${commit} ${file}` });
      }
    }
  }
  return blobs;
}

function blobTexts(root, blobs) {
  const places = new Map(blobs.map(({ sha, place }) => [sha, place]));
  if (places.size === 0) {
    return [];
  }
  const output = /** @type {Buffer} */ (
    /** @type {unknown} */ (
      read(root, "attribute history", ["cat-file", "--batch"], {
        input: Buffer.from([...places.keys()].map((sha) => `${sha}\n`).join("")),
        encoding: "buffer"
      })
    )
  );
  let offset = 0;
  return [...places.values()].map((place) => {
    const end = output.indexOf(10, offset);
    const [, type, size] = output.toString("latin1", offset, end).split(" ");
    if (type !== "blob") {
      throw new Unchecked(place);
    }
    offset = end + Number(size) + 2;
    return { place, text: output.toString("utf8", end + 1, end + 1 + Number(size)) };
  });
}

function cryptDirectories(root) {
  const [own, common] = ["--absolute-git-dir", "--git-common-dir"].map((flag) =>
    path.resolve(root, read(root, "git directory", ["rev-parse", flag]).trim())
  );
  let worktrees = [];
  try {
    worktrees = fs.readdirSync(path.join(common, "worktrees")).map((name) => path.join(common, "worktrees", name));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Unchecked("git directory");
    }
  }
  return [...new Set([own, common, ...worktrees])]
    .map((directory) => path.join(directory, "git-crypt"))
    .filter((directory) => fs.existsSync(directory));
}

function ownTraces(root, folders) {
  const config = readFilterConfig(root);
  const allowsLfs = plainLfs(config);
  const isTrace = (name) => name !== "lfs" || !allowsLfs;
  const attributes = [...currentAttributes(root, folders), ...blobTexts(root, [...indexedBlobs(root), ...historyBlobs(root)])];
  return [
    ...cryptDirectories(root).map((directory) => ({ place: directory, filter: "git-crypt" })),
    ...config
      .filter(({ scope, name }) => (scope === "local" || scope === "worktree") && isTrace(name))
      .map(({ scope, key, name }) => ({ place: `git config --${scope} ${key}`, filter: name })),
    ...attributes.flatMap(({ place, text }) => filterNames(text).filter(isTrace).map((filter) => ({ place, filter })))
  ];
}

function innerDirectories(root, folders) {
  const gitlinks = splitNul(read(root, "index", ["ls-files", "-z", "--stage"]))
    .filter((entry) => entry.startsWith(`${GITLINK_MODE} `))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  const nested = folders.filter((folder) => folder && fs.existsSync(path.join(root, folder, ".git")));
  return [...new Set([...gitlinks, ...nested])];
}

function holdsNoFiles(directory) {
  try {
    const stat = fs.statSync(directory);
    return !stat.isDirectory() || fs.readdirSync(directory).length === 0;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return true;
    }
    throw new Unchecked(directory);
  }
}

function isRepositoryRoot(directory) {
  if (!fs.existsSync(path.join(directory, ".git"))) {
    return false;
  }
  const top = read(directory, directory, ["rev-parse", "--show-toplevel"]).trim();
  return fs.realpathSync.native(top) === fs.realpathSync.native(directory);
}

function scanRepository(root, prefix, found, unchecked, visited) {
  try {
    const real = fs.realpathSync.native(root);
    if (visited.has(real)) {
      return;
    }
    visited.add(real);
    const folders = listFolders(root);
    found.push(
      ...ownTraces(root, folders).map(({ place, filter }) => ({
        place: prefix ? `${prefix} ${place}` : place,
        filter
      }))
    );
    for (const name of innerDirectories(root, folders)) {
      const directory = path.join(root, name);
      if (holdsNoFiles(directory)) {
        continue;
      }
      const label = prefix ? `${prefix}/${name}` : name;
      if (isRepositoryRoot(directory)) {
        scanRepository(directory, label, found, unchecked, visited);
      } else {
        unchecked.push(label);
      }
    }
  } catch (error) {
    if (!(error instanceof Unchecked)) {
      throw error;
    }
    unchecked.push(prefix ? `${prefix} ${error.message}` : error.message);
  }
}

function describePlaces(lines) {
  const shown = lines.slice(0, MAX_REPORTED_PLACES);
  return [...shown, ...(lines.length > shown.length ? [`- (+${lines.length - shown.length})`] : [])].join("\n");
}

export function assertNoFilterTraces(repoRoot) {
  const found = [];
  const unchecked = [];
  scanRepository(repoRoot, "", found, unchecked, new Set());
  if (found.length) {
    const places = found.map(({ place, filter }) => `- ${JSON.stringify(place)} (filter=${JSON.stringify(filter)})`);
    throw new Error(t("review.filter_refused", { places: describePlaces([...new Set(places)]) }));
  }
  if (unchecked.length) {
    const places = unchecked.map((place) => `- ${JSON.stringify(place)}`);
    throw new Error(t("review.filter_unchecked", { places: describePlaces(places) }));
  }
}
