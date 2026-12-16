---
description: Configure kusage proxy, OTEL telemetry, and statusLine in Claude Code
argument-hint: "[--upstream <url>] [--port <port>] [--dry-run]"
---

Run the kusage setup command and summarize the result for the user:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/kusage.js" setup $ARGUMENTS
```

If no upstream URL was detected and the user uses a custom `ANTHROPIC_BASE_URL` gateway, remind them to run `/kusage:setup --upstream <their-base-url>` so exact TTFT and Prefill/Decode token speeds are enabled.
