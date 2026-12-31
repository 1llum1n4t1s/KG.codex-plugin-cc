import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";

import { isProcessAlive, terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree signals a process that leads no group", () => {
  const signals = [];
  const outcome = terminateProcessTree(1234, {
    platform: "linux",
    killImpl(pid, signal) {
      signals.push([pid, signal]);
      if (pid < 0) {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      }
    }
  });
  assert.deepEqual(signals, [[-1234, "SIGTERM"], [1234, "SIGTERM"]]);
  assert.equal(outcome.delivered, true);
});

test("a stopped process that its parent has not collected is not alive", { skip: process.platform === "win32" }, () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  assert.equal(isProcessAlive(child.pid), true);
  child.kill("SIGKILL");
  // Blocking keeps this process from collecting the child.
  spawnSync("sleep", ["0.5"]);
  assert.equal(isProcessAlive(child.pid), false);
});
