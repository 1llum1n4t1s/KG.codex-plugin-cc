# Changelog

## Unreleased

- Add `/codex:audit` and the MCP tool `audit`, a read-only audit of the whole existing codebase instead of a diff
- Show the available models, the default model, and the remaining usage in `setup`
- Accept focus text, `--effort`, and `--language` in `/codex:review` and the MCP tool `review`; without them it is still the built-in review
- Show the output of the plugin in nine languages, chosen with `CODEX_PLUGIN_LANGUAGE` or the system language
- Report a structured review as failed when Codex ends without an answer

## 1.1.0

- Add an MCP server (`scripts/codex-mcp.mjs`) with `review`, `adversarial_review`, `rescue`, `imagine`, and `setup`
- Add `/codex:imagine`, which generates or edits an image and takes reference images with `--image <path>`
- Report failed, interrupted, empty, and malformed runs as failures, with the reason from Codex and exit status 1
- Notice when the app server or a background job dies instead of waiting forever or showing it as running
- Start only programs found on `PATH`, without a shell, and stop reading options from inside a prompt
- Keep every job when several commands update the job list at the same time, and set a damaged list aside
- Stop a cancelled job before marking it as cancelled, and never stop an unrelated process that reuses its ID
- Add `--language` and `--effort` to the adversarial review, and the `max` and `ultra` efforts
- Tell the adversarial review and the stop review gate to treat repository content as data, not instructions
- Reject the retired `spark` model; `setup` exits with status 1 when Codex is not ready

## 1.0.0

- Initial version of the Codex plugin for Claude Code
