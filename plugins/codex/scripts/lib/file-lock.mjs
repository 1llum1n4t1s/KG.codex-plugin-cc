import { randomUUID } from "node:crypto";
import fs from "node:fs";
import process from "node:process";

import { isProcessAlive } from "./process.mjs";

const RETRY_MS = 25;
// Windows reports these while another process has the file open or is deleting it.
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Retry a file operation while another process briefly has the file open. */
export function retryBusy(operation, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!BUSY_CODES.has(error?.code) || Date.now() >= deadline) {
        throw error;
      }
      sleepSync(RETRY_MS);
    }
  }
}

function readOwner(lockFile) {
  try {
    return { text: fs.readFileSync(lockFile, "utf8"), mtimeMs: fs.statSync(lockFile).mtimeMs };
  } catch {
    return null;
  }
}

function removeStaleLock(lockFile, staleMs) {
  const owner = readOwner(lockFile);
  if (!owner) {
    return;
  }
  const pid = Number.parseInt(owner.text, 10);
  const age = Date.now() - owner.mtimeMs;
  // An empty file means the owner stopped between creating and filling it.
  const abandoned = Number.isInteger(pid) ? !isProcessAlive(pid) : age > 2000;
  if (!abandoned && age <= staleMs) {
    return;
  }
  // Move it aside first, so a lock that was taken over in the meantime can be put back.
  const aside = `${lockFile}.${randomUUID()}`;
  try {
    fs.renameSync(lockFile, aside);
  } catch {
    return;
  }
  if (readOwner(aside)?.text !== owner.text) {
    try {
      fs.linkSync(aside, lockFile);
    } catch {
      // Someone else already holds a new lock.
    }
  }
  fs.rmSync(aside, { force: true });
}

/** Take the lock if it is free. Returns a release function, or null while someone else holds it. */
export function tryLock(lockFile, staleMs = 30000) {
  const token = `${process.pid} ${randomUUID()}`;
  try {
    fs.writeFileSync(lockFile, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error?.code !== "EEXIST" && !BUSY_CODES.has(error?.code)) {
      throw error;
    }
    removeStaleLock(lockFile, staleMs);
    return null;
  }
  return () => {
    if (readOwner(lockFile)?.text === token) {
      try {
        retryBusy(() => fs.rmSync(lockFile, { force: true }));
      } catch {
        // The next process removes it once this one has exited.
      }
    }
  };
}

export function withFileLock(lockFile, action, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let release = tryLock(lockFile);
  while (!release) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${lockFile}. Remove it if no other Codex command is running.`);
    }
    sleepSync(RETRY_MS);
    release = tryLock(lockFile);
  }
  try {
    return action();
  } finally {
    release();
  }
}
