---
'vue-ts-lsp': patch
---

Fix tsconfig `paths` aliases (and anything else from a parent `tsconfig.json`) not resolving when Claude Code runs in a subfolder of a project. Claude Code uses its current working directory as the workspace root, and TypeScript stopped looking for `tsconfig.json` there. The root is now widened to the top of its git work tree (never the home directory). `.claude/vue-ts-lsp.json` is read from the nearest folder that has one, from the launch folder up to that top.

The TypeScript vtsls runs is the nearest `node_modules/typescript` from the launch folder up to that top. A launch folder without its own TypeScript now uses the repository's instead of the proxy's bundled TypeScript 6.
