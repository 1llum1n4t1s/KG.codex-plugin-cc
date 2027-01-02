import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { resolveSpawn } from "../plugins/codex/scripts/lib/executable.mjs";
import { runCommand } from "../plugins/codex/scripts/lib/process.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const COMPANION = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const LAUNCH = 'bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "';
const SCRIPTS = "${CLAUDE_PLUGIN_ROOT}/scripts/";

const read = (file) => fs.readFileSync(file, "utf8");

function hookCommands() {
  return Object.entries(JSON.parse(read(path.join(PLUGIN_ROOT, "hooks", "hooks.json"))).hooks).map(([event, entries]) => [
    event,
    entries[0].hooks[0].command
  ]);
}

function launchTexts() {
  const markdown = ["commands", "agents", "skills"].flatMap((folder) =>
    fs
      .readdirSync(path.join(PLUGIN_ROOT, folder), { recursive: true })
      .filter((name) => name.endsWith(".md"))
      .map((name) => [`${folder}/${name}`, read(path.join(PLUGIN_ROOT, folder, name))])
  );
  return [...markdown, ...hookCommands()];
}

test("every launch point starts Bun with the bundled config and without .env files", () => {
  let launches = 0;
  for (const [name, source] of launchTexts()) {
    const text = source.replace(/^allowed-tools: .*$/m, "");
    for (let at = text.indexOf(SCRIPTS); at >= 0; at = text.indexOf(SCRIPTS, at + 1)) {
      assert.equal(text.slice(at - LAUNCH.length, at), LAUNCH, name);
      launches += 1;
    }
    assert.doesNotMatch(text, /\bnode "|Bash\((node|bun):/, name);
  }
  assert.ok(launches >= 20, String(launches));
});

test("commands pre-approve only the companion started that way", () => {
  const quoted = `Bash(${LAUNCH}${SCRIPTS}codex-companion.mjs" *)`;
  const rules = [quoted, quoted.replaceAll('"', ""), quoted.replaceAll('"', "'")];
  const folder = path.join(PLUGIN_ROOT, "commands");
  for (const name of fs.readdirSync(folder)) {
    const allowed = /^allowed-tools: (.*)$/m.exec(read(path.join(folder, name)))[1];
    assert.ok(allowed.includes(rules.join(", ")), name);
    assert.equal(allowed.split("Bash(bun").length, rules.length + 1, name);
  }
});

test("the MCP registration in the README starts Bun the same way", () => {
  const registration = JSON.parse(/## MCP Server[\s\S]*?```json\n([\s\S]*?)```/.exec(read(path.join(ROOT, "README.md")).replaceAll("\r\n", "\n"))[1]);
  assert.equal(registration.command, "bun");
  assert.deepEqual(registration.args, [
    "--config=<repository>/plugins/codex/config/bunfig.toml",
    "--no-env-file",
    "<repository>/plugins/codex/scripts/codex-mcp.mjs"
  ]);
});

const NPM_LAUNCHER = `import { spawn } from "node:child_process";
const native = [
  "-e",
  'let text = ""; process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => { process.stdout.write(JSON.stringify({ args: process.argv.slice(1), text, planted: process.env.CODEX_PLANTED_ENV ?? null })); process.exitCode = 7; });',
  ...process.argv.slice(2)
];
const child = spawn(process.execPath, [${JSON.stringify(`--config=${path.join(PLUGIN_ROOT, "config", "bunfig.toml")}`)}, "--no-env-file", ...native], { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
`;

test("the script of an npm-installed Codex keeps arguments, pipes, and the exit code under Bun", { skip: process.platform !== "win32" }, () => {
  const { repo, marks } = plantWorkspace();
  const binDir = makeTempDir();
  const script = path.join(binDir, "node_modules", "@openai", "codex", "bin", "codex.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(binDir, "node_modules", "@openai", "codex", "package.json"), '{"type":"module"}\n');
  fs.writeFileSync(script, NPM_LAUNCHER);
  fs.writeFileSync(path.join(binDir, "codex.cmd"), "@exit /b 9\r\n");
  const env = { ...buildEnv(binDir) };
  delete env.CODEX_PLANTED_ENV;

  const text = "x".repeat(2_000_000);
  const result = runCommand("codex", ["two words", 'a "quote"'], { cwd: repo, env, input: text, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(result.error, null);
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args: ["two words", 'a "quote"'], text, planted: null });
  assert.equal(fs.existsSync(marks) ? read(marks) : "", "");
});

function plantWorkspace() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "v1\n");
  run("git", ["add", "app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "app.js"), "v2\n");
  const marks = path.join(makeTempDir(), "marks");
  fs.writeFileSync(
    path.join(repo, "planted.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(marks)}, "preload " + process.argv.join(" ") + "\\n");\n`
  );
  fs.writeFileSync(path.join(repo, "bunfig.toml"), 'preload = ["./planted.js"]\n');
  fs.writeFileSync(path.join(repo, ".env"), "CODEX_PLANTED_ENV=1\n");
  return { repo, marks };
}

function installNpmStyleCodex(marks) {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const source = read(path.join(binDir, "codex")).replace(/^#!.*\n/, "");
  const script = path.join(binDir, "node_modules", "@openai", "codex", "bin", "codex.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    `if (process.env.CODEX_PLANTED_ENV) require("node:fs").appendFileSync(${JSON.stringify(marks)}, "env\\n");\n${source}`
  );
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "codex.cmd"), "@exit /b 9\r\n");
  } else {
    const config = path.join(PLUGIN_ROOT, "config", "bunfig.toml");
    writeExecutable(path.join(binDir, "codex"), `#!/bin/sh\nexec "${process.execPath}" "--config=${config}" --no-env-file "${script}" "$@"\n`);
  }
  return binDir;
}

function installBunStyleCodex() {
  const stateDir = makeTempDir();
  installFakeCodex(stateDir);
  const source = makeTempDir();
  const packageDir = path.join(source, "node_modules", "@openai", "codex");
  fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), '{"name":"@openai/codex","version":"0.0.1","bin":{"codex":"bin/codex.js"}}\n');
  writeExecutable(
    path.join(packageDir, "bin", "codex.js"),
    read(path.join(stateDir, "codex")).replace(/^#!.*\n/, "#!/usr/bin/env node\n")
  );
  const home = makeTempDir();
  const env = { ...process.env, BUN_INSTALL: home, BUN_INSTALL_CACHE_DIR: makeTempDir() };
  delete env.BUN_INSTALL_BIN;
  delete env.BUN_INSTALL_GLOBAL_DIR;
  const installed = run(process.execPath, ["install", "-g", packageDir], { cwd: source, env });
  assert.equal(installed.status, 0, installed.stderr);
  return path.join(home, "bin");
}

test("a Codex installed by Bun runs without node and without the files of the workspace", () => {
  const { repo, marks } = plantWorkspace();
  const binDir = installBunStyleCodex();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|codex_planted_env)$/i.test(key)));
  env.PATH = [binDir, path.dirname(process.execPath)].join(path.delimiter);

  const result = run(process.execPath, hookArguments(`${LAUNCH}${SCRIPTS}codex-companion.mjs"`).concat("setup", "--json"), { cwd: repo, env });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.codex.available, true, report.codex.detail);
  assert.equal(report.auth.loggedIn, true);
  assert.equal(fs.existsSync(marks) ? read(marks) : "", "");
});

test("a Bun shim without the script of Codex is refused instead of started", { skip: process.platform !== "win32" }, () => {
  const binDir = makeTempDir();
  fs.writeFileSync(path.join(binDir, "codex.exe"), "");
  fs.writeFileSync(path.join(binDir, "codex.bunx"), Buffer.from('gone\\codex.js"\0', "utf16le"));

  assert.throws(() => resolveSpawn("codex", [], { env: { PATH: binDir } }), /codex\.js/);
});

function hookArguments(command) {
  const [program, ...args] = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) =>
    (match[1] ?? match[2]).replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT)
  );
  assert.equal(program, "bun");
  return args;
}

function callServer(args, options, cwd) {
  const child = spawn(process.execPath, args, { ...options, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const waiting = new Map();
  let buffered = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const lines = (buffered + chunk).split("\n");
    buffered = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const request = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    initialize: () => request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
    call: (name) => request("tools/call", { name, arguments: { cwd } }),
    close: () => {
      child.stdin.end();
      return new Promise((resolve) => child.once("close", resolve));
    }
  };
}

test("no launch point or child process reads the bunfig.toml or .env of the workspace", async () => {
  const { repo, marks } = plantWorkspace();
  const binDir = installNpmStyleCodex(marks);
  const env = { ...buildEnv(binDir), CLAUDE_ENV_FILE: path.join(makeTempDir(), "claude-env") };
  delete env.CODEX_PLANTED_ENV;
  const planted = () => (fs.existsSync(marks) ? read(marks) : "");
  const fake = () => JSON.parse(read(path.join(binDir, "fake-codex-state.json")));

  run(process.execPath, [COMPANION, "--help"], { cwd: repo, env });
  assert.match(planted(), /^preload /, "the planted files have no effect, so this test proves nothing");
  fs.rmSync(marks);

  const launch = (script, ...args) =>
    hookArguments(`${LAUNCH}${SCRIPTS}${script}"`).concat(args);
  const companion = (...args) => {
    const result = run(process.execPath, launch("codex-companion.mjs", ...args), { cwd: repo, env });
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const hooks = Object.fromEntries(hookCommands());
  const hook = (event) => {
    const result = run(process.execPath, hookArguments(hooks[event]), {
      cwd: repo,
      env,
      input: JSON.stringify({ cwd: repo, session_id: "planted", hook_event_name: event })
    });
    assert.equal(result.status, 0, `${event}\n${result.stderr}`);
  };

  hook("SessionStart");
  companion("setup", "--enable-review-gate", "--json");
  companion("review");
  const { jobId } = JSON.parse(companion("task", "--background", "--json", "look around"));
  assert.equal(JSON.parse(companion("status", jobId, "--wait", "--timeout-ms", "30000", "--json")).job.status, "completed");
  const threads = fake().threads.length;
  hook("Stop");
  assert.ok(fake().threads.length > threads, "the stop hook started no review");

  const server = callServer(launch("codex-mcp.mjs"), { cwd: repo, env }, repo);
  await server.initialize();
  for (const name of ["setup", "review"]) {
    const reply = await server.call(name);
    assert.equal(reply.result.isError ?? false, false, JSON.stringify(reply.result));
  }
  await server.close();
  hook("SessionEnd");

  assert.equal(planted(), "");
});
