import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { InitializeParams, Range } from 'vscode-languageserver-protocol'
import { computeDocumentEnd } from './documents.js'
import { isPosition, isRange, isLocation, isCallHierarchyItem } from './helpers/position-utils.js'
import * as logger from './logger.js'
import type {
    ContentChange,
    CallHierarchyItemLike,
    TsserverDisplayPartLike,
    TsserverJSDocTagLike,
    TsserverQuickInfoBodyLike,
    IncomingCallLike,
    SpawnedConnection,
    SpawnedConnectionResult
} from './proxy-types.js'

export function resolveVueTypescriptPluginLocation(): string {
    const require = createRequire(import.meta.url)
    const entryPoint = require.resolve('@vue/language-server')
    return path.dirname(entryPoint)
}

/**
 * The `lib` directory of the proxy's own TypeScript, for `vtsls.typescript.globalTsdk`:
 * the tsserver vtsls runs when the workspace has no usable TypeScript of its own. That
 * includes a workspace on TypeScript 7, whose `lib` has no `tsserver.js`; vtsls skips it
 * without a message. Without this setting the fallback is the older TypeScript vtsls
 * bundles, a different version from the one the proxy's own AST helpers run on.
 *
 * Returns null when the directory has no `tsserver.js`. The setting is then left out
 * rather than handing vtsls a path it cannot run, and vtsls uses its bundled copy.
 */
export function resolveProxyTsdk(resolveTypescript: () => string = () => createRequire(import.meta.url).resolve('typescript')): string | null {
    try {
        // The package's main module is lib/typescript.js, next to tsserver.js.
        const lib = path.dirname(resolveTypescript())
        return fs.existsSync(path.join(lib, 'tsserver.js')) ? lib : null
    } catch {
        return null
    }
}

// 'requestTime' is deliberately absent: vtsls lowercases the value before comparing
// against the literal 'requestTime', so it can never match and silently means 'off'.
const TSSERVER_LOG_LEVELS = new Set(['off', 'terse', 'normal', 'verbose'])

/** tsserver log files are pure overhead for end users; opt in via env when debugging. */
function tsserverLogLevel(): string {
    const requested = process.env['VUE_TS_LSP_TSSERVER_LOG']
    if (requested === undefined || requested === '') {
        return 'off'
    }
    if (!TSSERVER_LOG_LEVELS.has(requested)) {
        logger.warn('proxy', `VUE_TS_LSP_TSSERVER_LOG=${requested} is not one of off/terse/normal/verbose; using off`)
        return 'off'
    }
    return requested
}

/**
 * `workspaceTsdk` pins the TypeScript vtsls runs (`typescript.tsdk`, which it reads as a
 * workspace setting and prefers over node_modules in its workspace folders). It is set
 * only when the proxy widened the workspace root: the nearest node_modules/typescript from
 * the client's own root up to the widened one (see nearestWorkspaceTsdk in
 * helpers/workspace-root.ts).
 */
export function buildVtslsSettings(vueTypescriptPluginLocation: string, workspaceTsdk: string | null = null) {
    const proxyTsdk = resolveProxyTsdk()
    return {
        vtsls: {
            // A workspace TypeScript that ships tsserver.js wins; globalTsdk is the fallback.
            autoUseWorkspaceTsdk: true,
            ...(proxyTsdk === null ? {} : { typescript: { globalTsdk: proxyTsdk } }),
            tsserver: {
                globalPlugins: [
                    {
                        name: '@vue/typescript-plugin',
                        location: vueTypescriptPluginLocation,
                        languages: ['vue'],
                        configNamespace: 'typescript',
                        enableForWorkspaceTypeScriptVersions: true
                    }
                ]
            }
        },
        typescript: {
            ...(workspaceTsdk === null ? {} : { tsdk: workspaceTsdk }),
            tsserver: {
                maxTsServerMemory: 8192,
                log: tsserverLogLevel()
            }
        }
    }
}

export function buildVueLsSettings() {
    return {
        vue: { hybridMode: true }
    }
}

export function buildVtslsInitParams(params: InitializeParams, pluginLocation: string, workspaceTsdk: string | null = null) {
    return {
        rootUri: params.rootUri,
        workspaceFolders: params.workspaceFolders,
        capabilities: {
            ...params.capabilities,
            workspace: {
                ...((params.capabilities?.workspace as Record<string, unknown>) ?? {}),
                configuration: true
            }
        },
        initializationOptions: {
            settings: buildVtslsSettings(pluginLocation, workspaceTsdk)
        }
    }
}

export function buildVueLsInitParams(params: InitializeParams) {
    return {
        rootUri: params.rootUri,
        workspaceFolders: params.workspaceFolders,
        capabilities: {
            ...params.capabilities,
            workspace: {
                ...((params.capabilities?.workspace as Record<string, unknown>) ?? {}),
                configuration: true
            }
        },
        initializationOptions: buildVueLsSettings()
    }
}

export function summarizePayload(value: unknown): string {
    if (value === null || value === undefined) return String(value)
    const json = JSON.stringify(value)
    return json.length > 500 ? json.slice(0, 500) + '\u2026' : json
}

export function hoverResultLooksLoading(result: unknown): boolean {
    return hoverValueLooksLoading(result)
}

export function hoverValueLooksLoading(value: unknown): boolean {
    if (typeof value === 'string') {
        const normalized = value.toLowerCase()
        return normalized.includes('(loading...)') || normalized.includes('loading...')
    }

    if (Array.isArray(value)) {
        return value.some((entry) => hoverValueLooksLoading(entry))
    }

    if (value === null || value === undefined || typeof value !== 'object') {
        return false
    }

    if ('value' in value && hoverValueLooksLoading((value as { value: unknown }).value)) {
        return true
    }

    if ('contents' in value && hoverValueLooksLoading((value as { contents: unknown }).contents)) {
        return true
    }

    return false
}

export function isVueUri(uri: string): boolean {
    const lastSlash = uri.lastIndexOf('/')
    const filename = lastSlash >= 0 ? uri.slice(lastSlash + 1) : uri
    const dot = filename.lastIndexOf('.')
    return dot >= 0 && filename.slice(dot) === '.vue'
}

export function isScriptLikeUri(uri: string): boolean {
    const lastSlash = uri.lastIndexOf('/')
    const filename = lastSlash >= 0 ? uri.slice(lastSlash + 1) : uri
    return /\.(?:[cm]?[jt]sx?)$/i.test(filename)
}

export function uriToFilePath(uri: string): string | null {
    try {
        return fileURLToPath(uri)
    } catch {
        return null
    }
}

export function basenameFromUri(uri: string): string {
    const filePath = uriToFilePath(uri)
    if (filePath !== null) {
        return path.basename(filePath)
    }
    const lastSlash = uri.lastIndexOf('/')
    return lastSlash >= 0 ? uri.slice(lastSlash + 1) : uri
}

export function languageIdForUri(uri: string): string {
    if (isVueUri(uri)) return 'vue'
    if (/\.tsx$/i.test(uri)) return 'typescriptreact'
    if (/\.jsx$/i.test(uri)) return 'javascriptreact'
    if (/\.[cm]?js$/i.test(uri)) return 'javascript'
    return 'typescript'
}

export { isPosition, isRange, isLocation, isCallHierarchyItem }

export function itemKey(item: CallHierarchyItemLike): string {
    return [
        item.uri,
        item.name,
        item.selectionRange.start.line,
        item.selectionRange.start.character,
        item.selectionRange.end.line,
        item.selectionRange.end.character
    ].join(':')
}

export function buildSyntheticItem(uri: string, name: string, kind: number, range: Range): CallHierarchyItemLike {
    return {
        uri,
        name,
        kind,
        range,
        selectionRange: range,
        detail: ''
    }
}

export function isTsserverDisplayPartLike(value: unknown): value is TsserverDisplayPartLike {
    return value !== null && typeof value === 'object' && 'text' in value && typeof (value as { text: unknown }).text === 'string'
}

export function flattenTsserverText(value: unknown): string {
    if (typeof value === 'string') {
        return value
    }

    if (!Array.isArray(value)) {
        return ''
    }

    return value
        .filter(isTsserverDisplayPartLike)
        .map((part) => part.text)
        .join('')
}

export function isTsserverJSDocTagLike(value: unknown): value is TsserverJSDocTagLike {
    return value !== null && typeof value === 'object' && 'name' in value && typeof (value as { name: unknown }).name === 'string'
}

export function isTsserverQuickInfoBodyLike(value: unknown): value is TsserverQuickInfoBodyLike {
    return value !== null && typeof value === 'object' && 'displayString' in value && typeof (value as { displayString: unknown }).displayString === 'string'
}

export function extractTsserverResponseBody(response: unknown): unknown {
    return response !== null && response !== undefined && typeof response === 'object' && 'body' in response ? (response as { body: unknown }).body : null
}

export function quickInfoToHover(body: TsserverQuickInfoBodyLike): {
    contents: { kind: 'markdown'; value: string }
} {
    const sections: string[] = []
    sections.push(`\`\`\`ts\n${body.displayString}\n\`\`\``)

    const documentation = flattenTsserverText(body.documentation)
    if (documentation.length > 0) {
        sections.push(documentation)
    }

    if (Array.isArray(body.tags)) {
        const tags = body.tags.filter(isTsserverJSDocTagLike).map((tag) => {
            const text = flattenTsserverText(tag.text)
            return text.length > 0 ? `@${tag.name} ${text}` : `@${tag.name}`
        })
        if (tags.length > 0) {
            sections.push(tags.join('\n'))
        }
    }

    return {
        contents: {
            kind: 'markdown',
            value: sections.join('\n\n')
        }
    }
}

export function isIncomingCallLike(value: unknown): value is IncomingCallLike {
    return (
        value !== null &&
        typeof value === 'object' &&
        'from' in value &&
        isCallHierarchyItem((value as { from: unknown }).from) &&
        'fromRanges' in value &&
        Array.isArray((value as { fromRanges: unknown }).fromRanges) &&
        (value as { fromRanges: unknown[] }).fromRanges.every(isRange)
    )
}

export function rangeKey(range: Range): string {
    return [range.start.line, range.start.character, range.end.line, range.end.character].join(':')
}

export function mergeIncomingCallResults(initialResult: unknown, fallback: unknown[]): unknown {
    if (fallback.length === 0) {
        return initialResult
    }

    const merged = Array.isArray(initialResult) ? [...initialResult] : []
    const byKey = new Map<string, IncomingCallLike>()

    for (const entry of merged) {
        if (isIncomingCallLike(entry)) {
            byKey.set(itemKey(entry.from), entry)
        }
    }

    for (const entry of fallback) {
        if (!isIncomingCallLike(entry)) {
            merged.push(entry)
            continue
        }

        const key = itemKey(entry.from)
        const existing = byKey.get(key)
        if (existing === undefined) {
            merged.push(entry)
            byKey.set(key, entry)
            continue
        }

        const spanKeys = new Set(existing.fromRanges.map(rangeKey))
        for (const span of entry.fromRanges) {
            const key = rangeKey(span)
            if (spanKeys.has(key)) {
                continue
            }
            existing.fromRanges.push(span)
            spanKeys.add(key)
        }
    }

    return merged
}

/** Adds an explicit range to full-document replacements so vtsls uses the original document bounds. */
export function patchFullDocReplacements(contentChanges: ContentChange[], oldContent: string): ContentChange[] {
    let needsPatch = false
    for (const change of contentChanges) {
        if (change.range === undefined) {
            needsPatch = true
            break
        }
    }
    if (!needsPatch) return contentChanges

    const end = computeDocumentEnd(oldContent)
    return contentChanges.map((change) => {
        if (change.range !== undefined) return change
        return {
            ...change,
            range: { start: { line: 0, character: 0 }, end }
        }
    })
}

export function normalizeSpawnedConnection(spawned: SpawnedConnection): SpawnedConnectionResult {
    if (spawned !== null && typeof spawned === 'object' && 'conn' in spawned && (spawned as { conn?: unknown }).conn !== undefined) {
        const typedSpawned = spawned as SpawnedConnectionResult
        return {
            conn: typedSpawned.conn,
            kill: typedSpawned.kill
        }
    }

    return {
        conn: spawned as MessageConnection
    }
}
