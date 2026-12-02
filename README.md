[![CI](https://github.com/tylersatre/vue-ts-lsp/actions/workflows/ci.yml/badge.svg)](https://github.com/tylersatre/vue-ts-lsp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/vue-ts-lsp.svg)](https://www.npmjs.com/package/vue-ts-lsp)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.12.0](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)](https://nodejs.org)

# vue-ts-lsp

A unified LSP proxy that gives Claude Code full TypeScript intelligence across `.ts` files **and** `.vue` files — including `<template>` expressions.

## Why

Claude Code's LSP integration supports go-to-definition, go-to-implementation, hover, find-references, document symbols, workspace symbols, call hierarchy, and diagnostics. Getting all of these to work across `.ts` and `.vue` files requires two language servers:

- **vtsls** — TypeScript language server (handles `.ts`, `.js`, and `.vue` `<script>` blocks via `@vue/typescript-plugin`)
- **vue-language-server (v3)** — handles `.vue` `<template>` expressions, providing type-aware diagnostics and navigation

The problem: in Vue Language Tools v3, the LSP **client** must forward `tsserver/request` notifications from `vue-language-server` to `vtsls` and return responses. Claude Code's plugin system can't do this — it just spawns a stdio process.

This proxy fills the gap by acting as both the LSP server (to Claude Code) and the LSP client (to both child servers), implementing the v3 request forwarding protocol internally.

## What you get

| Scenario                                        | Without Proxy  | With Proxy |
| ----------------------------------------------- | -------------- | ---------- |
| Go-to-definition in `.ts`                       | ✅             | ✅         |
| Go-to-definition into `.vue` component          | ⚠️ file only   | ✅ symbol  |
| Hover on `{{ ref.value }}` in `<template>`      | ❌             | ✅         |
| Diagnostics for wrong prop type in `<template>` | ❌             | ✅         |
| Find references across `.ts` and `.vue`         | ⚠️ partial     | ✅         |
| Symbols in `.vue` file                          | ⚠️ script only | ✅         |

## Installation

Requires Node.js >= 22.12.0 and Claude Code 2.1.288 or later. Behavior is verified against Claude Code 2.1.311.

### 1. Install the language server

```bash
npm install -g vue-ts-lsp
```

This installs the `vue-ts-lsp` binary along with `vtsls`, `@vue/language-server`, and `typescript` as bundled dependencies.

Verify the binary is in your PATH:

```bash
which vue-ts-lsp
```

### 2. Install the Claude Code plugin

The plugin tells Claude Code to use `vue-ts-lsp` for Vue and TypeScript files.

**From a marketplace**:

```bash
claude plugin install vue-ts-lsp@vue-ts-lsp
```

**Manually** — create an `.lsp.json` file in a [plugin directory](https://code.claude.com/docs/en/plugins) loaded via `claude --plugin-dir` (Claude Code discovers LSP servers through plugins only — an `.lsp.json` at your project root is not picked up):

```json
{
    "vue-ts-lsp": {
        "command": "vue-ts-lsp",
        "extensionToLanguage": {
            ".vue": "vue",
            ".ts": "typescript",
            ".tsx": "typescriptreact",
            ".js": "javascript",
            ".jsx": "javascriptreact"
        },
        "startupTimeout": 30000
    }
}
```

Claude Code also accepts these optional fields in `.lsp.json` (as of Claude Code 2.1.311; behavior is version-dependent). The schema is strict: an unknown key invalidates the whole `.lsp.json` rather than being ignored.

| Field                   | Type       | Default | Description                                                                                                               |
| ----------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `args`                  | `string[]` | `[]`    | Extra CLI arguments — e.g. `["--log-level=debug"]` to enable proxy debug logging                                          |
| `diagnostics`           | `boolean`  | `true`  | Set `false` to keep code navigation but stop diagnostics being pushed into context after edits                            |
| `startupTimeout`        | `number`   | —       | Milliseconds to wait for `initialize`. No default: without it Claude Code waits indefinitely (the plugin sets `30000`)    |
| `requestTimeout`        | `number`   | `60000` | Milliseconds to wait for the answer to a request; a timed-out request is not retried. Added in Claude Code 2.1.288        |
| `shutdownTimeout`       | `number`   | —       | Milliseconds Claude Code waits for a graceful shutdown before killing the server. No default                              |
| `restartOnCrash`        | `boolean`  | `true`  | Client-level restart of the whole proxy after a crash; only an explicit `false` changes behavior                          |
| `maxRestarts`           | `number`   | `3`     | Consecutive crashes of the proxy process before Claude Code gives up; the count resets after each successful `initialize` |
| `env`                   | `object`   | —       | Extra environment variables for the server process                                                                        |
| `initializationOptions` | `object`   | —       | Passed through in the LSP `initialize` request                                                                            |
| `settings`              | `object`   | —       | Pushed to the server via `workspace/didChangeConfiguration`                                                               |
| `workspaceFolder`       | `string`   | —       | Workspace folder path for the server                                                                                      |
| `transport`             | `string`   | `stdio` | `stdio` or `socket`; `socket` is accepted, but Claude Code runs every server over stdio                                   |

> **Note:** Claude Code counts only a non-zero exit code or a signal as a crash of the proxy. Client-level restart is complementary to the proxy's own crash recovery for its child servers: the proxy restarts vtsls and vue-language-server itself, and if vtsls cannot be recovered it exits with code 1 so that Claude Code restarts the whole proxy on next use. After a restart, Claude Code re-opens documents with `didOpen` as they are touched; the proxy additionally opens a requested file from disk if it has not seen it yet.

> **Note:** The proxy itself also handles `.mts`/`.cts`/`.mjs`/`.cjs` files; the plugin's `extensionToLanguage` map advertises only the common five extensions, so files with the rarer extensions get LSP features when reached through cross-file navigation but do not activate the server on open. Extend the map in a manual install if you need that.

> **Note:** This proxy replaces separate vtsls and vue-volar plugins. Do not enable them simultaneously: Claude Code assigns each file extension to the first plugin that claims it, so a competing TypeScript plugin (e.g. `typescript-lsp`) can capture `.ts`/`.tsx` files while this proxy serves `.vue` — splitting the two sides of cross-file navigation across unrelated servers.

### 3. Verify

Start Claude Code (`claude --debug` for verbose output) and open a `.vue` or `.ts` file. You should see diagnostics, hover information, and go-to-definition working.

No `ENABLE_LSP_TOOL` environment variable is needed: the LSP tool is available once an LSP plugin is installed. LSP servers do not run in cloud sessions, with `--bare`, or in safe mode.

## Architecture

```
┌─────────────┐     stdio       ┌──────────────────────────────┐
│ Claude Code │◄───────────────►│  vue-ts-lsp (proxy)          │
│ (LSP client)│                 │                              │
└─────────────┘                 │  ┌──────────┐  ┌───────────┐ │
                                │  │  vtsls   │  │  vue_ls   │ │
                                │  │ (child)  │  │  (child)  │ │
                                │  └────▲─────┘  └─────▲─────┘ │
                                │       │              │       │
                                │       │  tsserver/   │       │
                                │       │◄─request ────┘       │
                                │       │──response──►         │
                                └──────────────────────────────┘
```

### Request routing

The proxy currently exposes the Claude Code request surface implemented in this repository. It does not currently advertise completion, rename, or formatting support.

| File Type                    | Supported Operation                                                             | Routed To                |
| ---------------------------- | ------------------------------------------------------------------------------- | ------------------------ |
| `.ts`, `.js`, `.tsx`, `.jsx` | definition, implementation, hover, references, document symbols, call hierarchy | vtsls                    |
| `.vue`                       | definition, implementation, hover, references, call hierarchy                   | vtsls                    |
| `.vue`                       | document symbols                                                                | vue_ls                   |
| `.vue`                       | diagnostics                                                                     | Merged from both servers |
| Any                          | workspace/symbol                                                                | vtsls                    |

For architecture details, see [AGENTS.md](AGENTS.md).

### How library definitions work

Go-to-definition on a symbol from `node_modules` returns a URI under `~/.cache/vue-ts-lsp/definition-mirrors/` rather than the raw `node_modules` path: the proxy copies the target declaration file into that cache and rewrites the location. This keeps results stable and readable for Claude Code. The cache is safe to delete at any time (it is rebuilt on demand), and its root can be moved with the `VUE_TS_LSP_DEFINITION_MIRROR_ROOT` environment variable.

### TypeScript versions

Which TypeScript analyzes your code depends on what the project has installed. The project's `node_modules/typescript` is the one in the folder Claude Code runs in; when Claude Code runs in a subfolder of a git repository, it is the nearest one from that folder up to the top of the repository.

| Project's `node_modules/typescript` | tsserver that runs           |
| ----------------------------------- | ---------------------------- |
| 6.x or earlier                      | the project's own            |
| 7.x                                 | the proxy's own TypeScript 6 |
| not installed                       | the proxy's own TypeScript 6 |

The proxy sets `vtsls.autoUseWorkspaceTsdk: true`, so a project TypeScript that ships `lib/tsserver.js` does the analysis and your diagnostics match your project's compiler.

TypeScript 7 (what `npm i -D typescript` installs now) has no `tsserver.js`, so vtsls cannot run it and skips it without a message. The proxy points vtsls's fallback (`vtsls.typescript.globalTsdk`) at its own TypeScript 6 rather than the older TypeScript vtsls bundles. In a TypeScript 7 project, hover, navigation and diagnostics therefore come from TypeScript 6 and can differ from what your project's `tsc` reports.

The proxy's own internal AST helpers (used by fallback scans) run on the same TypeScript 6, independent of your workspace version. The proxy pins `typescript@^6.0.3` deliberately: TypeScript 7 has no programmatic API or tsserver for vtsls or `@vue/typescript-plugin` to use.

## CLI usage

```bash
vue-ts-lsp [--log-level=<error|warn|info|debug>]
vue-ts-lsp --version
vue-ts-lsp --help
```

| Flag              | Description                                                      |
| ----------------- | ---------------------------------------------------------------- |
| `--log-level`     | Logging verbosity: `error` (default), `warn`, `info`, `debug`    |
| `-v`, `--version` | Print the installed version and exit without starting the server |
| `-h`, `--help`    | Print usage and exit without starting the server                 |

All logging goes to stderr and to `~/.cache/vue-ts-lsp/vue-ts-lsp.log`. stdout is reserved for the JSON-RPC protocol: Claude Code kills a language server that writes anything else to it, so a stray stdout write inside the proxy process is diverted to stderr with a `[vue-ts-lsp]` prefix.

## Project config

The proxy optionally reads project-local settings from `.claude/vue-ts-lsp.json` in the workspace root. When Claude Code runs in a subfolder of a git repository, the proxy widens the workspace root to the top of the repository so TypeScript still finds the project's `tsconfig.json` (and its `paths` aliases) above the subfolder; the config file is then read from the nearest folder that has one, from the launch folder up to the repository top, and its `ignoreDirectories` stay relative to that folder.

```json
{
    "ignoreDirectories": ["vendor", "public"],
    "logLevel": "debug"
}
```

| Option              | Type                                   | Default | Description                                                                                    |
| ------------------- | -------------------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `ignoreDirectories` | `string[]`                             | `[]`    | Workspace-root-relative directories to skip when the proxy runs local workspace fallback scans |
| `logLevel`          | `error` \| `warn` \| `info` \| `debug` | unset   | Sets the proxy log level without needing to pass a CLI flag                                    |

Notes:

- The config file is optional.
- `ignoreDirectories` defaults to an empty list.
- `ignoreDirectories` only affects proxy-managed workspace fallback scans; it does not change your TypeScript project configuration.
- Fallback scans already skip what git ignores when the workspace is inside a git work tree, and files over 512 KB that are not open (minified bundles, not source). `ignoreDirectories` applies on top of that, for directories that are committed but should not be scanned.
- `--log-level` on the CLI overrides `logLevel` from `.claude/vue-ts-lsp.json`.

## Known limitations

- Forwarded diagnostics preserve the downstream document version when available (reported as Claude Code's own version for a file the proxy re-synced from disk), and the proxy prevents known older versions and cached pre-edit results from being merged into newer diagnostics. vtsls does not report a version, so its publishes use the document version at arrival; a late unversioned result can still be attributed to the current edit. A diagnostic can also land one turn late if the type check outruns Claude Code's read of it.
- Cross-file diagnostics after changing exported function signatures, store APIs, or narrowed unions are improved but not guaranteed to appear immediately in every dependent file, especially in large mixed workspaces.
- If your workflow depends on catching downstream breakage after API changes, do not treat "no diagnostic appeared" as proof that all callers are valid. Prefer `findReferences`, a targeted typecheck, or project-specific verification hooks for high-confidence changes.
- Go-to-definition can be sensitive to the exact character position in complex TypeScript expressions such as `keyof typeof ...`. If a lookup misses unexpectedly, retry with the cursor placed directly on the referenced symbol.
- Template definition support is strongest for standard bound expressions such as `:prop="value"`. Member expressions inside `v-model` (e.g. `v-model="charge.name"`) resolve for hover and definition (covered by the smoke suite); what remains unreliable is shorthand boolean props and resolving the `v-model` directive itself to the child component's prop declaration.
- `textDocument/implementation` follows downstream TypeScript and Vue language-server behavior. Interfaces or structural types backed by object literals may legitimately return no implementation result.
- Claude Code syncs file content only from its `Edit` and `Write` tools. A file changed any other way — a shell command, `git checkout` or `git stash`, or a project hook that rewrites files after `Edit` or `Write` tool calls, such as running Prettier — is re-synced from disk by the proxy, but only when the next LSP request or edit (of any file) arrives. Until then diagnostics describe the content Claude Code last sent, so diagnostics for the rewritten file can arrive a step late. The re-sync applies only when the client is Claude Code, only to documents the client has open, and not to files over 10 MB; a file deleted on disk keeps its last synced content. A file that reads as empty is accepted only after it has stayed empty for a second, since it may be in the middle of being written. With more than 50 documents open, each check covers 50 of them, least recently checked first.
- If vtsls cannot be restarted after repeated crashes, the proxy exits with code 1 and Claude Code starts a fresh proxy on next use. If only vue-language-server cannot be restarted, the proxy keeps running on vtsls: `.vue` document symbols and vue-language-server diagnostics are unavailable until the proxy is restarted.
- Claude Code delivers LSP diagnostics to the main conversation only, not to subagents. It also skips a publish with no diagnostics, so a fixed error is not retracted from diagnostics already queued for the model.
- Claude Code drops gitignored locations such as `node_modules` from definition, implementation, references, and workspace-symbol results. Library definitions still arrive because the proxy returns them from its mirror cache outside the repository (see [How library definitions work](#how-library-definitions-work)).
- After reverting a cross-file type break, dependent-file diagnostics may occasionally clear a beat later than the edit that fixed them.
- A request the language servers have not answered after 45 seconds fails with an error ("was not answered within 45 s") instead of running on: Claude Code gives up on a request after its `requestTimeout` (60 seconds by default) without telling the server, so later work would be wasted. The limit is fixed, so raising `requestTimeout` does not give a request more time. It is reached only when a language server hangs repeatedly or a fallback scan covers a very large workspace; the same request usually succeeds when retried, once the servers have restarted or caught up.
- Fallback scans skip paths git ignores and files over 512 KB that are not open, so they find nothing there; a workspace that is not in a git work tree, or where `git` is missing or does not answer within 2 seconds, is scanned without the ignore rules. `ignoreDirectories` can further reduce noisy fallback scanning in projects with committed generated, vendored, or public asset trees, but it only affects proxy fallback scans, not TypeScript's own project graph.
- Workspace reference fallbacks match identifier spelling and can include unrelated symbols with the same name. Their alias resolution reads root `tsconfig.json` and `jsconfig.json`, including inherited settings, but does not discover separate configurations through project references.

## Troubleshooting

| Issue                                                   | Solution                                                                                                                                                                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server not starting                                     | Verify `which vue-ts-lsp` returns a path. Check `claude --debug` output for initialization errors.                                                                                                                                 |
| No diagnostics or hover                                 | Ensure your project has a `tsconfig.json`. Installing `typescript` in the project is optional; see [TypeScript versions](#typescript-versions) for which one tsserver runs.                                                        |
| Slow startup                                            | The first initialization can take time on large projects. Increase `startupTimeout` in `.lsp.json` if needed.                                                                                                                      |
| Server crashes repeatedly                               | Check `~/.cache/vue-ts-lsp/vue-ts-lsp.log`. A crashed child is restarted up to 3 times per 30 seconds; if vtsls stays down, the proxy exits and Claude Code restarts it.                                                           |
| Debug logging                                           | Set `--log-level=debug` in the `.lsp.json` args, or set `"logLevel": "debug"` in `.claude/vue-ts-lsp.json`, to see full JSON-RPC payloads in the log file.                                                                         |
| tsserver-level debugging                                | Set the `VUE_TS_LSP_TSSERVER_LOG` environment variable (`terse`, `normal`, or `verbose`) to make tsserver write its own log files. Off by default.                                                                                 |
| References or workspace symbols slow or noisy           | Fallback scans already skip gitignored paths and files over 512 KB. Add project-specific ignores in `.claude/vue-ts-lsp.json`, for example `"ignoreDirectories": ["vendor", "public"]`, to keep them focused on real source files. |
| A request fails with "was not answered within 45 s"     | A language server hung or a fallback scan ran out of time. Retry; if it recurs, check `~/.cache/vue-ts-lsp/vue-ts-lsp.log` and consider `ignoreDirectories`.                                                                       |
| Go-to-definition misses on a valid TS symbol            | Retry with the cursor placed directly on the symbol token. Complex type expressions can be character-position-sensitive.                                                                                                           |
| Template prop or `v-model` definition does not resolve  | Prefer testing the bound script symbol or a standard `:prop="..."` binding first. Shorthand boolean attrs and directive targets are less reliable today.                                                                           |
| Go-to-implementation returns no result for an interface | This can be expected for structural typing or object-literal implementations. Use references or definitions instead if you need to trace usage sites.                                                                              |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and how to submit changes.

```bash
git clone https://github.com/tylersatre/vue-ts-lsp.git
cd vue-ts-lsp
npm install
```

| Command                         | Description                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `npm run build`                 | Build with tsup (src/index.ts → dist/index.js)                                        |
| `npm run format`                | Format the repository with Prettier                                                   |
| `npm run format:check`          | Check repository formatting with Prettier                                             |
| `npm run typecheck`             | Type-check source and tests                                                           |
| `npm test`                      | Run unit, integration, and smoke tests (vitest; smoke self-skips without the fixture) |
| `npm run install:smoke-fixture` | Install smoke test fixture dependencies                                               |

> **Note:** The repo includes `.claude/settings.json` which enables the `typescript-lsp` plugin for Claude Code. This gives contributors TypeScript LSP support while working on this project. If it conflicts with your setup, you can override it in `.claude/settings.local.json`.

### Releasing

This project uses [changesets](https://github.com/changesets/changesets) for versioning and npm publishing. **Do not create GitHub releases manually** — the CI handles it.

#### 1. Add a changeset with your PR

When submitting a PR with user-facing changes, add a changeset:

```bash
npx changeset
```

You'll be prompted to select the version bump type (major, minor, or patch) and a summary. Commit the generated `.changeset/*.md` file with your PR.

#### 2. Merge to main

When the PR merges, the [Release workflow](.github/workflows/release.yml) runs automatically and does one of two things:

- **Pending changesets exist**: the `changesets/action` opens (or updates) a "Version Packages" PR that bumps `package.json`, updates `CHANGELOG.md`, and removes consumed changeset files.
- **No pending changesets** (i.e., the "Version Packages" PR was just merged): the action runs `npm run release`, which builds the package and publishes to npm, then creates a GitHub release.

## License

[MIT](LICENSE)
