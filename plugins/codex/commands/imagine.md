---
description: Generate or edit an image with Codex and save it in the workspace
argument-hint: '[--image <path>]... [--output <dir>] [--aspect <w:h>] [--model <model>] [--effort <effort>] [--prompt-file <path>] [description ...]'
disable-model-invocation: true
allowed-tools: Bash(bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" *), Bash(bun --config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml --no-env-file ${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs *), Bash(bun '--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml' --no-env-file '${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs' *), Write
---

Generate an image from the user's description through the shared plugin runtime.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:

- Require an image description, given either as text or as `--prompt-file <path>`. If there is none, ask for it and stop.
- Pass the description verbatim. Do not rewrite, translate, or extend it.
- Run once, in the foreground. Every run uses the user's Codex quota, so do not retry on your own.
- Interpret only leading known options: `--image`, `--output`, `--aspect`, `--model` (`-m`), `--effort`, `--cwd` (`-C`), `--prompt-file`, and `--json`. At the first other token or a standalone `--`, the rest is the description.
- `--image <path>` passes a PNG, JPEG, or WebP file as a reference image or as the image to edit. Repeat it for up to 5 files.
- When the description names an existing image file as a reference or as the image to edit, add `--image` for that file and still pass the description verbatim. The same applies to an image attached to the conversation whose file path you know. If you do not know the path, ask for it. Never add a file that the user did not refer to.
- Add `--output <dir>` or `--aspect <w:h>` only when the user names one. `--output` is a directory inside the repository; the default is `codex-imagine/`.

Run it with a timeout of 600000 ms:

```bash
bun "--config=${CLAUDE_PLUGIN_ROOT}/config/bunfig.toml" --no-env-file "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" imagine --json <options> -- '<description>'
```

Quote every value for the shell, and replace a single quote inside the description with `'\''`. For a description with several lines, write it to a temporary UTF-8 file outside the repository, pass `--prompt-file <absolute-path>` instead of the text, and remove that file afterwards. Do not remove a prompt file that the user passed.

The output is JSON in every display language. Return the saved paths in `images[].path` and any `error` verbatim. A non-zero exit is a failure: only the files in `images` were saved. If there are `unsavedPaths`, tell the user that those images were generated but not saved, and where they are, instead of generating them again. If there is no JSON, return stderr verbatim. If Codex is missing or not signed in, tell the user to run `/codex:setup`.
