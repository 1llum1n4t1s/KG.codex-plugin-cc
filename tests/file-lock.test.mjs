import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { makeTempDir, run } from "./helpers.mjs";
import { removeReclaimLeftovers, tryLock } from "../plugins/codex/scripts/lib/file-lock.mjs";

const MODULE = new URL("../plugins/codex/scripts/lib/file-lock.mjs", import.meta.url).href;

function deadPid() {
  return Number(run(process.execPath, ["-e", "console.log(process.pid)"]).stdout);
}

const WORKER = `
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { withFileLock } = await import(${JSON.stringify(MODULE)});
  const [directory, dead] = process.argv.slice(1);
  const at = (name) => path.join(directory, name);
  let doubles = 0;
  let timeouts = 0;
  for (let i = 0; i < 15 && timeouts === 0; i += 1) {
    try {
      withFileLock(at("lock"), () => {
        let marked = false;
        try {
          fs.writeFileSync(at("inside"), "", { flag: "wx" });
          marked = true;
        } catch {
          doubles += 1;
        }
        const count = Number(fs.readFileSync(at("count"), "utf8"));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        fs.writeFileSync(at("count"), String(count + 1));
        if (marked) {
          fs.rmSync(at("inside"), { force: true });
        }
        if (i % 1 === 0) {
          fs.writeFileSync(at("lock"), dead + " left-" + process.pid + "-" + i);
        }
      }, 60_000, 600_000);
    } catch {
      timeouts += 1;
    }
  }
  console.log(JSON.stringify({ doubles, timeouts }));
`;

test("processes that reclaim a stale lock at the same time never hold it together", { timeout: 180_000 }, async () => {
  const directory = makeTempDir();
  const dead = String(deadPid());
  fs.writeFileSync(path.join(directory, "count"), "0");
  fs.writeFileSync(path.join(directory, "lock"), `${dead} left`);
  const results = await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER, directory, dead]);
          let output = "";
          child.stdout.on("data", (chunk) => (output += chunk));
          child.once("close", () => resolve(JSON.parse(output)));
        })
    )
  );
  const total = (key) => results.reduce((sum, result) => sum + result[key], 0);
  assert.deepEqual(
    { doubles: total("doubles"), timeouts: total("timeouts"), count: fs.readFileSync(path.join(directory, "count"), "utf8") },
    { doubles: 0, timeouts: 0, count: "90" }
  );
});

test("a lock that was released while it was being reclaimed does not come back", (t) => {
  const lockFile = path.join(makeTempDir(), "lock");
  fs.writeFileSync(lockFile, `${deadPid()} left`);
  const { statSync, renameSync } = fs;
  let release = null;
  let released = false;
  const releaseOnce = () => {
    if (release && !released) {
      released = true;
      release();
    }
  };
  t.mock.method(fs, "statSync", (file, ...rest) => {
    const stats = statSync(file, ...rest);
    if (file === lockFile && !release) {
      release = () => {};
      fs.rmSync(lockFile);
      release = tryLock(lockFile);
    }
    return stats;
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    renameSync(from, to);
    if (from === lockFile) {
      releaseOnce();
    }
  });
  assert.equal(tryLock(lockFile), null);
  releaseOnce();
  assert.equal(fs.existsSync(lockFile), false);
});

function claimOf(lockFile) {
  const owner = `${fs.readFileSync(lockFile, "utf8")}\0${fs.statSync(lockFile).mtimeMs}`;
  return `${lockFile}.reclaim-${createHash("sha256").update(owner).digest("hex").slice(0, 32)}`;
}

function staleLockWithClaim(content, ageMs) {
  const lockFile = path.join(makeTempDir(), "lock");
  fs.writeFileSync(lockFile, `${deadPid()} left`);
  const claim = claimOf(lockFile);
  fs.writeFileSync(claim, content);
  const time = new Date(Date.now() - ageMs);
  fs.utimesSync(claim, time, time);
  return lockFile;
}

test("the claim of a live process, or an unreadable one, holds only until it is too old", () => {
  for (const content of [`${process.pid} other`, ""]) {
    const held = staleLockWithClaim(content, 10_000);
    assert.equal(tryLock(held, 60_000), null);
    assert.equal(tryLock(held, 60_000), null);
    assert.equal(fs.existsSync(held), true, content);
    const old = staleLockWithClaim(content, 120_000);
    assert.equal(tryLock(old, 60_000), null);
    assert.equal(fs.existsSync(old), false, content);
    assert.deepEqual(fs.readdirSync(path.dirname(old)), [], content);
  }
});

test("the claim of a process that is gone does not block the next one", () => {
  const lockFile = staleLockWithClaim(`${deadPid()} other`, 0);
  assert.equal(tryLock(lockFile, 60_000), null);
  assert.deepEqual(fs.readdirSync(path.dirname(lockFile)), []);
});

test("a lock that is briefly unreadable keeps the dead claims that lead to it", (t) => {
  const lockFile = staleLockWithClaim(`${deadPid()} other`, 0);
  const dead = claimOf(lockFile);
  const { readFileSync } = fs;
  let reads = 0;
  const mock = t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (file === lockFile && ++reads === 2) {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return readFileSync(file, ...rest);
  });
  assert.equal(tryLock(lockFile, 60_000), null);
  mock.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(lockFile)).sort(), [path.basename(lockFile), path.basename(dead)].sort());
});

test("a release survives a lock that is briefly unreadable", (t) => {
  const lockFile = path.join(makeTempDir(), "lock");
  const release = tryLock(lockFile);
  const { readFileSync } = fs;
  let failures = 1;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (file === lockFile && failures-- > 0) {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return readFileSync(file, ...rest);
  });
  release();
  assert.equal(fs.existsSync(lockFile), false);
});

test("claims that were left behind are removed by the next holder", () => {
  const directory = makeTempDir();
  const lockFile = path.join(directory, "state.lock");
  const left = `${lockFile}.reclaim-${"a".repeat(32)}`;
  const others = [`${lockFile}.reclaim-short`, path.join(directory, `broker.lock.reclaim-${"b".repeat(32)}`)];
  for (const file of [left, ...others]) {
    fs.writeFileSync(file, "");
  }
  removeReclaimLeftovers(lockFile);
  assert.equal(fs.existsSync(left), false);
  assert.deepEqual(others.map((file) => fs.existsSync(file)), [true, true]);
});

const CONTENDER = `
  const { default: fs } = await import("node:fs");
  const { tryLock } = await import(${JSON.stringify(MODULE)});
  const [lockFile, role, go] = process.argv.slice(1);
  const pause = () => {
    process.stdout.write("paused\\n");
    while (!fs.existsSync(go)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  };
  let paused = false;
  const once = (matches) => {
    if (!paused && matches) {
      paused = true;
      pause();
    }
  };
  const { statSync, rmSync } = fs;
  fs.statSync = (file, ...rest) => {
    const stats = statSync(file, ...rest);
    once(role === "reader" && String(file).includes(".reclaim"));
    return stats;
  };
  fs.rmSync = (file, ...rest) => {
    once(role === "remover" && file === lockFile);
    return rmSync(file, ...rest);
  };
  for (let attempt = 0; attempt < 3 && !paused; attempt += 1) {
    tryLock(lockFile, 60_000);
  }
`;

function contender(lockFile, role) {
  const go = `${lockFile}.go-${role}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", CONTENDER, lockFile, role, go]);
  const exited = new Promise((resolve) => child.once("close", resolve));
  const paused = new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("close", () => reject(new Error(`${role} did not pause`)));
  });
  return {
    paused,
    async resume() {
      fs.writeFileSync(go, "");
      await exited;
    }
  };
}

test("a late reader of a dead claim does not take over from the one that replaced it", async () => {
  const lockFile = staleLockWithClaim(`${deadPid()} other`, 0);
  const legacy = `${lockFile}.reclaim`;
  fs.writeFileSync(legacy, `${deadPid()}`);
  const reader = contender(lockFile, "reader");
  await reader.paused;
  const remover = contender(lockFile, "remover");
  await remover.paused;
  await reader.resume();
  assert.equal(tryLock(lockFile, 60_000), null);
  assert.equal(tryLock(lockFile, 60_000), null);
  assert.equal(fs.existsSync(lockFile), true);
  await remover.resume();
  assert.equal(fs.existsSync(lockFile), false);
});
