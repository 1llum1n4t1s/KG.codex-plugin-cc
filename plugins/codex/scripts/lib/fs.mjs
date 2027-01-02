import fs from "node:fs";

import { sleepSync } from "./file-lock.mjs";

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (const value of sample) {
    if (value === 0) {
      return false;
    }
  }
  return true;
}

export function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks = [];
  const buffer = Buffer.alloc(64 * 1024);
  for (;;) {
    let length;
    try {
      length = fs.readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if (error?.code === "EAGAIN") {
        sleepSync(20);
        continue;
      }
      if (error?.code === "EOF" || error?.code === "EBADF" || error?.code === "EISDIR") {
        break;
      }
      throw error;
    }
    if (length === 0) {
      break;
    }
    chunks.push(Buffer.from(buffer.subarray(0, length)));
  }
  return Buffer.concat(chunks).toString("utf8");
}
