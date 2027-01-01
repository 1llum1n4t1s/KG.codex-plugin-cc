import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { t } from "./i18n.mjs";

function readEnv(env, name) {
  if (env[name] !== undefined) {
    return env[name];
  }
  // A plain copy of process.env keeps the original casing ("Path") on Windows.
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Find a program on PATH without ever looking in the current directory, so a
 * file planted in the reviewed repository cannot be started instead.
 */
function findOnWindowsPath(command, env) {
  const names = path.win32.extname(command) ? [command] : [".exe", ".cmd", ".bat"].map((extension) => command + extension);
  const systemRoot = readEnv(env, "SYSTEMROOT") || "C:\\Windows";
  const directories = String(readEnv(env, "PATH") ?? "")
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => path.win32.isAbsolute(entry));
  for (const directory of [...directories, path.win32.join(systemRoot, "System32")]) {
    for (const name of names) {
      const candidate = path.win32.join(directory, name);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function notFound(command) {
  const error = /** @type {NodeJS.ErrnoException} */ (new Error(t("err.program_missing", { command })));
  error.code = "ENOENT";
  return error;
}

/**
 * Turn a program name and its arguments into something that can be spawned
 * without a shell. Throws an ENOENT error when the program is missing.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string }} [options]
 */
export function resolveSpawn(command, args = [], options = {}) {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) !== "win32") {
    return { file: command, args, options: { env, shell: false } };
  }

  const file = path.win32.isAbsolute(command) ? command : findOnWindowsPath(command, env);
  if (!file) {
    throw notFound(command);
  }
  if (!/\.(cmd|bat)$/i.test(file)) {
    return { file, args, options: { env, shell: false } };
  }

  // The npm shim only starts this script with Node, so start it directly.
  const codexScript = path.win32.join(path.win32.dirname(file), "node_modules", "@openai", "codex", "bin", "codex.js");
  if (path.win32.basename(file).toLowerCase() === "codex.cmd" && isFile(codexScript)) {
    return { file: process.execPath, args: [codexScript, ...args], options: { env, shell: false } };
  }

  // Batch files need cmd.exe. Only plain arguments are accepted because cmd.exe quoting is not reliable.
  const unsafe = args.find((argument) => !/^[\w./:=@-]+$/.test(argument));
  if (unsafe !== undefined) {
    throw new Error(t("err.argument_unsafe", { program: path.win32.basename(file), argument: unsafe }));
  }
  const systemRoot = readEnv(env, "SYSTEMROOT") || "C:\\Windows";
  return {
    file: path.win32.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`],
    options: {
      // Keep the batch file from picking up programs in the current directory.
      env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" },
      shell: false,
      windowsVerbatimArguments: true
    }
  };
}
