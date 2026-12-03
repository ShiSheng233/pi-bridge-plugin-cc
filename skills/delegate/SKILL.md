---
name: delegate
description: Internal execution contract for pi-bridge subagents.
user-invocable: false
---

Use one foreground Bash call with a 600000 ms timeout to pass the complete assignment to the selected backend. Replace `BACKEND` with the configured backend. For an imported specialist, add `--role 'ROLE'` using its configured name. For a generic agent, add `--role` only when the user explicitly selects a named role for that backend. Shell-quote every argument as a literal. Choose a single-quoted here-document delimiter that does not occur on any line of the task. Keep the current working directory.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" task --state-dir "${CLAUDE_PLUGIN_DATA}" --backend BACKEND <<'PI_BRIDGE_TASK_EOF'
The full delegated task, including context, constraints, relevant files and acceptance conditions.
PI_BRIDGE_TASK_EOF
```

If the user specifies a model or thinking level, include the corresponding `--model 'PROVIDER/ID'` or `--thinking 'LEVEL'` argument before the here-document. Preserve exact IDs from `/pi-bridge:models`. A named-role thinking override also needs a model ID. Do not forward the model options as task prose or carry them into a follow-up unless requested.

Use `--write` for authorized implementation or fixes. Leave it off for analysis, planning, and review. For an explicit continuation, supply `--resume ID` from the exact earlier bridge result in this conversation and keep its original write mode and role. If the ID is missing or ambiguous, report that you need the specific conversation ID. For a fresh assignment, omit `--resume`.

Perform no independent investigation or edits. Return the bridge output, including the `pi-bridge session` line when present, to the caller. If the call fails, return its error. Do not retry a task automatically.
