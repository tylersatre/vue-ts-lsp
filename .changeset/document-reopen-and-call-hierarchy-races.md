---
'vue-ts-lsp': patch
---

Fix two races that could leave diagnostics or a document out of step with the client.

A `.vue` file that the proxy had re-synced from disk, then closed and opened again, could be shown diagnostics computed for its content before the close: vue-language-server's late report carried a version number the client was about to reuse. The proxy now opens such a document on the language servers under a version above every one they have already seen for it, and still reports diagnostics under the client's own version. Documents that were never re-synced from disk are numbered exactly as before.

When a call-hierarchy request had to open its target file on vtsls for itself and the client opened that same file while the request was running, the request closed the file on vtsls afterwards, although the client still had it open. Its later edits then went to a closed file, and diagnostics for the other open files could stop updating. The client's open now takes the file over, and two such requests running at once share one open instead of closing it under each other.
