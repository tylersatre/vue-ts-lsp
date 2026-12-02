---
'vue-ts-lsp': patch
---

Move to `vscode-jsonrpc` 10 and `vscode-languageserver-protocol` 3.18.7. The protocol package has pinned jsonrpc 10 exactly since 3.18.5, so a fresh `npm install` of the proxy resolved two copies of jsonrpc: 9.x for the proxy itself and 10.x under the protocol package. The proxy and the protocol package now share one copy. The stream transport and connection API the proxy uses behave the same in 10.x, including the two behaviours crash recovery depends on (a request pending on a connection that closes is never settled, and sending on a closed connection throws synchronously); a new test pins both against the real library. The one difference on a path the proxy uses: a request whose write fails is still rejected, but no longer raises a second, unhandled rejection.
