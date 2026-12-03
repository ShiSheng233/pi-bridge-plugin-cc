---
name: task
description: Delegate a task to a specific native pi-bridge agent with optional model and thinking overrides.
disable-model-invocation: true
argument-hint: '[--backend pi|omp | --role BACKEND:ROLE] [--model PROVIDER/ID] [--thinking LEVEL] [--write] task'
---

Use the Claude Code Agent tool. Select `pi-bridge:pi` or `pi-bridge:omp` for the requested backend. Default to Pi when the user supplied neither a backend nor a role. For `--role BACKEND:ROLE`, use the imported Claude agent for that role. If it is not imported, use the selected backend's native agent and pass the exact backend role name explicitly in the delegation. If the user supplied conflicting backend and role, ask them which to use.

Arguments: $ARGUMENTS

Send the selected agent the full task and the separately specified `--model` and `--thinking` values. Preserve the exact provider/model ID. Authorization to write follows the user's task or explicit `--write`. Include the bridge result and its session ID in your reply.
