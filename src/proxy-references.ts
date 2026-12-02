import type { Range } from 'vscode-languageserver-protocol'
import type { ProxyContext } from './proxy-context.js'
import type { LspLocation } from './proxy-types.js'
import { isLocation } from './proxy-utils.js'
import { sendDownstreamRequest } from './proxy-communication.js'
import { getWorkspaceRootPath, getDocumentText, WorkspaceScanSlice, forEachWorkspaceSourceFileSliced } from './proxy-workspace.js'
import { isInternalProbeUri } from './helpers/probes.js'
import { findReferenceTargetAtPosition, collectIdentifierReferencesInDocument } from './helpers/references.js'
import { extractRequestPosition } from './helpers/identifiers.js'
import type { RequestDeadline } from './helpers/request-deadline.js'
import * as logger from './logger.js'

function locationKey(location: LspLocation): string {
    return [location.uri, location.range.start.line, location.range.start.character, location.range.end.line, location.range.end.character].join(':')
}

export function normalizeReferenceLocations(result: unknown): LspLocation[] {
    if (!Array.isArray(result)) {
        return []
    }

    const seen = new Set<string>()
    return result
        .filter(isLocation)
        .filter((location) => !isInternalProbeUri(location.uri))
        .filter((location) => {
            const key = locationKey(location)
            if (seen.has(key)) {
                return false
            }
            seen.add(key)
            return true
        })
}

export function isSuspiciousReferenceResult(requestUri: string, targetKind: string, locations: LspLocation[]): boolean {
    if (locations.length === 0) {
        return true
    }

    const uniqueUris = new Set(locations.map((location) => location.uri))
    if ((targetKind === 'type-alias' || targetKind === 'interface' || targetKind === 'enum') && uniqueUris.size === 1 && uniqueUris.has(requestUri)) {
        return true
    }

    if (targetKind === 'component' && uniqueUris.size === 1 && uniqueUris.has(requestUri)) {
        return true
    }

    if ((targetKind === 'method' || targetKind === 'function') && uniqueUris.size === 1 && uniqueUris.has(requestUri)) {
        return true
    }

    return false
}

type ReferenceLocationFilter = (uri: string, location: LspLocation) => boolean

/** Collects the references to `targetName` one document at a time, without duplicates. */
function createReferenceCollector(
    ctx: ProxyContext,
    targetName: string,
    excludeLocation?: ReferenceLocationFilter
): { locations: LspLocation[]; addDocument: (uri: string) => void } {
    const locations: LspLocation[] = []
    const seen = new Set<string>()
    const addDocument = (uri: string): void => {
        const text = getDocumentText(ctx, uri)
        if (text === null) {
            return
        }

        for (const location of collectIdentifierReferencesInDocument(uri, text, targetName)) {
            if (excludeLocation !== undefined && excludeLocation(uri, location)) {
                continue
            }

            const key = locationKey(location)
            if (seen.has(key)) {
                continue
            }
            seen.add(key)
            locations.push(location)
        }
    }

    return { locations, addDocument }
}

/** Leaves the declaration itself out of the fallback unless the request asked for it. */
function excludeDeclarationLocation(requestUri: string, includeDeclaration: boolean, declarationRange: Range | null): ReferenceLocationFilter {
    return (uri, location) => {
        const isDeclaration =
            declarationRange !== null &&
            uri === requestUri &&
            location.range.start.line === declarationRange.start.line &&
            location.range.start.character === declarationRange.start.character &&
            location.range.end.line === declarationRange.end.line &&
            location.range.end.character === declarationRange.end.character
        return !includeDeclaration && isDeclaration
    }
}

/**
 * The references to `targetName` in every workspace source file, in listing order, for a
 * client request: scanned in time slices that leave the event loop free in between.
 * Rejects with the deadline error when the deadline passes; a partial scan is never
 * returned.
 */
export async function buildWorkspaceReferenceFallbackSliced(
    ctx: ProxyContext,
    requestUri: string,
    targetName: string,
    includeDeclaration: boolean,
    declarationRange: Range | null,
    deadline: RequestDeadline
): Promise<LspLocation[]> {
    const workspaceRootPath = getWorkspaceRootPath(ctx)
    if (workspaceRootPath === null) {
        return []
    }

    const collector = createReferenceCollector(ctx, targetName, excludeDeclarationLocation(requestUri, includeDeclaration, declarationRange))
    await forEachWorkspaceSourceFileSliced(
        ctx,
        workspaceRootPath,
        new WorkspaceScanSlice(deadline),
        `textDocument/references fallback scan symbol=${targetName}`,
        collector.addDocument
    )
    return collector.locations
}

export async function requestWithReferenceFallback(
    ctx: ProxyContext,
    params: unknown,
    target: 'vtsls' | 'vue_ls',
    requestUri: string | null,
    deadline: RequestDeadline
): Promise<unknown> {
    const initialResult = await sendDownstreamRequest(ctx, target, 'textDocument/references', params, { deadline })
    if (target !== 'vtsls' || requestUri === null) {
        return initialResult
    }

    const position = extractRequestPosition(params)
    if (position === null) {
        return initialResult
    }

    const text = getDocumentText(ctx, requestUri)
    if (text === null) {
        return initialResult
    }

    const referenceTarget = findReferenceTargetAtPosition(requestUri, text, position)
    if (referenceTarget === null) {
        return initialResult
    }

    const initialLocations = normalizeReferenceLocations(initialResult)
    if (!isSuspiciousReferenceResult(requestUri, referenceTarget.kind, initialLocations)) {
        return initialResult
    }

    const includeDeclaration =
        params !== null &&
        typeof params === 'object' &&
        'context' in params &&
        (params as { context?: { includeDeclaration?: boolean } }).context?.includeDeclaration === true
    let fallbackLocations = await buildWorkspaceReferenceFallbackSliced(
        ctx,
        requestUri,
        referenceTarget.name,
        includeDeclaration,
        referenceTarget.selectionRange,
        deadline
    )
    if (initialLocations.length > 0) {
        fallbackLocations = fallbackLocations.filter((location) => location.uri !== requestUri)
    }

    if (fallbackLocations.length === 0) {
        logger.debug(
            'proxy',
            `textDocument/references fallback skipped uri=${requestUri} symbol=${referenceTarget.name} kind=${referenceTarget.kind} result=${initialLocations.length}`
        )
        return initialResult
    }

    const merged = normalizeReferenceLocations([...initialLocations, ...fallbackLocations])
    logger.debug(
        'proxy',
        `textDocument/references fallback uri=${requestUri} symbol=${referenceTarget.name} kind=${referenceTarget.kind} raw=${initialLocations.length} fallback=${fallbackLocations.length} merged=${merged.length}`
    )
    return merged
}
