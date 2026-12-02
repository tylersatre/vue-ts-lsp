# vue-ts-lsp

JSON-RPC proxy that sits between Claude Code and two downstream language servers (vtsls + vue-language-server), providing unified Vue + TypeScript LSP support.

This is the shared repository guide for coding agents. `CLAUDE.md` imports this file and adds Claude Code-specific guidance below the import; maintain shared, agent-neutral instructions here. References to Claude Code describe the proxy's LSP client, independently of which coding agent edits this repository.

## Working Agreement

- Carry an implementation request through investigation, edits, and appropriate verification. Resolve routine details from the code and context; bring decisions that change scope or behavior to the user before building on them. Continue independent work while awaiting an answer. Respect requests for read-only investigation or a proposal before editing.
- Follow explicit user instructions over repository workflow defaults and skill guidance, within the host's higher-priority instructions and permissions. If a local instruction blocks progress, identify its file and exact wording and explain the conflict. Do not invent an approval requirement from a recommendation.
- Inspect the working tree before editing. Preserve unrelated changes, untracked files, and local configuration. Keep the diff focused on the requested outcome.
- Trace claims through source and relevant tests. Treat handoffs, drafts, and version-specific client observations as evidence to verify, not standing instructions. Re-audit client behavior before updating the recorded version or removing a compatibility workaround.
- Use subagents where the host supports them, following any agent-specific guidance on how freely to delegate. Give each a bounded task, avoid overlapping edits, and review its evidence before integrating findings.
- Give concise progress updates and a final report covering the result, relevant file references, verification, and remaining limitations. Distinguish checks actually run from assumptions or skipped checks.

## Build Commands

Use Node.js >= 22.12.0 and npm, matching `package.json`.

```bash
npm run build                 # tsup: src/index.ts → dist/index.js (ESM, with shebang)
npm run typecheck             # two projects: typecheck:src + typecheck:tests (both tsc --noEmit)
npm test                      # vitest run (unit + integration + smoke; smoke self-skips without the fixture)
npm run test:coverage         # vitest run --coverage (v8, thresholds enforced in CI)
npm run install:smoke-fixture  # install tests/fixtures/app-workspace deps so smoke tests run
npm run format:check          # read-only repository formatting check
npm run format                # prettier --write; format:check runs in CI
```

For a focused edit, run Prettier on the changed files rather than formatting unrelated work.

## Critical Constraint: stdout Is Sacred

`process.stdout` is the JSON-RPC transport to Claude Code. Any stray write to stdout (e.g., `console.log`) is fatal: the client reads stdout with a strict reader and, on any bytes that are not LSP framing, force-kills the proxy and counts a crash. **All logging MUST go to stderr** via the logger module.

This constraint applies to the running proxy and code that writes to its transport. Normal shell output from builds, tests, and inspection commands is fine. CI bans all `console.*` calls in `src/`, and every `process.stdout` reference except one allowlisted line in `src/upstream.ts`; use `src/logger.ts` even for error logging.

As a runtime backstop, `installStdoutGuard` (`src/upstream.ts`, the first call in the `src/index.ts` entrypoint) replaces `process.stdout.write`/`end` so a stray write is diverted to stderr with a `[vue-ts-lsp]` prefix and only the JSON-RPC transport reaches the real stdout. It does not cover writes that bypass the stream object (`fs.writeSync(1, …)`) or a stray `destroy()`, so the convention and the CI check still apply.

## Architecture

The proxy maintains three `vscode-jsonrpc` `MessageConnection`s:

- **Upstream**: `process.stdin`/`process.stdout` (Claude Code ↔ proxy)
- **vtsls downstream**: child process stdio (TypeScript intelligence)
- **vue_ls downstream**: child process stdio (Vue SFC features)

### Initialization order is mandatory

vtsls MUST be fully initialized before vue_ls starts. vue_ls immediately sends `tsserver/request` notifications on init, and vtsls must be ready to handle them.

### tsserver/request bridging

The critical glue between the two servers. vue_ls sends `tsserver/request` → proxy forwards via `workspace/executeCommand` (`typescript.tsserverRequest`) to vtsls → proxy sends `tsserver/response` back to vue_ls. **Always send a response, even on error** — failure causes memory leaks in vue_ls.

### Document routing

- `.vue` files: `didOpen`/`didChange`/`didClose` go to BOTH servers. LSP requests are split — TS-related methods (definition, implementation, hover, references, call hierarchy) go to vtsls; the only `.vue` method routed to vue_ls is `documentSymbol` (`src/router.ts`). The proxy advertises no completion, rename, or formatting support.
- Non-`.vue` files: everything goes to vtsls only.

### Client lifecycle self-healing

Claude Code (verified against 2.1.311; re-verify and bump this version when client behavior is re-audited; the minimum supported version is 2.1.288) syncs document content only from its Edit and Write tools:

- The first Edit/Write to a file its LSP layer has not opened sends **only** `didOpen`, carrying the post-edit text — no `didChange`, no `didSave`. Later edits send **full-text** `didChange` (one rangeless change; the client discards the `initialize` result, so the advertised sync kind is never read) followed by `didSave`.
- `didClose` is sent only when a document is evicted from its 50-open-doc LRU cap (since 2.1.208); evicted docs get a fresh `didOpen` when touched again.
- After it (re)starts the proxy, the client purges its open-document map for that server and re-opens documents lazily with `didOpen` as they are touched. Version counters are **not** reset, so a re-open carries the previous version + 1, not 1.
- A file changed by a shell command, git, or a formatter hook is never re-synced for a document the client already has open, and no `workspace/didChangeWatchedFiles` is sent (see disk-drift re-sync below).

The client audited at 2.1.226 kept its open-file map across a restart and did not replay `didOpen`, so didChange notifications and LSP requests arrived for documents the child servers never saw. Current clients no longer do that on the crash-restart path; the one hole left in 2.1.311 is that tool calls and edits made while the server is still starting fail and that edit's sync is lost (the changelog lists this as fixed in 2.1.330). The proxy's self-healing stays as defense in depth for older-behavior clients and that startup race:

- `didChange` for an unopened document with a full-text change → synthesized `didOpen` downstream.
- `didOpen` for an already-open document → forwarded as a ranged full-document `didChange` (a second didOpen is a protocol violation).
- An LSP request for an unopened document → opened from disk first (Claude Code saves after every edit, so disk is current; 10MB cap).

The proxy forwards the client's version on a `didOpen` for a document it does not have open; only a document it opened from disk itself starts at 1. A `didOpen` for a document it already has open goes downstream as a `didChange` with that version — or, once the proxy has re-synced the document from disk, numbered above the last version sent downstream — and crash replay re-opens each document under its downstream version.

Client requests time out after 60 s by default (per-server `requestTimeout`); a timed-out request is not retried and no `$/cancelRequest` is ever sent, so the proxy answers every request within its own deadline (see Request deadline below). The client acknowledges and ignores `client/registerCapability`/`unregisterCapability`, and drops `window/showMessage`, `window/logMessage` and `$/progress`.

### Diagnostics versioning

Forwarded `textDocument/publishDiagnostics` carry a `version`: the downstream server's reported version when present (vue_ls reports one, vtsls never does), else the document store's version at forward time. The proxy rejects known older versions and merges only snapshots belonging to the same tracked version. An unversioned vtsls publish cannot reveal which content was originally diagnosed, so its arrival-time stamp does not prove freshness. For a document the proxy re-synced from disk (disk-drift re-sync below), the child servers' versions run ahead of the client's: a versioned publish is accepted only when it matches the latest version sent downstream, and it is forwarded under the client's own version. The `DiagnosticsStore` is cleared per-URI on `didClose` and on a disk-drift re-sync, and per-server on crash recovery; pull diagnostics reject results if the document changes while requests are in flight.

On the client side, Claude Code drops a publish whose `version` is lower than its tracked document version, skips an empty publish (so it does not retract diagnostics already queued for the model), and delivers diagnostics to the main conversation only, not to subagents.

### Crash recovery

The document store tracks all open files. On child server restart, open documents are replayed (all docs for vtsls, only `.vue` docs for vue_ls). Restarts are rate-limited by `RetryTracker` (max 3 in 30s).

When recovery is abandoned the outcome depends on the child (`src/proxy-recovery.ts`, `src/proxy.ts`). If vtsls cannot be recovered, the proxy sends `window/showMessage`, shuts down vue_ls, flushes logs and exits with code 1, so the client sees a crash and restarts the whole proxy on next use. If only vue_ls cannot be recovered, the proxy keeps running on vtsls; Vue document symbols and vue_ls diagnostics are unavailable until the proxy is restarted. A child that dies before or during the first `initialize` makes `initialize` fail and the proxy exit 1. Normal shutdown still exits 0.

The exit code matters because Claude Code counts only a non-zero exit code or a signal as a crash: an unexpected exit with code 0 is never restarted. Its `maxRestarts` defaults to 3 consecutive crashes and the counter resets after each successful `initialize`.

### vtsls didChange bug workaround

vtsls has a confirmed bug where full-document replacements (no `range` in contentChanges) use the NEW document's line count to compute the replacement range, crashing tsserver. The proxy patches these by injecting the correct range from the document store's pre-change content.

### Subsystems worth knowing about

- **Definition mirrors** — go-to-definition results pointing into `node_modules` are rewritten to a copy under `~/.cache/vue-ts-lsp/definition-mirrors/` (`src/definition-mirrors.ts`), so the client shows a stable readable file. Root overridable via `VUE_TS_LSP_DEFINITION_MIRROR_ROOT`; the cache is safe to delete. The client filters definition, implementation, references and workspace-symbol results through `git check-ignore`, dropping gitignored locations such as `node_modules`; a batch containing any path outside the repository is not filtered at all (git errors), which is why mirrors under `~/.cache` survive.
- **Workspace root widening** — at `initialize` the proxy rewrites `rootUri`, `rootPath` and `workspaceFolders` to the top of the git work tree containing them (`widenInitParamsToGitWorkTree`, `src/proxy-workspace.ts`; pure logic in `src/helpers/workspace-root.ts`; `findGitWorkTreeRoot` in `src/git-ignore.ts`), never to the home directory or the filesystem root, and every later use of the root — both children, crash replay, scans, definition classification — sees the widened params. `.claude/vue-ts-lsp.json` is read from the nearest directory that has it from the client's own root up to the widened one (its `ignoreDirectories` stay relative to that directory), and the proxy's own `paths` alias reading uses the nearest tsconfig.json/jsconfig.json from the importing file up to the root, the way tsserver picks a file's project. Claude Code sends its current working directory at server start as the root (`workspaceFolder` from `.lsp.json` when set, which ours is not), and that directory follows `cd` (read from the 2.1.311 binary; seen with 2.1.334, where a session that `cd`'d into a subfolder before its first LSP call started the proxy there), and vtsls passes each workspace folder to tsserver as `projectRootPath`, where tsserver stops looking for a tsconfig.json; without widening, a root below the project's tsconfig.json puts files in an inferred project with no `paths`. Since vtsls looks for a workspace TypeScript only in `<folder>/node_modules/typescript`, a widened root also pins `typescript.tsdk` (`ctx.savedWorkspaceTsdk`) to the nearest `node_modules/typescript` from the client's root up to the new one — the proxy's own TypeScript when that one has no `tsserver.js` — the way Node resolves a package. The TypeScript in the client's root, if any, therefore stays in use; when only a parent folder has one, vtsls now runs it instead of the proxy's own fallback.
- **Workspace config** — `.claude/vue-ts-lsp.json` (the nearest one from the client's root up to the widened root, see above) supplies `ignoreDirectories` (skipped by fallback scans) and `logLevel` (`src/config.ts`), applied at `initialize`.
- **tsserver version** — `vtsls.autoUseWorkspaceTsdk` makes vtsls run the workspace's TypeScript when its `lib` has a `tsserver.js`. Otherwise (no TypeScript installed, or TypeScript 7.x, which vtsls skips silently) vtsls runs `vtsls.typescript.globalTsdk`, which `buildVtslsSettings` points at the proxy's own TypeScript 6 (`resolveProxyTsdk`, `src/proxy-utils.ts`) instead of the 5.9 copy nested under `@vtsls/language-service`. vtsls reads these settings from its `workspace/configuration` request and from `workspace/didChangeConfiguration`, not from `initializationOptions`.
- **Diagnostics nudges** — after edits, the proxy asks tsserver for fresh diagnostics via `geterr` (`src/proxy-diagnostics.ts`). tsserver runs one `geterr` at a time: a new request completes the one in progress, a listed file that is not open ends the request at that entry, and vtsls, which requests every open document after each change, does not ask again for the files a replaced request had not reached. Every `geterr` the proxy sends therefore lists every open document and nothing else, with the documents that asked for it first (`sendOpenDocumentsGeterr`); tsserver reports no diagnostics for a file that is not open, so files that depend on an edited script are neither looked up nor listed. Nudges are debounced on two channels (`vue`, `script`, one `Map` on the context) that share one queued request (`openDocumentsGeterr` on the context), and a nudge is skipped when a request sent after its edit already covered it. Nudges run on a background queue that waits for vtsls to be idle from foreground requests (`src/proxy-communication.ts`). The script nudge after a disk-drift re-sync is outside those channels: it keeps its own state in `src/proxy-drift.ts` (one request per pass, retried while vtsls is busy) and sends through the same function. A fresh script `didOpen` is nudged as well (`src/proxy-handlers.ts`): that is how Claude Code's first edit of a file arrives.
- **Disk-drift re-sync** — when the client is Claude Code (`clientInfo.name`; other clients can hold unsaved buffers), before each request and on `didOpen`/`didChange`/`didSave` the proxy stat-checks open documents (`src/proxy-drift.ts`, pure helpers in `src/helpers/disk-drift.ts`) and reads a file only when its stat changed since it was last verified. If the content differs from what the children hold — line-ending style and a leading BOM are ignored — they are re-synced from disk with a ranged full-document `didChange`, the URI's stored diagnostics and workspace caches are dropped, and diagnostics nudges are scheduled. Skipped: the document the notification itself delivers, probe and definition-mirror URIs, missing files, and files over 10MB. A file that reads as empty may be mid-write, so it is re-synced only after it has stayed empty for a second. One pass checks at most 50 documents; with more open, the ones checked longest ago go first. Versioning rule: the client's version is never changed and is the only one reported upstream; the children get a separate per-document `downstreamVersion` (`src/documents.ts`) that keeps increasing until the document is closed.
- **Workspace scan caching** — file listings, disk reads (`src/proxy-workspace.ts`) and per-document identifier indexes (`src/helpers/references.ts`) are cached with per-URI invalidation on document lifecycle events plus a short TTL; config reload clears everything. The file listing leaves out what git ignores (one `git ls-files` per walk, `src/git-ignore.ts`, cached like the listing; when git cannot answer the scans go without and ask again after `GIT_IGNORE_RETRY_INTERVAL_MS`, a minute) and files over 512 KB that are not open documents (`MAX_FALLBACK_SCAN_FILE_BYTES`); the built-in skipped directories and `ignoreDirectories` apply on top.
- **Fallback ladders** — each request module (`proxy-definitions`, `proxy-hover`, `proxy-references`, `proxy-symbols`, `proxy-call-hierarchy`) encodes its own multi-stage fallback chain (probes, workspace scans, Pinia/storeToRefs resolution). They are deliberately NOT unified behind a generic pipeline — each ladder differs for real reasons.
- **Request deadline** — every client request runs under one deadline (`REQUEST_DEADLINE_MS`, 45 s; `runWithRequestDeadline` in `src/proxy-handlers.ts`, `RequestDeadline` in `src/helpers/request-deadline.ts`), because the client abandons a request at 60 s without cancelling it and the stages of a ladder can add up to more than that when a child keeps hanging. When the deadline passes the client gets a `RequestFailed` error — never a partial or empty result, which would read as "nothing found" — and the ladder has to stop. The deadline does not stop anything by itself: `sendDownstreamRequest` takes it in its options and then sends nothing more, gives up the request in flight, and neither retries nor starts a restart for it (a restart already under way runs on for the child's sake). A stage added to a ladder must pass the deadline on to `sendDownstreamRequest`/`tryRequest`, wait with `deadline.sleep`/`deadline.race`, and rethrow `RequestDeadlineExceededError` from any catch-all; cleanup still runs, so probe and temporarily opened documents are closed. The two whole-workspace scans on the request path (the references fallback and the `workspace/symbol` timeout fallback) run in 20 ms slices (`WorkspaceScanSlice` in `src/proxy-workspace.ts`), yield to the event loop between slices and stop at the deadline. Background work has no deadline: diagnostics nudges and the tsserver bridge.
- **Downstream cancellation** — whenever the proxy stops waiting for a child request, at a stage timeout or at the request deadline, it sends `$/cancelRequest` for it (`sendRequestWithTimeout` in `src/proxy-communication.ts`; not on a connection whose close was observed) and does not wait for the answer. Measured against vtsls 0.3.0 and vue-language-server 3.3.14: vtsls honors it for `textDocument/references` and `workspace/symbol` (the two measured), where tsserver stops and the late answer is an empty result, not an error; it ignores it for every `workspace/executeCommand` (`typescript.tsserverRequest`, `typescript.goToSourceDefinition`); vue-language-server accepts it but finishes no sooner.
- **Workspace-symbol synthesis** — an empty `workspace/symbol` query is rewritten to the identifier at the most recent request position (`src/proxy-symbols.ts`) so it still returns something useful. Empty queries are the exception now: Claude Code's LSP tool has a `query` input and tells the model to always provide it, so an empty query is sent only when the model omits it.
- **Timeout-triggered restart** — a vtsls definition/hover timeout during a Vue request can trigger a background vtsls restart (`src/proxy-communication.ts`), reusing the crash-recovery machinery. A timeout does not restart a child that has already been replaced, and a rate-limited restart of a live child is skipped rather than taking the proxy down.
- **Pull diagnostics** — `textDocument/diagnostic` is served by running tsserver's sync diagnostic commands through the bridge (`src/proxy-handlers.ts`); Claude Code doesn't send pulls today, other clients do.

### Module layering

`helpers/*` (pure, no context) → `proxy-utils` / `proxy-workspace` / `proxy-communication` (context-aware plumbing) → feature modules (`proxy-definitions`, `proxy-hover`, …) → `proxy-handlers` (wiring) → `proxy.ts` (orchestration) → `index.ts` (entrypoint). Keep imports pointing left.

## Key Documentation

- `README.md` — installation, usage, and current limitations
- `CONTRIBUTING.md` — development setup and contribution checks

## Plugin Files

- `.lsp.json` — Claude LSP plugin config (maps `.vue`, `.ts`, `.tsx`, `.js`, `.jsx`; the code additionally handles `.mts`/`.cts`/`.mjs`/`.cjs` — a deliberate superset, pinned by a coherence test). Mirrored inline in `marketplace.json` for the LSP recommender, which reads only inline `lspServers`; a sync test keeps them identical. Because the plugin has a `plugin.json`, the inline copy is advertisement only (recommender and plugin listing) and the runtime config is `.lsp.json`. The per-server schema is strict: an unknown key invalidates the whole `.lsp.json`.
- `.claude-plugin/` — Claude Code marketplace plugin metadata

## Testing

Tests live under `tests/`: fast module coverage in `tests/unit/`, proxy behavior coverage in `tests/integration/` (split along subsystem lines; the shared mock `MessageConnection` harness with `triggerRequest`/`triggerNotification` helpers lives in `tests/integration/helpers/harness.ts`), and real-child smoke coverage in `tests/smoke/`. The checked-in smoke workspace lives at `tests/fixtures/app-workspace`.

- For a behavior change, add or update a regression test that exercises the failure scenario. Start with the relevant test file, for example `npm test -- tests/integration/document-sync.test.ts`.
- For code changes, complete the contribution checks in `CONTRIBUTING.md`. CI additionally installs the smoke fixture and enforces coverage thresholds; do not weaken those checks to make a change pass.
- For documentation-only changes, check formatting, links, and referenced commands or source facts. Do not add tests that only assert documentation wording or run the runtime suite solely for a prose edit.
- Report whether real-child smoke tests ran. They self-skip without fixture dependencies; diagnostic smoke cases additionally require `VUE_TS_LSP_RUN_DIAGNOSTIC_SMOKE=1`. A passing mock test or skipped smoke suite does not establish real-server or Claude Code behavior.
- Once relevant checks pass, broaden or repeat them only for new changes, failures, or unresolved concerns. If a check is blocked, report the command and reason and continue the work that remains possible.
