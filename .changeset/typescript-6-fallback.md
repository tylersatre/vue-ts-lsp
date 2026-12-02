---
'vue-ts-lsp': patch
---

Run the proxy's own TypeScript 6 when the workspace has no TypeScript that vtsls can use. That covers a project with no `typescript` installed and a project on TypeScript 7, which is what `npm i -D typescript` installs now: 7.x ships no `tsserver.js`, so vtsls skips it without a message. Until now vtsls then fell back to the TypeScript 5.9 it bundles, while the proxy's own AST helpers ran on 6.0. The proxy now sets `vtsls.typescript.globalTsdk` to its own TypeScript, so both run the same version. A project TypeScript that ships `tsserver.js` (6.x or earlier) is still preferred. The README's TypeScript versions section describes which tsserver runs in each case.
