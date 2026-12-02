---
'vue-ts-lsp': patch
---

Answer every request within 45 seconds. Claude Code gives up on an LSP request after 60 seconds without telling the server, and when a language server kept hanging the proxy's fallback stages could add up to well over that (a `.vue` definition or hover to well over a minute, incoming calls to 15 seconds or more per file referencing the symbol), so it went on restarting servers and sending requests for an answer nobody was waiting for. A request that reaches the limit now fails with a clear error instead of an empty result, and the proxy stops working on it: no further fallback stage, no retry, and no server restart on its behalf.

When the proxy stops waiting for a language server, at the limit or when a single stage times out, it now sends `$/cancelRequest` so the server can drop the work. Measured on references and workspace-symbol requests, vtsls then stops TypeScript's work, which frees it for the next stage and the next request; it ignores the cancellation for its command-based requests (go-to-source-definition, quick info).

The workspace scans behind the references fallback and the `workspace/symbol` timeout fallback no longer block the proxy while they run: they work in short slices, so other requests and diagnostics keep flowing, and they stop at the 45 second limit. The incoming-calls fallback asks for each file's symbols once instead of once per reference.
