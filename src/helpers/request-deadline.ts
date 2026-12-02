/**
 * The time one client request may take, start to finish. The client gives up on a
 * request after its own timeout and never cancels it, so anything the proxy does for the
 * request after that is wasted: every stage that waits or works on behalf of a request
 * checks its deadline, and the request is answered with this error when it passes.
 */
export class RequestDeadlineExceededError extends Error {
    constructor(
        readonly method: string,
        readonly budgetMs: number
    ) {
        super(`${method} was not answered within ${budgetMs}ms`)
        this.name = 'RequestDeadlineExceededError'
    }
}

export class RequestDeadline {
    private readonly startedAt = Date.now()
    private readonly listeners = new Set<() => void>()
    private timer: ReturnType<typeof setTimeout> | null
    private fired = false
    private completed = false

    constructor(
        readonly method: string,
        readonly budgetMs: number
    ) {
        this.timer = setTimeout(() => {
            this.timer = null
            this.fire()
        }, budgetMs)
    }

    /**
     * True once the budget is used up. Read from the clock as well as the timer, so a
     * synchronous stretch of work sees the deadline pass before the timer can run.
     */
    get expired(): boolean {
        if (this.completed) {
            return false
        }
        return this.fired || Date.now() - this.startedAt >= this.budgetMs
    }

    elapsedMs(): number {
        return Date.now() - this.startedAt
    }

    remainingMs(): number {
        return this.expired ? 0 : Math.max(0, this.budgetMs - this.elapsedMs())
    }

    error(): RequestDeadlineExceededError {
        return new RequestDeadlineExceededError(this.method, this.budgetMs)
    }

    throwIfExpired(): void {
        if (this.expired) {
            throw this.error()
        }
    }

    /**
     * Runs `listener` when the deadline passes (at once if it already has). Returns a
     * function that removes it again.
     */
    onExpire(listener: () => void): () => void {
        if (this.expired) {
            listener()
            return () => {}
        }
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * Settles with `work`, or rejects when the deadline passes first. `work` is not
     * stopped: whatever runs behind it has to check the deadline itself.
     */
    race<T>(work: Promise<T>): Promise<T> {
        if (this.expired) {
            // Nobody else may be listening for a rejection of the abandoned work.
            work.catch(() => {})
            return Promise.reject(this.error())
        }
        return new Promise<T>((resolve, reject) => {
            const remove = this.onExpire(() => reject(this.error()))
            work.then(
                (value) => {
                    remove()
                    resolve(value)
                },
                (err: unknown) => {
                    remove()
                    reject(err)
                }
            )
        })
    }

    /** A delay that ends early, with the deadline error, when the deadline passes. */
    sleep(ms: number): Promise<void> {
        if (this.expired) {
            return Promise.reject(this.error())
        }
        return new Promise<void>((resolve, reject) => {
            // Declared first: onExpire runs the listener at once if the deadline has
            // passed since the check above.
            let timer: ReturnType<typeof setTimeout> | undefined
            const remove = this.onExpire(() => {
                clearTimeout(timer)
                reject(this.error())
            })
            if (this.expired) {
                return
            }
            timer = setTimeout(() => {
                remove()
                resolve()
            }, ms)
        })
    }

    /**
     * The request was answered. A deadline that has not passed never will; one that has
     * stays expired, because abandoned work may still be checking it.
     */
    dispose(): void {
        if (this.timer !== null) {
            clearTimeout(this.timer)
            this.timer = null
        }
        if (!this.expired) {
            this.completed = true
        }
        this.listeners.clear()
    }

    private fire(): void {
        if (this.fired || this.completed) {
            return
        }
        this.fired = true
        const listeners = [...this.listeners]
        this.listeners.clear()
        for (const listener of listeners) {
            listener()
        }
    }
}
