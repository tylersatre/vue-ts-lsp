import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { ProxyContext } from './proxy-context.js'
import { normalizeSpawnedConnection, buildVtslsInitParams, buildVtslsSettings, buildVueLsInitParams, buildVueLsSettings, isVueUri } from './proxy-utils.js'
import { safeSendNotification } from './proxy-communication.js'
import { ChildServerLostError, RestartSkippedError } from './proxy-types.js'
import * as logger from './logger.js'

type RecoverFn = (reason: string, forceKill?: boolean) => Promise<void>

/** Everything that differs between the vtsls and vue_ls recovery paths. */
interface RecoverySpec {
    server: 'vtsls' | 'vue_ls'
    /** Shown when recovery is abandoned. */
    lostMessage: string
    /** Whether the proxy is worth keeping alive once this child cannot be recovered. */
    lossIsFatal: boolean
    canSpawn: (ctx: ProxyContext) => boolean
    spawn: (ctx: ProxyContext) => ReturnType<typeof normalizeSpawnedConnection>
    getRetry: (ctx: ProxyContext) => ProxyContext['vtslsRetry']
    getRecoveryPromise: (ctx: ProxyContext) => Promise<void> | null
    setRecoveryPromise: (ctx: ProxyContext, promise: Promise<void> | null) => void
    getConsecutiveFailures: (ctx: ProxyContext) => number
    setConsecutiveFailures: (ctx: ProxyContext, count: number) => void
    getCurrentConn: (ctx: ProxyContext) => MessageConnection
    killCurrent: (ctx: ProxyContext) => void
    publish: (ctx: ProxyContext, conn: MessageConnection, kill: (() => void) | undefined) => void
    setDiagnosticsConnection: (ctx: ProxyContext, conn: MessageConnection | null) => void
    buildInitParams: (ctx: ProxyContext) => unknown | null
    buildSettings: (ctx: ProxyContext) => unknown
    replayFilter: (uri: string) => boolean
    /** Runs after the restart delay, before spawning the replacement. */
    beforeSpawn?: (ctx: ProxyContext) => Promise<void>
}

const VTSLS_SPEC: RecoverySpec = {
    server: 'vtsls',
    lostMessage: 'vue-ts-lsp: vtsls could not be restarted. The proxy is exiting so the client can restart it.',
    lossIsFatal: true,
    canSpawn: (ctx) => ctx.crashOptions?.spawnVtsls !== undefined,
    spawn: (ctx) => normalizeSpawnedConnection(ctx.crashOptions!.spawnVtsls!()),
    getRetry: (ctx) => ctx.vtslsRetry,
    getRecoveryPromise: (ctx) => ctx.vtslsRecoveryPromise,
    setRecoveryPromise: (ctx, promise) => {
        ctx.vtslsRecoveryPromise = promise
    },
    getConsecutiveFailures: (ctx) => ctx.vtslsConsecutiveRecoveryFailures,
    setConsecutiveFailures: (ctx, count) => {
        ctx.vtslsConsecutiveRecoveryFailures = count
    },
    getCurrentConn: (ctx) => ctx.currentVtsls,
    killCurrent: (ctx) => ctx.currentKillVtsls?.(),
    publish: (ctx, conn, kill) => {
        ctx.currentVtsls = conn
        ctx.currentKillVtsls = kill ?? ctx.currentKillVtsls
        ctx.vtslsDiagnosticsConnection = conn
        ctx.vtslsInitialized = true
    },
    setDiagnosticsConnection: (ctx, conn) => {
        ctx.vtslsDiagnosticsConnection = conn
    },
    buildInitParams: (ctx) =>
        ctx.savedInitParams !== null && ctx.savedVueTypescriptPluginLocation !== null
            ? buildVtslsInitParams(ctx.savedInitParams, ctx.savedVueTypescriptPluginLocation, ctx.savedWorkspaceTsdk)
            : null,
    buildSettings: (ctx) => buildVtslsSettings(ctx.savedVueTypescriptPluginLocation!, ctx.savedWorkspaceTsdk),
    replayFilter: () => true
}

const VUE_LS_SPEC: RecoverySpec = {
    server: 'vue_ls',
    lostMessage:
        'vue-ts-lsp: vue-language-server could not be restarted. Vue document symbols and template diagnostics are unavailable until the proxy is restarted.',
    // vtsls serves definition, hover, references, implementation and call hierarchy for
    // .vue files too. Exiting would discard all of that, and since the client's crash
    // counter resets on every successful initialize, a vue_ls that keeps crashing would
    // cycle the whole proxy without bound.
    lossIsFatal: false,
    canSpawn: (ctx) => ctx.crashOptions?.spawnVueLs !== undefined,
    spawn: (ctx) => normalizeSpawnedConnection(ctx.crashOptions!.spawnVueLs!()),
    getRetry: (ctx) => ctx.vueLsRetry,
    getRecoveryPromise: (ctx) => ctx.vueLsRecoveryPromise,
    setRecoveryPromise: (ctx, promise) => {
        ctx.vueLsRecoveryPromise = promise
    },
    getConsecutiveFailures: (ctx) => ctx.vueLsConsecutiveRecoveryFailures,
    setConsecutiveFailures: (ctx, count) => {
        ctx.vueLsConsecutiveRecoveryFailures = count
    },
    getCurrentConn: (ctx) => ctx.currentVueLs,
    killCurrent: (ctx) => ctx.currentKillVueLs?.(),
    publish: (ctx, conn, kill) => {
        ctx.currentVueLs = conn
        ctx.currentKillVueLs = kill ?? ctx.currentKillVueLs
        ctx.vueLsDiagnosticsConnection = conn
    },
    setDiagnosticsConnection: (ctx, conn) => {
        ctx.vueLsDiagnosticsConnection = conn
    },
    buildInitParams: (ctx) => (ctx.savedInitParams !== null ? buildVueLsInitParams(ctx.savedInitParams) : null),
    buildSettings: () => buildVueLsSettings(),
    replayFilter: isVueUri,
    // vue_ls sends tsserver/request during initialize. The vtsls recovery promise now
    // spans its complete bounded retry chain, so success means the published bridge is
    // ready and rejection means Vue must fail closed rather than initialize degraded.
    beforeSpawn: async (ctx) => {
        const activeVtslsRecovery = ctx.vtslsRecoveryPromise
        if (activeVtslsRecovery !== null) {
            await activeVtslsRecovery
        }
        if (!ctx.vtslsInitialized) {
            throw new Error('vue_ls recovery blocked because vtsls is not initialized')
        }
    }
}

/** Only vue_ls can be lost while the proxy keeps running; losing vtsls exits instead. */
function isLost(spec: RecoverySpec, ctx: ProxyContext): boolean {
    return spec.server === 'vue_ls' && ctx.vueLsLost
}

function setupCrashRecoveryFor(spec: RecoverySpec, ctx: ProxyContext, conn: MessageConnection, recoverFn: RecoverFn): void {
    if (!spec.canSpawn(ctx)) return
    conn.onClose(() => {
        // Recorded however the close came about (crash, a kill by recovery, shutdown):
        // a refused restart may only leave a child "in service" if it is still running.
        ctx.closedChildConnections.add(conn)
        // Unmark before any early return, or a kill whose close lands late stays marked forever.
        const intentional = ctx.intentionalRecoveryCloses.delete(conn)
        if (ctx.shuttingDown || isLost(spec, ctx)) return
        if (intentional) {
            logger.debug('proxy', `${spec.server} ignored intentional recovery close`)
            return
        }
        if (conn !== spec.getCurrentConn(ctx)) {
            return
        }
        recoverFn('connection closed').catch((err: unknown) => {
            // A shutdown (the client's, or the exit after vtsls was lost) ends recoveries
            // that are still under way: a vue_ls recovery waiting on vtsls then fails
            // because vtsls never came back. That is expected, and not an error.
            if (ctx.shuttingDown) {
                logger.debug('proxy', `${spec.server} recovery ended by shutdown: ${String(err)}`)
                return
            }
            logger.error('proxy', `${spec.server} recovery error: ${String(err)}`)
        })
    })
}

/**
 * A recovery chain retries internally, so its rejection is final: nothing else will
 * ever restart this child. Without vtsls the proxy is useless, and Claude Code drops
 * window/showMessage, so the only signal it acts on is the proxy process exiting
 * non-zero. Without vue_ls the proxy stays up on vtsls, and "lost" is terminal for
 * this process: recoverServer refuses every later restart, so this runs at most once
 * per child. The message is sent either way for clients that display it.
 */
function abandonRecovery(spec: RecoverySpec, ctx: ProxyContext, err: unknown): void {
    // Already exiting: a client-driven shutdown, or vtsls was abandoned first (which
    // also fails a vue_ls recovery that was waiting on it).
    if (ctx.shuttingDown) return
    logger.error('proxy', `${spec.server} recovery abandoned: ${String(err)}`)
    safeSendNotification(ctx.upstream, 'window/showMessage', {
        type: 1,
        message: spec.lostMessage
    })
    if (spec.lossIsFatal) {
        ctx.exitUnrecoverable(`${spec.server} could not be restarted`)
        return
    }
    ctx.vueLsLost = true
    logger.debug('proxy', 'vue_ls lost: notifications to vue_ls are stopped until the proxy is restarted')
    // Requests still pending on the dead connection would otherwise sit out their timeout.
    const listeners = [...ctx.vueLsLostListeners]
    ctx.vueLsLostListeners.clear()
    for (const notify of listeners) {
        notify()
    }
}

/** Mirrors the bounds runRecoveryChain enforces, without consuming a restart slot. */
function restartBudgetExhausted(spec: RecoverySpec, ctx: ProxyContext): boolean {
    const retry = spec.getRetry(ctx)
    return spec.getConsecutiveFailures(ctx) >= retry.maxRestarts || !retry.hasBudget()
}

function describeRestartCap(spec: RecoverySpec, ctx: ProxyContext): string {
    const retry = spec.getRetry(ctx)
    return `max ${retry.maxRestarts} in ${retry.windowMs / 1000}s, consecutive=${spec.getConsecutiveFailures(ctx)}`
}

function disposeFailedCandidate(spec: RecoverySpec, spawned: ReturnType<typeof normalizeSpawnedConnection>): void {
    try {
        spawned.kill?.()
    } catch (err: unknown) {
        logger.warn('proxy', `${spec.server} failed candidate kill error: ${String(err)}`)
    }
    try {
        spawned.conn.dispose()
    } catch (err: unknown) {
        logger.warn('proxy', `${spec.server} failed candidate dispose error: ${String(err)}`)
    }
}

function observeCandidateClose(conn: MessageConnection): { closed: Promise<void>; isClosed: () => boolean } {
    let didClose = false
    let resolveClose!: () => void
    const closed = new Promise<void>((resolve) => {
        resolveClose = resolve
    })
    conn.onClose(() => {
        if (!didClose) {
            didClose = true
            resolveClose()
        }
    })
    return { closed, isClosed: () => didClose }
}

async function initializeCandidate(spec: RecoverySpec, ctx: ProxyContext, conn: MessageConnection, initParams: unknown, closed: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null
    let onShutdown!: () => void
    const shutdown = new Promise<never>((_, reject) => {
        onShutdown = () => reject(new Error(`${spec.server} recovery stopped by shutdown`))
        ctx.recoveryShutdownHandlers.add(onShutdown)
    })
    try {
        await Promise.race([
            conn.sendRequest('initialize', initParams),
            shutdown,
            closed.then(() => {
                throw new Error(`${spec.server} replacement connection closed during initialization`)
            }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`${spec.server} replacement initialize timed out after ${ctx.requestTimeoutMs}ms`))
                }, ctx.requestTimeoutMs)
            })
        ])
    } finally {
        ctx.recoveryShutdownHandlers.delete(onShutdown)
        if (timer !== null) {
            clearTimeout(timer)
        }
    }
}

function candidateClosedError(spec: RecoverySpec): Error {
    return new Error(`${spec.server} replacement connection closed before publication`)
}

async function runRecoveryChain(
    spec: RecoverySpec,
    ctx: ProxyContext,
    initialReason: string,
    setupHandlers: (conn: MessageConnection) => void,
    forceKill: boolean
): Promise<void> {
    const retry = spec.getRetry(ctx)
    let reason = initialReason
    let lastError: unknown = null
    let shouldForceKill = forceKill

    // Supersede the old diagnostic generation before the recovery delay. This keeps
    // a timed-out child from repopulating the store while it is awaiting SIGTERM.
    spec.setDiagnosticsConnection(ctx, null)
    ctx.diagnosticsStore.clearServer(spec.server)
    if (spec.server === 'vtsls') {
        ctx.vtslsInitialized = false
    }

    while (true) {
        logger.info('proxy', `${spec.server} recovery starting reason=${reason}`)

        // Two independent bounds: the sliding window catches rapid crash bursts, and
        // the consecutive counter catches slow failed-initialize/short-lived cycles.
        if (spec.getConsecutiveFailures(ctx) >= retry.maxRestarts || !retry.canRestart()) {
            logger.error('proxy', `${spec.server}: retry cap reached (${describeRestartCap(spec, ctx)})`)
            throw lastError instanceof Error ? lastError : new Error(`${spec.server} recovery retry cap reached`)
        }

        await new Promise<void>((resolve) => setTimeout(resolve, ctx.delayMs))
        if (ctx.shuttingDown) return

        if (shouldForceKill) {
            const current = spec.getCurrentConn(ctx)
            // An already-closed connection has nothing left to kill, and no close left
            // to observe that would ever clear the marker.
            if (!ctx.closedChildConnections.has(current)) {
                // Keep the connection marked until its close is actually observed. A
                // replacement can fail before SIGTERM produces onClose.
                ctx.intentionalRecoveryCloses.add(current)
                spec.killCurrent(ctx)
            }
            shouldForceKill = false
        }

        // For Vue this awaits the entire active vtsls retry chain and deliberately
        // rejects on permanent vtsls failure, before any Vue candidate is spawned.
        await spec.beforeSpawn?.(ctx)
        if (ctx.shuttingDown) return

        let disposeCandidate: (() => void) | null = null
        try {
            // A synchronous spawn failure consumes the same bounded attempt budget
            // as a candidate that starts but fails initialization.
            const spawned = spec.spawn(ctx)
            let disposed = false
            disposeCandidate = (): void => {
                if (disposed) return
                disposed = true
                disposeFailedCandidate(spec, spawned)
            }
            // Shutdown can exit before promise continuations run; release unpublished
            // children synchronously, including candidates whose initialize never settles.
            ctx.recoveryShutdownHandlers.add(disposeCandidate)
            const closeGuard = observeCandidateClose(spawned.conn)
            spawned.conn.listen()
            setupHandlers(spawned.conn)

            const initParams = spec.buildInitParams(ctx)
            if (initParams !== null) {
                await initializeCandidate(spec, ctx, spawned.conn, initParams, closeGuard.closed)
                if (ctx.shuttingDown) throw new Error(`${spec.server} recovery stopped by shutdown`)
                if (closeGuard.isClosed()) throw candidateClosedError(spec)
                safeSendNotification(spawned.conn, 'initialized', {})
                safeSendNotification(spawned.conn, 'workspace/didChangeConfiguration', {
                    settings: spec.buildSettings(ctx)
                })
            }

            for (const [uri, doc] of ctx.documentStore.getAll()) {
                if (!spec.replayFilter(uri)) {
                    continue
                }
                safeSendNotification(spawned.conn, 'textDocument/didOpen', {
                    textDocument: {
                        uri,
                        languageId: doc.languageId,
                        // Differs from the client's version only for a document the
                        // proxy re-synced from disk; the other child server holds it
                        // under this version, and diagnostics are matched against it.
                        version: doc.downstreamVersion ?? doc.version,
                        text: doc.content
                    }
                })
            }

            if (closeGuard.isClosed()) throw candidateClosedError(spec)

            // Install the post-publication crash observer before publishing. The
            // candidate close guard makes a close in this narrow window fail the
            // attempt rather than publishing an already-closed connection.
            const publishedAt = Date.now()
            setupCrashRecoveryFor(spec, ctx, spawned.conn, (nextReason, nextForceKill) => {
                if (Date.now() - publishedAt >= ctx.recoveryStabilityWindowMs) {
                    spec.setConsecutiveFailures(ctx, 0)
                } else {
                    spec.setConsecutiveFailures(ctx, spec.getConsecutiveFailures(ctx) + 1)
                }
                return recoverServer(spec, ctx, nextReason, setupHandlers, nextForceKill ?? false)
            })
            if (closeGuard.isClosed()) throw candidateClosedError(spec)

            // Publish exactly once, after initialize, replay, and close-listener setup.
            spec.publish(ctx, spawned.conn, spawned.kill)
            logger.info('proxy', `${spec.server} restarted successfully`)
            return
        } catch (err: unknown) {
            disposeCandidate?.()
            if (ctx.shuttingDown) return
            lastError = err
            const failures = spec.getConsecutiveFailures(ctx) + 1
            spec.setConsecutiveFailures(ctx, failures)
            if (failures >= retry.maxRestarts) {
                logger.error('proxy', `${spec.server}: ${failures} consecutive failed recovery attempts; giving up`)
                throw err
            }
            reason = `retry after failed recovery: ${String(err)}`
        } finally {
            if (disposeCandidate !== null) ctx.recoveryShutdownHandlers.delete(disposeCandidate)
        }
    }
}

function recoverServer(
    spec: RecoverySpec,
    ctx: ProxyContext,
    reason: string,
    setupHandlers: (conn: MessageConnection) => void,
    forceKill: boolean
): Promise<void> {
    if (ctx.shuttingDown) return Promise.resolve()
    if (isLost(spec, ctx)) {
        return Promise.reject(new ChildServerLostError(spec.server))
    }
    const active = spec.getRecoveryPromise(ctx)
    if (active !== null) {
        return active
    }

    // A restart requested for a request timeout has not killed anything yet. If the
    // child is still running and the rate limit refuses the restart, leave it exactly
    // as it was: nothing is superseded, no restart slot is used, and no recovery
    // promise is published, so nothing else can observe (or be failed by) the refusal.
    if (forceKill && !ctx.closedChildConnections.has(spec.getCurrentConn(ctx)) && restartBudgetExhausted(spec, ctx)) {
        const cap = describeRestartCap(spec, ctx)
        logger.warn('proxy', `${spec.server} restart skipped: restart budget exhausted (${cap}); leaving the running server in service`)
        return Promise.reject(new RestartSkippedError(spec.server, `restart budget exhausted (${cap})`))
    }

    const recovery = runRecoveryChain(spec, ctx, reason, setupHandlers, forceKill)
        .catch((err: unknown) => {
            abandonRecovery(spec, ctx, err)
            throw err
        })
        .finally(() => {
            spec.setRecoveryPromise(ctx, null)
        })
    spec.setRecoveryPromise(ctx, recovery)
    return recovery
}

export function setupVtslsCrashRecovery(ctx: ProxyContext, conn: MessageConnection, recoverFn: RecoverFn): void {
    setupCrashRecoveryFor(VTSLS_SPEC, ctx, conn, recoverFn)
}

export function setupVueLsCrashRecovery(ctx: ProxyContext, conn: MessageConnection, recoverFn: RecoverFn): void {
    setupCrashRecoveryFor(VUE_LS_SPEC, ctx, conn, recoverFn)
}

export function recoverVtsls(ctx: ProxyContext, reason: string, setupHandlers: (conn: MessageConnection) => void, forceKill = false): Promise<void> {
    return recoverServer(VTSLS_SPEC, ctx, reason, setupHandlers, forceKill)
}

export function recoverVueLs(ctx: ProxyContext, reason: string, setupHandlers: (conn: MessageConnection) => void, forceKill = false): Promise<void> {
    return recoverServer(VUE_LS_SPEC, ctx, reason, setupHandlers, forceKill)
}
