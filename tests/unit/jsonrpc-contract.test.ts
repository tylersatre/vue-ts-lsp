import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node'

/**
 * The real vscode-jsonrpc behaviour the crash-recovery code is written against, and that
 * `throwAfterClose` in tests/integration/helpers/harness.ts models. A jsonrpc upgrade that
 * changes either one fails here instead of only in production.
 */

function connectionToChild(): { conn: MessageConnection; childStdout: PassThrough; closed: Promise<void> } {
    const childStdout = new PassThrough()
    const childStdin = new PassThrough()
    const conn = createMessageConnection(new StreamMessageReader(childStdout), new StreamMessageWriter(childStdin))
    const closed = new Promise<void>((resolve) => conn.onClose(() => resolve()))
    conn.onError(() => {})
    conn.listen()
    return { conn, childStdout, closed }
}

function settleState(promise: Promise<unknown>): () => string {
    let state = 'pending'
    promise.then(
        () => (state = 'resolved'),
        () => (state = 'rejected')
    )
    return () => state
}

describe('vscode-jsonrpc connection close behaviour', () => {
    it('leaves a pending request unsettled when the connection closes', async () => {
        const { conn, childStdout, closed } = connectionToChild()
        const pending = settleState(conn.sendRequest('slow', {}))

        childStdout.end()
        await closed
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(pending()).toBe('pending')
        // Only dispose() rejects it.
        conn.dispose()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(pending()).toBe('rejected')
    })

    it('throws synchronously from sendRequest and sendNotification once closed', async () => {
        const { conn, childStdout, closed } = connectionToChild()
        childStdout.end()
        await closed

        expect(() => conn.sendRequest('after-close', {})).toThrow('Connection is closed.')
        expect(() => conn.sendNotification('after-close', {})).toThrow('Connection is closed.')
        conn.dispose()
    })
})
