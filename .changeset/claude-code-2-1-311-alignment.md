---
'vue-ts-lsp': patch
---

Re-audit the documentation and code comments against Claude Code 2.1.311. The minimum supported Claude Code version is now 2.1.288. The README's optional `.lsp.json` fields table follows the current strict schema (including `requestTimeout`, `startupTimeout`, `workspaceFolder` and `transport`), and the known limitations describe how files changed outside the Edit and Write tools are re-synced and what happens when a child server cannot be restarted.
