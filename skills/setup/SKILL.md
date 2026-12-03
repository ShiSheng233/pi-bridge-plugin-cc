---
name: setup
description: Check which local Pi and Oh My Pi features are available to pi-bridge.
disable-model-invocation: true
argument-hint: '[--json]'
allowed-tools: Bash(node:*)
---

Run this command in the current working directory and report its output. Setup only probes installed CLIs and role adapters. It does not install software, request a model response, or change either backend's configuration. If the user supplied `--json`, append that flag to the command.

Arguments: $ARGUMENTS

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" setup
```
