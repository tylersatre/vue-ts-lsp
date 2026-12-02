import fs from 'node:fs'
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node'
import { LSPErrorCodes } from 'vscode-languageserver-protocol'
import type { ProxyContext } from './proxy-context.js'
import { MAX_SELF_HEAL_DOCUMENT_BYTES, type ContentChange } from './proxy-types.js'
import { computeDocumentEnd } from './documents.js'
import {
    isVueUri,
    isScriptLikeUri,
    languageIdForUri,
    summarizePayload,
    buildVtslsSettings,
    buildVueLsSettings,
    patchFullDocReplacements,
    uriToFilePath
} from './proxy-utils.js'
import {
    sendDownstreamRequest,
    safeSendNotification,
    sendVueLsNotification,
    takeOverTemporaryVtslsDocument,
    buildTsserverRequestCommand,
    logDiagnostics,
    summarizeResultCount,
    summarizeMethodResult,
    maybeLogVueTsWarmup
} from './proxy-communication.js'
import { getDocumentText, invalidateWorkspaceCachesForUri } from './proxy-workspace.js'
import {
    forwardDiagnosticsUpstream,
    resolveDiagnosticsVersion,
    scheduleVueDiagnosticsNudge,
    scheduleScriptDiagnosticsNudge,
    clearDiagnosticNudgesForUri
} from './proxy-diagnostics.js'
import { resyncDriftedDocuments } from './proxy-drift.js'
import { requestWithVueDefinitionRetry, maybePrimeDocument } from './proxy-definitions.js'
import { requestWithVueHoverRetry } from './proxy-hover.js'
import { requestWithReferenceFallback } from './proxy-references.js'
import { requestWithWorkspaceSymbolFallback, buildWorkspaceSymbolParams, rememberPositionContext } from './proxy-symbols.js'
import { requestWithPrepareCallHierarchyFallback, requestWithCallHierarchyFallback } from './proxy-call-hierarchy.js'
import { extractRequestUri } from './helpers/identifiers.js'
import { isInternalProbeUri } from './helpers/probes.js'
import { decodeDiskText, type DiskStamp } from './helpers/disk-drift.js'
import { isDefinitionMirrorUri } from './definition-mirrors.js'
import { normalizeDocumentSymbolKinds } from './helpers/symbols.js'
import { extractTsserverRequestId, parseTsserverRequest, summarizeBridgeResponseBody } from './helpers/tsserver.js'
import { routeRequest } from './router.js'
import { diagnosticKey, type Diagnostic } from './diagnostics.js'
import { RequestDeadline, RequestDeadlineExceededError } from './helpers/request-deadline.js'
import * as logger from './logger.js'

function setupDownstreamHandlers(ctx: ProxyContext, conn: MessageConnection, server: 'vtsls' | 'vue_ls'): void {
    conn.onNotification('textDocument/publishDiagnostics', (params: unknown) => {
        const p = params as { uri: string; diagnostics: Diagnostic[]; version?: unknown }
        const activeDiagnosticsConnection = server === 'vtsls' ? ctx.vtslsDiagnosticsConnection : ctx.vueLsDiagnosticsConnection
        if (conn !== activeDiagnosticsConnection) {
            logger.debug('proxy', `publishDiagnostics ignored stale ${server} connection uri=${p.uri} count=${p.diagnostics.length}`)
            return
        }
        if (isInternalProbeUri(p.uri)) {
            logger.debug('proxy', `publishDiagnostics ignored internal probe uri=${p.uri} count=${p.diagnostics.length}`)
            return
        }
        const openDocument = ctx.documentStore.get(p.uri)
        let reportedVersion = p.version
        if (typeof p.version === 'number' && openDocument?.downstreamVersion !== undefined) {
            // The proxy re-synced this document from disk, so the child servers' version
            // numbers have run ahead of the client's. Only a publish for the latest
            // version sent downstream describes the current content, and the client
            // must be told its own version for that content, never the child's.
            if (p.version !== openDocument.downstreamVersion) {
                logger.debug(
                    'proxy',
                    `publishDiagnostics ignored stale ${server} downstream version=${p.version} current=${openDocument.downstreamVersion} uri=${p.uri}`
                )
                return
            }
            reportedVersion = openDocument.version
        }
        const version = resolveDiagnosticsVersion(ctx, p.uri, reportedVersion)
        const openVersion = openDocument?.version
        const currentVersion = openVersion ?? ctx.diagnosticsStore.getVersion(p.uri)
        if (version !== undefined && currentVersion !== undefined && (openVersion !== undefined ? version !== openVersion : version < currentVersion)) {
            logger.debug('proxy', `publishDiagnostics ignored stale ${server} version=${version} current=${currentVersion} uri=${p.uri}`)
            return
        }
        if (server === 'vtsls') {
            ctx.lastVtslsDiagnosticsAt.set(p.uri, Date.now())
        }
        if (isVueUri(p.uri)) {
            const merged = ctx.diagnosticsStore.update(p.uri, server, p.diagnostics, version)
            logDiagnostics(server, p.uri, p.diagnostics.length, merged.length)
            forwardDiagnosticsUpstream(ctx, p.uri, merged, version)
        } else {
            logDiagnostics(server, p.uri, p.diagnostics.length)
            forwardDiagnosticsUpstream(ctx, p.uri, p.diagnostics, version)
        }
    })
    conn.onNotification('window/logMessage', (params: unknown) => {
        const p = params as { type: number; message: string }
        logger.debug(server, p.message)
        safeSendNotification(ctx.upstream, 'window/logMessage', {
            type: p.type,
            message: `[${server}] ${p.message}`
        })
    })
    setupConfigHandler(ctx, conn, server)
}

export function setupVtslsHandlers(ctx: ProxyContext, conn: MessageConnection): void {
    setupDownstreamHandlers(ctx, conn, 'vtsls')
}

export function setupVueLsHandlers(ctx: ProxyContext, conn: MessageConnection): void {
    setupDownstreamHandlers(ctx, conn, 'vue_ls')
}

export function setupConfigHandler(ctx: ProxyContext, conn: MessageConnection, serverName: string): void {
    conn.onRequest('workspace/configuration', (params: unknown) => {
        const p = params as { items: Array<{ section?: string }> }
        logger.debug('proxy', `workspace/configuration from ${serverName}: ${JSON.stringify(p.items)}`)
        const settings = serverName === 'vtsls' ? buildVtslsSettings(ctx.savedVueTypescriptPluginLocation!, ctx.savedWorkspaceTsdk) : buildVueLsSettings()
        return p.items.map((item) => {
            if (!item.section) return settings
            const parts = item.section.split('.')
            let value: unknown = settings
            for (const part of parts) {
                if (value !== null && typeof value === 'object' && part in value) {
                    value = (value as Record<string, unknown>)[part]
                } else {
                    value = undefined
                    break
                }
            }
            return value ?? null
        })
    })
}

export function setupTsserverRequestHandler(ctx: ProxyContext, conn: MessageConnection): void {
    const sendTsserverResponse = (id: number, body: unknown): void => {
        safeSendNotification(conn, 'tsserver/response', [id, body], `tsserver/response #${id}`)
    }

    conn.onNotification('tsserver/request', (params: unknown) => {
        const parsed = parseTsserverRequest(params)
        if (parsed === null) {
            logger.warn('proxy', `tsserver/request invalid payload: ${summarizePayload(params)}`)
            const id = extractTsserverRequestId(params)
            if (id !== null) {
                sendTsserverResponse(id, null)
            }
            return
        }

        const { id, command, args, shape } = parsed
        const startedAt = Date.now()
        logger.debug('proxy', `tsserver/request #${id} ${command} shape=${shape} args=${summarizePayload(args)}`)
        sendDownstreamRequest(ctx, 'vtsls', 'workspace/executeCommand', buildTsserverRequestCommand(command, args))
            .then((response: unknown) => {
                const body =
                    response !== null && response !== undefined && typeof response === 'object' && 'body' in response
                        ? (response as { body: unknown }).body
                        : null
                logger.debug('proxy', `tsserver/response #${id} ${command} ${Date.now() - startedAt}ms body=${summarizeBridgeResponseBody(body)}`)
                sendTsserverResponse(id, body)
            })
            .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err)
                logger.warn('proxy', `tsserver/request #${id} ${command} ERROR: ${msg}`)
                sendTsserverResponse(id, null)
            })
    })
}

/** Sends didOpen to the servers responsible for the document and records it in the store. */
export function openDocumentOnServers(ctx: ProxyContext, uri: string, languageId: string, version: number, text: string): void {
    ctx.diagnosticsStore.remove(uri)
    ctx.documentStore.open(uri, languageId, version, text)
    invalidateWorkspaceCachesForUri(ctx, uri)
    const params = { textDocument: { uri, languageId, version: ctx.documentStore.getDownstreamVersion(uri) ?? version, text } }
    takeOverTemporaryVtslsDocument(ctx, uri)
    safeSendNotification(ctx.currentVtsls, 'textDocument/didOpen', params)
    if (isVueUri(uri)) {
        sendVueLsNotification(ctx, 'textDocument/didOpen', params)
        scheduleVueDiagnosticsNudge(ctx, uri)
    }
    maybePrimeDocument(ctx, uri)
}

/** Claude Code sends a single rangeless full-document change; anything else is not healable. */
function extractFullTextChange(changes: ContentChange[]): string | null {
    if (changes.length === 0) {
        return null
    }
    const last = changes[changes.length - 1]!
    return last.range === undefined ? last.text : null
}

/**
 * Defense in depth for a request that names a document the child servers have never
 * seen. Claude Code as audited at 2.1.226 did not replay didOpen after it restarted a
 * crashed LSP server — its open-file map survived the restart. 2.1.311 purges that map
 * and re-opens documents with didOpen as they are touched, but an edit made while the
 * server is still starting can still lose its sync. Recover by opening the document
 * from disk (the client saves after every edit, so disk content is current).
 */
export function ensureRequestDocumentOpen(ctx: ProxyContext, uri: string | null): void {
    if (uri === null || ctx.documentStore.get(uri) !== undefined) {
        return
    }
    if (isInternalProbeUri(uri) || isDefinitionMirrorUri(uri) || !(isVueUri(uri) || isScriptLikeUri(uri))) {
        return
    }
    const filePath = uriToFilePath(uri)
    if (filePath === null) {
        return
    }

    let text: string
    let diskStamp: DiskStamp
    try {
        const stat = fs.statSync(filePath)
        if (!stat.isFile() || stat.size > MAX_SELF_HEAL_DOCUMENT_BYTES) {
            return
        }
        diskStamp = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size }
        // The same decoding as the drift check, so the two never disagree about a file.
        text = decodeDiskText(fs.readFileSync(filePath))
    } catch {
        return
    }

    logger.warn('proxy', `request for a document the client has not opened: ${uri} — opened from disk`)
    openDocumentOnServers(ctx, uri, languageIdForUri(uri), 1, text)
    // The content was just read from this file, so the drift check need not read it again.
    ctx.documentStore.markVerified(uri, diskStamp)
}

export function setupDocumentLifecycleHandlers(ctx: ProxyContext): void {
    ctx.upstream.onNotification('textDocument/didOpen', (params: unknown) => {
        const didOpenParams = params as {
            textDocument: {
                uri: string
                languageId: string
                version: number
                text: string
            }
        }
        const { uri, languageId, version, text } = didOpenParams.textDocument
        resyncDriftedDocuments(ctx, { authoritativeUri: uri })
        // Opening (or re-syncing) starts a fresh content snapshot, possibly with reset versions.
        ctx.diagnosticsStore.remove(uri)
        invalidateWorkspaceCachesForUri(ctx, uri)

        const existing = ctx.documentStore.get(uri)
        if (existing !== undefined) {
            // The child servers already have this document open; a second didOpen is a
            // protocol violation. Re-sync content as a full-document replacement instead,
            // re-using the incoming version so numbering realigns with the client. (Only a
            // document the proxy re-synced from disk is renumbered, to stay past the
            // versions the child servers have already seen.)
            logger.warn('proxy', `textDocument/didOpen ${uri} for already-open document — forwarding as full-document didChange`)
            const protocolUri = ctx.documentStore.getProtocolUri(uri) ?? uri
            const previousEnd = computeDocumentEnd(existing.content)
            ctx.documentStore.open(uri, languageId, version, text)
            const changeParams = {
                textDocument: { uri: protocolUri, version: ctx.documentStore.getDownstreamVersion(uri) ?? version },
                contentChanges: [
                    {
                        range: { start: { line: 0, character: 0 }, end: previousEnd },
                        text
                    }
                ]
            }
            safeSendNotification(ctx.currentVtsls, 'textDocument/didChange', changeParams)
            if (isVueUri(uri)) {
                sendVueLsNotification(ctx, 'textDocument/didChange', changeParams)
                scheduleVueDiagnosticsNudge(ctx, protocolUri)
            } else if (isScriptLikeUri(uri)) {
                scheduleScriptDiagnosticsNudge(ctx, protocolUri)
            }
            return
        }

        ctx.documentStore.open(uri, languageId, version, text)
        const target = isVueUri(uri) ? 'vtsls+vue_ls' : 'vtsls'
        logger.info('proxy', `textDocument/didOpen ${uri} → ${target}`)
        logger.debug('proxy', `textDocument/didOpen payload: ${summarizePayload(params)}`)
        let forwardedParams = params
        const downstreamVersion = ctx.documentStore.getDownstreamVersion(uri) ?? version
        if (downstreamVersion !== version) {
            // Closed after a re-sync from disk, and opened again under a version the child
            // servers have already used for it: they get one above that instead.
            forwardedParams = { textDocument: { ...didOpenParams.textDocument, version: downstreamVersion } }
            logger.debug('proxy', `textDocument/didOpen ${uri} v${version}: sent downstream as v${downstreamVersion}`)
        }
        takeOverTemporaryVtslsDocument(ctx, uri)
        safeSendNotification(ctx.currentVtsls, 'textDocument/didOpen', forwardedParams)
        if (isVueUri(uri)) {
            sendVueLsNotification(ctx, 'textDocument/didOpen', forwardedParams)
            scheduleVueDiagnosticsNudge(ctx, uri)
        } else if (isScriptLikeUri(uri)) {
            // Claude Code's first edit of a file it has not opened arrives as this bare
            // didOpen carrying the edited text — no didChange or didSave follows. vtsls
            // asks tsserver for diagnostics of its open documents by itself, but tsserver
            // runs one geterr at a time and drops that request when another arrives, so
            // ask for this file and the open documents explicitly.
            scheduleScriptDiagnosticsNudge(ctx, uri)
        }
        maybePrimeDocument(ctx, uri)
    })

    ctx.upstream.onNotification('textDocument/didChange', (params: unknown) => {
        const didChangeParams = params as {
            textDocument: { uri: string; version: number }
            contentChanges: ContentChange[]
        }
        const { uri, version } = didChangeParams.textDocument
        resyncDriftedDocuments(ctx, { authoritativeUri: uri })
        invalidateWorkspaceCachesForUri(ctx, uri)
        const documentBeforeChange = ctx.documentStore.get(uri)
        const protocolUri = ctx.documentStore.getProtocolUri(uri) ?? uri

        if (documentBeforeChange === undefined) {
            const fullText = extractFullTextChange(didChangeParams.contentChanges)
            if (fullText !== null) {
                // Defense in depth: Claude Code as audited at 2.1.226 did not replay didOpen
                // after restarting the proxy, so the first edit after a restart arrived as
                // didChange for a document the child servers never opened (2.1.311 re-opens
                // with didOpen instead). The change carries the full text — open with it.
                logger.warn('proxy', `textDocument/didChange ${uri} v${version} for unopened document — synthesizing didOpen`)
                openDocumentOnServers(ctx, uri, languageIdForUri(uri), version, fullText)
                if (!isVueUri(uri) && isScriptLikeUri(uri)) {
                    scheduleScriptDiagnosticsNudge(ctx, uri)
                }
                return
            }
            logger.warn('proxy', `textDocument/didChange ${uri} v${version} for unopened document with ranged changes — forwarding as-is`)
        }

        let forwardedChangeParams: unknown =
            protocolUri === uri
                ? params
                : {
                      textDocument: { ...didChangeParams.textDocument, uri: protocolUri },
                      contentChanges: didChangeParams.contentChanges
                  }
        let forwardedChanges = didChangeParams.contentChanges
        if (documentBeforeChange !== undefined) {
            forwardedChanges = patchFullDocReplacements(didChangeParams.contentChanges, documentBeforeChange.content)
            if (forwardedChanges !== didChangeParams.contentChanges) {
                forwardedChangeParams = {
                    textDocument: { ...didChangeParams.textDocument, uri: protocolUri },
                    contentChanges: forwardedChanges
                }
                logger.debug('proxy', `textDocument/didChange ${uri} v${version}: patched full-doc replacement`)
            }
        }

        ctx.documentStore.change(uri, version, didChangeParams.contentChanges)

        const downstreamVersion = ctx.documentStore.getDownstreamVersion(uri) ?? version
        if (downstreamVersion !== version) {
            // The proxy re-synced this document from disk under a version the client
            // does not know about; the child servers must still see versions increase.
            forwardedChangeParams = {
                textDocument: { ...didChangeParams.textDocument, uri: protocolUri, version: downstreamVersion },
                contentChanges: forwardedChanges
            }
            logger.debug('proxy', `textDocument/didChange ${uri} v${version}: sent downstream as v${downstreamVersion}`)
        }

        logger.debug('proxy', `textDocument/didChange ${uri} v${version}`)
        safeSendNotification(ctx.currentVtsls, 'textDocument/didChange', forwardedChangeParams)
        if (isVueUri(uri)) {
            sendVueLsNotification(ctx, 'textDocument/didChange', forwardedChangeParams)
            scheduleVueDiagnosticsNudge(ctx, protocolUri)
        } else if (isScriptLikeUri(uri)) {
            scheduleScriptDiagnosticsNudge(ctx, protocolUri)
        }
    })

    ctx.upstream.onNotification('textDocument/didClose', (params: unknown) => {
        const didCloseParams = params as { textDocument: { uri: string } }
        const { uri } = didCloseParams.textDocument
        const protocolUri = ctx.documentStore.getProtocolUri(uri) ?? uri
        ctx.documentStore.close(uri)
        invalidateWorkspaceCachesForUri(ctx, uri)
        ctx.diagnosticsStore.remove(uri)
        if (protocolUri !== uri) {
            ctx.diagnosticsStore.remove(protocolUri)
        }
        ctx.lastVtslsDiagnosticsAt.delete(uri)
        ctx.lastVtslsDiagnosticsAt.delete(protocolUri)
        clearDiagnosticNudgesForUri(ctx, uri)
        clearDiagnosticNudgesForUri(ctx, protocolUri)
        const forwardedParams = protocolUri === uri ? params : { textDocument: { uri: protocolUri } }
        safeSendNotification(ctx.currentVtsls, 'textDocument/didClose', forwardedParams)
        if (isVueUri(uri)) {
            sendVueLsNotification(ctx, 'textDocument/didClose', forwardedParams)
        }
    })

    ctx.upstream.onNotification('textDocument/didSave', (params: unknown) => {
        const didSaveParams = params as { textDocument: { uri: string } }
        const { uri } = didSaveParams.textDocument
        resyncDriftedDocuments(ctx, { authoritativeUri: uri })
        // Disk content changed; any cached disk read for this URI is stale.
        invalidateWorkspaceCachesForUri(ctx, uri)
        const protocolUri = ctx.documentStore.getProtocolUri(uri) ?? uri
        const forwardedParams = protocolUri === uri ? params : { ...didSaveParams, textDocument: { ...didSaveParams.textDocument, uri: protocolUri } }
        safeSendNotification(ctx.currentVtsls, 'textDocument/didSave', forwardedParams)
        if (isVueUri(uri)) {
            sendVueLsNotification(ctx, 'textDocument/didSave', forwardedParams)
        }
    })
}

/**
 * Runs the work for one client request under the request deadline. The client gives up
 * on a request after its own timeout (60 s in Claude Code) and never cancels it, so when
 * the deadline passes the request is answered with an error there and then. `run` is not
 * stopped by that: every stage in it that waits on a child server, sleeps, or scans the
 * workspace has to take the deadline and stop when it has passed.
 */
export async function runWithRequestDeadline<T>(ctx: ProxyContext, method: string, run: (deadline: RequestDeadline) => Promise<T>): Promise<T> {
    const deadline = new RequestDeadline(method, ctx.requestDeadlineMs)
    const work = run(deadline)
    try {
        const result = await deadline.race(work)
        // Work that finished late without the timer having had its turn (a busy event
        // loop) may have dropped stages on the way: it is still past the deadline.
        deadline.throwIfExpired()
        return result
    } catch (err: unknown) {
        if (!(err instanceof RequestDeadlineExceededError)) {
            throw err
        }
        const logWorkStopped = (): void => {
            logger.debug('proxy', `${method} abandoned work stopped ${deadline.elapsedMs()}ms after the request started`)
        }
        work.then(logWorkStopped, logWorkStopped)
        throw new ResponseError(
            LSPErrorCodes.RequestFailed,
            `${method} was not answered within ${deadline.budgetMs / 1000} s: the language servers did not respond in time, so vue-ts-lsp gave up on the request`
        )
    } finally {
        deadline.dispose()
    }
}

export function forwardRequest(ctx: ProxyContext, method: string): void {
    ctx.upstream.onRequest(method, async (params: unknown) => {
        const requestUri = extractRequestUri(params)
        resyncDriftedDocuments(ctx, { firstUri: requestUri })
        ensureRequestDocumentOpen(ctx, requestUri)
        rememberPositionContext(ctx, requestUri, params)
        const forwardedParams = method === 'workspace/symbol' ? buildWorkspaceSymbolParams(ctx, params) : params
        const target = routeRequest(method, params)
        const conn = target === 'vtsls' ? ctx.currentVtsls : ctx.currentVueLs
        const startedAt = Date.now()
        maybeLogVueTsWarmup(ctx, method, requestUri, target)
        logger.debug('proxy', `${method} → ${target} uri=${requestUri ?? '-'} payload=${summarizePayload(forwardedParams)}`)
        try {
            let result = await runWithRequestDeadline(ctx, method, (deadline): Promise<unknown> => {
                if (method === 'textDocument/definition') {
                    return requestWithVueDefinitionRetry(ctx, conn, forwardedParams, target, requestUri, deadline)
                } else if (method === 'textDocument/hover') {
                    return requestWithVueHoverRetry(ctx, conn, forwardedParams, target, requestUri, deadline)
                } else if (method === 'textDocument/references') {
                    return requestWithReferenceFallback(ctx, forwardedParams, target, requestUri, deadline)
                } else if (method === 'textDocument/prepareCallHierarchy') {
                    return requestWithPrepareCallHierarchyFallback(ctx, forwardedParams, target, requestUri, deadline)
                } else if (method === 'callHierarchy/incomingCalls' || method === 'callHierarchy/outgoingCalls') {
                    return requestWithCallHierarchyFallback(ctx, method, forwardedParams, target, requestUri, deadline)
                } else if (method === 'workspace/symbol') {
                    return requestWithWorkspaceSymbolFallback(ctx, forwardedParams, deadline)
                }
                return sendDownstreamRequest(ctx, target, method, forwardedParams, { deadline })
            })
            if (method === 'textDocument/documentSymbol' && requestUri !== null) {
                const text = getDocumentText(ctx, requestUri)
                if (text !== null) {
                    result = normalizeDocumentSymbolKinds(requestUri, text, result)
                }
            }
            logger.debug('proxy', `${method} ← ${target} OK ${Date.now() - startedAt}ms ${summarizeMethodResult(ctx, method, requestUri, result)}`)
            if (
                method === 'textDocument/documentSymbol' &&
                target === 'vue_ls' &&
                requestUri !== null &&
                isVueUri(requestUri) &&
                summarizeResultCount(result) === 0
            ) {
                logger.warn('proxy', `textDocument/documentSymbol ${requestUri} via vue_ls returned no symbols`)
            }
            return result
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            logger.warn('proxy', `${method} ← ${target} ERROR ${Date.now() - startedAt}ms uri=${requestUri ?? '-'}: ${msg}`)
            throw err
        }
    })
}

export function setupPullDiagnosticHandler(ctx: ProxyContext): void {
    ctx.upstream.onRequest('textDocument/diagnostic', async (params: unknown) => {
        const uri = extractDiagnosticUri(params)
        resyncDriftedDocuments(ctx, { firstUri: uri })
        if (uri === null || (!isVueUri(uri) && !isScriptLikeUri(uri))) {
            return { kind: 'full', items: [] }
        }
        ensureRequestDocumentOpen(ctx, uri)

        const file = uriToFilePath(uri)
        if (file === null) {
            return { kind: 'full', items: [] }
        }

        const document = ctx.documentStore.get(uri)
        const version = document?.version
        const [syntactic, semantic] = await runWithRequestDeadline(ctx, 'textDocument/diagnostic', (deadline) =>
            Promise.all([
                requestTsserverDiagnostics(ctx, 'syntacticDiagnosticsSync', file, deadline),
                requestTsserverDiagnostics(ctx, 'semanticDiagnosticsSync', file, deadline)
            ])
        )
        if (ctx.documentStore.get(uri) !== document || ctx.documentStore.get(uri)?.version !== version) {
            throw new ResponseError(LSPErrorCodes.ContentModified, 'Document changed while diagnostics were requested')
        }
        const items = dedupeDiagnostics([...syntactic, ...semantic])
        if (isVueUri(uri)) {
            ctx.lastVtslsDiagnosticsAt.set(uri, Date.now())
            // The tsserver sync commands only cover the vtsls side; fold in the latest
            // vue_ls push diagnostics so the pull response matches the merged push view.
            const merged = ctx.diagnosticsStore.update(uri, 'vtsls', items, version)
            return { kind: 'full', items: merged }
        }
        return { kind: 'full', items }
    })
}

function extractDiagnosticUri(params: unknown): string | null {
    if (params === null || typeof params !== 'object' || !('textDocument' in params)) {
        return null
    }
    const textDocument = (params as { textDocument?: unknown }).textDocument
    if (textDocument === null || typeof textDocument !== 'object' || !('uri' in textDocument)) {
        return null
    }
    const uri = (textDocument as { uri?: unknown }).uri
    return typeof uri === 'string' ? uri : null
}

async function requestTsserverDiagnostics(ctx: ProxyContext, command: string, file: string, deadline: RequestDeadline): Promise<Diagnostic[]> {
    try {
        const response = await sendDownstreamRequest(ctx, 'vtsls', 'workspace/executeCommand', buildTsserverRequestCommand(command, { file }), { deadline })
        const body =
            response !== null && response !== undefined && typeof response === 'object' && 'body' in response
                ? (response as { body?: unknown }).body
                : undefined
        if (!Array.isArray(body)) {
            return []
        }
        return body.flatMap((diagnostic) => normalizeTsserverDiagnostic(diagnostic))
    } catch (err: unknown) {
        if (err instanceof RequestDeadlineExceededError) {
            // "No diagnostics" would be a claim about the file; the request just ran out of time.
            throw err
        }
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn('proxy', `textDocument/diagnostic ${command} file=${file} ERROR: ${msg}`)
        return []
    }
}

function normalizeTsserverDiagnostic(value: unknown): Diagnostic[] {
    if (value === null || typeof value !== 'object') {
        return []
    }
    const diagnostic = value as {
        start?: { line?: unknown; offset?: unknown }
        end?: { line?: unknown; offset?: unknown }
        text?: unknown
        messageText?: unknown
        code?: unknown
        category?: unknown
    }
    if (
        typeof diagnostic.start?.line !== 'number' ||
        typeof diagnostic.start.offset !== 'number' ||
        typeof diagnostic.end?.line !== 'number' ||
        typeof diagnostic.end.offset !== 'number'
    ) {
        return []
    }
    const message = diagnosticMessage(diagnostic.text ?? diagnostic.messageText)
    if (message.length === 0) {
        return []
    }
    const result: Diagnostic = {
        range: {
            start: { line: Math.max(0, diagnostic.start.line - 1), character: Math.max(0, diagnostic.start.offset - 1) },
            end: { line: Math.max(0, diagnostic.end.line - 1), character: Math.max(0, diagnostic.end.offset - 1) }
        },
        severity: diagnosticSeverity(diagnostic.category),
        source: 'ts',
        message
    }
    if (typeof diagnostic.code === 'number' || typeof diagnostic.code === 'string') {
        result.code = diagnostic.code
    }
    return [result]
}

function diagnosticMessage(value: unknown): string {
    if (typeof value === 'string') {
        return value.replace(/\s+/g, ' ').trim()
    }
    if (value !== null && typeof value === 'object' && 'messageText' in value) {
        return diagnosticMessage((value as { messageText?: unknown }).messageText)
    }
    return ''
}

function diagnosticSeverity(category: unknown): 1 | 2 | 3 | 4 {
    switch (category) {
        case 'error':
        case 1:
            return 1
        case 'warning':
        case 0:
            return 2
        case 'suggestion':
        case 2:
            return 3
        case 'message':
        case 3:
            return 4
        default:
            return 1
    }
}

function dedupeDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
    const seen = new Set<string>()
    const result: Diagnostic[] = []
    for (const diagnostic of diagnostics) {
        const key = diagnosticKey(diagnostic)
        if (!seen.has(key)) {
            seen.add(key)
            result.push(diagnostic)
        }
    }
    return result
}
