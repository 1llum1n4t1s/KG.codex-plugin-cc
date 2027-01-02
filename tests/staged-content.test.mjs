import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";

const CIPHERS = { text: "tr A-Z a-z", binary: "printf '\\000GITCRYPT\\000'; tr A-Z a-z" };

function git(cwd, ...args) {
  const result = run("git", args, { cwd, shell: false });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function write(cwd, name, text) {
  fs.writeFileSync(path.join(cwd, name), text);
}

function makeRepo(cipher, files = {}) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  git(cwd, "config", "core.autocrlf", "false");
  git(cwd, "config", "filter.crypt.clean", CIPHERS[cipher]);
  write(cwd, ".gitattributes", "*.key filter=crypt\n");
  write(cwd, "a.key", "PLAIN_SECRET\n");
  for (const [name, text] of Object.entries(files)) {
    write(cwd, name, text);
  }
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(cwd, "a.key"), past, past);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "init");
  git(cwd, "branch", "-M", "main");
  return cwd;
}

function texts(cwd, options) {
  return [true, false].map((includeDiff) => {
    const context = collectReviewContext(cwd, resolveReviewTarget(cwd, options), { includeDiff });
    return { includeDiff, content: context.content, guidance: context.collectionGuidance, lists: context.fileLists };
  });
}

const withheldBlock = (lists) => /<withheld_files_(\w+)>\n([\s\S]*?)\n<\/withheld_files_\1>/.exec(lists)?.[2] ?? "";
const changedBlock = (lists) => new RegExp(`<changed_files_(\\w+)>\\n([\\s\\S]*?)\\n</changed_files_\\1>`).exec(lists)[2];
const isWithheld = (lists, name) => withheldBlock(lists).split("\n").includes(JSON.stringify(name));

function writeOld(cwd, name, text) {
  write(cwd, name, text);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(cwd, name), past, past);
}

function touch(cwd, name) {
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(cwd, name), later, later);
}

function suggestedDiffs(guidance) {
  return [...guidance.matchAll(/`git (diff --no-ext-diff [^`]*)`/g)].map(([, command]) =>
    command.match(/'[^']*'|\S+/g).map((part) => part.replace(/^'(.*)'$/, "$1"))
  );
}

function assertNoPlaintext(cwd, options, unreadable) {
  let collected;
  try {
    collected = texts(cwd, options);
  } catch (error) {
    assert.match(error.message, /Nothing was sent to Codex/);
    assert.doesNotMatch(error.message, /PLAIN_/);
    for (const name of unreadable) {
      assert.ok(error.message.includes(JSON.stringify(name)), error.message);
    }
    return;
  }
  for (const { content, guidance, lists } of collected) {
    assert.doesNotMatch(content + guidance + lists, /PLAIN_/);
    for (const name of unreadable) {
      assert.ok(isWithheld(lists, name), lists);
    }
    assert.deepEqual(suggestedDiffs(guidance), [], guidance);
  }
}

function advanceMain(cwd, name, text) {
  git(cwd, "symbolic-ref", "HEAD", "refs/heads/main");
  git(cwd, "read-tree", "main");
  writeOld(cwd, name, text);
  git(cwd, "add", name);
  git(cwd, "commit", "-m", "main moves on");
  git(cwd, "symbolic-ref", "HEAD", "refs/heads/feature");
  git(cwd, "read-tree", "feature");
}

test("a committed diff looks like the one git shows", () => {
  const cwd = makeRepo("text");
  write(cwd, ".gitattributes", "*.key filter=crypt\n*.off -diff\n*.wide diff\n*.conv diff=conv\n*.crlf text eol=crlf\n");
  git(cwd, "config", "diff.conv.textconv", "echo converted");
  const names = ["data.off", "utf16.wide", "plain.conv", "lines.crlf"];
  const body = (word) => [`${word}\n`, Buffer.from(`\ufeff${word}\n`, "utf16le"), `${word}\n`, `${word}\r\n`];
  names.forEach((name, index) => write(cwd, name, body("before")[index]));
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "files");
  git(cwd, "checkout", "-b", "feature");
  names.forEach((name, index) => write(cwd, name, body("after")[index]));
  git(cwd, "commit", "-am", "change");
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none"];
  const expected = git(cwd, "diff", "--binary", "--submodule=short", ...flags, "main..feature");
  const [inline, summary] = texts(cwd, { base: "main" });
  assert.ok(inline.content.includes(expected), `${expected}\n---\n${inline.content}`);
  assert.ok(summary.content.includes("data.off"), summary.content);
});

for (const mode of ["staged", "committed"]) {
  test(`a ${mode} diff of a partial clone with a relative remote fetches what it needs`, () => {
    const parent = makeTempDir();
    const server = path.join(parent, "server");
    const clone = path.join(parent, "clone");
    fs.mkdirSync(server);
    initGitRepo(server);
    git(server, "config", "uploadpack.allowFilter", "true");
    git(server, "config", "uploadpack.allowAnySHA1InWant", "true");
    for (const word of ["OLDER", "NEWER"]) {
      write(server, "app.js", `${word}\n`);
      git(server, "add", ".");
      git(server, "commit", "-m", word);
    }
    git(parent, "clone", "--no-local", "--filter=blob:none", `file://${server.replaceAll("\\", "/")}`, "clone");
    git(clone, "remote", "set-url", "origin", "../server");
    if (mode === "staged") {
      git(clone, "reset", "--soft", "HEAD~1");
    }
    const options = mode === "staged" ? {} : { base: "HEAD~1" };
    const context = collectReviewContext(clone, resolveReviewTarget(clone, options), { includeDiff: true });
    assert.match(context.content, /-OLDER/);
    assert.match(context.content, /\+NEWER/);
  });
}

test("a repository without a filter still gets the diff commands", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["one.txt", "two.txt", "three.txt"]) {
    write(cwd, name, "before\n");
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "init");
  for (const name of ["one.txt", "two.txt", "three.txt"]) {
    write(cwd, name, "after\n");
  }
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));
  assert.equal(context.inputMode, "self-collect");
  assert.equal(suggestedDiffs(context.collectionGuidance).length, 2, context.collectionGuidance);
  assert.doesNotMatch(context.collectionGuidance, /do not run git commands/);
});

test("a name that would be rewritten in the prompt is not put into a command", () => {
  for (const name of ["a\u200bb.bin", "\u2764\u200d\u2764.bin", "it\u2019s.bin"]) {
    const cwd = makeRepo("text");
    git(cwd, "config", "--remove-section", "filter.crypt");
    write(cwd, ".gitattributes", "*.bin filter=lfs\n");
    git(cwd, "config", "filter.lfs.clean", "cat");
    git(cwd, "config", "filter.lfs.process", "");
    git(cwd, "config", "filter.lfs.required", "false");
    write(cwd, name, "one\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "binary");
    write(cwd, name, "two\n");
    const [, { guidance }] = texts(cwd, {});
    assert.equal(guidance.includes(name), false, guidance);
  }
});

test("a branch with 130,000 changed files is collected", () => {
  const cwd = makeRepo("text");
  git(cwd, "checkout", "-b", "feature");
  write(cwd, "one.txt", "same\n");
  const blob = git(cwd, "hash-object", "-w", "one.txt");
  const entries = Array.from({ length: 130_000 }, (_, index) => `100644 ${blob}\tmany/${index}\n`).join("");
  const added = run("git", ["update-index", "--index-info"], { cwd, shell: false, input: entries });
  assert.equal(added.status, 0, added.stderr);
  git(cwd, "commit", "-q", "-m", "many");
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }), { includeDiff: false });
  assert.equal(context.fileCount, 130_000);
});

function amendedMove(cipher, driver, content = "PLAIN_ADDED\n") {
  const cwd = makeRepo(cipher);
  git(cwd, "config", "--remove-section", "filter.crypt");
  git(cwd, "config", `filter.${driver}.clean`, CIPHERS[cipher]);
  write(cwd, ".gitattributes", `*.key filter=${driver}\n`);
  git(cwd, "commit", "-q", "--allow-empty", "-am", "driver");
  git(cwd, "checkout", "-q", "-b", "feature");
  writeOld(cwd, "b.key", content);
  git(cwd, "add", "b.key");
  git(cwd, "commit", "-qm", "add");
  git(cwd, "mv", "b.key", "plain.txt");
  git(cwd, "commit", "-q", "--amend", "-m", "moved");
  return cwd;
}

function restoredFromHistory(variant) {
  const cwd = makeRepo("text");
  git(cwd, "config", "filter.crypt.smudge", "tr a-z A-Z");
  if (variant === "a deleted name") {
    git(cwd, "rm", "-q", "a.key");
    git(cwd, "commit", "-qm", "delete");
  } else {
    write(cwd, "a.key", "PLAIN_TWO\n");
    git(cwd, "commit", "-qam", "second");
  }
  git(cwd, "checkout", "-q", "-b", "feature");
  git(cwd, "checkout", "main~1", "--", "a.key");
  assert.match(fs.readFileSync(path.join(cwd, "a.key"), "utf8"), /PLAIN_SECRET/);
  git(cwd, "mv", "a.key", "old.txt");
  git(cwd, "commit", "-qm", "moved");
  touch(cwd, "old.txt");
  if (variant === "a file no longer tracked") {
    git(cwd, "rm", "-q", "--cached", "old.txt");
  }
  return cwd;
}
