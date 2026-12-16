---
description: Show token usage, cache hit rate, TTFT, and input/output speed stats
argument-hint: "[--today|--week|--month|--all] [--by-model|--by-day|--by-session|--recent] [--model <name>]"
---

Run the kusage stats CLI command and display the resulting tables verbatim to the user:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/kusage.js" stats $ARGUMENTS
```
