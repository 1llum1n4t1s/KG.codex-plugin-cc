import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { after } from "node:test";

import { teardownBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { retryBusy } from "../plugins/codex/scripts/lib/file-lock.mjs";
import { terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

// The tests check the English texts. Child processes inherit this.
process.env.CODEX_PLUGIN_LANGUAGE = "en";

const tempDirs = [];

export function makeTempDir(prefix = "codex-plugin-test-") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function stopBroker(stateDir) {
  const file = path.join(stateDir, "broker.json");
  if (!fs.existsSync(file)) {
    return;
  }
  const session = JSON.parse(fs.readFileSync(file, "utf8"));
  if (session.sessionDir) {
    teardownBrokerSession({ ...session, killProcess: terminateProcessTree });
  }
}

// Commands leave a shared broker running for the next one, so stop it before its files are removed.
after(() => {
  for (const directory of tempDirs) {
    const own = path.join(directory, "state");
    const dataDirs = fs.existsSync(own) ? fs.readdirSync(own).map((name) => path.join(own, name)) : [];
    const stateDir = resolveStateDir(directory);
    for (const candidate of [...dataDirs, stateDir]) {
      stopBroker(candidate);
    }
    if (path.basename(stateDir).startsWith("codex-plugin-test-")) {
      retryBusy(() => fs.rmSync(stateDir, { recursive: true, force: true }), 5000);
    }
  }
  for (const directory of tempDirs) {
    retryBusy(() => fs.rmSync(directory, { recursive: true, force: true }), 5000);
  }
});

/** Creating symbolic links needs a privilege on Windows. Skips the test without it. */
export function symlinkOrSkip(t, target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") {
      t.skip("symbolic links are not permitted here");
      return false;
    }
    throw error;
  }
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
