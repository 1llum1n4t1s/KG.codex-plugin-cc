import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { assertNoFilterTraces } from "../plugins/codex/scripts/lib/filter-traces.mjs";
import { collectAuditContext, collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts");
const COMPANION = path.join(SCRIPTS, "codex-companion.mjs");
const STOP_HOOK = path.join(SCRIPTS, "stop-review-gate-hook.mjs");
const RULE = "*.key filter=crypt\n";
const REFUSED = /Not reviewed: this repository has signs of a git filter/;
const UNCHECKED = /Not reviewed: it could not be checked/;

function git(cwd, ...args) {
  const result = run("git", args, { cwd, shell: false });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function write(cwd, name, text) {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), text);
}

function commit(cwd, message) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

function makeRepo() {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  write(cwd, "app.js", "v1\n");
  commit(cwd, "init");
  return cwd;
}

function ruleInPast(cwd) {
  write(cwd, ".gitattributes", RULE);
  commit(cwd, "rule");
  git(cwd, "rm", "-q", ".gitattributes");
  commit(cwd, "no rule");
}

const TRACES = {
  "an untracked .gitattributes": (cwd) => write(cwd, "sub/.gitattributes", RULE),
  "an ignored .gitattributes": (cwd) => {
    write(cwd, ".git/info/exclude", ".gitattributes\n");
    write(cwd, "sub/file.txt", "x\n");
    write(cwd, "sub/.gitattributes", RULE);
  },
  "a .gitattributes only in the index": (cwd) => {
    write(cwd, ".gitattributes", RULE);
    git(cwd, "add", ".gitattributes");
    fs.rmSync(path.join(cwd, ".gitattributes"));
  },
  "info/attributes": (cwd) => write(cwd, ".git/info/attributes", RULE),
  "core.attributesFile": (cwd) => {
    const file = path.join(makeTempDir(), "attributes");
    fs.writeFileSync(file, RULE);
    git(cwd, "config", "core.attributesFile", file);
  },
  "a macro attribute": (cwd) => write(cwd, ".gitattributes", "[attr]secret filter=crypt\n*.key secret\n"),
  "a past commit": ruleInPast,
  "a branch": (cwd) => {
    git(cwd, "checkout", "-q", "-b", "side");
    write(cwd, ".gitattributes", RULE);
    commit(cwd, "rule");
    git(cwd, "checkout", "-q", "main");
  },
  "a stash": (cwd) => {
    write(cwd, ".gitattributes", RULE);
    git(cwd, "stash", "push", "-q", "--include-untracked");
    git(cwd, "stash", "apply", "-q");
    fs.rmSync(path.join(cwd, ".gitattributes"));
  },
  "local filter settings": (cwd) => git(cwd, "config", "filter.crypt.smudge", "cat"),
  "lfs settings that run something else": (cwd) => {
    git(cwd, "config", "filter.lfs.clean", "cat");
    write(cwd, ".gitattributes", "*.big filter=lfs\n");
  },
  "a quoted pattern without a space": (cwd) => write(cwd, ".gitattributes", '"s.txt"filter=crypt\n'),
  "an empty filter name": (cwd) => write(cwd, ".gitattributes", "*.key filter=\n"),
  "a tab and a byte order mark": (cwd) => write(cwd, ".gitattributes", "\uFEFF*.key\tfilter=crypt\n"),
  "an attributes file beside an untracked file in an ignore rule": (cwd) => {
    write(cwd, ".git/info/exclude", ".gitattributes\n");
    write(cwd, "deep/er/file.txt", "x\n");
    write(cwd, "deep/.gitattributes", RULE);
  },
  "a past .GitAttributes": (cwd) => {
    write(cwd, ".GitAttributes", RULE);
    commit(cwd, "rule");
    git(cwd, "rm", "-q", ".GitAttributes");
    commit(cwd, "no rule");
  },
  "a separate repository inside a tracked folder": (cwd) => {
    write(cwd, "inner/file.txt", "x\n");
    commit(cwd, "inner");
    initGitRepo(path.join(cwd, "inner"));
    git(path.join(cwd, "inner"), "config", "filter.crypt.clean", "cat");
  },
  "a gitlink behind a junction": (cwd) => {
    const outside = makeRepo();
    ruleInPast(outside);
    git(cwd, "update-index", "--add", "--cacheinfo", `160000,${git(outside, "rev-parse", "HEAD")},sm`);
    fs.symlinkSync(outside, path.join(cwd, "sm"), "junction");
  },
  "a git-crypt folder": (cwd) => fs.mkdirSync(path.join(cwd, ".git", "git-crypt"))
};

for (const [name, prepare] of Object.entries(TRACES)) {
  test(`a repository is refused for ${name}`, () => {
    const cwd = makeRepo();
    prepare(cwd);
    assert.throws(() => assertNoFilterTraces(cwd), REFUSED);
  });
}

for (const setting of ["off", "combined", "dense-combined"]) {
  test(`a rule added only by a merge is found with log.diffMerges=${setting}`, () => {
    const cwd = makeRepo();
    git(cwd, "checkout", "-q", "-b", "side");
    write(cwd, "side.txt", "x\n");
    commit(cwd, "side");
    git(cwd, "checkout", "-q", "main");
    git(cwd, "merge", "-q", "--no-ff", "--no-commit", "side");
    write(cwd, ".gitattributes", RULE);
    commit(cwd, "merge with rule");
    git(cwd, "rm", "-q", ".gitattributes");
    commit(cwd, "no rule");
    git(cwd, "config", "log.diffMerges", setting);
    assert.throws(() => assertNoFilterTraces(cwd), REFUSED);
  });
}

test("ignored folders are not searched", () => {
  const cwd = makeRepo();
  write(cwd, ".git/info/exclude", "modules/\n");
  write(cwd, "modules/pkg/.gitattributes", RULE);
  assert.doesNotThrow(() => assertNoFilterTraces(cwd));
});

test("global attributes follow GIT_ATTR_NOSYSTEM and HOME as git does", () => {
  const cwd = makeRepo();
  const home = makeTempDir();
  write(home, ".config/git/attributes", RULE);
  const saved = { ...process.env };
  try {
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.HOME;
    process.env.USERPROFILE = home;
    process.env.HOMEDRIVE = path.parse(home).root.slice(0, 2);
    process.env.HOMEPATH = home.slice(2);
    process.env.GIT_ATTR_NOSYSTEM = "0";
    if (process.platform === "win32") {
      assert.throws(() => assertNoFilterTraces(cwd), REFUSED);
    }
  } finally {
    for (const name of ["XDG_CONFIG_HOME", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "GIT_ATTR_NOSYSTEM"]) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  }
});

test("a refusal names the place and the filter without any content", () => {
  const cwd = makeRepo();
  ruleInPast(cwd);
  assert.throws(
    () => assertNoFilterTraces(cwd),
    (error) => /"commit [0-9a-f]{12} \.gitattributes" \(filter="crypt"\)/.test(error.message) && !error.message.includes("*.key")
  );
});

test("a repository with only Git LFS or no filter passes", () => {
  const cwd = makeRepo();
  write(cwd, ".gitattributes", "# *.key filter=crypt\n*.big filter=lfs diff=lfs merge=lfs -text\n");
  git(cwd, "config", "filter.lfs.clean", "git-lfs clean -- %f");
  git(cwd, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
  git(cwd, "config", "filter.lfs.process", "git-lfs filter-process");
  commit(cwd, "lfs");
  assert.doesNotThrow(() => assertNoFilterTraces(cwd));
  assert.doesNotThrow(() => assertNoFilterTraces(makeRepo()));
});

test("a command that only mentions git-lfs is refused under the name lfs", () => {
  for (const command of [
    "A=/git-lfs sh other.sh",
    "\"$(sh other.sh)/git-lfs\" clean",
    "\"`sh other.sh`/git-lfs\" clean",
    "git-lfs\nsh other.sh",
    "git-lfs\nclean"
  ]) {
    const cwd = makeRepo();
    write(cwd, ".gitattributes", "*.big filter=lfs\n");
    git(cwd, "config", "filter.lfs.clean", command);
    assert.throws(() => assertNoFilterTraces(cwd), REFUSED, command);
  }
});

function withSubmodule(prepare) {
  const source = makeRepo();
  prepare(source);
  const cwd = makeRepo();
  git(cwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source.replaceAll("\\", "/"), "sm");
  commit(cwd, "submodule");
  return cwd;
}

test("a filter inside a submodule or an inner repository refuses the whole repository", () => {
  assert.throws(() => assertNoFilterTraces(withSubmodule(ruleInPast)), REFUSED);
  const cwd = makeRepo();
  const source = makeRepo();
  ruleInPast(source);
  git(cwd, "clone", "-q", source.replaceAll("\\", "/"), "deeper/nested");
  assert.throws(() => assertNoFilterTraces(cwd), /deeper\/nested commit/);
});

test("submodules without filters or without files pass", () => {
  const cwd = withSubmodule(() => {});
  assert.doesNotThrow(() => assertNoFilterTraces(cwd));
  const clone = path.join(makeTempDir(), "clone");
  git(cwd, "clone", "-q", cwd, clone);
  assert.doesNotThrow(() => assertNoFilterTraces(clone));
  const audit = collectAuditContext(clone, { mode: "repository" });
  assert.deepEqual(audit.missingSubmodules, ["sm"]);
  assert.match(audit.fileLists, /<submodules_without_files_/);
});

const UNCHECKABLE = {
  "an attributes file that cannot be read": (cwd) => fs.mkdirSync(path.join(cwd, ".git", "info", "attributes"), { recursive: true }),
  "a missing attributes blob": (cwd) => {
    write(cwd, ".gitattributes", "*.txt -diff\n");
    commit(cwd, "rule");
    const sha = git(cwd, "rev-parse", "HEAD:.gitattributes");
    fs.rmSync(path.join(cwd, ".git", "objects", sha.slice(0, 2), sha.slice(2)), { force: true });
  },
  "a submodule folder with files and no repository": (cwd) => {
    git(cwd, "update-index", "--add", "--cacheinfo", `160000,${git(cwd, "rev-parse", "HEAD")},sm`);
    write(cwd, "sm/file.txt", "x\n");
  },
  "a broken ref": (cwd) => write(cwd, ".git/refs/heads/broken", `${"1".repeat(40)}\n`)
};

for (const [name, prepare] of Object.entries(UNCHECKABLE)) {
  test(`a repository is refused for ${name}`, () => {
    const cwd = makeRepo();
    prepare(cwd);
    assert.throws(() => assertNoFilterTraces(cwd), UNCHECKED);
  });
}

function fakeCodex(behavior) {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_DIRECT: "1" };
  const statePath = path.join(binDir, "fake-codex-state.json");
  const state = () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {});
  return { env, state };
}

function assertNothingSent(state) {
  assert.equal(state.lastTurnStart, undefined);
  assert.equal(state.lastReviewStart, undefined);
  assert.deepEqual(state.threads ?? [], []);
}

test("no review command sends anything from a repository with traces", () => {
  const cwd = makeRepo();
  ruleInPast(cwd);
  write(cwd, "app.js", "changed\n");
  for (const args of [["review"], ["review", "check it"], ["adversarial-review"], ["audit"]]) {
    const { env, state } = fakeCodex();
    const result = run(process.execPath, [COMPANION, ...args], { cwd, env });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout + result.stderr, REFUSED);
    assert.match(result.stdout + result.stderr, /no option to override/);
    assertNothingSent(state());
    const stored = run(process.execPath, [COMPANION, "result"], { cwd, env });
    assert.match(stored.stdout + stored.stderr, REFUSED, args.join(" "));
  }
});

test("the built-in review and a structured review run without traces", () => {
  const cwd = makeRepo();
  write(cwd, "app.js", "changed\n");
  for (const args of [["review"], ["adversarial-review"]]) {
    const { env } = fakeCodex();
    const result = run(process.execPath, [COMPANION, ...args], { cwd, env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
  assert.match(collectReviewContext(cwd, resolveReviewTarget(cwd, {})).content, /changed/);
});

test("the stop review is skipped with a message and does not block", () => {
  const cwd = makeRepo();
  ruleInPast(cwd);
  const { env, state } = fakeCodex();
  const setup = run(process.execPath, [COMPANION, "setup", "--enable-review-gate", "--json"], { cwd, env });
  assert.equal(setup.status, 0, setup.stderr);
  const result = run(process.execPath, [STOP_HOOK], {
    cwd,
    env,
    input: JSON.stringify({ cwd, session_id: "sess-traces", last_assistant_message: "done" })
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.decision, undefined);
  assert.match(output.systemMessage, REFUSED);
  assert.match(output.systemMessage, /The stop was allowed without a review/);
  assertNothingSent(state());
});
