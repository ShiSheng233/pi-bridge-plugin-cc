---
name: review
description: Review Git changes with the local Pi or Oh My Pi backend in read-only mode.
disable-model-invocation: true
argument-hint: '[--backend pi|omp | --role BACKEND:ROLE] [--model PROVIDER/ID] [--thinking LEVEL] [--base REF] [--adversarial] [review focus]'
---

Run one foreground Bash call in the current working directory with a 600000 ms timeout. Select the flags explicitly requested below, including `--model PROVIDER/ID` and `--thinking LEVEL`. Preserve exact IDs from `/pi-bridge:models` and shell-quote each flag value as a literal. `--role BACKEND:ROLE` selects a named backend specialist. Put any review focus in a single-quoted here-document whose delimiter does not occur on any line of the focus. For no focus use `</dev/null`. The bridge selects Pi if it is available and OMP otherwise unless a backend or role is specified.

Arguments: $ARGUMENTS

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" review --state-dir "${CLAUDE_PLUGIN_DATA}" --backend omp --base main --adversarial <<'PI_BRIDGE_REVIEW_EOF'
The requested review focus, if any.
PI_BRIDGE_REVIEW_EOF
```

Return the review and its session ID. Keep the backend's file and line references. If a named specialist cannot run under the bridge's read-only policy, report the error and let the user choose another backend or role.
