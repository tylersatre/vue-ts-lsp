import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node'

type WriteCallback = (error?: Error | null) => void

const DIVERTED_PREFIX = '[vue-ts-lsp] Stray stdout write diverted to stderr: '

export interface StdoutGuard {
    /** stdout as the JSON-RPC writer must see it: identical, except `write` and `end` still reach the real stream. */
    readonly transport: NodeJS.WritableStream
    /** Puts the original `write` and `end` back. Safe to call more than once. */
    dispose(): void
}

const guards = new WeakMap<NodeJS.WritableStream, StdoutGuard>()

/** The process's stdout stream. Every use in src/ goes through here, so CI can pin the one reference. */
function processStdout(): NodeJS.WriteStream {
    // CI's stdout-safety check allows exactly this line; every other stdout reference in src/ fails it.
    const stdout = process.stdout
    return stdout
}

/**
 * Writes one-shot CLI output (`--version`, `--help`) for a process that never starts the server.
 * Resolves once the write has completed, so the caller can set an exit code and let the process
 * end without truncating it. It writes through `stdout.write`, so once `installStdoutGuard` has
 * run it can no longer reach stdout: its text is diverted to stderr like any other stray write.
 */
export function writeCliOutput(text: string): Promise<void> {
    const stdout = processStdout()
    return new Promise((resolve, reject) => {
        // A failed write (EPIPE when the reader has gone) also emits 'error', which would crash the process unheard.
        const onError = (error: Error): void => reject(error)
        stdout.once('error', onError)
        stdout.write(text, (error?: Error | null) => {
            if (error) {
                // Keep the listener: the stream emits 'error' after this callback.
                reject(error)
            } else {
                stdout.off('error', onError)
                resolve()
            }
        })
    })
}

/**
 * Makes stdout protocol-only by construction. The client kills the proxy on any byte that is
 * not LSP framing, so `write` on the stdout stream is replaced with a function that diverts to
 * stderr (Node's console writes through it, so console output is diverted too). `end` is
 * replaced as well: `end(chunk)` writes without going through `write`, and any stray `end`
 * would close the transport, so it diverts its chunk and leaves the stream open. Only the
 * returned `transport` keeps the originals. Idempotent per stdout stream.
 *
 * Diverted text goes straight to stderr rather than through the logger, so it can never loop
 * back to stdout. Not covered: writes that bypass the stream (`fs.writeSync(1, ...)`) and a
 * stray `destroy()`, which still closes the transport.
 */
export function installStdoutGuard(): StdoutGuard {
    const stdout = processStdout()
    const stderr = process.stderr
    const existing = guards.get(stdout)
    if (existing !== undefined) {
        return existing
    }

    const ownWrite = Object.getOwnPropertyDescriptor(stdout, 'write')
    const ownEnd = Object.getOwnPropertyDescriptor(stdout, 'end')
    const write = stdout.write.bind(stdout)
    const end = stdout.end.bind(stdout)
    let disposed = false

    const divert = (chunk: Uint8Array | string, done?: WriteCallback, encoding?: BufferEncoding): void => {
        // A string written with an encoding names bytes (hex, base64, ...), not text.
        const text =
            typeof chunk === 'string'
                ? encoding === undefined || encoding === 'utf8' || encoding === 'utf-8'
                    ? chunk
                    : Buffer.from(chunk, encoding).toString('utf8')
                : Buffer.from(chunk).toString('utf8')
        try {
            stderr.write(`${DIVERTED_PREFIX}${text}${text.endsWith('\n') ? '' : '\n'}`, done)
        } catch {
            // The stray writer must neither crash nor hang because stderr is unavailable.
            if (done !== undefined) {
                setImmediate(done)
            }
        }
    }

    const divertWrite = (chunk: Uint8Array | string, encodingOrCallback?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean => {
        if (disposed) {
            // A reference captured while the guard was active must not keep diverting.
            return typeof encodingOrCallback === 'function' ? write(chunk, encodingOrCallback) : write(chunk, encodingOrCallback, callback)
        }
        if (typeof encodingOrCallback === 'function') {
            divert(chunk, encodingOrCallback)
        } else {
            divert(chunk, callback, encodingOrCallback)
        }
        // Never report backpressure: no 'drain' follows a write that did not reach stdout.
        return true
    }

    const divertEnd = (
        chunkOrCallback?: Uint8Array | string | WriteCallback | null,
        encodingOrCallback?: BufferEncoding | WriteCallback,
        callback?: WriteCallback
    ): typeof stdout => {
        if (disposed) {
            Reflect.apply(end, stdout, [chunkOrCallback, encodingOrCallback, callback])
            return stdout
        }
        const chunk = typeof chunkOrCallback === 'function' ? null : chunkOrCallback
        const done = [chunkOrCallback, encodingOrCallback, callback].find((argument) => typeof argument === 'function')
        if (chunk !== null && chunk !== undefined) {
            divert(chunk, done, typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined)
        } else if (done !== undefined) {
            setImmediate(done)
        }
        // The stream stays open: ending it would close the JSON-RPC transport.
        return stdout
    }

    stdout.write = divertWrite as typeof stdout.write
    stdout.end = divertEnd as typeof stdout.end

    const guard: StdoutGuard = {
        transport: new Proxy(stdout, {
            get(target, property) {
                if (property === 'write') {
                    return write
                }
                if (property === 'end') {
                    return end
                }
                // Bind to the real stream so listeners act on it, not on the proxy.
                const value: unknown = Reflect.get(target, property, target)
                return typeof value === 'function' ? value.bind(target) : value
            }
        }),
        dispose() {
            if (disposed) {
                return
            }
            disposed = true
            guards.delete(stdout)
            for (const [name, own] of [
                ['write', ownWrite],
                ['end', ownEnd]
            ] as const) {
                if (own !== undefined) {
                    Object.defineProperty(stdout, name, own)
                } else {
                    // Inherited from the prototype: drop the override to expose it again.
                    Reflect.deleteProperty(stdout, name)
                }
            }
        }
    }
    guards.set(stdout, guard)
    return guard
}

/** Creates the stdin/stdout JSON-RPC transport, guarding stdout so nothing else can write to it. */
export function createUpstreamConnection(): MessageConnection {
    const reader = new StreamMessageReader(process.stdin)
    const writer = new StreamMessageWriter(installStdoutGuard().transport)
    const connection = createMessageConnection(reader, writer)
    connection.listen()
    return connection
}
