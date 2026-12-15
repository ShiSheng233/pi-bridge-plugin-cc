---
name: task
description: Delegate a task to a specific native pi-bridge agent with optional model and thinking overrides.
disable-model-invocation: true
argument-hint: '[--background] [--backend pi|omp | --role BACKEND:ROLE] [--model PROVIDER/ID] [--thinking LEVEL] [--write] [--with-transcript] task'
allowed-tools: Agent, Bash(node:*)
---

Delegate through the native Claude Code Agent tool in the foreground. For an explicit background request, launch the delegation from the main conversation.

When the raw arguments include `--background`, launch the companion yourself with one Bash call using `run_in_background: true`. Pass `--background` to the companion so the job survives a turn interruption. Keep the other flags and full task text, translating a role selector into the companion flags below. Apply the configured backend as described below. Do not wait, poll, or call `BashOutput`. Tell the user the job started and to check `/pi-bridge:status`. When Claude Code reports the background task finished, return its output verbatim.

Configured default backend: `${user_config.default_backend}`. Use `pi` or `omp` when configured and the user supplied neither a backend nor a role. Treat any other value as `auto`. For `auto` on the Agent route, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" backend` and use its output. On the background route, omit `--backend` for `auto` so the companion detects the backend itself.

Select `pi-bridge:pi` or `pi-bridge:omp` for the chosen backend. For `--role BACKEND:ROLE`, use the imported Claude agent for that role. If it is not imported, use the selected backend's native agent and pass the exact backend role name explicitly in the delegation. If the user supplied conflicting backend and role, ask them which to use.

Arguments: $ARGUMENTS

Agent route: send the selected agent the full task and the separately specified `--model`, `--thinking` and `--with-transcript` values. Preserve the exact provider/model ID. When `--with-transcript` is present, tell the agent to add that flag to its companion call; the companion reads the owner's transcript path or `PI_BRIDGE_CC_TRANSCRIPT_PATH` instead of relying on a summary. Authorization to write follows the user's task or explicit `--write`. Include the bridge result and its session ID in your reply.

Forward `--thinking persistent` only for OMP models that support it. For a background task, run

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" task --background [--backend BACKEND] [--role 'ROLE'] [--model 'PROVIDER/ID'] [--thinking LEVEL] [--write] [--with-transcript] <<'PI_BRIDGE_TASK_EOF'
The full delegated task.
PI_BRIDGE_TASK_EOF
```

For `--role BACKEND:ROLE`, pass `--backend BACKEND --role 'ROLE'` to the companion. When using a configured `pi` or `omp` default, pass it as `--backend BACKEND`. Forward `--write` only when the user authorized writes; otherwise the run is read-only. Shell-quote every value, keep the current working directory, and put the task text in a single-quoted here-document whose delimiter does not occur on any line of the task.
