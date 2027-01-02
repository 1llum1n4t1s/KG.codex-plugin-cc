import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

for (const name of ["review", "adversarial-review", "audit"]) {
  test(`${name} never pastes the raw arguments into its command line`, () => {
    const source = read(`commands/${name}.md`);
    assert.match(source, /disable-model-invocation:\s*true/);
    assert.ok(source.includes(`codex-companion.mjs" ${name} '<flag>'... -- '<focus text>'`));
    assert.ok(!source.includes(`codex-companion.mjs" ${name} "$ARGUMENTS"`));
    assert.match(source, /replace an embedded single quote with `'\\''`/);
    assert.doesNotMatch(source, /Bash\(git:\*\)/);
  });
}

test("imagine passes only files the user referred to and never repeats a run on its own", () => {
  const source = read("commands/imagine.md");
  assert.match(source, /codex-companion\.mjs" imagine --json <options> -- '<description>'/);
  assert.match(source, /replace a single quote inside the description with `'\\''`/);
  assert.match(source, /do not retry on your own/i);
  assert.match(source, /Never add a file that the user did not refer to/);
});

test("continue is not exposed as a user-facing command", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, [
    "adversarial-review.md",
    "audit.md",
    "cancel.md",
    "imagine.md",
    "rescue.md",
    "result.md",
    "review.md",
    "setup.md",
    "status.md",
    "transfer.md"
  ]);
});

test("rescue routes through the subagent and passes the task on stdin", () => {
  const rescue = read("commands/rescue.md");
  assert.match(rescue, /subagent_type: "codex:codex-rescue"/);
  assert.doesNotMatch(rescue, /^context:\s*fork\b/m);
  assert.match(read("agents/codex-rescue.md"), /on stdin with a quoted heredoc/);
  assert.match(read("skills/codex-cli-runtime/SKILL.md"), /codex-companion\.mjs" task <flags>` with the task text on stdin/);
});

test("transfer, result, and cancel pass their arguments as one quoted value", () => {
  for (const name of ["transfer", "result", "cancel"]) {
    const source = read(`commands/${name}.md`);
    assert.match(source, /disable-model-invocation:\s*true/);
    assert.ok(source.includes(`codex-companion.mjs" ${name} "$ARGUMENTS"`));
  }
});

test("hooks keep session-end cleanup and stop gating enabled", () => {
  const source = read("hooks/hooks.json");
  assert.match(source, /SessionStart/);
  assert.match(source, /SessionEnd/);
  assert.match(source, /stop-review-gate-hook\.mjs/);
  assert.match(source, /session-lifecycle-hook\.mjs/);
});
