import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { bunArguments } from "./bun-args.mjs";
import { t } from "./i18n.mjs";

function readEnv(env, name) {
  if (env[name] !== undefined) {
    return env[name];
  }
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

const CODEX_PACKAGE_SCRIPT = /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i;

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return isFile(filePath);
  } catch {
    return false;
  }
}

function findPosixCodexScript(command, env) {
  if (path.basename(command) !== "codex") {
    return null;
  }
  const found = path.isAbsolute(command)
    ? command
    : String(env.PATH ?? "")
        .split(":")
        .filter((entry) => path.isAbsolute(entry))
        .map((entry) => path.join(entry, command))
        .find(isExecutable);
  if (!found) {
    return null;
  }
  try {
    const target = fs.realpathSync(found);
    return CODEX_PACKAGE_SCRIPT.test(target) ? target : null;
  } catch {
    return null;
  }
}

function findBunCodexScript(file) {
  const program = path.win32.basename(file).toLowerCase();
  const metadata = path.win32.join(path.win32.dirname(file), "codex.bunx");
  if (program !== "codex.exe" || !isFile(metadata)) {
    return null;
  }
  const [relative] = fs.readFileSync(metadata).toString("utf16le").split('"', 1);
  const script = path.win32.resolve(path.win32.dirname(file), "..", relative);
  if (!CODEX_PACKAGE_SCRIPT.test(script) || !isFile(script)) {
    throw new Error(t("err.codex_script_missing", { program: file }));
  }
  return script;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string }} [options]
 */
export function resolveSpawn(command, args = [], options = {}) {
  const env = options.env ?? process.env;
  const throughBun = (script) => ({ file: process.execPath, args: bunArguments(script, ...args), options: { env, shell: false } });
  if ((options.platform ?? process.platform) !== "win32") {
    const script = findPosixCodexScript(command, env);
    return script ? throughBun(script) : { file: command, args, options: { env, shell: false } };
  }

  const file = path.win32.isAbsolute(command) ? command : findOnWindowsPath(command, env);
  if (!file) {
    throw notFound(command);
  }
  if (!/\.(cmd|bat)$/i.test(file)) {
    const script = findBunCodexScript(file);
    return script ? throughBun(script) : { file, args, options: { env, shell: false } };
  }

  const codexScript = path.win32.join(path.win32.dirname(file), "node_modules", "@openai", "codex", "bin", "codex.js");
  if (path.win32.basename(file).toLowerCase() === "codex.cmd" && isFile(codexScript)) {
    return throughBun(codexScript);
  }

  const unsafe = args.find((argument) => !/^[\w./:=@-]+$/.test(argument));
  if (unsafe !== undefined) {
    throw new Error(t("err.argument_unsafe", { program: path.win32.basename(file), argument: unsafe }));
  }
  const systemRoot = readEnv(env, "SYSTEMROOT") || "C:\\Windows";
  return {
    file: path.win32.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`],
    options: {
      env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" },
      shell: false,
      windowsVerbatimArguments: true
    }
  };
}
