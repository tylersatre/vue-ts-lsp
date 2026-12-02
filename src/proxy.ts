import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { InitializeParams } from 'vscode-languageserver-protocol'
import { TextDocumentSyncKind } from 'vscode-languageserver-protocol'
import type { CrashRecoveryOptions } from './proxy-types.js'
import { createProxyContext } from './proxy-context.js'
import { resolveVueTypescriptPluginLocation, buildVtslsInitParams, buildVueLsInitParams, buildVtslsSettings, buildVueLsSettings } from './proxy-utils.js'
import { applyWorkspaceConfigFromInitParams, getWorkspaceRootPathFromInitParams, widenInitParamsToGitWorkTree } from './proxy-workspace.js'
import {
    setupVtslsHandlers,
    setupVueLsHandlers,
    setupTsserverRequestHandler,
    setupDocumentLifecycleHandlers,
    setupPullDiagnosticHandler,
    forwardRequest
} from './proxy-handlers.js'
import { recoverVtsls, recoverVueLs, setupVtslsCrashRecovery, setupVueLsCrashRecovery } from './proxy-recovery.js'
import { safeSendNotification, sendVueLsNotification } from './proxy-communication.js'
import type { DocumentStore } from './documents.js'
import * as logger from './logger.js'

export { resolveVueTypescriptPluginLocation } from './proxy-utils.js'
export type { CrashRecoveryOptions } from './proxy-types.js'

// Module-level state — safe because setupProxy is only called once (from index.ts entrypoint).
let activeShutdownSignalHandler: (() => void) | null = null

export function setupProxy(
    upstream: MessageConnection,
    vtsls: MessageConnection,
    vueLs: MessageConnection,
    crashOptions?: CrashRecoveryOptions
): DocumentStore {
    const ctx = createProxyContext(upstream, vtsls, vueLs, crashOptions)

    ctx.currentVtsls.listen()
    ctx.currentVueLs.listen()

    // Crash recovery is armed only once both children have initialized. A child that
    // dies before then cannot be recovered, and vscode-jsonrpc leaves its in-flight
    // `initialize` unsettled on close, so the client's initialize would hang forever.
    // A death is only recorded until the client initializes; the initialize handler
    // acts on it, so a proxy that is never initialized stays inert.
    let crashRecoveryArmed = false
    let initializeStarted = false
    let closedBeforeArmed: string | null = null
    const startupDeathReason = (): string => `${closedBeforeArmed} exited before initialization completed`
    const watchForStartupDeath = (conn: MessageConnection, name: string): void => {
        conn.onClose(() => {
            if (crashRecoveryArmed) {
                return
            }
            closedBeforeArmed ??= name
            if (initializeStarted) {
                ctx.exitUnrecoverable(startupDeathReason())
            }
        })
    }
    watchForStartupDeath(ctx.currentVtsls, 'vtsls')
    watchForStartupDeath(ctx.currentVueLs, 'vue_ls')

    // Wire recovery callbacks (breaks circular dep between recovery and handlers)
    const vtslsSetupHandlers = (conn: MessageConnection): void => {
        setupVtslsHandlers(ctx, conn)
        setupTsserverRequestHandler(ctx, conn)
    }
    const vueLsSetupHandlers = (conn: MessageConnection): void => {
        setupVueLsHandlers(ctx, conn)
        setupTsserverRequestHandler(ctx, conn)
    }

    ctx.recoverVtsls = (reason: string, forceKill?: boolean) => recoverVtsls(ctx, reason, vtslsSetupHandlers, forceKill)
    ctx.recoverVueLs = (reason: string, forceKill?: boolean) => recoverVueLs(ctx, reason, vueLsSetupHandlers, forceKill)

    // Set up server-side handlers
    setupVtslsHandlers(ctx, ctx.currentVtsls)
    setupVueLsHandlers(ctx, ctx.currentVueLs)

    // Set up document lifecycle handlers (didOpen, didChange, didClose, didSave)
    setupDocumentLifecycleHandlers(ctx)

    // Forward LSP requests
    forwardRequest(ctx, 'textDocument/definition')
    forwardRequest(ctx, 'textDocument/implementation')
    forwardRequest(ctx, 'textDocument/hover')
    forwardRequest(ctx, 'textDocument/references')
    forwardRequest(ctx, 'textDocument/documentSymbol')
    forwardRequest(ctx, 'workspace/symbol')
    forwardRequest(ctx, 'textDocument/prepareCallHierarchy')
    forwardRequest(ctx, 'callHierarchy/incomingCalls')
    forwardRequest(ctx, 'callHierarchy/outgoingCalls')
    setupPullDiagnosticHandler(ctx)

    // Initialize handler
    // Answering `initialize` successfully resets the client's crash counter, so it must
    // not succeed once a child has died or the proxy has started to go down, even if
    // the remaining child goes on to answer its own initialize.
    const failInitializeIfGoingDown = (): void => {
        if (closedBeforeArmed !== null) {
            ctx.exitUnrecoverable(startupDeathReason())
            throw new Error(startupDeathReason())
        }
        if (ctx.shuttingDown) {
            throw new Error('vue-ts-lsp is shutting down')
        }
    }

    upstream.onRequest('initialize', async (params: InitializeParams) => {
        initializeStarted = true
        failInitializeIfGoingDown()
        const clientRootPath = getWorkspaceRootPathFromInitParams(params)
        const roots = widenInitParamsToGitWorkTree(params)
        params = roots.params
        ctx.savedInitParams = params
        ctx.savedWorkspaceTsdk = roots.workspaceTsdk
        // Loads the workspace config, and with it the log level, from the widened root.
        applyWorkspaceConfigFromInitParams(ctx, params, clientRootPath)
        logger.info('proxy', 'initialize: starting initialization sequence')
        for (const { from, to } of roots.widened) {
            logger.info('proxy', `initialize: workspace root ${from} widened to its git work tree ${to}`)
        }
        if (roots.widened.length === 0) {
            logger.debug(
                'proxy',
                `initialize: workspace root ${clientRootPath ?? '(none)'} not widened (already a git top, outside git, or git did not answer)`
            )
        }
        if (roots.workspaceTsdk !== null) {
            logger.info('proxy', `initialize: vtsls pinned to the TypeScript nearest the client root: ${roots.workspaceTsdk}`)
        }
        const vueTypescriptPluginLocation = resolveVueTypescriptPluginLocation()
        ctx.savedVueTypescriptPluginLocation = vueTypescriptPluginLocation

        // vue_ls starts sending tsserver/request during initialize, so vtsls has to be ready first.
        logger.info('proxy', 'initialize: spawning vtsls')
        const vtslsInitResult = await ctx.currentVtsls.sendRequest(
            'initialize',
            buildVtslsInitParams(params, vueTypescriptPluginLocation, ctx.savedWorkspaceTsdk)
        )
        failInitializeIfGoingDown()
        logger.info('proxy', `initialize: vtsls capabilities: ${JSON.stringify((vtslsInitResult as Record<string, unknown>).capabilities)}`)

        safeSendNotification(ctx.currentVtsls, 'initialized', {})
        safeSendNotification(ctx.currentVtsls, 'workspace/didChangeConfiguration', {
            settings: buildVtslsSettings(vueTypescriptPluginLocation, ctx.savedWorkspaceTsdk)
        })
        setupTsserverRequestHandler(ctx, ctx.currentVueLs)

        logger.info('proxy', 'initialize: spawning vue_ls')
        const vueLsInitResult = await ctx.currentVueLs.sendRequest('initialize', buildVueLsInitParams(params))
        failInitializeIfGoingDown()
        logger.info('proxy', `initialize: vue_ls capabilities: ${JSON.stringify((vueLsInitResult as Record<string, unknown>).capabilities)}`)

        setupVtslsCrashRecovery(ctx, ctx.currentVtsls, ctx.recoverVtsls)
        setupVueLsCrashRecovery(ctx, ctx.currentVueLs, ctx.recoverVueLs)
        crashRecoveryArmed = true
        ctx.initializeCompletedAt = Date.now()

        return {
            capabilities: {
                textDocumentSync: TextDocumentSyncKind.Incremental,
                definitionProvider: true,
                implementationProvider: true,
                hoverProvider: true,
                documentSymbolProvider: true,
                referencesProvider: true,
                workspaceSymbolProvider: true,
                callHierarchyProvider: true,
                diagnosticProvider: {
                    interFileDependencies: true,
                    workspaceDiagnostics: false
                }
            }
        }
    })

    upstream.onNotification('initialized', (params: unknown) => {
        safeSendNotification(ctx.currentVueLs, 'initialized', params)
        if (ctx.savedVueTypescriptPluginLocation !== null) {
            logger.debug('proxy', 'pushing workspace/didChangeConfiguration to vue_ls')
            safeSendNotification(ctx.currentVueLs, 'workspace/didChangeConfiguration', {
                settings: buildVueLsSettings()
            })
        }
    })

    // Shutdown handling
    const shutdownTimeoutMs = crashOptions?.shutdownTimeoutMs ?? 5000

    function stopRecovery(): void {
        ctx.shuttingDown = true
        for (const handler of ctx.recoveryShutdownHandlers) {
            handler()
        }
    }

    async function performShutdown(): Promise<void> {
        stopRecovery()
        async function shutdownServer(conn: MessageConnection, kill: (() => void) | undefined, name: string): Promise<void> {
            try {
                await Promise.race([
                    conn.sendRequest('shutdown'),
                    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${name} shutdown timed out`)), shutdownTimeoutMs))
                ])
            } catch {
                logger.warn('proxy', `${name} did not respond in time, sending SIGTERM`)
                kill?.()
            }
        }

        await Promise.all([shutdownServer(ctx.currentVtsls, ctx.currentKillVtsls, 'vtsls'), shutdownServer(ctx.currentVueLs, ctx.currentKillVueLs, 'vue_ls')])
    }

    // The child shutdown sequence must run at most once, whichever path triggers it
    // first — the LSP shutdown request, a signal, or the upstream connection closing.
    let shutdownStarted = false
    let shutdownPromise: Promise<void> | null = null
    const shutdownChildren = (): Promise<void> => (shutdownPromise ??= performShutdown())
    let exitStarted = false

    upstream.onRequest('shutdown', async () => {
        shutdownStarted = true
        await shutdownChildren()
        return null
    })

    // Sticky: once a child is unrecoverable, every exit path reports the failure.
    let exitCode = 0

    function flushLogsAndExit(): void {
        if (exitStarted) {
            return
        }
        exitStarted = true
        void Promise.resolve(logger.closeFileLogging()).finally(() => process.exit(exitCode))
    }

    function exitChildrenAndProcess(): void {
        stopRecovery()
        safeSendNotification(ctx.currentVtsls, 'exit')
        sendVueLsNotification(ctx, 'exit')
        flushLogsAndExit()
    }

    upstream.onNotification('exit', exitChildrenAndProcess)

    // Without vtsls (or with either child dead before initialize completes) the proxy is
    // permanently broken. Claude Code restarts an LSP server only when its process exits
    // non-zero (or dies from a signal) — an exit code of 0 leaves it marked as running
    // forever — so run the same shutdown-then-exit sequence the client would drive, but
    // report failure.
    ctx.exitUnrecoverable = (reason: string): void => {
        if (ctx.shuttingDown) {
            return
        }
        logger.error('proxy', `${reason}; stopping child servers and exiting with code 1 so the client can restart the proxy`)
        exitCode = 1
        shutdownStarted = true
        void shutdownChildren().then(exitChildrenAndProcess, exitChildrenAndProcess)
    }

    const shutdownOnSignal = () => {
        if (shutdownStarted) {
            // A shutdown is already in flight (or a second signal arrived — treat it
            // as a force quit). The graceful path's SIGTERM-on-timeout may never get
            // to run before we exit, so kill the children outright: exiting here with
            // live children would orphan two memory-heavy processes.
            ctx.currentKillVtsls?.()
            ctx.currentKillVueLs?.()
            flushLogsAndExit()
            return
        }
        shutdownStarted = true
        void shutdownChildren().then(flushLogsAndExit, flushLogsAndExit)
    }
    if (activeShutdownSignalHandler !== null) {
        process.off('SIGINT', activeShutdownSignalHandler)
        process.off('SIGTERM', activeShutdownSignalHandler)
    }
    activeShutdownSignalHandler = shutdownOnSignal
    process.on('SIGINT', shutdownOnSignal)
    process.on('SIGTERM', shutdownOnSignal)

    // Claude Code dying without the shutdown/exit handshake or a signal (SIGKILL, OOM,
    // hard crash) surfaces only as stdin closing. Without this, the proxy would run
    // forever with two live, memory-heavy child servers.
    upstream.onClose(() => {
        logger.warn('proxy', 'upstream connection closed without shutdown handshake; stopping child servers')
        shutdownOnSignal()
    })

    return ctx.documentStore
}
