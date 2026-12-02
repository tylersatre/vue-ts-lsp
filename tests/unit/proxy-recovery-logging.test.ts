import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import * as logger from '@src/logger.js'
import { createProxyContext, type ProxyContext } from '@src/proxy-context.js'
import { setupVtslsCrashRecovery, setupVueLsCrashRecovery } from '@src/proxy-recovery.js'

function createMockConnection(): MessageConnection & { triggerClose: () => void } {
    const closeHandlers: Array<() => void> = []
    return {
        sendRequest: vi.fn().mockResolvedValue({ capabilities: {} }),
        sendNotification: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn(),
        onClose: vi.fn((handler: () => void) => {
            closeHandlers.push(handler)
            return { dispose: () => {} }
        }),
        listen: vi.fn(),
        dispose: vi.fn(),
        triggerClose: () => {
            for (const handler of closeHandlers) handler()
        }
    } as unknown as MessageConnection & { triggerClose: () => void }
}

function createCtx(): { ctx: ProxyContext; vtsls: ReturnType<typeof createMockConnection>; vueLs: ReturnType<typeof createMockConnection> } {
    const vtsls = createMockConnection()
    const vueLs = createMockConnection()
    const ctx = createProxyContext(createMockConnection(), vtsls, vueLs, {
        spawnVtsls: vi.fn() as unknown as () => MessageConnection,
        spawnVueLs: vi.fn() as unknown as () => MessageConnection,
        delayMs: 0
    })
    return { ctx, vtsls, vueLs }
}

function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('logging a failed crash recovery', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    const servers = [
        { server: 'vue_ls', setup: setupVueLsCrashRecovery, conn: 'vueLs' as const },
        { server: 'vtsls', setup: setupVtslsCrashRecovery, conn: 'vtsls' as const }
    ]

    it.each(servers)('logs a $server recovery failure as an error while the proxy is running', async ({ server, setup, conn }) => {
        const { ctx, ...conns } = createCtx()
        setup(ctx, conns[conn], () => Promise.reject(new Error(`${server} recovery blocked because vtsls is not initialized`)))

        conns[conn].triggerClose()
        await settle()

        expect(logger.error).toHaveBeenCalledWith('proxy', `${server} recovery error: Error: ${server} recovery blocked because vtsls is not initialized`)
        expect(logger.debug).not.toHaveBeenCalledWith('proxy', expect.stringContaining('ended by shutdown'))
    })

    it.each(servers)(
        'logs a $server recovery failure at debug, not as an error, when the proxy began shutting down meanwhile',
        async ({ server, setup, conn }) => {
            const { ctx, ...conns } = createCtx()
            let fail!: (err: Error) => void
            setup(
                ctx,
                conns[conn],
                () =>
                    new Promise<void>((_, reject) => {
                        fail = reject
                    })
            )

            conns[conn].triggerClose()
            ctx.shuttingDown = true
            fail(new Error('vue_ls recovery blocked because vtsls is not initialized'))
            await settle()

            expect(logger.error).not.toHaveBeenCalled()
            expect(logger.debug).toHaveBeenCalledWith(
                'proxy',
                `${server} recovery ended by shutdown: Error: vue_ls recovery blocked because vtsls is not initialized`
            )
        }
    )
})
