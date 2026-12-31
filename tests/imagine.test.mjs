import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { parseArgs, splitLeadingOptions } from "../plugins/codex/scripts/lib/args.mjs";
import { createOutputDirectory, resolveOutputDirectory, saveGeneratedImages } from "../plugins/codex/scripts/lib/images.mjs";

const COMPANION = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946000101000001", "hex");

function setup(behavior, env = {}) {
  const repo = fs.realpathSync.native(makeTempDir());
  initGitRepo(repo);
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const statePath = path.join(binDir, "fake-codex-state.json");
  const fullEnv = { ...buildEnv(binDir), CODEX_COMPANION_DIRECT: "1", FAKE_IMAGE_BASE64: PNG.toString("base64"), ...env };
  return {
    repo,
    imagine: (...args) => run(process.execPath, [COMPANION, "imagine", ...args], { cwd: repo, env: fullEnv, input: "" }),
    companion: (...args) => run(process.execPath, [COMPANION, ...args], { cwd: repo, env: fullEnv, input: "" }),
    lastTurn: () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart ?? null : null)
  };
}

test("an image is saved under a new name on every run, and its data is not printed", () => {
  const { repo, imagine, companion } = setup("image");
  const first = imagine("--json", "a red apple");
  assert.equal(first.status, 0, first.stderr);
  const target = path.join(repo, "codex-imagine", "image.png");
  assert.deepEqual(JSON.parse(first.stdout), { status: "completed", error: null, images: [{ path: target, mimeType: "image/png" }] });
  assert.deepEqual(fs.readFileSync(target), PNG);

  const second = imagine("--output", "art/new", "a red apple");
  const third = imagine("--output", "art/new", "a red apple");
  assert.equal(second.stdout, `Saved: ${path.join(repo, "art", "new", "image.png")}\n`);
  assert.equal(third.stdout, `Saved: ${path.join(repo, "art", "new", "image-2.png")}\n`);
  const stored = companion("result");
  assert.match(stored.stdout, /Saved: .*image-2\.png/);
  assert.doesNotMatch(stored.stdout, /codex resume/);
  // An image run is not a task that a later rescue could continue.
  assert.equal(JSON.parse(companion("task-resume-candidate", "--json").stdout).available, false);
});

test("reference images reach Codex as attachments and as absolute paths", () => {
  const { repo, imagine, lastTurn } = setup("image");
  const outside = path.join(fs.realpathSync.native(makeTempDir()), "a photo.jpg");
  fs.writeFileSync(outside, JPEG);
  fs.writeFileSync(path.join(repo, "in.png"), PNG);
  const result = imagine("--image", "in.png", `--image=${outside}`, "--aspect", "16:9", "--", "make it --blue");
  assert.equal(result.status, 0, result.stderr);
  const turn = lastTurn();
  assert.deepEqual(turn.images, [path.join(repo, "in.png"), outside]);
  assert.ok(turn.prompt.includes(`- ${JSON.stringify(path.join(repo, "in.png"))}\n- ${JSON.stringify(outside)}\n`), turn.prompt);
  assert.match(turn.prompt, /<request>\r?\nmake it --blue\r?\n<\/request>/);
  assert.match(turn.prompt, /aspect ratio of 16:9/);
  assert.deepEqual(fs.readFileSync(outside), JPEG);
});

test("unusable arguments are rejected before Codex starts", () => {
  const { repo, imagine, lastTurn } = setup("image");
  fs.writeFileSync(path.join(repo, "fake.png"), "text");
  fs.writeFileSync(path.join(repo, "in.png"), PNG);
  for (const [args, message] of [
    [[], /Describe the image/],
    [["--image", "missing.png", "x"], /could not be read/],
    [["--image", "fake.png", "x"], /must be a PNG, JPEG, or WebP file/],
    [[...Array(6).fill("--image=in.png"), "x"], /at most 5/],
    [["--aspect", "wide", "x"], /Unsupported aspect ratio/],
    [["--output", "..", "x"], /inside the workspace/],
    [["--output", ".git/art", "x"], /outside \.git/],
    [["--output", "cat.png", "x"], /takes a directory/],
    [["--output", "fake.png/deeper", "x"], /not a directory/],
    [["--cwd", ".git", "x"], /outside \.git/],
    ...(process.platform === "win32" ? ["art.", "bad?name", "con/art"].map((name) => [["--output", name, "x"], /Windows does not support/]) : [])
  ]) {
    const result = imagine(...args);
    assert.equal(result.status, 1, `${args}: ${result.stdout}`);
    assert.match(result.stderr, message);
  }
  assert.equal(lastTurn(), null);
});

test("an image that Codex only saved to a file is copied from there", () => {
  const file = path.join(makeTempDir(), "call_1.png");
  fs.writeFileSync(file, JPEG);
  const { repo, imagine } = setup("image-file", { FAKE_IMAGE_PATH: file });
  const result = imagine("x");
  assert.equal(result.stdout, `Saved: ${path.join(repo, "codex-imagine", "image.jpg")}\n`);
  assert.deepEqual(fs.readFileSync(file), JPEG);
});

test("a run without a complete result is a failure with its reason", () => {
  const limit = setup("image-limit").imagine("x");
  assert.equal(limit.status, 1);
  assert.match(limit.stdout, /^No image was saved: The Codex image generation limit has been reached\. It resets at 2030-01-01T00:00:00\.000Z\.\n$/);

  const partial = setup("image-partial-limit").imagine("--json", "x");
  assert.equal(partial.status, 1);
  assert.match(JSON.parse(partial.stdout).error, /limit has been reached/);
  assert.equal(JSON.parse(partial.stdout).images.length, 1);

  const lost = setup("image-no-data").imagine("x");
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /reported an image without its data/);

  const empty = setup("review-ok");
  const none = empty.imagine("--output", "new/art", "--json", "x");
  assert.equal(none.status, 1);
  assert.equal(fs.existsSync(path.join(empty.repo, "new")), false);
  assert.deepEqual(JSON.parse(none.stdout).images, []);
  assert.match(JSON.parse(none.stdout).error, /did not generate an image\.\nHandled the requested task/);

  const { repo, imagine } = setup("image-then-fails");
  const late = imagine("--json", "x");
  assert.equal(late.status, 1);
  const report = JSON.parse(late.stdout);
  assert.equal(report.status, "failed");
  assert.match(report.error, /stream closed/);
  assert.deepEqual(report.images.map((image) => image.path), [path.join(repo, "codex-imagine", "image.png")]);
});

test("a failed save keeps the other images and names the generated file", () => {
  const directory = path.join(fs.realpathSync.native(makeTempDir()), "out");
  const broken = path.join(makeTempDir(), "broken.png");
  fs.writeFileSync(broken, "text");
  const saved = saveGeneratedImages([{ savedPath: broken }, { result: PNG.toString("base64") }], directory);
  assert.deepEqual(saved.images, [{ path: path.join(directory, "image.png"), mimeType: "image/png" }]);
  assert.deepEqual(saved.unsavedPaths, [broken]);
  assert.match(saved.error, /not an image/);
});

test("the output directory may not leave the workspace through a link", () => {
  const root = makeTempDir();
  const outside = makeTempDir();
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  assert.throws(() => resolveOutputDirectory("link/art", root, root), /inside the workspace/);
  const saved = saveGeneratedImages([{ result: PNG.toString("base64") }], path.join(fs.realpathSync.native(root), "link"));
  assert.match(saved.error, /replaced by a link/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(root, "link"));
});

test("cleaning up removes only empty directories that the run created", () => {
  const root = fs.realpathSync.native(makeTempDir());
  const outside = makeTempDir();
  const existing = path.join(root, "assets");
  fs.mkdirSync(existing);
  createOutputDirectory(existing)();
  assert.ok(fs.existsSync(existing));

  createOutputDirectory(path.join(existing, "a", "b"))();
  assert.deepEqual(fs.readdirSync(existing), []);

  const filled = createOutputDirectory(path.join(existing, "a", "b"));
  fs.writeFileSync(path.join(existing, "a", "keep.txt"), "x");
  filled();
  assert.deepEqual(fs.readdirSync(path.join(existing, "a")), ["keep.txt"]);

  const target = path.join(existing, "out");
  const replaced = createOutputDirectory(target);
  fs.rmdirSync(target);
  fs.symlinkSync(outside, target, "junction");
  replaced();
  assert.ok(fs.lstatSync(target).isSymbolicLink());
  assert.ok(fs.existsSync(outside));
  fs.unlinkSync(target);

  const nested = createOutputDirectory(path.join(target, "art"));
  fs.rmdirSync(path.join(target, "art"));
  fs.rmdirSync(target);
  fs.mkdirSync(path.join(outside, "art"));
  fs.symlinkSync(outside, target, "junction");
  nested();
  assert.ok(fs.existsSync(path.join(outside, "art")));
  fs.unlinkSync(target);

  assert.throws(() => createOutputDirectory(path.join(existing, "n".repeat(300))), /cannot be used/);
  assert.throws(() => createOutputDirectory(path.join(root, "c", "d", "n".repeat(300))), /cannot be used/);
  assert.equal(fs.existsSync(path.join(root, "c")), false);
});

test("a repeated option keeps every value, also in a raw argument string", () => {
  const config = { listOptions: ["image"], stopAtFirstPositional: true };
  const argv = splitLeadingOptions(`--image "a b.png" --image=c.png it's --image d.png`, config);
  assert.deepEqual(parseArgs(argv, config), { options: { image: ["a b.png", "c.png"] }, positionals: ["it's --image d.png"] });
});
