---
name: models
description: Search configured models in the local Pi and Oh My Pi catalogs.
disable-model-invocation: true
argument-hint: '[pi|omp] [--limit N] model-name-or-provider'
allowed-tools: Bash(node:*)
---

Search by the model name, ID, or provider supplied by the user. If they omit a search term, ask for one. Forward the optional backend and limit. Keep the query as one shell-quoted argument and put it after `--` if it starts with a hyphen. Return the exact `provider/model-id` values, their backend, and the number of matching results. The limit defaults to 20 per backend and can be raised to 50.

Arguments: $ARGUMENTS

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" models omp sonnet
```

Use an ID with `/pi-bridge:task`, `/pi-bridge:review`, or an explicit native subagent request. The model is for the delegated Pi or OMP run.
