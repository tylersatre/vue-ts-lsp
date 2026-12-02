import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from 'vitest'
import nodeConsole from 'node:console'
import { PassThrough } from 'node:stream'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('vscode-jsonrpc/node', () => {
    const mockConnection = {
        sendRequest: vi.fn(),
        sendNotification: vi.fn(),
        sendResponse: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn(),
        listen: vi.fn(),
        dispose: vi.fn()
    }
    return {
        createMessageConnection: vi.fn(() => mockConnection),
        StreamMessageReader: vi.fn(),
        StreamMessageWriter: vi.fn()
    }
})

const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = await import('vscode-jsonrpc/node')
const { createUpstreamConnection, installStdoutGuard, writeCliOutput } = await import('@src/upstream.js')

type WriteCallback = (error?: Error | null) => void
type StdoutGuard = ReturnType<typeof installStdoutGuard>

const DIVERT_PREFIX = '[vue-ts-lsp]'

/**
 * Replaces the real stdout/stderr `write` with recorders. Install the guard AFTER this:
 * the recorder then stands in for file descriptor 1, so anything it records "reached stdout".
 */
function captureStdio(): { stdout: string[]; stderr: string[] } {
    const stdout: string[] = []
    const stderr: string[] = []
    const record =
        (into: string[]) =>
        (chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean => {
            into.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
            done?.()
            return true
        }
    vi.spyOn(process.stdout, 'write').mockImplementation(record(stdout))
    vi.spyOn(process.stderr, 'write').mockImplementation(record(stderr))
    return { stdout, stderr }
}

function swapProcessStream(name: 'stdin' | 'stdout', stream: PassThrough): () => void {
    const original = Object.getOwnPropertyDescriptor(process, name)!
    Object.defineProperty(process, name, { value: stream, configurable: true })
    return () => Object.defineProperty(process, name, original)
}

function frame(message: unknown): Buffer {
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body])
}

/** Strict framing parse: every byte must belong to a `Content-Length` frame, or this throws. */
function parseFrames(bytes: Buffer): unknown[] {
    const messages: unknown[] = []
    let offset = 0
    while (offset < bytes.byteLength) {
        const headerEnd = bytes.indexOf('\r\n\r\n', offset)
        if (headerEnd === -1) {
            throw new Error(`Unframed bytes on stdout: ${JSON.stringify(bytes.subarray(offset).toString('utf8'))}`)
        }
        const header = bytes.subarray(offset, headerEnd).toString('ascii')
        const match = /^Content-Length: (\d+)$/.exec(header)
        if (match === null) {
            throw new Error(`Unexpected header block on stdout: ${JSON.stringify(header)}`)
        }
        const bodyStart = headerEnd + 4
        const bodyEnd = bodyStart + Number(match[1])
        if (bodyEnd > bytes.byteLength) {
            throw new Error('Truncated frame on stdout')
        }
        messages.push(JSON.parse(bytes.subarray(bodyStart, bodyEnd).toString('utf8')))
        offset = bodyEnd
    }
    return messages
}

describe('createUpstreamConnection', () => {
    let guard: StdoutGuard

    beforeEach(() => {
        guard = installStdoutGuard()
    })

    afterEach(() => {
        guard.dispose()
        vi.restoreAllMocks()
        vi.clearAllMocks()
    })

    it('returns a MessageConnection with expected methods', () => {
        const connection = createUpstreamConnection()

        expect(connection).toBeDefined()
        expect(typeof connection.sendRequest).toBe('function')
        expect(typeof connection.sendNotification).toBe('function')
        expect(typeof connection.onRequest).toBe('function')
        expect(typeof connection.onNotification).toBe('function')
        expect(typeof connection.listen).toBe('function')
    })

    it('creates StreamMessageReader with process.stdin', () => {
        createUpstreamConnection()

        expect(StreamMessageReader).toHaveBeenCalledWith(process.stdin)
    })

    it("creates StreamMessageWriter with the stdout guard's transport stream", () => {
        createUpstreamConnection()

        expect(StreamMessageWriter).toHaveBeenCalledTimes(1)
        expect(vi.mocked(StreamMessageWriter).mock.calls[0]![0]).toBe(guard.transport)
    })

    it('installs the stdout guard itself when the caller has not', () => {
        guard.dispose()
        const realWrite = process.stdout.write

        createUpstreamConnection()
        guard = installStdoutGuard()

        expect(process.stdout.write).not.toBe(realWrite)
        expect(vi.mocked(StreamMessageWriter).mock.calls[0]![0]).toBe(guard.transport)
    })

    it('calls createMessageConnection with reader and writer', () => {
        createUpstreamConnection()

        const readerInstance = vi.mocked(StreamMessageReader).mock.instances[0]
        const writerInstance = vi.mocked(StreamMessageWriter).mock.instances[0]

        expect(createMessageConnection).toHaveBeenCalledWith(readerInstance, writerInstance)
    })

    it('calls listen() on the connection', () => {
        const connection = createUpstreamConnection()

        expect(connection.listen).toHaveBeenCalled()
    })

    it('does not write to stdout during connection creation', () => {
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

        createUpstreamConnection()

        expect(stdoutSpy).not.toHaveBeenCalled()
        stdoutSpy.mockRestore()
    })

    it('uses mock streams independently of process.stdin/stdout internals', () => {
        const mockStdin = new PassThrough()
        const mockStdout = new PassThrough()
        const restoreStdin = swapProcessStream('stdin', mockStdin)
        const restoreStdout = swapProcessStream('stdout', mockStdout)
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

        try {
            const connection = createUpstreamConnection()

            expect(connection).toBeDefined()
            expect(StreamMessageReader).toHaveBeenCalledWith(mockStdin)

            // The writer's stream is a private path into the swapped stdout...
            const transport = vi.mocked(StreamMessageWriter).mock.calls[0]![0]
            transport.write('framed')
            expect(mockStdout.read()?.toString()).toBe('framed')

            // ...while a write through process.stdout itself never reaches it.
            process.stdout.write('stray')
            expect(mockStdout.read()).toBeNull()
            expect(stderrSpy).toHaveBeenCalledTimes(1)
        } finally {
            installStdoutGuard().dispose()
            restoreStdin()
            restoreStdout()
        }
    })
})

describe('installStdoutGuard', () => {
    let guard: StdoutGuard | undefined

    afterEach(() => {
        guard?.dispose()
        guard = undefined
        vi.restoreAllMocks()
    })

    it("control: Node's console writes through process.stdout.write when no guard is installed", () => {
        const captured = captureStdio()

        nodeConsole.log('unguarded log')

        expect(captured.stdout).toEqual(['unguarded log\n'])
        expect(captured.stderr).toEqual([])
    })

    it.each(['log', 'info', 'debug'] as const)('diverts console.%s to stderr instead of stdout', (method) => {
        const captured = captureStdio()
        guard = installStdoutGuard()

        nodeConsole[method]('stray %s line', method)

        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(1)
        expect(captured.stderr[0]).toContain(DIVERT_PREFIX)
        expect(captured.stderr[0]).toContain(`stray ${method} line`)
        expect(captured.stderr[0]!.endsWith('\n')).toBe(true)
    })

    it('diverts a direct process.stdout.write to stderr and reports success to the caller', () => {
        const captured = captureStdio()
        guard = installStdoutGuard()

        const result = process.stdout.write('direct text')

        expect(result).toBe(true)
        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(1)
        expect(captured.stderr[0]!.startsWith(DIVERT_PREFIX)).toBe(true)
        expect(captured.stderr[0]).toContain('direct text')
        expect(captured.stderr[0]!.endsWith('\n')).toBe(true)
    })

    it('diverts binary chunks, decoding them as UTF-8', () => {
        const captured = captureStdio()
        guard = installStdoutGuard()

        process.stdout.write(Buffer.from('héllo wörld ✓\n', 'utf8'))

        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(1)
        expect(captured.stderr[0]).toContain('héllo wörld ✓')
    })

    it('still invokes write callbacks for diverted writes so callers do not hang', () => {
        const captured = captureStdio()
        guard = installStdoutGuard()
        const afterChunk = vi.fn()
        const afterEncoding = vi.fn()

        process.stdout.write('one', afterChunk)
        process.stdout.write('two', 'utf8', afterEncoding)

        expect(afterChunk).toHaveBeenCalledTimes(1)
        expect(afterEncoding).toHaveBeenCalledTimes(1)
        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(2)
    })

    it('never throws into the stray writer, and still calls back, when stderr itself fails', async () => {
        captureStdio()
        guard = installStdoutGuard()
        vi.mocked(process.stderr.write).mockImplementation(() => {
            throw new Error('stderr is gone')
        })
        const callback = vi.fn()

        expect(process.stdout.write('lost', callback)).toBe(true)
        expect(process.stdout.write('lost without a callback')).toBe(true)

        await new Promise((resolve) => setImmediate(resolve))
        expect(callback).toHaveBeenCalledTimes(1)
    })

    it('keeps a private transport path to the real stdout', () => {
        const captured = captureStdio()
        guard = installStdoutGuard()
        const callback = vi.fn()

        guard.transport.write('Content-Length: 2\r\n\r\n', 'ascii', callback)
        guard.transport.write(Buffer.from('{}'))

        expect(captured.stdout).toEqual(['Content-Length: 2\r\n\r\n', '{}'])
        expect(captured.stderr).toEqual([])
        expect(callback).toHaveBeenCalledTimes(1)
        // Everything except `write` is the real stream's own state.
        expect(guard.transport.writable).toBe(process.stdout.writable)
    })

    it('is idempotent: a second install returns the same guard and does not stack diversions', () => {
        const captured = captureStdio()
        guard = installStdoutGuard()
        const patchedWrite = process.stdout.write

        const second = installStdoutGuard()

        expect(second).toBe(guard)
        expect(process.stdout.write).toBe(patchedWrite)

        process.stdout.write('once')
        expect(captured.stderr).toHaveLength(1)
        expect(captured.stdout).toEqual([])
    })

    it('dispose restores stdout so writes reach it again, and is safe to call twice', () => {
        const captured = captureStdio()
        const spiedWrite = process.stdout.write
        guard = installStdoutGuard()
        const patchedWrite = process.stdout.write
        expect(patchedWrite).not.toBe(spiedWrite)

        guard.dispose()
        guard.dispose()

        expect(process.stdout.write).toBe(spiedWrite)
        process.stdout.write('after dispose')
        expect(captured.stdout).toEqual(['after dispose'])
        expect(captured.stderr).toEqual([])

        // A reference captured while guarded must not keep diverting once disposed.
        const callback = vi.fn()
        Reflect.apply(patchedWrite, process.stdout, ['late', callback])
        Reflect.apply(patchedWrite, process.stdout, ['later', 'utf8', callback])
        expect(captured.stdout).toEqual(['after dispose', 'late', 'later'])
        expect(captured.stderr).toEqual([])
        expect(callback).toHaveBeenCalledTimes(2)
    })

    it('leaves process.stdout and console exactly as it found them', () => {
        const descriptorBefore = Object.getOwnPropertyDescriptor(process.stdout, 'write')
        const endDescriptorBefore = Object.getOwnPropertyDescriptor(process.stdout, 'end')
        const writeBefore = process.stdout.write
        const endBefore = process.stdout.end
        const consoleBefore = { log: console.log, info: console.info, debug: console.debug }
        const nodeConsoleBefore = { log: nodeConsole.log, info: nodeConsole.info, debug: nodeConsole.debug }

        guard = installStdoutGuard()

        expect(process.stdout.write).not.toBe(writeBefore)
        expect(process.stdout.end).not.toBe(endBefore)
        expect({ log: console.log, info: console.info, debug: console.debug }).toEqual(consoleBefore)
        expect({ log: nodeConsole.log, info: nodeConsole.info, debug: nodeConsole.debug }).toEqual(nodeConsoleBefore)

        guard.dispose()

        expect(process.stdout.write).toBe(writeBefore)
        expect(Object.getOwnPropertyDescriptor(process.stdout, 'write')).toEqual(descriptorBefore)
        expect(Object.hasOwn(process.stdout, 'write')).toBe(descriptorBefore !== undefined)
        expect(process.stdout.end).toBe(endBefore)
        expect(Object.getOwnPropertyDescriptor(process.stdout, 'end')).toEqual(endDescriptorBefore)
        expect(Object.hasOwn(process.stdout, 'end')).toBe(endDescriptorBefore !== undefined)
    })

    it('can be installed again after dispose', () => {
        const captured = captureStdio()
        const first = installStdoutGuard()
        first.dispose()

        guard = installStdoutGuard()

        expect(guard).not.toBe(first)
        process.stdout.write('second guard')
        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(1)
    })
})

describe('writeCliOutput', () => {
    let guard: StdoutGuard | undefined

    afterEach(() => {
        guard?.dispose()
        guard = undefined
        vi.restoreAllMocks()
    })

    it('writes to stdout before the guard is installed and resolves once the write completes', async () => {
        const captured = captureStdio()

        await writeCliOutput('0.4.0\n')

        expect(captured.stdout).toEqual(['0.4.0\n'])
        expect(captured.stderr).toEqual([])
    })

    it('rejects when the write fails', async () => {
        const errorListeners = process.stdout.listenerCount('error')
        vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: string, callback: WriteCallback) => {
            callback(new Error('write EPIPE'))
            return false
        }) as typeof process.stdout.write)

        await expect(writeCliOutput('text\n')).rejects.toThrow('write EPIPE')
        // The stream emits 'error' after the failed write's callback; it must not go unhandled.
        expect(() => process.stdout.emit('error', new Error('write EPIPE'))).not.toThrow()
        expect(process.stdout.listenerCount('error')).toBe(errorListeners)
    })

    it('leaves no error listener behind after a successful write', async () => {
        captureStdio()
        const errorListeners = process.stdout.listenerCount('error')

        await writeCliOutput('ok\n')

        expect(process.stdout.listenerCount('error')).toBe(errorListeners)
    })

    it('cannot reach stdout once the guard is installed', async () => {
        const captured = captureStdio()
        guard = installStdoutGuard()

        await writeCliOutput('late output\n')

        expect(captured.stdout).toEqual([])
        expect(captured.stderr).toHaveLength(1)
        expect(captured.stderr[0]).toContain('late output')
    })
})

describe('installStdoutGuard: stray end() on stdout', () => {
    // Never the real stdout here: an unguarded end() would close the test runner's own stream.
    let sink: PassThrough
    let stderr: string[]
    let guard: StdoutGuard | undefined
    let restoreStdout: () => void

    const sinkText = (): string => {
        const chunks: Buffer[] = []
        for (let chunk = sink.read() as Buffer | null; chunk !== null; chunk = sink.read() as Buffer | null) {
            chunks.push(chunk)
        }
        return Buffer.concat(chunks).toString('utf8')
    }
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

    beforeEach(() => {
        sink = new PassThrough()
        restoreStdout = swapProcessStream('stdout', sink)
        stderr = []
        vi.spyOn(process.stderr, 'write').mockImplementation(
            (chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean => {
                stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
                const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
                done?.()
                return true
            }
        )
    })

    afterEach(() => {
        guard?.dispose()
        guard = undefined
        restoreStdout()
        vi.restoreAllMocks()
    })

    const strayEnds: Array<{ form: string; diverted: string | null; call: (callback: () => void) => unknown; hasCallback: boolean }> = [
        { form: 'end(chunk)', diverted: 'STRAY end chunk', call: () => process.stdout.end('STRAY end chunk\n'), hasCallback: false },
        { form: 'end(chunk, cb)', diverted: 'STRAY end chunk', call: (cb) => process.stdout.end('STRAY end chunk\n', cb), hasCallback: true },
        { form: 'end(chunk, encoding, cb)', diverted: 'STRAY end chunk', call: (cb) => process.stdout.end('STRAY end chunk', 'utf8', cb), hasCallback: true },
        { form: 'end(Buffer)', diverted: 'STRAY ✓ bytes', call: () => process.stdout.end(Buffer.from('STRAY ✓ bytes\n', 'utf8')), hasCallback: false },
        { form: 'end(cb)', diverted: null, call: (cb) => process.stdout.end(cb), hasCallback: true },
        { form: 'end()', diverted: null, call: () => process.stdout.end(), hasCallback: false }
    ]

    it.each(strayEnds)('a stray $form neither writes to nor closes the real stdout', async ({ diverted, call, hasCallback }) => {
        guard = installStdoutGuard()
        const callback = vi.fn()
        const onFinish = vi.fn()
        const onClose = vi.fn()
        sink.on('finish', onFinish)
        sink.on('close', onClose)

        const result = call(callback)
        await settle()

        expect(sinkText()).toBe('')
        expect(sink.writableEnded).toBe(false)
        expect(sink.destroyed).toBe(false)
        expect(onFinish).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        expect(result).toBe(process.stdout)
        expect(callback).toHaveBeenCalledTimes(hasCallback ? 1 : 0)
        if (diverted === null) {
            expect(stderr).toEqual([])
        } else {
            expect(stderr).toHaveLength(1)
            expect(stderr[0]!.startsWith(DIVERT_PREFIX)).toBe(true)
            expect(stderr[0]).toContain(diverted)
            expect(stderr[0]!.endsWith('\n')).toBe(true)
        }

        // The transport is still usable after the stray end.
        guard.transport.write('still open')
        expect(sinkText()).toBe('still open')
    })

    it("keeps the transport's end working on the real stream", async () => {
        guard = installStdoutGuard()
        const onFinish = vi.fn()
        sink.on('finish', onFinish)

        guard.transport.end()
        await settle()

        expect(sink.writableEnded).toBe(true)
        expect(onFinish).toHaveBeenCalledTimes(1)
        expect(stderr).toEqual([])
    })

    it('dispose restores end exactly as found, and a real end works again', async () => {
        const descriptorBefore = Object.getOwnPropertyDescriptor(sink, 'end')
        const endBefore = sink.end
        guard = installStdoutGuard()
        const patchedEnd = process.stdout.end
        expect(patchedEnd).not.toBe(endBefore)

        guard.dispose()

        expect(process.stdout.end).toBe(endBefore)
        expect(Object.getOwnPropertyDescriptor(sink, 'end')).toEqual(descriptorBefore)
        expect(Object.hasOwn(sink, 'end')).toBe(descriptorBefore !== undefined)

        // A reference captured while guarded must behave like the real end once disposed.
        const callback = vi.fn()
        Reflect.apply(patchedEnd, process.stdout, ['final words', callback])
        await settle()

        expect(sinkText()).toBe('final words')
        expect(sink.writableEnded).toBe(true)
        expect(callback).toHaveBeenCalledTimes(1)
        expect(stderr).toEqual([])
    })
})

describe('upstream transport through the stdout guard (real vscode-jsonrpc)', () => {
    let real: typeof import('@src/upstream.js')
    let stdin: PassThrough
    let stdout: PassThrough
    let stderr: string[]
    let connection: MessageConnection | undefined
    let restoreStreams: Array<() => void> = []

    const stdoutBytes = (): Buffer => {
        const chunks: Buffer[] = []
        for (let chunk = stdout.read() as Buffer | null; chunk !== null; chunk = stdout.read() as Buffer | null) {
            chunks.push(chunk)
        }
        return Buffer.concat(chunks)
    }
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

    beforeAll(async () => {
        vi.doUnmock('vscode-jsonrpc/node')
        vi.resetModules()
        real = await import('@src/upstream.js')
    })

    beforeEach(() => {
        stdin = new PassThrough()
        stdout = new PassThrough()
        restoreStreams = [swapProcessStream('stdin', stdin), swapProcessStream('stdout', stdout)]
        stderr = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })
    })

    afterEach(() => {
        connection?.dispose()
        connection = undefined
        // Idempotent install hands back the guard createUpstreamConnection installed on the swapped stdout.
        real.installStdoutGuard().dispose()
        for (const restore of restoreStreams) {
            restore()
        }
        vi.restoreAllMocks()
    })

    it('frames a message with a byte-accurate Content-Length and an intact multi-byte body', async () => {
        connection = real.createUpstreamConnection()
        const params = { text: 'naïve café — 日本語 ✓ 🚀', nested: { emoji: '👩‍💻' } }

        await connection.sendNotification('test/notify', params)
        await flush()

        const bytes = stdoutBytes()
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'test/notify', params }), 'utf8')
        expect(body.byteLength).toBeGreaterThan(JSON.stringify(params).length)
        expect(bytes.subarray(0, 16).toString('ascii')).toBe('Content-Length: ')
        const expected = Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body])
        expect(bytes.toString('utf8')).toBe(expected.toString('utf8'))
        expect(bytes.equals(expected)).toBe(true)
        expect(parseFrames(bytes)).toEqual([{ jsonrpc: '2.0', method: 'test/notify', params }])
        expect(stderr).toEqual([])
    })

    it('keeps stray writes out of the protocol stream even when interleaved with messages', async () => {
        connection = real.createUpstreamConnection()

        nodeConsoleLikeWrite('stray before\n')
        const first = connection.sendNotification('test/first', { n: 1 })
        nodeConsoleLikeWrite('stray during\n')
        await first
        await connection.sendNotification('test/second', { n: 2 })
        nodeConsoleLikeWrite('stray after\n')
        await flush()

        expect(parseFrames(stdoutBytes())).toEqual([
            { jsonrpc: '2.0', method: 'test/first', params: { n: 1 } },
            { jsonrpc: '2.0', method: 'test/second', params: { n: 2 } }
        ])
        expect(stderr).toHaveLength(3)
        expect(stderr.every((line) => line.startsWith(DIVERT_PREFIX))).toBe(true)
        expect(stderr.join('')).toContain('stray before')
        expect(stderr.join('')).toContain('stray during')
        expect(stderr.join('')).toContain('stray after')
    })

    it('answers a request read from stdin with a framed response on stdout', async () => {
        connection = real.createUpstreamConnection()
        connection.onRequest('test/echo', (params: unknown) => {
            process.stdout.write('stray from inside a handler\n')
            return { echoed: params }
        })

        stdin.write(frame({ jsonrpc: '2.0', id: 7, method: 'test/echo', params: { text: 'größe' } }))
        await flush()

        expect(parseFrames(stdoutBytes())).toEqual([{ jsonrpc: '2.0', id: 7, result: { echoed: { text: 'größe' } } }])
        expect(stderr).toHaveLength(1)
    })

    it('propagates a close of the real stdout to the connection', async () => {
        connection = real.createUpstreamConnection()
        const onClose = vi.fn()
        connection.onClose(onClose)

        stdout.destroy()
        await flush()

        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('propagates an error on the real stdout to the connection', async () => {
        connection = real.createUpstreamConnection()
        const onError = vi.fn()
        connection.onError(onError)
        const failure = new Error('EPIPE')

        stdout.destroy(failure)
        await flush()

        expect(onError).toHaveBeenCalled()
        expect(onError.mock.calls[0]![0][0]).toBe(failure)
    })

    it('survives a stray end() on stdout: the connection stays open and keeps sending', async () => {
        connection = real.createUpstreamConnection()
        const onClose = vi.fn()
        connection.onClose(onClose)

        process.stdout.end('STRAY end\n')
        await flush()
        await connection.sendNotification('test/after-end', { ok: true })
        await flush()

        expect(onClose).not.toHaveBeenCalled()
        expect(stdout.writableEnded).toBe(false)
        expect(parseFrames(stdoutBytes())).toEqual([{ jsonrpc: '2.0', method: 'test/after-end', params: { ok: true } }])
        expect(stderr).toHaveLength(1)
        expect(stderr[0]).toContain('STRAY end')
    })

    it('still ends the real stdout when the connection itself is ended', async () => {
        connection = real.createUpstreamConnection()

        connection.end()
        await flush()

        expect(stdout.writableEnded).toBe(true)
        expect(stderr).toEqual([])
    })

    function nodeConsoleLikeWrite(text: string): void {
        // Same call shape Node's console uses: chunk plus an error-handler callback.
        process.stdout.write(text, () => {})
    }
})
