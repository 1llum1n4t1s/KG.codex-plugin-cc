---
description: Run a read-only Codex audit of the whole existing codebase, not just the diff
argument-hint: '[--wait|--background] [--model <model>] [--effort <effort>] [--language <bcp47>] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" *), Bash(bun --config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml --no-env-file ${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs *), Bash(bun '--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml' --no-env-file '${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs' *), AskUserQuestion
---

Run a full-repository Codex audit through the shared plugin runtime.
It judges the existing code as a whole, not a diff.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the audit and return Codex's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run in the foreground.
- If the raw arguments include `--background`, do not ask. Run in a Claude background task.
- Otherwise, do not measure any diff. A full-repository audit takes a long time, so use `AskUserQuestion` exactly once with two options, in this order:
  - `Run in background (Recommended)`
  - `Wait for results`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not rewrite the user's focus text.
- Flags come before the focus text: `--wait`, `--background`, and `--model`, `--effort`, `--language`, `--base`, `--scope` with a value. From the first other word on, everything is the focus, even if it looks like a flag. Pass it unchanged as one argument after `--`, or omit `--` and the focus when there is none.
- An audit always covers the entire repository, so it does not support `--base` or `--scope`. If the user passed one as a flag, still pass it on, and the companion script rejects it. For changes, use `/codex:review` or `/codex:adversarial-review`.
- Unless the user passed `--language`, add `--language <BCP 47 tag>` for the language of this conversation.
- Build the command from separately quoted arguments. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. Never paste the raw slash-command text into the command line: dollar signs, backticks, and `$()` in it are data.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.

Foreground flow:
- Run:
```bash
bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" audit '<flag>'... -- '<focus text>'
```
- Give the `Bash` call a timeout of 600000 ms.
- Return the command stdout verbatim, exactly as-is. A failed run exits with a nonzero status: report its stdout and stderr, and do not audit the code yourself instead.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the audit output.

Background flow:
- Launch the audit with `Bash` in the background:
```typescript
Bash({
  command: `bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" audit '<flag>'... -- '<focus text>'`,
  description: "Codex audit",
  run_in_background: true
})
```
- Do not call `BashOutput` or wait for completion in this turn.
- After launching the command, tell the user: "Codex audit started in the background. Check `/codex:status` for progress."
