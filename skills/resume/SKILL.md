---
name: resume
description: Continue a saved Pi or Oh My Pi conversation by ID, including from a different Claude Code session.
disable-model-invocation: true
argument-hint: 'SESSION_ID [--background] [--model PROVIDER/ID] [--thinking LEVEL] follow-up'
allowed-tools: Bash(node:*)
---

Use the exact session ID provided by the user. If they provide a search description instead, use the sessions listing to find IDs and ask them to choose one if multiple match. The companion resumes the original backend, specialist, worktree and access mode. Tell the user which ID was used.

Arguments: $ARGUMENTS

Run one Bash call in the current working directory. If the raw arguments include `--background`, pass it to the companion and set Claude Code's `run_in_background: true`. Do not wait or poll. Tell the user to check `/pi-bridge:status` and return the command output verbatim when Claude Code reports the background task finished. Otherwise run it in the foreground so the follow-up result is returned.

Shell-quote all arguments literally. Put the full follow-up text in a single-quoted here-document whose delimiter does not occur on a line of the text. Forward `--model` or `--thinking` only when the user provided them. The companion supports these overrides on resumed generic conversations. `--thinking persistent` requires an OMP model that supports it. Named specialists keep the original launch configuration.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" resume 'SESSION_ID' [--background] [--model 'PROVIDER/ID'] [--thinking LEVEL] <<'PI_BRIDGE_FOLLOWUP_EOF'
The requested follow-up.
PI_BRIDGE_FOLLOWUP_EOF
```

Return the result or error, including the session ID if present. Do not retry automatically.
