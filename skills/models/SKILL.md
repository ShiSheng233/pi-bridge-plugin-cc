---
name: models
description: Search configured models in the local Pi and Oh My Pi catalogs.
disable-model-invocation: true
argument-hint: '[pi|omp] [--limit N] model-name-id-provider-or-label'
allowed-tools: Bash(node:*)
---

Search by model name, ID, provider, or Pi label. If the user omits a search term, ask for one. Forward the optional backend and limit. Keep the query as one shell-quoted argument and put it after `--` if it starts with a hyphen. The limit defaults to 20 per backend and can be raised to 50.

Return the backend, total match count, exact `provider/model-id` values, labels, and available thinking levels in the order shown. Pi uses a case-insensitive substring search and sorts by ascending rank (missing ranks count as zero), then by ID. OMP uses its native model picker.

Keep labels and thinking levels separate from `--model`. Pi levels come from the catalog's reasoning flag and level map. Providers can further restrict what a model accepts.

Only OMP supports `auto` and, on compatible models in OMP 19.6.0 or later, `persistent`. Named OMP roles require an explicit level when overriding thinking. Older OMP versions that report only the effective level may prevent the bridge from verifying or restoring `auto`.

Arguments: $ARGUMENTS

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" models omp sonnet
```

Use an ID with `/pi-bridge:task`, `/pi-bridge:review`, or an explicit native subagent request. The model is for the delegated Pi or OMP run.
