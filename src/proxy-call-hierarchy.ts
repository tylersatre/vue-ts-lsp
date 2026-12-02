import type { Position, Range } from 'vscode-languageserver-protocol'
import type { ProxyContext } from './proxy-context.js'
import { ChildServerLostError, type CallHierarchyItemLike } from './proxy-types.js'
import {
    isVueUri,
    isLocation,
    isCallHierarchyItem,
    isIncomingCallLike,
    basenameFromUri,
    languageIdForUri,
    buildSyntheticItem,
    itemKey,
    mergeIncomingCallResults
} from './proxy-utils.js'
import { openTemporaryVtslsDocument, sendDownstreamRequest, summarizeResultCount } from './proxy-communication.js'
import { getDocumentText } from './proxy-workspace.js'
import { requestWithReferenceFallback } from './proxy-references.js'
import { extractRequestPosition } from './helpers/identifiers.js'
import { requestDocumentSymbols } from './proxy-symbols.js'
import { extractIdentifierAtPosition } from './helpers/identifiers.js'
import { isInternalProbeUri } from './helpers/probes.js'
import { normalizeDefinitionResult, preferDefinitionResult } from './helpers/definitions.js'
import { findBestSymbolAtPosition, findSymbolByName, findScriptSymbolByName } from './helpers/symbols.js'
import { extractVueOutgoingCalls } from './helpers/vue-template.js'
import { createImportExportPositionTest } from './helpers/imports.js'
import { normalizeUriIdentity } from './helpers/uri.js'
import { RequestDeadlineExceededError, type RequestDeadline } from './helpers/request-deadline.js'
import * as logger from './logger.js'

export function toCallHierarchyItem(symbol: {
    uri: string
    name: string
    kind: number
    range: Range
    selectionRange: Range
    detail?: string
}): CallHierarchyItemLike {
    return {
        uri: symbol.uri,
        name: symbol.name,
        kind: symbol.kind,
        range: symbol.range,
        selectionRange: symbol.selectionRange,
        detail: symbol.detail ?? ''
    }
}

export async function requestWithPrepareCallHierarchyFallback(
    ctx: ProxyContext,
    params: unknown,
    target: 'vtsls' | 'vue_ls',
    requestUri: string | null,
    deadline: RequestDeadline
): Promise<unknown> {
    const initialResult = await sendDownstreamRequest(ctx, target, 'textDocument/prepareCallHierarchy', params, { deadline })
    if (target !== 'vtsls' || requestUri === null || !isVueUri(requestUri) || summarizeResultCount(initialResult) > 0) {
        return initialResult
    }

    const position = extractRequestPosition(params)
    if (position === null) {
        return initialResult
    }

    const requestText = getDocumentText(ctx, requestUri)
    const symbolName = requestText === null ? null : extractIdentifierAtPosition(requestText, position)
    const definitionResult = normalizeDefinitionResult(await sendDownstreamRequest(ctx, 'vtsls', 'textDocument/definition', params, { deadline }))
    const preferredDefinition = preferDefinitionResult(requestUri, definitionResult, ctx.savedInitParams?.rootUri ?? null)
    const locations = (Array.isArray(preferredDefinition) ? preferredDefinition : [preferredDefinition])
        .filter(isLocation)
        .filter((location) => !isInternalProbeUri(location.uri))

    for (const location of locations) {
        const targetText = getDocumentText(ctx, location.uri)
        let symbols: unknown = null
        try {
            symbols = await requestDocumentSymbols(ctx, location.uri, deadline)
        } catch (err: unknown) {
            // With vue_ls lost there are no symbols to be had for a .vue target; that
            // is "nothing here", so the remaining targets still get their turn.
            if (!(err instanceof ChildServerLostError)) {
                throw err
            }
            logger.debug('proxy', `textDocument/prepareCallHierarchy fallback symbols uri=${location.uri} unavailable: ${err.message}`)
        }
        const symbol =
            (symbolName === null || targetText === null ? null : findScriptSymbolByName(targetText, symbolName, location.uri)) ??
            (symbolName === null ? null : findSymbolByName(symbols, symbolName, location.uri)) ??
            findBestSymbolAtPosition(symbols, location.range.start, location.uri)
        if (symbol === null) {
            continue
        }

        // Checked before the target is opened: nothing is sent for it after the deadline.
        deadline.throwIfExpired()
        const releaseTarget =
            targetText === null
                ? null
                : openTemporaryVtslsDocument(ctx, symbol.uri, languageIdForUri(symbol.uri), targetText, 'textDocument/prepareCallHierarchy fallback')

        try {
            const prepared = await sendDownstreamRequest(
                ctx,
                'vtsls',
                'textDocument/prepareCallHierarchy',
                {
                    textDocument: { uri: symbol.uri },
                    position: symbol.selectionRange.start
                },
                { deadline }
            )
            if (summarizeResultCount(prepared) > 0) {
                logger.debug(
                    'proxy',
                    `textDocument/prepareCallHierarchy fallback uri=${requestUri} symbol=${symbol.name} target=${symbol.uri}:${symbol.selectionRange.start.line}:${symbol.selectionRange.start.character} result=${summarizeResultCount(prepared)}`
                )
                return prepared
            }
        } finally {
            releaseTarget?.()
        }

        const synthetic = toCallHierarchyItem(symbol)
        logger.debug(
            'proxy',
            `textDocument/prepareCallHierarchy fallback uri=${requestUri} symbol=${symbol.name} target=${symbol.uri}:${symbol.selectionRange.start.line}:${symbol.selectionRange.start.character} result=synthetic`
        )
        return [synthetic]
    }

    logger.debug('proxy', `textDocument/prepareCallHierarchy fallback uri=${requestUri} symbol=${symbolName ?? '-'} result=0`)
    return initialResult
}

function comparePositions(a: Position, b: Position): number {
    return a.line !== b.line ? a.line - b.line : a.character - b.character
}

function rangesOverlap(a: Range, b: Range): boolean {
    return comparePositions(a.start, b.end) <= 0 && comparePositions(b.start, a.end) <= 0
}

/** The call ranges vtsls already reported, by file. */
function knownCallRanges(initialResult: unknown): Map<string, Range[]> {
    const known = new Map<string, Range[]>()
    if (!Array.isArray(initialResult)) {
        return known
    }
    for (const call of initialResult) {
        if (!isIncomingCallLike(call)) {
            continue
        }
        const identity = normalizeUriIdentity(call.from.uri)
        known.set(identity, [...(known.get(identity) ?? []), ...call.fromRanges])
    }
    return known
}

/**
 * Incoming calls built from references, for the callers tsserver cannot see (functions
 * declared in .vue files, store methods called from templates). A reference is left out
 * when it is not a call — it sits in an import or re-export declaration — or when vtsls
 * already reported a call at that range (`initialResult`): vtsls names the caller itself,
 * where this fallback can only name the enclosing document symbol or the file.
 */
export async function buildIncomingCallFallback(ctx: ProxyContext, params: unknown, initialResult: unknown, deadline: RequestDeadline): Promise<unknown[]> {
    if (params === null || typeof params !== 'object' || !('item' in params) || !isCallHierarchyItem((params as { item: unknown }).item)) {
        return []
    }

    const item = (params as { item: CallHierarchyItemLike }).item
    const references = await requestWithReferenceFallback(
        ctx,
        {
            textDocument: { uri: item.uri },
            position: item.selectionRange.start,
            context: { includeDeclaration: false }
        },
        'vtsls',
        item.uri,
        deadline
    )
    // With no callers from vtsls, same-file references are the only way to find callers of a
    // function declared in a .vue file.
    const includeSameFileReferences = summarizeResultCount(initialResult) === 0
    const known = knownCallRanges(initialResult)
    // Parsed once per file: a much-used helper can have thousands of references.
    const importExportTests = new Map<string, ((position: Position) => boolean) | null>()
    const importExportTest = (uri: string): ((position: Position) => boolean) | null => {
        const identity = normalizeUriIdentity(uri)
        if (!importExportTests.has(identity)) {
            const text = getDocumentText(ctx, uri)
            importExportTests.set(identity, text === null ? null : createImportExportPositionTest(text, isVueUri(uri) ? 'vue' : 'file'))
        }
        return importExportTests.get(identity) ?? null
    }
    const locations = (Array.isArray(references) ? references.filter(isLocation).filter((location) => !isInternalProbeUri(location.uri)) : [])
        .filter((location) => includeSameFileReferences || location.uri !== item.uri)
        .filter((location) => !(known.get(normalizeUriIdentity(location.uri)) ?? []).some((range) => rangesOverlap(range, location.range)))
        .filter((location) => {
            const isImportOrExport = importExportTest(location.uri)
            return isImportOrExport === null || !isImportOrExport(location.range.start)
        })
    const grouped = new Map<string, { from: CallHierarchyItemLike; fromRanges: Range[] }>()
    // One documentSymbol request per file, however many references it holds. A file
    // whose symbols could not be fetched is not asked again: its references keep the
    // file-level item.
    const symbolsByUri = new Map<string, unknown>()

    for (const location of locations) {
        let from = buildSyntheticItem(location.uri, basenameFromUri(location.uri), 2, location.range)

        if (!symbolsByUri.has(location.uri)) {
            let symbols: unknown = null
            try {
                symbols = await requestDocumentSymbols(ctx, location.uri, deadline)
            } catch (err: unknown) {
                if (err instanceof RequestDeadlineExceededError) {
                    throw err
                }
                const msg = err instanceof Error ? err.message : String(err)
                logger.debug('proxy', `callHierarchy/incomingCalls fallback symbols uri=${location.uri} ERROR: ${msg}`)
            }
            symbolsByUri.set(location.uri, symbols)
        }
        const match = findBestSymbolAtPosition(symbolsByUri.get(location.uri), location.range.start, location.uri)
        if (match !== null) {
            from = toCallHierarchyItem(match)
        }

        const key = itemKey(from)
        const existing = grouped.get(key) ?? { from, fromRanges: [] }
        existing.fromRanges.push(location.range)
        grouped.set(key, existing)
    }

    logger.debug('proxy', `callHierarchy/incomingCalls fallback uri=${item.uri} references=${locations.length} calls=${grouped.size}`)
    return Array.from(grouped.values())
}

export async function buildOutgoingCallFallback(ctx: ProxyContext, params: unknown, deadline: RequestDeadline): Promise<unknown[]> {
    if (params === null || typeof params !== 'object' || !('item' in params) || !isCallHierarchyItem((params as { item: unknown }).item)) {
        return []
    }

    const item = (params as { item: CallHierarchyItemLike }).item
    const text = getDocumentText(ctx, item.uri)
    if (text === null) {
        return []
    }

    const calls = extractVueOutgoingCalls(text, item.selectionRange.start)
    if (calls.length === 0) {
        logger.debug('proxy', `callHierarchy/outgoingCalls fallback uri=${item.uri} calls=0 reason=no-script-calls`)
        return []
    }

    let symbols: unknown = null
    try {
        symbols = await requestDocumentSymbols(ctx, item.uri, deadline)
    } catch (err: unknown) {
        if (err instanceof RequestDeadlineExceededError) {
            throw err
        }
        const msg = err instanceof Error ? err.message : String(err)
        logger.debug('proxy', `callHierarchy/outgoingCalls fallback symbols uri=${item.uri} ERROR: ${msg}`)
    }

    const grouped = new Map<string, { to: CallHierarchyItemLike; fromRanges: Range[] }>()
    for (const call of calls) {
        const symbol = symbols === null ? null : findSymbolByName(symbols, call.name, item.uri)
        const to = symbol !== null ? toCallHierarchyItem(symbol) : buildSyntheticItem(item.uri, call.name, 12, call.range)
        const key = itemKey(to)
        const existing = grouped.get(key) ?? { to, fromRanges: [] }
        existing.fromRanges.push(call.range)
        grouped.set(key, existing)
    }

    logger.debug('proxy', `callHierarchy/outgoingCalls fallback uri=${item.uri} calls=${grouped.size} targets=${calls.map((call) => call.name).join(',')}`)
    return Array.from(grouped.values())
}

export async function requestWithCallHierarchyFallback(
    ctx: ProxyContext,
    method: 'callHierarchy/incomingCalls' | 'callHierarchy/outgoingCalls',
    params: unknown,
    target: 'vtsls' | 'vue_ls',
    requestUri: string | null,
    deadline: RequestDeadline
): Promise<unknown> {
    const initialResult = await sendDownstreamRequest(ctx, target, method, params, { deadline })
    if (target !== 'vtsls' || requestUri === null) {
        return initialResult
    }

    if (method === 'callHierarchy/incomingCalls') {
        const fallback = await buildIncomingCallFallback(ctx, params, initialResult, deadline)
        return fallback.length > 0 ? mergeIncomingCallResults(initialResult, fallback) : initialResult
    }

    if (!isVueUri(requestUri) || summarizeResultCount(initialResult) > 0) {
        return initialResult
    }

    const fallback = await buildOutgoingCallFallback(ctx, params, deadline)
    return fallback.length > 0 ? fallback : initialResult
}
