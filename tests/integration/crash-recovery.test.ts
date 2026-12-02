import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { TextDocumentSyncKind } from 'vscode-languageserver-protocol'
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

import { createMockConnection, createDeferred, type MockConnection } from './helpers/harness.js'
import { DownstreamRequestTimeoutError, RestartSkippedError } from '@src/proxy-types.js'

const { setupProxy } = await import('@src/proxy.js')

describe('crash recovery', () => {
    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }

    // Tests that exhaust the retry budget now end in the proxy's fatal exit path;
    // keep it from reaching the real process.exit.
    let exitSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    })

    afterEach(async () => {
        vi.useRealTimers()
        await new Promise((resolve) => setTimeout(resolve, 10))
        exitSpy.mockRestore()
    })

    async function flushRecovery() {
        await new Promise<void>((r) => setTimeout(r, 0))
        await Promise.resolve()
    }

    async function initProxy(
        upstream: MockConnection,
        vtslsConn: MockConnection,
        vueLsConn: MockConnection,
        spawnVtsls?: () => MockConnection,
        spawnVueLs?: () => MockConnection
    ) {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: spawnVtsls ? () => spawnVtsls() as unknown as MessageConnection : undefined,
            spawnVueLs: spawnVueLs ? () => spawnVueLs() as unknown as MessageConnection : undefined,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)
    }

    it('restarts vtsls after crash and calls listen on new connection', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()
        const spawnVtsls = vi.fn().mockReturnValue(newVtsls)

        await initProxy(upstream, vtslsConn, vueLsConn, () => spawnVtsls())

        vtslsConn.triggerClose()
        await flushRecovery()

        expect(spawnVtsls).toHaveBeenCalledOnce()
        expect(newVtsls.listen).toHaveBeenCalled()
    })

    it('re-initializes vtsls with original params after restart', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()

        await initProxy(upstream, vtslsConn, vueLsConn, () => newVtsls)

        vtslsConn.triggerClose()
        await flushRecovery()

        const initCall = (newVtsls.sendRequest.mock.calls as [string, unknown][]).find(([method]) => method === 'initialize')
        expect(initCall).toBeDefined()
        expect(initCall![1]).toMatchObject({ rootUri: 'file:///workspace' })
    })

    it('clears stored vtsls diagnostics on recovery so merges do not blend pre-crash entries', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()

        await initProxy(upstream, vtslsConn, vueLsConn, () => newVtsls)

        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: { uri: 'file:///App.vue', languageId: 'vue', version: 1, text: '<template/>' }
        })
        vtslsConn.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///App.vue',
            diagnostics: [
                {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
                    message: 'Pre-crash TS error'
                }
            ]
        })

        vtslsConn.triggerClose()
        await flushRecovery()

        upstream.sendNotification.mockClear()
        vueLsConn.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///App.vue',
            diagnostics: []
        })

        const publish = upstream.sendNotification.mock.calls.find(([method]) => method === 'textDocument/publishDiagnostics')
        expect(publish).toBeDefined()
        expect((publish![1] as { diagnostics: unknown[] }).diagnostics).toEqual([])
    })

    it('clears stored vue_ls diagnostics on recovery so merges do not blend pre-crash entries', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVueLs = createMockConnection()

        await initProxy(upstream, vtslsConn, vueLsConn, undefined, () => newVueLs)

        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: { uri: 'file:///App.vue', languageId: 'vue', version: 1, text: '<template/>' }
        })
        vueLsConn.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///App.vue',
            diagnostics: [
                {
                    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
                    message: 'Pre-crash Vue error'
                }
            ]
        })

        vueLsConn.triggerClose()
        await flushRecovery()

        upstream.sendNotification.mockClear()
        vtslsConn.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///App.vue',
            diagnostics: []
        })

        const publish = upstream.sendNotification.mock.calls.find(([method]) => method === 'textDocument/publishDiagnostics')
        expect(publish).toBeDefined()
        expect((publish![1] as { diagnostics: unknown[] }).diagnostics).toEqual([])
    })

    it('replays all open documents to restarted vtsls', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()

        await initProxy(upstream, vtslsConn, vueLsConn, () => newVtsls)

        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: {
                uri: 'file:///foo.ts',
                languageId: 'typescript',
                version: 1,
                text: 'hello'
            }
        })
        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: {
                uri: 'file:///App.vue',
                languageId: 'vue',
                version: 1,
                text: '<template/>'
            }
        })

        vtslsConn.triggerClose()
        await flushRecovery()

        const didOpenCalls = (newVtsls.sendNotification.mock.calls as [string, unknown][]).filter(([method]) => method === 'textDocument/didOpen')
        const uris = didOpenCalls.map(([, p]) => (p as { textDocument: { uri: string } }).textDocument.uri)
        expect(uris).toContain('file:///foo.ts')
        expect(uris).toContain('file:///App.vue')
    })

    it('restarts vue_ls after crash and re-establishes tsserver/request handler', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVueLs = createMockConnection()
        const spawnVueLs = vi.fn().mockReturnValue(newVueLs)

        await initProxy(upstream, vtslsConn, vueLsConn, undefined, () => spawnVueLs())

        vueLsConn.triggerClose()
        await flushRecovery()

        expect(spawnVueLs).toHaveBeenCalledOnce()
        expect(newVueLs.sendRequest).toHaveBeenCalledWith('initialize', expect.anything())
        expect(newVueLs.onNotification).toHaveBeenCalledWith('tsserver/request', expect.any(Function))
    })

    it('keeps vue_ls blocked through a failed vtsls attempt and bridges only through the published retry', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const failedVtsls = createMockConnection()
        const recoveredVtsls = createMockConnection()
        const recoveredVueLs = createMockConnection()
        failedVtsls.sendRequest.mockImplementation((method: string) =>
            method === 'initialize' ? Promise.reject(new Error('first vtsls initialize failed')) : Promise.resolve({ body: 'wrong bridge' })
        )
        recoveredVtsls.sendRequest.mockImplementation((method: string) =>
            method === 'workspace/executeCommand' ? Promise.resolve({ body: 'healthy bridge' }) : Promise.resolve({ capabilities: {} })
        )
        recoveredVueLs.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'initialize') {
                recoveredVueLs.triggerNotification('tsserver/request', [91, 'geterr', { files: [] }])
            }
            return { capabilities: {} }
        })
        const spawnVtsls = vi
            .fn()
            .mockReturnValueOnce(failedVtsls as unknown as MessageConnection)
            .mockReturnValueOnce(recoveredVtsls as unknown as MessageConnection)
        const spawnVueLs = vi.fn().mockReturnValue(recoveredVueLs as unknown as MessageConnection)

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls,
            spawnVueLs,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        vueLsConn.triggerClose()
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect(spawnVueLs).toHaveBeenCalledOnce()
        const recoveredVtslsInitOrder = recoveredVtsls.sendRequest.mock.invocationCallOrder[0]!
        const recoveredVueInitOrder = recoveredVueLs.sendRequest.mock.invocationCallOrder[0]!
        expect(recoveredVtslsInitOrder).toBeLessThan(recoveredVueInitOrder)
        expect(failedVtsls.sendRequest).not.toHaveBeenCalledWith('workspace/executeCommand', expect.anything())
        expect(recoveredVtsls.sendRequest).toHaveBeenCalledWith('workspace/executeCommand', expect.anything())
        expect(recoveredVueLs.sendNotification).toHaveBeenCalledWith('tsserver/response', [91, 'healthy bridge'])
    })

    it('replays only .vue documents to restarted vue_ls', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVueLs = createMockConnection()

        await initProxy(upstream, vtslsConn, vueLsConn, undefined, () => newVueLs)

        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: {
                uri: 'file:///foo.ts',
                languageId: 'typescript',
                version: 1,
                text: 'ts content'
            }
        })
        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: {
                uri: 'file:///App.vue',
                languageId: 'vue',
                version: 1,
                text: '<template/>'
            }
        })

        vueLsConn.triggerClose()
        await flushRecovery()

        const didOpenCalls = (newVueLs.sendNotification.mock.calls as [string, unknown][]).filter(([method]) => method === 'textDocument/didOpen')
        expect(didOpenCalls).toHaveLength(1)
        expect((didOpenCalls[0]![1] as { textDocument: { uri: string } }).textDocument.uri).toBe('file:///App.vue')
    })

    it('stops restarting vtsls after retry cap is reached', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()

        const createdConns: MockConnection[] = []
        const spawnVtsls = vi.fn(() => {
            const conn = createMockConnection()
            createdConns.push(conn)
            return conn as unknown as MessageConnection
        })

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls,
            delayMs: 0,
            maxRestarts: 3
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        await flushRecovery()
        createdConns[0]!.triggerClose()
        await flushRecovery()
        createdConns[1]!.triggerClose()
        await flushRecovery()

        createdConns[2]!.triggerClose()
        await flushRecovery()

        expect(spawnVtsls).toHaveBeenCalledTimes(3)
    })

    it('sends window/showMessage error when retry cap is exceeded', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()

        const createdConns: MockConnection[] = []
        const spawnVtsls = vi.fn(() => {
            const conn = createMockConnection()
            createdConns.push(conn)
            return conn as unknown as MessageConnection
        })

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls,
            delayMs: 0,
            maxRestarts: 3
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        await flushRecovery()
        createdConns[0]!.triggerClose()
        await flushRecovery()
        createdConns[1]!.triggerClose()
        await flushRecovery()
        createdConns[2]!.triggerClose()
        await flushRecovery()

        expect(upstream.sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({
                type: 1,
                message: expect.stringContaining('vtsls')
            })
        )
    })

    it('restarts vtsls and retries a timed out request once', async () => {
        vi.useFakeTimers()
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()
        const pending = createDeferred<unknown>()

        vtslsConn.sendRequest.mockImplementation(async (method: string, params?: unknown) => {
            if (method === 'initialize') return { capabilities: {} }
            if (method === 'textDocument/hover') return pending.promise
            return { capabilities: {}, method, params }
        })
        newVtsls.sendRequest.mockImplementation(async (method: string, params?: unknown) => {
            if (method === 'initialize') return { capabilities: {} }
            if (method === 'textDocument/hover') {
                return { contents: 'recovered hover', method, params }
            }
            return { capabilities: {}, method, params }
        })

        const killVtsls = vi.fn(() => {
            vtslsConn.triggerClose()
        })

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: () => newVtsls as unknown as MessageConnection,
            killVtsls,
            delayMs: 0,
            requestTimeoutMs: 25
        })
        await upstream.triggerRequest('initialize', initParams)

        const requestPromise = upstream.triggerRequest('textDocument/hover', {
            textDocument: { uri: 'file:///workspace/src/app.ts' },
            position: { line: 0, character: 0 }
        })

        await vi.runAllTimersAsync()
        await Promise.resolve()

        const result = await requestPromise
        expect(killVtsls).toHaveBeenCalledOnce()
        expect(newVtsls.sendRequest).toHaveBeenCalledWith('textDocument/hover', {
            textDocument: { uri: 'file:///workspace/src/app.ts' },
            position: { line: 0, character: 0 }
        })
        expect(result).toEqual(
            expect.objectContaining({
                contents: 'recovered hover'
            })
        )
        vi.useRealTimers()
    })

    it('sends tsserver/response null and recovers when a bridged request times out', async () => {
        vi.useFakeTimers()
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()
        const pending = createDeferred<unknown>()

        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'initialize') return { capabilities: {} }
            if (method === 'workspace/executeCommand') return pending.promise
            return { capabilities: {} }
        })
        newVtsls.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'initialize') return { capabilities: {} }
            if (method === 'workspace/executeCommand') return { body: null }
            return { capabilities: {} }
        })

        const killVtsls = vi.fn(() => {
            vtslsConn.triggerClose()
        })

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: () => newVtsls as unknown as MessageConnection,
            killVtsls,
            delayMs: 0,
            requestTimeoutMs: 25
        })
        await upstream.triggerRequest('initialize', initParams)

        vueLsConn.triggerNotification('tsserver/request', [77, 'getDefinition', { file: 'App.vue' }])
        await vi.runAllTimersAsync()
        await Promise.resolve()

        expect(killVtsls).toHaveBeenCalledOnce()
        expect(vueLsConn.sendNotification).toHaveBeenCalledWith('tsserver/response', [77, null])
        vi.useRealTimers()
    })

    it('ignores stale close events from previously replaced vtsls connections', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const newVtsls = createMockConnection()
        const newerVtsls = createMockConnection()
        const spawnVtsls = vi
            .fn()
            .mockReturnValueOnce(newVtsls as unknown as MessageConnection)
            .mockReturnValueOnce(newerVtsls as unknown as MessageConnection)

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        await flushRecovery()

        expect(spawnVtsls).toHaveBeenCalledTimes(1)

        vtslsConn.triggerClose()
        await flushRecovery()

        expect(spawnVtsls).toHaveBeenCalledTimes(1)
    })
})

describe('unrecoverable child server', () => {
    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }

    let exitSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        vi.mocked(logger.closeFileLogging).mockReset().mockResolvedValue(undefined)
    })

    afterEach(async () => {
        await settle()
        exitSpy.mockRestore()
        vi.mocked(logger.closeFileLogging).mockReset().mockResolvedValue(undefined)
    })

    function settle(ms = 20): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms))
    }

    type Server = 'vtsls' | 'vueLs'
    type SpawnedChild = { conn: MessageConnection; kill: () => void }
    type Replacements = { spawn: Mock<() => SpawnedChild>; created: MockConnection[]; kills: Array<Mock<() => void>> }

    /** Replacement children that initialize fine; each can be crashed by the test. */
    function healthyReplacements(): Replacements {
        const created: MockConnection[] = []
        const kills: Array<Mock<() => void>> = []
        const spawn = vi.fn<() => SpawnedChild>(() => {
            const conn = createMockConnection()
            const kill = vi.fn<() => void>()
            created.push(conn)
            kills.push(kill)
            return { conn: conn as unknown as MessageConnection, kill }
        })
        return { spawn, created, kills }
    }

    /** Replacement children that never manage to initialize. */
    function failingReplacements(): Replacements {
        const replacements = healthyReplacements()
        const spawn = vi.fn<() => SpawnedChild>(() => {
            const spawned = replacements.spawn()
            replacements.created[replacements.created.length - 1]!.sendRequest.mockRejectedValue(new Error('replacement initialize failed'))
            return spawned
        })
        return { ...replacements, spawn }
    }

    async function startProxy(options: {
        spawnVtsls?: () => SpawnedChild
        spawnVueLs?: () => SpawnedChild
        maxRestarts?: number
        shutdownTimeoutMs?: number
        requestTimeoutMs?: number
    }): Promise<{
        upstream: MockConnection
        vtsls: MockConnection
        vueLs: MockConnection
        killVtsls: Mock<() => void>
        killVueLs: Mock<() => void>
    }> {
        const upstream = createMockConnection()
        const vtsls = createMockConnection()
        const vueLs = createMockConnection()
        const killVtsls = vi.fn<() => void>()
        const killVueLs = vi.fn<() => void>()
        setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
            spawnVtsls: options.spawnVtsls,
            spawnVueLs: options.spawnVueLs,
            killVtsls,
            killVueLs,
            delayMs: 0,
            maxRestarts: options.maxRestarts,
            shutdownTimeoutMs: options.shutdownTimeoutMs,
            requestTimeoutMs: options.requestTimeoutMs
        })
        await upstream.triggerRequest('initialize', initParams)
        return { upstream, vtsls, vueLs, killVtsls, killVueLs }
    }

    function callsOf(mock: ReturnType<typeof vi.fn>, method: string): unknown[][] {
        return mock.mock.calls.filter(([calledMethod]) => calledMethod === method)
    }

    function expectCleanCrashExit(upstream: MockConnection, survivor: MockConnection, crashedServerName: string): void {
        // The surviving child gets the normal LSP shutdown sequence, exactly once.
        expect(callsOf(survivor.sendRequest, 'shutdown')).toHaveLength(1)
        expect(callsOf(survivor.sendNotification, 'exit')).toHaveLength(1)
        expect(logger.closeFileLogging).toHaveBeenCalledOnce()
        // Non-zero: the client only treats a non-zero exit (or a signal) as a crash
        // it should restart from; exit code 0 would leave it believing the server is up.
        expect(exitSpy).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledWith(1)
        expect(vi.mocked(logger.closeFileLogging).mock.invocationCallOrder[0]!).toBeLessThan(exitSpy.mock.invocationCallOrder[0]!)

        const messages = callsOf(upstream.sendNotification, 'window/showMessage') as Array<[string, { type: number; message: string }]>
        expect(messages).toHaveLength(1)
        expect(messages[0]![1]).toEqual({ type: 1, message: expect.stringContaining(crashedServerName) })
        expect(messages[0]![1].message).toContain('exiting so the client can restart it')
        expect(messages[0]![1].message).not.toContain('reload your editor')
    }

    describe('vtsls', () => {
        it('shuts down vue_ls and exits 1 when crashes exhaust the restart window', async () => {
            const replacements = healthyReplacements()
            const proxy = await startProxy({ spawnVtsls: replacements.spawn, maxRestarts: 3 })

            proxy.vtsls.triggerClose()
            await settle(5)
            for (let i = 0; i < 3; i++) {
                expect(exitSpy).not.toHaveBeenCalled()
                replacements.created[i]!.triggerClose()
                await settle(5)
            }
            await settle()

            expect(replacements.spawn).toHaveBeenCalledTimes(3)
            expectCleanCrashExit(proxy.upstream, proxy.vueLs, 'vtsls')
        })

        it('shuts down vue_ls and exits 1 when replacements keep failing to initialize', async () => {
            const replacements = failingReplacements()
            const proxy = await startProxy({ spawnVtsls: replacements.spawn, maxRestarts: 2 })
            // A crashed child's connection is closed: vscode-jsonrpc throws synchronously.
            proxy.vtsls.sendRequest.mockImplementation(() => {
                throw new Error('Connection is closed.')
            })

            proxy.vtsls.triggerClose()
            await settle()

            expect(replacements.spawn).toHaveBeenCalledTimes(2)
            for (const kill of replacements.kills) {
                expect(kill).toHaveBeenCalledOnce()
            }
            expectCleanCrashExit(proxy.upstream, proxy.vueLs, 'vtsls')
        })

        it('kills a vue_ls that does not answer shutdown before exiting 1', async () => {
            const replacements = failingReplacements()
            const proxy = await startProxy({ spawnVtsls: replacements.spawn, maxRestarts: 1, shutdownTimeoutMs: 0 })
            proxy.vueLs.sendRequest.mockImplementation(() => new Promise(() => {}))

            proxy.vtsls.triggerClose()
            await settle()

            expect(proxy.killVueLs).toHaveBeenCalled()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        it('still exits 1, once, when the upstream closes while the fatal shutdown is waiting on vue_ls', async () => {
            const replacements = failingReplacements()
            const proxy = await startProxy({ spawnVtsls: replacements.spawn, maxRestarts: 1 })
            proxy.vueLs.sendRequest.mockImplementation(() => new Promise(() => {}))

            proxy.vtsls.triggerClose()
            await settle()
            // vue_ls is wedged on shutdown (default 5s timeout), so no exit yet.
            expect(exitSpy).not.toHaveBeenCalled()

            proxy.upstream.triggerClose()
            await settle()

            expect(proxy.killVtsls).toHaveBeenCalled()
            expect(proxy.killVueLs).toHaveBeenCalled()
            expect(logger.closeFileLogging).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })
    })

    describe('vue-language-server', () => {
        const tsHover = { textDocument: { uri: 'file:///workspace/src/app.ts' }, position: { line: 0, character: 0 } }
        const vueImplementation = { textDocument: { uri: 'file:///workspace/src/App.vue' }, position: { line: 1, character: 7 } }

        /** vue_ls is gone for good, but everything vtsls serves keeps working. */
        async function expectVueLsLostButProxyUp(proxy: Awaited<ReturnType<typeof startProxy>>): Promise<void> {
            expect(exitSpy).not.toHaveBeenCalled()
            expect(logger.closeFileLogging).not.toHaveBeenCalled()
            expect(callsOf(proxy.vtsls.sendRequest, 'shutdown')).toHaveLength(0)
            expect(callsOf(proxy.vtsls.sendNotification, 'exit')).toHaveLength(0)
            expect(proxy.killVtsls).not.toHaveBeenCalled()

            const messages = callsOf(proxy.upstream.sendNotification, 'window/showMessage') as Array<[string, { type: number; message: string }]>
            expect(messages).toHaveLength(1)
            expect(messages[0]![1]).toEqual({
                type: 1,
                message: expect.stringContaining('vue-language-server could not be restarted')
            })
            expect(messages[0]![1].message).toContain('Vue document symbols and template diagnostics are unavailable until the proxy is restarted')
            expect(messages[0]![1].message).not.toContain('exiting')
            expect(logger.error).toHaveBeenCalledWith('proxy', expect.stringContaining('vue_ls recovery abandoned'))

            // vtsls still answers, for script files and for .vue files alike.
            proxy.vtsls.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'textDocument/hover') return { contents: 'served by vtsls' }
                if (method === 'textDocument/implementation')
                    return [{ uri: 'file:///workspace/src/impl.ts', range: { start: tsHover.position, end: tsHover.position } }]
                return null
            })
            await expect(proxy.upstream.triggerRequest('textDocument/hover', tsHover)).resolves.toEqual(
                expect.objectContaining({ contents: 'served by vtsls' })
            )
            await proxy.upstream.triggerRequest('textDocument/implementation', vueImplementation)
            expect(proxy.vtsls.sendRequest).toHaveBeenCalledWith(
                'textDocument/implementation',
                expect.objectContaining({ position: vueImplementation.position })
            )

            await settle()
            expect(exitSpy).not.toHaveBeenCalled()
        }

        function openVueDocument(proxy: Awaited<ReturnType<typeof startProxy>>): void {
            proxy.upstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: vueImplementation.textDocument.uri,
                    languageId: 'vue',
                    version: 1,
                    text: '<script setup lang="ts">\nconst a = 1\n</script>\n'
                }
            })
        }

        it('keeps running on vtsls, with one message, when vue_ls crashes exhaust the restart window', async () => {
            const replacements = healthyReplacements()
            const proxy = await startProxy({ spawnVueLs: replacements.spawn, maxRestarts: 3 })
            openVueDocument(proxy)
            vi.mocked(logger.error).mockClear()

            proxy.vueLs.triggerClose()
            await settle(5)
            for (let i = 0; i < 3; i++) {
                replacements.created[i]!.triggerClose()
                await settle(5)
            }
            await settle()

            expect(replacements.spawn).toHaveBeenCalledTimes(3)
            await expectVueLsLostButProxyUp(proxy)
        })

        it('keeps running on vtsls, with one message, when vue_ls replacements keep failing to initialize', async () => {
            const replacements = failingReplacements()
            const proxy = await startProxy({ spawnVueLs: replacements.spawn, maxRestarts: 2 })
            openVueDocument(proxy)
            vi.mocked(logger.error).mockClear()

            proxy.vueLs.triggerClose()
            await settle()

            expect(replacements.spawn).toHaveBeenCalledTimes(2)
            for (const kill of replacements.kills) {
                expect(kill).toHaveBeenCalledOnce()
            }
            await expectVueLsLostButProxyUp(proxy)
        })
    })

    describe.each([
        { server: 'vtsls' as Server, survivor: 'vueLs' as Server },
        { server: 'vueLs' as Server, survivor: 'vtsls' as Server }
    ])('$server recovering', ({ server, survivor }) => {
        it('keeps running after a successful recovery', async () => {
            const replacements = healthyReplacements()
            const proxy = await startProxy({
                ...(server === 'vtsls' ? { spawnVtsls: replacements.spawn } : { spawnVueLs: replacements.spawn }),
                maxRestarts: 3
            })

            proxy[server].triggerClose()
            await settle()

            expect(replacements.spawn).toHaveBeenCalledOnce()
            expect(exitSpy).not.toHaveBeenCalled()
            expect(logger.closeFileLogging).not.toHaveBeenCalled()
            expect(callsOf(proxy[survivor].sendRequest, 'shutdown')).toHaveLength(0)
            expect(callsOf(proxy[survivor].sendNotification, 'exit')).toHaveLength(0)
            expect(callsOf(replacements.created[0]!.sendRequest, 'shutdown')).toHaveLength(0)
            expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(0)
        })
    })

    describe.each([
        { server: 'vtsls' as Server, method: 'textDocument/hover', uri: 'file:///workspace/src/app.ts', languageId: 'typescript' },
        { server: 'vueLs' as Server, method: 'textDocument/documentSymbol', uri: 'file:///workspace/src/App.vue', languageId: 'vue' }
    ])('$server restart refused while the child is alive', ({ server, method, uri, languageId }) => {
        it('skips the restart and leaves the live child in service instead of exiting or reporting it lost', async () => {
            // Every child here is alive but too slow for `method`; each timed-out request
            // forces one restart, and the fourth inside the window is refused.
            const hang = (conn: MockConnection): void => {
                conn.sendRequest.mockImplementation((requested: string) =>
                    requested === method ? new Promise(() => {}) : Promise.resolve({ capabilities: {} })
                )
            }
            const created: MockConnection[] = []
            const kills: Array<Mock<() => void>> = []
            const spawn = vi.fn<() => SpawnedChild>(() => {
                const conn = createMockConnection()
                hang(conn)
                const kill = vi.fn<() => void>(() => conn.triggerClose())
                created.push(conn)
                kills.push(kill)
                return { conn: conn as unknown as MessageConnection, kill }
            })
            const proxy = await startProxy({ ...(server === 'vtsls' ? { spawnVtsls: spawn } : { spawnVueLs: spawn }), maxRestarts: 3, requestTimeoutMs: 20 })
            hang(proxy[server])
            ;(server === 'vtsls' ? proxy.killVtsls : proxy.killVueLs).mockImplementation(() => proxy[server].triggerClose())
            proxy.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text: 'const a = 1\n' } })
            const params = { textDocument: { uri }, position: { line: 0, character: 6 } }

            for (let i = 0; i < 3; i++) {
                await expect(proxy.upstream.triggerRequest(method, params)).rejects.toThrow('timed out')
                expect(spawn).toHaveBeenCalledTimes(i + 1)
            }
            vi.mocked(logger.warn).mockClear()
            // The child was left running, so what the client is told is that its request
            // timed out — not that a restart was skipped.
            const refused = await proxy.upstream.triggerRequest(method, params).then(
                () => null,
                (error: unknown) => error
            )
            expect(refused).toBeInstanceOf(DownstreamRequestTimeoutError)
            expect(refused).not.toBeInstanceOf(RestartSkippedError)
            expect((refused as Error).message).toContain('timed out')
            await settle()

            const live = created[2]!
            expect(spawn).toHaveBeenCalledTimes(3)
            expect(kills[2]).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
            expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(0)
            expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('restart skipped'))

            // Still fully in service: it answers requests and its diagnostics are forwarded.
            const answer = method === 'textDocument/hover' ? { contents: 'answered by the live child' } : [{ name: 'answered by the live child', kind: 1 }]
            live.sendRequest.mockImplementation(async (requested: string) => (requested === method ? answer : null))
            await expect(proxy.upstream.triggerRequest(method, params)).resolves.toEqual(answer)
            proxy.upstream.sendNotification.mockClear()
            live.triggerNotification('textDocument/publishDiagnostics', {
                uri,
                version: 1,
                diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'from the live child' }]
            })
            expect(proxy.upstream.sendNotification).toHaveBeenCalledWith(
                'textDocument/publishDiagnostics',
                expect.objectContaining({ diagnostics: [expect.objectContaining({ message: 'from the live child' })] })
            )
        })
    })

    describe('vue_ls lost for good, with connections that throw once closed', () => {
        // Real vscode-jsonrpc throws synchronously from sendRequest/sendNotification on a
        // closed connection; these tests opt the vue_ls mocks into that behavior.
        const vueUri = 'file:///workspace/src/App.vue'
        const stateUri = 'file:///workspace/src/state.ts'
        const vueText = [
            '<script setup lang="ts">',
            "import { count } from './state'",
            'const total = count',
            '</script>',
            '',
            '<template>',
            '  <p>{{ total }}</p>',
            '</template>',
            ''
        ].join('\n')
        const scriptPosition = { line: 2, character: 16 }
        const templatePosition = { line: 6, character: 10 }
        const stateLocation = { uri: stateUri, range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } } }
        const unavailable = 'vue-language-server is unavailable until the proxy is restarted'

        type LostProxy = {
            upstream: MockConnection
            vtsls: MockConnection
            vueLs: MockConnection
            spawnVueLs: Mock<() => SpawnedChild>
            killVtsls: Mock<() => void>
        }

        function showMessages(proxy: LostProxy): string[] {
            return (callsOf(proxy.upstream.sendNotification, 'window/showMessage') as Array<[string, { message: string }]>).map(([, params]) => params.message)
        }

        function abandonedLogs(): unknown[][] {
            return vi.mocked(logger.error).mock.calls.filter(([, message]) => String(message).includes('vue_ls recovery abandoned'))
        }

        function expectLostExactlyOnce(proxy: LostProxy, spawns: number): void {
            expect(showMessages(proxy)).toEqual([expect.stringContaining('vue-language-server could not be restarted')])
            expect(abandonedLogs()).toHaveLength(1)
            expect(proxy.spawnVueLs).toHaveBeenCalledTimes(spawns)
            expect(proxy.killVtsls).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
        }

        async function startProxyWith(
            spawnVueLs: Mock<() => SpawnedChild>,
            options: { requestTimeoutMs?: number; stabilityWindowMs?: number } = {}
        ): Promise<LostProxy> {
            vi.mocked(logger.error).mockClear()
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection({ throwAfterClose: true })
            const killVtsls = vi.fn<() => void>()
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVueLs,
                killVtsls,
                delayMs: 0,
                maxRestarts: 3,
                requestTimeoutMs: options.requestTimeoutMs,
                stabilityWindowMs: options.stabilityWindowMs
            })
            await upstream.triggerRequest('initialize', initParams)
            upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: vueUri, languageId: 'vue', version: 1, text: vueText } })
            return { upstream, vtsls, vueLs, spawnVueLs, killVtsls }
        }

        /** vue_ls crashes and every respawn fails: lost after three attempts. */
        async function startWithLostVueLs(): Promise<LostProxy> {
            const proxy = await startProxyWith(
                vi.fn<() => SpawnedChild>(() => {
                    throw new Error('spawn failed')
                })
            )
            proxy.vueLs.triggerClose()
            await settle()
            expectLostExactlyOnce(proxy, 3)
            return proxy
        }

        /** Replacements that start fine and throw like real connections once they close. */
        function crashableReplacements(): Replacements {
            const created: MockConnection[] = []
            const kills: Array<Mock<() => void>> = []
            const spawn = vi.fn<() => SpawnedChild>(() => {
                const conn = createMockConnection({ throwAfterClose: true })
                const kill = vi.fn<() => void>()
                created.push(conn)
                kills.push(kill)
                return { conn: conn as unknown as MessageConnection, kill }
            })
            return { spawn, created, kills }
        }

        it('finishes the .vue definition ladder on vtsls when the vue_ls step has nothing to give', async () => {
            const proxy = await startWithLostVueLs()
            // vtsls has nothing at first and resolves the symbol on the ladder's retry,
            // which only runs if the vue_ls step in between did not fail the request.
            let definitionCalls = 0
            proxy.vtsls.sendRequest.mockImplementation(async (method: string) => {
                if (method !== 'textDocument/definition') return null
                definitionCalls += 1
                return definitionCalls === 1 ? [] : [stateLocation]
            })
            vi.mocked(logger.warn).mockClear()

            const result = await proxy.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: vueUri }, position: scriptPosition })

            expect(result).toEqual([stateLocation])
            expect(definitionCalls).toBeGreaterThan(1)
            expect(logger.warn).not.toHaveBeenCalledWith('proxy', expect.stringContaining('restarting vue_ls'))
            expectLostExactlyOnce(proxy, 3)
        })

        it('finishes a template hover through the definition-backed fallback when the vue_ls step has nothing to give', async () => {
            const proxy = await startWithLostVueLs()
            proxy.vtsls.sendRequest.mockImplementation(async (method: string, params: { textDocument?: { uri?: string } }) => {
                if (method === 'textDocument/definition') return [stateLocation]
                if (method === 'textDocument/hover') return params.textDocument?.uri === stateUri ? { contents: 'const count: number' } : null
                return null
            })

            const result = await proxy.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: vueUri }, position: templatePosition })

            expect(result).toEqual({ contents: 'const count: number' })
            expectLostExactlyOnce(proxy, 3)
        })

        it('fails a .vue documentSymbol at once with a clear error', async () => {
            const proxy = await startWithLostVueLs()
            const startedAt = Date.now()

            await expect(proxy.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: vueUri } })).rejects.toThrow(unavailable)

            expect(Date.now() - startedAt).toBeLessThan(1000)
            expectLostExactlyOnce(proxy, 3)
        })

        it('stops sending .vue document notifications to the lost vue_ls, without a warning per message, and keeps vtsls in sync', async () => {
            vi.mocked(logger.debug).mockClear()
            const proxy = await startWithLostVueLs()
            const stoppedLogs = vi
                .mocked(logger.debug)
                .mock.calls.filter(([, message]) => String(message).includes('notifications to vue_ls are stopped')).length
            proxy.vueLs.sendNotification.mockClear()
            proxy.vtsls.sendNotification.mockClear()
            vi.mocked(logger.warn).mockClear()
            const otherVueUri = 'file:///workspace/src/Other.vue'
            // One line longer, so the didChange that follows has to be ranged from the stored text.
            const changedText = `${vueText}<style></style>\n`

            proxy.upstream.triggerNotification('textDocument/didChange', { textDocument: { uri: vueUri, version: 2 }, contentChanges: [{ text: changedText }] })
            proxy.upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: vueUri } })
            // Already open: forwarded as a full-document didChange over the stored text.
            proxy.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: vueUri, languageId: 'vue', version: 3, text: vueText } })
            proxy.upstream.triggerNotification('textDocument/didClose', { textDocument: { uri: vueUri } })
            proxy.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: otherVueUri, languageId: 'vue', version: 1, text: vueText } })
            await settle()

            expect(proxy.vueLs.sendNotification).not.toHaveBeenCalled()
            expect(logger.warn).not.toHaveBeenCalledWith('proxy', expect.stringContaining('dropped'))
            expect(proxy.vtsls.sendNotification.mock.calls.map(([method]) => method)).toEqual(
                expect.arrayContaining(['textDocument/didChange', 'textDocument/didSave', 'textDocument/didClose', 'textDocument/didOpen'])
            )
            const vtslsChanges = callsOf(proxy.vtsls.sendNotification, 'textDocument/didChange') as Array<
                [string, { textDocument: { uri: string; version: number }; contentChanges: Array<{ range?: unknown; text: string }> }]
            >
            expect(vtslsChanges.map(([, params]) => params)).toEqual([
                {
                    textDocument: { uri: vueUri, version: 2 },
                    contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 8, character: 0 } }, text: changedText }]
                },
                {
                    textDocument: { uri: vueUri, version: 3 },
                    contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, text: vueText }]
                }
            ])
            expect(callsOf(proxy.vtsls.sendNotification, 'textDocument/didOpen')).toEqual([
                ['textDocument/didOpen', { textDocument: { uri: otherVueUri, languageId: 'vue', version: 1, text: vueText } }]
            ])
            expectLostExactlyOnce(proxy, 3)
            // Said once, when vue_ls was given up on.
            expect(stoppedLogs).toBe(1)
        })

        describe('vtsls afterwards', () => {
            // Losing vue_ls must not change anything about how vtsls is looked after.
            async function startWithLostVueLsAndVtslsSpawner(spawnVtsls: Mock<() => SpawnedChild>): Promise<LostProxy> {
                vi.mocked(logger.error).mockClear()
                const upstream = createMockConnection()
                const vtsls = createMockConnection({ throwAfterClose: true })
                const vueLs = createMockConnection({ throwAfterClose: true })
                const killVtsls = vi.fn<() => void>()
                const spawnVueLs = vi.fn<() => SpawnedChild>(() => {
                    throw new Error('spawn failed')
                })
                setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                    spawnVtsls,
                    spawnVueLs,
                    killVtsls,
                    delayMs: 0,
                    maxRestarts: 3
                })
                await upstream.triggerRequest('initialize', initParams)
                const proxy = { upstream, vtsls, vueLs, spawnVueLs, killVtsls }
                vueLs.triggerClose()
                await settle()
                expectLostExactlyOnce(proxy, 3)
                return proxy
            }

            it('still recovers from a vtsls crash, and the replacement serves requests', async () => {
                const replacement = createMockConnection({ throwAfterClose: true })
                replacement.sendRequest.mockImplementation(async (method: string) =>
                    method === 'textDocument/hover' ? { contents: 'served by the vtsls replacement' } : { capabilities: {} }
                )
                const spawnVtsls = vi.fn<() => SpawnedChild>(() => ({ conn: replacement as unknown as MessageConnection, kill: vi.fn<() => void>() }))
                const proxy = await startWithLostVueLsAndVtslsSpawner(spawnVtsls)

                proxy.vtsls.triggerClose()
                await settle()

                expect(spawnVtsls).toHaveBeenCalledOnce()
                expect(callsOf(replacement.sendRequest, 'initialize')).toHaveLength(1)
                await expect(
                    proxy.upstream.triggerRequest('textDocument/hover', {
                        textDocument: { uri: 'file:///workspace/src/app.ts' },
                        position: { line: 0, character: 0 }
                    })
                ).resolves.toEqual({ contents: 'served by the vtsls replacement' })
                expectLostExactlyOnce(proxy, 3)
            })

            it('still exits 1, exactly once, when vtsls then cannot be recovered', async () => {
                const spawnVtsls = vi.fn<() => SpawnedChild>(() => {
                    throw new Error('vtsls spawn failed')
                })
                const proxy = await startWithLostVueLsAndVtslsSpawner(spawnVtsls)

                proxy.vtsls.triggerClose()
                await settle()

                expect(spawnVtsls).toHaveBeenCalledTimes(3)
                expect(showMessages(proxy)).toEqual([
                    expect.stringContaining('vue-language-server could not be restarted'),
                    expect.stringContaining('vtsls could not be restarted')
                ])
                expect(logger.closeFileLogging).toHaveBeenCalledOnce()
                expect(exitSpy).toHaveBeenCalledOnce()
                expect(exitSpy).toHaveBeenCalledWith(1)
            })
        })

        describe('prepareCallHierarchy fallback', () => {
            const otherVueUri = 'file:///workspace/src/Other.vue'
            const range = { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } }
            const stateItem = { uri: stateUri, name: 'count', kind: 13, range, selectionRange: range }
            const params = { textDocument: { uri: vueUri }, position: scriptPosition }

            /** vtsls has no call hierarchy item for the .vue position itself, so the fallback resolves the definition. */
            function mockVtsls(proxy: LostProxy, definitionTargets: Array<{ uri: string; range: typeof range }>): void {
                proxy.vtsls.sendRequest.mockImplementation(async (method: string, requestParams: { textDocument?: { uri?: string } }) => {
                    const uri = requestParams?.textDocument?.uri
                    if (method === 'textDocument/definition') return definitionTargets
                    if (method === 'textDocument/documentSymbol') return uri === stateUri ? [stateItem] : []
                    if (method === 'textDocument/prepareCallHierarchy') return uri === stateUri ? [stateItem] : []
                    return null
                })
            }

            it('skips a definition target in a .vue file, whose symbols only vue_ls could give, and uses the next target', async () => {
                const proxy = await startWithLostVueLs()
                mockVtsls(proxy, [
                    { uri: otherVueUri, range },
                    { uri: stateUri, range }
                ])

                const result = await proxy.upstream.triggerRequest('textDocument/prepareCallHierarchy', params)

                expect(result).toEqual([stateItem])
                expect(proxy.vtsls.sendRequest).toHaveBeenCalledWith('textDocument/prepareCallHierarchy', {
                    textDocument: { uri: stateUri },
                    position: range.start
                })
                expectLostExactlyOnce(proxy, 3)
            })

            it('returns the empty result, not an error, when the only definition target is a .vue file', async () => {
                const proxy = await startWithLostVueLs()
                mockVtsls(proxy, [{ uri: otherVueUri, range }])

                await expect(proxy.upstream.triggerRequest('textDocument/prepareCallHierarchy', params)).resolves.toEqual([])

                expectLostExactlyOnce(proxy, 3)
            })
        })

        it('reports the loss once when a documentSymbol was pending on vue_ls and every respawn fails', async () => {
            const proxy = await startProxyWith(
                vi.fn<() => SpawnedChild>(() => {
                    throw new Error('spawn failed')
                }),
                { requestTimeoutMs: 60 }
            )
            proxy.vueLs.sendRequest.mockImplementation(() => new Promise(() => {}))
            const pending = proxy.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: vueUri } }).then(
                () => null,
                (error: unknown) => error
            )
            await settle(5)

            proxy.vueLs.triggerClose()
            await settle()
            // The pending request is released by the loss, not by its own timer.
            expect((await pending) as Error).toEqual(expect.objectContaining({ message: expect.stringContaining(unavailable) }))
            // Well past the request timeout: the stale timer must not report or restart anything.
            await settle(150)

            expectLostExactlyOnce(proxy, 3)
        })

        it('reports the loss once when three replacements crash with a documentSymbol in flight on the last', async () => {
            const replacements = crashableReplacements()
            const proxy = await startProxyWith(replacements.spawn, { requestTimeoutMs: 60 })

            proxy.vueLs.triggerClose()
            await settle(5)
            replacements.created[0]!.triggerClose()
            await settle(5)
            replacements.created[1]!.triggerClose()
            await settle(5)
            const last = replacements.created[2]!
            last.sendRequest.mockImplementation(() => new Promise(() => {}))
            const pending = proxy.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: vueUri } }).then(
                () => null,
                (error: unknown) => error
            )
            await settle(5)
            last.triggerClose()
            await settle()

            expect((await pending) as Error).toEqual(expect.objectContaining({ message: expect.stringContaining(unavailable) }))
            await settle(150)

            expectLostExactlyOnce(proxy, 3)
            for (const kill of replacements.kills) {
                expect(kill).not.toHaveBeenCalled()
            }
        })

        it('stays lost after the restart window has freed a slot', async () => {
            vi.useFakeTimers()
            try {
                // stabilityWindowMs 0 keeps the consecutive counter at zero, so only the
                // 30s sliding window refuses the fourth restart — and it frees up later.
                const replacements = crashableReplacements()
                const proxy = await startProxyWith(replacements.spawn, { requestTimeoutMs: 45_000, stabilityWindowMs: 0 })

                proxy.vueLs.triggerClose()
                await vi.advanceTimersByTimeAsync(10)
                replacements.created[0]!.triggerClose()
                await vi.advanceTimersByTimeAsync(10)
                replacements.created[1]!.triggerClose()
                await vi.advanceTimersByTimeAsync(10)
                const last = replacements.created[2]!
                last.sendRequest.mockImplementation(() => new Promise(() => {}))
                const pending = proxy.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: vueUri } }).then(
                    () => null,
                    (error: unknown) => error
                )
                await vi.advanceTimersByTimeAsync(10)
                last.triggerClose()
                await vi.advanceTimersByTimeAsync(10)
                expectLostExactlyOnce(proxy, 3)

                // Past both the 30s window and the pending request's 45s timeout.
                await vi.advanceTimersByTimeAsync(60_000)
                expect((await pending) as Error).toEqual(expect.objectContaining({ message: expect.stringContaining(unavailable) }))
                await expect(proxy.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: vueUri } })).rejects.toThrow(unavailable)
                await vi.advanceTimersByTimeAsync(60_000)

                expectLostExactlyOnce(proxy, 3)
                for (const kill of replacements.kills) {
                    expect(kill).not.toHaveBeenCalled()
                }
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('vue_ls restarting, not lost', () => {
        const vueUri = 'file:///workspace/src/App.vue'
        const vueText = '<script setup lang="ts">\nconst a = 1\n</script>\n'

        it('still sends .vue document notifications to vue_ls while it is being restarted', async () => {
            const replacement = createMockConnection()
            const initialize = createDeferred<unknown>()
            replacement.sendRequest.mockImplementation((method: string) => (method === 'initialize' ? initialize.promise : Promise.resolve(null)))
            const spawnVueLs = vi.fn<() => SpawnedChild>(() => ({ conn: replacement as unknown as MessageConnection, kill: vi.fn<() => void>() }))
            vi.mocked(logger.debug).mockClear()
            const proxy = await startProxy({ spawnVueLs })
            proxy.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: vueUri, languageId: 'vue', version: 1, text: vueText } })

            proxy.vueLs.triggerClose()
            await settle()
            expect(spawnVueLs).toHaveBeenCalledOnce()
            proxy.vueLs.sendNotification.mockClear()
            const changedText = `${vueText}<template />\n`
            proxy.upstream.triggerNotification('textDocument/didChange', { textDocument: { uri: vueUri, version: 2 }, contentChanges: [{ text: changedText }] })
            proxy.upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: vueUri } })

            // Exactly as before: the connection in service gets them while the replacement starts.
            expect(callsOf(proxy.vueLs.sendNotification, 'textDocument/didChange')).toHaveLength(1)
            expect(callsOf(proxy.vueLs.sendNotification, 'textDocument/didSave')).toHaveLength(1)

            initialize.resolve({ capabilities: {} })
            await settle()

            expect(callsOf(replacement.sendNotification, 'textDocument/didOpen')).toEqual([
                ['textDocument/didOpen', { textDocument: { uri: vueUri, languageId: 'vue', version: 2, text: changedText } }]
            ])
            expect(logger.debug).not.toHaveBeenCalledWith('proxy', expect.stringContaining('notifications to vue_ls are stopped'))
        })
    })

    describe('client shutdown during recovery', () => {
        it('logs no error when the shutdown ends a vue_ls recovery that was waiting on a vtsls recovery', async () => {
            // vtsls's replacement never finishes initializing, so vue_ls's recovery waits on it.
            const vtslsCandidate = createMockConnection()
            vtslsCandidate.sendRequest.mockImplementation(() => new Promise(() => {}))
            const spawnVtsls = vi.fn<() => SpawnedChild>(() => ({ conn: vtslsCandidate as unknown as MessageConnection, kill: vi.fn<() => void>() }))
            const vueReplacements = healthyReplacements()
            const proxy = await startProxy({ spawnVtsls, spawnVueLs: vueReplacements.spawn })
            vi.mocked(logger.error).mockClear()
            vi.mocked(logger.debug).mockClear()

            proxy.vtsls.triggerClose()
            proxy.vueLs.triggerClose()
            await settle()
            expect(spawnVtsls).toHaveBeenCalledOnce()
            expect(vueReplacements.spawn).not.toHaveBeenCalled()

            await proxy.upstream.triggerRequest('shutdown')
            await settle()

            expect(logger.error).not.toHaveBeenCalled()
            expect(logger.debug).toHaveBeenCalledWith(
                'proxy',
                expect.stringContaining('vue_ls recovery ended by shutdown: Error: vue_ls recovery blocked because vtsls is not initialized')
            )
            expect(vueReplacements.spawn).not.toHaveBeenCalled()
            expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(0)
        })

        it('logs the vtsls loss, not a vue_ls recovery error, when the abandoned vtsls recovery fails the vue_ls recovery waiting on it', async () => {
            // vtsls's only replacement fails to initialize once vue_ls is already waiting on it.
            const vtslsCandidate = createMockConnection()
            const vtslsInitialize = createDeferred<unknown>()
            vtslsCandidate.sendRequest.mockImplementation((method: string) => (method === 'initialize' ? vtslsInitialize.promise : Promise.resolve(null)))
            const spawnVtsls = vi.fn<() => SpawnedChild>(() => ({ conn: vtslsCandidate as unknown as MessageConnection, kill: vi.fn<() => void>() }))
            const vueReplacements = healthyReplacements()
            const proxy = await startProxy({ spawnVtsls, spawnVueLs: vueReplacements.spawn, maxRestarts: 1 })
            vi.mocked(logger.error).mockClear()

            proxy.vtsls.triggerClose()
            proxy.vueLs.triggerClose()
            await settle()
            expect(spawnVtsls).toHaveBeenCalledOnce()
            vtslsInitialize.reject(new Error('vtsls initialize failed'))
            await settle()

            // vtsls being lost takes the proxy down, so the vue_ls failure it caused is not an error of its own.
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(logger.error).toHaveBeenCalledWith('proxy', expect.stringContaining('vtsls recovery abandoned'))
            expect(logger.error).not.toHaveBeenCalledWith('proxy', expect.stringContaining('vue_ls recovery error'))
        })
    })

    describe('vtsls restart refused during a .vue hover', () => {
        const vueUri = 'file:///workspace/src/App.vue'
        const vueText = ['<script setup lang="ts">', 'const total = 1', '</script>', '', '<template>', '  <p>{{ total }}</p>', '</template>', ''].join('\n')

        it.each([
            { where: 'a template expression, cursor inside the identifier', position: { line: 5, character: 10 } },
            { where: 'the script block', position: { line: 1, character: 8 } }
        ])('falls through the hover ladder instead of surfacing the skipped restart: $where', async ({ position }) => {
            // vtsls is alive but too slow for hover, and has no restart budget left.
            const spawnVtsls = vi.fn<() => SpawnedChild>(() => ({ conn: createMockConnection() as unknown as MessageConnection, kill: vi.fn<() => void>() }))
            const proxy = await startProxy({ spawnVtsls, maxRestarts: 0, requestTimeoutMs: 20 })
            proxy.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: vueUri, languageId: 'vue', version: 1, text: vueText } })
            await settle()
            proxy.vtsls.sendRequest.mockImplementation((method: string) => (method === 'textDocument/hover' ? new Promise(() => {}) : Promise.resolve(null)))
            proxy.vueLs.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/hover' ? { contents: 'answered by vue_ls' } : null))
            vi.mocked(logger.warn).mockClear()

            const outcome = await proxy.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: vueUri }, position }).then(
                (result) => ({ result }),
                (error: unknown) => ({ error })
            )

            expect(outcome).toEqual({ result: { contents: 'answered by vue_ls' } })
            expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('vtsls restart skipped'))
            expect(spawnVtsls).not.toHaveBeenCalled()
            expect(proxy.killVtsls).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
            expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(0)
        })
    })

    describe('stale request timeouts', () => {
        afterEach(() => {
            vi.useRealTimers()
        })

        it('does not restart a healthy vue_ls replacement when staggered requests time out on the connection it replaced', async () => {
            // Production timings: 15s request timeout, 1s restart delay.
            vi.useFakeTimers()
            const replacements = healthyReplacements()
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            const killVueLs = vi.fn<() => void>(() => vueLs.triggerClose())
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVueLs: () => {
                    const spawned = replacements.spawn()
                    replacements.created[replacements.created.length - 1]!.sendRequest.mockImplementation(async (method: string) =>
                        method === 'textDocument/documentSymbol' ? [{ name: 'template', kind: 1 }] : { capabilities: {} }
                    )
                    return spawned
                },
                killVueLs
            })
            await upstream.triggerRequest('initialize', initParams)
            const uri = 'file:///workspace/src/App.vue'
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: { uri, languageId: 'vue', version: 1, text: '<template><div /></template>\n' }
            })
            // The original vue_ls never answers; vscode-jsonrpc never settles those requests.
            vueLs.sendRequest.mockImplementation(() => new Promise(() => {}))

            const requests: Array<Promise<unknown>> = []
            for (let i = 0; i < 4; i++) {
                requests.push(upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri } }))
                await vi.advanceTimersByTimeAsync(3000)
            }
            await vi.advanceTimersByTimeAsync(40_000)

            await expect(Promise.all(requests)).resolves.toEqual(Array.from({ length: 4 }, () => [{ name: 'template', kind: 1 }]))
            expect(killVueLs).toHaveBeenCalledOnce()
            expect(replacements.spawn).toHaveBeenCalledOnce()
            expect(replacements.kills[0]).not.toHaveBeenCalled()
            expect(callsOf(replacements.created[0]!.sendRequest, 'textDocument/documentSymbol')).toHaveLength(4)
            expect(exitSpy).not.toHaveBeenCalled()
            expect(callsOf(upstream.sendNotification, 'window/showMessage')).toHaveLength(0)
        })

        it('does not restart a healthy vtsls replacement when staggered .vue definitions time out on the connection it replaced', async () => {
            vi.useFakeTimers()
            const replacements = healthyReplacements()
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            const killVtsls = vi.fn<() => void>(() => vtsls.triggerClose())
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVtsls: () => {
                    const spawned = replacements.spawn()
                    replacements.created[replacements.created.length - 1]!.sendRequest.mockImplementation(async (method: string) =>
                        method === 'initialize' ? { capabilities: {} } : null
                    )
                    return spawned
                },
                killVtsls
            })
            await upstream.triggerRequest('initialize', initParams)
            const uri = 'file:///workspace/src/App.vue'
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: { uri, languageId: 'vue', version: 1, text: '<script setup lang="ts">\nconst count = 1\n</script>\n' }
            })
            await vi.advanceTimersByTimeAsync(10_000)
            vtsls.sendRequest.mockImplementation(() => new Promise(() => {}))
            vueLs.sendRequest.mockResolvedValue(null)

            const params = { textDocument: { uri }, position: { line: 1, character: 7 } }
            const first = upstream.triggerRequest('textDocument/definition', params)
            await vi.advanceTimersByTimeAsync(3000)
            const second = upstream.triggerRequest('textDocument/definition', params)
            await vi.advanceTimersByTimeAsync(60_000)
            await Promise.allSettled([first, second])

            expect(killVtsls).toHaveBeenCalledOnce()
            expect(replacements.spawn).toHaveBeenCalledOnce()
            expect(replacements.kills[0]).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
        })

        /** A proxy whose original vtsls can be made to hang, and whose replacement answers everything with null. */
        async function startWithReplaceableVtsls(): Promise<{
            upstream: MockConnection
            vtsls: MockConnection
            vueLs: MockConnection
            killVtsls: Mock<() => void>
            replacements: Replacements
            uri: string
        }> {
            const replacements = healthyReplacements()
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            const killVtsls = vi.fn<() => void>(() => vtsls.triggerClose())
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVtsls: () => {
                    const spawned = replacements.spawn()
                    replacements.created[replacements.created.length - 1]!.sendRequest.mockImplementation(async (method: string) =>
                        method === 'initialize' ? { capabilities: {} } : null
                    )
                    return spawned
                },
                killVtsls
            })
            await upstream.triggerRequest('initialize', initParams)
            const uri = 'file:///workspace/src/App.vue'
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: { uri, languageId: 'vue', version: 1, text: '<script setup lang="ts">\nconst count = 1\n</script>\n' }
            })
            await vi.advanceTimersByTimeAsync(10_000)
            vueLs.sendRequest.mockResolvedValue(null)
            return { upstream, vtsls, vueLs, killVtsls, replacements, uri }
        }

        it('does not restart a healthy vtsls replacement when staggered .vue hovers time out on the connection it replaced', async () => {
            // 5s hover timeout, 1s restart delay: the first hover replaces vtsls at 6s,
            // and the second one's timer fires at 8s for a request stranded on the old connection.
            vi.useFakeTimers()
            const proxy = await startWithReplaceableVtsls()
            proxy.vtsls.sendRequest.mockImplementation(() => new Promise(() => {}))

            const params = { textDocument: { uri: proxy.uri }, position: { line: 1, character: 7 } }
            const first = proxy.upstream.triggerRequest('textDocument/hover', params)
            await vi.advanceTimersByTimeAsync(3000)
            const second = proxy.upstream.triggerRequest('textDocument/hover', params)
            await vi.advanceTimersByTimeAsync(60_000)
            await Promise.allSettled([first, second])

            expect(callsOf(proxy.vtsls.sendRequest, 'textDocument/hover')).toHaveLength(2)
            expect(proxy.killVtsls).toHaveBeenCalledOnce()
            expect(proxy.replacements.spawn).toHaveBeenCalledOnce()
            expect(proxy.replacements.kills[0]).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
        })

        it('does not restart a healthy vtsls replacement when the .vue definition retry attempt times out on the connection it replaced', async () => {
            vi.useFakeTimers()
            const proxy = await startWithReplaceableVtsls()
            // vtsls answers the first definition with nothing, then stops answering at all.
            let definitionCalls = 0
            proxy.vtsls.sendRequest.mockImplementation((method: string) => {
                if (method === 'textDocument/definition' && ++definitionCalls === 1) return Promise.resolve([])
                return new Promise(() => {})
            })
            const params = { textDocument: { uri: proxy.uri }, position: { line: 1, character: 7 } }

            // t=0: a hover hangs; its 5s timeout replaces vtsls at 6s.
            const hover = proxy.upstream.triggerRequest('textDocument/hover', params)
            await vi.advanceTimersByTimeAsync(1500)
            // t=1.5s: the definition's first attempt is empty, so the ladder waits 1s and
            // sends its retry at 2.5s on the old connection; that retry times out at 7.5s.
            const definition = proxy.upstream.triggerRequest('textDocument/definition', params)
            await vi.advanceTimersByTimeAsync(1100)
            expect(definitionCalls).toBe(2)
            expect(proxy.killVtsls).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(60_000)
            await Promise.allSettled([hover, definition])

            expect(definitionCalls).toBe(2)
            expect(proxy.killVtsls).toHaveBeenCalledOnce()
            expect(proxy.replacements.spawn).toHaveBeenCalledOnce()
            expect(proxy.replacements.kills[0]).not.toHaveBeenCalled()
            expect(exitSpy).not.toHaveBeenCalled()
        })
    })

    describe.each([
        { server: 'vtsls' as Server, survivor: 'vueLs' as Server },
        { server: 'vueLs' as Server, survivor: 'vtsls' as Server }
    ])('$server dying before crash recovery is armed', ({ server, survivor }) => {
        function createUninitializedProxy(): Record<Server | 'upstream', MockConnection> {
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVtsls: () => createMockConnection() as unknown as MessageConnection,
                spawnVueLs: () => createMockConnection() as unknown as MessageConnection,
                delayMs: 0
            })
            return { upstream, vtsls, vueLs }
        }

        it('shuts down the other child and exits 1 when it died before the client initializes', async () => {
            const proxy = createUninitializedProxy()

            proxy[server].triggerClose()
            await settle()
            // Nothing has asked for this proxy yet; the death is acted on at initialize.
            expect(exitSpy).not.toHaveBeenCalled()

            await expect(proxy.upstream.triggerRequest('initialize', initParams)).rejects.toThrow('exited before initialization completed')
            await settle()

            expect(callsOf(proxy[server].sendRequest, 'initialize')).toHaveLength(0)
            expect(callsOf(proxy[survivor].sendRequest, 'initialize')).toHaveLength(0)
            expect(callsOf(proxy[survivor].sendRequest, 'shutdown')).toHaveLength(1)
            expect(callsOf(proxy[survivor].sendNotification, 'exit')).toHaveLength(1)
            expect(logger.closeFileLogging).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        /** Starts the client's initialize and parks it on this child's own initialize request. */
        async function initializeUntilPendingOn(proxy: Record<Server | 'upstream', MockConnection>): Promise<void> {
            // vscode-jsonrpc leaves a pending request unsettled when the connection closes.
            const initializeSent = createDeferred<void>()
            proxy[server].sendRequest.mockImplementation((method: string) => {
                if (method !== 'initialize') return Promise.resolve(null)
                initializeSent.resolve()
                return new Promise(() => {})
            })
            void proxy.upstream.triggerRequest('initialize', initParams)
            await initializeSent.promise
        }

        it('exits 1 instead of hanging when it dies while its initialize request is in flight', async () => {
            const proxy = createUninitializedProxy()
            await initializeUntilPendingOn(proxy)
            expect(exitSpy).not.toHaveBeenCalled()

            proxy[server].triggerClose()
            await settle()

            expect(callsOf(proxy[survivor].sendRequest, 'shutdown')).toHaveLength(1)
            expect(callsOf(proxy[survivor].sendNotification, 'exit')).toHaveLength(1)
            expect(logger.closeFileLogging).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        it('exits once when both children die during initialization', async () => {
            const proxy = createUninitializedProxy()
            await initializeUntilPendingOn(proxy)

            proxy[server].triggerClose()
            proxy[survivor].triggerClose()
            await settle()

            expect(logger.closeFileLogging).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        it('still exits 0 when it closes after the client has already asked the proxy to exit', async () => {
            const proxy = createUninitializedProxy()
            await initializeUntilPendingOn(proxy)

            proxy.upstream.triggerNotification('exit')
            proxy[server].triggerClose()
            await settle()

            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(0)
        })

        it('does not exit when it closes after initialization and is recovered', async () => {
            const proxy = createUninitializedProxy()
            await proxy.upstream.triggerRequest('initialize', initParams)

            proxy[server].triggerClose()
            await settle()

            expect(exitSpy).not.toHaveBeenCalled()
        })
    })

    describe('initialize racing a startup death', () => {
        function createInitializingProxy(): {
            upstream: MockConnection
            vtsls: MockConnection
            vueLs: MockConnection
            vueLsInitialize: ReturnType<typeof createDeferred<unknown>>
            vueLsInitializeSent: Promise<void>
        } {
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            const vueLsInitialize = createDeferred<unknown>()
            const sent = createDeferred<void>()
            vueLs.sendRequest.mockImplementation((method: string) => {
                if (method !== 'initialize') return Promise.resolve(null)
                sent.resolve()
                return vueLsInitialize.promise
            })
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVtsls: () => createMockConnection() as unknown as MessageConnection,
                spawnVueLs: () => createMockConnection() as unknown as MessageConnection,
                delayMs: 0
            })
            return { upstream, vtsls, vueLs, vueLsInitialize, vueLsInitializeSent: sent.promise }
        }

        function outcomeOf(promise: Promise<unknown>): Promise<{ result: unknown } | { error: unknown }> {
            return promise.then(
                (result) => ({ result }),
                (error: unknown) => ({ error })
            )
        }

        it('rejects initialize when vtsls dies after answering while vue_ls is still initializing', async () => {
            // A successful initialize resets the client's crash counter, so the exit
            // that follows would otherwise never be counted against the proxy.
            const proxy = createInitializingProxy()
            const outcome = outcomeOf(proxy.upstream.triggerRequest('initialize', initParams))
            await proxy.vueLsInitializeSent

            proxy.vtsls.triggerClose()
            proxy.vueLsInitialize.resolve({ capabilities: {} })

            expect(await outcome).toEqual({
                error: expect.objectContaining({ message: expect.stringContaining('vtsls exited before initialization completed') })
            })
            await settle()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        function createProxyInitializingVtsls(): {
            upstream: MockConnection
            vtsls: MockConnection
            vueLs: MockConnection
            answerVtsls: () => void
            vtslsInitializeSent: Promise<void>
        } {
            const upstream = createMockConnection()
            const vtsls = createMockConnection()
            const vueLs = createMockConnection()
            const vtslsInitialize = createDeferred<unknown>()
            const sent = createDeferred<void>()
            vtsls.sendRequest.mockImplementation((method: string) => {
                if (method !== 'initialize') return Promise.resolve(null)
                sent.resolve()
                return vtslsInitialize.promise
            })
            setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection, {
                spawnVtsls: () => createMockConnection() as unknown as MessageConnection,
                spawnVueLs: () => createMockConnection() as unknown as MessageConnection,
                delayMs: 0
            })
            return { upstream, vtsls, vueLs, answerVtsls: () => vtslsInitialize.resolve({ capabilities: {} }), vtslsInitializeSent: sent.promise }
        }

        it('rejects initialize, without starting vue_ls initialization, when vue_ls died while vtsls was initializing', async () => {
            const proxy = createProxyInitializingVtsls()
            const outcome = outcomeOf(proxy.upstream.triggerRequest('initialize', initParams))
            await proxy.vtslsInitializeSent

            proxy.vueLs.triggerClose()
            proxy.answerVtsls()

            expect(await outcome).toEqual({
                error: expect.objectContaining({ message: expect.stringContaining('vue_ls exited before initialization completed') })
            })
            expect(callsOf(proxy.vueLs.sendRequest, 'initialize')).toHaveLength(0)
            expect(callsOf(proxy.vtsls.sendNotification, 'initialized')).toHaveLength(0)
            await settle()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(1)
        })

        it('rejects initialize, without starting vue_ls initialization, when shutdown began while vtsls was initializing', async () => {
            const proxy = createProxyInitializingVtsls()
            const outcome = outcomeOf(proxy.upstream.triggerRequest('initialize', initParams))
            await proxy.vtslsInitializeSent

            proxy.upstream.triggerClose()
            proxy.answerVtsls()

            expect(await outcome).toEqual({ error: expect.objectContaining({ message: expect.stringContaining('shutting down') }) })
            expect(callsOf(proxy.vueLs.sendRequest, 'initialize')).toHaveLength(0)
            expect(callsOf(proxy.vtsls.sendNotification, 'initialized')).toHaveLength(0)
            await settle()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(0)
        })

        it('rejects initialize when the proxy began shutting down while vue_ls was initializing', async () => {
            const proxy = createInitializingProxy()
            const outcome = outcomeOf(proxy.upstream.triggerRequest('initialize', initParams))
            await proxy.vueLsInitializeSent

            // The client went away mid-handshake.
            proxy.upstream.triggerClose()
            proxy.vueLsInitialize.resolve({ capabilities: {} })

            expect(await outcome).toEqual({ error: expect.objectContaining({ message: expect.stringContaining('shutting down') }) })
            await settle()
            expect(exitSpy).toHaveBeenCalledOnce()
            expect(exitSpy).toHaveBeenCalledWith(0)
        })
    })

    it('exits once, after reporting vue_ls as lost, when vue_ls runs out of restarts just before vtsls does', async () => {
        const vtslsReplacements = healthyReplacements()
        const vueLsReplacements = healthyReplacements()
        const proxy = await startProxy({ spawnVtsls: vtslsReplacements.spawn, spawnVueLs: vueLsReplacements.spawn, maxRestarts: 0 })

        proxy.vueLs.triggerClose()
        proxy.vtsls.triggerClose()
        await settle()

        const messages = (callsOf(proxy.upstream.sendNotification, 'window/showMessage') as Array<[string, { message: string }]>).map(
            ([, params]) => params.message
        )
        expect(messages).toEqual([
            expect.stringContaining('vue-language-server could not be restarted'),
            expect.stringContaining('vtsls could not be restarted')
        ])
        expect(logger.closeFileLogging).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('exits exactly once when both children exhaust their restart budget together', async () => {
        const vtslsReplacements = healthyReplacements()
        const vueLsReplacements = healthyReplacements()
        const proxy = await startProxy({ spawnVtsls: vtslsReplacements.spawn, spawnVueLs: vueLsReplacements.spawn, maxRestarts: 0 })

        proxy.vtsls.triggerClose()
        proxy.vueLs.triggerClose()
        await settle()

        expect(vtslsReplacements.spawn).not.toHaveBeenCalled()
        expect(vueLsReplacements.spawn).not.toHaveBeenCalled()
        expect(callsOf(proxy.vtsls.sendRequest, 'shutdown')).toHaveLength(1)
        expect(callsOf(proxy.vueLs.sendRequest, 'shutdown')).toHaveLength(1)
        expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(1)
        expect(logger.closeFileLogging).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('exits exactly once when an abandoned vtsls recovery also fails the vue_ls recovery waiting on it', async () => {
        const vtslsReplacements = failingReplacements()
        const vueLsReplacements = healthyReplacements()
        const proxy = await startProxy({ spawnVtsls: vtslsReplacements.spawn, spawnVueLs: vueLsReplacements.spawn, maxRestarts: 2 })

        proxy.vtsls.triggerClose()
        proxy.vueLs.triggerClose()
        await settle()

        expect(vtslsReplacements.spawn).toHaveBeenCalledTimes(2)
        // vue_ls must never start against a vtsls that is not initialized.
        expect(vueLsReplacements.spawn).not.toHaveBeenCalled()
        expect(callsOf(proxy.upstream.sendNotification, 'window/showMessage')).toHaveLength(1)
        expect(logger.closeFileLogging).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledOnce()
        expect(exitSpy).toHaveBeenCalledWith(1)
    })
})
