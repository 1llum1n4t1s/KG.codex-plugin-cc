import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { FILTER_WARNING } from "../plugins/codex/scripts/lib/git.mjs";
import { buildCompanionCall, timeoutSeconds, TOOLS } from "../plugins/codex/scripts/lib/mcp-server.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex");
const cwd = os.tmpdir();
const build = (name, args) => buildCompanionCall(TOOLS.find((tool) => tool.name === name), args);

let repo;
before(() => {
  repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
});

async function until(read) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = read();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition not met in time");
}

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

function connect(behavior, extraEnv = {}) {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const statePath = path.join(binDir, "fake-codex-state.json");
  const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "codex-mcp.mjs")], {
    env: { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "session-of-another-claude", ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true
  });
  const messages = [];
  let buffered = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const lines = (buffered + chunk).split("\n");
    buffered = lines.pop();
    messages.push(...lines.map((line) => JSON.parse(line)));
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const response = (id) => until(() => messages.find((message) => message.id === id));
  const request = (id, method, params) => {
    send({ id, method, params });
    return response(id);
  };
  return {
    child,
    closed: new Promise((resolve) => child.once("close", resolve)),
    messages,
    send,
    response,
    request,
    call: (id, name, args = {}) => request(id, "tools/call", { name, arguments: { cwd: repo, ...args } }),
    fakeState: () => JSON.parse(fs.readFileSync(statePath, "utf8")),
    hangingPid: () =>
      until(() => {
        try {
          return JSON.parse(fs.readFileSync(statePath, "utf8")).pid;
        } catch {
          return null;
        }
      })
  };
}

const textOf = (message) => message.result.content.map((item) => item.text).join("\n");

test("arguments become separate argv entries and a task goes to stdin", () => {
  const text = '--write  "quoted"\n--base x ';
  assert.deepEqual(build("adversarial_review", { cwd, language: "ja", base: "main", effort: "max", focus: text }).args, [
    "adversarial-review", "--base", "main", "--effort", "max", "--language", "ja", "--", text
  ]);
  assert.deepEqual(build("review", { cwd, scope: "branch" }).args, ["review", "--scope", "branch"]);
  assert.deepEqual(build("review", { cwd, language: "ja", effort: "high", focus: text }).args, [
    "review", "--effort", "high", "--language", "ja", "--", text
  ]);
  assert.deepEqual(build("audit", { cwd, language: "ja", model: "m", effort: "high", focus: text }).args, [
    "audit", "--model", "m", "--effort", "high", "--language", "ja", "--", text
  ]);
  assert.deepEqual(build("rescue", { cwd, task: text }), { args: ["task"], cwd, input: text });
  assert.deepEqual(build("rescue", { cwd, task: "x", write: true, effort: "high" }).args, ["task", "--write", "--effort", "high"]);
  assert.deepEqual(build("imagine", { cwd, prompt: text, images: ["a b.png", "--c.jpg"], aspect: "16:9", output: "art" }), {
    args: ["imagine", "--json", "--image=a b.png", "--image=--c.jpg", "--output", "art", "--aspect", "16:9"], cwd, input: text
  });
  assert.deepEqual(build("setup", { cwd }), { args: ["setup"], cwd, input: "" });
});

test("invalid arguments are rejected before the companion starts", () => {
  for (const [name, args, message] of [
    ["review", {}, /cwd is required/],
    ["review", { cwd: "relative" }, /absolute path/],
    ["review", { cwd: path.join(cwd, "codex-mcp-missing") }, /not an existing directory/],
    ["review", { cwd, prompt: "x" }, /Unknown argument: prompt/],
    ["review", { cwd, base: "--output=x" }, /base is not valid/],
    ["review", { cwd, scope: "staged" }, /scope must be one of/],
    ["review", [], /must be an object/],
    ["adversarial_review", { cwd }, /language is required/],
    ["adversarial_review", { cwd, language: "ja", focus: "a".repeat(12001) }, /at most 12000/],
    ["audit", { cwd }, /language is required/],
    ["audit", { cwd, language: "ja", base: "main" }, /Unknown argument: base/],
    ["audit", { cwd, language: "ja", scope: "auto" }, /Unknown argument: scope/],
    ["rescue", { cwd, task: " " }, /task is required/],
    ["rescue", { cwd, task: "a\0b" }, /NUL/],
    ["rescue", { cwd, task: "x", write: "true" }, /write must be a boolean/],
    ["imagine", { cwd }, /prompt is required/],
    ["imagine", { cwd, prompt: "x", images: "a.png" }, /images must be an array/],
    ["imagine", { cwd, prompt: "x", images: ["a.png", " "] }, /images must be an array/]
  ]) {
    assert.throws(() => build(name, args), message);
  }
  assert.equal(timeoutSeconds(undefined), 590);
  assert.throws(() => timeoutSeconds("0"), /CODEX_MCP_TIMEOUT_SECONDS/);
});

test("the server lists its tools and answers protocol errors", async () => {
  const server = connect();
  const hello = await server.request(1, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(hello.result.protocolVersion, "2025-06-18");
  assert.equal(hello.result.serverInfo.name, "codex");
  server.send({ method: "notifications/initialized" });
  const { tools } = (await server.request(2, "tools/list")).result;
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [
    ["review", true], ["adversarial_review", true], ["audit", true], ["rescue", false], ["imagine", false], ["setup", true]
  ]);
  assert.deepEqual(tools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name), ["rescue"]);
  assert.equal((await server.request(3, "nope")).error.code, -32601);
  assert.equal((await server.request(4, "tools/call", { name: "nope" })).error.code, -32602);
  server.child.stdin.write("{ broken\n");
  assert.equal((await server.response(null)).error.code, -32700);
  server.child.stdin.end();
  assert.equal(await server.closed, 0);
});

test("reviews and tasks run without a shared broker or progress noise", async () => {
  const server = connect();
  const [review, task] = await Promise.all([
    server.call(1, "review"),
    server.call(2, "rescue", { task: "explain --write", write: true })
  ]);
  assert.equal(review.result.isError, false, textOf(review));
  assert.match(textOf(review), /^# Codex Review[\s\S]*No material issues found/);
  assert.equal(textOf(task), "Handled the requested task.\nTask prompt accepted.\n");
  assert.equal(server.fakeState().lastTurnStart.prompt, `explain --write\n\n${FILTER_WARNING}`);
  const setup = await server.call(3, "setup");
  assert.match(textOf(setup), /Status: ready/);
  server.child.stdin.end();
  assert.equal(await server.closed, 0);
});

test("a failed run is an error with its reason", async () => {
  const server = connect("usage-limit");
  const answer = await server.call(1, "rescue", { task: "x" });
  assert.equal(answer.result.isError, true);
  assert.match(textOf(answer), /You have hit your limit[\s\S]*did not complete successfully/);
  server.child.stdin.end();
  await server.closed;
});

test("cancelling, disconnecting, and killing the server all stop Codex", async (t) => {
  await t.test("cancel", async () => {
    const server = connect("never-ends");
    server.send({ id: 1, method: "tools/call", params: { name: "rescue", arguments: { cwd: repo, task: "x" } } });
    const pid = await server.hangingPid();
    server.send({ method: "notifications/cancelled", params: { requestId: 1 } });
    await until(() => isGone(pid));
    assert.equal(server.messages.some((message) => message.id === 1), false);
    server.child.stdin.end();
    assert.equal(await server.closed, 0);
  });
  await t.test("disconnect", async () => {
    const server = connect("never-ends");
    server.send({ id: 1, method: "tools/call", params: { name: "review", arguments: { cwd: repo } } });
    const pid = await server.hangingPid();
    server.child.stdin.end();
    assert.equal(await server.closed, 0);
    await until(() => isGone(pid));
  });
  await t.test("kill", async () => {
    const server = connect("never-ends");
    server.send({ id: 1, method: "tools/call", params: { name: "rescue", arguments: { cwd: repo, task: "x" } } });
    const pid = await server.hangingPid();
    server.child.kill("SIGKILL");
    await until(() => isGone(pid));
  });
});

test("a run that exceeds the limit is stopped and reported", async () => {
  const server = connect("never-ends", { CODEX_MCP_TIMEOUT_SECONDS: "4" });
  const answer = await server.call(1, "rescue", { task: "x" });
  assert.equal(answer.result.isError, true);
  assert.match(textOf(answer), /Timed out after 4 seconds\. The run was stopped/);
  const { pid } = server.fakeState();
  if (pid) {
    await until(() => isGone(pid));
  }
  server.child.stdin.end();
  await server.closed;
});
