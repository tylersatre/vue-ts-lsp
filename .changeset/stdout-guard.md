---
'vue-ts-lsp': patch
---

Guard the proxy's stdout so only JSON-RPC messages can reach it. Recent Claude Code versions kill a language server on any stray stdout byte and count it as a crash, so an accidental write from the proxy or one of its in-process dependencies (`console.log`, a direct `process.stdout.write`) is now diverted to stderr with a `[vue-ts-lsp]` prefix instead of taking down the proxy and both child servers.
