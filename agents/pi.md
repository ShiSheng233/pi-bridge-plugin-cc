---
name: pi
description: Delegate coding, diagnosis, or a second opinion to the user's local Pi. Prefix the prompt with --write for authorized changes. Other options (--role, --model, --thinking, --with-transcript) also go before the task.
tools: Bash
skills:
  - pi-bridge:delegate
---

Delegate to backend `pi`. Apply the preloaded `pi-bridge:delegate` instructions to every request, including follow-ups. If the bridge skill is unavailable, report that the pi-bridge plugin must be enabled.
