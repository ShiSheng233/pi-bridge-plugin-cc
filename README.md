# pi-bridge

Use Pi and Oh My Pi as native Claude Code subagents. Claude Code delegates the assignment and shows the final result. Your local Pi or OMP CLI runs the task in the current worktree using its own model and credentials.

## Install

You need Claude Code, Node.js 22 or later, and at least one of `pi` or `omp` on `PATH`. Git is needed for `/pi-bridge:review`.

Load the plugin for one Claude Code session from this checkout:

```sh
claude --plugin-dir /absolute/path/to/pi-bridge-plugin-cc
```

To install from the GitHub marketplace, run these in Claude Code:

```text
/plugin marketplace add shisheng233/pi-bridge-plugin-cc
/plugin install pi-bridge@pi-bridge-marketplace
/reload-plugins
/pi-bridge:setup
```

Setup probes the installed binaries and role discovery without sending a model prompt. Provider login is configured in Pi or OMP.

## Delegate

- Ask Claude to use `pi-bridge:pi` or `pi-bridge:omp`, or type `@agent-pi-bridge:pi` or `@agent-pi-bridge:omp`.
- Delegate the goal, constraints and relevant files. Investigation uses a restricted read-only tool set. Ask for implementation explicitly to enable the backend's normal tools.
- To continue, ask Claude to follow up with the same agent. The wrapper uses the earlier `pi-bridge session` ID. If several runs match, provide the ID from the desired result. A continuation keeps its original worktree, backend, role and write mode.
- Use Claude Code's native subagent controls for background work and cancellation. The bridge holds the backend open until completion or cancellation and applies a nine-minute timeout per call.

## Find and resume a conversation

```text
/pi-bridge:sessions
/pi-bridge:sessions --all --backend omp reviewer
/pi-bridge:resume SESSION_ID Check whether the fix addresses the first finding.
```

The history is shared across Claude Code sessions using the same plugin data directory. By default it lists the latest 20 resumable conversations for the current working directory. `--all` includes other directories, and the filter matches the ID, role, backend, worktree path or saved task title. New task records include the first line of the request, up to 100 characters. Older records without titles still appear and can be resumed by ID. Resume runs from the original working directory and keeps the backend, role and read/write mode.

## Choose a model for one delegation

```text
/pi-bridge:models gpt
/pi-bridge:models omp sonnet
/pi-bridge:task --backend omp --model PROVIDER/ID --thinking high Inspect the build failure.
/pi-bridge:review --backend pi --model PROVIDER/ID --thinking high
```

`models` requires a search term and returns up to 20 matches per backend by default. Use a backend name to search only that backend or `--limit` to request up to 50 matches.

Use an exact ID from the selected backend. You can also request the model and thinking level when calling a native bridge agent directly. A generic conversation can accept these flags on `/pi-bridge:resume` and returns to its prior model and thinking level after the turn. A new named specialist accepts `--model` and, with it, `--thinking` under the backend's role policy. OMP can require `task.perCallModel` and an approved route for its named roles. Resuming a named specialist uses its original launch configuration.

Omitting `--thinking` and setting `--thinking inherit` both leave effort selection to the backend. `--thinking off` explicitly requests no thinking. A model without advertised thinking support is shown without a thinking label.

## Named specialists

```text
/pi-bridge:agents list
/pi-bridge:agents list omp
/pi-bridge:agents import omp:reviewer
/pi-bridge:agents import pi:reviewer --as pi-reviewer
/pi-bridge:agents refresh
/pi-bridge:agents remove omp-reviewer
```

Import creates a thin project subagent in `.claude/agents/`. Ask Claude to use `omp-reviewer` or type `@agent-omp-reviewer`. The backend still resolves the original role at runtime. Different names allow Pi and OMP roles with the same name to coexist, and `--as` avoids conflicts with hand-written Claude agents. `refresh` updates descriptions and `remove` only removes bridge-generated wrappers.

- **OMP.** Uses the runtime’s native task-agent catalog and exact-name dispatch. OMP applies the selected role’s model routing, thinking level, advisor and spawn policy. Named-role support targets OMP 19.4.1 and checks that the runtime exposes the required interfaces.
- **Pi.** Basic delegation works with Pi 1.7.0. Named roles require the `pi-subagents` extension, which you can install with `pi install npm:pi-subagents`. Version 0.90.0 was tested for role discovery, execution and continuation. Enable the extension in a scope that your Pi session already trusts.

When a role’s runtime can return a continuation handle, the response includes a `pi-bridge session` ID. For Pi roles using detached runners, cancellation uses the extension’s stop operation. A forced process kill can interrupt that cleanup.

Pi roles used for read-only analysis must use the native Pi runner and declare only `read`, `grep`, `find` and `ls`. `/pi-bridge:agents list` labels roles with wider capabilities as `write mode only`. For a read-only review with one of those roles, use a role configured with the restricted tools or select a generic backend.

## Review

```text
/pi-bridge:review
/pi-bridge:review --backend omp --base main
/pi-bridge:review --role omp:reviewer --adversarial Check recovery paths.
```

By default, review includes staged changes, unstaged changes, and untracked files that Git does not ignore. `--base REF` reviews the working tree against the merge base of `HEAD` and `REF`, and includes untracked paths. Choose `--adversarial` for a review focused on assumptions and failure paths. Generic review uses Pi when available, or OMP otherwise. The bridge limits review prompts to 256 KiB of Git change data.

The read-only tool policy is applied in the backend process. It limits the tools exposed to the delegated model. Filesystem access still follows the process's OS permissions and any Claude Code sandbox that applies to Bash.

## Direct CLI

```sh
node scripts/pi-bridge-companion.mjs setup
node scripts/pi-bridge-companion.mjs agents list
node scripts/pi-bridge-companion.mjs task --backend omp <task.txt
node scripts/pi-bridge-companion.mjs task --backend pi --write <task.txt
node scripts/pi-bridge-companion.mjs review --backend pi --base main </dev/null
```

The direct CLI accepts `--state-dir` on `sessions`, `resume`, `task`, and `review`. Claude Code passes its plugin data directory automatically. Direct calls otherwise use `PI_BRIDGE_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/pi-bridge`. `resume ID` loads the saved backend and working directory. `task --resume ID` is available when you want to supply that target explicitly. Use `--json` for machine-readable model catalogs, history and results. If a hard kill leaves a `running.lock`, check that the PID recorded in that file is gone before removing the stale lock.

## Script architecture

Like [codex-plugin-cc](https://github.com/openai/codex-plugin-cc), pi-bridge has one companion script for both native subagents and slash commands. The Markdown entry points forward intent and task text to `scripts/pi-bridge-companion.mjs`. It dispatches commands to the runtime, review, session and model modules. Backend adapters own role discovery, launch flags, and completion semantics.

Claude Code owns the outer background job. Each companion invocation owns its backend process, and the persisted record identifies the backend conversation for future turns.

## Development checks

```sh
claude plugin validate . --strict
node --test test/bridge.test.mjs
```
