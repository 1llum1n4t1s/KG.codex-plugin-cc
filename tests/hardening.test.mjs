import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import * as brokers from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { buildPersistentTaskThreadName } from "../plugins/codex/scripts/lib/codex.mjs";
import * as jobs from "../plugins/codex/scripts/lib/job-control.mjs";
import * as processes from "../plugins/codex/scripts/lib/process.mjs";
import * as states from "../plugins/codex/scripts/lib/state.mjs";
import { FILTER_WARNING } from "../plugins/codex/scripts/lib/git.mjs";
import { renderCancelReport, renderJobStatusReport, renderStatusReport, renderStoredJobResult } from "../plugins/codex/scripts/lib/render.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const DIRECT = { CODEX_COMPANION_DIRECT: "1" };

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
  const succeed = (args, options) => {
    const result = companion(args, options);
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}${result.stdout}`);
    return result;
  };
  return { repo, binDir, env, companion, succeed, fakeState };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out");
    await sleep(50);
  }
}

function idleProcess() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
}

function deadPid() {
  return Number(run(process.execPath, ["-e", "console.log(process.pid)"]).stdout);
}

async function holdBroker(session) {
  const socket = net.createConnection({ path: parseBrokerEndpoint(session.endpoint).path });
  await new Promise((resolve) => socket.once("connect", resolve));
  return socket;
}

for (const [first, second, sandbox] of [
  [["--write"], [], "read-only"],
  [[], ["--write"], "workspace-write"]
]) {
  test(`a resumed task gets the requested sandbox: ${sandbox}`, () => {
    const { succeed, fakeState } = setUp();
    succeed(["task", ...first, "first"]);
    succeed(["task", "--resume", ...second, "follow up"]);
    assert.equal(fakeState().lastTurnStart.sandbox, sandbox);
  });
}

test("a task is resumed while the shared broker is in use", async () => {
  const { repo, succeed, fakeState } = setUp();
  succeed(["review"]);
  const other = await holdBroker(brokers.loadBrokerSession(repo));
  try {
    succeed(["task", "--write", "first"]);
    succeed(["task", "--resume", "follow up"]);
    assert.equal(fakeState().lastTurnStart.sandbox, "read-only");
  } finally {
    other.destroy();
  }
});

test("a resume stops an old broker that has no stamp", async () => {
  const { repo, succeed } = setUp();
  succeed(["task", "first"]);
  succeed(["review"]);
  const { stamp, ...session } = brokers.loadBrokerSession(repo);
  brokers.saveBrokerSession(repo, session);
  succeed(["task", "--resume", "follow up"]);
  await waitUntil(() => !processes.isProcessAlive(session.pid));
});

test("a finished turn is released", () => {
  const { succeed, fakeState } = setUp();
  succeed(["task", "do it"]);
  succeed(["review"]);
  assert.equal(fakeState().unsubscribed.length, 2);
});

for (const env of [{}, DIRECT]) {
  test(`a turn that fails after its answer is not reported as success (${env === DIRECT ? "direct" : "shared"})`, () => {
    const { companion } = setUp("late-failed-completion");
    const result = companion(["adversarial-review"], { env });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /failed after the answer/);
  });
}

test("an inferred completion keeps the error of the turn", () => {
  const { companion } = setUp("error-without-completion");
  const result = companion(["task", "do it"], { env: DIRECT });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /failed without completion/);
});

test("a second turn of a subagent is waited for", () => {
  const { succeed } = setUp("subagent-second-turn");
  assert.match(succeed(["task", "do it"], { env: DIRECT }).stdout, /^Handled the requested task/);
});

test("the latest task thread is found without a job record", () => {
  const { repo, succeed } = setUp();
  succeed(["task", "first"]);
  fs.rmSync(states.resolveStateFile(repo));
  succeed(["task", "--resume", "follow up"]);
});

test("a boolean option only takes true or false", () => {
  const { companion, fakeState } = setUp();
  for (const option of ["--write=no", "--write="]) {
    const result = companion(["task", option, "x"]);
    assert.equal(result.status, 1, option);
    assert.match(result.stderr, /--write takes only true or false/);
  }
  assert.throws(fakeState, /ENOENT/);
});

test("only quotes around the whole text are removed", () => {
  const { succeed, fakeState } = setUp();
  for (const [raw, prompt] of [
    ['--effort low "do \\"this\\""', 'do "this"'],
    ['--effort low "unclosed text', '"unclosed text'],
    ['--effort low "a"b', '"a"b']
  ]) {
    succeed(["task", raw], { env: DIRECT });
    assert.equal(fakeState().lastTurnStart.prompt, `${prompt}\n\n${FILTER_WARNING}`, raw);
  }
});

test("the plugin data directory of this plugin comes first", () => {
  const workspace = makeTempDir();
  const [own, other] = [makeTempDir(), makeTempDir()];
  const saved = { ...process.env };
  process.env.CODEX_COMPANION_PLUGIN_DATA = own;
  process.env.CLAUDE_PLUGIN_DATA = other;
  try {
    assert.ok(states.resolveStateDir(workspace).startsWith(path.join(own, "state")));
  } finally {
    for (const name of ["CODEX_COMPANION_PLUGIN_DATA", "CLAUDE_PLUGIN_DATA"]) {
      delete process.env[name];
      if (saved[name] !== undefined) {
        process.env[name] = saved[name];
      }
    }
  }
});

test("a broker of another Codex version is replaced", () => {
  const { repo, binDir, succeed, fakeState } = setUp();
  succeed(["review"]);
  const first = brokers.loadBrokerSession(repo);
  fs.writeFileSync(path.join(binDir, "codex-version.txt"), "codex-cli next\n");
  succeed(["review"]);
  assert.notEqual(brokers.loadBrokerSession(repo).pid, first.pid);
  assert.equal(fakeState().appServerStarts, 2);
});

test("a broker of another version that is in use is left alone", async () => {
  const { repo, binDir, succeed, fakeState } = setUp();
  succeed(["review"]);
  const first = brokers.loadBrokerSession(repo);
  const other = await holdBroker(first);
  try {
    fs.writeFileSync(path.join(binDir, "codex-version.txt"), "codex-cli next\n");
    succeed(["review"]);
    succeed(["setup"]);
    assert.equal(brokers.loadBrokerSession(repo).pid, first.pid);
    assert.equal(fakeState().appServerStarts, 3);
  } finally {
    other.destroy();
  }
});

for (const [name, file] of [
  ["auth.json changes", "home/auth.json"],
  ["the broker still says signed out", "bin/signed-in"]
]) {
  test(`setup sees a sign-in when ${name}`, () => {
    const { binDir, companion, succeed } = setUp("login-later");
    const home = makeTempDir();
    const env = { CODEX_HOME: home };
    succeed(["review"], { env });
    assert.equal(companion(["setup", "--json"], { env }).status, 1);
    fs.writeFileSync(file.startsWith("home/") ? path.join(home, "auth.json") : path.join(binDir, "signed-in"), "{}");
    assert.equal(JSON.parse(succeed(["setup", "--json"], { env }).stdout).auth.loggedIn, true);
  });
}

test("the shared state directory has to belong to this user", () => {
  const directory = (uid, mode) => ({ isDirectory: () => true, uid, mode });
  assert.equal(states.privateRootProblem(directory(1, 0o40700), 1), null);
  assert.equal(states.privateRootProblem(directory(2, 0o40700), 1), "owner");
  assert.equal(states.privateRootProblem(directory(1, 0o40755), 1), "mode");
  assert.equal(states.privateRootProblem({ isDirectory: () => false, uid: 1, mode: 0o100600 }, 1), "owner");
});

test("a broker that stops removes its record and its directory", async () => {
  const { repo, env } = setUp();
  const session = await brokers.ensureBrokerSession(repo, { env });
  assert.equal(await brokers.sendBrokerShutdown(session.endpoint), "stopped");
  await waitUntil(() => !processes.isProcessAlive(session.pid));
  assert.equal(brokers.loadBrokerSession(repo) === null, !fs.existsSync(session.sessionDir));
  assert.equal(fs.existsSync(session.pidFile), false);
});

test("a broker whose process is gone is not reported as shared", () => {
  const repo = makeTempDir();
  brokers.saveBrokerSession(repo, { endpoint: "unix:/tmp/gone.sock", pid: deadPid() });
  const result = run(process.execPath, [SCRIPT, "status"], { cwd: repo });
  assert.match(result.stdout, /Session runtime: direct startup/);
});

test("only the end of the app-server's error output is kept", async () => {
  const { repo, env } = setUp("stderr-flood");
  const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env });
  try {
    await waitUntil(() => client.stderr.endsWith("end of the flood\n"));
    assert.ok(client.stderr.length <= 64 * 1024, String(client.stderr.length));
  } finally {
    await client.close();
  }
});

test("a client that never got a socket can be closed", { timeout: 5000 }, async () => {
  const repo = makeTempDir();
  await assert.rejects(CodexAppServerClient.connect(repo, { brokerEndpoint: "bogus:endpoint" }));
});

for (const [behavior, message] of [
  ["empty-answer", /without a final message[\s\S]*without a review/],
  ["line-separators", /unexpected answer[\s\S]*without a review/],
  ["usage-limit", /hit your limit[\s\S]*without a review/]
]) {
  test(`the stop hook allows the stop without a usable review: ${behavior}`, () => {
    const { repo, env, succeed } = setUp(behavior);
    succeed(["setup", "--enable-review-gate"]);
    const result = run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.decision, undefined);
    assert.match(output.systemMessage, message);
  });
}

test("session end stops its jobs in every workspace and skips damaged lists", async () => {
  const [repo, elsewhere, damaged] = [makeTempDir(), makeTempDir(), makeTempDir()];
  const sessionId = `ended-${process.pid}-${Date.now()}`;
  const job = idleProcess();
  const exited = new Promise((resolve) => job.once("exit", resolve));
  try {
    states.upsertJob(elsewhere, { id: "task-1", status: "running", jobClass: "task", sessionId, pid: job.pid });
    states.upsertJob(damaged, { id: "task-2", status: "completed" });
    fs.writeFileSync(states.resolveStateFile(damaged), "{ broken");
    const hook = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
      cwd: repo,
      env: { ...process.env, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "60000" },
      input: JSON.stringify({ cwd: repo, session_id: sessionId })
    });
    assert.equal(hook.status, 0, hook.stderr);
    await waitUntil(() => states.listJobs(elsewhere).length === 0);
    await exited;
    assert.equal(fs.readFileSync(states.resolveStateFile(damaged), "utf8"), "{ broken");
  } finally {
    job.kill();
  }
});

test("a background worker does not run a job that is no longer listed", () => {
  const { repo, companion, fakeState } = setUp();
  states.writeJobFile(repo, "task-removed", {
    id: "task-removed",
    status: "queued",
    jobClass: "task",
    workspaceRoot: repo,
    request: { cwd: repo, prompt: "do it" }
  });
  const result = companion(["task-worker", "--cwd", repo, "--job-id", "task-removed"], { env: DIRECT });
  assert.equal(result.status, 1);
  assert.deepEqual(states.listJobs(repo), []);
  assert.throws(fakeState, /ENOENT/);
});

test("a job that moved to another process is stopped again before the update", async () => {
  const stopped = [];
  const listed = { pid: 2 };
  const done = await jobs.stopAndCommit(
    { pid: 1 },
    {
      stop: async (job) => stopped.push(job.pid),
      reload: () => ({ ...listed }),
      commit: (matches) => matches(listed)
    }
  );
  assert.deepEqual([done, stopped], ["done", [1, 2]]);
});

test("a job that keeps moving is left as it is", async () => {
  let pid = 1;
  const result = await jobs.stopAndCommit(
    { pid },
    { stop: async () => true, reload: () => ({ pid }), commit: (matches) => matches({ pid: ++pid }) }
  );
  assert.deepEqual([result, pid], ["moved", 4]);
});

test("a process id is checked again when it was recorded at another time", () => {
  const repo = makeTempDir();
  const other = idleProcess();
  try {
    const entry = { id: "task-1", status: "running", jobClass: "task", pid: other.pid };
    states.upsertJob(repo, { ...entry, pidRecordedAt: new Date(Date.now() + 1000).toISOString() });
    assert.equal(jobs.listCurrentJobs(repo)[0].status, "running");
    states.upsertJob(repo, { ...entry, pidRecordedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(jobs.listCurrentJobs(repo)[0].status, "failed");
  } finally {
    other.kill();
  }
});

test("the start time of a process is read from /proc", () => {
  const stat = "42 (a) b) S 1 42 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 12345 1000 1 18446744073709551615";
  assert.equal(processes.parseProcStartTime(stat, "cpu 1 2\nbtime 1000000\n"), 1000000 * 1000 + 123450);
  assert.equal(processes.parseProcStartTime("42 (a) S 1", "btime 1\n"), null);
  assert.equal(processes.parseProcStartTime(stat, "cpu 1 2\n"), null);
});

test("the request of a background task is not kept in the job list, the status, or the record", async () => {
  const { repo, succeed, fakeState } = setUp();
  const { jobId } = JSON.parse(succeed(["task", "--background", "--json", "secret request"]).stdout);
  const snapshot = JSON.parse(succeed(["status", jobId, "--wait", "--poll-interval-ms", "100", "--json"]).stdout);
  assert.equal(snapshot.job.status, "completed");
  assert.equal(snapshot.job.request, undefined);
  assert.equal(states.listJobs(repo)[0].request, undefined);
  assert.match(fakeState().lastTurnStart.prompt, /secret request/);
  assert.equal(states.readJobFile(states.resolveJobFile(repo, jobId)).request, undefined);
});

test("a shortened title does not end in half a character", () => {
  const name = buildPersistentTaskThreadName(`${"a".repeat(52)}\u{1F600}${"b".repeat(10)}`);
  assert.ok(name.endsWith(`${"a".repeat(52)}...`), name);
});

test("numbers, languages, and extra words are checked", () => {
  const { repo, companion } = setUp();
  states.upsertJob(repo, { id: "task-1", status: "running", jobClass: "task" });
  for (const [args, message] of [
    [["status", "task-1", "--wait", "--timeout-ms", "soon"], /--timeout-ms takes a whole number/],
    [["status", "task-1", "--wait", "--poll-interval-ms=-1"], /--poll-interval-ms takes a whole number/],
    [["review", "--language", "en-u-ca-gregory"], /is not a language tag/],
    [["transfer", "--source", "C:\\My", "Files\\a.jsonl"], /single quotes/]
  ]) {
    const result = companion(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message);
  }
  const snapshot = JSON.parse(companion(["status", "task-1", "--wait", "--timeout-ms", "0", "--json"]).stdout);
  assert.equal(snapshot.waitTimedOut, true);
  assert.equal(snapshot.timeoutMs, 0);
});

test("the data in a prompt is fenced with a tag of this run", () => {
  const { succeed, fakeState } = setUp();
  const tags = [1, 2].map(() => {
    succeed(["adversarial-review"], { env: DIRECT });
    const match = fakeState().lastTurnStart.prompt.match(/<(repository_context_[0-9a-f]{16})>\r?\n[\s\S]*\n<\/\1>/);
    assert.ok(match);
    return match[1];
  });
  assert.notEqual(tags[0], tags[1]);
});

test("result without an id skips a later stop-time review", () => {
  const repo = makeTempDir();
  states.upsertJob(repo, { id: "task-mine", status: "completed", title: "Codex Task", jobClass: "task", updatedAt: "2026-01-01T00:00:00.000Z" });
  states.upsertJob(repo, { id: "task-gate", status: "completed", title: "Codex Stop Gate Review", jobClass: "task", updatedAt: "2026-01-02T00:00:00.000Z" });
  assert.equal(jobs.resolveResultJob(repo).job.id, "task-mine");
  assert.equal(jobs.resolveResultJob(repo, "task-gate").job.id, "task-gate");
  states.updateState(repo, (state) => {
    state.jobs = state.jobs.filter((job) => job.id === "task-gate");
  });
  assert.equal(jobs.resolveResultJob(repo).job.id, "task-gate");
});

for (const content of ["{ broken", '{"config":{"stopReviewGate":"yes"},"jobs":[]}', '{"config":"on","jobs":[]}', "[]"]) {
  test(`damaged review gate settings are shown as unknown: ${content}`, () => {
    const { repo, env, succeed, fakeState } = setUp();
    states.ensureStateDir(repo);
    fs.writeFileSync(states.resolveStateFile(repo), content);
    assert.match(succeed(["status"]).stdout, /Review gate: unknown \(.*state\.json/);
    assert.equal(JSON.parse(succeed(["status", "--json"]).stdout).config.stopReviewGate, null);
    assert.match(succeed(["setup"]).stdout, /review gate: unknown \(.*state\.json/);
    assert.equal(JSON.parse(succeed(["setup", "--json"]).stdout).reviewGateEnabled, null);
    const hook = run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout, "");
    assert.equal(fakeState().lastTurnStart, undefined);
    assert.match(succeed(["setup", "--enable-review-gate"]).stdout, /review gate: enabled/);
  });
}

test("a reversed line range of a finding is put in order", () => {
  const { succeed } = setUp("inverted-lines");
  const payload = JSON.parse(succeed(["adversarial-review", "--json"]).stdout);
  assert.equal(payload.result.findings[0].line_start, 4);
  assert.equal(payload.result.findings[0].line_end, 6);
  assert.match(succeed(["adversarial-review"]).stdout, /src\/app\.js:4-6/);
});

test("status output drops control and direction characters", () => {
  const hostile = "a\u001b[31m\u202e\u2066\u200f\u061cb\rc";
  const job = { id: "task-1", status: "running", title: hostile, kindLabel: hostile, summary: hostile, phase: hostile, jobClass: "task", threadId: hostile, progressPreview: [hostile] };
  const finished = { ...job, status: "failed", errorMessage: hostile };
  const outputs = [
    renderStatusReport({ sessionRuntime: { label: "direct" }, config: {}, running: [job], latestFinished: finished, recent: [finished] }),
    renderJobStatusReport(job),
    renderCancelReport(job),
    renderStoredJobResult(finished, null)
  ];
  for (const output of outputs) {
    assert.doesNotMatch(output, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    assert.match(output, /\\u\{202e\}/);
  }
});

const storedRecord = (repo, id) => states.readJobFile(states.resolveJobFile(repo, id));

for (const status of ["cancelled", "failed"]) {
  test(`a queued task that ends as ${status} does not keep its request`, () => {
    const repo = makeTempDir();
    states.updateJob(repo, "task-1", { status: "queued" }, { details: { request: { prompt: "private words" } }, when: () => true });
    states.updateJob(repo, "task-1", { pid: 1 });
    assert.equal(storedRecord(repo, "task-1").request.prompt, "private words");
    states.updateJob(repo, "task-1", { status });
    assert.equal(storedRecord(repo, "task-1").request, undefined);
  });
}

test("a task that quotes the stop gate text is kept and can be resumed", () => {
  const { succeed, fakeState } = setUp();
  succeed(["task", "Explain: Run a stop-gate review of the previous Claude turn."]);
  assert.equal(fakeState().threads[0].ephemeral, false);
  assert.match(succeed(["status"]).stdout, /Codex Task/);
  succeed(["task", "--resume", "follow up"]);
});

test("the stop hook review is marked as such without relying on its text", () => {
  const { repo, env, succeed, fakeState } = setUp("adversarial-clean");
  succeed(["setup", "--enable-review-gate"]);
  const hook = run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(fakeState().threads[0].ephemeral, true);
  assert.equal(states.listJobs(repo)[0].title, "Codex Stop Gate Review");
});
