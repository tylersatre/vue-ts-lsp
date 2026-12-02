import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'
import { createProxyContext, type ProxyContext } from '@src/proxy-context.js'
import { recoverVtsls, recoverVueLs, setupVtslsCrashRecovery, setupVueLsCrashRecovery } from '@src/proxy-recovery.js'
import { setupVtslsHandlers, setupVueLsHandlers } from '@src/proxy-handlers.js'

type MockConnection = {
    sendRequest: ReturnType<typeof vi.fn>
    sendNotification: ReturnType<typeof vi.fn>
    onRequest: ReturnType<typeof vi.fn>
    onNotification: ReturnType<typeof vi.fn>
    onClose: ReturnType<typeof vi.fn>
    listen: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    triggerClose: () => void
    triggerNotification: (method: string, params?: unknown) => void
}

function createMockConnection(): MockConnection {
    const closeHandlers: Array<() => void> = []
    const notificationHandlers = new Map<string, (params: unknown) => void>()
    return {
        sendRequest: vi.fn().mockResolvedValue({ capabilities: {} }),
        sendNotification: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn((method: string, handler: (params: unknown) => void) => {
            notificationHandlers.set(method, handler)
        }),
        onClose: vi.fn((handler: () => void) => {
            closeHandlers.push(handler)
            return { dispose: () => {} }
        }),
        listen: vi.fn(),
        dispose: vi.fn(),
        triggerClose: () => {
            for (const handler of closeHandlers) handler()
        },
        triggerNotification: (method: string, params?: unknown) => notificationHandlers.get(method)?.(params)
    }
}

function createDeferred<T>(): {
    promise: Promise<T>
    resolve: (value: T | PromiseLike<T>) => void
    reject: (reason?: unknown) => void
} {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((innerResolve, innerReject) => {
        resolve = innerResolve
        reject = innerReject
    })
    return { promise, resolve, reject }
}

function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
}

const SAVED_INIT_PARAMS = {
    processId: null,
    rootUri: 'file:///workspace',
    workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
    capabilities: {}
}

function createVtslsRecoveryContext(options?: {
    maxRestarts?: number
    windowMs?: number
    stabilityWindowMs?: number
    recoveredConn?: MockConnection
    killVtsls?: () => void
    delayMs?: number
    requestTimeoutMs?: number
}): {
    ctx: ProxyContext
    oldVtsls: MockConnection
    recoveredConn: MockConnection
    spawnVtsls: ReturnType<typeof vi.fn>
    spawnedKill: ReturnType<typeof vi.fn>
} {
    const upstream = createMockConnection()
    const oldVtsls = createMockConnection()
    const vueLsConn = createMockConnection()
    const recoveredConn = options?.recoveredConn ?? createMockConnection()
    const spawnedKill = vi.fn()
    const spawnVtsls = vi.fn().mockReturnValue({ conn: recoveredConn, kill: spawnedKill })

    const ctx = createProxyContext(
        upstream as unknown as MessageConnection,
        oldVtsls as unknown as MessageConnection,
        vueLsConn as unknown as MessageConnection,
        {
            spawnVtsls: () => spawnVtsls() as { conn: MessageConnection; kill: () => void },
            killVtsls: options?.killVtsls,
            delayMs: options?.delayMs ?? 0,
            maxRestarts: options?.maxRestarts,
            windowMs: options?.windowMs,
            stabilityWindowMs: options?.stabilityWindowMs,
            requestTimeoutMs: options?.requestTimeoutMs
        }
    )
    ctx.savedInitParams = SAVED_INIT_PARAMS
    ctx.savedVueTypescriptPluginLocation = '/mock/plugin'
    return { ctx, oldVtsls, recoveredConn, spawnVtsls, spawnedKill }
}

afterEach(() => {
    vi.useRealTimers()
})

function didOpenCallsFor(conn: MockConnection, uri: string): unknown[][] {
    return conn.sendNotification.mock.calls.filter(
        (call) => call[0] === 'textDocument/didOpen' && (call[1] as { textDocument: { uri: string } }).textDocument.uri === uri
    )
}

describe('recoverVtsls', () => {
    it('replays every open document on the recovered connection', async () => {
        const { ctx, recoveredConn } = createVtslsRecoveryContext()
        ctx.documentStore.open('file:///workspace/a.ts', 'typescript', 1, 'const a = 1;')
        ctx.documentStore.open('file:///workspace/b.vue', 'vue', 3, '<template/>')

        await recoverVtsls(ctx, 'connection closed', () => {})

        expect(recoveredConn.sendRequest).toHaveBeenCalledWith('initialize', expect.anything())
        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/a.ts')).toHaveLength(1)
        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/b.vue')).toHaveLength(1)
        expect(ctx.currentVtsls).toBe(recoveredConn)
    })

    it('does not publish the recovered connection until initialize and replay complete', async () => {
        const { ctx, oldVtsls, recoveredConn } = createVtslsRecoveryContext()
        const initDeferred = createDeferred<unknown>()
        recoveredConn.sendRequest.mockReturnValue(initDeferred.promise)
        ctx.documentStore.open('file:///workspace/a.ts', 'typescript', 1, 'const a = 1;')

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        await tick()

        // While the fresh child is still initializing, upstream notifications must keep
        // routing to the previous connection object, not the uninitialized one.
        expect(ctx.currentVtsls).toBe(oldVtsls)

        initDeferred.resolve({ capabilities: {} })
        await recovery

        expect(ctx.currentVtsls).toBe(recoveredConn)
        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/a.ts')).toHaveLength(1)
    })

    it('never sends a mid-recovery didChange to the uninitialized connection and replays the changed content', async () => {
        const { ctx, recoveredConn } = createVtslsRecoveryContext()
        const initDeferred = createDeferred<unknown>()
        recoveredConn.sendRequest.mockReturnValue(initDeferred.promise)
        ctx.documentStore.open('file:///workspace/a.ts', 'typescript', 1, 'const a = 1;')

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        await tick()

        // Simulate what the didChange lifecycle handler does mid-recovery: update the
        // store and forward to whatever connection ctx currently points at.
        ctx.documentStore.change('file:///workspace/a.ts', 2, [{ text: 'const a = 2;' }])
        ctx.currentVtsls.sendNotification('textDocument/didChange', {
            textDocument: { uri: 'file:///workspace/a.ts', version: 2 },
            contentChanges: [{ text: 'const a = 2;' }]
        })

        initDeferred.resolve({ capabilities: {} })
        await recovery

        const didChangeCalls = recoveredConn.sendNotification.mock.calls.filter((call) => call[0] === 'textDocument/didChange')
        expect(didChangeCalls).toHaveLength(0)
        const replayed = didOpenCallsFor(recoveredConn, 'file:///workspace/a.ts')
        expect(replayed).toHaveLength(1)
        expect((replayed[0]![1] as { textDocument: { text: string } }).textDocument.text).toBe('const a = 2;')
    })

    it('replays a document opened mid-recovery exactly once on the recovered connection', async () => {
        const { ctx, recoveredConn } = createVtslsRecoveryContext()
        const initDeferred = createDeferred<unknown>()
        recoveredConn.sendRequest.mockReturnValue(initDeferred.promise)

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        await tick()

        // Simulate what the didOpen lifecycle handler does mid-recovery.
        ctx.documentStore.open('file:///workspace/new.ts', 'typescript', 1, 'const fresh = true;')
        ctx.currentVtsls.sendNotification('textDocument/didOpen', {
            textDocument: { uri: 'file:///workspace/new.ts', languageId: 'typescript', version: 1, text: 'const fresh = true;' }
        })

        initDeferred.resolve({ capabilities: {} })
        await recovery

        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/new.ts')).toHaveLength(1)
    })

    it('shows a message and does not spawn when the retry cap is reached', async () => {
        const { ctx, oldVtsls, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 0 })

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('retry cap reached')

        expect(spawnVtsls).not.toHaveBeenCalled()
        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('retries a synchronous spawn failure and publishes the next healthy candidate', async () => {
        const { ctx, recoveredConn, spawnVtsls, spawnedKill } = createVtslsRecoveryContext()
        spawnVtsls.mockImplementationOnce(() => {
            throw new Error('spawn failed')
        })

        await recoverVtsls(ctx, 'connection closed', () => {})

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect(ctx.vtslsConsecutiveRecoveryFailures).toBe(1)
        expect(ctx.currentVtsls).toBe(recoveredConn)
        expect(spawnedKill).not.toHaveBeenCalled()
    })

    it('bounds synchronous spawn failures even when the sliding retry window expires', async () => {
        const { ctx, oldVtsls, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 2, windowMs: 1, delayMs: 5 })
        spawnVtsls.mockImplementation(() => {
            throw new Error('spawn failed')
        })

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('spawn failed')

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect(ctx.vtslsConsecutiveRecoveryFailures).toBe(2)
        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect(ctx.vtslsRecoveryPromise).toBeNull()
        expect(ctx.recoveryShutdownHandlers.size).toBe(0)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('cleans up a candidate that fails initialization after an earlier synchronous spawn failure', async () => {
        const { ctx, oldVtsls, recoveredConn, spawnVtsls, spawnedKill } = createVtslsRecoveryContext({ maxRestarts: 2 })
        spawnVtsls.mockImplementationOnce(() => {
            throw new Error('spawn failed')
        })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect(spawnedKill).toHaveBeenCalledOnce()
        expect(recoveredConn.dispose).toHaveBeenCalledOnce()
        expect(ctx.recoveryShutdownHandlers.size).toBe(0)
    })

    it('kills and disposes the spawned child, leaving the old connection published, when initialize fails', async () => {
        const { ctx, oldVtsls, recoveredConn, spawnedKill } = createVtslsRecoveryContext({ maxRestarts: 1 })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')

        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect(spawnedKill).toHaveBeenCalled()
        expect(recoveredConn.dispose).toHaveBeenCalled()
    })

    it('rejects and disposes a candidate that closes after accepting initialize but before replying', async () => {
        const { ctx, oldVtsls, recoveredConn, spawnedKill } = createVtslsRecoveryContext({ maxRestarts: 1 })
        recoveredConn.sendRequest.mockReturnValue(new Promise(() => {}))

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        await tick()
        recoveredConn.triggerClose()

        await expect(recovery).rejects.toThrow('closed during initialization')
        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect(spawnedKill).toHaveBeenCalledOnce()
        expect(recoveredConn.dispose).toHaveBeenCalledOnce()
    })

    it('times out and disposes a candidate that stays open without replying to initialize', async () => {
        vi.useFakeTimers()
        const { ctx, oldVtsls, recoveredConn, spawnedKill } = createVtslsRecoveryContext({ maxRestarts: 1, requestTimeoutMs: 25 })
        recoveredConn.sendRequest.mockReturnValue(new Promise(() => {}))

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        const rejection = expect(recovery).rejects.toThrow('initialize timed out after 25ms')
        await vi.runAllTimersAsync()
        await rejection

        expect(ctx.currentVtsls).toBe(oldVtsls)
        expect(spawnedKill).toHaveBeenCalledOnce()
        expect(recoveredConn.dispose).toHaveBeenCalledOnce()
    })

    it('does not publish a candidate that replies and then closes before publication', async () => {
        const { ctx, oldVtsls, recoveredConn } = createVtslsRecoveryContext({ maxRestarts: 1 })
        recoveredConn.sendNotification.mockImplementation((method: string) => {
            if (method === 'initialized') recoveredConn.triggerClose()
        })

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('closed before publication')

        expect(ctx.currentVtsls).toBe(oldVtsls)
    })

    it('shares one successful recovery and publishes the initialized candidate exactly once', async () => {
        const { ctx, oldVtsls, recoveredConn, spawnVtsls } = createVtslsRecoveryContext()
        let current = oldVtsls as unknown as MessageConnection
        let publications = 0
        Object.defineProperty(ctx, 'currentVtsls', {
            configurable: true,
            get: () => current,
            set: (conn: MessageConnection) => {
                publications += 1
                current = conn
            }
        })

        const first = recoverVtsls(ctx, 'connection closed', () => {})
        const second = recoverVtsls(ctx, 'duplicate close', () => {})
        await Promise.all([first, second])

        expect(first).toBe(second)
        expect(spawnVtsls).toHaveBeenCalledOnce()
        expect(ctx.currentVtsls).toBe(recoveredConn)
        expect(publications).toBe(1)
    })

    it('gives up after consecutive failed attempts even when the retry window has slid', async () => {
        // RetryTracker's 30s sliding window cannot bound a chain whose attempts each
        // take longer than windowMs/maxRestarts — timestamps expire before the cap
        // trips. windowMs: 1 makes the window useless here on purpose: only the
        // consecutive-failure bound can stop the chain.
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 2, windowMs: 1 })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('a failed attempt below the cap does not poison later recoveries', async () => {
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 2, windowMs: 1 })
        const healthyConn = createMockConnection()
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))
        spawnVtsls.mockReturnValueOnce({ conn: recoveredConn, kill: vi.fn() }).mockReturnValue({ conn: healthyConn, kill: vi.fn() })

        await recoverVtsls(ctx, 'connection closed', () => {})
        expect(ctx.currentVtsls).toBe(healthyConn)

        await new Promise((resolve) => setTimeout(resolve, 20))
        const nextConn = createMockConnection()
        spawnVtsls.mockReturnValue({ conn: nextConn, kill: vi.fn() })
        await recoverVtsls(ctx, 'connection closed', () => {})
        expect(ctx.currentVtsls).toBe(nextConn)
    })

    it('a close caused by a forced-kill restart does not consume the crash budget', async () => {
        // Timeout-triggered restarts kill the current child themselves; that close is
        // the recovery's own doing and must not count toward "crashed too many times".
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 1, windowMs: 1 })
        const replacement = createMockConnection()
        spawnVtsls.mockReset()
        // The published child's kill closes its connection synchronously, like a real SIGTERM would (eventually).
        const killFirst = vi.fn(() => {
            for (const [handler] of recoveredConn.onClose.mock.calls as Array<[() => void]>) {
                handler()
            }
        })
        spawnVtsls.mockReturnValueOnce({ conn: recoveredConn, kill: killFirst }).mockReturnValueOnce({ conn: replacement, kill: vi.fn() })

        await recoverVtsls(ctx, 'connection closed', () => {})
        expect(ctx.currentVtsls).toBe(recoveredConn)

        // Let the 1ms sliding window forget the first recovery — on a fast machine
        // both recoveries can otherwise land in the same millisecond and the second
        // is refused by RetryTracker, which is not what this test is about.
        await new Promise((resolve) => setTimeout(resolve, 5))

        await recoverVtsls(ctx, 'request timeout: textDocument/definition', () => {}, true)
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(ctx.currentVtsls).toBe(replacement)
        expect(ctx.vtslsConsecutiveRecoveryFailures).toBe(0)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).not.toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('schedules another attempt after a failed recovery instead of dead-ending', async () => {
        // The old connection's onClose has already fired by the time recovery runs, so
        // nothing external will ever trigger another attempt — recovery must re-arm itself.
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext()
        const secondConn = createMockConnection()
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))
        spawnVtsls.mockReturnValueOnce({ conn: recoveredConn, kill: vi.fn() }).mockReturnValueOnce({ conn: secondConn, kill: vi.fn() })

        await recoverVtsls(ctx, 'connection closed', () => {})

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect(ctx.currentVtsls).toBe(secondConn)
    })

    it('gives up when replacements keep crashing shortly after successful recovery', async () => {
        // A child that initializes fine but dies e.g. 15s later defeats both the
        // sliding retry window (cycle > windowMs/maxRestarts) and any counter that
        // resets on publish. Only crashes after a stability period may reset.
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 2, windowMs: 1 })
        const conns = [recoveredConn, createMockConnection(), createMockConnection()]
        spawnVtsls.mockReset()
        for (const conn of conns) {
            spawnVtsls.mockReturnValueOnce({ conn, kill: vi.fn() })
        }

        await recoverVtsls(ctx, 'connection closed', () => {})
        expect(ctx.currentVtsls).toBe(conns[0])

        for (let i = 0; i < 2; i++) {
            conns[i]!.triggerClose()
            await new Promise((resolve) => setTimeout(resolve, 20))
        }

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('a crash after the stability window resets the give-up budget', async () => {
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 1, windowMs: 1, stabilityWindowMs: 30 })
        const secondConn = createMockConnection()
        spawnVtsls.mockReset()
        spawnVtsls.mockReturnValueOnce({ conn: recoveredConn, kill: vi.fn() }).mockReturnValueOnce({ conn: secondConn, kill: vi.fn() })

        await recoverVtsls(ctx, 'connection closed', () => {})
        expect(ctx.currentVtsls).toBe(recoveredConn)

        // The replacement stays healthy past the stability window before crashing.
        await new Promise((resolve) => setTimeout(resolve, 40))
        recoveredConn.triggerClose()
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(ctx.currentVtsls).toBe(secondConn)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).not.toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('stops retrying failed recoveries once the retry cap is reached', async () => {
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 1 })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(spawnVtsls).toHaveBeenCalledTimes(1)
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'window/showMessage',
            expect.objectContaining({ message: expect.stringContaining('could not be restarted') })
        )
    })

    it('keeps an intentionally killed connection marked until its delayed close is observed', async () => {
        const { ctx, recoveredConn, spawnVtsls } = createVtslsRecoveryContext({ maxRestarts: 2, windowMs: 1 })
        const failedReplacement = createMockConnection()
        const healthyReplacement = createMockConnection()
        const healthyInit = createDeferred<unknown>()
        failedReplacement.sendRequest.mockRejectedValue(new Error('replacement initialize failed'))
        healthyReplacement.sendRequest.mockReturnValue(healthyInit.promise)

        const killPublished = vi.fn()
        spawnVtsls.mockReset()
        spawnVtsls
            .mockReturnValueOnce({ conn: recoveredConn, kill: killPublished })
            .mockReturnValueOnce({ conn: failedReplacement, kill: vi.fn() })
            .mockReturnValueOnce({ conn: healthyReplacement, kill: vi.fn() })

        await recoverVtsls(ctx, 'connection closed', () => {})
        await new Promise((resolve) => setTimeout(resolve, 5))
        const forcedRecovery = recoverVtsls(ctx, 'request timeout: textDocument/definition', () => {}, true)
        await tick()
        await tick()

        expect(killPublished).toHaveBeenCalledOnce()
        expect(spawnVtsls).toHaveBeenCalledTimes(3)
        recoveredConn.triggerClose()
        healthyInit.resolve({ capabilities: {} })
        await forcedRecovery
        await tick()

        expect(ctx.currentVtsls).toBe(healthyReplacement)
        expect(ctx.vtslsConsecutiveRecoveryFailures).toBe(1)
        expect(spawnVtsls).toHaveBeenCalledTimes(3)
    })

    it('ignores and does not retain diagnostics from the superseded connection during the force-kill delay', async () => {
        vi.useFakeTimers()
        const { ctx, oldVtsls } = createVtslsRecoveryContext({ delayMs: 50 })
        const vueLs = ctx.currentVueLs as unknown as MockConnection
        setupVtslsHandlers(ctx, oldVtsls as unknown as MessageConnection)
        setupVueLsHandlers(ctx, vueLs as unknown as MessageConnection)
        ctx.documentStore.open('file:///workspace/App.vue', 'vue', 1, '<template/>')

        oldVtsls.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///workspace/App.vue',
            diagnostics: [{ message: 'before recovery', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
        })
        ;(ctx.upstream as unknown as MockConnection).sendNotification.mockClear()

        const recovery = recoverVtsls(ctx, 'request timeout: textDocument/definition', () => {}, true)
        oldVtsls.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///workspace/App.vue',
            diagnostics: [{ message: 'late stale result', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
        })
        expect((ctx.upstream as unknown as MockConnection).sendNotification).not.toHaveBeenCalledWith('textDocument/publishDiagnostics', expect.anything())

        vueLs.triggerNotification('textDocument/publishDiagnostics', {
            uri: 'file:///workspace/App.vue',
            diagnostics: [{ message: 'current Vue result', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
        })
        expect((ctx.upstream as unknown as MockConnection).sendNotification).toHaveBeenCalledWith(
            'textDocument/publishDiagnostics',
            expect.objectContaining({ diagnostics: [expect.objectContaining({ message: 'current Vue result' })] })
        )

        await vi.runAllTimersAsync()
        await recovery
    })
})

describe('recoverVueLs', () => {
    function createVueLsRecoveryContext(): { ctx: ProxyContext; oldVueLs: MockConnection; recoveredConn: MockConnection } {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const oldVueLs = createMockConnection()
        const recoveredConn = createMockConnection()
        const ctx = createProxyContext(
            upstream as unknown as MessageConnection,
            vtslsConn as unknown as MessageConnection,
            oldVueLs as unknown as MessageConnection,
            {
                spawnVueLs: () => recoveredConn as unknown as MessageConnection,
                delayMs: 0
            }
        )
        ctx.savedInitParams = SAVED_INIT_PARAMS
        return { ctx, oldVueLs, recoveredConn }
    }

    it('waits for an active vtsls recovery before re-initializing vue_ls', async () => {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const vueLsConn = createMockConnection()
        const recoveredVueLs = createMockConnection()
        const pendingVtslsRecovery = createDeferred<void>()
        const spawnVueLs = vi.fn().mockReturnValue(recoveredVueLs)

        const ctx = createProxyContext(
            upstream as unknown as MessageConnection,
            vtslsConn as unknown as MessageConnection,
            vueLsConn as unknown as MessageConnection,
            {
                spawnVueLs: () => spawnVueLs() as unknown as MessageConnection,
                delayMs: 0
            }
        )

        ctx.savedInitParams = {
            processId: null,
            rootUri: 'file:///workspace',
            workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
            capabilities: {}
        }
        ctx.vtslsRecoveryPromise = pendingVtslsRecovery.promise

        const recovery = recoverVueLs(ctx, 'connection closed', () => {})
        await new Promise((resolve) => setTimeout(resolve, 0))

        expect(spawnVueLs).not.toHaveBeenCalled()

        pendingVtslsRecovery.resolve()
        await recovery

        expect(spawnVueLs).toHaveBeenCalledOnce()
        expect(recoveredVueLs.listen).toHaveBeenCalledOnce()
        expect(recoveredVueLs.sendRequest).toHaveBeenCalledWith('initialize', expect.anything())
    })

    it('replays only .vue documents on the recovered connection', async () => {
        const { ctx, recoveredConn } = createVueLsRecoveryContext()
        ctx.documentStore.open('file:///workspace/a.ts', 'typescript', 1, 'const a = 1;')
        ctx.documentStore.open('file:///workspace/b.vue', 'vue', 1, '<template/>')

        await recoverVueLs(ctx, 'connection closed', () => {})

        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/b.vue')).toHaveLength(1)
        expect(didOpenCallsFor(recoveredConn, 'file:///workspace/a.ts')).toHaveLength(0)
        expect(ctx.currentVueLs).toBe(recoveredConn)
    })

    it('fails closed without spawning vue_ls when the bounded vtsls recovery chain gives up', async () => {
        const { ctx, recoveredConn } = createVueLsRecoveryContext()
        ctx.vtslsRecoveryPromise = Promise.reject(new Error('vtsls init boom'))
        ctx.vtslsRecoveryPromise.catch(() => {})

        await expect(recoverVueLs(ctx, 'connection closed', () => {})).rejects.toThrow('vtsls init boom')

        expect(recoveredConn.sendRequest).not.toHaveBeenCalled()
        expect(ctx.currentVueLs).not.toBe(recoveredConn)
    })

    it('does not publish the recovered vue_ls connection until initialize and replay complete', async () => {
        const { ctx, oldVueLs, recoveredConn } = createVueLsRecoveryContext()
        const initDeferred = createDeferred<unknown>()
        recoveredConn.sendRequest.mockReturnValue(initDeferred.promise)

        const recovery = recoverVueLs(ctx, 'connection closed', () => {})
        await tick()

        expect(ctx.currentVueLs).toBe(oldVueLs)

        initDeferred.resolve({ capabilities: {} })
        await recovery

        expect(ctx.currentVueLs).toBe(recoveredConn)
    })
})

describe('abandoned recovery', () => {
    type AbandonOptions = { maxRestarts?: number; windowMs?: number }

    function createVueLsAbandonContext(options?: AbandonOptions): {
        ctx: ProxyContext
        recoveredConn: MockConnection
        spawnVueLs: ReturnType<typeof vi.fn>
        spawnVtsls: ReturnType<typeof vi.fn>
        exitUnrecoverable: ReturnType<typeof vi.fn>
    } {
        const upstream = createMockConnection()
        const vtslsConn = createMockConnection()
        const oldVueLs = createMockConnection()
        const recoveredConn = createMockConnection()
        const spawnVueLs = vi.fn().mockReturnValue({ conn: recoveredConn, kill: vi.fn() })
        const spawnVtsls = vi.fn().mockReturnValue({ conn: createMockConnection(), kill: vi.fn() })
        const ctx = createProxyContext(
            upstream as unknown as MessageConnection,
            vtslsConn as unknown as MessageConnection,
            oldVueLs as unknown as MessageConnection,
            {
                spawnVtsls: () => spawnVtsls() as { conn: MessageConnection; kill: () => void },
                spawnVueLs: () => spawnVueLs() as { conn: MessageConnection; kill: () => void },
                delayMs: 0,
                maxRestarts: options?.maxRestarts,
                windowMs: options?.windowMs
            }
        )
        ctx.savedInitParams = SAVED_INIT_PARAMS
        ctx.savedVueTypescriptPluginLocation = '/mock/plugin'
        const exitUnrecoverable = vi.fn()
        ctx.exitUnrecoverable = exitUnrecoverable
        return { ctx, recoveredConn, spawnVueLs, spawnVtsls, exitUnrecoverable }
    }

    function createVtslsAbandonContext(options?: AbandonOptions): ReturnType<typeof createVtslsRecoveryContext> & {
        exitUnrecoverable: ReturnType<typeof vi.fn>
    } {
        const created = createVtslsRecoveryContext(options)
        const exitUnrecoverable = vi.fn()
        created.ctx.exitUnrecoverable = exitUnrecoverable
        return { ...created, exitUnrecoverable }
    }

    function showMessageCalls(ctx: ProxyContext): Array<[string, { type: number; message: string }]> {
        return (ctx.upstream as unknown as MockConnection).sendNotification.mock.calls.filter((call) => call[0] === 'window/showMessage') as Array<
            [string, { type: number; message: string }]
        >
    }

    function expectAbandonedExactlyOnce(ctx: ProxyContext, exitUnrecoverable: ReturnType<typeof vi.fn>, serverName: string, exitReason: string): void {
        expect(exitUnrecoverable).toHaveBeenCalledOnce()
        expect(exitUnrecoverable).toHaveBeenCalledWith(expect.stringContaining(exitReason))

        // Other LSP clients display the message, so it must go out before the exit
        // starts, and must describe what actually happens next.
        const messages = showMessageCalls(ctx)
        expect(messages).toHaveLength(1)
        expect(messages[0]![1].type).toBe(1)
        expect(messages[0]![1].message).toContain(serverName)
        expect(messages[0]![1].message).toContain('exiting so the client can restart it')
        expect(messages[0]![1].message).not.toContain('reload your editor')
        const upstream = ctx.upstream as unknown as MockConnection
        const messageOrder = upstream.sendNotification.mock.invocationCallOrder[upstream.sendNotification.mock.calls.indexOf(messages[0]!)]!
        expect(messageOrder).toBeLessThan(exitUnrecoverable.mock.invocationCallOrder[0]!)
    }

    it('asks the proxy to exit when vtsls recovery is refused by the retry cap', async () => {
        const { ctx, spawnVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 0 })

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('retry cap reached')

        expect(spawnVtsls).not.toHaveBeenCalled()
        expectAbandonedExactlyOnce(ctx, exitUnrecoverable, 'vtsls', 'vtsls')
    })

    it('asks the proxy to exit when vtsls replacements keep failing to initialize', async () => {
        const { ctx, recoveredConn, spawnVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 2, windowMs: 1 })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVtsls(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')

        expect(spawnVtsls).toHaveBeenCalledTimes(2)
        expectAbandonedExactlyOnce(ctx, exitUnrecoverable, 'vtsls', 'vtsls')
    })

    function expectVueLsAbandonedWithoutExit(ctx: ProxyContext, exitUnrecoverable: ReturnType<typeof vi.fn>): void {
        // vtsls still serves definition, hover, references and call hierarchy, .vue
        // files included; losing vue_ls is not worth taking the whole proxy down.
        expect(exitUnrecoverable).not.toHaveBeenCalled()
        expect(ctx.shuttingDown).toBe(false)
        expect(ctx.vtslsInitialized).toBe(true)

        const messages = showMessageCalls(ctx)
        expect(messages).toHaveLength(1)
        expect(messages[0]![1].type).toBe(1)
        expect(messages[0]![1].message).toContain('vue-language-server could not be restarted')
        expect(messages[0]![1].message).toContain('Vue document symbols and template diagnostics are unavailable until the proxy is restarted')
        expect(messages[0]![1].message).not.toContain('exiting')
    }

    it('keeps the proxy running, with one message, when vue_ls recovery is refused by the retry cap', async () => {
        const { ctx, spawnVueLs, exitUnrecoverable } = createVueLsAbandonContext({ maxRestarts: 0 })
        const stale = { message: 'stale template error', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }
        ctx.diagnosticsStore.update('file:///workspace/App.vue', 'vue_ls', [stale], 1)

        await expect(recoverVueLs(ctx, 'connection closed', () => {})).rejects.toThrow('retry cap reached')

        expect(spawnVueLs).not.toHaveBeenCalled()
        expectVueLsAbandonedWithoutExit(ctx, exitUnrecoverable)
        // The lost server's diagnostics must not linger in what vtsls publishes from now on.
        expect(ctx.vueLsDiagnosticsConnection).toBeNull()
        expect(ctx.diagnosticsStore.update('file:///workspace/App.vue', 'vtsls', [], 1)).toEqual([])
    })

    it('keeps the proxy running, with one message, when vue_ls replacements keep failing to initialize', async () => {
        const { ctx, recoveredConn, spawnVueLs, exitUnrecoverable } = createVueLsAbandonContext({ maxRestarts: 2, windowMs: 1 })
        recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))

        await expect(recoverVueLs(ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')

        expect(spawnVueLs).toHaveBeenCalledTimes(2)
        expectVueLsAbandonedWithoutExit(ctx, exitUnrecoverable)
    })

    it('reports vue_ls as lost, without exiting on its own, when its recovery is blocked because vtsls is not initialized', async () => {
        // Only vtsls decides whether the proxy exits; a blocked vue_ls attempt is never
        // retried, so it is reported like any other abandoned vue_ls recovery.
        const { ctx, spawnVueLs, exitUnrecoverable } = createVueLsAbandonContext()
        ctx.vtslsInitialized = false

        await expect(recoverVueLs(ctx, 'connection closed', () => {})).rejects.toThrow('vtsls is not initialized')

        expect(spawnVueLs).not.toHaveBeenCalled()
        expect(exitUnrecoverable).not.toHaveBeenCalled()
        expect(showMessageCalls(ctx)).toHaveLength(1)
        expect(showMessageCalls(ctx)[0]![1].message).toContain('vue-language-server could not be restarted')
    })

    it('asks for the exit only once when an abandoned vtsls recovery also fails the waiting vue_ls recovery', async () => {
        const { ctx, spawnVtsls, spawnVueLs, exitUnrecoverable } = createVueLsAbandonContext({ maxRestarts: 1 })
        // The real exit hook marks the proxy as shutting down synchronously.
        exitUnrecoverable.mockImplementation(() => {
            ctx.shuttingDown = true
        })
        const vtslsCandidate = createMockConnection()
        const vtslsInit = createDeferred<unknown>()
        vtslsCandidate.sendRequest.mockReturnValue(vtslsInit.promise)
        spawnVtsls.mockReturnValue({ conn: vtslsCandidate, kill: vi.fn() })

        const vtslsRecovery = recoverVtsls(ctx, 'connection closed', () => {})
        const vueLsRecovery = recoverVueLs(ctx, 'connection closed', () => {})
        // Let vue_ls get past its restart delay so it is waiting on the vtsls chain.
        await tick()
        await tick()
        vtslsInit.reject(new Error('vtsls initialize failed'))
        await expect(vtslsRecovery).rejects.toThrow('vtsls initialize failed')
        await expect(vueLsRecovery).rejects.toThrow('vtsls initialize failed')

        expect(spawnVueLs).not.toHaveBeenCalled()
        expectAbandonedExactlyOnce(ctx, exitUnrecoverable, 'vtsls', 'vtsls')
    })

    it('does not ask the proxy to exit when recovery succeeds', async () => {
        const vtsls = createVtslsAbandonContext()
        const vueLs = createVueLsAbandonContext()

        await recoverVtsls(vtsls.ctx, 'connection closed', () => {})
        await recoverVueLs(vueLs.ctx, 'connection closed', () => {})

        expect(vtsls.ctx.currentVtsls).toBe(vtsls.recoveredConn)
        expect(vueLs.ctx.currentVueLs).toBe(vueLs.recoveredConn)
        expect(vtsls.exitUnrecoverable).not.toHaveBeenCalled()
        expect(vueLs.exitUnrecoverable).not.toHaveBeenCalled()
        expect(showMessageCalls(vtsls.ctx)).toHaveLength(0)
        expect(showMessageCalls(vueLs.ctx)).toHaveLength(0)
    })

    it('does not ask the proxy to exit when a failed attempt is followed by a successful retry', async () => {
        const { ctx, recoveredConn, spawnVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 2, windowMs: 1 })
        spawnVtsls.mockImplementationOnce(() => {
            throw new Error('spawn failed')
        })

        await recoverVtsls(ctx, 'connection closed', () => {})

        expect(ctx.currentVtsls).toBe(recoveredConn)
        expect(exitUnrecoverable).not.toHaveBeenCalled()
        expect(showMessageCalls(ctx)).toHaveLength(0)
    })

    it('does not ask the proxy to exit when shutdown interrupts the last allowed attempt', async () => {
        const { ctx, recoveredConn, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 1 })
        const initDeferred = createDeferred<unknown>()
        recoveredConn.sendRequest.mockReturnValue(initDeferred.promise)

        const recovery = recoverVtsls(ctx, 'connection closed', () => {})
        await tick()
        ctx.shuttingDown = true
        initDeferred.reject(new Error('initialize failed'))
        await recovery

        expect(exitUnrecoverable).not.toHaveBeenCalled()
        expect(showMessageCalls(ctx)).toHaveLength(0)
    })

    describe('forced restart refused by the rate limit', () => {
        function diagnostic(message: string): {
            message: string
            range: { start: { line: number; character: number }; end: { line: number; character: number } }
        } {
            return { message, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }
        }

        it('leaves a live vtsls fully in service: no exit, no message, nothing superseded', async () => {
            const { ctx, oldVtsls, spawnVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 0 })
            const killVtsls = vi.fn()
            ctx.currentKillVtsls = killVtsls
            ctx.diagnosticsStore.update('file:///workspace/a.ts', 'vtsls', [diagnostic('still valid')], 1)

            await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('restart skipped')

            expect(exitUnrecoverable).not.toHaveBeenCalled()
            expect(showMessageCalls(ctx)).toHaveLength(0)
            expect(spawnVtsls).not.toHaveBeenCalled()
            expect(killVtsls).not.toHaveBeenCalled()
            expect(ctx.currentVtsls).toBe(oldVtsls)
            expect(ctx.vtslsInitialized).toBe(true)
            expect(ctx.vtslsDiagnosticsConnection).toBe(oldVtsls)
            expect(ctx.diagnosticsStore.update('file:///workspace/a.ts', 'vue_ls', [], 1)).toEqual([diagnostic('still valid')])
            expect(ctx.vtslsRecoveryPromise).toBeNull()
        })

        it('leaves a live vue_ls fully in service: no exit, no message, nothing superseded', async () => {
            const { ctx, spawnVueLs, exitUnrecoverable } = createVueLsAbandonContext({ maxRestarts: 0 })
            const liveVueLs = ctx.currentVueLs
            const killVueLs = vi.fn()
            ctx.currentKillVueLs = killVueLs

            await expect(recoverVueLs(ctx, 'request timeout: textDocument/documentSymbol', () => {}, true)).rejects.toThrow('restart skipped')

            expect(exitUnrecoverable).not.toHaveBeenCalled()
            expect(showMessageCalls(ctx)).toHaveLength(0)
            expect(spawnVueLs).not.toHaveBeenCalled()
            expect(killVueLs).not.toHaveBeenCalled()
            expect(ctx.currentVueLs).toBe(liveVueLs)
            expect(ctx.vueLsDiagnosticsConnection).toBe(liveVueLs)
            expect(ctx.vueLsRecoveryPromise).toBeNull()
        })

        it('skips the fourth forced restart inside the window and keeps the third replacement', async () => {
            const { ctx, spawnVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 3 })
            const replacements = [createMockConnection(), createMockConnection(), createMockConnection()]
            const kills = replacements.map((conn) => vi.fn(() => conn.triggerClose()))
            spawnVtsls.mockReset()
            replacements.forEach((conn, index) => spawnVtsls.mockReturnValueOnce({ conn, kill: kills[index] }))

            for (let i = 0; i < 3; i++) {
                await recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)
                expect(ctx.currentVtsls).toBe(replacements[i])
            }
            await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('restart skipped')

            expect(spawnVtsls).toHaveBeenCalledTimes(3)
            expect(kills[2]).not.toHaveBeenCalled()
            expect(ctx.currentVtsls).toBe(replacements[2])
            expect(ctx.vtslsInitialized).toBe(true)
            expect(ctx.vtslsDiagnosticsConnection).toBe(replacements[2])
            expect(exitUnrecoverable).not.toHaveBeenCalled()
            expect(showMessageCalls(ctx)).toHaveLength(0)
        })

        it('still abandons vtsls, and exits, when the refused restart was for a child that is already dead', async () => {
            const { ctx, oldVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 0 })
            // The crash observer is what records that the connection has closed.
            setupVtslsCrashRecovery(ctx, oldVtsls as unknown as MessageConnection, () => Promise.resolve())
            oldVtsls.triggerClose()

            await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('retry cap reached')

            expectAbandonedExactlyOnce(ctx, exitUnrecoverable, 'vtsls', 'vtsls')
            expect(ctx.vtslsInitialized).toBe(false)
        })

        it('still reports vue_ls as lost when the refused restart was for a child that is already dead', async () => {
            const { ctx, exitUnrecoverable } = createVueLsAbandonContext({ maxRestarts: 0 })
            const deadVueLs = ctx.currentVueLs as unknown as MockConnection
            setupVueLsCrashRecovery(ctx, deadVueLs as unknown as MessageConnection, () => Promise.resolve())
            deadVueLs.triggerClose()

            await expect(recoverVueLs(ctx, 'request timeout: textDocument/documentSymbol', () => {}, true)).rejects.toThrow('retry cap reached')

            expectVueLsAbandonedWithoutExit(ctx, exitUnrecoverable)
        })
    })

    describe('a skipped restart is never an active recovery', () => {
        it('does not publish a recovery promise for vtsls, even momentarily', async () => {
            // Anything that awaits the active recovery in the same tick (the next step
            // of a hover ladder, say) would otherwise be rejected with the skip.
            const { ctx } = createVtslsAbandonContext({ maxRestarts: 0 })

            const skipped = recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)

            expect(ctx.vtslsRecoveryPromise).toBeNull()
            await expect(skipped).rejects.toThrow('restart skipped')
            expect(ctx.vtslsRecoveryPromise).toBeNull()
        })

        it('does not publish a recovery promise for vue_ls, even momentarily', async () => {
            const { ctx } = createVueLsAbandonContext({ maxRestarts: 0 })

            const skipped = recoverVueLs(ctx, 'request timeout: textDocument/documentSymbol', () => {}, true)

            expect(ctx.vueLsRecoveryPromise).toBeNull()
            await expect(skipped).rejects.toThrow('restart skipped')
        })

        it('does not consume restart budget', async () => {
            const { ctx, recoveredConn } = createVtslsAbandonContext({ maxRestarts: 1, windowMs: 20 })
            await recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)
            expect(ctx.currentVtsls).toBe(recoveredConn)

            for (let i = 0; i < 5; i++) {
                await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('restart skipped')
            }
            expect(ctx.vtslsRetry.restartCount).toBe(1)
        })
    })

    describe('vue_ls lost is terminal', () => {
        async function loseVueLs(): Promise<ReturnType<typeof createVueLsAbandonContext> & { deadVueLs: MockConnection }> {
            const created = createVueLsAbandonContext({ maxRestarts: 2, windowMs: 1 })
            const deadVueLs = created.ctx.currentVueLs as unknown as MockConnection
            setupVueLsCrashRecovery(created.ctx, deadVueLs as unknown as MessageConnection, () => Promise.resolve())
            deadVueLs.triggerClose()
            created.recoveredConn.sendRequest.mockRejectedValue(new Error('initialize failed'))
            await expect(recoverVueLs(created.ctx, 'connection closed', () => {})).rejects.toThrow('initialize failed')
            expect(created.spawnVueLs).toHaveBeenCalledTimes(2)
            expect(showMessageCalls(created.ctx)).toHaveLength(1)
            return { ...created, deadVueLs }
        }

        it('marks vue_ls as lost and tells waiting requests', async () => {
            const created = createVueLsAbandonContext({ maxRestarts: 0 })
            const notified = vi.fn()
            created.ctx.vueLsLostListeners.add(notified)
            expect(created.ctx.vueLsLost).toBe(false)

            await expect(recoverVueLs(created.ctx, 'connection closed', () => {})).rejects.toThrow('retry cap reached')

            expect(created.ctx.vueLsLost).toBe(true)
            expect(notified).toHaveBeenCalledOnce()
        })

        it('never marks vue_ls as lost for a skipped restart or a successful recovery', async () => {
            const skipped = createVueLsAbandonContext({ maxRestarts: 0 })
            await expect(recoverVueLs(skipped.ctx, 'request timeout: textDocument/documentSymbol', () => {}, true)).rejects.toThrow('restart skipped')
            expect(skipped.ctx.vueLsLost).toBe(false)

            const recovered = createVueLsAbandonContext()
            await recoverVueLs(recovered.ctx, 'connection closed', () => {})
            expect(recovered.ctx.vueLsLost).toBe(false)
        })

        it.each([
            { name: 'a crash', reason: 'connection closed', forceKill: false },
            { name: 'a request timeout', reason: 'request timeout: textDocument/documentSymbol', forceKill: true }
        ])('refuses a later restart asked for by $name, without reporting the loss again', async ({ reason, forceKill }) => {
            const { ctx, spawnVueLs, exitUnrecoverable } = await loseVueLs()

            await expect(recoverVueLs(ctx, reason, () => {}, forceKill)).rejects.toThrow('vue-language-server is unavailable until the proxy is restarted')

            expect(spawnVueLs).toHaveBeenCalledTimes(2)
            expect(showMessageCalls(ctx)).toHaveLength(1)
            expect(exitUnrecoverable).not.toHaveBeenCalled()
            expect(ctx.vueLsRecoveryPromise).toBeNull()
        })

        it('stays lost after the restart budget frees up: no respawn, no kill of the dead connection', async () => {
            const { ctx, spawnVueLs, deadVueLs } = await loseVueLs()
            const killVueLs = vi.fn()
            ctx.currentKillVueLs = killVueLs
            // Everything that could have refused the restart has now cleared.
            await new Promise((resolve) => setTimeout(resolve, 10))
            ctx.vueLsConsecutiveRecoveryFailures = 0
            expect(ctx.vueLsRetry.hasBudget()).toBe(true)
            spawnVueLs.mockReturnValue({ conn: createMockConnection(), kill: vi.fn() })

            await expect(recoverVueLs(ctx, 'request timeout: textDocument/documentSymbol', () => {}, true)).rejects.toThrow('is unavailable')
            await tick()

            expect(spawnVueLs).toHaveBeenCalledTimes(2)
            expect(killVueLs).not.toHaveBeenCalled()
            expect(ctx.currentVueLs).toBe(deadVueLs)
            expect(ctx.intentionalRecoveryCloses.size).toBe(0)
            expect(showMessageCalls(ctx)).toHaveLength(1)
        })

        it('does not keep a force-killed connection marked when its close arrives only after vue_ls was lost', () => {
            const { ctx } = createVueLsAbandonContext()
            const killed = ctx.currentVueLs as unknown as MockConnection
            const recoverFn = vi.fn(() => Promise.resolve())
            setupVueLsCrashRecovery(ctx, killed as unknown as MessageConnection, recoverFn)
            // Recovery killed it, every replacement then failed, and SIGTERM lands late.
            ctx.intentionalRecoveryCloses.add(killed as unknown as MessageConnection)
            ctx.vueLsLost = true

            killed.triggerClose()

            expect(ctx.intentionalRecoveryCloses.size).toBe(0)
            expect(recoverFn).not.toHaveBeenCalled()
        })

        it('leaves vtsls recovery untouched: a vtsls crash after vue_ls was lost is still handed to recovery', () => {
            const { ctx } = createVueLsAbandonContext()
            const vtsls = ctx.currentVtsls as unknown as MockConnection
            const recoverFn = vi.fn(() => Promise.resolve())
            setupVtslsCrashRecovery(ctx, vtsls as unknown as MessageConnection, recoverFn)
            ctx.vueLsLost = true

            vtsls.triggerClose()

            expect(recoverFn).toHaveBeenCalledOnce()
            expect(recoverFn).toHaveBeenCalledWith('connection closed')
        })

        it('ignores a repeated close of the lost connection', async () => {
            const { ctx, deadVueLs, spawnVueLs } = await loseVueLs()
            const recoverFn = vi.fn(() => Promise.resolve())
            setupVueLsCrashRecovery(ctx, deadVueLs as unknown as MessageConnection, recoverFn)

            deadVueLs.triggerClose()
            await tick()

            expect(recoverFn).not.toHaveBeenCalled()
            expect(spawnVueLs).toHaveBeenCalledTimes(2)
            expect(showMessageCalls(ctx)).toHaveLength(1)
        })
    })

    describe('which connections count as closed', () => {
        // A refused restart may only leave a child "in service" if it is really still
        // running, so a close is recorded however it came about.
        it('records a connection that closed because recovery killed it on purpose', async () => {
            const { ctx, oldVtsls, exitUnrecoverable } = createVtslsAbandonContext({ maxRestarts: 0 })
            const recoverFn = vi.fn(() => Promise.resolve())
            setupVtslsCrashRecovery(ctx, oldVtsls as unknown as MessageConnection, recoverFn)
            ctx.intentionalRecoveryCloses.add(oldVtsls as unknown as MessageConnection)

            oldVtsls.triggerClose()

            expect(recoverFn).not.toHaveBeenCalled()
            expect(ctx.closedChildConnections.has(oldVtsls as unknown as MessageConnection)).toBe(true)
            // Dead, so a refused restart must not "leave it in service".
            await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('retry cap reached')
            expect(exitUnrecoverable).toHaveBeenCalledOnce()
        })

        it('records a connection that closed while the proxy was shutting down', () => {
            const { ctx, oldVtsls } = createVtslsAbandonContext()
            const recoverFn = vi.fn(() => Promise.resolve())
            setupVtslsCrashRecovery(ctx, oldVtsls as unknown as MessageConnection, recoverFn)
            ctx.shuttingDown = true

            oldVtsls.triggerClose()

            expect(recoverFn).not.toHaveBeenCalled()
            expect(ctx.closedChildConnections.has(oldVtsls as unknown as MessageConnection)).toBe(true)
        })

        it('does not record a connection that is still open, or a different connection closing', async () => {
            const { ctx, oldVtsls } = createVtslsAbandonContext({ maxRestarts: 0 })
            const other = createMockConnection()
            setupVtslsCrashRecovery(ctx, oldVtsls as unknown as MessageConnection, () => Promise.resolve())
            setupVtslsCrashRecovery(ctx, other as unknown as MessageConnection, () => Promise.resolve())

            other.triggerClose()

            expect(ctx.closedChildConnections.has(oldVtsls as unknown as MessageConnection)).toBe(false)
            await expect(recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)).rejects.toThrow('restart skipped')
        })

        it('does not kill, or mark as intentionally closed, a connection that has already closed', async () => {
            const { ctx, oldVtsls, recoveredConn } = createVtslsAbandonContext()
            const killVtsls = vi.fn()
            ctx.currentKillVtsls = killVtsls
            setupVtslsCrashRecovery(ctx, oldVtsls as unknown as MessageConnection, () => Promise.resolve())
            oldVtsls.triggerClose()

            await recoverVtsls(ctx, 'request timeout: textDocument/hover', () => {}, true)

            expect(ctx.currentVtsls).toBe(recoveredConn)
            expect(killVtsls).not.toHaveBeenCalled()
            // Nothing would ever remove the marker: the close has already happened.
            expect(ctx.intentionalRecoveryCloses.size).toBe(0)
        })
    })
})
