---
description: Cancel an active background Codex job in this repository
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" *), Bash(bun --config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml --no-env-file ${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs *), Bash(bun '--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml' --no-env-file '${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs' *)
---

!`bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" cancel "$ARGUMENTS"`
