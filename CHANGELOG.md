# Changelog

## 0.5.0

### Minor Changes

- 2611b98: Drop Node 20 support, which has reached end of life: the package now requires Node.js >= 22.12.0 and is built for a Node 22 target. CI tests Node 22, 24 and 26, and releases are published from Node 26.

### Patch Changes

- 9584a1e: `vue-ts-lsp --version` (`-v`) and `--help` (`-h`) now print the version or usage and exit instead of starting the language server and waiting for LSP input.
- 9584a1e: `callHierarchy/incomingCalls` no longer lists a caller twice or counts import and re-export lines as calls. The proxy's references-based fallback, which finds callers tsserver cannot see (functions in `.vue` files, store methods called from templates), now skips references vtsls already reported as calls and references inside import or export declarations.
- 9584a1e: Fix tsconfig `paths` aliases (and anything else from a parent `tsconfig.json`) not resolving when Claude Code runs in a subfolder of a project. Claude Code uses its current working directory as the workspace root, and TypeScript stopped looking for `tsconfig.json` there. The root is now widened to the top of its git work tree (never the home directory). `.claude/vue-ts-lsp.json` is read from the nearest folder that has one, from the launch folder up to that top.

    The TypeScript vtsls runs is the nearest `node_modules/typescript` from the launch folder up to that top. A launch folder without its own TypeScript now uses the repository's instead of the proxy's bundled TypeScript 6.

## 0.4.0

### Minor Changes

- e78959a: Notice when a file Claude Code has open changes on disk without an edit notification — a shell command, a `git checkout` or `git stash`, or a formatter hook that rewrites the file after an Edit — and re-sync vtsls and vue-language-server to the disk content. Hover, go-to-definition, references and diagnostics now reflect what is really in the file instead of the last text the client sent, and diagnostics for the re-synced content are published under the client's own document version so they are not dropped. The check runs before each request and on each document sync, and only for Claude Code (identified by `clientInfo.name` in `initialize`); other clients, which can hold unsaved buffers that legitimately differ from disk, are not checked for drift. One related change applies to every client: when the proxy itself opens a document from disk for a request on a file the client has not opened, it now drops a leading byte-order mark and decodes UTF-16LE files instead of reading them as UTF-8.

### Patch Changes

- e78959a: Re-audit the documentation and code comments against Claude Code 2.1.311. The minimum supported Claude Code version is now 2.1.288. The README's optional `.lsp.json` fields table follows the current strict schema (including `requestTimeout`, `startupTimeout`, `workspaceFolder` and `transport`), and the known limitations describe how files changed outside the Edit and Write tools are re-synced and what happens when a child server cannot be restarted.
- e78959a: Quieter logs once vue-language-server is gone for good. After the proxy gives up restarting vue-language-server it keeps running on vtsls, but it went on sending every `.vue` open, change, save and close to the closed connection and logged a warning for each one. It now stops sending them, says so once at debug level, and keeps tracking the documents as before. A vue-language-server that is only being restarted still gets every notification.

    A shutdown that arrives while a vue-language-server restart is waiting on a vtsls restart no longer logs an error: the restart ending with the shutdown is expected, and is logged at debug level. The same applies when the proxy exits because vtsls could not be restarted; that failure is still logged as an error.

    Also removes code left unused after the dependent-file diagnostics nudge was dropped: the importer scan and its cache, and the synchronous workspace listing and references scan.

- e78959a: Raise the `@vue/language-server` floor to 3.3.14 to pick up the fix for GHSA-vgrw-xjpj-wh8r (arbitrary code execution via Vue SFC per-file configuration in `@vue/language-core` 2.2.2 – 3.3.11, patched in 3.3.12). The tsserver/request bridge is unchanged and the real-child smoke suite passes on the new version.
- e78959a: Stop diagnostics requests from taking each other's results away. tsserver checks one `geterr` request at a time and drops the one in progress when another arrives, so the proxy's request for a single `.vue` file could end a request covering every open document before it reached them; open files that depended on an edited component then showed no new errors. Every diagnostics request the proxy sends now lists every open document, a document closed in the meantime is no longer listed (tsserver stops at a file that is not open), and edits made together share one request instead of sending one each.

    Also stop looking up the files that use a symbol after every script edit. The proxy ran a background `textDocument/references` request, and sometimes a workspace scan, to add those files to a second diagnostics request, but tsserver reports diagnostics only for open files and stops a request at the first file that is not open, so the lookup never produced a diagnostic. Open files that depend on the edit are still checked, by the one request that lists every open document.

- e78959a: Fix two races that could leave diagnostics or a document out of step with the client.

    A `.vue` file that the proxy had re-synced from disk, then closed and opened again, could be shown diagnostics computed for its content before the close: vue-language-server's late report carried a version number the client was about to reuse. The proxy now opens such a document on the language servers under a version above every one they have already seen for it, and still reports diagnostics under the client's own version. Documents that were never re-synced from disk are numbered exactly as before.

    When a call-hierarchy request had to open its target file on vtsls for itself and the client opened that same file while the request was running, the request closed the file on vtsls afterwards, although the client still had it open. Its later edits then went to a closed file, and diagnostics for the other open files could stop updating. The client's open now takes the file over, and two such requests running at once share one open instead of closing it under each other.

- e78959a: Exit with a non-zero status when vtsls cannot be recovered (it exhausts its restart budget, or either child dies before initialization completes) instead of running on in a permanently broken state. Claude Code only restarts an LSP server whose process exits non-zero, so it now reports the crash and starts a fresh proxy on the next use rather than failing every request until plugins are reloaded. Losing only vue-language-server keeps the proxy running on vtsls: `.vue` definitions and hovers keep working, and `.vue` document symbols fail at once with a clear error instead of being retried. Healthy child servers are also no longer restarted by timeouts of requests left behind on a connection that was already replaced, and a restart refused by the rate limit no longer takes a running server out of service.
- e78959a: Keep the proxy's workspace fallback scans out of build artifacts. When vtsls answers a references or workspace-symbol request with too little (typically while the project is still loading), the proxy scans the workspace's source files itself. On a project with a gitignored directory of test reports and copied bundles, that scan walked 5,285 files instead of about 800 and spent 71 seconds on a single minified bundle, with every other request stalled behind it, before the request failed.

    - The scans skip what git ignores. Inside a git work tree the proxy asks git once per directory walk (`git ls-files --others --ignored --exclude-standard --directory`) and does not enter ignored directories or list ignored files; tracked files and untracked files that are not ignored are scanned as before. Fallback results therefore no longer include locations in gitignored paths. Claude Code already drops such locations from references and workspace-symbol results; for call hierarchy results, and for other clients, this is a change. Outside a work tree, or when `git` is missing, fails or does not answer within 2 seconds, the scans run as they did, and git is asked again a minute later. `ignoreDirectories` and the built-in skipped directories still apply on top.
    - The scans skip files over 512 KB that are not open: bundled and minified scripts, not source. A document the client has open is scanned whatever its size.
    - Finding the identifiers and symbols of a file now takes time proportional to its size. Converting each identifier's offset to a line and column re-read the file from the start, so building the identifier index took 6 seconds for a 313 KB bundle and 36 seconds for a 1.5 MB two-line one, and the reference scan of a 1.4 MB one-line bundle took 128 seconds. The two indexes now take about 50 and 110 milliseconds.

- e78959a: Report diagnostics when Claude Code's first contact with a script file is an edit. That edit reaches the proxy as a bare `textDocument/didOpen` with the new text, and type errors in the file (and in open files that depend on it) could go unreported when other documents were being opened or edited at the same time; the proxy now asks tsserver for them after every fresh script open.
- e78959a: Move to `vscode-jsonrpc` 10 and `vscode-languageserver-protocol` 3.18.7. The protocol package has pinned jsonrpc 10 exactly since 3.18.5, so a fresh `npm install` of the proxy resolved two copies of jsonrpc: 9.x for the proxy itself and 10.x under the protocol package. The proxy and the protocol package now share one copy. The stream transport and connection API the proxy uses behave the same in 10.x, including the two behaviours crash recovery depends on (a request pending on a connection that closes is never settled, and sending on a closed connection throws synchronously); a new test pins both against the real library. The one difference on a path the proxy uses: a request whose write fails is still rejected, but no longer raises a second, unhandled rejection.
- e78959a: Answer every request within 45 seconds. Claude Code gives up on an LSP request after 60 seconds without telling the server, and when a language server kept hanging the proxy's fallback stages could add up to well over that (a `.vue` definition or hover to well over a minute, incoming calls to 15 seconds or more per file referencing the symbol), so it went on restarting servers and sending requests for an answer nobody was waiting for. A request that reaches the limit now fails with a clear error instead of an empty result, and the proxy stops working on it: no further fallback stage, no retry, and no server restart on its behalf.

    When the proxy stops waiting for a language server, at the limit or when a single stage times out, it now sends `$/cancelRequest` so the server can drop the work. Measured on references and workspace-symbol requests, vtsls then stops TypeScript's work, which frees it for the next stage and the next request; it ignores the cancellation for its command-based requests (go-to-source-definition, quick info).

    The workspace scans behind the references fallback and the `workspace/symbol` timeout fallback no longer block the proxy while they run: they work in short slices, so other requests and diagnostics keep flowing, and they stop at the 45 second limit. The incoming-calls fallback asks for each file's symbols once instead of once per reference.

- e78959a: Guard the proxy's stdout so only JSON-RPC messages can reach it. Recent Claude Code versions kill a language server on any stray stdout byte and count it as a crash, so an accidental write from the proxy or one of its in-process dependencies (`console.log`, a direct `process.stdout.write`) is now diverted to stderr with a `[vue-ts-lsp]` prefix instead of taking down the proxy and both child servers.
- e78959a: Run the proxy's own TypeScript 6 when the workspace has no TypeScript that vtsls can use. That covers a project with no `typescript` installed and a project on TypeScript 7, which is what `npm i -D typescript` installs now: 7.x ships no `tsserver.js`, so vtsls skips it without a message. Until now vtsls then fell back to the TypeScript 5.9 it bundles, while the proxy's own AST helpers ran on 6.0. The proxy now sets `vtsls.typescript.globalTsdk` to its own TypeScript, so both run the same version. A project TypeScript that ships `tsserver.js` (6.x or earlier) is still preferred. The README's TypeScript versions section describes which tsserver runs in each case.

## 0.3.2

### Patch Changes

- 8d02e22: Update Vue language server and JSON-RPC dependencies, refresh development and release tooling, and preserve plugin manifest formatting when synchronizing release versions.
- dbb6dde: Fix unified Vue and TypeScript navigation and lifecycle gaps:

    - Return protocol-compliant call hierarchy ranges and retain incoming-call fallbacks when the language server returns null.
    - Keep reference fallbacks focused on the requested identifier instead of its enclosing declaration.
    - Resolve TypeScript source files from JavaScript import extensions and honor inherited workspace path aliases.
    - Prevent known stale diagnostic snapshots from contaminating newer pushes and pulls.
    - Prepare the TypeScript bridge before Vue initialization, retry synchronous child-spawn failures within the existing limit, and stop child recovery when the proxy shuts down.

## 0.3.1

### Patch Changes

- 7b84c60: Align docs and test coverage with Claude Code 2.1.226 client behavior: the evict → `didClose` → re-`didOpen` LRU cycle (live since client 2.1.208) is now covered by integration tests, README's `.lsp.json` guidance no longer warns against `restartOnCrash`/`shutdownTimeout` (implemented in current clients) and documents the newly accepted fields, and AGENTS.md records the verified client version.
- 7b84c60: Update `@vue/language-server` to 3.3.9 (tsserver/request bridge verified unchanged; real-child smoke suite passes).
- 7b84c60: Inline the LSP server config in `.claude-plugin/marketplace.json` so Claude Code's LSP auto-recommendation engine can offer vue-ts-lsp when a user opens a matching file with no active LSP — the recommender only considers marketplace entries with inline `lspServers` and skips ones that point at a separate `.lsp.json`. A test keeps the inline block in sync with `.lsp.json`.
- 7b84c60: Two Pinia navigation fixes surfaced by review: go-to-definition through `storeToRefs` now resolves setup-store actions to their `function` declaration instead of the `return { ... }` shorthand (an ordering bug made the declaration branch unreachable), and options-store `state` members declared with the canonical concise arrow body `state: () => ({ ... })` now resolve (the parenthesized object literal was never unwrapped).
- 7b84c60: `textDocument/diagnostic` (pull diagnostics) now runs the same open-from-disk self-heal as other LSP requests, so a pull for a document the child servers never saw is preceded by a synthesized `didOpen`.
- 7b84c60: Fix a crash-recovery race: the replacement child connection was published to the router before its `initialize` completed, so upstream notifications during the recovery window could hit an uninitialized server (a protocol violation that could re-crash it and burn the restart budget) and a `didOpen` arriving mid-recovery was duplicated by the replay loop. The recovered connection is now published only after initialize, configuration push, and document replay have all completed, and a failed initialize kills the replacement child and keeps the old connection in place. The vtsls and vue_ls recovery paths are also unified into a single implementation so future fixes land in one place.
- 7b84c60: Bound crash-recovery retries independently of wall clock: the sliding 30-second retry window could never stop a retry chain whose attempts each took longer than ~10 seconds to fail (e.g. a replacement server that OOMs during startup), producing an endless respawn loop with no user-facing message. A consecutive-failure counter (reset on successful recovery) now gives up after the same `maxRestarts` bound and shows the crash message. Failed replacement connections are also disposed instead of leaking their listeners, and the LSP `shutdown` request now participates in the run-child-shutdown-once guard.
- 7b84c60: A failed crash-recovery attempt (e.g. the replacement child dies during initialize) no longer dead-ends the proxy: recovery now schedules another attempt itself — the crashed connection's close event has already fired, so nothing else would — and the existing retry cap still decides when to give up. A failed vtsls recovery also no longer aborts a concurrent vue_ls recovery, and duplicate shutdown triggers (signal plus stdin EOF) run the child shutdown only once.
- 7b84c60: Close the remaining crash-loop and orphan windows found in review: the recovery give-up budget now resets only after a replacement child stays alive through a stability window, so a child that crashes shortly after every successful recovery can no longer respawn forever (slow crash cycles defeated both the sliding retry window and a reset-on-publish counter). If the upstream connection closes while a graceful shutdown is still in flight, the proxy now force-kills both children before exiting instead of orphaning them. The per-document identifier index is bounded like the other scan caches (per-URI eviction on lifecycle events plus a TTL sweep), vue_ls publishes can no longer be mistaken for fresh vtsls diagnostics when deciding to skip a nudge (pinned by test), and the CI stdout guard now catches every `console.*` call — including `console.debug`, which writes to stdout.
- 7b84c60: A failed child respawn during crash recovery no longer kills the whole proxy. `process.exit(1)` on a spawn error is now reserved for the initial launch; recovery respawn failures fail only that recovery attempt, leaving the other (healthy) server and the upstream connection intact.
- 7b84c60: Prevent unhandled `sendNotification` rejections from terminating the proxy. All notification sends now go through a `safeSendNotification` helper that logs async write failures (e.g. EPIPE to a crashed child server) instead of letting them escape as unhandled rejections, and the entrypoint installs a defense-in-depth `unhandledRejection` handler that logs to stderr without exiting.
- 7b84c60: Harden the workspace scan caches from review: any document lifecycle event now also refreshes the cached directory listing (files created on disk without a `didOpen` — the normal case for agent-written files — were invisible to reference/diagnostics scans for up to 5 seconds), the disk-text cache is bounded and sweeps expired entries instead of retaining the whole workspace's source for the life of the process, and identifier reference collection now builds a per-document identifier index so repeated queries against the same text (up to 3 per edit) cost one TypeScript parse instead of one each. `VUE_TS_LSP_TSSERVER_LOG` no longer accepts `requestTime` (vtsls silently treats it as `off`) and warns on invalid values.
- 7b84c60: React to the upstream (stdin) connection closing: if Claude Code dies without the LSP shutdown/exit handshake (SIGKILL, OOM, hard crash), the proxy now shuts down both child servers and exits instead of running forever with two live, memory-heavy children. All shutdown paths (exit notification, SIGINT/SIGTERM, upstream close) also flush the file log to disk before exiting, so trailing log lines are no longer lost.
- 7b84c60: Cache workspace scans: the dependent-diagnostics nudge could trigger up to ~6 synchronous full-workspace walks (directory listing, per-file reads, TypeScript parsing) per `.ts` edit, blocking the JSON-RPC event loop on large repos. File listings, disk reads, and importer-graph results are now cached per proxy context with per-URI invalidation on document lifecycle events and a short TTL safety net, collapsing the walks within a nudge cycle into one. The path-alias config cache is also cleared on workspace config reload. Additionally, tsserver's own log now defaults to `off` instead of `verbose` (set `VUE_TS_LSP_TSSERVER_LOG` to re-enable for debugging), so tsserver no longer writes verbose log files on every user's machine.

## 0.3.0

### Minor Changes

- b8ddec1: Align the proxy with Claude Code 2.1.204's LSP client behavior and harden the document lifecycle:

    - Forwarded diagnostics now carry a `version` (downstream-reported when available, document-store version otherwise), so Claude Code's staleness filter drops pre-edit diagnostics instead of attributing them to the current edit.
    - Self-heal client/server lifecycle mismatches: Claude Code does not replay `didOpen` after restarting the proxy, so a full-text `didChange` for an unopened document now synthesizes a `didOpen`, a repeated `didOpen` is downgraded to a full-document `didChange`, and LSP requests for unopened documents open them from disk before forwarding.
    - Pull diagnostics (`textDocument/diagnostic`) for `.vue` files now include the latest vue_ls diagnostics merged with the tsserver results.
    - Stored diagnostics are dropped per-URI on `didClose` and per-server on crash recovery, so merged `.vue` diagnostics never blend pre-crash or pre-close entries.
    - The Claude Code plugin manifest version now tracks the npm package version automatically at release time.
    - Update @vue/language-server to 3.3.7, vscode-jsonrpc to 9.0.1, vscode-languageserver-protocol to 3.18.2.

## 0.2.1

### Patch Changes

- 4fb56b1: Refresh the published package metadata after the post-update lockfile regeneration.

## 0.2.0

### Minor Changes

- 50d991c: Drop Node 18 support (now requires >=20.19.0) and update dependencies: typescript 6.0, vitest 4.1, @vue/language-server 3.2.6, @types/node 25.

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-03-11

### Added

- Initial release: unified Vue + TypeScript LSP proxy for Claude Code
- tsserver/request forwarding between vue-language-server and vtsls
- Crash recovery with document replay
- Diagnostic merging from both servers
