import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import * as brokers from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { parseCommandInput } from "../plugins/codex/scripts/lib/command-input.mjs";
import { collectAuditContext, collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import * as states from "../plugins/codex/scripts/lib/state.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");
const DIRECT = { CODEX_COMPANION_DIRECT: "1" };
const WARNING = /git filter other than lfs, such as git-crypt, can contain decrypted secrets, so do not read it/;

function git(cwd, ...args) {
  const result = run("git", args, { cwd, shell: false });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function write(cwd, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(cwd, name), text);
  }
}

function makeRepo(files) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  write(cwd, files);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "init");
  return cwd;
}

const FILTER = "*.secret filter=crypt\n";

function splitAttributes(side) {
  const cwd = makeRepo({ ".gitattributes": side === "tree" ? FILTER : "\n", "old.secret": "v1\n" });
  git(cwd, "branch", "attrs");
  write(cwd, { ".gitattributes": side === "tree" ? "\n" : FILTER });
  git(cwd, "commit", "-am", "worktree attributes");
  write(cwd, { "old.secret": "TRACKED_PLAINTEXT\n", "new.secret": "UNTRACKED_PLAINTEXT\n" });
  return cwd;
}

function reviewText(cwd, options = {}) {
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), options);
  return [context.content, context.collectionGuidance, context.fileLists].join("\n");
}

function withVariable(name, value, action) {
  process.env[name] = value;
  try {
    return action();
  } finally {
    delete process.env[name];
  }
}

function filteredRepo() {
  return makeRepo({
    ".gitattributes": "*.secret filter=crypt\n*.big filter=lfs\n",
    "hidden.secret": "v1\n",
    "large.big": "v1\n",
    "app.js": "v1\n"
  });
}

function assertListsWithheld(context) {
  const withheld = /<withheld_files_(\w+)>\n([\s\S]*?)\n<\/withheld_files_\1>/.exec(context.fileLists);
  assert.ok(withheld[2].includes('"hidden.secret"'), context.fileLists);
  const rest = [context.content, context.collectionGuidance, context.fileLists.replace(withheld[0], "")].join("\n");
  assert.doesNotMatch(rest, /hidden\.secret/);
  assert.match(rest, /large\.big/);
  assert.match(rest, /app\.js/);
  assert.match(context.collectionGuidance, WARNING);
}

test("untracked files over the limit come with the filter warning", () => {
  const cwd = makeRepo({ ".gitattributes": FILTER });
  write(cwd, { "a.txt": "x".repeat(100), "b.txt": "y\n", "z.secret": "v1\n" });
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxUntrackedBytes: 10 });
  assert.match(context.content, /more untracked file/);
  assert.match(context.collectionGuidance, WARNING);
});

function setUp(behavior) {
  const repo = makeRepo({ "a.txt": "one\n" });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  write(repo, { "a.txt": "two\n" });
  const env = buildEnv(binDir);
  const companion = (args, options = {}) =>
    run(process.execPath, [SCRIPT, ...args], { cwd: repo, env: { ...env, ...options.env }, input: options.input });
  const succeed = (args, options) => {
    const result = companion(args, options);
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}${result.stdout}`);
    return result;
  };
  const fakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, binDir, env, companion, succeed, fakeState };
}

test("every prompt of our own warns about filtered files", () => {
  const { succeed, fakeState } = setUp();
  for (const args of [["task", "do it"], ["adversarial-review"], ["audit"], ["review", "focus"]]) {
    succeed(args);
    assert.match(fakeState().lastTurnStart.prompt, WARNING, args.join(" "));
  }
});

test("only plain language tags are accepted", () => {
  const { companion, succeed } = setUp();
  for (const tag of ["en-u-ca-gregory", "en-x-a"]) {
    assert.match(companion(["review", "--language", tag]).stderr, /is not a language tag/, tag);
  }
  for (const tag of ["ja", "JA", "zh-hant-tw", "de-DE-1996"]) {
    succeed(["review", "--language", tag]);
  }
});

test("options that a command does not take are refused", () => {
  const { companion } = setUp();
  for (const [args, message] of [
    [["review", "--bse", "main"], /Unknown option: --bse.*after --/],
    [["review", "--write"], /--write is not accepted.*after --/],
    [["task", "--base", "main"], /--base is not accepted.*after --/],
    [["adversarial-review", "--source=My Files", "x"], /--source is not accepted.*after --/],
    [["task", "--json --all"], /--all is not accepted.*after --/],
    [["setup", "--enable-reveiw-gate"], /--enable-reveiw-gate is not accepted by this command\.\n/],
    [["setup", "now"], /Unexpected argument: now/],
    [["status", "--jsn"], /--jsn is not accepted by this command\.\n/],
    [["result", "task-1", "task-2"], /Unexpected argument: task-2/],
    [["cancel", "--bse main"], /--bse is not accepted by this command\.\n/],
    [["transfer", "--source", "", "foo"], /Missing value for --source/],
    [["transfer", "--source '' foo"], /Missing value for --source/],
    [["review", "--base", "  "], /Missing value for --base/]
  ]) {
    const result = companion(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
  }
});

test("the forms that commands, agents, hooks, and the MCP server pass are accepted", () => {
  for (const [command, argv, options, positionals] of [
    ["setup", ["--json"], { json: true }, []],
    ["setup", ["--json", "--enable-review-gate"], { json: true, "enable-review-gate": true }, []],
    ["status", [""], {}, []],
    ["status", ["task-1 --wait --timeout-ms 5 --all"], { wait: true, "timeout-ms": "5", all: true }, ["task-1"]],
    ["result", ["task-1"], {}, ["task-1"]],
    ["cancel", [""], {}, []],
    ["transfer", ["--source 'C:/a b.jsonl'"], { source: "C:/a b.jsonl" }, []],
    ["task-resume-candidate", ["--json"], { json: true }, []],
    ["task", ["--write", "--model", "m", "--effort", "high"], { write: true, model: "m", effort: "high" }, []],
    ["task", ["--json"], { json: true }, []],
    ["task", ["--background", "--resume-last"], { background: true, "resume-last": true }, []],
    ["task-worker", ["--cwd", "C:/a b", "--job-id", "task-1"], { cwd: "C:/a b", "job-id": "task-1" }, []],
    ["review", ["--wait", "--language", "ja", "--", "--bse is wrong"], { wait: true, language: "ja" }, ["--bse is wrong"]],
    ["adversarial-review", ["--base", "main", "--", "--write"], { base: "main" }, ["--write"]],
    ["imagine", ["--json", "--image=a.png", "--output", "o", "--", "a cat"], { json: true, image: ["a.png"], output: "o" }, ["a cat"]],
    ["review", ['--json --cwd="C:/My Files" --scope branch'], { json: true, cwd: "C:/My Files", scope: "branch" }, []],
    ["adversarial-review", ["--write=true の扱いを直して"], {}, ["--write=true の扱いを直して"]],
    ["task", ["--scope is broken"], {}, ["--scope is broken"]],
    ["adversarial-review", ["--bogus", "x"], {}, ["--bogus", "x"]],
    ["task", ["fix", "--base"], {}, ["fix", "--base"]]
  ]) {
    assert.deepEqual(parseCommandInput(command, argv), { options, positionals }, `${command} ${argv.join(" ")}`);
  }
});

test("a second write of the queued record does not fail a running job", async () => {
  const { repo, env } = setUp();
  const preload = path.join(makeTempDir(), "fail-second-write.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
if (process.argv.includes("--background")) {
  const rename = fs.renameSync;
  let writes = 0;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith("state.json") && ++writes === 2) {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return rename(from, to);
  };
}
`
  );
  const result = run(process.execPath, ["--preload", preload, SCRIPT, "task", "--background", "--json", "do it"], {
    cwd: repo,
    env
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const { jobId } = JSON.parse(result.stdout);
  const deadline = Date.now() + 20000;
  let job = null;
  while (job?.status !== "completed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    job = states.listJobs(repo).find((item) => item.id === jobId);
  }
  assert.equal(job?.status, "completed");
});

test("a thread with a system error is not inferred to be complete", () => {
  const { companion } = setUp("system-error");
  const result = companion(["task", "do it"], { env: DIRECT });
  assert.equal(result.status, 1, result.stdout);
});

test("cancelling a direct task does not interrupt the shared broker", async () => {
  const { repo, binDir, env, succeed, fakeState } = setUp();
  succeed(["review"]);
  assert.ok(brokers.loadBrokerSession(repo));
  installFakeCodex(binDir, "never-ends");
  const child = spawn(process.execPath, [SCRIPT, "task", "do it"], { cwd: repo, env: { ...env, ...DIRECT }, stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const deadline = Date.now() + 20000;
    let job = null;
    while (!job?.turnId && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      job = states.listJobs(repo).find((item) => item.jobClass === "task");
    }
    assert.ok(job?.turnId);
    const payload = JSON.parse(succeed(["cancel", job.id, "--json"]).stdout);
    assert.equal(payload.turnInterruptAttempted, false);
    assert.equal(fakeState().lastInterrupt, null);
  } finally {
    child.kill();
    await closed;
  }
});

test("stopping an old broker removes its folder", () => {
  const { repo, succeed } = setUp();
  succeed(["task", "first"]);
  succeed(["review"]);
  const { stamp, ...session } = brokers.loadBrokerSession(repo);
  brokers.saveBrokerSession(repo, session);
  succeed(["task", "--resume", "follow up"]);
  assert.equal(fs.existsSync(session.logFile), false);
  assert.equal(fs.existsSync(session.sessionDir), false);
});

const promptText = (context) => [context.content, context.collectionGuidance, context.fileLists].join("\n");
const listedNames = (context, kind) =>
  new RegExp(`<${kind}_(\\w+)>\\n([\\s\\S]*?)\\n</${kind}_\\1>`).exec(context.fileLists)[2].split("\n");

function linkOutside(cwd) {
  const outside = makeTempDir();
  write(outside, { "x.txt": "x\n" });
  fs.symlinkSync(outside, path.join(cwd, "out-link"), "junction");
}

function collectWorkingTree(cwd, options) {
  return collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), options);
}

test("a link is not followed and does not forbid diffs", () => {
  const cwd = makeRepo({ "app.js": "v1\n" });
  write(cwd, { "app.js": "changed\n" });
  linkOutside(cwd);
  const context = collectWorkingTree(cwd);
  assert.doesNotMatch(context.collectionGuidance, /do not run git commands/);
  assert.match(promptText(context), /Do not follow (them|links)/);
});

test("the whole prompt has one limit", () => {
  const cwd = makeRepo({ "app.js": "v1\n" });
  for (let index = 0; index < 100; index += 1) {
    write(cwd, { [`${"n".repeat(60)}${index}.js`]: "x".repeat(200) });
  }
  const limits = { maxTotalBytes: 4096 };
  for (const context of [collectWorkingTree(cwd, limits), collectAuditContext(cwd, { mode: "repository" }, limits)]) {
    assert.ok(promptText(context).length < 12000, String(promptText(context).length));
    assert.match(promptText(context), /Listed \d+ of \d+/);
  }
});

test("small diffs are kept when many large diffs do not fit", () => {
  const large = Array.from({ length: 200 }, (_, index) => `a${String(index).padStart(3, "0")}.js`);
  const small = ["z1.js", "z2.js", "z3.js"];
  const cwd = makeRepo(Object.fromEntries([...large, ...small].map((file) => [file, "v1\n"])));
  write(cwd, Object.fromEntries(large.map((file) => [file, "a line that fills the budget of the diff\n".repeat(250)])));
  write(cwd, Object.fromEntries(small.map((file) => [file, `SMALL_${file}\n`])));
  write(cwd, { "a000.js": "SMALL_FIRST\n" });
  linkOutside(cwd);
  const context = collectWorkingTree(cwd, { includeDiff: true, maxInlineDiffBytes: 8192 });
  for (const file of small) {
    assert.match(context.content, new RegExp(`\\+SMALL_${file}`));
  }
  assert.ok(context.content.indexOf("+SMALL_FIRST") < context.content.indexOf("+SMALL_z1.js"));
  assert.equal(listedNames(context, "unlisted_files").includes('"z1.js"'), false);
  assert.ok(listedNames(context, "unlisted_files").includes('"a001.js"'));
});

test("a base without a common ancestor is named as such", () => {
  const cwd = makeRepo({ "app.js": "v1\n" });
  git(cwd, "branch", "-M", "work");
  git(cwd, "checkout", "-q", "--orphan", "other");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "other");
  git(cwd, "checkout", "-q", "work");
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), ...DIRECT };
  const review = run(process.execPath, [SCRIPT, "adversarial-review", "--base", "other"], { cwd, env });
  assert.equal(review.status, 1);
  assert.match(review.stdout + review.stderr, /No common ancestor/);
});
