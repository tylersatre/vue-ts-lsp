import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import { createProxyContext, type ProxyContext } from '@src/proxy-context.js'
import { RequestDeadline, RequestDeadlineExceededError } from '@src/helpers/request-deadline.js'
import { REQUEST_DEADLINE_MS, WORKSPACE_SCAN_SLICE_MS } from '@src/proxy-types.js'
import * as logger from '@src/logger.js'

import {
    WorkspaceScanSlice,
    listWorkspaceSourceFilesSliced,
    forEachWorkspaceSourceFileSliced,
    invalidateWorkspaceCachesForUri,
    clearWorkspaceScanCaches
} from '@src/proxy-workspace.js'
import { buildWorkspaceReferenceFallbackSliced } from '@src/proxy-references.js'
import { collectIdentifierReferencesInDocument } from '@src/helpers/references.js'
import { buildLocalWorkspaceSymbolFallback } from '@src/proxy-symbols.js'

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

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** A slice that is used up as soon as it starts: every checkpoint yields. */
const yieldEveryCheckpoint = (): WorkspaceScanSlice => new WorkspaceScanSlice(undefined, 0)

/** A slice that never runs out in a test. */
const neverYield = (): WorkspaceScanSlice => new WorkspaceScanSlice(undefined, 60 * 60_000)

describe('time-sliced workspace scans', () => {
    let workDir: string
    let ctx: ProxyContext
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

    function write(relativePath: string, text: string): string {
        const filePath = path.join(workDir, relativePath)
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, text)
        return filePath
    }

    function createDeadline(method: string): RequestDeadline {
        const deadline = new RequestDeadline(method, REQUEST_DEADLINE_MS)
        deadlines.push(deadline)
        return deadline
    }

    /** Fakes the clock only, so `setImmediate` keeps yielding to the real event loop. */
    function useFakeClock(): void {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() })
    }

    /** A slow disk: every read of a file under the workspace takes `ms` of wall-clock time. */
    function slowReads(ms: number): { count: () => number } {
        const realRead = fs.readFileSync
        let count = 0
        vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
            if (typeof args[0] === 'string' && args[0].startsWith(workDir)) {
                count += 1
                vi.setSystemTime(Date.now() + ms)
            }
            return realRead(...args)
        }) as typeof fs.readFileSync)
        return { count: () => count }
    }

    beforeEach(() => {
        vi.clearAllMocks()
        // realpath: the listing joins paths below the root, and the tests compare prefixes.
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-scan-slicing-')))
        write('root.ts', 'export const root = 1\n')
        write('src/App.vue', '<script setup lang="ts">\nconst app = 1\n</script>\n')
        write('src/main.ts', 'export const main = 1\n')
        write('src/nested/deep/leaf.mts', 'export const leaf = 1\n')
        write('src/nested/view.tsx', 'export const view = 1\n')
        write('src/notes.md', '# not a source file\n')
        write('node_modules/pkg/index.js', 'module.exports = 1\n')
        write('dist/out.js', 'export const out = 1\n')
        write('packages/a/index.js', 'export const a = 1\n')
        write('packages/b/index.cjs', 'exports.b = 1\n')
        ctx = createCtx()
    })

    afterEach(() => {
        for (const deadline of deadlines.splice(0)) {
            deadline.dispose()
        }
        vi.useRealTimers()
        vi.restoreAllMocks()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('uses a slice short enough to keep the event loop responsive', () => {
        expect(WORKSPACE_SCAN_SLICE_MS).toBe(20)
    })

    describe('listWorkspaceSourceFilesSliced', () => {
        it('lists the same files in the same order whether or not it yields at every directory', async () => {
            const expected = await listWorkspaceSourceFilesSliced(createCtx(), workDir, neverYield())
            expect(expected.map((file) => path.relative(workDir, file)).sort()).toEqual(
                ['packages/a/index.js', 'packages/b/index.cjs', 'root.ts', 'src/App.vue', 'src/main.ts', 'src/nested/deep/leaf.mts', 'src/nested/view.tsx'].map(
                    (file) => path.normalize(file)
                )
            )

            expect(await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())).toEqual(expected)
        })

        it('skips configured ignoreDirectories', async () => {
            ctx.workspaceConfig = { ignoreDirectories: ['packages/a'], logLevel: null }

            const files = await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())

            expect(files.map((file) => path.relative(workDir, file)).sort()).toEqual(
                ['packages/b/index.cjs', 'root.ts', 'src/App.vue', 'src/main.ts', 'src/nested/deep/leaf.mts', 'src/nested/view.tsx'].map((file) =>
                    path.normalize(file)
                )
            )
        })

        it('fills the listing cache, which a later listing uses without walking', async () => {
            const files = await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())
            const readdirSpy = vi.spyOn(fs, 'readdirSync')

            expect(await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())).toBe(files)
            expect(await listWorkspaceSourceFilesSliced(ctx, workDir, neverYield())).toBe(files)
            expect(readdirSpy).not.toHaveBeenCalled()
        })

        const invalidations: Array<[string, (uri: string) => void]> = [
            ['a document lifecycle event', (uri) => invalidateWorkspaceCachesForUri(ctx, uri)],
            ['a config reload', () => clearWorkspaceScanCaches(ctx)]
        ]

        it.each(invalidations)('returns but does not cache a listing when %s invalidated the cache mid-walk', async (_name, invalidate) => {
            const expected = await listWorkspaceSourceFilesSliced(createCtx(), workDir, neverYield())
            // Runs while the walk is suspended at its first checkpoint.
            setImmediate(() => invalidate(pathToFileURL(path.join(workDir, 'root.ts')).href))

            const files = await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())

            expect(files).toEqual(expected)
            expect(ctx.workspaceScanCache.fileLists.has(workDir)).toBe(false)
            // The next walk is undisturbed and is cached again.
            await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())
            expect(ctx.workspaceScanCache.fileLists.get(workDir)?.files).toEqual(expected)
        })

        it('stops walking directories when the deadline passes and caches nothing', async () => {
            for (let index = 0; index < 100; index += 1) {
                write(`many/dir${index}/file.ts`, `export const file${index} = 1\n`)
            }
            useFakeClock()
            const deadline = createDeadline('textDocument/references')
            const realReaddir = fs.readdirSync
            const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
                vi.setSystemTime(Date.now() + 1000)
                return realReaddir(...args)
            }) as typeof fs.readdirSync)

            await expect(listWorkspaceSourceFilesSliced(ctx, workDir, new WorkspaceScanSlice(deadline))).rejects.toBeInstanceOf(RequestDeadlineExceededError)

            const callsAtDeadline = readdirSpy.mock.calls.length
            expect(callsAtDeadline).toBeLessThanOrEqual(REQUEST_DEADLINE_MS / 1000 + 1)
            await nextMacrotask()
            await nextMacrotask()
            expect(readdirSpy.mock.calls.length).toBe(callsAtDeadline)
            expect(ctx.workspaceScanCache.fileLists.has(workDir)).toBe(false)
            expect(vi.mocked(logger.debug)).toHaveBeenCalledWith('proxy', expect.stringMatching(/listing abandoned at the request deadline directories=\d+/))
        })
    })

    describe('yielding', () => {
        it('lets a macrotask scheduled before the scan run before the scan finishes', async () => {
            const events: string[] = []
            setImmediate(() => events.push('macrotask'))

            const visited: string[] = []
            await forEachWorkspaceSourceFileSliced(ctx, workDir, yieldEveryCheckpoint(), 'test scan', (uri) => visited.push(uri))
            events.push('scan finished')

            expect(events).toEqual(['macrotask', 'scan finished'])
            expect(visited).toEqual((await listWorkspaceSourceFilesSliced(createCtx(), workDir, neverYield())).map((file) => pathToFileURL(file).href))
        })

        it('yields once a slice has used its time, measured on the clock', async () => {
            useFakeClock()
            const reads = slowReads(WORKSPACE_SCAN_SLICE_MS)
            const events: string[] = []
            setImmediate(() => events.push(`macrotask after ${reads.count()} reads`))

            await forEachWorkspaceSourceFileSliced(ctx, workDir, new WorkspaceScanSlice(), 'test scan', (uri) => {
                fs.readFileSync(fileURLToPath(uri), 'utf8')
            })
            events.push('scan finished')

            // One read uses up the slice: the scan yields before the second.
            expect(events).toEqual(['macrotask after 1 reads', 'scan finished'])
            expect(reads.count()).toBe(7)
        })

        it('does not yield while the slice still has time', async () => {
            const events: string[] = []
            setImmediate(() => events.push('macrotask'))

            await forEachWorkspaceSourceFileSliced(ctx, workDir, neverYield(), 'test scan', () => {})
            events.push('scan finished')
            await nextMacrotask()

            expect(events).toEqual(['scan finished', 'macrotask'])
        })

        it('checks the deadline at every checkpoint, also when it does not yield', async () => {
            useFakeClock()
            const deadline = createDeadline('workspace/symbol')
            const slice = new WorkspaceScanSlice(deadline, 60 * 60_000)

            await expect(slice.checkpoint()).resolves.toBeUndefined()
            vi.setSystemTime(Date.now() + REQUEST_DEADLINE_MS)
            await expect(slice.checkpoint()).rejects.toBeInstanceOf(RequestDeadlineExceededError)
        })
    })

    describe('reference fallback scan', () => {
        const FILES = 200

        function writeConsumers(): string {
            const helperPath = write('lib/helper.ts', 'export function sharedHelper(value: number) {\n  return value\n}\n')
            for (let index = 0; index < FILES; index += 1) {
                write(`lib/consumers/consumer${index}.ts`, `import { sharedHelper } from '../helper'\nexport const value${index} = sharedHelper(${index})\n`)
            }
            return pathToFileURL(helperPath).href
        }

        const declarationRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 28 } }

        it('returns every reference in listing order, and the declaration only when asked for', async () => {
            const helperUri = writeConsumers()
            const files = await listWorkspaceSourceFilesSliced(createCtx(), workDir, neverYield())
            const everyReference = files.flatMap((file) =>
                collectIdentifierReferencesInDocument(pathToFileURL(file).href, fs.readFileSync(file, 'utf8'), 'sharedHelper')
            )
            const isDeclaration = (location: { uri: string; range: unknown }): boolean =>
                location.uri === helperUri && JSON.stringify(location.range) === JSON.stringify(declarationRange)
            expect(everyReference.filter(isDeclaration)).toHaveLength(1)

            for (const includeDeclaration of [true, false]) {
                const expected = includeDeclaration ? everyReference : everyReference.filter((location) => !isDeclaration(location))
                expect(expected).toHaveLength(FILES * 2 + (includeDeclaration ? 1 : 0))

                const sliced = await buildWorkspaceReferenceFallbackSliced(
                    createCtx(),
                    helperUri,
                    'sharedHelper',
                    includeDeclaration,
                    declarationRange,
                    createDeadline('textDocument/references')
                )

                expect(sliced).toEqual(expected)
            }
        })

        it('rejects with the deadline error and stops reading files when the deadline passes mid-scan', async () => {
            const helperUri = writeConsumers()
            useFakeClock()
            const reads = slowReads(1000)
            const deadline = createDeadline('textDocument/references')

            const scan = buildWorkspaceReferenceFallbackSliced(ctx, helperUri, 'sharedHelper', true, declarationRange, deadline)

            await expect(scan).rejects.toBeInstanceOf(RequestDeadlineExceededError)
            const readsAtDeadline = reads.count()
            expect(readsAtDeadline).toBe(REQUEST_DEADLINE_MS / 1000)
            await nextMacrotask()
            await nextMacrotask()
            expect(reads.count()).toBe(readsAtDeadline)
            expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
                'proxy',
                expect.stringContaining(`abandoned at the request deadline scanned=${readsAtDeadline}/${FILES + 8}`)
            )
        })
    })

    describe('local workspace symbol scan', () => {
        it('rejects with the deadline error and stops reading files when the deadline passes mid-scan', async () => {
            for (let index = 0; index < 200; index += 1) {
                write(`symbols/file${index}.ts`, `export const scanned${index} = ${index}\n`)
            }
            useFakeClock()
            const reads = slowReads(1000)
            const deadline = createDeadline('workspace/symbol')

            const scan = buildLocalWorkspaceSymbolFallback(ctx, { query: 'scanned' }, deadline)

            await expect(scan).rejects.toBeInstanceOf(RequestDeadlineExceededError)
            const readsAtDeadline = reads.count()
            expect(readsAtDeadline).toBe(REQUEST_DEADLINE_MS / 1000)
            await nextMacrotask()
            await nextMacrotask()
            expect(reads.count()).toBe(readsAtDeadline)
            expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
                'proxy',
                expect.stringContaining(`abandoned at the request deadline scanned=${readsAtDeadline}/207`)
            )
        })

        it('keeps the matching, the ranking and the 100-result cap', async () => {
            write('symbols/exact.ts', 'export const item = 0\nexport const unrelated = 1\n')
            write('symbols/contains.ts', 'export const anItem = 0\n')
            for (let index = 0; index < 120; index += 1) {
                write(`symbols/file${String(index).padStart(3, '0')}.ts`, `export const item${String(index).padStart(3, '0')} = ${index}\n`)
            }

            const results = (await buildLocalWorkspaceSymbolFallback(ctx, { query: ' Item ' }, createDeadline('workspace/symbol'))) as Array<{
                name: string
                kind: number
                location: { uri: string; range: unknown }
                containerName: string
            }>

            expect(results).toHaveLength(100)
            expect(results[0]).toEqual({
                name: 'item',
                kind: 13,
                location: {
                    uri: pathToFileURL(path.join(workDir, 'symbols/exact.ts')).href,
                    range: { start: { line: 0, character: 13 }, end: { line: 0, character: 17 } }
                },
                containerName: ''
            })
            // Exact match, then prefix matches by uri; the six-letter `anItem` only contains the query.
            expect(results.slice(1).map((symbol) => symbol.name)).toEqual(Array.from({ length: 99 }, (_, index) => `item${String(index).padStart(3, '0')}`))
            expect(results.map((symbol) => symbol.name)).not.toContain('unrelated')
        })

        it('returns nothing for an empty query without scanning', async () => {
            const readdirSpy = vi.spyOn(fs, 'readdirSync')

            await expect(buildLocalWorkspaceSymbolFallback(ctx, { query: '  ' }, createDeadline('workspace/symbol'))).resolves.toEqual([])
            await expect(buildLocalWorkspaceSymbolFallback(ctx, null, createDeadline('workspace/symbol'))).resolves.toEqual([])
            expect(readdirSpy).not.toHaveBeenCalled()
        })
    })
})
