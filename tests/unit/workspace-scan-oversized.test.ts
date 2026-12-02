import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import { createProxyContext, type ProxyContext } from '@src/proxy-context.js'
import { RequestDeadline } from '@src/helpers/request-deadline.js'
import { MAX_FALLBACK_SCAN_FILE_BYTES, REQUEST_DEADLINE_MS } from '@src/proxy-types.js'
import * as logger from '@src/logger.js'
import { WorkspaceScanSlice, listWorkspaceSourceFilesSliced, invalidateWorkspaceCachesForUri } from '@src/proxy-workspace.js'
import { buildWorkspaceReferenceFallbackSliced } from '@src/proxy-references.js'
import { buildLocalWorkspaceSymbolFallback } from '@src/proxy-symbols.js'
import { writeWorkspaceFile } from '../helpers/git-workspace.js'

function createMockConnection(): MessageConnection {
    return {
        sendRequest: vi.fn().mockResolvedValue({ capabilities: {} }),
        sendNotification: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn(),
        onClose: vi.fn(),
        listen: vi.fn(),
        dispose: vi.fn()
    } as unknown as MessageConnection
}

const HELPER_TEXT = 'export function sharedHelper(value: number) {\n  return value\n}\n'
const DECLARATION_RANGE = { start: { line: 0, character: 16 }, end: { line: 0, character: 28 } }
const CONSUMER_TEXT = "import { sharedHelper } from './helper'\nexport const consumer = sharedHelper(1)\n"
/** What a bundle that vendors the helper's caller looks like to the scans: an import, a use and a declaration. */
const BUNDLE_CODE = "import { sharedHelper } from './helper'\nexport const bundledUse = sharedHelper(2)\nexport function bundledOnlySymbol() {}\n"

/** `BUNDLE_CODE` followed by a comment that brings the file to exactly `bytes` bytes. */
function bundleOfSize(bytes: number): string {
    const padding = bytes - Buffer.byteLength(BUNDLE_CODE) - '/**/\n'.length
    return `${BUNDLE_CODE}/*${'x'.repeat(padding)}*/\n`
}

describe('fallback scans and oversized files', () => {
    let workDir: string
    let ctx: ProxyContext
    let helperUri: string
    let consumerUri: string
    let bundlePath: string
    let bundleUri: string
    let readSpy: ReturnType<typeof vi.spyOn>
    const deadlines: RequestDeadline[] = []

    function createCtx(): ProxyContext {
        const context = createProxyContext(createMockConnection(), createMockConnection(), createMockConnection())
        context.savedInitParams = {
            processId: null,
            rootUri: pathToFileURL(workDir).href,
            workspaceFolders: [{ uri: pathToFileURL(workDir).href, name: 'workspace' }],
            capabilities: {}
        }
        return context
    }

    function createDeadline(method: string): RequestDeadline {
        const deadline = new RequestDeadline(method, REQUEST_DEADLINE_MS)
        deadlines.push(deadline)
        return deadline
    }

    function pathsRead(): string[] {
        return readSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    }

    function oversizedLogs(): string[] {
        return vi
            .mocked(logger.debug)
            .mock.calls.map((call) => String(call[1]))
            .filter((message) => message.includes('oversizedFiles='))
    }

    /** What the client's didOpen does: the document enters the store and the scan caches are invalidated. */
    function openBundle(context: ProxyContext): void {
        context.documentStore.open(bundleUri, 'javascript', 1, bundleOfSize(MAX_FALLBACK_SCAN_FILE_BYTES + 1))
        invalidateWorkspaceCachesForUri(context, bundleUri)
    }

    const urisOf = (locations: Array<{ uri: string }>): string[] => [...new Set(locations.map((location) => location.uri))].sort()

    function listWorkspaceSourceFiles(context: ProxyContext, rootPath: string): Promise<string[]> {
        return listWorkspaceSourceFilesSliced(context, rootPath, new WorkspaceScanSlice())
    }

    function referenceFallback(context: ProxyContext): ReturnType<typeof buildWorkspaceReferenceFallbackSliced> {
        return buildWorkspaceReferenceFallbackSliced(context, helperUri, 'sharedHelper', true, DECLARATION_RANGE, createDeadline('textDocument/references'))
    }

    beforeEach(() => {
        vi.clearAllMocks()
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-scan-oversized-')))
        helperUri = pathToFileURL(writeWorkspaceFile(workDir, 'src/helper.ts', HELPER_TEXT)).href
        consumerUri = pathToFileURL(writeWorkspaceFile(workDir, 'src/consumer.ts', CONSUMER_TEXT)).href
        bundlePath = writeWorkspaceFile(workDir, 'src/vendor.bundle.js', bundleOfSize(MAX_FALLBACK_SCAN_FILE_BYTES + 1))
        bundleUri = pathToFileURL(bundlePath).href
        ctx = createCtx()
        readSpy = vi.spyOn(fs, 'readFileSync')
    })

    afterEach(() => {
        for (const deadline of deadlines.splice(0)) {
            deadline.dispose()
        }
        vi.restoreAllMocks()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('caps scanned files at 512 KB', () => {
        expect(MAX_FALLBACK_SCAN_FILE_BYTES).toBe(512 * 1024)
        expect(fs.statSync(bundlePath).size).toBe(MAX_FALLBACK_SCAN_FILE_BYTES + 1)
    })

    it('leaves a file over the cap out of the listing without reading it, and keeps one exactly at the cap', async () => {
        const atCapPath = writeWorkspaceFile(workDir, 'src/at-cap.js', bundleOfSize(MAX_FALLBACK_SCAN_FILE_BYTES))

        const files = await listWorkspaceSourceFiles(ctx, workDir)

        expect(files.map((file) => path.basename(file)).sort()).toEqual(['at-cap.js', 'consumer.ts', 'helper.ts'])
        expect(files).toContain(atCapPath)
        expect(pathsRead()).toEqual([])
    })

    it('logs how many files a listing left out for their size, once per walk', async () => {
        writeWorkspaceFile(workDir, 'public/vendor/app.js', bundleOfSize(MAX_FALLBACK_SCAN_FILE_BYTES * 2))

        await listWorkspaceSourceFiles(ctx, workDir)
        await listWorkspaceSourceFiles(ctx, workDir)

        expect(oversizedLogs()).toEqual([expect.stringMatching(/files=2 .*oversizedFiles=2 \(over 524288 bytes\)/)])
    })

    it('does not log when nothing was left out', async () => {
        fs.rmSync(bundlePath)

        expect(await listWorkspaceSourceFiles(ctx, workDir)).toHaveLength(2)

        expect(oversizedLogs()).toEqual([])
    })

    describe('references fallback', () => {
        it('skips the oversized file and never reads it', async () => {
            const locations = await referenceFallback(ctx)

            expect(urisOf(locations)).toEqual([consumerUri, helperUri].sort())
            expect(locations).toHaveLength(3)
            expect(pathsRead()).not.toContain(bundlePath)
        })

        it('scans the oversized file when the client has it open', async () => {
            openBundle(ctx)

            const locations = await referenceFallback(ctx)

            expect(urisOf(locations)).toEqual([bundleUri, consumerUri, helperUri].sort())
            expect(locations.filter((location) => location.uri === bundleUri)).toEqual([
                { uri: bundleUri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 21 } } },
                { uri: bundleUri, range: { start: { line: 1, character: 26 }, end: { line: 1, character: 38 } } }
            ])
            // From the document store, not from the disk.
            expect(pathsRead()).not.toContain(bundlePath)
        })

        it('stops scanning the file once the client has closed it', async () => {
            openBundle(ctx)
            expect(urisOf(await referenceFallback(ctx))).toContain(bundleUri)

            ctx.documentStore.close(bundleUri)
            invalidateWorkspaceCachesForUri(ctx, bundleUri)

            expect(urisOf(await referenceFallback(ctx))).toEqual([consumerUri, helperUri].sort())
            expect(pathsRead()).not.toContain(bundlePath)
        })
    })

    describe('workspace symbol fallback', () => {
        const names = (symbols: unknown[]): string[] => (symbols as Array<{ name: string }>).map((symbol) => symbol.name).sort()

        it('skips the oversized file and never reads it', async () => {
            const symbols = await buildLocalWorkspaceSymbolFallback(ctx, { query: 'bundled' }, createDeadline('workspace/symbol'))
            const others = await buildLocalWorkspaceSymbolFallback(ctx, { query: 'consumer' }, createDeadline('workspace/symbol'))

            expect(symbols).toEqual([])
            expect(names(others)).toEqual(['consumer'])
            expect(pathsRead()).not.toContain(bundlePath)
        })

        it('scans the oversized file when the client has it open', async () => {
            openBundle(ctx)

            const symbols = await buildLocalWorkspaceSymbolFallback(ctx, { query: 'bundled' }, createDeadline('workspace/symbol'))

            expect(names(symbols)).toEqual(['bundledOnlySymbol', 'bundledUse'])
            expect(pathsRead()).not.toContain(bundlePath)
        })
    })
})
