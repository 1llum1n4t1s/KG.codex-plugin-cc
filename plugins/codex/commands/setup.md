---
description: Check whether the local Codex CLI is ready, show its models and remaining usage, and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" *), Bash(bun --config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml --no-env-file ${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs *), Bash(bun '--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml' --no-env-file '${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs' *), Bash(npm:*), AskUserQuestion
---

Run:

```bash
bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

The plugin runs with Bun 1.5.0 or later. If Bun is missing or older, report that and stop; do not use another runtime.

The command exits with status 1 when Codex is not ready. Its JSON output is still valid, so read it.

If the result says Codex is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun:

```bash
bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user, including `availableModels`, `defaultModel`, and `planUsage.text`. An empty list, `null`, or `planUsage.available: false` means that the item could not be read, not that Codex is not ready.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `!codex login`.
