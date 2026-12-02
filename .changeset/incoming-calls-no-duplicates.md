---
'vue-ts-lsp': patch
---

`callHierarchy/incomingCalls` no longer lists a caller twice or counts import and re-export lines as calls. The proxy's references-based fallback, which finds callers tsserver cannot see (functions in `.vue` files, store methods called from templates), now skips references vtsls already reported as calls and references inside import or export declarations.
