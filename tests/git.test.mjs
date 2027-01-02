import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectAuditContext, collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run, symlinkOrSkip, writeExecutable } from "./helpers.mjs";

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectAuditContext lists files without ignored ones, on one line each, up to its limits", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, ".gitignore"), "secret.env\n");
  fs.writeFileSync(path.join(cwd, "secret.env"), "TOKEN=1\n");
  fs.writeFileSync(path.join(cwd, "draft.js"), "export {};\n");
  run("git", ["add", ".gitignore"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const blob = run("git", ["rev-parse", "HEAD:.gitignore"], { cwd }).stdout.trim();
  const added = run("git", ["-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", `100644,${blob},evil\n## name`], { cwd, shell: false });
  assert.equal(added.status, 0, added.stderr);

  const audit = collectAuditContext(cwd, {});
  assert.match(audit.fileLists, /^"evil\\n## name"$/m);
  assert.match(audit.fileLists, /^"draft\.js"$/m);
  assert.match(audit.content, /init/);
  assert.doesNotMatch(audit.content + audit.fileLists, /secret\.env/);

  for (const limit of [{ maxFiles: 1 }, { maxBytes: 14 }]) {
    assert.match(collectAuditContext(cwd, {}, limit).fileLists, /Listed 1 of 2 names\. Find the rest yourself/);
  }
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  if (!symlinkOrSkip(t, "missing-target", path.join(cwd, "broken-link"))) {
    return;
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: symbolic link to .*missing-target/);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
  assert.match(context.collectionGuidance, /git diff --no-ext-diff[^\n`]* --ignore-submodules=none --cached`/);
  assert.match(context.collectionGuidance, /git ls-files --others --exclude-standard/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

function commitAll(cwd, message = "change") {
  run("git", ["add", "-A"], { cwd });
  const result = run("git", ["commit", "-m", message], { cwd });
  assert.equal(result.status, 0, result.stderr);
}

function makeRepo(files = { "app.js": "console.log('v1');\n" }) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  commitAll(cwd, "init");
  return cwd;
}

function review(cwd, options = {}, contextOptions = {}) {
  const target = resolveReviewTarget(cwd, options);
  return { target, context: collectReviewContext(cwd, target, contextOptions) };
}

const forward = (file) => file.replaceAll("\\", "/");

function markerProgram() {
  const directory = makeTempDir();
  const marker = path.join(directory, "ran");
  const program = path.join(directory, "program");
  writeExecutable(program, `#!/bin/sh\necho ran >> '${forward(marker)}'\n`);
  return { marker, program: forward(program) };
}

test("a review started in a subfolder sees untracked files at the root", () => {
  const cwd = makeRepo({ "sub/keep.js": "export {};\n" });
  fs.writeFileSync(path.join(cwd, "root-new.js"), "ROOT_UNTRACKED\n");

  const { target, context } = review(path.join(cwd, "sub"));

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /ROOT_UNTRACKED/);
});

test("diff.relative does not hide changes outside the subfolder", () => {
  const cwd = makeRepo({ "app.js": "v1\n", "sub/keep.js": "export {};\n" });
  run("git", ["config", "diff.relative", "true"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "ROOT_CHANGE\n");

  const { target, context } = review(path.join(cwd, "sub"));

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /ROOT_CHANGE/);
});

test("untracked files behind a linked directory are not read", () => {
  const cwd = makeRepo({ ".gitignore": "ignored/\n" });
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE_SECRET\n");
  fs.mkdirSync(path.join(cwd, "ignored"));
  fs.writeFileSync(path.join(cwd, "ignored", "env.txt"), "IGNORED_SECRET\n");
  fs.symlinkSync(outside, path.join(cwd, "out-link"), "junction");
  fs.symlinkSync(path.join(cwd, "ignored"), path.join(cwd, "in-link"), "junction");

  const { context } = review(cwd, { scope: "working-tree" });

  assert.doesNotMatch(context.content, /OUTSIDE_SECRET|IGNORED_SECRET/);
  assert.match(context.content, /### out-link[^\n]*\n\(skipped: /);
  assert.match(context.content, /### in-link[^\n]*\n\(skipped: /);
});

test("submodule changes are described without running the submodule's programs", () => {
  const source = makeRepo({ "lib.js": "v1\n", ".gitattributes": "*.js diff=mark\n" });
  const cwd = makeRepo();
  const added = run("git", ["-c", "protocol.file.allow=always", "submodule", "add", forward(source), "sm"], { cwd });
  assert.equal(added.status, 0, added.stderr);
  commitAll(cwd, "submodule");
  const sm = path.join(cwd, "sm");
  const head = (dir) => run("git", ["rev-parse", "HEAD"], { cwd: dir }).stdout.trim();
  const oldSha = head(sm);
  run("git", ["config", "user.name", "t"], { cwd: sm });
  run("git", ["config", "user.email", "t@example.com"], { cwd: sm });
  fs.writeFileSync(path.join(sm, "lib.js"), "v2\n");
  commitAll(sm);
  const newSha = head(sm);
  const { marker, program } = markerProgram();
  run("git", ["config", "diff.external", program], { cwd: sm });
  run("git", ["config", "diff.mark.textconv", program], { cwd: sm });

  const unstaged = review(cwd, { scope: "working-tree" }).context;
  assert.ok(unstaged.fileLists.includes(`-C sm -c core.fsmonitor=false diff --no-ext-diff --no-textconv --ignore-submodules=none ${oldSha}\``));
  assert.doesNotMatch(unstaged.fileLists, /0{40}/);

  run("git", ["add", "sm"], { cwd });
  const staged = review(cwd, { scope: "working-tree" }).context;
  assert.ok(staged.fileLists.includes(`git -C sm diff --no-ext-diff --no-textconv --ignore-submodules=none ${oldSha} ${newSha}`));
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(path.join(cwd, "note.txt"), "note\n");
  run("git", ["add", "note.txt"], { cwd });
  run("git", ["commit", "-m", "bump"], { cwd });
  run("git", ["submodule", "deinit", "-f", "sm"], { cwd });
  const gone = review(cwd, { base: "HEAD~1" }).context;
  assert.match(gone.fileLists, /sm/);
  assert.match(gone.fileLists, /not initialized/);
  assert.doesNotMatch(gone.fileLists + gone.collectionGuidance, /git -C/);
});

test("git color, signature and encoding settings do not change what is collected", () => {
  const cwd = makeRepo();
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "v2\n");
  run("git", ["add", "app.js"], { cwd });
  const tree = run("git", ["write-tree"], { cwd }).stdout.trim();
  const parent = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const who = "t <t@example.com> 1700000000 +0000";
  const signed = run("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
    cwd,
    input: `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n\ncaf\u00e9 change\n`
  }).stdout.trim();
  run("git", ["reset", "--soft", signed], { cwd });
  const { marker, program } = markerProgram();
  for (const [key, value] of [
    ["color.ui", "always"],
    ["color.diff", "always"],
    ["color.status", "always"],
    ["log.showSignature", "true"],
    ["gpg.program", program],
    ["i18n.logOutputEncoding", "ISO-8859-1"]
  ]) {
    run("git", ["config", key, value], { cwd });
  }

  const branch = review(cwd, { base: "main" }).context;
  const audit = collectAuditContext(cwd, {});
  fs.writeFileSync(path.join(cwd, "app.js"), "v3\n");
  const tree3 = review(cwd).context;

  for (const { content } of [branch, audit, tree3]) {
    assert.doesNotMatch(content, /\u001b/);
  }
  assert.match(branch.content, /caf\u00e9 change/);
  assert.match(audit.content, /caf\u00e9 change/);
  assert.equal(fs.existsSync(marker), false);
});

test("review lists are cut at their limits and omitted untracked files are counted", () => {
  const cwd = makeRepo();
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), "x\n");
    commitAll(cwd, name);
  }

  const { content: branch, fileLists } = review(cwd, { base: "main" }, { maxFiles: 1, includeDiff: false }).context;
  assert.match(branch, /Listed 1 of 3 commits\./);
  assert.match(branch, /Listed 1 of 3 lines\.[\s\S]*3 files changed/);
  assert.match(fileLists, /Listed 1 of 3 names\./);

  for (const name of ["d.js", "e.js", "f.js"]) {
    fs.writeFileSync(path.join(cwd, name), "UNTRACKED\n");
  }
  const limits = { maxFiles: 1, includeDiff: false, maxUntrackedBytes: 1 };
  const tree = review(cwd, {}, limits).context.content;
  assert.match(tree, /## Git Status\n\n\?\? d\.js\n\(Listed 1 of 3 files\./);
  assert.match(tree, /2 more untracked file\(s\).*git ls-files --others --exclude-standard/);
  assert.doesNotMatch(tree, /### [ef]\.js/);
});

test("a branch review pins both ends to commit IDs", () => {
  const cwd = makeRepo();
  const base = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  run("git", ["update-ref", "refs/remotes/origin/-x", base], { cwd, shell: false });
  run("git", ["update-ref", "refs/heads/-x", base], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/-x"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "v2\n");
  commitAll(cwd);
  const head = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();

  const { target, context } = review(cwd, {}, { includeDiff: false });

  assert.equal(target.baseRef, "-x");
  assert.equal(target.label, "branch diff against -x");
  assert.ok(context.collectionGuidance.includes(`${base} ${head}\``), context.collectionGuidance);
});

test("file names cannot start a line of their own in untracked headings", () => {
  const cwd = makeRepo();
  fs.writeFileSync(path.join(cwd, "a\u2028## b.js"), "x\n");

  const { context } = review(cwd, { scope: "working-tree" });

  assert.doesNotMatch(context.content, /\u2028/);
  assert.match(context.content, /^### "a\\u2028## b\.js"$/m);
});

test("git variables that point elsewhere are not passed on", (t) => {
  const cwd = makeRepo();
  const other = makeRepo({ "other.js": "OTHER\n" });
  fs.writeFileSync(path.join(other, "other.js"), "OTHER_REPO_CHANGE\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "OWN_CHANGE\n");
  const saved = { ...process.env };
  t.after(() => {
    delete process.env.GIT_DIR;
    delete process.env.git_work_tree;
    Object.assign(process.env, saved);
  });
  process.env.GIT_DIR = path.join(other, ".git");
  if (process.platform === "win32") {
    process.env.git_work_tree = other;
  }

  const { context } = review(cwd);

  assert.match(context.content, /OWN_CHANGE/);
  assert.doesNotMatch(context.content, /OTHER_REPO_CHANGE/);
});

test("a default branch that no longer exists is not returned", () => {
  const cwd = makeRepo();
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away"], { cwd });

  assert.equal(resolveReviewTarget(cwd, { scope: "branch" }).baseRef, "main");
});

test("conflicting or unknown scopes are rejected even with --base", () => {
  const cwd = makeRepo();

  assert.throws(() => resolveReviewTarget(cwd, { base: "main", scope: "working-tree" }), /--base cannot be used with --scope working-tree/);
  assert.throws(() => resolveReviewTarget(cwd, { base: "main", scope: "staged" }), /Unsupported review scope/);
});

test("bidirectional and zero-width characters are shown, and counted after that", () => {
  const cwd = makeRepo();
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "a\u202eb\u{e0041}\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-F", "-"], { cwd, input: "sub\u200bject\n" });

  const branch = review(cwd, { base: "main" }).context.content;
  assert.ok(branch.includes("a\\u202eb\\u{e0041}"), branch);
  assert.ok(branch.includes("sub\\u200bject"), branch);

  fs.writeFileSync(path.join(cwd, "ne\u2066w.js"), "x\ufeffy\n");
  const tree = review(cwd).context.content;
  assert.ok(tree.includes("ne\\u2066w.js"), tree);
  assert.ok(tree.includes("x\\ufeffy"), tree);

  fs.writeFileSync(path.join(cwd, "app.js"), "\u061c".repeat(200));
  assert.equal(review(cwd, {}, { maxInlineDiffBytes: 1000 }).context.inputMode, "self-collect");
});
