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

import * as logger from '@src/logger.js'
vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createMockConnection, createDeferred, type MockConnection } from './helpers/harness.js'
import type { DocumentStore } from '@src/documents.js'
import type { CrashRecoveryOptions } from '@src/proxy.js'

const { setupProxy } = await import('@src/proxy.js')

type ChangeParams = {
    textDocument: { uri: string; version: number }
    contentChanges: Array<{ range?: { start: { line: number; character: number }; end: { line: number; character: number } }; text: string }>
}
type PublishParams = { uri: string; version?: number; diagnostics: Array<{ message: string }> }

const CLAUDE_CODE = { name: 'Claude Code', version: '2.1.311' }

/**
 * Claude Code syncs a document only from its Edit/Write tools. A file rewritten by a
 * shell command, a git checkout or a formatter hook stays stale in the child servers
 * until the proxy notices that the open document no longer matches the disk.
 */
describe('disk drift re-sync', () => {
    let workDir: string
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection
    let documentStore: DocumentStore
    let mtimeTick: number
    let readSpy: ReturnType<typeof vi.spyOn>
    let statSpy: ReturnType<typeof vi.spyOn>
    let exitSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-drift-'))
        mtimeTick = 0
        readSpy = vi.spyOn(fs, 'readFileSync')
        statSpy = vi.spyOn(fs, 'statSync')
        exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        vi.mocked(logger.info).mockClear()
    })

    afterEach(async () => {
        vi.useRealTimers()
        await new Promise((resolve) => setTimeout(resolve, 0))
        readSpy.mockRestore()
        statSpy.mockRestore()
        exitSpy.mockRestore()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    async function startProxy(clientInfo: unknown = CLAUDE_CODE, crashOptions?: CrashRecoveryOptions): Promise<void> {
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()
        documentStore = setupProxy(
            upstream as unknown as MessageConnection,
            vtslsConn as unknown as MessageConnection,
            vueLsConn as unknown as MessageConnection,
            crashOptions
        )
        const rootUri = pathToFileURL(workDir).href
        await upstream.triggerRequest('initialize', {
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
            capabilities: {},
            ...(clientInfo === null ? {} : { clientInfo })
        })
        clearSent()
    }

    function clearSent(): void {
        upstream.sendNotification.mockClear()
        vtslsConn.sendNotification.mockClear()
        vtslsConn.sendRequest.mockClear()
        vueLsConn.sendNotification.mockClear()
        vueLsConn.sendRequest.mockClear()
        readSpy.mockClear()
        statSpy.mockClear()
    }

    function filePathOf(name: string): string {
        return path.join(workDir, name)
    }

    function uriOf(name: string): string {
        return pathToFileURL(filePathOf(name)).href
    }

    /**
     * Writes the file and moves its mtime to a value no earlier write used, so the
     * stamp changes even on filesystems with coarse timestamps.
     */
    function writeDisk(name: string, content: string | Buffer): string {
        fs.writeFileSync(filePathOf(name), content)
        touch(name)
        return uriOf(name)
    }

    function touch(name: string): void {
        mtimeTick += 1
        const time = new Date(Date.UTC(2030, 0, 1) + mtimeTick * 1000)
        fs.utimesSync(filePathOf(name), time, time)
    }

    function open(uri: string, version: number, text: string): void {
        const languageId = uri.endsWith('.vue') ? 'vue' : 'typescript'
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri, languageId, version, text } })
    }

    function change(uri: string, version: number, text: string): void {
        upstream.triggerNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
    }

    /** Any upstream request triggers detection; implementation is the plainest pass-through. */
    async function request(uri: string): Promise<void> {
        await upstream.triggerRequest('textDocument/implementation', { textDocument: { uri }, position: { line: 0, character: 0 } })
    }

    function changesSentTo(conn: MockConnection): ChangeParams[] {
        return conn.sendNotification.mock.calls.filter(([method]) => method === 'textDocument/didChange').map(([, params]) => params as ChangeParams)
    }

    function methodsSentTo(conn: MockConnection): string[] {
        return conn.sendNotification.mock.calls.map(([method]) => method as string)
    }

    function published(): PublishParams[] {
        return upstream.sendNotification.mock.calls
            .filter(([method]) => method === 'textDocument/publishDiagnostics')
            .map(([, params]) => params as PublishParams)
    }

    function readsOf(name: string): number {
        return readSpy.mock.calls.filter((call: unknown[]) => call[0] === filePathOf(name)).length
    }

    function statsOf(name: string): number {
        return statSpy.mock.calls.filter((call: unknown[]) => call[0] === filePathOf(name)).length
    }

    function endOf(text: string): { line: number; character: number } {
        const lines = text.split('\n')
        return { line: lines.length - 1, character: lines.at(-1)!.length }
    }

    function fullChange(uri: string, version: number, previousText: string, text: string): ChangeParams {
        return {
            textDocument: { uri, version },
            contentChanges: [{ range: { start: { line: 0, character: 0 }, end: endOf(previousText) }, text }]
        }
    }

    function diagnostic(message: string): { range: { start: { line: number; character: number }; end: { line: number; character: number } }; message: string } {
        return { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message }
    }

    function driftLogLines(): string[] {
        return vi
            .mocked(logger.info)
            .mock.calls.map(([, message]) => message)
            .filter((message) => message.includes('disk drift'))
    }

    describe('detection on a request', () => {
        it('re-syncs a drifted .ts document to vtsls with a ranged full-document change before forwarding the request', async () => {
            await startProxy()
            const original = 'export const a = 1\n'
            const onDisk = 'export const a = 1\nexport const b = 2\n'
            const uri = writeDisk('drift.ts', original)
            open(uri, 4, original)
            clearSent()

            writeDisk('drift.ts', onDisk)
            await upstream.triggerRequest('textDocument/hover', { textDocument: { uri }, position: { line: 1, character: 13 } })

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 5, original, onDisk)])
            expect(changesSentTo(vtslsConn)[0]!.contentChanges[0]!.range).toEqual({ start: { line: 0, character: 0 }, end: { line: 1, character: 0 } })
            expect(methodsSentTo(vueLsConn)).toEqual([])
            expect(documentStore.get(uri)).toMatchObject({ content: onDisk, version: 4 })

            const changeIndex = vtslsConn.sendNotification.mock.calls.findIndex(([method]) => method === 'textDocument/didChange')
            const hoverIndex = vtslsConn.sendRequest.mock.calls.findIndex(([method]) => method === 'textDocument/hover')
            expect(hoverIndex).toBeGreaterThanOrEqual(0)
            expect(vtslsConn.sendNotification.mock.invocationCallOrder[changeIndex]!).toBeLessThan(vtslsConn.sendRequest.mock.invocationCallOrder[hoverIndex]!)
        })

        it('re-syncs a drifted .vue document to both servers', async () => {
            await startProxy()
            const original = '<template><div/></template>\n'
            const onDisk = '<template>\n  <span/>\n</template>\n'
            const uri = writeDisk('Drift.vue', original)
            open(uri, 2, original)
            clearSent()

            writeDisk('Drift.vue', onDisk)
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 3, original, onDisk)])
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 3, original, onDisk)])
            expect(methodsSentTo(vtslsConn)).not.toContain('textDocument/didOpen')
            expect(methodsSentTo(vueLsConn)).not.toContain('textDocument/didOpen')
            expect(documentStore.get(uri)).toMatchObject({ content: onDisk, version: 2 })
        })

        it('logs one info line naming the re-synced document', async () => {
            await startProxy()
            const uri = writeDisk('drift.ts', 'export const a = 1\n')
            open(uri, 1, 'export const a = 1\n')
            writeDisk('drift.ts', 'export const a = 2222\n')

            await request(uri)
            await request(uri)

            expect(driftLogLines()).toHaveLength(1)
            expect(driftLogLines()[0]).toContain(uri)
        })

        it('re-syncs before serving a pull-diagnostics request', async () => {
            await startProxy()
            const uri = writeDisk('drift.ts', 'export const a = 1\n')
            open(uri, 1, 'export const a = 1\n')
            clearSent()
            vtslsConn.sendRequest.mockResolvedValue({ body: [] })

            writeDisk('drift.ts', 'export const a: string = 1\n')
            await upstream.triggerRequest('textDocument/diagnostic', { textDocument: { uri } })

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, 'export const a = 1\n', 'export const a: string = 1\n')])
            const changeIndex = vtslsConn.sendNotification.mock.calls.findIndex(([method]) => method === 'textDocument/didChange')
            const commandIndex = vtslsConn.sendRequest.mock.calls.findIndex(([method]) => method === 'workspace/executeCommand')
            expect(commandIndex).toBeGreaterThanOrEqual(0)
            expect(vtslsConn.sendNotification.mock.invocationCallOrder[changeIndex]!).toBeLessThan(
                vtslsConn.sendRequest.mock.invocationCallOrder[commandIndex]!
            )
        })

        it('checks every open document, not only the one the request names', async () => {
            await startProxy()
            const requested = writeDisk('requested.ts', 'export const requested = 1\n')
            const other = writeDisk('Other.vue', '<template><div/></template>\n')
            open(requested, 1, 'export const requested = 1\n')
            open(other, 7, '<template><div/></template>\n')
            clearSent()

            writeDisk('Other.vue', '<template><p/></template>\n')
            await request(requested)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(other, 8, '<template><div/></template>\n', '<template><p/></template>\n')])
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(other, 8, '<template><div/></template>\n', '<template><p/></template>\n')])
        })

        it('re-syncs again when the file changes a second time, with a higher downstream version each time', async () => {
            await startProxy()
            const uri = writeDisk('drift.ts', 'const a = 1\n')
            open(uri, 3, 'const a = 1\n')
            clearSent()

            writeDisk('drift.ts', 'const a = 22\n')
            await request(uri)
            writeDisk('drift.ts', 'const a = 333\n')
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([
                fullChange(uri, 4, 'const a = 1\n', 'const a = 22\n'),
                fullChange(uri, 5, 'const a = 22\n', 'const a = 333\n')
            ])
            expect(documentStore.get(uri)?.version).toBe(3)
        })
    })

    describe('keeping the check cheap', () => {
        it('reads the file once to verify it and never again while the stamp is unchanged', async () => {
            await startProxy()
            const uri = writeDisk('steady.ts', 'export const steady = 1\n')
            open(uri, 1, 'export const steady = 1\n')
            clearSent()

            await request(uri)
            expect(readsOf('steady.ts')).toBe(1)
            expect(changesSentTo(vtslsConn)).toEqual([])

            await request(uri)
            await request(uri)
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: uriOf('unrelated.ts') } })

            expect(readsOf('steady.ts')).toBe(1)
            expect(statsOf('steady.ts')).toBe(4)
            expect(changesSentTo(vtslsConn)).toEqual([])
        })

        it('re-reads but sends nothing when the stamp changed and the content did not', async () => {
            await startProxy()
            const uri = writeDisk('touched.ts', 'export const touched = 1\n')
            open(uri, 1, 'export const touched = 1\n')
            await request(uri)
            clearSent()

            touch('touched.ts')
            await request(uri)

            expect(readsOf('touched.ts')).toBe(1)
            expect(changesSentTo(vtslsConn)).toEqual([])
            expect(driftLogLines()).toEqual([])

            await request(uri)
            expect(readsOf('touched.ts')).toBe(1)
        })

        it('treats a file that differs only in line endings or a byte-order mark as unchanged', async () => {
            await startProxy()
            const crlf = writeDisk('crlf.ts', 'const a = 1\r\nconst b = 2\r\n')
            const bom = writeDisk('bom.ts', '\uFEFFconst c = 3\n')
            // Claude Code normalizes line endings in the text it sends after an edit.
            open(crlf, 1, 'const a = 1\nconst b = 2\n')
            open(bom, 1, 'const c = 3\n')

            await request(crlf)
            await request(crlf)

            expect(changesSentTo(vtslsConn)).toEqual([])
            expect(readsOf('crlf.ts')).toBe(1)
            expect(readsOf('bom.ts')).toBe(1)
            expect(documentStore.get(crlf)?.content).toBe('const a = 1\nconst b = 2\n')
        })

        it('compares a UTF-16 file by its decoded text instead of re-syncing to mojibake', async () => {
            await startProxy()
            const text = 'const wide = 1\n'
            const uri = writeDisk('wide.ts', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
            open(uri, 1, text)
            clearSent()

            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([])
        })

        it('stats at most 50 documents per trigger and checks the requested document first', async () => {
            await startProxy()
            const names = Array.from({ length: 60 }, (_, index) => `many-${index}.ts`)
            for (const name of names) {
                open(writeDisk(name, `export const value = ${names.indexOf(name)}\n`), 1, `export const value = ${names.indexOf(name)}\n`)
            }

            // A first request leaves this document among the most recently checked, so
            // on the next one it is in the 50 only because it is the requested document.
            const last = names.at(-1)!
            await request(uriOf(last))
            clearSent()

            writeDisk(last, 'export const value = "rewritten"\n')
            await request(uriOf(last))

            expect(statSpy.mock.calls.filter((call: unknown[]) => String(call[0]).startsWith(workDir))).toHaveLength(50)
            expect(changesSentTo(vtslsConn).map((params) => params.textDocument.uri)).toEqual([uriOf(last)])
        })

        it('does not re-read a document the proxy itself just opened from disk', async () => {
            await startProxy()
            const uri = writeDisk('orphan.ts', 'export const orphan = 1\n')

            await request(uri)
            expect(methodsSentTo(vtslsConn)).toEqual(['textDocument/didOpen'])
            expect(readsOf('orphan.ts')).toBe(1)

            await request(uri)
            expect(readsOf('orphan.ts')).toBe(1)

            writeDisk('orphan.ts', 'export const orphan = 22\n')
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, 'export const orphan = 1\n', 'export const orphan = 22\n')])
        })
    })

    describe('detection on document notifications', () => {
        const stale = '<template><div/></template>\n'
        const onDisk = '<template><section/></template>\n'

        /** Opens a .vue document, verifies it, then rewrites it on disk without telling the proxy. */
        async function driftBystander(): Promise<string> {
            const bystander = writeDisk('Bystander.vue', stale)
            open(bystander, 5, stale)
            await request(bystander)
            writeDisk('Bystander.vue', onDisk)
            clearSent()
            return bystander
        }

        it('checks the other open documents when a different document is edited', async () => {
            await startProxy()
            const edited = writeDisk('edited.ts', 'export const edited = 1\n')
            open(edited, 1, 'export const edited = 1\n')
            const bystander = await driftBystander()

            writeDisk('edited.ts', 'export const edited = 2\n')
            change(edited, 2, 'export const edited = 2\n')

            expect(changesSentTo(vueLsConn)).toEqual([fullChange(bystander, 6, stale, onDisk)])
            expect(changesSentTo(vtslsConn)).toEqual([
                fullChange(bystander, 6, stale, onDisk),
                fullChange(edited, 2, 'export const edited = 1\n', 'export const edited = 2\n')
            ])
        })

        it('checks the other open documents when a different document is opened', async () => {
            await startProxy()
            const bystander = await driftBystander()

            open(writeDisk('opened.ts', 'export const opened = 1\n'), 1, 'export const opened = 1\n')

            expect(changesSentTo(vueLsConn)).toEqual([fullChange(bystander, 6, stale, onDisk)])
        })

        it('checks the other open documents when a different document is saved', async () => {
            await startProxy()
            const bystander = await driftBystander()

            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: uriOf('saved.ts') } })

            expect(changesSentTo(vueLsConn)).toEqual([fullChange(bystander, 6, stale, onDisk)])
        })

        it.each(['textDocument/didChange', 'textDocument/didSave', 'textDocument/didOpen'])(
            'treats the document named by %s as authoritative from the client',
            async (method) => {
                await startProxy()
                const uri = writeDisk('own.ts', 'export const own = 1\n')
                open(uri, 1, 'export const own = 1\n')
                await request(uri)
                writeDisk('own.ts', 'export const own = "disk"\n')
                clearSent()

                const params =
                    method === 'textDocument/didChange'
                        ? { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'export const own = "client"\n' }] }
                        : method === 'textDocument/didOpen'
                          ? { textDocument: { uri, languageId: 'typescript', version: 2, text: 'export const own = "client"\n' } }
                          : { textDocument: { uri } }
                upstream.triggerNotification(method, params)

                expect(statsOf('own.ts')).toBe(0)
                expect(changesSentTo(vtslsConn).filter((sent) => sent.contentChanges[0]!.text === 'export const own = "disk"\n')).toEqual([])
            }
        )
    })

    describe("the client's own edit", () => {
        it('forwards exactly one change when the file is written and then announced with the same text', async () => {
            await startProxy()
            const before = 'export const edited = 1\n'
            const after = 'export const edited = 2\nexport const added = true\n'
            const uri = writeDisk('edited.ts', before)
            open(uri, 1, before)
            await request(uri)
            clearSent()

            writeDisk('edited.ts', after)
            change(uri, 2, after)
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri } })
            await request(uri)
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, before, after)])
            expect(driftLogLines()).toEqual([])
            expect(readsOf('edited.ts')).toBe(1)

            // Never drifted: the client's versions keep going downstream untouched.
            writeDisk('edited.ts', before)
            change(uri, 3, before)
            expect(changesSentTo(vtslsConn).at(-1)).toEqual(fullChange(uri, 3, after, before))
        })

        it('re-syncs to the disk content when a formatter rewrites the file after the edit was announced', async () => {
            await startProxy()
            const before = 'export const edited = 1\n'
            const edited = 'export const edited=2\n'
            const formatted = 'export const edited = 2\n'
            const uri = writeDisk('edited.ts', before)
            open(uri, 1, before)
            clearSent()

            writeDisk('edited.ts', edited)
            change(uri, 2, edited)
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri } })
            writeDisk('edited.ts', formatted)
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, before, edited), fullChange(uri, 3, edited, formatted)])
            expect(documentStore.get(uri)).toMatchObject({ content: formatted, version: 2 })
        })

        it('handles a request that arrives between the write and the notification', async () => {
            await startProxy()
            const before = 'export const edited = 1\n'
            const after = 'export const edited = 2\nexport const added = true\n'
            const uri = writeDisk('edited.ts', before)
            open(uri, 1, before)
            clearSent()

            writeDisk('edited.ts', after)
            await request(uri)
            change(uri, 2, after)
            await request(uri)

            // The re-sync took downstream version 2, so the client's version 2 goes down as 3.
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, before, after), fullChange(uri, 3, after, after)])
            expect(documentStore.get(uri)).toMatchObject({ content: after, version: 2 })

            upstream.sendNotification.mockClear()
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] })
            expect(published()).toEqual([{ uri, version: 2, diagnostics: [] }])
        })
    })

    describe('documents that are left alone', () => {
        it('does not treat a deleted file as drift', async () => {
            await startProxy()
            const uri = writeDisk('gone.ts', 'export const gone = 1\n')
            open(uri, 1, 'export const gone = 1\n')
            await request(uri)
            clearSent()

            fs.rmSync(filePathOf('gone.ts'))
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([])
            expect(methodsSentTo(vtslsConn)).toEqual([])
            expect(documentStore.get(uri)?.content).toBe('export const gone = 1\n')

            writeDisk('gone.ts', 'export const gone = "restored"\n')
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, 'export const gone = 1\n', 'export const gone = "restored"\n')])
        })

        it('does not treat an unreadable path as drift', async () => {
            await startProxy()
            const uri = writeDisk('replaced.ts', 'export const replaced = 1\n')
            open(uri, 1, 'export const replaced = 1\n')
            clearSent()

            fs.rmSync(filePathOf('replaced.ts'))
            fs.mkdirSync(filePathOf('replaced.ts'))
            await request(uri)

            expect(methodsSentTo(vtslsConn)).toEqual([])
            expect(documentStore.get(uri)?.content).toBe('export const replaced = 1\n')
        })

        it('leaves the document alone when the file cannot be read, and re-syncs once it can', async () => {
            await startProxy()
            const uri = writeDisk('locked.ts', 'export const locked = 1\n')
            open(uri, 1, 'export const locked = 1\n')
            clearSent()

            writeDisk('locked.ts', 'export const locked = "changed"\n')
            readSpy.mockImplementationOnce(() => {
                throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
            })
            await request(uri)
            expect(methodsSentTo(vtslsConn)).toEqual([])

            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, 'export const locked = 1\n', 'export const locked = "changed"\n')])
        })

        it('does not read or re-sync a file over the 10MB cap', async () => {
            await startProxy()
            const uri = writeDisk('huge.ts', 'export const huge = 1\n')
            open(uri, 1, 'export const huge = 1\n')
            clearSent()

            writeDisk('huge.ts', Buffer.alloc(10_000_001, 0x20))
            await request(uri)

            // Assert on method names only: a failure must not make vitest diff a 10MB payload.
            expect(methodsSentTo(vtslsConn)).toEqual([])
            expect(readsOf('huge.ts')).toBe(0)
            expect(documentStore.get(uri)?.content).toBe('export const huge = 1\n')
        })

        it('ignores internal probe documents', async () => {
            await startProxy()
            const name = '.__vue_ts_lsp__.Probe.vue.ts'
            const uri = writeDisk(name, 'export const onDisk = 1\n')
            open(uri, 1, 'export const probe = 1\n')
            clearSent()

            await request(uriOf('unrelated.ts'))

            expect(statsOf(name)).toBe(0)
            expect(methodsSentTo(vtslsConn)).toEqual([])
        })

        it('ignores definition mirror documents', async () => {
            const previousRoot = process.env.VUE_TS_LSP_DEFINITION_MIRROR_ROOT
            process.env.VUE_TS_LSP_DEFINITION_MIRROR_ROOT = path.join(workDir, 'mirrors')
            try {
                await startProxy()
                fs.mkdirSync(filePathOf('mirrors'))
                const name = path.join('mirrors', 'runtime.__mirror.ts')
                const uri = writeDisk(name, 'export const onDisk = 1\n')
                open(uri, 1, 'export const mirrored = 1\n')
                clearSent()

                await request(uriOf('unrelated.ts'))

                expect(statsOf(name)).toBe(0)
                expect(methodsSentTo(vtslsConn)).toEqual([])
            } finally {
                if (previousRoot === undefined) {
                    delete process.env.VUE_TS_LSP_DEFINITION_MIRROR_ROOT
                } else {
                    process.env.VUE_TS_LSP_DEFINITION_MIRROR_ROOT = previousRoot
                }
            }
        })

        it('ignores non-file documents and files that are neither .vue nor script-like', async () => {
            await startProxy()
            const notes = writeDisk('notes.md', '# on disk\n')
            open('untitled:Untitled-1.ts', 1, 'export const untitled = 1\n')
            open(notes, 1, '# in the client\n')
            clearSent()

            await request(uriOf('unrelated.ts'))

            expect(statsOf('notes.md')).toBe(0)
            expect(methodsSentTo(vtslsConn)).toEqual([])
            expect(documentStore.get('untitled:Untitled-1.ts')?.content).toBe('export const untitled = 1\n')
        })
    })

    describe('diagnostics nudges', () => {
        function geterrFileLists(): string[][] {
            return vtslsConn.sendRequest.mock.calls
                .filter(([method]) => method === 'workspace/executeCommand')
                .map(([, params]) => (params as { arguments: [string, { files: string[] }] }).arguments)
                .filter(([command]) => command === 'geterr')
                .map(([, args]) => args.files)
        }

        it('schedules the Vue nudge for a re-synced .vue document', async () => {
            vi.useFakeTimers()
            await startProxy()
            const uri = writeDisk('Nudged.vue', '<template><div/></template>\n')
            open(uri, 1, '<template><div/></template>\n')
            await vi.runAllTimersAsync()
            clearSent()

            writeDisk('Nudged.vue', '<template><span/></template>\n')
            await request(uri)
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([[filePathOf('Nudged.vue')]])
        })

        it('schedules one script nudge for a re-synced script and looks up no references', async () => {
            vi.useFakeTimers()
            await startProxy()
            const before = 'export function first() {\n  return 1\n}\nexport function second(amount: number) {\n  return amount\n}\n'
            const after = before.replace('amount: number', 'amount: string')
            const uri = writeDisk('nudged.ts', before)
            open(uri, 1, before)
            await vi.runAllTimersAsync()
            clearSent()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            writeDisk('nudged.ts', after)
            await request(uri)
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([[filePathOf('nudged.ts')]])
            // tsserver reports nothing for files that are not open, so the files using
            // the changed declaration are not looked up.
            expect(referenceRequests()).toEqual([])
        })

        it('lists the re-synced script ahead of the other open documents', async () => {
            vi.useFakeTimers()
            await startProxy()
            const untouched = writeDisk('untouched.ts', 'export const untouched = 1\n')
            const drifted = writeDisk('drifted.ts', 'export const drifted = 1\n')
            open(untouched, 1, 'export const untouched = 1\n')
            open(drifted, 1, 'export const drifted = 1\n')
            await vi.runAllTimersAsync()
            clearSent()

            writeDisk('drifted.ts', 'export const drifted = 2\n')
            await request(untouched)
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([[filePathOf('drifted.ts'), filePathOf('untouched.ts')]])
        })

        it('does not repeat a request that the nudge of a client edit sent after the re-sync', async () => {
            vi.useFakeTimers()
            await startProxy()
            const edited = writeDisk('edited.ts', 'export const edited = 1\n')
            const drifted = writeDisk('drifted.ts', 'export const drifted = 1\n')
            open(edited, 1, 'export const edited = 1\n')
            open(drifted, 1, 'export const drifted = 1\n')
            await vi.runAllTimersAsync()
            clearSent()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            // The client edits one script; half-way through its debounce another one
            // is found changed on disk.
            writeDisk('edited.ts', 'export const edited = 2\n')
            change(edited, 2, 'export const edited = 2\n')
            await vi.advanceTimersByTimeAsync(50)
            writeDisk('drifted.ts', 'export const drifted = 2\n')
            await request(drifted)
            await vi.runAllTimersAsync()

            expect(changesSentTo(vtslsConn)).toHaveLength(2)
            // The edit's request goes out after the re-sync and lists both documents.
            expect(geterrFileLists()).toEqual([[filePathOf('edited.ts'), filePathOf('drifted.ts')]])
        })

        function referenceRequests(): unknown[][] {
            return vtslsConn.sendRequest.mock.calls.filter(([method]) => method === 'textDocument/references')
        }

        function scriptText(index: number, parameterType: string): string {
            return `export function bulk${index}(amount: ${parameterType}) {\n  return amount\n}\n`
        }

        it('coalesces the nudges of a pass that re-syncs many documents', async () => {
            vi.useFakeTimers()
            await startProxy()
            const scripts = Array.from({ length: 20 }, (_, index) => `bulk-${index}.ts`)
            const components = ['BulkOne.vue', 'BulkTwo.vue']
            scripts.forEach((name, index) => open(writeDisk(name, scriptText(index, 'number')), 1, scriptText(index, 'number')))
            components.forEach((name) => open(writeDisk(name, '<template><div/></template>\n'), 1, '<template><div/></template>\n'))
            await vi.runAllTimersAsync()
            clearSent()
            vi.mocked(logger.debug).mockClear()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            // A git checkout or `prettier --write` rewrites everything at once.
            scripts.forEach((name, index) => writeDisk(name, scriptText(index, 'string')))
            components.forEach((name) => writeDisk(name, '<template><span/></template>\n'))
            await request(uriOf(scripts[0]!))
            await vi.runAllTimersAsync()

            expect(changesSentTo(vtslsConn)).toHaveLength(22)
            const everyOpenFile = [...scripts, ...components].map(filePathOf)
            const geterrLists = geterrFileLists()
            // One request for the whole pass, listing every open document: not one per
            // re-synced script, and none for a .vue document alone, which would take
            // tsserver away from a request covering the others. The .vue nudges come
            // due after the script request went out and have nothing left to ask for.
            expect(geterrLists.map((files) => [...files].sort())).toEqual([[...everyOpenFile].sort()])
            expect(referenceRequests()).toEqual([])
        })

        it('does not let fresh diagnostics for some re-synced scripts cancel the nudge the others rely on', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['fresh-0.ts', 'fresh-1.ts', 'fresh-2.ts']
            names.forEach((name, index) => open(writeDisk(name, scriptText(index, 'number')), 1, scriptText(index, 'number')))
            await vi.runAllTimersAsync()
            clearSent()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            names.forEach((name, index) => writeDisk(name, scriptText(index, 'string')))
            await request(uriOf(names[0]!))
            // vtsls publishes for two of the three on its own before the nudge fires.
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri: uriOf(names[0]!), diagnostics: [] })
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri: uriOf(names[1]!), diagnostics: [] })
            await vi.runAllTimersAsync()

            expect(geterrFileLists().map((files) => [...files].sort())).toContainEqual(names.map(filePathOf).sort())
        })

        it('skips the pass-wide script nudge only when every open document already has fresh diagnostics', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['fresh-0.ts', 'fresh-1.ts']
            names.forEach((name, index) => open(writeDisk(name, scriptText(index, 'number')), 1, scriptText(index, 'number')))
            await vi.runAllTimersAsync()
            clearSent()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            names.forEach((name, index) => writeDisk(name, scriptText(index, 'string')))
            await request(uriOf(names[0]!))
            names.forEach((name) => vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri: uriOf(name), diagnostics: [] }))
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([])
        })

        async function openScripts(names: string[]): Promise<void> {
            names.forEach((name, index) => open(writeDisk(name, scriptText(index, 'number')), 1, scriptText(index, 'number')))
            await vi.runAllTimersAsync()
            clearSent()
        }

        function rewriteScripts(names: string[]): void {
            names.forEach((name, index) => writeDisk(name, scriptText(index, 'string')))
        }

        /** A notification about another document: runs a check without occupying vtsls. */
        function checkForDrift(): void {
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: uriOf('unrelated.ts') } })
        }

        function sortedGeterrLists(): string[][] {
            return geterrFileLists().map((files) => [...files].sort())
        }

        it('still sends the script nudge when the request that found the drift keeps vtsls busy past the idle wait', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = Array.from({ length: 6 }, (_, index) => `busy-${index}.ts`)
            await openScripts(names)
            const slowRequest = createDeferred<unknown>()
            vtslsConn.sendRequest.mockImplementation((method: string) =>
                method === 'textDocument/implementation' ? slowRequest.promise : Promise.resolve(method === 'textDocument/references' ? [] : { body: null })
            )

            rewriteScripts(names)
            const pending = request(uriOf(names[0]!))
            await vi.advanceTimersByTimeAsync(4_000)
            expect(geterrFileLists()).toEqual([])

            slowRequest.resolve(null)
            await pending
            await vi.runAllTimersAsync()

            expect(sortedGeterrLists()).toEqual([names.map(filePathOf).sort()])
        })

        it('gives up on the script nudge after a bounded number of attempts while vtsls stays busy', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['stuck-0.ts', 'stuck-1.ts']
            await openScripts(names)
            vi.mocked(logger.debug).mockClear()
            vtslsConn.sendRequest.mockImplementation((method: string) =>
                method === 'textDocument/implementation' ? new Promise(() => {}) : Promise.resolve(method === 'textDocument/references' ? [] : { body: null })
            )

            rewriteScripts(names)
            // Overlapping foreground requests keep vtsls busy well past every retry.
            for (let elapsed = 0; elapsed < 60_000; elapsed += 10_000) {
                request(uriOf(names[0]!)).catch(() => {})
                await vi.advanceTimersByTimeAsync(10_000)
            }

            expect(geterrFileLists()).toEqual([])
            expect(vi.mocked(logger.debug).mock.calls.map(([, message]) => message)).toContainEqual(expect.stringContaining('giving up'))
        })

        it('is not masked by a nudge already in flight for one of the re-synced scripts', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['masked-0.ts', 'masked-1.ts', 'masked-2.ts']
            await openScripts(names)
            const inFlight = createDeferred<unknown>()
            let geterrCalls = 0
            vtslsConn.sendRequest.mockImplementation((method: string, params?: unknown) => {
                if (method === 'workspace/executeCommand' && (params as { arguments: unknown[] }).arguments[0] === 'geterr') {
                    geterrCalls += 1
                    return geterrCalls === 1 ? inFlight.promise : Promise.resolve({ body: null })
                }
                return Promise.resolve(method === 'textDocument/references' ? [] : { body: null })
            })

            // The client edits the first script; its own nudge is sent and stays in flight.
            writeDisk(names[0]!, scriptText(0, 'boolean'))
            change(uriOf(names[0]!), 2, scriptText(0, 'boolean'))
            await vi.advanceTimersByTimeAsync(150)
            expect(geterrFileLists()).toHaveLength(1)

            rewriteScripts(names)
            checkForDrift()
            expect(changesSentTo(vtslsConn)).toHaveLength(4)
            await vi.advanceTimersByTimeAsync(300)
            inFlight.resolve({ body: null })
            await vi.runAllTimersAsync()

            // A request sent after the re-sync covers all three, including the two the
            // in-flight nudge was never about.
            expect(sortedGeterrLists().slice(1)).toContainEqual(names.map(filePathOf).sort())
        })

        it.each([0, 1, 2])('still covers the other re-synced scripts when re-synced script %i is closed', async (closedIndex) => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['closed-0.ts', 'closed-1.ts', 'closed-2.ts']
            await openScripts(names)
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            rewriteScripts(names)
            checkForDrift()
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri: uriOf(names[closedIndex]!) } })
            await vi.runAllTimersAsync()

            const stillOpen = names.filter((_, index) => index !== closedIndex).map(filePathOf)
            expect(geterrFileLists().some((files) => stillOpen.every((file) => files.includes(file)))).toBe(true)
        })

        it('sends nothing when every re-synced script is closed before the nudge fires', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['closed-0.ts', 'closed-1.ts']
            await openScripts(names)
            const bystander = writeDisk('bystander.ts', 'export const bystander = 1\n')
            open(bystander, 1, 'export const bystander = 1\n')
            await vi.runAllTimersAsync()
            clearSent()
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            rewriteScripts(names)
            checkForDrift()
            names.forEach((name) => upstream.triggerNotification('textDocument/didClose', { textDocument: { uri: uriOf(name) } }))
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([])
        })

        it('sends exactly one follow-up request for a script re-synced while the first request is in flight', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['during-0.ts', 'during-1.ts']
            await openScripts(names)
            const inFlight = createDeferred<unknown>()
            let geterrCalls = 0
            vtslsConn.sendRequest.mockImplementation((method: string, params?: unknown) => {
                if (method === 'workspace/executeCommand' && (params as { arguments: unknown[] }).arguments[0] === 'geterr') {
                    geterrCalls += 1
                    return geterrCalls === 1 ? inFlight.promise : Promise.resolve({ body: null })
                }
                return Promise.resolve(method === 'textDocument/references' ? [] : { body: null })
            })

            writeDisk(names[0]!, scriptText(0, 'string'))
            checkForDrift()
            await vi.advanceTimersByTimeAsync(150)
            expect(geterrFileLists()).toHaveLength(1)

            // tsserver may already be past this file in the request that is in flight.
            writeDisk(names[1]!, scriptText(1, 'string'))
            checkForDrift()
            expect(changesSentTo(vtslsConn)).toHaveLength(2)
            await vi.advanceTimersByTimeAsync(300)
            expect(geterrFileLists()).toHaveLength(1)

            inFlight.resolve({ body: null })
            await vi.runAllTimersAsync()

            expect(sortedGeterrLists()).toEqual([names.map(filePathOf).sort(), names.map(filePathOf).sort()])
        })

        it('does not count diagnostics published before the re-sync as fresh', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['earlier-0.ts', 'earlier-1.ts']
            await openScripts(names)
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            // vtsls has published for every open document, but for the old content.
            names.forEach((name) => vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri: uriOf(name), diagnostics: [] }))
            await vi.advanceTimersByTimeAsync(1_000)

            rewriteScripts(names)
            checkForDrift()
            await vi.runAllTimersAsync()

            expect(sortedGeterrLists()).toEqual([names.map(filePathOf).sort()])
        })

        it('sends nothing when the proxy shuts down while the nudge timer is pending', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['shutdown-0.ts', 'shutdown-1.ts']
            await openScripts(names)
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))

            rewriteScripts(names)
            checkForDrift()
            await upstream.triggerRequest('shutdown')
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([])
            expect(vi.getTimerCount()).toBe(0)
        })

        it('sends nothing when the proxy shuts down while the nudge waits for a busy vtsls', async () => {
            vi.useFakeTimers()
            await startProxy()
            const names = ['shutdown-0.ts', 'shutdown-1.ts']
            await openScripts(names)
            const slowRequest = createDeferred<unknown>()
            vtslsConn.sendRequest.mockImplementation((method: string) =>
                method === 'textDocument/implementation' ? slowRequest.promise : Promise.resolve(method === 'textDocument/references' ? [] : { body: null })
            )

            rewriteScripts(names)
            const pending = request(uriOf(names[0]!))
            // The nudge timer has fired and its task is waiting for vtsls to go idle.
            await vi.advanceTimersByTimeAsync(500)
            await upstream.triggerRequest('shutdown')

            // vtsls goes idle after the shutdown: the waiting task must not send now.
            slowRequest.resolve(null)
            await pending
            await vi.runAllTimersAsync()

            expect(geterrFileLists()).toEqual([])
            expect(vi.getTimerCount()).toBe(0)
        })

        it('invalidates workspace scan caches so files created since the last scan are found', async () => {
            await startProxy()
            const helper = (parameterType: string): string => `export function driftHelper(amount: ${parameterType}) {\n  return amount\n}\n`
            const uri = writeDisk('helper.ts', helper('number'))
            open(uri, 1, helper('number'))
            vtslsConn.sendRequest.mockImplementation(async (method: string) => (method === 'textDocument/references' ? [] : { body: null }))
            const referenceUris = async (): Promise<string[]> => {
                const result = await upstream.triggerRequest('textDocument/references', {
                    textDocument: { uri },
                    position: { line: 0, character: 16 },
                    context: { includeDeclaration: false }
                })
                return (result as Array<{ uri: string }>).map((location) => location.uri)
            }

            // vtsls finds nothing, so the proxy scans the workspace for the identifier:
            // nothing uses it, and the file listing is now cached.
            expect(await referenceUris()).toEqual([])

            // Outside the client: a new importer appears and the helper changes.
            writeDisk('consumer.ts', "import { driftHelper } from './helper'\n\nexport const consumed = driftHelper('value')\n")
            writeDisk('helper.ts', helper('boolean'))

            expect(await referenceUris()).toContain(uriOf('consumer.ts'))
        })
    })

    describe('diagnostics versions', () => {
        const original = '<template><div/></template>\n'
        const onDisk = '<template><span/></template>\n'

        async function openAndDrift(clientVersion: number): Promise<string> {
            await startProxy()
            const uri = writeDisk('Versions.vue', original)
            open(uri, clientVersion, original)
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [diagnostic('pre-drift vtsls')] })
            writeDisk('Versions.vue', onDisk)
            await request(uri)
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, clientVersion + 1, original, onDisk)])
            clearSent()
            return uri
        }

        it("stamps diagnostics for the re-synced content with the client's unchanged version", async () => {
            const uri = await openAndDrift(3)

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [diagnostic('vue_ls for disk content')] })
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [diagnostic('vtsls for disk content')] })

            expect(published()).toEqual([
                { uri, version: 3, diagnostics: [diagnostic('vue_ls for disk content')] },
                { uri, version: 3, diagnostics: [diagnostic('vue_ls for disk content'), diagnostic('vtsls for disk content')] }
            ])
        })

        it('drops a versioned vue_ls publish for the pre-drift content', async () => {
            const uri = await openAndDrift(3)

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 3, diagnostics: [diagnostic('vue_ls for stale content')] })

            expect(published()).toEqual([])
        })

        it('drops a versioned publish that is ahead of anything sent downstream', async () => {
            const uri = await openAndDrift(3)

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [diagnostic('impossible')] })

            expect(published()).toEqual([])
        })

        it('stamps a re-synced script document with the client version on an unversioned vtsls publish', async () => {
            await startProxy()
            const uri = writeDisk('versions.ts', 'export const a = 1\n')
            open(uri, 9, 'export const a = 1\n')
            writeDisk('versions.ts', 'export const a: string = 1\n')
            await request(uri)
            clearSent()

            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [diagnostic('type error on disk')] })

            expect(published()).toEqual([{ uri, version: 9, diagnostics: [diagnostic('type error on disk')] }])
        })

        it("sends the client's next change downstream with a strictly higher version and stamps its diagnostics with the client's new version", async () => {
            const uri = await openAndDrift(3)
            const edited = '<template><p/></template>\n'

            change(uri, 4, edited)

            // The re-sync used downstream version 4; the client's version 4 must not reuse it.
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 5, onDisk, edited)])
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 5, onDisk, edited)])
            expect(documentStore.get(uri)).toMatchObject({ content: edited, version: 4 })

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [diagnostic('vue_ls for the re-sync')] })
            expect(published()).toEqual([])

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [diagnostic('vue_ls for the edit')] })
            vtslsConn.triggerNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] })
            expect(published()).toEqual([
                { uri, version: 4, diagnostics: [diagnostic('vue_ls for the edit')] },
                { uri, version: 4, diagnostics: [diagnostic('vue_ls for the edit')] }
            ])

            clearSent()
            change(uri, 5, original)
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 6, edited, original)])
        })

        it("realigns with the client's numbering once the client's version passes the downstream version", async () => {
            const uri = await openAndDrift(3)

            change(uri, 10, original)

            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 10, onDisk, original)])
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 10, diagnostics: [] })
            expect(published()).toEqual([{ uri, version: 10, diagnostics: [] }])
        })

        it('keeps downstream versions increasing when the client re-sends didOpen for a drifted document', async () => {
            const uri = await openAndDrift(3)
            const reopened = '<template><p/></template>\n'

            open(uri, 3, reopened)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 5, onDisk, reopened)])
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 5, onDisk, reopened)])
            expect(methodsSentTo(vueLsConn)).not.toContain('textDocument/didOpen')

            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [] })
            expect(published()).toEqual([{ uri, version: 3, diagnostics: [] }])
        })

        it('keeps downstream versions above those of the closed document when it is opened again at a lower version', async () => {
            // Downstream versions 3 and 4 were used before the close; the new document's 3
            // and 4 would be mistaken for them.
            const uri = await openAndDrift(3)

            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })
            writeDisk('Versions.vue', original)
            const reopenParams = { textDocument: { uri, languageId: 'vue', version: 1, text: original } }
            upstream.triggerNotification('textDocument/didOpen', reopenParams)

            const downstreamOpen = { textDocument: { ...reopenParams.textDocument, version: 5 } }
            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', downstreamOpen)
            expect(vueLsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', downstreamOpen)
            expect(documentStore.get(uri)).toEqual({ content: original, version: 1, languageId: 'vue', downstreamVersion: 5 })

            clearSent()
            writeDisk('Versions.vue', onDisk)
            change(uri, 2, onDisk)
            await request(uri)

            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 6, original, onDisk)])
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 2, diagnostics: [] })
            expect(published()).toEqual([])
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 6, diagnostics: [] })
            expect(published()).toEqual([{ uri, version: 2, diagnostics: [] }])
        })

        it('does not take a late publish for the closed document as one for the document opened again', async () => {
            // Downstream version 6 was used for the re-synced content while the client was at 5.
            const uri = await openAndDrift(5)
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })
            // Claude Code does not reset its version counters: the re-open carries the previous version + 1.
            const reopenParams = { textDocument: { uri, languageId: 'vue', version: 6, text: onDisk } }
            clearSent()

            upstream.triggerNotification('textDocument/didOpen', reopenParams)
            // vue_ls computed this for the re-synced content before the close.
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 6, diagnostics: [diagnostic('for the closed document')] })

            expect(published()).toEqual([])
            // Opened downstream above every version used before the close.
            const downstreamOpen = { textDocument: { ...reopenParams.textDocument, version: 7 } }
            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', downstreamOpen)
            expect(vueLsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', downstreamOpen)
            expect(documentStore.get(uri)).toMatchObject({ content: onDisk, version: 6, downstreamVersion: 7 })

            // Its own diagnostics are reported under the client's version.
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 7, diagnostics: [diagnostic('for the re-opened document')] })
            expect(published()).toEqual([{ uri, version: 6, diagnostics: [diagnostic('for the re-opened document')] }])

            clearSent()
            const edited = '<template><p/></template>\n'
            writeDisk('Versions.vue', edited)
            change(uri, 7, edited)
            expect(changesSentTo(vueLsConn)).toEqual([fullChange(uri, 8, onDisk, edited)])
        })

        it('sends the client versions untouched when a closed re-synced document is opened again above every version used before', async () => {
            const uri = await openAndDrift(3)
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })
            const reopenParams = { textDocument: { uri, languageId: 'vue', version: 5, text: onDisk } }

            upstream.triggerNotification('textDocument/didOpen', reopenParams)

            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', reopenParams)
            expect(vueLsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', reopenParams)
            expect(documentStore.get(uri)).toEqual({ content: onDisk, version: 5, languageId: 'vue' })
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [diagnostic('for the closed document')] })
            vueLsConn.triggerNotification('textDocument/publishDiagnostics', { uri, version: 5, diagnostics: [] })
            expect(published()).toEqual([{ uri, version: 5, diagnostics: [] }])
        })

        it('rejects a pull-diagnostics request whose document is re-synced while it is in flight', async () => {
            await startProxy()
            const uri = writeDisk('pulled.ts', 'export const pulled = 1\n')
            open(uri, 1, 'export const pulled = 1\n')
            const pending = createDeferred<unknown>()
            vtslsConn.sendRequest.mockReturnValue(pending.promise)

            const pull = upstream.triggerRequest('textDocument/diagnostic', { textDocument: { uri } })
            writeDisk('pulled.ts', 'export const pulled: string = 1\n')
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: uriOf('unrelated.ts') } })
            pending.resolve({ body: [] })

            await expect(pull).rejects.toMatchObject({ code: -32801 })
        })
    })

    describe('crash-recovery replay', () => {
        async function flushRecovery(): Promise<void> {
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
            await Promise.resolve()
        }

        it('replays a drifted document with the downstream version and keeps versions increasing afterwards', async () => {
            const newVtsls = createMockConnection()
            const newVueLs = createMockConnection()
            await startProxy(CLAUDE_CODE, {
                spawnVtsls: () => newVtsls as unknown as MessageConnection,
                spawnVueLs: () => newVueLs as unknown as MessageConnection,
                delayMs: 0
            })
            const original = '<template><div/></template>\n'
            const onDisk = '<template><span/></template>\n'
            const uri = writeDisk('Replayed.vue', original)
            open(uri, 3, original)
            writeDisk('Replayed.vue', onDisk)
            await request(uri)

            vtslsConn.triggerClose()
            await flushRecovery()
            vueLsConn.triggerClose()
            await flushRecovery()

            const replayed = { textDocument: { uri, languageId: 'vue', version: 4, text: onDisk } }
            expect(newVtsls.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', replayed)
            expect(newVueLs.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', replayed)

            upstream.sendNotification.mockClear()
            newVueLs.triggerNotification('textDocument/publishDiagnostics', { uri, version: 4, diagnostics: [diagnostic('after replay')] })
            expect(published()).toEqual([{ uri, version: 3, diagnostics: [diagnostic('after replay')] }])

            const edited = '<template><p/></template>\n'
            change(uri, 4, edited)
            expect(changesSentTo(newVtsls)).toEqual([fullChange(uri, 5, onDisk, edited)])
            expect(changesSentTo(newVueLs)).toEqual([fullChange(uri, 5, onDisk, edited)])
        })
    })

    describe('a file caught in the middle of a write', () => {
        it('ignores a file that is momentarily empty and picks up the content written next', async () => {
            await startProxy()
            const before = 'export const written = 1\n'
            const after = 'export const written = 22\n'
            const uri = writeDisk('written.ts', before)
            open(uri, 3, before)
            await request(uri)
            clearSent()

            // An external writer truncates the file, and a request lands before it writes.
            writeDisk('written.ts', '')
            await request(uri)

            expect(methodsSentTo(vtslsConn)).toEqual([])
            expect(published()).toEqual([])
            expect(documentStore.get(uri)).toMatchObject({ content: before, version: 3 })

            writeDisk('written.ts', after)
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 4, before, after)])
            expect(documentStore.get(uri)).toMatchObject({ content: after, version: 3 })
        })

        it('does not accept a momentarily empty file on two requests in a row', async () => {
            await startProxy()
            const before = 'export const written = 1\n'
            const uri = writeDisk('written.ts', before)
            open(uri, 3, before)
            await request(uri)
            clearSent()

            writeDisk('written.ts', '')
            await request(uri)
            await request(uri)
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([])
            expect(documentStore.get(uri)?.content).toBe(before)
        })

        it('does not accept a momentarily empty file on the didSave that follows a didChange of another document', async () => {
            await startProxy()
            const before = 'export const written = 1\n'
            const after = 'export const written = 22\n'
            const uri = writeDisk('written.ts', before)
            const other = writeDisk('other.ts', 'export const other = 1\n')
            open(uri, 3, before)
            open(other, 1, 'export const other = 1\n')
            await request(uri)
            clearSent()

            // An external writer has truncated the file and not written yet when the
            // client edits another file: didChange and didSave arrive back to back and
            // each checks the other open documents.
            writeDisk('written.ts', '')
            writeDisk('other.ts', 'export const other = 2\n')
            change(other, 2, 'export const other = 2\n')
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: other } })

            expect(changesSentTo(vtslsConn).map((params) => params.textDocument.uri)).toEqual([other])
            expect(documentStore.get(uri)?.content).toBe(before)

            writeDisk('written.ts', after)
            await request(uri)
            expect(changesSentTo(vtslsConn).at(-1)).toEqual(fullChange(uri, 4, before, after))
        })

        it('accepts an empty file as the real content once it has stayed empty for the settle interval', async () => {
            vi.useFakeTimers()
            await startProxy()
            const before = 'export const emptied = 1\n'
            const uri = writeDisk('emptied.ts', before)
            open(uri, 3, before)
            await request(uri)
            clearSent()

            writeDisk('emptied.ts', '')
            await request(uri)
            vi.advanceTimersByTime(999)
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([])

            vi.advanceTimersByTime(1)
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 4, before, '')])
            expect(documentStore.get(uri)).toMatchObject({ content: '', version: 3 })

            await request(uri)
            expect(changesSentTo(vtslsConn)).toHaveLength(1)
        })

        it('starts the settle interval again when an empty file is touched', async () => {
            vi.useFakeTimers()
            await startProxy()
            const before = 'export const emptied = 1\n'
            const uri = writeDisk('emptied.ts', before)
            open(uri, 3, before)
            clearSent()

            writeDisk('emptied.ts', '')
            await request(uri)
            vi.advanceTimersByTime(1_000)
            touch('emptied.ts')
            await request(uri)
            vi.advanceTimersByTime(999)
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([])

            vi.advanceTimersByTime(1)
            await request(uri)
            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 4, before, '')])
        })

        it('verifies an empty file against an empty document without waiting', async () => {
            await startProxy()
            const uri = writeDisk('blank.ts', '')
            open(uri, 1, '')
            clearSent()

            await request(uri)
            await request(uri)

            expect(readsOf('blank.ts')).toBe(1)
            expect(changesSentTo(vtslsConn)).toEqual([])
        })
    })

    describe('text taken from disk', () => {
        it('re-syncs without the byte-order mark and keeps the line endings', async () => {
            await startProxy()
            const before = 'const a = 1\n'
            const uri = writeDisk('marked.ts', `\uFEFF${before}`)
            open(uri, 1, before)
            await request(uri)
            clearSent()

            writeDisk('marked.ts', '\uFEFFconst a = 2\r\nconst b = 3\r\n')
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, before, 'const a = 2\r\nconst b = 3\r\n')])
            expect(documentStore.get(uri)?.content).toBe('const a = 2\r\nconst b = 3\r\n')
        })

        it('re-syncs a UTF-16 file to its decoded text', async () => {
            await startProxy()
            const utf16 = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
            const uri = writeDisk('wide.ts', utf16('const wide = 1\n'))
            open(uri, 1, 'const wide = 1\n')
            clearSent()

            writeDisk('wide.ts', utf16('const wide = 22\n'))
            await request(uri)

            expect(changesSentTo(vtslsConn)).toEqual([fullChange(uri, 2, 'const wide = 1\n', 'const wide = 22\n')])
        })

        it.each([
            ['a UTF-16 file', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('export const opened = 1\n', 'utf16le')])],
            ['a UTF-8 file with a byte-order mark', Buffer.from('\uFEFFexport const opened = 1\n', 'utf8')]
        ])('opens %s from disk for a request with the same decoding', async (_label, bytes) => {
            await startProxy()
            const uri = writeDisk('opened.ts', bytes)

            await request(uri)
            await request(uri)

            expect(vtslsConn.sendNotification.mock.calls.filter(([method]) => method !== 'textDocument/didSave')).toEqual([
                ['textDocument/didOpen', { textDocument: { uri, languageId: 'typescript', version: 1, text: 'export const opened = 1\n' } }]
            ])
            expect(readsOf('opened.ts')).toBe(1)
        })
    })

    describe('more open documents than one check covers', () => {
        it('rotates through the documents so each one is eventually checked', async () => {
            await startProxy()
            const names = Array.from({ length: 60 }, (_, index) => `rotated-${index}.ts`)
            names.forEach((name, index) => open(writeDisk(name, `export const rotated = ${index}\n`), 1, `export const rotated = ${index}\n`))
            clearSent()

            names.forEach((name) => writeDisk(name, 'export const rotated = "rewritten"\n'))
            await request(uriOf(names[59]!))
            const firstPass = changesSentTo(vtslsConn).map((params) => params.textDocument.uri)
            expect(firstPass).toHaveLength(50)
            expect(firstPass[0]).toBe(uriOf(names[59]!))

            await request(uriOf(names[59]!))

            const resynced = changesSentTo(vtslsConn).map((params) => params.textDocument.uri)
            expect(resynced).toHaveLength(60)
            expect([...resynced].sort()).toEqual(names.map(uriOf).sort())
        })
    })

    describe('fairness with more open documents than one check covers', () => {
        // 99 documents with requests alternating between two of them starved one
        // document forever when the starting point was a position in the list.
        it.each([
            ['the first and the last document', 0, 98],
            ['the last and the first document', 98, 0],
            ['two documents in the middle', 49, 50]
        ])('checks every document within a few passes when requests alternate between %s', async (_label, firstIndex, secondIndex) => {
            await startProxy()
            const names = Array.from({ length: 99 }, (_, index) => `fair-${index}.ts`)
            names.forEach((name, index) => open(writeDisk(name, `export const fair = ${index}\n`), 1, `export const fair = ${index}\n`))
            clearSent()

            names.forEach((name) => writeDisk(name, 'export const fair = "rewritten"\n'))
            for (let pass = 0; pass < 4; pass += 1) {
                await request(uriOf(names[pass % 2 === 0 ? firstIndex : secondIndex]!))
            }

            const resynced = changesSentTo(vtslsConn).map((params) => params.textDocument.uri)
            expect(names.map(uriOf).filter((uri) => !resynced.includes(uri))).toEqual([])
            expect(resynced).toHaveLength(99)
        })
    })

    describe('client gate', () => {
        it.each([
            ['no clientInfo', null],
            ['another client', { name: 'Visual Studio Code', version: '1.99.0' }],
            ['a differently spelled name', { name: 'claude code', version: '2.1.311' }]
        ])('is off for %s', async (_label, clientInfo) => {
            await startProxy(clientInfo)
            const uri = writeDisk('buffer.ts', 'export const saved = 1\n')
            open(uri, 1, 'export const unsaved = 2\n')
            clearSent()

            await request(uri)
            change(uriOf('other.ts'), 1, 'export const other = 1\n')
            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri: uriOf('other.ts') } })

            expect(statsOf('buffer.ts')).toBe(0)
            expect(readsOf('buffer.ts')).toBe(0)
            expect(changesSentTo(vtslsConn)).toEqual([])
            expect(documentStore.get(uri)).toEqual({ content: 'export const unsaved = 2\n', version: 1, languageId: 'typescript' })
        })

        it('is off before the client has initialized', async () => {
            upstream = createMockConnection()
            vtslsConn = createMockConnection()
            vueLsConn = createMockConnection()
            documentStore = setupProxy(
                upstream as unknown as MessageConnection,
                vtslsConn as unknown as MessageConnection,
                vueLsConn as unknown as MessageConnection
            )
            const uri = writeDisk('early.ts', 'export const saved = 1\n')
            open(uri, 1, 'export const unsaved = 2\n')
            clearSent()

            await request(uri)

            expect(statsOf('early.ts')).toBe(0)
            expect(changesSentTo(vtslsConn)).toEqual([])
        })
    })
})
