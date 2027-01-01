import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { resolveSpawn } from "./executable.mjs";
import { t } from "./i18n.mjs";

export function runCommand(command, args = [], options = {}) {
  let result;
  try {
    const target = resolveSpawn(command, args, { env: options.env });
    result = spawnSync(target.file, target.args, {
      ...target.options,
      cwd: options.cwd,
      encoding: "utf8",
      input: options.input,
      maxBuffer: options.maxBuffer,
      stdio: options.stdio ?? "pipe",
      windowsHide: true
    });
  } catch (error) {
    result = { status: null, signal: null, stdout: "", stderr: "", error };
  }

  return {
    command,
    args,
    status: result.status ?? 1,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: t("setup.not_found") };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

// Not from PATH, which can name a directory inside the repository.
const PS = "/bin/ps";

/** A stopped process keeps its id until its parent collects it, and still accepts signal 0. */
function isUncollected(pid) {
  if (process.platform === "win32") {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return /^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
    } catch {
      return false;
    }
  }
  return runCommand(PS, ["-o", "stat=", "-p", String(pid)]).stdout.trim().startsWith("Z");
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return !isUncollected(pid);
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readProcessStartTime(pid) {
  const result =
    process.platform === "win32"
      ? runCommand(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`
        ])
      : runCommand(PS, ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } });
  const time = Date.parse(result.stdout.trim());
  return result.status === 0 && Number.isFinite(time) ? time : null;
}

/**
 * Process ids are reused. A process that started after its id was recorded is
 * another program. Records without a time are from older versions and are trusted.
 */
export function isRecordedProcess(pid, recordedAt) {
  if (!isProcessAlive(pid)) {
    return false;
  }
  const recorded = Date.parse(recordedAt ?? "");
  if (!Number.isFinite(recorded) || pid === process.pid) {
    return true;
  }
  const started = readProcessStartTime(pid);
  return started === null || started <= recorded + 2000;
}

export async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** Stop a process and its children. Resolves to false when the process is still running afterwards. */
export async function stopProcessTree(pid) {
  if (!isProcessAlive(pid)) {
    return true;
  }
  try {
    terminateProcessTree(pid);
  } catch {
    // The check below decides whether it worked.
  }
  if (await waitForProcessExit(pid, 5000)) {
    return true;
  }
  if (process.platform !== "win32") {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Not a process group, or already gone.
      }
    }
  }
  return waitForProcessExit(pid, 2000);
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    // The message is localized, so also check whether the process still exists.
    if (!result.error && (looksLikeMissingProcessMessage(combinedOutput) || !isProcessAlive(pid))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch {
    // Only a process that was started detached leads a group.
  }
  try {
    killImpl(pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process" };
  } catch (error) {
    if (error?.code === "ESRCH") {
      return { attempted: true, delivered: false, method: "process" };
    }
    throw error;
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
