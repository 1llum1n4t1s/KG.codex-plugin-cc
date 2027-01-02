# Codex plugin for Claude Code

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

## What You Get

- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a review that challenges the approach and design
- `/codex:audit` to audit the whole existing codebase, not just the diff
- `/codex:imagine` to generate or edit an image
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **[Bun](https://bun.com/docs/installation) 1.5.0 or later**, on the `PATH` as `bun`
  - The plugin runs with Bun only. Install Bun before you install or update the plugin.
  - A Codex CLI installed with `npm install -g` or `bun install -g` is also started through Bun, so that it does not read the `bunfig.toml` or `.env` of your repository.
  - Installing Codex CLI with `npm`, as shown below, needs Node.js and npm. `bun install -g @openai/codex` does not.

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add 1llum1n4t1s/KG.codex-plugin-cc
```

This is a fork of `openai/codex-plugin-cc`. Both use the plugin name `codex`, so if you installed the original, or this fork under its earlier marketplace name `openai-codex`, remove it first with `/plugin marketplace remove openai-codex`, which also uninstalls its plugins.

Install the plugin:

```bash
/plugin install codex@kagayoi-codex
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

One simple first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. It also supports `--wait` and `--background`.

You can add `--effort`, `--language <bcp47>` for the language of the answer, and focus text after the flags. Without them, this is the built-in reviewer of Codex. With any of them, Codex follows them in a structured review with a verdict, findings, and next steps. Use [`/codex:adversarial-review`](#codexadversarial-review) when you want the approach itself challenged.

Reviews and audits, including this built-in one, do not run in a repository that uses a git filter; see [repositories with git filters](#repositories-with-git-filters).

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --background
/codex:review --effort high check the error handling of the new upload path
```

This command is read-only and will not perform any changes. When run in the background you can use [`/codex:status`](#codexstatus) to check on the progress and [`/codex:cancel`](#codexcancel) to cancel the ongoing task.

### `/codex:adversarial-review`

Runs a review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review.
It also supports `--wait` and `--background`. Like `/codex:review`, it can take `--effort`, `--language <bcp47>` for the language of the answer, and extra focus text after the flags.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code.

### `/codex:audit`

Audits the **whole existing codebase**, not just a diff. It works on a clean repository too.

Codex gets a list of the tracked and untracked files (ignored files are left out) and the recent commits, then reads the files itself. The summary names the areas it did not inspect.

It takes `--wait`, `--background`, `--model`, `--effort`, `--language <bcp47>`, and extra focus text after the flags. It does not take `--base` or `--scope`; use `/codex:review` or `/codex:adversarial-review` for changes. A full audit can take a long time, so running it in the background is recommended.

Examples:

```bash
/codex:audit
/codex:audit --background check how secrets and user input are handled
```

This command is read-only. It does not fix code.

#### Repositories with git filters

Repositories that use, or show traces of having used, git-crypt or a custom git filter are not reviewed; a repository that only uses Git LFS can be reviewed. A repository with no trace left anywhere cannot be told apart.

This covers `/codex:review`, `/codex:adversarial-review`, `/codex:audit`, their MCP tools, and the stop-time review, which then allows the stop and says that nothing was reviewed. A trace is a `filter=<name>` other than lfs in any attributes file (working tree, index, `info/attributes`, global or system) or in a `.gitattributes` of any commit reachable from a ref or a reflog, a `filter.<name>` command other than lfs in the settings of the repository, or a `git-crypt` folder in the git directory. Submodules and repositories or worktrees inside the repository are checked too, and when something cannot be checked, the run is refused. There is no option to override this. A rescue task (`/codex:rescue` and the `rescue` tool) still runs and only gets a warning not to read such files.

The whole repository context in a prompt is limited to 768 KB. Lists that are longer are cut, and say how many names they show.

### `/codex:rescue`

Hands a task to Codex through the `codex:codex-rescue` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, and `--fresh`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread of the current Claude session for this repo.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --model gpt-6-luna --effort medium investigate the flaky integration test
/codex:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults.
- `spark` (`gpt-5.3-codex-spark`) was retired on 2026-09-14, so the plugin rejects it
- `--effort` accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`; which of them work depends on the model
- a run that fails, stops early, or returns no answer is reported as a failure with its reason and exits with status 1
- follow-up rescue requests can continue the latest rescue task of the same Claude session in the repo

### `/codex:imagine`

Generates or edits an image with Codex's built-in image tool and saves it in the workspace.

Examples:

```bash
/codex:imagine a watercolor fox in a snowy forest
/codex:imagine --aspect 16:9 --output assets/hero a calm sea at sunrise
/codex:imagine --image photo.png --image style.jpg redraw the photo in this style
```

- `--image <path>` passes a PNG, JPEG, or WebP file to edit or use as a reference. Repeat it for up to 5 files. The files can be outside the repository and are not changed.
- `--output <dir>` is a directory inside the repository. The default is `codex-imagine/`. Existing files are never overwritten.
- `--aspect <w:h>` asks for an aspect ratio. Codex passes it on as part of the description, so the result can differ.
- Images use your Codex usage limits. The image tool needs a Codex version that includes it and an OpenAI sign-in.

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override; enclose a path that contains spaces in single quotes. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects`, and older Codex versions that do not expose session import must be upgraded before using this command.

### `/codex:status`

Shows running and recent Codex jobs for the current repository.

Examples:

```bash
/codex:status
/codex:status task-abc123
```

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

### `/codex:result`

Shows the final stored Codex output for a finished job. Without an id, a stop-time review is shown only when there is no other job.
For a rescue run, it also includes the Codex session ID when available, so you can reopen that run directly in Codex with `codex resume <session-id>`. Reviews, audits, and stop-gate reviews cannot be reopened.

Examples:

```bash
/codex:result
/codex:result task-abc123
```

### `/codex:cancel`

Cancels an active background Codex job.

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
```

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.

It also shows the models you can use, the default model, and how much of your usage limits is left. What Codex cannot report, such as the remaining usage with an API key, is shown as not readable and does not affect whether Codex is ready.

You can also use `/codex:setup` to manage the optional review gate.

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. The stop is blocked only when the review finds issues, so Claude can address them first. If the review cannot run, the stop is allowed and you are told why. If the saved gate setting is damaged, `/codex:status` and `/codex:setup` show the gate as unknown and the stop is allowed; run `/codex:setup --enable-review-gate` again.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## MCP Server

`plugins/codex/scripts/codex-mcp.mjs` is a stdio MCP server for other clients, such as an MCP gateway. It offers these tools. Every tool takes `cwd`, an absolute path.

| Tool | What it does |
| --- | --- |
| `review` | The same review as `/codex:review`; `focus`, `language`, and `effort` are optional |
| `adversarial_review` | The same review as `/codex:adversarial-review`; `language` is required |
| `audit` | The same audit as `/codex:audit`; `language` is required |
| `rescue` | Runs one task, read-only unless `write` is `true` |
| `imagine` | Generates or edits an image like `/codex:imagine`; `images` takes the paths of reference images |
| `setup` | Reports whether Codex is ready, the available models, and the remaining usage |

```json
{
  "command": "bun",
  "args": [
    "--config=<repository>/plugins/codex/config/bunfig.toml",
    "--no-env-file",
    "<repository>/plugins/codex/scripts/codex-mcp.mjs"
  ]
}
```

Keep `--config` and `--no-env-file`. Without them Bun loads the `bunfig.toml` and `.env` files of the directory it starts in.

Each call starts its own Codex process and a new conversation, and does not use the shared runtime of a Claude Code session. Cancelling a call or closing the connection stops Codex.

A run can take several minutes, so set the client's tool timeout to 600 seconds or more. The server stops a run after 590 seconds; set `CODEX_MCP_TIMEOUT_SECONDS` to change this.

## Display Language

The plugin shows its own messages in English, German, Spanish, French, Japanese, Korean, Brazilian Portuguese, and Simplified or Traditional Chinese. It uses the first of `CODEX_PLUGIN_LANGUAGE`, `LC_ALL`, `LC_MESSAGES`, and `LANG` that names a language, then the system language. An unsupported language becomes English.

Set `CODEX_PLUGIN_LANGUAGE` to `en`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `zh-CN`, or `zh-TW` to choose one. This is separate from `--language`, which sets the language of Codex's answer.

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-6-luna` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-6-luna"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks can also be directly resumed inside Codex (reviews, audits, and [stop gate](#what-does-the-review-gate-do) runs cannot) by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).
