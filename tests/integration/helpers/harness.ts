import { vi } from 'vitest'
import { CancellationToken } from 'vscode-jsonrpc/node'

export type MockConnection = {
    sendRequest: ReturnType<typeof vi.fn>
    sendNotification: ReturnType<typeof vi.fn>
    onRequest: ReturnType<typeof vi.fn>
    onNotification: ReturnType<typeof vi.fn>
    onClose: ReturnType<typeof vi.fn>
    listen: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    triggerRequest: (method: string, params?: unknown) => Promise<unknown>
    triggerNotification: (method: string, params?: unknown) => void
    triggerClose: () => void
    /**
     * Requests the proxy gave up on and cancelled (`[method, params]`), in order. On a
     * real connection each of these is a `$/cancelRequest` notification to the child.
     */
    cancelledRequests: Array<[string, unknown]>
}

export function createDeferred<T>(): {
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

export type MockConnectionOptions = {
    /**
     * Opt in to what a real vscode-jsonrpc connection does once it has closed:
     * `sendRequest` and `sendNotification` throw synchronously. Off by default, where a
     * closed mock keeps answering.
     */
    throwAfterClose?: boolean
}

export function createMockConnection(options: MockConnectionOptions = {}): MockConnection {
    const requestHandlers = new Map<string, (params: unknown) => unknown>()
    const notificationHandlers = new Map<string, (params: unknown) => void>()
    const closeHandlers: Array<() => void> = []
    const cancelledRequests: Array<[string, unknown]> = []
    // The proxy passes a cancellation token as the last argument of every child request,
    // which vscode-jsonrpc takes off again before sending. Do the same here, so the
    // recorded calls are the requests as they go over the wire.
    const sendRequest = new Proxy(vi.fn().mockResolvedValue({ capabilities: {} }), {
        apply(target, thisArg, args: unknown[]) {
            const last = args[args.length - 1]
            if (args.length > 1 && CancellationToken.is(last)) {
                const sent = args.slice(0, -1)
                last.onCancellationRequested(() => {
                    cancelledRequests.push([sent[0] as string, sent[1]])
                })
                return Reflect.apply(target, thisArg, sent)
            }
            return Reflect.apply(target, thisArg, args)
        }
    })
    const sendNotification = vi.fn()
    const throwClosed = (): never => {
        throw new Error('Connection is closed.')
    }

    return {
        sendRequest,
        sendNotification,
        cancelledRequests,
        onRequest: vi.fn((method: string, handler: (params: unknown) => unknown) => {
            requestHandlers.set(method, handler)
        }),
        onNotification: vi.fn((method: string, handler: (params: unknown) => void) => {
            notificationHandlers.set(method, handler)
        }),
        onClose: vi.fn((handler: () => void) => {
            closeHandlers.push(handler)
            return { dispose: () => {} }
        }),
        listen: vi.fn(),
        dispose: vi.fn(),
        triggerRequest: async (method: string, params?: unknown) => requestHandlers.get(method)?.(params),
        triggerNotification: (method: string, params?: unknown) => notificationHandlers.get(method)?.(params),
        triggerClose: () => {
            if (options.throwAfterClose) {
                sendRequest.mockImplementation(throwClosed)
                sendNotification.mockImplementation(throwClosed)
            }
            for (const handler of closeHandlers) handler()
        }
    }
}
