---
'vue-ts-lsp': patch
---

Exit with a non-zero status when vtsls cannot be recovered (it exhausts its restart budget, or either child dies before initialization completes) instead of running on in a permanently broken state. Claude Code only restarts an LSP server whose process exits non-zero, so it now reports the crash and starts a fresh proxy on the next use rather than failing every request until plugins are reloaded. Losing only vue-language-server keeps the proxy running on vtsls: `.vue` definitions and hovers keep working, and `.vue` document symbols fail at once with a clear error instead of being retried. Healthy child servers are also no longer restarted by timeouts of requests left behind on a connection that was already replaced, and a restart refused by the rate limit no longer takes a running server out of service.
