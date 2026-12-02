import { CancellationTokenSource, type MessageConnection } from 'vscode-jsonrpc/node'
import type { ProxyContext } from './proxy-context.js'
import {
    ChildServerLostError,
    DownstreamRequestTimeoutError,
    RestartSkippedError,
    type DownstreamTarget,
    type DownstreamRequestOptions,
    type TsserverRequestExecuteInfo,
    VTSLS_BACKGROUND_IDLE_POLL_MS,
    VTSLS_BACKGROUND_IDLE_MAX_WAIT_MS,
    VTSLS_BACKGROUND_REQUEST_TIMEOUT_MS,
    VUE_TS_WARMUP_WINDOW_MS
} from './proxy-types.js'
import { isVueUri, summarizePayload } from './proxy-utils.js'
import { normalizeUriIdentity } from './helpers/uri.js'
import { classifyDefinitionResult } from './helpers/definitions.js'
import { isDefinitionMirrorUri } from './definition-mirrors.js'
import type { RequestDeadline } from './helpers/request-deadline.js'
import * as logger from './logger.js'

/**
 * sendNotification returns a promise that rejects asynchronously when the underlying
 * write fails (e.g. EPIPE to a crashed child). Every notification send must go through
 * here: an unhandled rejection would terminate the whole proxy process.
 */
export function safeSendNotification(conn: MessageConnection, method: string, params?: unknown, label?: string): void {
    const logFailure = (err: unknown): void => {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn('proxy', `${label ?? `sendNotification ${method}`} dropped: ${msg}`)
    }
    try {
        // Preserve call arity: some notifications (e.g. `exit`) carry no params.
        const sent = params === undefined ? conn.sendNotification(method) : conn.sendNotification(method, params)
        void Promise.resolve(sent).catch(logFailure)
    } catch (err: unknown) {
        logFailure(err)
    }
}

/**
 * Sends a notification to vue_ls, unless the proxy has given vue_ls up for good: its
 * connection is closed then, and every send would only log that it was dropped. The
 * document store is kept up to date by the callers either way. A vue_ls that is being
 * restarted is not lost, and gets its notifications exactly as before.
 */
export function sendVueLsNotification(ctx: ProxyContext, method: string, params?: unknown): void {
    if (ctx.vueLsLost) {
        return
    }
    safeSendNotification(ctx.currentVueLs, method, params)
}

/**
 * Opens a document on vtsls for one fallback stage that needs tsserver to have it open,
 * unless the client has it open already, in which case nothing is sent and null is
 * returned. Otherwise the returned function must be called when the stage is done: it
 * closes the document once no other stage is using it. Stages share one open; a client
 * didOpen in the meantime takes the document over (`takeOverTemporaryVtslsDocument`), and
 * then it is never closed on the client's behalf.
 */
export function openTemporaryVtslsDocument(ctx: ProxyContext, uri: string, languageId: string, text: string, label: string): (() => void) | null {
    if (ctx.documentStore.get(uri) !== undefined) {
        return null
    }
    const identity = normalizeUriIdentity(uri)
    let entry = ctx.temporaryVtslsDocuments.get(identity)
    if (entry !== undefined && entry.conn === ctx.currentVtsls) {
        entry.holders += 1
    } else {
        // An entry for a vtsls that has since been replaced: the replacement never had it open.
        entry = { uri, conn: ctx.currentVtsls, holders: 1 }
        ctx.temporaryVtslsDocuments.set(identity, entry)
        safeSendNotification(entry.conn, 'textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } })
        logger.debug('proxy', `${label} opened target uri=${uri}`)
    }
    const opened = entry
    let released = false
    return () => {
        if (released) return
        released = true
        opened.holders -= 1
        if (opened.holders > 0 || ctx.temporaryVtslsDocuments.get(identity) !== opened) {
            // Still in use, taken over by the client, or replaced along with its vtsls.
            return
        }
        ctx.temporaryVtslsDocuments.delete(identity)
        if (opened.conn === ctx.currentVtsls) {
            safeSendNotification(opened.conn, 'textDocument/didClose', { textDocument: { uri: opened.uri } })
            logger.debug('proxy', `${label} closed target uri=${opened.uri}`)
        }
    }
}

/**
 * Called before the client's own didOpen for `uri` is forwarded to vtsls. If a fallback
 * stage has the document open there for itself, that open is closed first, so the
 * client's didOpen arrives as an open of a closed document; from then on the document is
 * the client's, and the stages that opened it leave it open when they finish.
 */
export function takeOverTemporaryVtslsDocument(ctx: ProxyContext, uri: string): void {
    const identity = normalizeUriIdentity(uri)
    const entry = ctx.temporaryVtslsDocuments.get(identity)
    if (entry === undefined) {
        return
    }
    ctx.temporaryVtslsDocuments.delete(identity)
    if (entry.conn === ctx.currentVtsls) {
        safeSendNotification(entry.conn, 'textDocument/didClose', { textDocument: { uri: entry.uri } })
        logger.debug('proxy', `textDocument/didOpen ${uri}: closed the copy a fallback opened on vtsls before opening the client's`)
    }
}

export function logDiagnostics(server: 'vtsls' | 'vue_ls', uri: string, count: number, mergedCount?: number): void {
    const merged = mergedCount === undefined ? '' : ` merged=${mergedCount}`
    logger.debug('proxy', `publishDiagnostics ${server} uri=${uri} count=${count}${merged}`)
}

export function buildTsserverRequestCommand(
    command: string,
    args: unknown,
    executeInfo?: TsserverRequestExecuteInfo
): { command: 'typescript.tsserverRequest'; arguments: unknown[] } {
    return {
        command: 'typescript.tsserverRequest',
        arguments: executeInfo === undefined ? [command, args] : [command, args, executeInfo]
    }
}

export function summarizeResultCount(result: unknown): number {
    if (result === null || result === undefined) return 0
    if (Array.isArray(result)) return result.length
    return 1
}

export function summarizeMethodResult(ctx: ProxyContext, method: string, requestUri: string | null, result: unknown): string {
    switch (method) {
        case 'textDocument/documentSymbol':
            return `uri=${requestUri ?? '-'} symbols=${summarizeResultCount(result)}`
        case 'textDocument/definition': {
            const classification = requestUri === null ? null : classifyDefinitionResult(requestUri, result, ctx.savedInitParams?.rootUri ?? null)
            const hasMirrorPresentation = Array.isArray(result)
                ? result.some(
                      (entry) =>
                          entry !== null &&
                          typeof entry === 'object' &&
                          'uri' in entry &&
                          typeof (entry as { uri: unknown }).uri === 'string' &&
                          isDefinitionMirrorUri((entry as { uri: string }).uri)
                  )
                : result !== null &&
                  typeof result === 'object' &&
                  'uri' in result &&
                  typeof (result as { uri: unknown }).uri === 'string' &&
                  isDefinitionMirrorUri((result as { uri: string }).uri)
            const presentation = hasMirrorPresentation ? ' presentation=mirror' : ''
            if (classification === null) {
                return `uri=${requestUri ?? '-'} definitions=${summarizeResultCount(result)}${presentation}`
            }
            const shape =
                Array.isArray(result) && result.some((entry) => entry !== null && typeof entry === 'object' && 'targetUri' in entry)
                    ? 'location-links'
                    : result !== null && typeof result === 'object' && 'targetUri' in result
                      ? 'location-link'
                      : Array.isArray(result)
                        ? 'locations'
                        : result === null || result === undefined
                          ? 'empty'
                          : 'location'
            return `uri=${requestUri} definitions=${classification.count} classification=${classification.kind} shape=${shape}${presentation}`
        }
        case 'textDocument/prepareCallHierarchy': {
            const items = Array.isArray(result) ? result : result === null || result === undefined ? [] : [result]
            const firstName =
                items.length > 0 &&
                items[0] !== null &&
                typeof items[0] === 'object' &&
                'name' in items[0] &&
                typeof (items[0] as { name: unknown }).name === 'string'
                    ? ` item=${(items[0] as { name: string }).name}`
                    : ''
            return `uri=${requestUri ?? '-'} items=${items.length}${firstName}`
        }
        case 'callHierarchy/incomingCalls':
        case 'callHierarchy/outgoingCalls':
            return `uri=${requestUri ?? '-'} calls=${summarizeResultCount(result)}`
        case 'workspace/symbol':
            return `uri=${requestUri ?? '-'} symbols=${summarizeResultCount(result)}`
        default:
            return `uri=${requestUri ?? '-'} result=${summarizeResultCount(result)}`
    }
}

export function maybeLogVueTsWarmup(ctx: ProxyContext, method: string, requestUri: string | null, target: 'vtsls' | 'vue_ls'): void {
    if (ctx.loggedVueTsWarmup || target !== 'vtsls' || requestUri === null || !isVueUri(requestUri)) {
        return
    }
    if (ctx.initializeCompletedAt === 0) return
    const elapsedMs = Date.now() - ctx.initializeCompletedAt
    if (elapsedMs > VUE_TS_WARMUP_WINDOW_MS) return

    ctx.loggedVueTsWarmup = true
    logger.info(
        'proxy',
        `first .vue TS request (${method}) arrived ${elapsedMs}ms after initialize; vtsls may still be warming and library definitions can temporarily resolve empty/self`
    )
}

/**
 * Starts a background vtsls restart after a one-shot request timed out. `timedOutOn` is
 * the connection that request was sent on (`TryRequestResult.timedOutConnection`).
 */
export function maybeRecoverVtslsAfterTimeout(
    ctx: ProxyContext,
    method: 'textDocument/definition' | 'textDocument/hover',
    timedOutOn: MessageConnection | null
): Promise<void> | null {
    if (!ctx.crashOptions?.spawnVtsls) {
        return null
    }

    if (ctx.vtslsRecoveryPromise !== null) {
        return ctx.vtslsRecoveryPromise
    }

    if (timedOutOn !== null && timedOutOn !== ctx.currentVtsls) {
        // See sendDownstreamRequest: the request was stranded on a connection that an
        // earlier timeout already replaced. Resolve so the caller retries on the current one.
        logger.warn('proxy', `vtsls ${method} timed out on a connection that has already been replaced; not restarting its replacement`)
        return Promise.resolve()
    }

    logger.warn('proxy', `vtsls ${method} timed out during a Vue request; recovering in background`)
    return ctx.recoverVtsls(`request timeout: ${method}`, true).catch((err: unknown) => {
        if (err instanceof RestartSkippedError) {
            return
        }
        logger.error('proxy', `vtsls background recovery error: ${String(err)}`)
    })
}

export async function waitForActiveRecovery(ctx: ProxyContext, target: DownstreamTarget): Promise<void> {
    const recoveryPromise = target === 'vtsls' ? ctx.vtslsRecoveryPromise : ctx.vueLsRecoveryPromise
    if (recoveryPromise !== null) {
        await recoveryPromise
    }
}

export type SendRequestOptions = {
    /** Rejects to give up on the request early; it never resolves. */
    interrupt?: Promise<never>
    /**
     * Whether `$/cancelRequest` may still be written to the connection. A connection
     * that has closed throws from `sendNotification`.
     */
    canCancel?: () => boolean
}

/**
 * Sends one request and waits for its answer, the timeout, or the interrupt, whichever
 * comes first. When the proxy stops waiting it tells the child with `$/cancelRequest`
 * (vscode-jsonrpc sends it when the token is cancelled), so the child can drop the work
 * instead of finishing it for nobody. vtsls stops tsserver for position and symbol
 * requests; it ignores the notification for `workspace/executeCommand`, and a child
 * that is about to be restarted never reads it. Either way the answer is not waited for.
 */
export async function sendRequestWithTimeout(
    conn: MessageConnection,
    target: DownstreamTarget,
    method: string,
    params: unknown,
    timeoutMs: number,
    options: SendRequestOptions = {}
): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | null = null
    let answered = false
    const cancellation = new CancellationTokenSource()
    // Should sending throw (a closed connection), nothing else would be left to observe
    // an interrupt that rejects.
    options.interrupt?.catch(() => {})
    try {
        const answer = Promise.resolve(conn.sendRequest(method, params, cancellation.token)).finally(() => {
            answered = true
        })
        return await Promise.race([
            answer,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new DownstreamRequestTimeoutError(target, method, timeoutMs, conn))
                }, timeoutMs)
            }),
            ...(options.interrupt === undefined ? [] : [options.interrupt])
        ])
    } finally {
        if (timer !== null) {
            clearTimeout(timer)
        }
        if (!answered && (options.canCancel?.() ?? true)) {
            cancellation.cancel()
        }
        cancellation.dispose()
    }
}

export async function sendDownstreamRequest(
    ctx: ProxyContext,
    target: DownstreamTarget,
    method: string,
    params: unknown,
    options: DownstreamRequestOptions = {}
): Promise<unknown> {
    let attempt = 0
    const timeoutMs = options.timeoutMs ?? ctx.requestTimeoutMs
    const priority = options.priority ?? 'foreground'
    const deadline = options.deadline

    // Once vue_ls is lost its connection is closed for good: sending would throw
    // "Connection is closed." and a timeout would ask for a restart that cannot happen.
    const failIfLost = (): void => {
        if (target === 'vue_ls' && ctx.vueLsLost) {
            throw new ChildServerLostError(target)
        }
    }

    while (true) {
        failIfLost()
        // The client has given up on this request: send nothing more for it.
        deadline?.throwIfExpired()
        try {
            const recovered = waitForActiveRecovery(ctx, target)
            await (deadline === undefined ? recovered : deadline.race(recovered))
        } catch (err: unknown) {
            // The recovery this request was waiting on is the one that was abandoned.
            failIfLost()
            throw err
        }
        // Checked again by the clock: the wait may have ended after the deadline with
        // the deadline's own timer still waiting for its turn.
        deadline?.throwIfExpired()
        const conn = target === 'vtsls' ? ctx.currentVtsls : ctx.currentVueLs
        const trackForegroundVtsls = target === 'vtsls' && priority === 'foreground'
        // Reasons to give up on the request before it answers or times out.
        const interrupts: Array<Promise<never>> = []
        const releaseInterrupts: Array<() => void> = []

        try {
            if (trackForegroundVtsls) {
                ctx.activeForegroundVtslsRequests += 1
            }
            if (target === 'vue_ls') {
                // Release the request the moment vue_ls is declared lost, rather than
                // leaving it to its timeout: vscode-jsonrpc never settles it otherwise.
                interrupts.push(
                    new Promise<never>((_, reject) => {
                        const onLost = (): void => reject(new ChildServerLostError(target))
                        ctx.vueLsLostListeners.add(onLost)
                        releaseInterrupts.push(() => ctx.vueLsLostListeners.delete(onLost))
                    })
                )
            }
            if (deadline !== undefined) {
                interrupts.push(
                    new Promise<never>((_, reject) => {
                        releaseInterrupts.push(deadline.onExpire(() => reject(deadline.error())))
                    })
                )
            }
            return await sendRequestWithTimeout(conn, target, method, params, timeoutMs, {
                interrupt: interrupts.length === 0 ? undefined : Promise.race(interrupts),
                canCancel: () => !ctx.closedChildConnections.has(conn)
            })
        } catch (err: unknown) {
            if (!(err instanceof DownstreamRequestTimeoutError)) {
                throw err
            }
            failIfLost()
            // A stage timer that ran when the request was already out of time: the
            // request is over, so it gets no restart and no retry, and a ladder must
            // not read this as a timeout to fall back from.
            deadline?.throwIfExpired()

            const canRecover = target === 'vtsls' ? ctx.crashOptions?.spawnVtsls !== undefined : ctx.crashOptions?.spawnVueLs !== undefined
            if (!canRecover || options.retryOnTimeout === false || attempt > 0) {
                throw err
            }

            const current = target === 'vtsls' ? ctx.currentVtsls : ctx.currentVueLs
            if (conn !== current) {
                // vscode-jsonrpc never settles a request whose connection has closed, so
                // this timer can fire long after an earlier timeout replaced the child.
                // Restarting now would kill a healthy replacement and burn restart
                // budget; the retry below goes to the current connection instead.
                logger.warn(
                    'proxy',
                    `${target} ${method} timed out after ${timeoutMs}ms on a connection that has already been replaced; retrying without a restart`
                )
            } else {
                logger.warn('proxy', `${target} ${method} timed out after ${timeoutMs}ms; restarting ${target}`)
                try {
                    // The restart is for the child's sake and runs to completion either
                    // way; the request only waits for it while its deadline allows.
                    const recovery = (target === 'vtsls' ? ctx.recoverVtsls : ctx.recoverVueLs)(`request timeout: ${method}`, true)
                    await (deadline === undefined ? recovery : deadline.race(recovery))
                } catch (recoveryErr: unknown) {
                    if (recoveryErr instanceof RestartSkippedError) {
                        // The child was left running, so the request simply timed out.
                        throw err
                    }
                    failIfLost()
                    throw recoveryErr
                }
            }
            attempt += 1
        } finally {
            for (const release of releaseInterrupts) {
                release()
            }
            if (trackForegroundVtsls) {
                ctx.activeForegroundVtslsRequests = Math.max(0, ctx.activeForegroundVtslsRequests - 1)
            }
        }
    }
}

export type TryRequestResult = {
    result: unknown
    timedOut: boolean
    /** The connection the request timed out on; pass it to maybeRecoverVtslsAfterTimeout. */
    timedOutConnection: MessageConnection | null
}

/**
 * One-shot downstream request that reports a timeout as data instead of throwing —
 * the retry ladders in the definition/hover modules branch on `timedOut`. A vue_ls that
 * is lost for good is "no result", so the ladder's remaining stages still run. A passed
 * request deadline is not data: it throws, and ends the ladder.
 */
export async function tryRequest(
    ctx: ProxyContext,
    target: DownstreamTarget,
    method: string,
    params: unknown,
    timeoutMs: number,
    deadline?: RequestDeadline
): Promise<TryRequestResult> {
    try {
        const result = await sendDownstreamRequest(ctx, target, method, params, {
            retryOnTimeout: false,
            timeoutMs,
            deadline
        })
        return { result, timedOut: false, timedOutConnection: null }
    } catch (err: unknown) {
        if (err instanceof DownstreamRequestTimeoutError) {
            return { result: null, timedOut: true, timedOutConnection: err.connection ?? null }
        }
        if (err instanceof ChildServerLostError) {
            return { result: null, timedOut: false, timedOutConnection: null }
        }
        throw err
    }
}

export async function waitForVtslsForegroundIdle(ctx: ProxyContext, maxWaitMs: number): Promise<boolean> {
    const startedAt = Date.now()
    while (Date.now() - startedAt <= maxWaitMs) {
        await waitForActiveRecovery(ctx, 'vtsls')
        if (ctx.vtslsRecoveryPromise === null && ctx.activeForegroundVtslsRequests === 0) {
            return true
        }
        await new Promise<void>((resolve) => setTimeout(resolve, VTSLS_BACKGROUND_IDLE_POLL_MS))
    }
    return false
}

export function enqueueVtslsBackgroundCommand(
    ctx: ProxyContext,
    reason: string,
    task: () => Promise<void>,
    maxIdleWaitMs = VTSLS_BACKGROUND_IDLE_MAX_WAIT_MS
): Promise<void> {
    const queuedTask = ctx.vtslsBackgroundQueue.then(async () => {
        const becameIdle = await waitForVtslsForegroundIdle(ctx, maxIdleWaitMs)
        if (!becameIdle) {
            logger.debug('proxy', `${reason} skipped reason=vtsls-busy active=${ctx.activeForegroundVtslsRequests}`)
            return
        }
        await task()
    })
    ctx.vtslsBackgroundQueue = queuedTask.catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn('proxy', `${reason} ERROR: ${msg}`)
    })
    return queuedTask
}

export async function sendTsserverCommand(
    ctx: ProxyContext,
    command: string,
    args: unknown,
    reason: string,
    executeInfo?: TsserverRequestExecuteInfo,
    requestOptions?: DownstreamRequestOptions
): Promise<boolean> {
    try {
        await sendDownstreamRequest(ctx, 'vtsls', 'workspace/executeCommand', buildTsserverRequestCommand(command, args, executeInfo), requestOptions)
        logger.debug('proxy', `${reason} command=${command} args=${summarizePayload(args)}`)
        return true
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn('proxy', `${reason} command=${command} ERROR: ${msg}`)
        return false
    }
}

export async function executeTsserverCommand(
    ctx: ProxyContext,
    command: string,
    args: unknown,
    reason: string,
    options: { background?: boolean; maxIdleWaitMs?: number } = {}
): Promise<void> {
    const run = async (): Promise<void> => {
        await sendTsserverCommand(
            ctx,
            command,
            args,
            reason,
            options.background ? { isAsync: true, lowPriority: true } : undefined,
            options.background
                ? {
                      priority: 'background',
                      retryOnTimeout: false,
                      timeoutMs: Math.min(ctx.requestTimeoutMs, VTSLS_BACKGROUND_REQUEST_TIMEOUT_MS)
                  }
                : undefined
        )
    }

    if (!options.background) {
        await run()
        return
    }

    await enqueueVtslsBackgroundCommand(ctx, reason, run, options.maxIdleWaitMs)
}
