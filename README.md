# pi-bridge

Use Pi and Oh My Pi as native Claude Code subagents. Claude Code delegates the assignment and shows the final result. Your local Pi or OMP CLI runs the task in the current worktree using its own model and credentials.

## Install

You need Claude Code, Node.js 22 or later, and at least one of `pi` or `omp` on `PATH`. Git is needed for `/pi-bridge:review`.

In a Claude Code terminal session (2.1.337 or later), [install directly from GitHub](https://code.claude.com/docs/en/discover-plugins#install-from-a-git-address). Claude Code installs the plugin at user scope and reloads it automatically.

```text
/plugin install ShiSheng233/pi-bridge-plugin-cc
```

For a single session from a local checkout, run

```sh
claude --plugin-dir /absolute/path/to/pi-bridge-plugin-cc
```

For older versions or an explicit marketplace install, run these in Claude Code.

```text
/plugin marketplace add shisheng233/pi-bridge-plugin-cc
/plugin install pi-bridge@pi-bridge-marketplace
/reload-plugins
```

Claude Code reports backend availability and up to five resumable sessions when the conversation starts. Run `/pi-bridge:setup` for a deeper RPC and role-discovery check. Provider login is configured in Pi or OMP.

## Configuration

Set these pi-bridge options in Claude Code's `/config`, then run `/reload-plugins`. The option pickers require Claude Code 2.1.271 or later. Claude Code 2.1.334 fixed substitution of declared defaults into skills.

| Option | Default | Behavior |
| --- | --- | --- |
| **Subagent execution** (`agent_execution`) | `auto` | `auto` uses the direct route when Claude Code exposes the required Mods APIs. `wrapper` keeps the Claude subagent that runs the companion. `direct` requires direct execution and instructs the wrapper to report unavailability if the mod did not load. |
| **Default backend** (`default_backend`) | `auto` | Use `pi`, `omp`, or automatic detection for new tasks and reviews. Auto prefers Pi when available and falls back to OMP. MCP tasks can ask the caller to choose when using auto. An explicit backend or role takes precedence. Continuing a conversation uses its saved backend. |
| **Review execution** (`review_execution`) | `ask` | Choose `wait` or `background` to set the default review execution mode. `ask` prompts in `/pi-bridge:review` and waits in the MCP tool. Explicit `--wait`, `--background`, or MCP `background` values take precedence. |

## Delegate

- Ask Claude to use `pi-bridge:pi` or `pi-bridge:omp`, or type `@agent-pi-bridge:pi` or `@agent-pi-bridge:omp`.
- Delegate the goal, constraints and relevant files. Prefix the agent prompt with `--write` for authorized changes. Investigation uses a restricted read-only tool set.
- To continue, ask Claude to use `SendMessage` with the same agent ID. A direct agent resumes its own backend conversation within that Claude session. A continuation keeps the original worktree, backend, role and write mode. Use `/pi-bridge:resume ID` to continue by ID across sessions or execution modes.
- Claude Code owns background execution and cancellation. Use `/pi-bridge:status` to see jobs for the current Claude conversation and `/pi-bridge:cancel JOB_ID` to stop one. Job IDs identify runs. Session IDs identify resumable backend conversations.
- Use `--background` on `/pi-bridge:review`, `/pi-bridge:task`, or `/pi-bridge:resume` to launch a native background Bash job. In Claude Code 2.1.334, `status`, `cancel`, and `sessions` can run directly without a model turn when plugin mods are enabled.
- On Claude Code 2.1.335 or later, interrupting the conversation cancels its foreground bridge jobs. Explicit background jobs continue until completion, cancellation, or session end.
- Use `/pi-bridge:task --with-transcript` to include a recent excerpt of the active Claude Code conversation in the backend prompt. This opt-in forwards user and assistant text and text tool results. The selected backend provider receives the excerpt with the task.
- Plan mode restricts bridge tasks and continuations to read-only tools. A writable named OMP conversation must be resumed outside plan mode or replaced by a new read-only task.

### Direct subagents

With Mods enabled, Claude Code can send a `pi-bridge:pi`, `pi-bridge:omp` or imported specialist assignment straight to the companion. Claude still dispatches the Agent and receives its answer. The subagent skips its own Claude model request. Its Bash tool runs the companion under Claude Code's permission checks. The backend uses its own tools and credentials.

In interactive Claude Code, each running agent has a card above the prompt. It streams the latest lines of visible assistant text and shows recent tool calls, their status and file paths when available. The card resets the preview when a new assistant message starts. After completion, the Agent row keeps a tool summary. Expand the transcript to see up to eight recent calls. Tool arguments, results and thinking blocks are excluded from the progress feed.

Pi and OMP stream text as the backend supplies it. Detached Pi specialists using `pi-subagents` 0.90.0 report text at the end of each assistant message. The parent conversation and headless `claude -p` runs receive the final backend answer and any resumable session ID once, without intermediate drafts.

For example, use this prompt with `pi-bridge:omp` to select a specialist without importing it.

```text
--role reviewer --thinking high --model PROVIDER/ID
Check whether cancelling a task also stops its child processes.
```

Put options before the assignment. Only a leading `--write` enables writes on a new direct task. `--with-transcript`, `--model` and `--thinking` apply to one message. Use `--` before literal text that starts with a flag. Follow-ups use the saved role automatically. Refresh older imported agents with `/pi-bridge:agents refresh` to update their descriptions.

The direct route uses `agent.spawn`, `turn.step` and `$.agent.call` (tested with Claude Code 2.1.347). With Mods disabled, Claude Code itself starts the wrapper, so even `direct` cannot prevent that initial Claude request. A denied or failed direct call returns the error without retrying through the wrapper.

## Find and resume a conversation

```text
/pi-bridge:sessions
/pi-bridge:sessions --all --backend omp reviewer
/pi-bridge:resume SESSION_ID Check whether the fix addresses the first finding.
```

The history is shared across Claude Code sessions using the same plugin data directory. By default it lists the latest 20 resumable conversations for the current working directory. `--all` includes other directories, and the filter matches the ID, role, backend, worktree path or saved task title. New task records include the first line of the request, up to 100 characters. Older records without titles still appear and can be resumed by ID. Resume runs from the original working directory and keeps the backend, role and read/write mode.

Claude Code restores the session IDs used in the conversation after context compaction. When the Claude conversation ends, pi-bridge cancels its jobs and releases their locks. Saved conversations remain available for `/pi-bridge:resume`.

## Choose a model for one delegation

```text
/pi-bridge:models gpt
/pi-bridge:models omp sonnet
/pi-bridge:task --backend omp --model PROVIDER/ID --thinking high Inspect the build failure.
/pi-bridge:review --backend pi --model PROVIDER/ID --thinking high
```

`models` requires a search term and returns up to 20 matches per backend by default. Use a backend name to search only that backend or `--limit` to request up to 50 matches. Pi searches also match model labels and use the provider's ranking. The list shows the thinking levels available for each reasoning model.

Use an exact ID from the selected backend. You can also request the model and thinking level when calling a native bridge agent directly. A generic conversation can accept these flags on `/pi-bridge:resume` and returns to its prior model and thinking level after the turn. A new named specialist accepts `--model` and, with it, `--thinking` under the backend's role policy. OMP can require `task.perCallModel` and an approved route for its named roles. Resuming a named specialist uses its original launch configuration.

Omitting `--thinking` and setting `--thinking inherit` both leave effort selection to the backend. `--thinking off` explicitly requests no thinking. A model without advertised thinking support is shown without a thinking label.

On OMP, `--thinking auto` lets the backend pick the effort for each turn. A temporary override restores that setting afterward. For long tasks, use `--thinking persistent` on models that advertise it in OMP 19.6.0 or later. Named roles still follow OMP's per-call model and effort limits.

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

- **OMP.** `agents list omp` shows the configured model candidates in fallback order. OMP resolves the named role and applies its routing, thinking level, advisor and spawn policy. The bridge waits for the role's final answer whether OMP runs it inline or as a background job. The outer Claude Code task can still run in the background.
- **Pi.** Basic delegation works with Pi 1.7.0. Named roles require the `pi-subagents` extension, which you can install with `pi install npm:pi-subagents`. Version 0.90.0 was tested for role discovery, execution and continuation. Enable the extension in a scope that your Pi session already trusts.

When a role’s runtime can return a continuation handle, the response includes a `pi-bridge session` ID. For Pi roles using detached runners, cancellation uses the extension’s stop operation. A forced process kill can interrupt that cleanup.

Pi roles used for read-only analysis must use the native Pi runner and declare only `read`, `grep`, `find` and `ls`. `/pi-bridge:agents list` labels roles with wider capabilities as `write mode only`. For a read-only review with one of those roles, use a role configured with the restricted tools or select a generic backend.

## Review

```text
/pi-bridge:review
/pi-bridge:review --backend omp --base main
/pi-bridge:review --role omp:reviewer --adversarial Check recovery paths.
```

By default, review includes staged changes, unstaged changes, and untracked files that Git does not ignore. `--base REF` reviews the working tree against the merge base of `HEAD` and `REF`, and includes untracked paths. Choose `--adversarial` for a review focused on assumptions and failure paths. The bridge limits review prompts to 256 KiB of Git change data.

With **Review execution** set to `ask` and no explicit mode flag, `/pi-bridge:review` estimates the scope from Git status and shortstat, then asks whether to wait or run in the background.

Automatic end-of-turn review is off by default. To enable it, turn on **Automatic review** (`auto_review`) for pi-bridge in Claude Code's `/config`, then run `/reload-plugins`. This option requires Claude Code mods and access to classic hook events. After a turn changes code, the hook asks for a working-tree review before Claude finishes the turn. A successful review covers the snapshot it received, so subsequent changes can trigger another review. Run `/pi-bridge:review` whenever you want a manual review.

The read-only tool policy is applied in the backend process. It limits the tools exposed to the delegated model. Filesystem access still follows the process's OS permissions and any Claude Code sandbox that applies to Bash.

## MCP tools

The plugin registers a local `pi-bridge` MCP server. Claude Code can call `pi_bridge_task`, `pi_bridge_resume`, `pi_bridge_sessions`, `pi_bridge_review`, and `pi_bridge_models` with structured inputs. The server emits progress notifications for clients that request them. Completed runs expose their output and job log as MCP resources. Use Claude Code's `@` menu to attach a resource. Clients that support MCP elicitation can prompt for missing execution choices.

On supported Claude Code sessions, the [MCP tasks extension](https://code.claude.com/docs/en/mcp#mcp-tasks-that-run-on-the-server) lets you track and cancel long delegations from `/tasks`. Claude Code receives the answer when the task finishes. This requires protocol revision `2026-07-28` and the tasks capability on the call. Set `background: false` to wait for the answer in the original call. For foreground calls with progress enabled, the bridge reports when OMP starts and finishes waiting for advisors.

Clients on `2025-11-25` can request a task with `params.task`. Older clients can still use `background: true` and `/pi-bridge:status`. Native task handles last up to 24 hours from creation. A client can retrieve a finished task after reconnecting. Stopping the local MCP server cancels running tasks.

## Direct CLI

```sh
node scripts/pi-bridge-companion.mjs setup
node scripts/pi-bridge-companion.mjs agents list
node scripts/pi-bridge-companion.mjs task --backend omp <task.txt
node scripts/pi-bridge-companion.mjs task --backend pi --write <task.txt
node scripts/pi-bridge-companion.mjs review --backend pi --base main </dev/null
```

The direct CLI accepts `--state-dir` on `status`, `cancel`, `sessions`, `resume`, `task`, and `review`. Claude Code passes its plugin data directory automatically. Direct calls otherwise use `PI_BRIDGE_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/pi-bridge`. `resume ID` loads the saved backend and working directory. `task --resume ID` is available when you want to supply that target explicitly. Use `--json` for machine-readable job status, model catalogs, history and results. If a worker dies while holding a lock, the bridge checks the recorded process before reclaiming the lock.

The companion stays attached to its caller. When a host launches `task`, `review`, or `resume` in the background, pass `--background` to keep the job running across Claude Code interrupts.

## Script architecture

The native subagents, slash commands and MCP server share the companion's operations. Backend adapters own role discovery, launch flags and completion semantics.

Claude Code owns the outer background job. Each companion invocation owns its backend process, and the persisted record identifies the backend conversation for future turns.

## Development checks

```sh
claude plugin validate . --strict
node --test test/*.test.mjs
```
