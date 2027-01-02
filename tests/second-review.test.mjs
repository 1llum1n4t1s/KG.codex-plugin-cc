import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, symlinkOrSkip } from "./helpers.mjs";
import { splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import * as brokers from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { parseCommandInput } from "../plugins/codex/scripts/lib/command-input.mjs";
import { collectAuditContext, collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");
const AUDIT = { mode: "repository", label: "entire repository" };

function git(cwd, ...args) {
  const result = run("git", args, { cwd, shell: false });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function write(cwd, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
}

function makeRepo(files, configure = () => {}) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  configure(cwd);
  write(cwd, files);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "init");
  git(cwd, "branch", "-M", "main");
  return cwd;
}

function reviewText(cwd, options = {}, contextOptions = {}) {
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, options), contextOptions);
  return context.content + context.collectionGuidance;
}

function featureRepo() {
  const cwd = makeRepo({ "app.js": "v1\n" });
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-b", "feature");
  write(cwd, { "app.js": "FEATURE_CHANGE\n" });
  git(cwd, "commit", "-am", "change");
  return { cwd, base };
}

test("a detected branch is not confused with a tag of the same name", () => {
  const { cwd, base } = featureRepo();
  assert.equal(resolveReviewTarget(cwd, {}).nativeBase, "main");
  git(cwd, "tag", "main");
  const target = resolveReviewTarget(cwd, {});
  assert.equal(target.baseRef, "main");
  assert.equal(target.nativeBase, base);
  assert.match(reviewText(cwd, {}, { includeDiff: true }), /FEATURE_CHANGE/);
});

test("a detected remote branch is not confused with a local branch of the same name", () => {
  const { cwd, base } = featureRepo();
  git(cwd, "update-ref", "refs/remotes/origin/main", base);
  git(cwd, "branch", "-D", "main");
  assert.equal(resolveReviewTarget(cwd, {}).nativeBase, "origin/main");
  git(cwd, "branch", "origin/main", "HEAD");
  const target = resolveReviewTarget(cwd, {});
  assert.equal(target.nativeBase, base);
  assert.match(reviewText(cwd, {}, { includeDiff: true }), /FEATURE_CHANGE/);
});

test("a broker record with an unusable endpoint is unreachable", async () => {
  for (const endpoint of [undefined, "x", 5, ""]) {
    assert.equal(await brokers.sendBrokerShutdown(endpoint), "unreachable", String(endpoint));
  }
});

test("a broker record with an unusable endpoint does not fail every review", () => {
  for (const record of ["{}", '{"endpoint":"x"}', '{"endpoint":5}', "[]"]) {
    const cwd = makeRepo({ "app.js": "v1\n" });
    write(cwd, { "app.js": "v2\n" });
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    brokers.saveBrokerSession(cwd, JSON.parse(record));
    const result = run(process.execPath, [SCRIPT, "review"], { cwd, env: buildEnv(binDir) });
    assert.equal(result.status, 0, `${record}\n${result.stderr}`);
    assert.equal(typeof brokers.loadBrokerSession(cwd)?.endpoint, "string", record);
  }
});

test("a session directory that is briefly not empty is removed", (t) => {
  const sessionDir = brokers.createBrokerSessionDir();
  const { rmdirSync } = fs;
  let failures = 2;
  t.mock.method(fs, "rmdirSync", (...args) => {
    if (failures-- > 0) {
      throw Object.assign(new Error("not empty"), { code: "ENOTEMPTY" });
    }
    return rmdirSync(...args);
  });
  brokers.teardownBrokerSession({ sessionDir });
  assert.equal(fs.existsSync(sessionDir), false);
});

test("a mistyped leading option of a review is refused in one argument too", () => {
  for (const raw of ["--bse main", "--bse=main look here", "  --bse main"]) {
    assert.throws(() => parseCommandInput("review", [raw]), /Unknown option: --bse|--bse/, raw);
  }
  assert.deepEqual(parseCommandInput("review", ["-- --bse main"]).positionals, ["--bse main"]);
  assert.deepEqual(parseCommandInput("review", ["check --bse"]).positionals, ["check --bse"]);
  assert.deepEqual(parseCommandInput("adversarial-review", ["--bse main"]).positionals, ["--bse main"]);
  assert.deepEqual(parseCommandInput("task", ["--bse main"]).positionals, ["--bse main"]);
});

test("paths that are links or lie behind one are not listed", (t) => {
  const cwd = makeRepo({ ".gitattributes": "private/* filter=crypt\n", "app.js": "v1\n" });
  write(cwd, { "private/key.txt": "PLAINTEXT\n" });
  fs.symlinkSync(path.join(cwd, "private"), path.join(cwd, "shortcut"), "junction");
  const listed = () => collectAuditContext(cwd, AUDIT).content + reviewText(cwd, {}, { includeDiff: false });
  const text = listed();
  assert.doesNotMatch(text.replace(/## Untracked Files\n\n### [\s\S]*/, ""), /shortcut/);
  assert.match(text, /links or lie behind one are not listed/);
  if (!symlinkOrSkip(t, path.join(cwd, "private", "key.txt"), path.join(cwd, "alias.txt"))) {
    return;
  }
  assert.doesNotMatch(collectAuditContext(cwd, AUDIT).content, /alias\.txt/);
});

test("the two backslashes of a network path at the start of a value are kept", () => {
  for (const [raw, expected] of [
    [String.raw`--cwd=\\server\share`, [String.raw`--cwd=\\server\share`]],
    [String.raw`--cwd \\server\share`, ["--cwd", String.raw`\\server\share`]],
    [String.raw`--cwd="\\server\my share"`, [String.raw`--cwd=\\server\my share`]],
    [String.raw`'\\server\share'`, [String.raw`\\server\share`]],
    [String.raw`a\\b \\ \\"x"`, [String.raw`a\b`, "\\", String.raw`\x`]],
    [String.raw`\\\x`, [String.raw`\\x`]]
  ]) {
    assert.deepEqual(splitRawArgumentString(raw), expected, raw);
  }
});

function voltaShim() {
  if (process.platform !== "win32") {
    return null;
  }
  const where = spawnSync(path.join(process.env.SystemRoot, "System32", "where.exe"), ["node"], { encoding: "utf8" });
  const env = { ...process.env };
  delete env._VOLTA_TOOL_RECURSION;
  const sets = (file) =>
    spawnSync(file, ["-p", "process.env._VOLTA_TOOL_RECURSION ?? ''"], { env, encoding: "utf8" }).stdout?.trim();
  return where.stdout.split(/\r?\n/).find((file) => file.endsWith(".exe") && sets(file)) ?? null;
}

function timePipes(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let exitedAt = null;
    const limit = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error(`the pipes stayed open\n${output}`));
    }, 30000);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("exit", () => (exitedAt = Date.now()));
    child.once("close", (status) => {
      clearTimeout(limit);
      resolve({ status, output, lingered: Date.now() - exitedAt });
    });
  });
}

test("under a Volta shim the pipes of the caller close with the command", async (t) => {
  const shim = voltaShim();
  if (!shim) {
    t.skip("Volta is not installed");
    return;
  }
  const cwd = makeRepo({ "app.js": "v1\n" });
  write(cwd, { "app.js": "v2\n" });
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  delete env._VOLTA_TOOL_RECURSION;
  for (const args of [["review"], ["task", "--background", "look around"]]) {
    const launch = `process.exit(require("node:child_process").spawnSync(${JSON.stringify(process.execPath)}, ${JSON.stringify([SCRIPT, ...args])}, { stdio: "inherit" }).status)`;
    const result = await timePipes(shim, ["-e", launch], { cwd, env });
    assert.equal(result.status, 0, result.output);
    t.diagnostic(`${args[0]}: pipes closed ${result.lingered} ms after the exit`);
    assert.ok(result.lingered < 3000, `${args[0]} ${result.lingered}`);
  }
  assert.equal(typeof brokers.loadBrokerSession(cwd)?.pid, "number");
});
