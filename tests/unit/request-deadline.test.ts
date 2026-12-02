import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RequestDeadline, RequestDeadlineExceededError } from '@src/helpers/request-deadline.js'

describe('RequestDeadline', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('reports the remaining budget and expires when it is used up', () => {
        const deadline = new RequestDeadline('textDocument/hover', 1000)

        expect(deadline.expired).toBe(false)
        expect(deadline.remainingMs()).toBe(1000)

        vi.advanceTimersByTime(400)
        expect(deadline.expired).toBe(false)
        expect(deadline.remainingMs()).toBe(600)
        expect(() => deadline.throwIfExpired()).not.toThrow()

        vi.advanceTimersByTime(600)
        expect(deadline.expired).toBe(true)
        expect(deadline.remainingMs()).toBe(0)
        expect(() => deadline.throwIfExpired()).toThrow(RequestDeadlineExceededError)
    })

    it('expires by the clock even when its timer has not had a chance to run', () => {
        const deadline = new RequestDeadline('textDocument/references', 1000)

        // A synchronous stretch of work: the clock moves, no timer callback runs.
        vi.setSystemTime(Date.now() + 1500)

        expect(deadline.expired).toBe(true)
        expect(() => deadline.throwIfExpired()).toThrow(RequestDeadlineExceededError)
    })

    it('names the method and the budget in its error', () => {
        const deadline = new RequestDeadline('textDocument/definition', 45_000)
        vi.advanceTimersByTime(45_000)

        const err = deadline.error()
        expect(err).toBeInstanceOf(RequestDeadlineExceededError)
        expect(err.method).toBe('textDocument/definition')
        expect(err.budgetMs).toBe(45_000)
        expect(err.message).toContain('textDocument/definition')
        expect(err.message).toContain('45000ms')
    })

    it('race settles with the work when it finishes in time', async () => {
        const deadline = new RequestDeadline('m', 1000)

        await expect(deadline.race(Promise.resolve('done'))).resolves.toBe('done')
        await expect(deadline.race(Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    })

    it('race rejects at the deadline and leaves a later rejection of the work handled', async () => {
        const deadline = new RequestDeadline('m', 1000)
        let rejectWork!: (err: Error) => void
        const work = new Promise<string>((_, reject) => {
            rejectWork = reject
        })

        const raced = deadline.race(work)
        const settled = vi.fn()
        raced.then(settled, settled)

        await vi.advanceTimersByTimeAsync(999)
        expect(settled).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        expect(settled).toHaveBeenCalledOnce()
        expect(settled.mock.calls[0]![0]).toBeInstanceOf(RequestDeadlineExceededError)

        // Must not surface as an unhandled rejection.
        rejectWork(new Error('late'))
        await vi.advanceTimersByTimeAsync(0)
    })

    it('race rejects at once when the deadline has already passed', async () => {
        const deadline = new RequestDeadline('m', 10)
        vi.advanceTimersByTime(10)

        await expect(deadline.race(new Promise(() => {}))).rejects.toBeInstanceOf(RequestDeadlineExceededError)
    })

    it('sleep resolves after the delay, or rejects at the deadline if that comes first', async () => {
        const deadline = new RequestDeadline('m', 1000)

        const short = deadline.sleep(200)
        await vi.advanceTimersByTimeAsync(200)
        await expect(short).resolves.toBeUndefined()

        const long = deadline.sleep(5000)
        const outcome = long.then(
            () => 'slept',
            (err: unknown) => err
        )
        await vi.advanceTimersByTimeAsync(800)
        expect(await outcome).toBeInstanceOf(RequestDeadlineExceededError)
        // The abandoned sleep must not hold a timer open.
        expect(vi.getTimerCount()).toBe(0)
    })

    it('runs expiry listeners once, and not at all after they are removed or the deadline is disposed', () => {
        const deadline = new RequestDeadline('m', 1000)
        const kept = vi.fn()
        const removed = vi.fn()
        deadline.onExpire(kept)
        const remove = deadline.onExpire(removed)
        remove()

        vi.advanceTimersByTime(1000)
        expect(kept).toHaveBeenCalledOnce()
        expect(removed).not.toHaveBeenCalled()

        const disposed = new RequestDeadline('m', 1000)
        const never = vi.fn()
        disposed.onExpire(never)
        disposed.dispose()
        vi.advanceTimersByTime(5000)
        expect(never).not.toHaveBeenCalled()
        expect(disposed.expired).toBe(false)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('calls a listener added after expiry straight away', () => {
        const deadline = new RequestDeadline('m', 10)
        vi.advanceTimersByTime(10)

        const late = vi.fn()
        deadline.onExpire(late)
        expect(late).toHaveBeenCalledOnce()
    })
})
