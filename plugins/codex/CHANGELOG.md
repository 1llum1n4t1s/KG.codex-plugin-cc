# Changelog

## Unreleased

## 1.1.1

- Require Bun 1.5.0 or later instead of Node.js; install Bun before updating the plugin, and change the command of a registered MCP server as shown in the README
- Show the latest job that you started in `/codex:result` without an id, not a later stop-time review
- Show the review gate as unknown, with the reason, when its saved setting is damaged or has the wrong type; the stop hook still allows the stop
- Return `needs-attention` when a review could not inspect the code it needed
- Put a reversed line range of a finding in order
- Remove control and direction characters from job status output
- Remove the request of a background task from its job record once the task starts or ends
- Keep the thread of a task that quotes the stop review text, so that it can be resumed
- Rename the marketplace from `openai-codex` to `kagayoi-codex`; remove the old one with `/plugin marketplace remove openai-codex`, add it again, and turn the review gate back on if you use it
- Add `/codex:audit` and the MCP tool `audit`, a read-only audit of the whole existing codebase instead of a diff
- Show the available models, the default model, and the remaining usage in `setup`
- Accept focus text, `--effort`, and `--language` in `/codex:review` and the MCP tool `review`; without them it is still the built-in review
- Show the output of the plugin in nine languages, chosen with `CODEX_PLUGIN_LANGUAGE` or the system language
- Report a structured review as failed when Codex ends without an answer
- Refuse reviews, audits, and the stop-time review in a repository that uses, or shows traces of having used, git-crypt or another git filter than lfs, including inside a submodule or a repository or worktree inside it, and when that cannot be checked; there is no option to override it
- Only mention a submodule that has no files here, with `git submodule update --init`
- Keep one limit of 768 KB for the whole repository context of a prompt
- Recognize a folder without a repository in the stop-time review also where git prints another language
- Name a `--base` without a common ancestor as such
- Refuse a mistyped or unsupported option instead of ignoring it or reading it as text, and refuse empty option values
- Reject language tags with extensions, and no longer need Git 2.30 for a branch review
- Do not report a thread with a system error as completed, or a running background task as failed
- Do not interrupt the shared runtime when cancelling a direct run, and remove the folder of a replaced old broker
- Keep two processes from holding one lock when reclaiming takes long, and do not leave a lock behind or clear reclaim records when reading it fails for a moment
- Replace a shared runtime record that has no usable endpoint, and remove its folder when Windows is slow to release it
- Refuse a mistyped leading option of `/codex:review` also when the arguments arrive as one string
- Ask git about attributes in groups, so that very large repositories can be audited
- Keep both leading backslashes of a network path in the arguments
- Keep the prompt templates intact in checkouts that use CRLF line endings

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
