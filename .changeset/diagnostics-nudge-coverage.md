---
'vue-ts-lsp': patch
---

Stop diagnostics requests from taking each other's results away. tsserver checks one `geterr` request at a time and drops the one in progress when another arrives, so the proxy's request for a single `.vue` file could end a request covering every open document before it reached them; open files that depended on an edited component then showed no new errors. Every diagnostics request the proxy sends now lists every open document, a document closed in the meantime is no longer listed (tsserver stops at a file that is not open), and edits made together share one request instead of sending one each.

Also stop looking up the files that use a symbol after every script edit. The proxy ran a background `textDocument/references` request, and sometimes a workspace scan, to add those files to a second diagnostics request, but tsserver reports diagnostics only for open files and stops a request at the first file that is not open, so the lookup never produced a diagnostic. Open files that depend on the edit are still checked, by the one request that lists every open document.
