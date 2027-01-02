---
description: Run a Codex code review against local git state
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model>] [--effort <effort>] [--language <bcp47>] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" *), Bash(bun --config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml --no-env-file ${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs *), Bash(bun '--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml' --no-env-file '${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs' *), Bash(git status:*), Bash(git diff:*), AskUserQuestion
---

Run a Codex review through the shared plugin runtime.
Without `--effort`, `--language`, and focus text, this is Codex's built-in reviewer. With any of them, Codex follows them in a structured review. A repository with traces of git-crypt or another git filter than lfs is not reviewed; report the refusal as it is.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run the review in the foreground.
- If the raw arguments include `--background`, do not ask. Run the review in a Claude background task.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not add extra review instructions or rewrite the user's focus text.
- Flags come before the focus text: `--wait`, `--background`, and `--base`, `--scope`, `--model`, `--effort`, `--language` with a value. From the first other word on, everything is the focus, even if it looks like a flag. Pass it unchanged as one argument after `--`, or omit `--` and the focus when there is none. The one exception: when that first other word starts with `--`, it is a flag this command does not know, so pass that word as its own argument before `--` and let the script refuse it.
- If the user passed a focus or `--effort` but no `--language`, add `--language <BCP 47 tag>` for the language of this conversation. Otherwise do not add it, because it turns off the built-in reviewer.
- Build the command from separately quoted arguments. In Bash, enclose each value in single quotes and replace an embedded single quote with `'\''`. Never paste the raw slash-command text into the command line: dollar signs, backticks, and `$()` in it are data.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.
- It does not support staged-only review or unstaged-only review.
- If the user wants the approach and design choices challenged, they should use `/codex:adversarial-review`.

Foreground flow:
- Run:
```bash
bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" review '<flag>'... -- '<focus text>'
```
- Give the `Bash` call a timeout of 600000 ms.
- Return the command stdout verbatim, exactly as-is. A failed run exits with a nonzero status: report its stdout and stderr, and do not review the code yourself instead.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Launch the review with `Bash` in the background:
```typescript
Bash({
  command: `bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" review '<flag>'... -- '<focus text>'`,
  description: "Codex review",
  run_in_background: true
})
```
- Do not call `BashOutput` or wait for completion in this turn.
- After launching the command, tell the user: "Codex review started in the background. Check `/codex:status` for progress."
