import type { ProxyContext } from './proxy-context.js'
import {
    type DiagnosticNudgeChannel,
    VUE_DIAGNOSTIC_NUDGE_DELAY_MS,
    SCRIPT_DIAGNOSTIC_NUDGE_DELAY_MS,
    VTSLS_BACKGROUND_REQUEST_TIMEOUT_MS
} from './proxy-types.js'
import { enqueueVtslsBackgroundCommand, safeSendNotification, sendTsserverCommand } from './proxy-communication.js'
import { isVueUri, isScriptLikeUri, uriToFilePath } from './proxy-utils.js'
import { isInternalProbeUri } from './helpers/probes.js'
import type { Diagnostic } from './diagnostics.js'
import * as logger from './logger.js'

export function forwardDiagnosticsUpstream(ctx: ProxyContext, uri: string, diagnostics: Diagnostic[], version?: number): void {
    const params: { uri: string; diagnostics: Diagnostic[]; version?: number } = {
        uri,
        diagnostics: [...diagnostics]
    }
    if (version !== undefined) {
        params.version = version
    }
    safeSendNotification(ctx.upstream, 'textDocument/publishDiagnostics', params)
}

/**
 * Claude Code drops publishDiagnostics whose version is older than its tracked document
 * version. Prefer the downstream-reported version (vue_ls reports one, vtsls does
 * not); for a document the proxy re-synced from disk, the caller has already
 * translated it to the client's version. Without one, the open document version
 * records when the publish arrived, not necessarily which content was diagnosed; late
 * unversioned results cannot be identified as stale. The merge store uses these
 * versions to avoid retaining snapshots received before an edit in later publishes.
 */
export function resolveDiagnosticsVersion(ctx: ProxyContext, uri: string, downstreamVersion: unknown): number | undefined {
    if (typeof downstreamVersion === 'number') {
        return downstreamVersion
    }
    return ctx.documentStore.get(uri)?.version
}

export function clearDiagnosticsNudge(uri: string, pending: Map<string, ReturnType<typeof setTimeout>>): void {
    const timer = pending.get(uri)
    if (timer !== undefined) {
        clearTimeout(timer)
        pending.delete(uri)
    }
}

export function collectOpenDiagnosticDocumentUris(ctx: ProxyContext): string[] {
    const uris: string[] = []
    for (const [uri] of ctx.documentStore.getAll()) {
        if ((isVueUri(uri) || isScriptLikeUri(uri)) && !isInternalProbeUri(uri)) {
            uris.push(uri)
        }
    }
    return uris
}

export function uniqueTsserverFilesForUris(uris: string[]): string[] {
    const files: string[] = []
    const seen = new Set<string>()

    for (const uri of uris) {
        const filePath = uriToFilePath(uri)
        if (filePath === null || seen.has(filePath)) {
            continue
        }
        seen.add(filePath)
        files.push(filePath)
    }

    return files
}

export function areDiagnosticsFresh(ctx: ProxyContext, targetUris: string[], scheduledAt: number): boolean {
    return (
        targetUris.length > 0 &&
        targetUris.every((targetUri) => {
            const lastDiagnosticsAt = ctx.lastVtslsDiagnosticsAt.get(targetUri)
            return lastDiagnosticsAt !== undefined && lastDiagnosticsAt >= scheduledAt
        })
    )
}

export function nudgeChannelState(ctx: ProxyContext, channel: DiagnosticNudgeChannel) {
    return ctx.diagnosticNudges.get(channel)!
}

/**
 * The file list of a geterr request: every open document, with `firstUris` moved to the
 * front.
 *
 * tsserver runs one geterr at a time. A new request completes the one in progress, and
 * neither tsserver nor vtsls returns to the files that request had not reached. vtsls
 * asks for every open document after each change, so a request for fewer files arriving
 * after it would leave the others without diagnostics; a request for all of them can
 * only replace it with the same work.
 *
 * tsserver also ends a request at the first listed file that is not open, without
 * checking the rest, and never reports diagnostics for such a file. Only open
 * documents are listed, so `firstUris` that are no longer open are dropped.
 */
export function openDocumentsGeterrFiles(ctx: ProxyContext, firstUris: string[] = []): string[] {
    const stillOpen = firstUris.filter((uri) => ctx.documentStore.get(uri) !== undefined)
    return uniqueTsserverFilesForUris([...stillOpen, ...collectOpenDiagnosticDocumentUris(ctx)])
}

/**
 * Asks tsserver for diagnostics of every open document. Call it from a task on the
 * vtsls background queue: it resolves when tsserver reports the request complete (or
 * at the background request timeout), which keeps the proxy's own requests from
 * replacing each other while they run.
 */
export async function sendOpenDocumentsGeterr(ctx: ProxyContext, reason: string, firstUris: string[] = []): Promise<void> {
    const files = openDocumentsGeterrFiles(ctx, firstUris)
    if (files.length === 0) {
        return
    }
    const state = ctx.openDocumentsGeterr
    state.sends += 1
    const sequence = state.sends
    const sent = await sendTsserverCommand(
        ctx,
        'geterr',
        { delay: 0, files },
        reason,
        { isAsync: true, lowPriority: true },
        {
            priority: 'background',
            retryOnTimeout: false,
            timeoutMs: Math.min(ctx.requestTimeoutMs, VTSLS_BACKGROUND_REQUEST_TIMEOUT_MS)
        }
    )
    // Only a request that reached tsserver covers the edits made before it was started.
    if (sent) {
        state.coveredThrough = Math.max(state.coveredThrough, sequence)
    }
}

/**
 * Queues the request a Vue or script nudge asks for, or adds the document to the one
 * already waiting in the queue: that request lists every open document when it is
 * sent, so it serves every nudge that came due before then. `sendsAtEdit` is
 * `openDocumentsGeterr.sends` as it was when the document was edited; a request started
 * since then (by another nudge, or after a disk-drift re-sync) that reached tsserver
 * already covered the edit.
 */
function requestOpenDocumentsGeterr(ctx: ProxyContext, uri: string, sendsAtEdit: number, reason: string): void {
    const state = ctx.openDocumentsGeterr
    // Re-inserted so that the documents come out in the order their nudges came due.
    state.waiting.delete(uri)
    state.waiting.set(uri, { sendsAtEdit })
    if (state.enqueued) {
        logger.debug('proxy', `${reason} merged into the queued request waiting=${state.waiting.size}`)
        return
    }
    enqueueOpenDocumentsGeterr(ctx, reason)
}

function enqueueOpenDocumentsGeterr(ctx: ProxyContext, reason: string): void {
    const state = ctx.openDocumentsGeterr
    state.enqueued = true
    const waitingSinceEnqueue = [...state.waiting]
    let started = false
    void enqueueVtslsBackgroundCommand(ctx, reason, async () => {
        started = true
        // A nudge coming due from here on needs a request of its own: this one may
        // already be running, or over, by the time its edit reaches tsserver.
        state.enqueued = false
        const uncovered: string[] = []
        let closed = 0
        for (const [waitingUri, { sendsAtEdit }] of state.waiting) {
            if (ctx.documentStore.get(waitingUri) === undefined) {
                closed += 1
            } else if (state.coveredThrough <= sendsAtEdit) {
                uncovered.push(waitingUri)
            }
        }
        const waiting = state.waiting.size
        state.waiting.clear()
        if (uncovered.length === 0) {
            logger.debug('proxy', `${reason} skipped reason=${closed === waiting ? 'documents-closed' : 'covered-by-later-request'}`)
            return
        }
        // The most recent edit first.
        await sendOpenDocumentsGeterr(ctx, reason, uncovered.reverse())
    })
        // The queue has already logged the failure.
        .catch(() => undefined)
        .finally(() => {
            if (started) {
                return
            }
            // The queue gave up on the request: vtsls stayed busy for the whole idle
            // wait, or was lost. The nudges that waited all that time are dropped, as
            // each would have been in a queue entry of its own; one that merged later
            // has had less of a wait and gets a new entry.
            state.enqueued = false
            for (const [waitingUri, entry] of waitingSinceEnqueue) {
                if (state.waiting.get(waitingUri) === entry) {
                    state.waiting.delete(waitingUri)
                }
            }
            if (state.waiting.size > 0 && !ctx.shuttingDown) {
                enqueueOpenDocumentsGeterr(ctx, reason)
            }
        })
}

/**
 * Schedules the debounced Vue or script nudge for `uri`. `freshnessUris` are the
 * documents vtsls must have published for since now for the nudge to be unnecessary;
 * the request itself always lists every open document.
 */
export function scheduleDiagnosticsNudge(ctx: ProxyContext, uri: string, freshnessUris: string[], delayMs: number, channel: DiagnosticNudgeChannel): void {
    const { pending } = nudgeChannelState(ctx, channel)
    if (uniqueTsserverFilesForUris(freshnessUris).length === 0 || isInternalProbeUri(uri)) {
        return
    }

    clearDiagnosticsNudge(uri, pending)
    const scheduledAt = Date.now()
    const sendsAtEdit = ctx.openDocumentsGeterr.sends
    const reason = `textDocument/didChange ${uri} ${channel} diagnostics nudge`
    logger.debug('proxy', `textDocument/didChange ${uri} diagnostics nudge scheduled delay=${delayMs}ms reason=${channel}`)
    const timer = setTimeout(() => {
        pending.delete(uri)
        if (areDiagnosticsFresh(ctx, freshnessUris, scheduledAt)) {
            logger.debug(
                'proxy',
                `textDocument/didChange ${uri} diagnostics nudge skipped reason=fresh-vtsls-diagnostics targets=${freshnessUris.length} scheduledAt=${scheduledAt}`
            )
            return
        }
        requestOpenDocumentsGeterr(ctx, uri, sendsAtEdit, reason)
    }, delayMs)
    pending.set(uri, timer)
}

/** didClose cleanup: cancels the pending timer on every channel and the document's place in the waiting request. */
export function clearDiagnosticNudgesForUri(ctx: ProxyContext, uri: string): void {
    for (const { pending } of ctx.diagnosticNudges.values()) {
        clearDiagnosticsNudge(uri, pending)
    }
    ctx.openDocumentsGeterr.waiting.delete(uri)
}

export function scheduleVueDiagnosticsNudge(ctx: ProxyContext, uri: string): void {
    scheduleDiagnosticsNudge(ctx, uri, [uri], VUE_DIAGNOSTIC_NUDGE_DELAY_MS, 'vue')
}

export function scheduleScriptDiagnosticsNudge(ctx: ProxyContext, uri: string): void {
    scheduleDiagnosticsNudge(ctx, uri, [uri, ...collectOpenDiagnosticDocumentUris(ctx)], SCRIPT_DIAGNOSTIC_NUDGE_DELAY_MS, 'script')
}
