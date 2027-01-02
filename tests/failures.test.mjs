import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { FILTER_WARNING } from "../plugins/codex/scripts/lib/git.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { ensureBrokerSession, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { listJobs, resolveStateFile, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

function setUp(behavior) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const env = buildEnv(binDir);
  const companion = (args, options = {}) =>
    run(process.execPath, [SCRIPT, ...args], { cwd: repo, env: { ...env, ...options.env }, input: options.input });
  const fakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  companion.env = env;
  return { repo, env, companion, fakeState };
}

const DIRECT = { CODEX_COMPANION_DIRECT: "1" };

for (const [name, env] of [
  ["shared", {}],
  ["direct", DIRECT]
]) {
  test(`a ${name} app-server that dies during a turn fails the run`, () => {
    const { companion } = setUp("dies-mid-turn");
    const result = companion(["task", "do it"], { env });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Codex did not finish this task/);
    assert.match(result.stdout, /exit 3[\s\S]*fake crash/);
  });
}

test("the reason for a failed turn reaches the text, JSON, and stored result", () => {
  const { companion } = setUp("usage-limit");
  for (const args of [["task", "do it"], ["review"], ["adversarial-review"]]) {
    const result = companion(args, { env: DIRECT });
    assert.equal(result.status, 1, args[0]);
    assert.match(result.stdout, /Reason: You have hit your limit\.[\s\S]*usage limit/, args[0]);
  }
  const json = JSON.parse(companion(["task", "--json", "do it"], { env: DIRECT }).stdout);
  assert.equal(json.failure.code, "usageLimitExceeded");
  assert.match(companion(["result"]).stdout, /Codex did not finish this task[\s\S]*You have hit your limit/);
});

test("a shared runtime that another session has just stopped is replaced by a direct one", async () => {
  const { repo, companion } = setUp();
  const endpoint = createBrokerEndpoint(repo);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  try {
    const child = spawn(process.execPath, [SCRIPT, "task", "do it"], {
      cwd: repo,
      env: { ...companion.env, CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint },
      stdio: ["ignore", "ignore", "inherit"]
    });
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0);
  } finally {
    server.close();
  }
});

test("a broker with another connected client refuses to stop", async () => {
  const { repo, env } = setUp();
  const session = await ensureBrokerSession(repo, { env });
  const other = net.createConnection({ path: parseBrokerEndpoint(session.endpoint).path });
  await new Promise((resolve) => other.once("connect", resolve));
  assert.equal(await sendBrokerShutdown(session.endpoint), "busy");
  other.destroy();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await sendBrokerShutdown(session.endpoint), "stopped");
});

test("an error that Codex retries does not fail the run", () => {
  const { companion } = setUp("retries");
  const result = companion(["task", "do it"], { env: DIRECT });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Handled the requested task/);
});

test("a missing or unusable answer is not reported as success", () => {
  for (const [behavior, args, message] of [
    ["empty-answer", ["task", "do it"], /without a final message/],
    ["empty-answer", ["review"], /without returning a review/],
    ["empty-answer", ["review", "check auth"], /did not return a final structured message/],
    ["empty-answer", ["adversarial-review"], /did not return a final structured message/],
    ["invalid-json", ["adversarial-review"], /did not return valid structured JSON/],
    ["invalid-review", ["adversarial-review"], /Unknown verdict: LGTM/]
  ]) {
    const result = setUp(behavior).companion(args, { env: DIRECT });
    assert.equal(result.status, 1, `${behavior} ${args[0]}`);
    assert.match(result.stdout, message);
  }
});

test("Unicode line separators in an answer are kept", () => {
  const result = setUp("line-separators").companion(["task", "do it"], { env: DIRECT });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "first\u2028second\u2029third\n");
});

test("text after the options is never read as an option", () => {
  const { companion, fakeState } = setUp();
  const prompt = "explain what --write does in C:\\src\\new\n  and  'why'";
  for (const args of [[prompt], ["--effort", "low", ...["explain", "--write"]], [`--effort low ${prompt}`]]) {
    const result = companion(["task", ...args], { env: DIRECT });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fakeState().lastTurnStart.prompt, `${prompt}\n\n${FILTER_WARNING}`);
  assert.ok(listJobsOf(companion).every((job) => job.write === false));
});

function listJobsOf(companion) {
  const report = JSON.parse(companion(["status", "--all", "--json"]).stdout);
  return [report.latestFinished, ...report.recent];
}

test("wrong options are reported before Codex starts", () => {
  const { companion } = setUp();
  for (const [args, message] of [
    [["task", "--model", "spark", "x"], /retired on 2026-09-14/],
    [["task", "--effort", "huge", "x"], /Use one of: none, .*ultra/],
    [["task", "--prompt-file", "a.txt", "x"], /not both/],
    [["task", "--cwd", "missing", "x"], /Directory not found/],
    [["review", "--base", "missing"], /Unknown base ref "missing"/],
    [["review", "--base="], /Missing value for --base/],
    [["review", "--effort", "huge"], /Unsupported reasoning effort "huge"/],
    [["adversarial-review", "--language", "not a tag"], /not a language tag/],
    [["review", "--scope", "staged"], /Unsupported review scope "staged"[\s\S]*or pass --base <ref>/],
    [["adversarial-review", "--scope", "staged"], /Unsupported review scope "staged"[\s\S]*or pass --base <ref>/]
  ]) {
    const result = companion(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message);
  }
  assert.match(companion(["task", "--help"]).stdout, /^Usage:/);
});

test("an audit of a diff is refused before Codex starts", () => {
  const { companion, fakeState } = setUp();
  for (const args of [["audit", "--base", "main"], ["audit", "--scope", "working-tree"], ["audit", "--base main auth"]]) {
    const result = companion(args, { env: DIRECT });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr.length ? result.stderr : result.stdout, /entire repository[\s\S]*\/codex:adversarial-review/);
  }
  assert.throws(fakeState, /ENOENT/);
});

test("the review language is passed to Codex", () => {
  const { companion, fakeState } = setUp();
  const result = companion(["adversarial-review", "--language", "ja", "--effort", "max"], { env: DIRECT });
  assert.equal(result.status, 0, result.stdout);
  assert.match(fakeState().lastTurnStart.prompt, /in Japanese \(ja\)/);
  assert.equal(fakeState().lastTurnStart.effort, "max");
});

test("a program in the reviewed repository is not started as Codex or Git", () => {
  const { repo, companion } = setUp();
  const marker = path.join(repo, "started");
  for (const name of ["codex.cmd", "git.cmd", "codex", "git"]) {
    fs.writeFileSync(path.join(repo, name), name.endsWith(".cmd") ? `@echo x> "${marker}"\r\n` : `#!/bin/sh\necho x > "${marker}"\n`, {
      mode: 0o755
    });
  }
  assert.equal(companion(["review"], { env: DIRECT }).status, 0);
  assert.equal(fs.existsSync(marker), false);
});

test("a job whose process is gone is reported as failed", () => {
  const { repo, companion } = setUp();
  const gone = run(process.execPath, ["-e", "console.log(process.pid)"]);
  upsertJob(repo, { id: "task-gone", status: "running", jobClass: "task", pid: Number(gone.stdout) });
  const result = companion(["result", "task-gone"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /process stopped before the job finished/);
});

test("cancel leaves a program alone that reuses the recorded process id", async () => {
  const { repo, companion } = setUp();
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    upsertJob(repo, {
      id: "task-reused",
      status: "running",
      jobClass: "task",
      pid: other.pid,
      pidRecordedAt: "2026-01-01T00:00:00.000Z"
    });
    assert.equal(companion(["cancel", "task-reused"]).status, 1);
    assert.equal(other.exitCode, null);
    assert.equal(listJobs(repo)[0].status, "failed");
  } finally {
    other.kill();
  }
});

test("parallel writers do not lose jobs", async () => {
  const repo = makeTempDir();
  const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const source = `const { upsertJob } = await import(${JSON.stringify(stateModule)});
    for (let i = 0; i < 5; i += 1) upsertJob(process.argv[1], { id: process.argv[2] + i, status: "running" });`;
  const exits = ["a", "b", "c", "d", "e", "f"].map(
    (name) =>
      new Promise((resolve) => {
        spawn(process.execPath, ["--input-type=module", "-e", source, repo, name], { stdio: "inherit" }).once("close", resolve);
      })
  );
  assert.deepEqual(await Promise.all(exits), [0, 0, 0, 0, 0, 0]);
  assert.equal(new Set(listJobs(repo).map((job) => job.id)).size, 30);
});

test("session end stops the jobs of a directory that no longer exists", async () => {
  const gone = path.join(makeTempDir("codex-plugin-test-"), "codex-plugin-test-removed");
  const job = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
  const exited = new Promise((resolve) => job.once("exit", resolve));
  try {
    upsertJob(gone, { id: "task-1", status: "running", jobClass: "task", sessionId: "ended", pid: job.pid });
    const hook = run(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs"), "SessionEnd"], {
      env: process.env,
      input: JSON.stringify({ cwd: gone, session_id: "ended" })
    });
    assert.equal(hook.status, 0, hook.stderr);
    await exited;
  } finally {
    job.kill();
    fs.rmSync(path.dirname(resolveStateFile(gone)), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a damaged job list is kept aside", () => {
  const repo = makeTempDir();
  upsertJob(repo, { id: "task-1", status: "completed" });
  const stateFile = resolveStateFile(repo);
  fs.writeFileSync(stateFile, "{ broken");
  assert.deepEqual(listJobs(repo), []);
  assert.equal(fs.readFileSync(stateFile, "utf8"), "{ broken");
  upsertJob(repo, { id: "task-2", status: "completed" });
  assert.deepEqual(listJobs(repo).map((job) => job.id), ["task-2"]);
  const aside = fs.readdirSync(path.dirname(stateFile)).find((name) => name.startsWith("state.json.corrupt-"));
  assert.equal(fs.readFileSync(path.join(path.dirname(stateFile), aside), "utf8"), "{ broken");
  fs.writeFileSync(stateFile, "{ broken again");
  updateJob(repo, "task-2", { status: "failed" });
  assert.equal(fs.readdirSync(path.dirname(stateFile)).filter((name) => name.startsWith("state.json.corrupt-")).length, 2);
});

test("a finished job is not overwritten by a late update", () => {
  const repo = makeTempDir();
  upsertJob(repo, { id: "task-1", status: "cancelled" });
  writeJobFile(repo, "task-1", { id: "task-1", status: "cancelled" });
  const updated = updateJob(repo, "task-1", { status: "completed" }, { when: (job) => job?.status === "running" });
  assert.equal(updated, false);
  assert.equal(listJobs(repo)[0].status, "cancelled");
});
