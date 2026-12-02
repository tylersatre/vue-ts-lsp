import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('node:module', () => ({
    createRequire: vi.fn(() =>
        Object.assign(vi.fn(), {
            resolve: () => '/mock/vue-language-server/dist/index.cjs'
        })
    )
}))

import * as logger from '@src/logger.js'
vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createMockConnection, type MockConnection } from './helpers/harness.js'

const { setupProxy } = await import('@src/proxy.js')

/**
 * When Claude Code's Edit/Write tool changes a file its LSP layer has not opened yet,
 * the proxy receives ONLY `textDocument/didOpen` carrying the post-edit text — no
 * didChange, no didSave. The LSP tool's query-open looks identical, so every fresh
 * didOpen of a script file has to be treated as a possible edit.
 */
describe('fresh didOpen of a script file', () => {
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection
    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }

    function geterrCommand(files: string[]) {
        return {
            command: 'typescript.tsserverRequest',
            arguments: ['geterr', { delay: 0, files }, { isAsync: true, lowPriority: true }]
        }
    }

    function executeCommandCalls(): unknown[][] {
        return vtslsConn.sendRequest.mock.calls.filter(([method]) => method === 'workspace/executeCommand')
    }

    function openDocument(uri: string, languageId: string, version: number, text: string): void {
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri, languageId, version, text } })
    }

    beforeEach(async () => {
        vi.useFakeTimers()
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)
        vtslsConn.sendRequest.mockClear()
        vi.mocked(logger.debug).mockClear()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it.each([
        ['ts', 'typescript'],
        ['tsx', 'typescriptreact'],
        ['mts', 'typescript'],
        ['cts', 'typescript'],
        ['js', 'javascript'],
        ['jsx', 'javascriptreact'],
        ['mjs', 'javascript'],
        ['cjs', 'javascript']
    ])('nudges diagnostics with a debounced geterr request for a first-opened .%s file', async (extension, languageId) => {
        // The client's per-URI version counter survives eviction and restarts.
        openDocument(`file:///workspace/stores/estimates.${extension}`, languageId, 4, 'export const count: string = 1\n')

        await vi.advanceTimersByTimeAsync(99)
        expect(executeCommandCalls()).toEqual([])

        await vi.advanceTimersByTimeAsync(1)
        expect(executeCommandCalls()).toEqual([['workspace/executeCommand', geterrCommand([`/workspace/stores/estimates.${extension}`])]])
    })

    it('includes already-open script and Vue documents so open dependents are re-checked', async () => {
        openDocument(
            'file:///workspace/components/LoanAmount.vue',
            'vue',
            1,
            '<script setup lang="ts">\nimport { count } from "../stores/estimates"\n</script>\n'
        )
        openDocument('file:///workspace/stores/totals.ts', 'typescript', 2, 'import { count } from "./estimates"\nexport const total: number = count\n')
        await vi.runAllTimersAsync()
        vtslsConn.sendRequest.mockClear()

        openDocument('file:///workspace/stores/estimates.ts', 'typescript', 3, 'export const count: string = "1"\n')
        await vi.advanceTimersByTimeAsync(100)

        expect(executeCommandCalls()).toEqual([
            [
                'workspace/executeCommand',
                geterrCommand(['/workspace/stores/estimates.ts', '/workspace/components/LoanAmount.vue', '/workspace/stores/totals.ts'])
            ]
        ])
    })

    it('sends a single geterr and no dependent-file discovery, since a query-open looks the same as a first edit', async () => {
        openDocument('file:///workspace/stores/estimates.ts', 'typescript', 1, 'export function count(amount: string) {\n  return amount\n}\n')

        await vi.runAllTimersAsync()

        expect(executeCommandCalls()).toEqual([['workspace/executeCommand', geterrCommand(['/workspace/stores/estimates.ts'])]])
        expect(vtslsConn.sendRequest.mock.calls.filter(([method]) => method === 'textDocument/references')).toEqual([])
    })

    it('skips the nudge when vtsls already published diagnostics for the opened file on its own', async () => {
        const uri = 'file:///workspace/stores/estimates.ts'
        openDocument(uri, 'typescript', 1, 'export const count: string = 1\n')

        await vi.advanceTimersByTimeAsync(50)
        vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] })
        await vi.runAllTimersAsync()

        expect(executeCommandCalls()).toEqual([])
        expect(logger.debug).toHaveBeenCalledWith('proxy', expect.stringContaining(`${uri} diagnostics nudge skipped reason=fresh-vtsls-diagnostics`))
    })

    it('does not nudge when the first-opened document is closed before the debounce elapses', async () => {
        const uri = 'file:///workspace/stores/estimates.ts'
        openDocument(uri, 'typescript', 1, 'export const count: string = 1\n')
        upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })

        await vi.runAllTimersAsync()

        expect(executeCommandCalls()).toEqual([])
    })

    it('does not nudge for a first-opened document that is neither script nor Vue', async () => {
        openDocument('file:///workspace/package.json', 'json', 1, '{}\n')

        await vi.runAllTimersAsync()

        expect(executeCommandCalls()).toEqual([])
    })
})
