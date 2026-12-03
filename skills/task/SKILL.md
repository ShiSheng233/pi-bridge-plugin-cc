---
name: task
description: Delegate a task to a specific native pi-bridge agent with optional model and thinking overrides.
disable-model-invocation: true
argument-hint: '[--background] [--backend pi|omp | --role BACKEND:ROLE] [--model PROVIDER/ID] [--thinking LEVEL] [--write] [--with-transcript] task'
allowed-tools: Agent, Bash(node:*)
---

Use the native Claude Code Agent tool for the default route. Launch the companion from the main conversation only for the explicit background route.

Background route: when the raw arguments include `--background`, remove only that token and run the companion yourself with one Bash call launched with `run_in_background: true`. Keep every other flag and the full task text exactly as supplied. Do not wait, poll, or call `BashOutput`; tell the user the job started and to check `/pi-bridge:status`. When Claude Code reports the background task finished, return its output verbatim.

Select `pi-bridge:pi` or `pi-bridge:omp` for the requested backend. Default to Pi when the user supplied neither a backend nor a role. For `--role BACKEND:ROLE`, use the imported Claude agent for that role. If it is not imported, use the selected backend's native agent and pass the exact backend role name explicitly in the delegation. If the user supplied conflicting backend and role, ask them which to use.

Arguments: $ARGUMENTS

Agent route: send the selected agent the full task and the separately specified `--model`, `--thinking` and `--with-transcript` values. Preserve the exact provider/model ID. When `--with-transcript` is present, tell the agent to add that flag to its companion call; the companion reads the owner's transcript path or `PI_BRIDGE_CC_TRANSCRIPT_PATH` instead of relying on a summary. Authorization to write follows the user's task or explicit `--write`. Include the bridge result and its session ID in your reply.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" task --backend BACKEND [--role 'ROLE'] [--model 'PROVIDER/ID'] [--thinking 'LEVEL'] [--write] [--with-transcript] <<'PI_BRIDGE_TASK_EOF'
The full delegated task.
PI_BRIDGE_TASK_EOF
```

Derive `--backend` and `--role` from the requested selector: `--role BACKEND:ROLE` becomes `--backend BACKEND --role 'ROLE'`. Forward `--write` only when the user authorized writes; otherwise the run is read-only. Shell-quote every value, keep the current working directory, and put the task text in a single-quoted here-document whose delimiter does not occur on any line of the task.
