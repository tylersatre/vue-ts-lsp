import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node'
import { LSPErrorCodes } from 'vscode-languageserver-protocol'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import * as logger from '@src/logger.js'
import type { RequestDeadline } from '@src/helpers/request-deadline.js'
const { runWithRequestDeadline } = await import('@src/proxy-handlers.js')
const { createProxyContext } = await import('@src/proxy-context.js')

describe('runWithRequestDeadline', () => {
    const conn = (): MessageConnection =>
        ({ sendRequest: vi.fn(), sendNotification: vi.fn(), onRequest: vi.fn(), onNotification: vi.fn(), onClose: vi.fn() }) as unknown as MessageConnection
    const createCtx = () => createProxyContext(conn(), conn(), conn(), { requestDeadlineMs: 1000 })

    beforeEach(() => {
        vi.clearAllMocks()
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('returns the result of work that finishes in time and leaves no timer behind', async () => {
        const result = runWithRequestDeadline(createCtx(), 'textDocument/hover', async (deadline) => {
            await deadline.sleep(400)
            return 'hover'
        })
        await vi.advanceTimersByTimeAsync(400)

        await expect(result).resolves.toBe('hover')
        expect(vi.getTimerCount()).toBe(0)
    })

    it('answers with a RequestFailed error at the deadline even when the work never stops', async () => {
        const outcome = vi.fn()
        runWithRequestDeadline(createCtx(), 'textDocument/definition', () => new Promise(() => {})).then(outcome, outcome)

        await vi.advanceTimersByTimeAsync(999)
        expect(outcome).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        const error = outcome.mock.calls[0]![0] as ResponseError<unknown>
        expect(error).toBeInstanceOf(ResponseError)
        expect(error.code).toBe(LSPErrorCodes.RequestFailed)
        expect(error.message).toContain('textDocument/definition')
        expect(error.message).toContain('1 s')
    })

    it('fails work that returns a value after the deadline, before the deadline timer has run', async () => {
        // The clock passes the deadline during a synchronous stretch in the middle of
        // the work; whatever it returns after that may have dropped stages on the way.
        const result = runWithRequestDeadline(createCtx(), 'textDocument/references', async () => {
            await Promise.resolve()
            vi.setSystemTime(Date.now() + 5000)
            return []
        })

        await expect(result).rejects.toMatchObject({ code: LSPErrorCodes.RequestFailed })
    })

    it('hands the work a deadline that is expired once the request has been given up', async () => {
        let seen!: RequestDeadline
        const result = runWithRequestDeadline(createCtx(), 'textDocument/hover', (deadline) => {
            seen = deadline
            return new Promise(() => {})
        })
        const settled = result.catch(() => {})
        await vi.advanceTimersByTimeAsync(1000)
        await settled

        expect(seen.expired).toBe(true)
        expect(() => seen.throwIfExpired()).toThrow()
    })

    it('passes any other failure of the work through unchanged', async () => {
        const failure = new Error('vtsls textDocument/hover timed out after 15000ms')

        await expect(runWithRequestDeadline(createCtx(), 'textDocument/hover', () => Promise.reject(failure))).rejects.toBe(failure)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('logs when abandoned work finally stops', async () => {
        const result = runWithRequestDeadline(createCtx(), 'textDocument/hover', () => new Promise((resolve) => setTimeout(resolve, 3000)))
        const settled = result.catch(() => {})
        await vi.advanceTimersByTimeAsync(3000)
        await settled

        expect(logger.debug).toHaveBeenCalledWith(
            'proxy',
            expect.stringContaining('textDocument/hover abandoned work stopped 3000ms after the request started')
        )
    })
})
