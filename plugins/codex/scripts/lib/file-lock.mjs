import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { t } from "./i18n.mjs";
import { isProcessAlive } from "./process.mjs";

const RETRY_MS = 25;
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function retryBusy(operation, timeoutMs = 2000, codes = BUSY_CODES) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!codes.has(error?.code) || Date.now() >= deadline) {
        throw error;
      }
      sleepSync(RETRY_MS);
    }
  }
}

function readOwnerIfPresent(lockFile) {
  try {
    return { text: fs.readFileSync(lockFile, "utf8"), mtimeMs: fs.statSync(lockFile).mtimeMs };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function readOwner(lockFile) {
  try {
    return readOwnerIfPresent(lockFile);
  } catch {
    return null;
  }
}

function isStale(owner, staleMs) {
  const pid = Number.parseInt(owner.text, 10);
  const age = Date.now() - owner.mtimeMs;
  const abandoned = Number.isInteger(pid) ? !isProcessAlive(pid) : age > 2000;
  return abandoned || age > staleMs;
}

function removeFile(filePath) {
  try {
    retryBusy(() => fs.rmSync(filePath, { force: true }));
  } catch {
  }
}

function claimPath(lockFile, owner) {
  const digest = createHash("sha256").update(`${owner.text}\0${owner.mtimeMs}`).digest("hex");
  return `${lockFile}.reclaim-${digest.slice(0, 32)}`;
}

function isReclaimAbandoned(claim, staleMs) {
  const pid = Number.parseInt(claim.text, 10);
  return (Number.isInteger(pid) && !isProcessAlive(pid)) || Date.now() - claim.mtimeMs > staleMs;
}

function removeStaleLock(lockFile, staleMs) {
  const owner = readOwner(lockFile);
  if (!owner || !isStale(owner, staleMs)) {
    return;
  }
  const claims = [];
  for (let left = owner; ; ) {
    const claim = claimPath(lockFile, left);
    claims.push(claim);
    try {
      fs.writeFileSync(claim, `${process.pid} ${randomUUID()}`, { flag: "wx", mode: 0o600 });
      break;
    } catch {
      const next = readOwner(claim);
      if (!next || !isReclaimAbandoned(next, staleMs)) {
        return;
      }
      left = next;
    }
  }
  const compare = () => {
    try {
      const now = readOwnerIfPresent(lockFile);
      return now !== null && claimPath(lockFile, now) === claims[0] ? "same" : "changed";
    } catch {
      return "unknown";
    }
  };
  let found = compare();
  if (found === "same") {
    removeFile(lockFile);
    found = compare();
  }
  if (found !== "changed") {
    claims.splice(0, claims.length - 1);
  }
  claims.forEach(removeFile);
}

export function removeReclaimLeftovers(lockFile) {
  const prefix = `${path.basename(lockFile)}.reclaim-`;
  let entries;
  try {
    entries = fs.readdirSync(path.dirname(lockFile), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith(prefix) && /^[0-9a-f]{32}$/.test(entry.name.slice(prefix.length))) {
      removeFile(path.join(path.dirname(lockFile), entry.name));
    }
  }
}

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
    try {
      if (retryBusy(() => readOwnerIfPresent(lockFile))?.text === token) {
        retryBusy(() => fs.rmSync(lockFile, { force: true }));
      }
    } catch {
    }
  };
}

export function withFileLock(lockFile, action, timeoutMs = 10000, staleMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let release = tryLock(lockFile, staleMs);
  while (!release) {
    if (Date.now() >= deadline) {
      throw new Error(t("err.lock_timeout", { path: lockFile }));
    }
    sleepSync(RETRY_MS);
    release = tryLock(lockFile, staleMs);
  }
  try {
    return action();
  } finally {
    release();
  }
}
