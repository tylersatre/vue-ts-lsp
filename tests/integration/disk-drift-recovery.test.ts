import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('node:module', () => ({
    createRequire: vi.fn(() =>
        Object.assign(vi.fn(), {
            resolve: () => '/mock/vue-language-server/dist/index.cjs'
        })
    )
}))

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createMockConnection, createDeferred, type MockConnection } from './helpers/harness.js'

const { setupProxy } = await import('@src/proxy.js')

type DocumentNotification = { textDocument: { uri: string; version: number; text?: string }; contentChanges?: Array<{ text: string }> }

/**
 * A disk re-sync gives a document a child-server version the client does not know
 * about. Each child must still see versions that only go up for as long as it holds
 * the document, whichever of them restarts and whenever the drift is found.
 */
describe('disk drift re-sync across child restarts', () => {
    const original = '<template><div/></template>\n'
    const onDisk = '<template><span/></template>\n'
    const onDiskAgain = '<template><section/></template>\n'
    const edited = '<template><p/></template>\n'
    let workDir: string
    let filePath: string
    let uri: string
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection
    let newVtsls: MockConnection
    let newVueLs: MockConnection
    let spawnVtsls: ReturnType<typeof vi.fn>
    let spawnVueLs: ReturnType<typeof vi.fn>
    let exitSpy: ReturnType<typeof vi.spyOn>
    let mtimeTick: number

    beforeEach(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-drift-recovery-'))
        filePath = path.join(workDir, 'Recovered.vue')
        uri = pathToFileURL(filePath).href
        mtimeTick = 0
        exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()
        newVtsls = createMockConnection()
        newVueLs = createMockConnection()
        spawnVtsls = vi.fn(() => newVtsls as unknown as MessageConnection)
        spawnVueLs = vi.fn(() => newVueLs as unknown as MessageConnection)

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: spawnVtsls as unknown as () => MessageConnection,
            spawnVueLs: spawnVueLs as unknown as () => MessageConnection,
            delayMs: 0
        })
        const rootUri = pathToFileURL(workDir).href
        await upstream.triggerRequest('initialize', {
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
            capabilities: {},
            clientInfo: { name: 'Claude Code', version: '2.1.311' }
        })

        // The client opened the document at its version 3.
        writeDisk(original)
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'vue', version: 3, text: original } })
    })

    afterEach(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        exitSpy.mockRestore()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    /** Writes the file with an mtime no earlier write used, so the stamp always changes. */
    function writeDisk(content: string): void {
        fs.writeFileSync(filePath, content)
        mtimeTick += 1
        const time = new Date(Date.UTC(2030, 0, 1) + mtimeTick * 1000)
        fs.utimesSync(filePath, time, time)
    }

    /** A notification for another document: runs the drift check without a request to await. */
    function triggerDriftCheck(): void {
        upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: pathToFileURL(path.join(workDir, 'unrelated.ts')).href } })
    }

    function clientChange(version: number, text: string): void {
        writeDisk(text)
        upstream.triggerNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
    }

    async function flushRecovery(): Promise<void> {
        for (let turn = 0; turn < 3; turn += 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
            await Promise.resolve()
        }
    }

    /** The versioned document notifications a child received for the document, in order. */
    function seenBy(conn: MockConnection): string[] {
        return conn.sendNotification.mock.calls.flatMap(([method, params]) => {
            const kind = method === 'textDocument/didOpen' ? 'open' : method === 'textDocument/didChange' ? 'change' : null
            const notification = params as DocumentNotification | undefined
            if (kind === null || notification?.textDocument.uri !== uri) {
                return []
            }
            const text = notification.textDocument.text ?? notification.contentChanges?.at(-1)?.text
            return [`${kind}@${notification.textDocument.version} ${JSON.stringify(text)}`]
        })
    }

    function entry(kind: 'open' | 'change', version: number, text: string): string {
        return `${kind}@${version} ${JSON.stringify(text)}`
    }

    function publishedVersions(): Array<number | undefined> {
        return upstream.sendNotification.mock.calls
            .filter(([method]) => method === 'textDocument/publishDiagnostics')
            .map(([, params]) => (params as { version?: number }).version)
    }

    it('replays to a restarted vtsls at the downstream version while vue_ls carries on', async () => {
        writeDisk(onDisk)
        triggerDriftCheck()

        vtslsConn.triggerClose()
        await flushRecovery()

        expect(spawnVueLs).not.toHaveBeenCalled()
        expect(seenBy(newVtsls)).toEqual([entry('open', 4, onDisk)])
        expect(seenBy(vueLsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk)])

        // A second drift and then a client edit keep both children's versions rising.
        writeDisk(onDiskAgain)
        triggerDriftCheck()
        clientChange(4, edited)

        expect(seenBy(newVtsls)).toEqual([entry('open', 4, onDisk), entry('change', 5, onDiskAgain), entry('change', 6, edited)])
        expect(seenBy(vueLsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk), entry('change', 5, onDiskAgain), entry('change', 6, edited)])

        upstream.sendNotification.mockClear()
        vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 6, diagnostics: [] })
        newVtsls.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] })
        expect(publishedVersions()).toEqual([4, 4])
    })

    it('replays to a restarted vue_ls at the downstream version while vtsls carries on', async () => {
        writeDisk(onDisk)
        triggerDriftCheck()

        vueLsConn.triggerClose()
        await flushRecovery()

        expect(spawnVtsls).not.toHaveBeenCalled()
        expect(seenBy(newVueLs)).toEqual([entry('open', 4, onDisk)])
        expect(seenBy(vtslsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk)])

        // The restarted child reports the version it was replayed; the client is told its own.
        upstream.sendNotification.mockClear()
        newVueLs.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [] })
        expect(publishedVersions()).toEqual([3])

        writeDisk(onDiskAgain)
        triggerDriftCheck()
        clientChange(4, edited)

        expect(seenBy(newVueLs)).toEqual([entry('open', 4, onDisk), entry('change', 5, onDiskAgain), entry('change', 6, edited)])
        expect(seenBy(vtslsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk), entry('change', 5, onDiskAgain), entry('change', 6, edited)])

        upstream.sendNotification.mockClear()
        newVueLs.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [] })
        newVueLs.triggerNotification('textDocument/publishDiagnostics', { uri, version: 6, diagnostics: [] })
        expect(publishedVersions()).toEqual([4])
    })

    it('replays the disk content when the drift is found while vtsls is still restarting', async () => {
        const initialize = createDeferred<unknown>()
        newVtsls.sendRequest.mockImplementation((method: string) => (method === 'initialize' ? initialize.promise : Promise.resolve({ capabilities: {} })))
        vtslsConn.triggerClose()
        await flushRecovery()
        expect(spawnVtsls).toHaveBeenCalledOnce()

        writeDisk(onDisk)
        triggerDriftCheck()

        // vue_ls is running and is re-synced now; the replacement vtsls has nothing yet.
        expect(seenBy(vueLsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk)])
        expect(seenBy(newVtsls)).toEqual([])

        initialize.resolve({ capabilities: {} })
        await flushRecovery()
        expect(seenBy(newVtsls)).toEqual([entry('open', 4, onDisk)])

        clientChange(4, edited)
        expect(seenBy(newVtsls)).toEqual([entry('open', 4, onDisk), entry('change', 5, edited)])
        expect(seenBy(vueLsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk), entry('change', 5, edited)])

        upstream.sendNotification.mockClear()
        vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [] })
        expect(publishedVersions()).toEqual([4])
    })

    it('replays the disk content when the drift is found while vue_ls is still restarting', async () => {
        const initialize = createDeferred<unknown>()
        newVueLs.sendRequest.mockImplementation((method: string) => (method === 'initialize' ? initialize.promise : Promise.resolve({ capabilities: {} })))
        vueLsConn.triggerClose()
        await flushRecovery()
        expect(spawnVueLs).toHaveBeenCalledOnce()

        writeDisk(onDisk)
        triggerDriftCheck()

        expect(seenBy(vtslsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk)])
        expect(seenBy(newVueLs)).toEqual([])

        initialize.resolve({ capabilities: {} })
        await flushRecovery()
        expect(seenBy(newVueLs)).toEqual([entry('open', 4, onDisk)])

        upstream.sendNotification.mockClear()
        newVueLs.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [] })
        expect(publishedVersions()).toEqual([3])

        clientChange(4, edited)
        expect(seenBy(newVueLs)).toEqual([entry('open', 4, onDisk), entry('change', 5, edited)])
        expect(seenBy(vtslsConn)).toEqual([entry('open', 3, original), entry('change', 4, onDisk), entry('change', 5, edited)])
    })
})
