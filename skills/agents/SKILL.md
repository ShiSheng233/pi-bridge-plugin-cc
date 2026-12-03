---
name: agents
description: List named Pi and Oh My Pi roles and manage their project subagent wrappers.
disable-model-invocation: true
argument-hint: '[list [pi|omp] | import BACKEND:ROLE [--as NAME] | refresh | remove NAME]'
allowed-tools: Bash(node:*)
---

Map the user's arguments below to one of the operations shown. Use one Bash call in the current working directory. Shell-quote each user-provided argument literally. Keep the canonical role selector exactly as supplied. With no arguments use `list`. Only import, refresh or remove wrappers when the user requests that operation. Return the bridge output and any error.

Arguments: $ARGUMENTS

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" agents list
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" agents list omp
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" agents import 'omp:reviewer' --as omp-reviewer
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" agents refresh
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" agents remove omp-reviewer
```
