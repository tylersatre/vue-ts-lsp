---
'vue-ts-lsp': patch
---

Report diagnostics when Claude Code's first contact with a script file is an edit. That edit reaches the proxy as a bare `textDocument/didOpen` with the new text, and type errors in the file (and in open files that depend on it) could go unreported when other documents were being opened or edited at the same time; the proxy now asks tsserver for them after every fresh script open.
