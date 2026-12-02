import fs from 'node:fs'
import type { ProxyContext } from './proxy-context.js'
import { MAX_SELF_HEAL_DOCUMENT_BYTES, SCRIPT_DIAGNOSTIC_NUDGE_DELAY_MS } from './proxy-types.js'
import { computeDocumentEnd, type DocumentInfo } from './documents.js'
import { isVueUri, isScriptLikeUri, uriToFilePath } from './proxy-utils.js'
import { enqueueVtslsBackgroundCommand, safeSendNotification, sendVueLsNotification } from './proxy-communication.js'
import { invalidateWorkspaceCachesForUri } from './proxy-workspace.js'
import { areDiagnosticsFresh, collectOpenDiagnosticDocumentUris, scheduleVueDiagnosticsNudge, sendOpenDocumentsGeterr } from './proxy-diagnostics.js'
import { isInternalProbeUri } from './helpers/probes.js'
import { decodeDiskText, isSameDiskStamp, isSameDocumentText, takeLeastRecentlyChecked, type DiskStamp } from './helpers/disk-drift.js'
import { isDefinitionMirrorUri } from './definition-mirrors.js'
import * as logger from './logger.js'

// Bounds the cost of one check. Claude Code keeps at most this many documents open,
// so in practice every document is checked every time.
const MAX_DRIFT_STATS_PER_CHECK = 50

// A writer that truncates and then writes leaves a file empty for milliseconds. Two
// checks can run microseconds apart (didChange then didSave of another document), so
// "seen empty twice" proves nothing; the file has to stay empty this long.
const EMPTY_FILE_SETTLE_MS = 1_000

// The background queue drops a command when vtsls stays busy for its idle wait (3 s).
// Six attempts outlast a foreground request running into its 15 s timeout.
const MAX_DRIFT_SCRIPT_NUDGE_ATTEMPTS = 6

const SCRIPT_NUDGE_REASON = 'disk drift script diagnostics nudge'

// When each document was last checked, kept only while there are more documents than
// one check covers.
const checkHistories = new WeakMap<ProxyContext, { check: number; byUri: Map<string, number> }>()

// A file found empty while its open document is not: its stat and when it was first
// seen that way. Keyed by the info object, which is replaced whenever the document is
// opened or re-synced.
const emptySightings = new WeakMap<DocumentInfo, { stamp: DiskStamp; firstSeenAt: number }>()

const scriptNudges = new WeakMap<ProxyContext, DriftScriptNudge>()

interface DriftCandidate {
    uri: string
    doc: DocumentInfo
    filePath: string
}

interface ResyncedDocument {
    uri: string
}

/**
 * The script diagnostics request owed to scripts re-synced from disk. It has its own
 * identity instead of borrowing one document's nudge slot: closing that document, or a
 * nudge already queued for it, would otherwise silently drop the request every other
 * re-synced script depends on.
 */
interface DriftScriptNudge {
    /** Re-synced scripts no request has covered yet, with the sequence number of their latest re-sync. */
    awaiting: Map<string, number>
    sequence: number
    lastResyncAt: number
    /** `openDocumentsGeterr.sends` at the latest re-sync; a request started since then that reached tsserver covered every re-synced script. */
    sendsAtLastResync: number
    timer: ReturnType<typeof setTimeout> | null
    sending: boolean
    attempts: number
}

/**
 * Claude Code syncs a document only from its Edit and Write tools and sends no
 * workspace/didChangeWatchedFiles, so a file rewritten by a shell command, a git
 * checkout or a formatter hook stays stale in the child servers for as long as the
 * client keeps it open. Its files are always saved, which makes the disk the truth.
 * Editors hold unsaved buffers that legitimately differ from disk, so this applies to
 * no other client.
 */
function isDiskAuthoritativeClient(ctx: ProxyContext): boolean {
    return ctx.savedInitParams?.clientInfo?.name === 'Claude Code'
}

/** The file behind an open document, or null when the document is not a real workspace file. */
function driftCheckedFilePath(uri: string): string | null {
    if (!uri.startsWith('file:') || isInternalProbeUri(uri) || !(isVueUri(uri) || isScriptLikeUri(uri)) || isDefinitionMirrorUri(uri)) {
        return null
    }
    return uriToFilePath(uri)
}

/**
 * Compares open documents with their files and re-syncs the child servers to the disk
 * content of any that drifted. Runs synchronously before a request is served and when
 * the client syncs a document, costing one stat per open document and a read only for
 * a file whose stat changed since it was last verified.
 *
 * `firstUri` is checked before the rest (the document a request is about).
 * `authoritativeUri` is skipped: the client is delivering that document's content in
 * the notification being handled.
 */
export function resyncDriftedDocuments(ctx: ProxyContext, options: { firstUri?: string | null; authoritativeUri?: string | null } = {}): void {
    if (!isDiskAuthoritativeClient(ctx)) {
        return
    }

    const first = options.firstUri ? ctx.documentStore.get(options.firstUri) : undefined
    const authoritative = options.authoritativeUri ? ctx.documentStore.get(options.authoritativeUri) : undefined
    const requested: DriftCandidate[] = []
    const others: DriftCandidate[] = []
    for (const [uri, doc] of ctx.documentStore.getAll()) {
        if (doc === authoritative) {
            continue
        }
        const filePath = driftCheckedFilePath(uri)
        if (filePath !== null) {
            ;(doc === first ? requested : others).push({ uri, doc, filePath })
        }
    }

    const resyncedScripts: ResyncedDocument[] = []
    for (const candidate of selectDocumentsToCheck(ctx, requested, others)) {
        const resynced = checkDocumentAgainstDisk(ctx, candidate)
        if (resynced !== null && !isVueUri(resynced.uri)) {
            resyncedScripts.push(resynced)
        }
    }
    scheduleScriptNudges(ctx, resyncedScripts)
}

/**
 * Everything when it fits in one check. Otherwise the requested document plus the
 * documents checked longest ago, so each one gets its turn whichever document the
 * next request happens to be about.
 */
function selectDocumentsToCheck(ctx: ProxyContext, requested: DriftCandidate[], others: DriftCandidate[]): DriftCandidate[] {
    const budget = MAX_DRIFT_STATS_PER_CHECK - requested.length
    if (others.length <= budget) {
        checkHistories.delete(ctx)
        return [...requested, ...others]
    }

    const history = checkHistories.get(ctx) ?? { check: 0, byUri: new Map<string, number>() }
    checkHistories.set(ctx, history)
    history.check += 1
    const selected = [...requested, ...takeLeastRecentlyChecked(others, (candidate) => history.byUri.get(candidate.uri), budget)]

    const open = new Set([...requested, ...others].map((candidate) => candidate.uri))
    for (const uri of history.byUri.keys()) {
        if (!open.has(uri)) {
            history.byUri.delete(uri)
        }
    }
    for (const candidate of selected) {
        history.byUri.set(candidate.uri, history.check)
    }
    logger.debug('proxy', `disk drift check covers ${selected.length} of ${open.size} documents; the ones checked longest ago go first`)
    return selected
}

function checkDocumentAgainstDisk(ctx: ProxyContext, { uri, doc, filePath }: DriftCandidate): ResyncedDocument | null {
    let stamp: DiskStamp
    let bytes: Buffer
    try {
        const stat = fs.statSync(filePath, { throwIfNoEntry: false })
        // A missing file is not drift: the document stays as the client last sent it.
        if (stat === undefined || !stat.isFile()) {
            return null
        }
        stamp = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size }
        if (isSameDiskStamp(doc.diskStamp, stamp) || stat.size > MAX_SELF_HEAL_DOCUMENT_BYTES) {
            return null
        }
        // Stat before read: a write landing in between leaves a stamp older than the
        // text, which the next check corrects. The reverse order could miss a change.
        bytes = fs.readFileSync(filePath)
    } catch {
        return null
    }

    if (bytes.length === 0 && doc.content.length > 0) {
        // Possibly caught between a writer's truncate and its write. The document
        // stays unverified, so every check looks again; the empty content is taken
        // as real only once the file has kept this stat for the settle interval.
        const sighting = emptySightings.get(doc)
        const now = Date.now()
        if (sighting === undefined || !isSameDiskStamp(sighting.stamp, stamp)) {
            emptySightings.set(doc, { stamp, firstSeenAt: now })
            logger.debug('proxy', `disk drift ${uri} — file is empty, possibly mid-write; not re-syncing unless it stays empty`)
            return null
        }
        if (now - sighting.firstSeenAt < EMPTY_FILE_SETTLE_MS) {
            return null
        }
    }
    emptySightings.delete(doc)

    const diskText = decodeDiskText(bytes)
    if (isSameDocumentText(doc.content, diskText)) {
        ctx.documentStore.markVerified(uri, stamp)
        return null
    }
    return resyncDocumentFromDisk(ctx, uri, doc, diskText, stamp)
}

function resyncDocumentFromDisk(ctx: ProxyContext, uri: string, doc: DocumentInfo, diskText: string, stamp: DiskStamp): ResyncedDocument | null {
    const previousContent = doc.content
    const downstreamVersion = ctx.documentStore.resyncFromDisk(uri, diskText, stamp)
    if (downstreamVersion === undefined) {
        return null
    }
    invalidateWorkspaceCachesForUri(ctx, uri)
    // Stored diagnostics describe the content that was just replaced.
    ctx.diagnosticsStore.remove(uri)
    logger.info(
        'proxy',
        `disk drift ${uri} — file changed on disk without a client notification; re-synced child servers (client v${doc.version}, downstream v${downstreamVersion})`
    )

    // vtsls mishandles rangeless full-document changes, so replace the old extent explicitly.
    const changeParams = {
        textDocument: { uri, version: downstreamVersion },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: computeDocumentEnd(previousContent) }, text: diskText }]
    }
    safeSendNotification(ctx.currentVtsls, 'textDocument/didChange', changeParams)
    if (isVueUri(uri)) {
        sendVueLsNotification(ctx, 'textDocument/didChange', changeParams)
        // Skipped when the script request of the same pass goes out first: it lists
        // every open document.
        scheduleVueDiagnosticsNudge(ctx, uri)
    }
    return { uri }
}

/**
 * What a client edit of each script would schedule, coalesced for one check: a client
 * edit asks tsserver about every open document, so one such request serves all the
 * scripts re-synced together.
 */
function scheduleScriptNudges(ctx: ProxyContext, resyncedScripts: ResyncedDocument[]): void {
    if (resyncedScripts.length === 0) {
        return
    }
    requestScriptDiagnosticsAfterResync(
        ctx,
        resyncedScripts.map(({ uri }) => uri)
    )
}

/**
 * Owes each of these scripts a diagnostics request sent after its re-sync. Apart from
 * that request, the debt ends only when the script is closed or vtsls has published
 * for every open document since. A request the background queue drops because vtsls
 * is busy (often with the very request that found the drift) is tried again, up to
 * MAX_DRIFT_SCRIPT_NUDGE_ATTEMPTS times.
 */
function requestScriptDiagnosticsAfterResync(ctx: ProxyContext, uris: string[]): void {
    let nudge = scriptNudges.get(ctx)
    if (nudge === undefined) {
        nudge = { awaiting: new Map(), sequence: 0, lastResyncAt: 0, sendsAtLastResync: 0, timer: null, sending: false, attempts: 0 }
        scriptNudges.set(ctx, nudge)
    }
    nudge.sequence += 1
    for (const uri of uris) {
        nudge.awaiting.set(uri, nudge.sequence)
    }
    nudge.lastResyncAt = Date.now()
    nudge.sendsAtLastResync = ctx.openDocumentsGeterr.sends
    nudge.attempts = 0
    armScriptNudge(ctx, nudge)
}

function armScriptNudge(ctx: ProxyContext, nudge: DriftScriptNudge): void {
    // While a request is waiting in the queue it will cover whatever is awaiting when
    // it is finally sent; sendScriptNudge re-arms for anything re-synced after that.
    if (nudge.timer !== null || nudge.sending) {
        return
    }
    nudge.timer = setTimeout(() => {
        nudge.timer = null
        void sendScriptNudge(ctx, nudge)
    }, SCRIPT_DIAGNOSTIC_NUDGE_DELAY_MS)
}

/** Whether any re-synced script still lacks diagnostics for its new content. */
function isScriptNudgeNeeded(ctx: ProxyContext, nudge: DriftScriptNudge): boolean {
    for (const uri of nudge.awaiting.keys()) {
        if (ctx.shuttingDown || ctx.documentStore.get(uri) === undefined) {
            nudge.awaiting.delete(uri)
        }
    }
    if (nudge.awaiting.size === 0) {
        return false
    }
    if (ctx.openDocumentsGeterr.coveredThrough > nudge.sendsAtLastResync) {
        // The nudge of a client edit, or of a .vue document re-synced in the same
        // pass, went out first; it lists every open document.
        logger.debug('proxy', `${SCRIPT_NUDGE_REASON} skipped reason=covered-by-later-request awaiting=${nudge.awaiting.size}`)
        nudge.awaiting.clear()
        return false
    }
    if (areDiagnosticsFresh(ctx, collectOpenDiagnosticDocumentUris(ctx), nudge.lastResyncAt)) {
        logger.debug('proxy', `${SCRIPT_NUDGE_REASON} skipped reason=fresh-vtsls-diagnostics awaiting=${nudge.awaiting.size}`)
        nudge.awaiting.clear()
        return false
    }
    return true
}

async function sendScriptNudge(ctx: ProxyContext, nudge: DriftScriptNudge): Promise<void> {
    if (!isScriptNudgeNeeded(ctx, nudge)) {
        return
    }

    // `coveredSequence` stays null when the queue drops the command without running it.
    const outcome: { coveredSequence: number | null } = { coveredSequence: null }
    nudge.sending = true
    try {
        await enqueueVtslsBackgroundCommand(ctx, SCRIPT_NUDGE_REASON, async () => {
            // Decided again now that vtsls is idle: the wait can be seconds long.
            outcome.coveredSequence = nudge.sequence
            if (!isScriptNudgeNeeded(ctx, nudge)) {
                return
            }
            // The scripts re-synced most recently first.
            await sendOpenDocumentsGeterr(ctx, SCRIPT_NUDGE_REASON, [...nudge.awaiting.keys()].reverse())
        })
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn('proxy', `${SCRIPT_NUDGE_REASON} ERROR: ${msg}`)
    } finally {
        nudge.sending = false
    }

    const { coveredSequence } = outcome
    if (coveredSequence === null) {
        nudge.attempts += 1
        if (nudge.attempts >= MAX_DRIFT_SCRIPT_NUDGE_ATTEMPTS) {
            logger.debug('proxy', `${SCRIPT_NUDGE_REASON} giving up after ${nudge.attempts} attempts reason=vtsls-busy awaiting=${nudge.awaiting.size}`)
            nudge.awaiting.clear()
            return
        }
    } else {
        // Anything re-synced while the request was being sent still needs one of its own.
        for (const [uri, sequence] of nudge.awaiting) {
            if (sequence <= coveredSequence) {
                nudge.awaiting.delete(uri)
            }
        }
        nudge.attempts = 0
    }
    if (nudge.awaiting.size > 0) {
        armScriptNudge(ctx, nudge)
    }
}
