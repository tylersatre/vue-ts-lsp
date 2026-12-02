import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('node:module', () => ({
    createRequire: vi.fn(() =>
        Object.assign(vi.fn(), {
            resolve: () => '/mock/vue-language-server/dist/index.cjs'
        })
    )
}))

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createMockConnection, type MockConnection } from './helpers/harness.js'
import { git, initGitRepository, isolateGitConfig, writeWorkspaceFile, type GitConfigIsolation } from '../helpers/git-workspace.js'
import { MAX_FALLBACK_SCAN_FILE_BYTES, WORKSPACE_SYMBOL_TIMEOUT_MS } from '@src/proxy-types.js'

const { setupProxy } = await import('@src/proxy.js')

/**
 * The failure this guards against, as it was measured on a real project: vtsls answers a
 * references request with nothing while the project loads, the proxy scans the workspace
 * itself, and the scan walks a gitignored directory of build artifacts and indexes the
 * minified bundles in it — 71 seconds on one file, with the whole proxy stalled.
 *
 * A real git repository in a temporary directory, the proxy on mock language servers.
 * The clock is faked (the open document's diagnostics nudges are timers); `setImmediate`
 * is real, so the time-sliced scan really takes turns on the event loop.
 */

const HANG = new Promise<never>(() => {})
const CONSUMERS = 20

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function createChild(): MockConnection {
    const conn = createMockConnection()
    conn.sendRequest.mockImplementation((method: string) => {
        if (method === 'initialize') return Promise.resolve({ capabilities: {} })
        // vtsls finds nothing, so the proxy falls back to scanning the workspace.
        if (method === 'textDocument/references') return Promise.resolve([])
        if (method === 'workspace/symbol') return HANG
        return Promise.resolve(null)
    })
    return conn
}

/**
 * A minified bundle on one line that calls `sharedHelper` throughout. The dash makes it
 * a two-byte string, as the bundles that stalled the proxy were.
 */
function minifiedBundle(bytes: number): string {
    const parts = ['var dash="—"']
    let size = parts[0]!.length
    for (let index = 0; size < bytes; index += 1) {
        const part = `function bundled${index}(a,b){var c=sharedHelper(a)+b;return bundled${index}(c,"s${index}")}`
        parts.push(part)
        size += part.length + 1
    }
    return parts.join(';')
}

describe('fallback scans in a workspace with gitignored build artifacts', () => {
    let tmpDir: string
    let gitConfig: GitConfigIsolation
    let upstream: MockConnection
    let helperUri: string
    let ignoredBundlePath: string
    let vendorBundlePath: string
    let readSpy: ReturnType<typeof vi.spyOn>
    let readdirSpy: ReturnType<typeof vi.spyOn>

    const HELPER_TEXT = 'export function sharedHelper(value: number) {\n  return value\n}\n'
    /** On `sharedHelper` in its declaration. */
    const HELPER_POSITION = { line: 0, character: 20 }

    const relative = (file: string): string => path.relative(tmpDir, file).split(path.sep).join('/')
    const relativeUri = (uri: string): string => relative(new URL(uri).pathname.split('/').map(decodeURIComponent).join(path.sep))

    function filesRead(): string[] {
        const files: string[] = readSpy.mock.calls.map((call: unknown[]) => String(call[0]))
        return [...new Set(files.filter((file) => file.startsWith(tmpDir)))].map(relative)
    }

    function directoriesRead(): string[] {
        const directories: string[] = readdirSpy.mock.calls.map((call: unknown[]) => String(call[0]))
        return directories.map(relative)
    }

    /** Gives the event loop turns, without advancing any timer, until the request settles. */
    async function settle<T>(request: Promise<T>): Promise<T> {
        let settled = false
        const outcome = request.finally(() => {
            settled = true
        })
        outcome.catch(() => undefined)
        for (let turn = 0; turn < 2_000 && !settled; turn += 1) {
            await nextMacrotask()
        }
        expect(settled, 'the request must settle without any timer firing').toBe(true)
        return outcome
    }

    beforeEach(async () => {
        vi.clearAllMocks()
        gitConfig = isolateGitConfig()
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-gitignore-scan-')))
        initGitRepository(tmpDir)
        writeWorkspaceFile(tmpDir, '.gitignore', '.codex-artifacts/\ntest-results/\n*.generated.ts\n')

        helperUri = pathToFileURL(writeWorkspaceFile(tmpDir, 'src/helper.ts', HELPER_TEXT)).href
        for (let index = 0; index < CONSUMERS; index += 1) {
            writeWorkspaceFile(
                tmpDir,
                `src/consumers/consumer${index}.ts`,
                `import { sharedHelper } from '../helper'\nexport const consumer${index} = sharedHelper(${index})\n`
            )
        }
        writeWorkspaceFile(
            tmpDir,
            'src/components/Panel.vue',
            '<script setup lang="ts">\nimport { sharedHelper } from \'../helper\'\nconst shown = sharedHelper(1)\n</script>\n\n<template>\n    <p>{{ sharedHelper(shown) }}</p>\n</template>\n'
        )

        // Gitignored build artifacts: a single-line bundle below the size cap, so only
        // the ignore rules keep the scan away from it, and more of the same further down.
        ignoredBundlePath = writeWorkspaceFile(
            tmpDir,
            '.codex-artifacts/run-1/playwright-report/trace/assets/bundle.js',
            minifiedBundle(MAX_FALLBACK_SCAN_FILE_BYTES / 2)
        )
        writeWorkspaceFile(tmpDir, '.codex-artifacts/run-2/source/copy-of-helper.ts', `${HELPER_TEXT}export const copied = sharedHelper(1)\n`)
        writeWorkspaceFile(tmpDir, 'test-results/report/viewer.js', 'export const viewer = sharedHelper(1)\n')
        writeWorkspaceFile(tmpDir, 'src/api.generated.ts', 'export const generatedConsumer = sharedHelper(1)\n')
        // A vendored bundle that is committed, so git does not ignore it: the size cap does.
        vendorBundlePath = writeWorkspaceFile(tmpDir, 'public/vendor/app.js', minifiedBundle(MAX_FALLBACK_SCAN_FILE_BYTES + 64 * 1024))
        git(tmpDir, 'add', 'src/helper.ts', 'public/vendor/app.js')

        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        readSpy = vi.spyOn(fs, 'readFileSync')
        readdirSpy = vi.spyOn(fs, 'readdirSync')

        upstream = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, createChild() as unknown as MessageConnection, createChild() as unknown as MessageConnection, {
            spawnVtsls: () => createChild() as unknown as MessageConnection,
            spawnVueLs: () => createChild() as unknown as MessageConnection
        })
        const rootUri = pathToFileURL(tmpDir).href
        await upstream.triggerRequest('initialize', { rootUri, workspaceFolders: [{ uri: rootUri, name: 'workspace' }], capabilities: {} })
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: helperUri, languageId: 'typescript', version: 1, text: HELPER_TEXT } })
        // Let the diagnostics nudges the open schedules run out.
        await vi.advanceTimersByTimeAsync(60_000)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('textDocument/references: returns the references in source files without entering the ignored directories', async () => {
        const locations = (await settle(
            upstream.triggerRequest('textDocument/references', {
                textDocument: { uri: helperUri },
                position: HELPER_POSITION,
                context: { includeDeclaration: true }
            })
        )) as Array<{ uri: string; range: unknown }>

        const expectedFiles = [
            'src/components/Panel.vue',
            ...Array.from({ length: CONSUMERS }, (_, index) => `src/consumers/consumer${index}.ts`),
            'src/helper.ts'
        ]
        expect([...new Set(locations.map((location) => relativeUri(location.uri)))].sort()).toEqual(expectedFiles.sort())
        // The declaration, an import and a call per consumer, and the component's import, call and template use.
        expect(locations).toHaveLength(1 + CONSUMERS * 2 + 3)
        expect(locations).toContainEqual({ uri: helperUri, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 28 } } })

        // The scan read the source files and nothing else: neither bundle, no ignored file.
        expect(filesRead().sort()).toEqual(expectedFiles.filter((file) => file !== 'src/helper.ts').sort())
        expect(filesRead()).not.toContain(relative(ignoredBundlePath))
        expect(filesRead()).not.toContain(relative(vendorBundlePath))
        expect(directoriesRead().filter((directory) => /^(\.codex-artifacts|test-results)(\/|$)/.test(directory))).toEqual([])
        expect(directoriesRead()).toEqual(expect.arrayContaining(['', 'src', 'src/consumers', 'public/vendor']))
    })

    it('workspace/symbol: the local fallback finds the source symbols and none from ignored or oversized files', async () => {
        const request = upstream.triggerRequest('workspace/symbol', { query: 'sharedHelper' })
        const bundled = upstream.triggerRequest('workspace/symbol', { query: 'bundled1' })
        const copied = upstream.triggerRequest('workspace/symbol', { query: 'copied' })
        // vtsls never answers; the local scan starts when its request times out.
        await vi.advanceTimersByTimeAsync(WORKSPACE_SYMBOL_TIMEOUT_MS)

        const symbols = (await settle(request)) as Array<{ name: string; location: { uri: string } }>

        expect(symbols.map((symbol) => [symbol.name, relativeUri(symbol.location.uri)])).toEqual([['sharedHelper', 'src/helper.ts']])
        await expect(settle(bundled)).resolves.toEqual([])
        await expect(settle(copied)).resolves.toEqual([])
        expect(filesRead()).not.toContain(relative(ignoredBundlePath))
        expect(filesRead()).not.toContain(relative(vendorBundlePath))
        expect(directoriesRead().filter((directory) => /^(\.codex-artifacts|test-results)(\/|$)/.test(directory))).toEqual([])
    })

    it('still answers for an open document that lives in an ignored directory', async () => {
        const scratchText = "import { sharedHelper } from '../../src/helper'\nexport const scratch = sharedHelper(3)\n"
        const scratchUri = pathToFileURL(writeWorkspaceFile(tmpDir, '.codex-artifacts/scratch/attempt.ts', scratchText)).href
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: scratchUri, languageId: 'typescript', version: 1, text: scratchText } })
        await vi.advanceTimersByTimeAsync(60_000)

        const locations = (await settle(
            upstream.triggerRequest('textDocument/references', {
                textDocument: { uri: scratchUri },
                // On `sharedHelper` in the call.
                position: { line: 1, character: 25 },
                context: { includeDeclaration: true }
            })
        )) as Array<{ uri: string }>

        // The request is served from the open document; the scan covers the source files.
        expect(locations).toHaveLength(1 + CONSUMERS * 2 + 3)
        expect(locations.map((location) => relativeUri(location.uri))).toContain('src/helper.ts')
        expect(filesRead()).not.toContain(relative(ignoredBundlePath))
    })
})
