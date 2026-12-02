import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node'
import { LSPErrorCodes } from 'vscode-languageserver-protocol'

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
import { REQUEST_DEADLINE_MS, WORKSPACE_SCAN_SLICE_MS, WORKSPACE_SYMBOL_TIMEOUT_MS } from '@src/proxy-types.js'
import * as logger from '@src/logger.js'

const { setupProxy } = await import('@src/proxy.js')

/**
 * The whole-workspace fallback scans of `textDocument/references` and `workspace/symbol`
 * run on the production timeouts with fake timers, against a real directory: the scans
 * read the filesystem. A slow disk is simulated by advancing the clock inside each read.
 * `setImmediate` is left real, so a scan that yields really gives the event loop a turn.
 */

const HANG = new Promise<never>(() => {})
const FILES = 300
const HOVER = { contents: { kind: 'markdown', value: 'answered' } }

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function isBackgroundCommand(method: string, params: unknown): boolean {
    if (method !== 'workspace/executeCommand') {
        return false
    }
    const args = (params as { command?: string; arguments?: unknown[] }).arguments
    return Array.isArray(args) && (args[0] === 'geterr' || args[0] === '_vue:projectInfo')
}

function createChild(): MockConnection {
    const conn = createMockConnection()
    conn.sendRequest.mockImplementation((method: string, params: unknown) => {
        if (method === 'initialize') return Promise.resolve({ capabilities: {} })
        if (isBackgroundCommand(method, params)) return Promise.resolve(null)
        // vtsls finds nothing, so the proxy falls back to scanning the workspace.
        if (method === 'textDocument/references') return Promise.resolve([])
        if (method === 'workspace/symbol') return HANG
        if (method === 'textDocument/hover') return Promise.resolve(HOVER)
        return Promise.resolve(null)
    })
    return conn
}

describe('per-request deadline: whole-workspace fallback scans', () => {
    let tmpDir: string
    let upstream: MockConnection
    let helperUri: string
    let generatedDir: string

    const HELPER_TEXT = 'export function sharedHelper(value: number) {\n  return value\n}\n'
    /** On `sharedHelper` in its declaration. */
    const HELPER_POSITION = { line: 0, character: 20 }

    /** Every read of a generated file takes `ms` of wall-clock time from here on. */
    function slowReads(ms: number): { count: () => number } {
        const realRead = fs.readFileSync
        let count = 0
        vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
            if (typeof args[0] === 'string' && args[0].startsWith(generatedDir)) {
                count += 1
                vi.setSystemTime(Date.now() + ms)
            }
            return realRead(...args)
        }) as typeof fs.readFileSync)
        return { count: () => count }
    }

    function track(request: Promise<unknown>): ReturnType<typeof vi.fn> {
        const outcome = vi.fn()
        request.then(
            (value) => outcome({ value }),
            (error: unknown) => outcome({ error })
        )
        return outcome
    }

    /** Gives the event loop turns, without advancing any timer, until the request settles. */
    async function runUntilSettled(outcome: ReturnType<typeof vi.fn>): Promise<void> {
        for (let turn = 0; turn < 10 * FILES && outcome.mock.calls.length === 0; turn += 1) {
            await nextMacrotask()
        }
        expect(outcome).toHaveBeenCalledOnce()
    }

    async function expectScanStoppedAtDeadline(method: string, outcome: ReturnType<typeof vi.fn>, reads: { count: () => number }): Promise<void> {
        await runUntilSettled(outcome)

        const { error } = outcome.mock.calls[0]![0] as { error?: unknown }
        expect(error).toBeInstanceOf(ResponseError)
        expect((error as ResponseError<unknown>).code).toBe(LSPErrorCodes.RequestFailed)
        expect((error as ResponseError<unknown>).message).toContain(method)
        expect((error as ResponseError<unknown>).message).toContain(`${REQUEST_DEADLINE_MS / 1000} s`)

        // One second per read: the scan got through at most 45 of the 300 files.
        const readsAtDeadline = reads.count()
        expect(readsAtDeadline).toBeGreaterThan(0)
        expect(readsAtDeadline).toBeLessThanOrEqual(REQUEST_DEADLINE_MS / 1000)

        // Nothing more is read for the abandoned request.
        for (let turn = 0; turn < 10; turn += 1) {
            await nextMacrotask()
        }
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        expect(reads.count()).toBe(readsAtDeadline)
        expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
            'proxy',
            expect.stringMatching(new RegExp(`abandoned at the request deadline scanned=\\d+/${FILES + 1}$`))
        )
    }

    beforeEach(async () => {
        vi.clearAllMocks()
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-deadline-scans-')))
        generatedDir = path.join(tmpDir, 'src', 'generated')
        fs.mkdirSync(generatedDir, { recursive: true })
        const helperPath = path.join(tmpDir, 'src', 'helper.ts')
        fs.writeFileSync(helperPath, HELPER_TEXT)
        helperUri = pathToFileURL(helperPath).href
        for (let index = 0; index < FILES; index += 1) {
            fs.writeFileSync(
                path.join(generatedDir, `consumer${index}.ts`),
                `import { sharedHelper } from '../helper'\nexport const consumer${index} = sharedHelper(${index})\n`
            )
        }

        upstream = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, createChild() as unknown as MessageConnection, createChild() as unknown as MessageConnection, {
            spawnVtsls: () => createChild() as unknown as MessageConnection,
            spawnVueLs: () => createChild() as unknown as MessageConnection
        })
        const rootUri = pathToFileURL(tmpDir).href
        await upstream.triggerRequest('initialize', { rootUri, workspaceFolders: [{ uri: rootUri, name: 'workspace' }], capabilities: {} })

        // Open the document and let the diagnostics nudges it schedules, and the workspace
        // caches they fill, run out before a scenario starts counting reads.
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: helperUri, languageId: 'typescript', version: 1, text: HELPER_TEXT } })
        await vi.advanceTimersByTimeAsync(60_000)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('textDocument/references: stops scanning the workspace at the deadline and fails the request', async () => {
        const reads = slowReads(1000)

        const outcome = track(
            upstream.triggerRequest('textDocument/references', {
                textDocument: { uri: helperUri },
                position: HELPER_POSITION,
                context: { includeDeclaration: true }
            })
        )

        await expectScanStoppedAtDeadline('textDocument/references', outcome, reads)
    })

    it('workspace/symbol: stops the local scan at the deadline and fails the request', async () => {
        const reads = slowReads(1000)

        const outcome = track(upstream.triggerRequest('workspace/symbol', { query: 'consumer' }))
        // vtsls never answers; the local scan starts when its request times out.
        await vi.advanceTimersByTimeAsync(WORKSPACE_SYMBOL_TIMEOUT_MS - 1)
        expect(reads.count()).toBe(0)
        await vi.advanceTimersByTimeAsync(1)

        await expectScanStoppedAtDeadline('workspace/symbol', outcome, reads)
    })

    it('answers another request while a references scan is in progress', async () => {
        // Each read uses up a slice, so the scan gives the event loop a turn after every file.
        const reads = slowReads(WORKSPACE_SCAN_SLICE_MS)

        const references = track(
            upstream.triggerRequest('textDocument/references', {
                textDocument: { uri: helperUri },
                position: HELPER_POSITION,
                context: { includeDeclaration: true }
            })
        )
        await nextMacrotask()
        const readsWhenHoverArrived = reads.count()
        expect(readsWhenHoverArrived).toBeGreaterThan(0)
        expect(readsWhenHoverArrived).toBeLessThan(FILES)

        await expect(upstream.triggerRequest('textDocument/hover', { textDocument: { uri: helperUri }, position: HELPER_POSITION })).resolves.toEqual(HOVER)

        expect(references, 'the scan must still be in progress when the hover is answered').not.toHaveBeenCalled()
        expect(reads.count()).toBeLessThan(FILES)

        // 300 reads of 20 ms fit the deadline: the scan finishes with every reference.
        await runUntilSettled(references)
        const { value } = references.mock.calls[0]![0] as { value?: Array<{ uri: string }> }
        expect(reads.count()).toBe(FILES)
        expect(value).toHaveLength(FILES * 2 + 1)
        expect(new Set(value!.map((location) => location.uri)).size).toBe(FILES + 1)
    })

    it('workspace/symbol: a scan that fits the deadline returns the local results', async () => {
        const reads = slowReads(WORKSPACE_SCAN_SLICE_MS)

        const outcome = track(upstream.triggerRequest('workspace/symbol', { query: 'consumer29' }))
        await vi.advanceTimersByTimeAsync(WORKSPACE_SYMBOL_TIMEOUT_MS)
        await runUntilSettled(outcome)

        const { value } = outcome.mock.calls[0]![0] as { value?: Array<{ name: string }> }
        expect(reads.count()).toBe(FILES)
        // The exact match first, then the prefix matches consumer290..consumer299.
        expect(value!.map((symbol) => symbol.name)).toEqual(['consumer29', ...Array.from({ length: 10 }, (_, index) => `consumer29${index}`)])
    })
})
