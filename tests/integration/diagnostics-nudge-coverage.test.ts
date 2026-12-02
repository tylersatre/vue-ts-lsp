import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('node:module', () => ({
    createRequire: vi.fn(() =>
        Object.assign(vi.fn(), {
            resolve: () => '/mock/vue-language-server/dist/index.cjs'
        })
    )
}))

import * as logger from '@src/logger.js'
vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createDeferred, createMockConnection, type MockConnection } from './helpers/harness.js'

const { setupProxy } = await import('@src/proxy.js')

/**
 * tsserver runs one geterr at a time: a new request completes the one in progress, and
 * vtsls does not ask again for the files that request had not reached. vtsls requests
 * every open document after each change, so a proxy request for fewer files that
 * arrives later leaves the others without diagnostics. Every geterr the proxy sends
 * therefore has to list every open document.
 */
describe('diagnostics nudges cover every open document', () => {
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection
    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }
    const APP = 'file:///workspace/components/App.vue'
    const PANEL = 'file:///workspace/components/Panel.vue'
    const LIST = 'file:///workspace/components/List.vue'
    const STORE = 'file:///workspace/stores/totals.ts'
    const HELPER = 'file:///workspace/helpers/format.ts'

    function filePathOf(uri: string): string {
        return uri.slice('file://'.length)
    }

    function geterrFileLists(): string[][] {
        return vtslsConn.sendRequest.mock.calls
            .filter(([method]) => method === 'workspace/executeCommand')
            .map(([, params]) => (params as { arguments: [string, { files: string[] }] }).arguments)
            .filter(([command]) => command === 'geterr')
            .map(([, args]) => args.files)
    }

    function open(uri: string, text = 'export const value = 1\n'): void {
        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: { uri, languageId: uri.endsWith('.vue') ? 'vue' : 'typescript', version: 1, text }
        })
    }

    function change(uri: string, version: number, text: string): void {
        upstream.triggerNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
    }

    function close(uri: string): void {
        upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })
    }

    /** Opens the documents and lets their own nudges run, so each test starts quiet. */
    async function openAndSettle(...uris: string[]): Promise<void> {
        for (const uri of uris) {
            open(uri)
        }
        await vi.runAllTimersAsync()
        vtslsConn.sendRequest.mockClear()
        vi.mocked(logger.debug).mockClear()
    }

    beforeEach(async () => {
        vi.useFakeTimers()
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('lists the edited .vue document first and every other open document after it', async () => {
        await openAndSettle(STORE, APP, PANEL)

        change(PANEL, 2, '<template><p>edited</p></template>\n')
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([[filePathOf(PANEL), filePathOf(STORE), filePathOf(APP)]])
    })

    it('lists every open document when a .vue document is opened', async () => {
        await openAndSettle(STORE, APP)

        open(PANEL, '<template><p>opened</p></template>\n')
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([[filePathOf(PANEL), filePathOf(STORE), filePathOf(APP)]])
    })

    it('sends one request for .vue documents edited together', async () => {
        await openAndSettle(STORE, APP, PANEL, LIST)

        change(APP, 2, '<template><p>app</p></template>\n')
        change(PANEL, 2, '<template><p>panel</p></template>\n')
        change(LIST, 2, '<template><p>list</p></template>\n')
        await vi.runAllTimersAsync()

        // The first nudge to come due sends the request; all three edits had reached
        // vtsls by then, so the other two have nothing left to ask for.
        expect(geterrFileLists()).toEqual([[filePathOf(APP), filePathOf(STORE), filePathOf(PANEL), filePathOf(LIST)]])
    })

    it('lists the documents whose nudges merged while the request waited for vtsls, the most recent first', async () => {
        await openAndSettle(STORE, APP, PANEL, LIST)
        const pendingHover = createDeferred<unknown>()
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/hover') return pendingHover.promise
            if (method === 'workspace/executeCommand') return { body: null }
            return { capabilities: {} }
        })
        const hoverRequest = upstream.triggerRequest('textDocument/hover', { textDocument: { uri: STORE }, position: { line: 0, character: 14 } })
        await Promise.resolve()

        change(APP, 2, '<template><p>app</p></template>\n')
        change(PANEL, 2, '<template><p>panel</p></template>\n')
        change(LIST, 2, '<template><p>list</p></template>\n')
        await vi.advanceTimersByTimeAsync(200)
        expect(geterrFileLists()).toEqual([])

        pendingHover.resolve({ contents: 'hover info' })
        await hoverRequest
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([[filePathOf(LIST), filePathOf(PANEL), filePathOf(APP), filePathOf(STORE)]])
    })

    it('sends one request for documents opened together', async () => {
        open(APP, '<template><p>app</p></template>\n')
        open(STORE)
        open(PANEL, '<template><p>panel</p></template>\n')
        vtslsConn.sendRequest.mockClear()
        await vi.runAllTimersAsync()

        // The script nudge runs first (100 ms) and lists everything; the .vue nudges
        // that come due at 150 ms were scheduled before it was sent.
        expect(geterrFileLists()).toEqual([[filePathOf(STORE), filePathOf(APP), filePathOf(PANEL)]])
    })

    it('does not repeat a request that was sent after the edit it would cover', async () => {
        await openAndSettle(STORE, APP)

        change(APP, 2, '<template><p>app</p></template>\n')
        change(STORE, 2, 'export const value: string = 1\n')
        await vi.runAllTimersAsync()

        // The script nudge (100 ms) is sent after both edits reached vtsls, so
        // nothing is sent for App.vue on its own.
        expect(geterrFileLists()).toEqual([[filePathOf(STORE), filePathOf(APP)]])
        expect(logger.debug).toHaveBeenCalledWith('proxy', expect.stringContaining(`${APP} vue diagnostics nudge skipped reason=covered-by-later-request`))
    })

    it('sends a new request for an edit made while the previous request is still running', async () => {
        await openAndSettle(STORE, APP)
        const running = createDeferred<unknown>()
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'workspace/executeCommand') return running.promise
            return { capabilities: {} }
        })

        change(APP, 2, '<template><p>first</p></template>\n')
        await vi.advanceTimersByTimeAsync(150)
        expect(geterrFileLists()).toHaveLength(1)

        // The edit reaches tsserver while the first request is in progress and ends it;
        // tsserver reports that request complete without having checked the new text.
        change(APP, 3, '<template><p>second</p></template>\n')
        await vi.advanceTimersByTimeAsync(150)
        vtslsConn.sendRequest.mockImplementation(async () => ({ body: null }))
        running.resolve({ body: null })
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([
            [filePathOf(APP), filePathOf(STORE)],
            [filePathOf(APP), filePathOf(STORE)]
        ])
    })

    it('leaves out a document that was closed while its request waited for vtsls', async () => {
        await openAndSettle(STORE, HELPER, APP)
        const pendingHover = createDeferred<unknown>()
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/hover') return pendingHover.promise
            if (method === 'workspace/executeCommand') return { body: null }
            return { capabilities: {} }
        })
        const hoverRequest = upstream.triggerRequest('textDocument/hover', { textDocument: { uri: STORE }, position: { line: 0, character: 14 } })
        await Promise.resolve()

        change(HELPER, 2, 'export const value: string = 1\n')
        change(APP, 2, '<template><p>app</p></template>\n')
        await vi.advanceTimersByTimeAsync(200)
        expect(geterrFileLists()).toEqual([])

        // A file that is not open in tsserver ends the request at that entry, so a
        // closed document at the head of the list would leave every other file unchecked.
        close(HELPER)
        pendingHover.resolve({ contents: 'hover info' })
        await hoverRequest
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([[filePathOf(APP), filePathOf(STORE)]])
    })

    it('sends nothing when the only document that asked was closed before the request went out', async () => {
        await openAndSettle(STORE, APP)
        const pendingHover = createDeferred<unknown>()
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/hover') return pendingHover.promise
            if (method === 'workspace/executeCommand') return { body: null }
            return { capabilities: {} }
        })
        const hoverRequest = upstream.triggerRequest('textDocument/hover', { textDocument: { uri: STORE }, position: { line: 0, character: 14 } })
        await Promise.resolve()

        change(APP, 2, '<template><p>app</p></template>\n')
        await vi.advanceTimersByTimeAsync(200)
        close(APP)
        pendingHover.resolve({ contents: 'hover info' })
        await hoverRequest
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([])
    })

    describe("when vtsls stays busy past the queue's idle wait", () => {
        let pendingHover: ReturnType<typeof createDeferred<unknown>>
        let hoverRequest: Promise<unknown>

        async function holdVtslsBusy(): Promise<void> {
            pendingHover = createDeferred<unknown>()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'textDocument/hover') return pendingHover.promise
                if (method === 'workspace/executeCommand') return { body: null }
                return { capabilities: {} }
            })
            hoverRequest = upstream.triggerRequest('textDocument/hover', { textDocument: { uri: STORE }, position: { line: 0, character: 14 } })
            await Promise.resolve()
        }

        async function releaseVtsls(): Promise<void> {
            pendingHover.resolve({ contents: 'hover info' })
            await hoverRequest
        }

        it('gives a nudge that merged late a wait of its own instead of dropping it with the request', async () => {
            await openAndSettle(STORE, APP, PANEL)
            await holdVtslsBusy()

            change(APP, 2, '<template><p>app</p></template>\n')
            await vi.advanceTimersByTimeAsync(2_800)
            // Merges into the request App.vue queued, which the queue gives up on 350 ms later.
            change(PANEL, 2, '<template><p>panel</p></template>\n')
            await vi.advanceTimersByTimeAsync(1_200)
            expect(geterrFileLists()).toEqual([])

            await releaseVtsls()
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([[filePathOf(PANEL), filePathOf(STORE), filePathOf(APP)]])
        })

        it('sends nothing for a request every nudge waited the whole time for', async () => {
            await openAndSettle(STORE, APP)
            await holdVtslsBusy()

            change(APP, 2, '<template><p>app</p></template>\n')
            await vi.advanceTimersByTimeAsync(4_000)
            await releaseVtsls()
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([])
        })

        it('still sends a request for the next edit after giving up on one', async () => {
            await openAndSettle(STORE, APP)
            await holdVtslsBusy()

            change(APP, 2, '<template><p>app</p></template>\n')
            await vi.advanceTimersByTimeAsync(4_000)
            await releaseVtsls()
            change(APP, 3, '<template><p>again</p></template>\n')
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([[filePathOf(APP), filePathOf(STORE)]])
        })
    })

    it('lists every open document when an edit arrives for a script the proxy has not seen opened', async () => {
        await openAndSettle(STORE, APP)

        // No didOpen came first: the proxy opens the document downstream itself.
        change(HELPER, 5, 'export const value: string = 1\n')
        await vi.runAllTimersAsync()

        expect(geterrFileLists()).toEqual([[filePathOf(HELPER), filePathOf(STORE), filePathOf(APP)]])
    })

    it('sends one request and looks up no references for an edited script', async () => {
        await openAndSettle(HELPER, APP)
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/references') {
                return [{ uri: 'file:///workspace/pages/Unopened.vue', range: { start: { line: 3, character: 2 }, end: { line: 3, character: 7 } } }]
            }
            return { body: null }
        })

        change(HELPER, 2, 'export const value: string = 1\n')
        await vi.runAllTimersAsync()

        // A file that is not open gets no diagnostics from tsserver and ends the
        // request at its entry, so files that use the edited script are neither
        // looked up nor listed.
        expect(vtslsConn.sendRequest.mock.calls.filter(([method]) => method === 'textDocument/references')).toEqual([])
        expect(geterrFileLists()).toEqual([[filePathOf(HELPER), filePathOf(APP)]])
    })
})
