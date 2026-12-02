---
'vue-ts-lsp': patch
---

Raise the `@vue/language-server` floor to 3.3.14 to pick up the fix for GHSA-vgrw-xjpj-wh8r (arbitrary code execution via Vue SFC per-file configuration in `@vue/language-core` 2.2.2 – 3.3.11, patched in 3.3.12). The tsserver/request bridge is unchanged and the real-child smoke suite passes on the new version.
