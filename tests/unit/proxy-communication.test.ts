import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import * as logger from '@src/logger.js'
const { safeSendNotification } = await import('@src/proxy-communication.js')

function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('safeSendNotification', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('forwards method and params to the connection', () => {
        const conn = { sendNotification: vi.fn().mockResolvedValue(undefined) }
        safeSendNotification(conn as unknown as MessageConnection, 'textDocument/didChange', { some: 'params' })
        expect(conn.sendNotification).toHaveBeenCalledWith('textDocument/didChange', { some: 'params' })
    })

    it('logs and swallows an asynchronous write failure (EPIPE to a dead child)', async () => {
        const conn = { sendNotification: vi.fn().mockRejectedValue(new Error('write EPIPE')) }
        safeSendNotification(conn as unknown as MessageConnection, 'textDocument/didChange', {})
        await tick()
        expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('textDocument/didChange'))
        expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('write EPIPE'))
    })

    it('logs and swallows a synchronous throw (disposed connection)', () => {
        const conn = {
            sendNotification: vi.fn(() => {
                throw new Error('connection disposed')
            })
        }
        expect(() => safeSendNotification(conn as unknown as MessageConnection, 'tsserver/response', [1, null])).not.toThrow()
        expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('connection disposed'))
    })

    it('uses the label in the failure log when provided', async () => {
        const conn = { sendNotification: vi.fn().mockRejectedValue(new Error('write EPIPE')) }
        safeSendNotification(conn as unknown as MessageConnection, 'tsserver/response', [42, null], 'tsserver/response #42')
        await tick()
        expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('tsserver/response #42'))
    })

    it('handles a connection whose sendNotification returns void (mock connections)', () => {
        const conn = { sendNotification: vi.fn() }
        expect(() => safeSendNotification(conn as unknown as MessageConnection, 'initialized', {})).not.toThrow()
        expect(logger.warn).not.toHaveBeenCalled()
    })
})

const { tryRequest } = await import('@src/proxy-communication.js')
const { createProxyContext } = await import('@src/proxy-context.js')
const { DownstreamRequestTimeoutError, RestartSkippedError, ChildServerLostError } = await import('@src/proxy-types.js')

describe('tryRequest', () => {
    function createCtx(vtsls: { sendRequest: ReturnType<typeof vi.fn> }) {
        const conn = () =>
            ({
                sendRequest: vi.fn().mockResolvedValue(null),
                sendNotification: vi.fn(),
                onRequest: vi.fn(),
                onNotification: vi.fn(),
                onClose: vi.fn(),
                listen: vi.fn(),
                dispose: vi.fn()
            }) as unknown as MessageConnection
        return createProxyContext(conn(), { ...(conn() as object), sendRequest: vtsls.sendRequest } as unknown as MessageConnection, conn())
    }

    it('returns the downstream result on success', async () => {
        const sendRequest = vi.fn().mockResolvedValue({ ok: true })
        const ctx = createCtx({ sendRequest })
        await expect(tryRequest(ctx, 'vtsls', 'textDocument/definition', { p: 1 }, 50)).resolves.toEqual({
            result: { ok: true },
            timedOut: false,
            timedOutConnection: null
        })
    })

    it('swallows a downstream timeout into { result: null, timedOut: true }', async () => {
        const sendRequest = vi.fn().mockReturnValue(new Promise(() => {}))
        const ctx = createCtx({ sendRequest })
        await expect(tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 10)).resolves.toMatchObject({ result: null, timedOut: true })
    })

    it('rethrows non-timeout errors', async () => {
        const sendRequest = vi.fn().mockRejectedValue(new Error('boom'))
        const ctx = createCtx({ sendRequest })
        await expect(tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 50)).rejects.toThrow('boom')
        expect(DownstreamRequestTimeoutError).toBeDefined()
    })
})

const { sendDownstreamRequest, maybeRecoverVtslsAfterTimeout } = await import('@src/proxy-communication.js')

describe('request timeouts and restarts', () => {
    type FakeConnection = MessageConnection & { sendRequest: ReturnType<typeof vi.fn> }

    function fakeConnection(sendRequest: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(null)): FakeConnection {
        return {
            sendRequest,
            sendNotification: vi.fn(),
            onRequest: vi.fn(),
            onNotification: vi.fn(),
            onClose: vi.fn(),
            listen: vi.fn(),
            dispose: vi.fn()
        } as unknown as FakeConnection
    }

    function createRecoverableContext(): {
        ctx: ReturnType<typeof createProxyContext>
        hungVtsls: FakeConnection
        hungVueLs: FakeConnection
        recoverVtsls: ReturnType<typeof vi.fn>
        recoverVueLs: ReturnType<typeof vi.fn>
    } {
        // vscode-jsonrpc leaves a pending request unsettled when its connection closes,
        // so a request sent to a child that is later replaced only ever times out.
        const hungVtsls = fakeConnection(vi.fn().mockReturnValue(new Promise(() => {})))
        const hungVueLs = fakeConnection(vi.fn().mockReturnValue(new Promise(() => {})))
        const ctx = createProxyContext(fakeConnection(), hungVtsls, hungVueLs, {
            spawnVtsls: () => fakeConnection(),
            spawnVueLs: () => fakeConnection(),
            requestTimeoutMs: 20
        })
        const recoverVtsls = vi.fn().mockResolvedValue(undefined)
        const recoverVueLs = vi.fn().mockResolvedValue(undefined)
        ctx.recoverVtsls = recoverVtsls
        ctx.recoverVueLs = recoverVueLs
        return { ctx, hungVtsls, hungVueLs, recoverVtsls, recoverVueLs }
    }

    describe.each([
        { target: 'vtsls' as const, method: 'textDocument/references' },
        { target: 'vue_ls' as const, method: 'textDocument/documentSymbol' }
    ])('sendDownstreamRequest to $target', ({ target, method }) => {
        const currentOf = (ctx: ReturnType<typeof createProxyContext>): MessageConnection => (target === 'vtsls' ? ctx.currentVtsls : ctx.currentVueLs)
        const replace = (ctx: ReturnType<typeof createProxyContext>, conn: MessageConnection): void => {
            if (target === 'vtsls') ctx.currentVtsls = conn
            else ctx.currentVueLs = conn
        }

        it('restarts the child when the request times out on its current connection', async () => {
            const { ctx, recoverVtsls, recoverVueLs } = createRecoverableContext()
            const recover = target === 'vtsls' ? recoverVtsls : recoverVueLs
            const hung = currentOf(ctx) as FakeConnection
            const replacement = fakeConnection(vi.fn().mockResolvedValue({ from: 'replacement' }))
            recover.mockImplementation(async () => {
                replace(ctx, replacement)
            })

            await expect(sendDownstreamRequest(ctx, target, method, { p: 1 })).resolves.toEqual({ from: 'replacement' })

            expect(recover).toHaveBeenCalledOnce()
            expect(recover).toHaveBeenCalledWith(`request timeout: ${method}`, true)
            expect(hung.sendRequest).toHaveBeenCalledOnce()
        })

        it('does not restart the replacement when the request timed out on a connection that was already replaced', async () => {
            const { ctx, recoverVtsls, recoverVueLs } = createRecoverableContext()
            const replacement = fakeConnection(vi.fn().mockResolvedValue({ from: 'replacement' }))

            const request = sendDownstreamRequest(ctx, target, method, { p: 1 })
            // Another request's timeout already replaced the child while this one was pending.
            await tick()
            replace(ctx, replacement)

            await expect(request).resolves.toEqual({ from: 'replacement' })

            expect(recoverVtsls).not.toHaveBeenCalled()
            expect(recoverVueLs).not.toHaveBeenCalled()
            expect(replacement.sendRequest).toHaveBeenCalledOnce()
            // The trailing argument is the cancellation token vscode-jsonrpc strips off.
            expect(replacement.sendRequest).toHaveBeenCalledWith(method, { p: 1 }, expect.anything())
            expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('already been replaced'))
        })

        it('fails with the timeout, still without a restart, when the retry on the replacement also times out', async () => {
            const { ctx, recoverVtsls, recoverVueLs } = createRecoverableContext()
            const slowReplacement = fakeConnection(vi.fn().mockReturnValue(new Promise(() => {})))

            const request = sendDownstreamRequest(ctx, target, method, { p: 1 })
            await tick()
            replace(ctx, slowReplacement)

            await expect(request).rejects.toBeInstanceOf(DownstreamRequestTimeoutError)

            expect(slowReplacement.sendRequest).toHaveBeenCalledOnce()
            expect(recoverVtsls).not.toHaveBeenCalled()
            expect(recoverVueLs).not.toHaveBeenCalled()
        })
    })

    describe('maybeRecoverVtslsAfterTimeout', () => {
        it('reports the connection a one-shot request timed out on', async () => {
            const { ctx, hungVtsls } = createRecoverableContext()

            const attempt = await tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 10)

            expect(attempt).toEqual({ result: null, timedOut: true, timedOutConnection: hungVtsls })
        })

        it('restarts vtsls in the background when the request timed out on its current connection', async () => {
            const { ctx, recoverVtsls } = createRecoverableContext()

            const attempt = await tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 10)
            const recovery = maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/hover', attempt.timedOutConnection)

            expect(recoverVtsls).toHaveBeenCalledOnce()
            expect(recoverVtsls).toHaveBeenCalledWith('request timeout: textDocument/hover', true)
            expect(recovery).not.toBeNull()
            await recovery
        })

        it('does not restart the replacement when the request timed out on a connection that was already replaced', async () => {
            const { ctx, recoverVtsls } = createRecoverableContext()
            const replacement = fakeConnection()

            const pending = tryRequest(ctx, 'vtsls', 'textDocument/definition', {}, 10)
            await tick()
            ctx.currentVtsls = replacement
            const attempt = await pending
            const recovery = maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/definition', attempt.timedOutConnection)

            expect(recoverVtsls).not.toHaveBeenCalled()
            // Callers await this and then retry against the current connection.
            expect(recovery).not.toBeNull()
            await expect(recovery).resolves.toBeUndefined()
            expect(logger.warn).toHaveBeenCalledWith('proxy', expect.stringContaining('already been replaced'))
        })

        it('judges each timeout by its own connection, whatever else timed out in between', async () => {
            // The caller hands over the connection explicitly, so awaiting other work
            // between the timeout and the restart decision cannot mix requests up.
            const { ctx, recoverVtsls } = createRecoverableContext()
            const hungReplacement = fakeConnection(vi.fn().mockReturnValue(new Promise(() => {})))

            const stalePending = tryRequest(ctx, 'vtsls', 'textDocument/definition', {}, 10)
            await tick()
            ctx.currentVtsls = hungReplacement
            const stale = await stalePending
            const current = await tryRequest(ctx, 'vtsls', 'textDocument/definition', {}, 10)

            maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/definition', stale.timedOutConnection)
            expect(recoverVtsls).not.toHaveBeenCalled()

            maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/definition', current.timedOutConnection)
            expect(recoverVtsls).toHaveBeenCalledOnce()
        })

        it('joins a recovery that is already running instead of starting another', async () => {
            const { ctx, hungVtsls, recoverVtsls } = createRecoverableContext()
            const active = Promise.resolve()
            ctx.vtslsRecoveryPromise = active

            expect(maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/hover', hungVtsls)).toBe(active)
            expect(recoverVtsls).not.toHaveBeenCalled()
        })

        it('swallows a skipped restart: nothing to wait for and nothing reported as an error', async () => {
            const { ctx, hungVtsls, recoverVtsls } = createRecoverableContext()
            recoverVtsls.mockRejectedValue(new RestartSkippedError('vtsls', 'restart budget exhausted'))
            vi.mocked(logger.error).mockClear()

            await expect(maybeRecoverVtslsAfterTimeout(ctx, 'textDocument/hover', hungVtsls)).resolves.toBeUndefined()

            expect(logger.error).not.toHaveBeenCalled()
        })
    })

    describe('a skipped restart on the default path', () => {
        it.each(['vtsls', 'vue_ls'] as const)('fails the %s request with its own timeout error, not the skip', async (target) => {
            const { ctx, recoverVtsls, recoverVueLs } = createRecoverableContext()
            const recover = target === 'vtsls' ? recoverVtsls : recoverVueLs
            recover.mockRejectedValue(new RestartSkippedError(target, 'restart budget exhausted'))

            const failure = await sendDownstreamRequest(ctx, target, 'textDocument/references', {}).then(
                () => null,
                (error: unknown) => error
            )

            expect(failure).toBeInstanceOf(DownstreamRequestTimeoutError)
            expect(failure).not.toBeInstanceOf(RestartSkippedError)
            expect(recover).toHaveBeenCalledOnce()
        })
    })

    describe('once vue_ls is lost for good', () => {
        function loseVueLs(ctx: ReturnType<typeof createProxyContext>): void {
            ctx.vueLsLost = true
            for (const notify of [...ctx.vueLsLostListeners]) notify()
        }

        it('fails a direct vue_ls request at once with a clear error, without touching the dead connection or restarting', async () => {
            const { ctx, hungVueLs, recoverVueLs } = createRecoverableContext()
            loseVueLs(ctx)

            const failure = await sendDownstreamRequest(ctx, 'vue_ls', 'textDocument/documentSymbol', {}).then(
                () => null,
                (error: unknown) => error
            )

            expect(failure).toBeInstanceOf(ChildServerLostError)
            expect((failure as Error).message).toContain('vue-language-server is unavailable until the proxy is restarted')
            expect(hungVueLs.sendRequest).not.toHaveBeenCalled()
            expect(recoverVueLs).not.toHaveBeenCalled()
        })

        it('turns a one-shot vue_ls ladder step into "no result": not an error and not a timeout', async () => {
            const { ctx, hungVueLs, recoverVueLs } = createRecoverableContext()
            loseVueLs(ctx)

            await expect(tryRequest(ctx, 'vue_ls', 'textDocument/definition', {}, 10)).resolves.toEqual({
                result: null,
                timedOut: false,
                timedOutConnection: null
            })

            expect(hungVueLs.sendRequest).not.toHaveBeenCalled()
            expect(recoverVueLs).not.toHaveBeenCalled()
        })

        it('releases requests that were already pending when vue_ls was lost, instead of leaving them to time out', async () => {
            const { ctx, recoverVueLs } = createRecoverableContext()
            ctx.requestTimeoutMs = 60_000

            const direct = sendDownstreamRequest(ctx, 'vue_ls', 'textDocument/documentSymbol', {}).then(
                () => null,
                (error: unknown) => error
            )
            const step = tryRequest(ctx, 'vue_ls', 'textDocument/hover', {}, 60_000)
            await tick()
            loseVueLs(ctx)

            expect(await direct).toBeInstanceOf(ChildServerLostError)
            await expect(step).resolves.toEqual({ result: null, timedOut: false, timedOutConnection: null })
            expect(recoverVueLs).not.toHaveBeenCalled()
            expect(ctx.vueLsLostListeners.size).toBe(0)
        })

        it('reports a request that was waiting on the vue_ls recovery as lost when that recovery is abandoned', async () => {
            const { ctx, hungVueLs } = createRecoverableContext()
            let abandon!: (err: Error) => void
            ctx.vueLsRecoveryPromise = new Promise<void>((_, reject) => {
                abandon = reject
            })

            const step = tryRequest(ctx, 'vue_ls', 'textDocument/definition', {}, 10)
            await tick()
            loseVueLs(ctx)
            abandon(new Error('vue_ls recovery retry cap reached'))

            await expect(step).resolves.toEqual({ result: null, timedOut: false, timedOutConnection: null })
            expect(hungVueLs.sendRequest).not.toHaveBeenCalled()
        })

        it('reports a timed-out request as lost when the restart it asked for ends in vue_ls being abandoned', async () => {
            const { ctx, recoverVueLs } = createRecoverableContext()
            recoverVueLs.mockImplementation(async () => {
                loseVueLs(ctx)
                throw new Error('vue_ls replacement initialize failed')
            })

            const failure = await sendDownstreamRequest(ctx, 'vue_ls', 'textDocument/documentSymbol', {}).then(
                () => null,
                (error: unknown) => error
            )

            expect(recoverVueLs).toHaveBeenCalledOnce()
            expect(failure).toBeInstanceOf(ChildServerLostError)
        })

        it('does not register loss listeners that outlive their request', async () => {
            const { ctx } = createRecoverableContext()
            ctx.currentVueLs = fakeConnection(vi.fn().mockResolvedValue([{ name: 'template' }]))

            await sendDownstreamRequest(ctx, 'vue_ls', 'textDocument/documentSymbol', {})

            expect(ctx.vueLsLostListeners.size).toBe(0)
        })

        it('leaves vtsls requests alone', async () => {
            const { ctx } = createRecoverableContext()
            ctx.currentVtsls = fakeConnection(vi.fn().mockResolvedValue({ contents: 'ok' }))
            loseVueLs(ctx)

            await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/hover', {})).resolves.toEqual({ contents: 'ok' })
        })
    })
})

const { CancellationToken } = await import('vscode-jsonrpc/node')
const { RequestDeadline, RequestDeadlineExceededError } = await import('@src/helpers/request-deadline.js')

describe('giving up on a child request', () => {
    type Token = { isCancellationRequested: boolean }

    function setup(options: { recoverable?: boolean } = {}) {
        const tokens: Token[] = []
        const sendRequest = vi.fn((...args: unknown[]) => {
            tokens.push(args[args.length - 1] as Token)
            return new Promise(() => {})
        })
        const conn = (): MessageConnection =>
            ({
                sendRequest,
                sendNotification: vi.fn(),
                onRequest: vi.fn(),
                onNotification: vi.fn(),
                onClose: vi.fn(),
                listen: vi.fn(),
                dispose: vi.fn()
            }) as unknown as MessageConnection
        const ctx = createProxyContext(
            conn(),
            conn(),
            conn(),
            options.recoverable ? { spawnVtsls: () => conn(), spawnVueLs: () => conn(), requestTimeoutMs: 20 } : { requestTimeoutMs: 20 }
        )
        const recoverVtsls = vi.fn().mockResolvedValue(undefined)
        ctx.recoverVtsls = recoverVtsls
        return { ctx, sendRequest, tokens, recoverVtsls }
    }

    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('sends every child request with a cancellation token, left alone when the child answers', async () => {
        const { ctx, sendRequest, tokens } = setup()
        sendRequest.mockImplementation((...args: unknown[]) => {
            tokens.push(args[args.length - 1] as Token)
            return Promise.resolve({ ok: true })
        })

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/hover', { p: 1 })).resolves.toEqual({ ok: true })

        expect(sendRequest).toHaveBeenCalledWith('textDocument/hover', { p: 1 }, expect.anything())
        expect(CancellationToken.is(tokens[0])).toBe(true)
        expect(tokens[0]!.isCancellationRequested).toBe(false)
    })

    it('cancels a request that timed out', async () => {
        const { ctx, tokens } = setup()

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'workspace/symbol', { query: 'a' }, { retryOnTimeout: false, timeoutMs: 10 })).rejects.toBeInstanceOf(
            DownstreamRequestTimeoutError
        )

        expect(tokens).toHaveLength(1)
        expect(tokens[0]!.isCancellationRequested).toBe(true)
    })

    it('does not cancel on a connection whose close was already observed', async () => {
        const { ctx, tokens } = setup()
        // A real connection throws from sendNotification once it has closed.
        ctx.closedChildConnections.add(ctx.currentVtsls)

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'workspace/symbol', {}, { retryOnTimeout: false, timeoutMs: 10 })).rejects.toBeInstanceOf(
            DownstreamRequestTimeoutError
        )

        expect(tokens[0]!.isCancellationRequested).toBe(false)
    })

    it('gives up and cancels at the request deadline, without a restart for the request', async () => {
        const { ctx, tokens, recoverVtsls } = setup({ recoverable: true })
        const deadline = new RequestDeadline('textDocument/references', 10)

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/references', {}, { timeoutMs: 1000, deadline })).rejects.toBeInstanceOf(
            RequestDeadlineExceededError
        )

        expect(tokens[0]!.isCancellationRequested).toBe(true)
        expect(recoverVtsls).not.toHaveBeenCalled()
        deadline.dispose()
    })

    it('sends nothing once the deadline has passed', async () => {
        const { ctx, sendRequest } = setup()
        const deadline = new RequestDeadline('textDocument/references', 1)
        await new Promise((resolve) => setTimeout(resolve, 5))

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/references', {}, { deadline })).rejects.toBeInstanceOf(RequestDeadlineExceededError)
        await expect(tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 50, deadline)).rejects.toBeInstanceOf(RequestDeadlineExceededError)

        expect(sendRequest).not.toHaveBeenCalled()
    })

    it('stops waiting for a restart at the deadline and does not retry afterwards', async () => {
        const { ctx, sendRequest, recoverVtsls } = setup({ recoverable: true })
        // The restart takes longer than the request has left.
        let restartFinished = false
        recoverVtsls.mockReturnValue(
            new Promise<void>((resolve) =>
                setTimeout(() => {
                    restartFinished = true
                    resolve()
                }, 200)
            )
        )
        const deadline = new RequestDeadline('textDocument/references', 60)

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/references', {}, { deadline })).rejects.toBeInstanceOf(RequestDeadlineExceededError)
        expect(recoverVtsls).toHaveBeenCalledOnce()
        expect(restartFinished).toBe(false)

        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(restartFinished).toBe(true)
        expect(sendRequest).toHaveBeenCalledOnce()
    })

    describe('a deadline that passes without its timer having run', () => {
        // A busy event loop: the clock is past the deadline, the deadline's timer has
        // not had its turn, and something else gets to run first.
        beforeEach(() => {
            vi.useFakeTimers()
        })

        afterEach(() => {
            vi.useRealTimers()
        })

        it('sends nothing when the restart it waited for finishes after the deadline', async () => {
            const { ctx, sendRequest } = setup()
            let finishRestart!: () => void
            ctx.vtslsRecoveryPromise = new Promise<void>((resolve) => {
                finishRestart = resolve
            })
            const deadline = new RequestDeadline('textDocument/hover', 1000)

            const request = sendDownstreamRequest(ctx, 'vtsls', 'textDocument/hover', {}, { deadline })
            const outcome = request.catch((err: unknown) => err)
            vi.setSystemTime(Date.now() + 2000)
            finishRestart()

            expect(await outcome).toBeInstanceOf(RequestDeadlineExceededError)
            expect(sendRequest).not.toHaveBeenCalled()
            deadline.dispose()
        })

        it('does not restart the child for a stage that timed out after the deadline', async () => {
            const { ctx, sendRequest, recoverVtsls } = setup({ recoverable: true })
            const deadline = new RequestDeadline('textDocument/references', 1000)

            const request = sendDownstreamRequest(ctx, 'vtsls', 'textDocument/references', {}, { timeoutMs: 500, deadline })
            const outcome = request.catch((err: unknown) => err)
            // Let the request go out first; the clock then jumps while it is in flight.
            await vi.advanceTimersByTimeAsync(0)
            expect(sendRequest).toHaveBeenCalledOnce()
            vi.setSystemTime(Date.now() + 2000)
            await vi.advanceTimersByTimeAsync(500)

            expect(await outcome).toBeInstanceOf(RequestDeadlineExceededError)
            expect(recoverVtsls).not.toHaveBeenCalled()
            deadline.dispose()
        })

        it('reports a one-shot stage that timed out after the deadline as the deadline, not as a timeout to fall back from', async () => {
            const { ctx, sendRequest } = setup()
            const deadline = new RequestDeadline('textDocument/hover', 1000)

            const attempt = tryRequest(ctx, 'vtsls', 'textDocument/hover', {}, 500, deadline)
            const outcome = attempt.catch((err: unknown) => err)
            await vi.advanceTimersByTimeAsync(0)
            expect(sendRequest).toHaveBeenCalledOnce()
            vi.setSystemTime(Date.now() + 2000)
            await vi.advanceTimersByTimeAsync(500)

            expect(await outcome).toBeInstanceOf(RequestDeadlineExceededError)
            deadline.dispose()
        })
    })

    it('stops waiting for a restart another request started', async () => {
        const { ctx, sendRequest } = setup()
        ctx.vtslsRecoveryPromise = new Promise<void>(() => {})
        const deadline = new RequestDeadline('textDocument/hover', 20)

        await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/hover', {}, { deadline })).rejects.toBeInstanceOf(RequestDeadlineExceededError)

        expect(sendRequest).not.toHaveBeenCalled()
    })
})

describe('cancellation over a real connection', () => {
    it('writes $/cancelRequest for the request that timed out', async () => {
        const { PassThrough } = await import('node:stream')
        const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = await import('vscode-jsonrpc/node')
        const toChild = new PassThrough()
        const toProxy = new PassThrough()
        const proxySide = createMessageConnection(new StreamMessageReader(toProxy), new StreamMessageWriter(toChild))
        const childSide = createMessageConnection(new StreamMessageReader(toChild), new StreamMessageWriter(toProxy))
        const cancelled = vi.fn()
        childSide.onRequest('textDocument/references', (_params: unknown, token: { onCancellationRequested: (listener: () => void) => void }) => {
            // A handler that only ends when it is cancelled, like a long tsserver call.
            return new Promise((resolve) => {
                token.onCancellationRequested(() => {
                    cancelled()
                    resolve([])
                })
            })
        })
        childSide.listen()
        proxySide.listen()
        const idle = (): MessageConnection =>
            ({ sendRequest: vi.fn(), sendNotification: vi.fn(), onRequest: vi.fn(), onNotification: vi.fn(), onClose: vi.fn() }) as unknown as MessageConnection
        const ctx = createProxyContext(idle(), proxySide, idle(), { requestTimeoutMs: 30 })

        try {
            await expect(sendDownstreamRequest(ctx, 'vtsls', 'textDocument/references', { p: 1 })).rejects.toBeInstanceOf(DownstreamRequestTimeoutError)
            await new Promise((resolve) => setTimeout(resolve, 30))

            expect(cancelled).toHaveBeenCalledOnce()
        } finally {
            proxySide.dispose()
            childSide.dispose()
        }
    })
})
