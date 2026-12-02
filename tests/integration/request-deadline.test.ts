import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node'
import { LSPErrorCodes } from 'vscode-languageserver-protocol'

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

import { createMockConnection, type MockConnection } from './helpers/harness.js'
import { DOWNSTREAM_REQUEST_TIMEOUT_MS, REQUEST_DEADLINE_MS } from '@src/proxy-types.js'
import { isInternalProbeUri } from '@src/helpers/probes.js'

const { setupProxy } = await import('@src/proxy.js')

/**
 * Every scenario here runs on the production timeouts with fake timers: 15 s per
 * downstream request (5 s for the one-shot Vue stages), a 1 s restart delay, and the
 * 45 s request deadline. Without a deadline none of the per-method scenarios has
 * answered by 45 s: the shortest ones end at 47 s, the definition, hover and
 * prepareCallHierarchy ladders run past the client's 60 s timeout (62 to 84 s), and
 * incomingCalls runs for minutes. The stage-by-stage scenarios further down use a shorter
 * deadline to place it inside one particular stage.
 */

const HANG = new Promise<never>(() => {})

type Script = (method: string, params: unknown) => unknown

/** One child process generation: the original, then each replacement spawned by recovery. */
type Generation = { initialize?: 'hang'; on: Script }

const hangAll: Generation = { on: () => HANG }

function isBackgroundCommand(method: string, params: unknown): boolean {
    if (method !== 'workspace/executeCommand') {
        return false
    }
    const args = (params as { command?: string; arguments?: unknown[] }).arguments
    return Array.isArray(args) && (args[0] === 'geterr' || args[0] === '_vue:projectInfo')
}

function script(conn: MockConnection, generation: Generation): void {
    conn.sendRequest.mockImplementation((method: string, params: unknown) => {
        if (method === 'initialize') {
            return generation.initialize === 'hang' ? HANG : Promise.resolve({ capabilities: {} })
        }
        if (method === 'shutdown') {
            return Promise.resolve(null)
        }
        // Diagnostics nudges and warm-ups are not part of any client request.
        if (isBackgroundCommand(method, params)) {
            return Promise.resolve(null)
        }
        return Promise.resolve(generation.on(method, params))
    })
}

type Harness = {
    upstream: MockConnection
    vtsls: MockConnection[]
    vueLs: MockConnection[]
    /** Requests sent to any child generation on behalf of client requests. */
    foregroundRequests: () => Array<[string, unknown]>
}

const initParams = {
    rootUri: 'file:///workspace',
    workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
    capabilities: {}
}

/**
 * `replacements` are the generations recovery spawns, in order; the last one repeats.
 * The original children answer `null` to everything until a scenario arms them.
 */
async function start(replacements: { vtsls: Generation[]; vueLs?: Generation[] }, options: { requestDeadlineMs?: number } = {}): Promise<Harness> {
    const upstream = createMockConnection()
    const vtsls: MockConnection[] = []
    const vueLs: MockConnection[] = []

    const add = (list: MockConnection[], generation: Generation): MockConnection => {
        const conn = createMockConnection()
        script(conn, generation)
        list.push(conn)
        return conn
    }
    const spawn = (list: MockConnection[], generations: Generation[]): MockConnection =>
        // list[0] is the original, so the first replacement is generations[0].
        add(list, generations[Math.min(list.length - 1, generations.length - 1)]!)

    const quiet: Generation = { on: () => null }
    setupProxy(upstream as unknown as MessageConnection, add(vtsls, quiet) as unknown as MessageConnection, add(vueLs, quiet) as unknown as MessageConnection, {
        spawnVtsls: () => spawn(vtsls, replacements.vtsls) as unknown as MessageConnection,
        spawnVueLs: () => spawn(vueLs, replacements.vueLs ?? [hangAll]) as unknown as MessageConnection,
        ...options
    })
    await upstream.triggerRequest('initialize', initParams)

    return {
        upstream,
        vtsls,
        vueLs,
        foregroundRequests: () =>
            [...vtsls, ...vueLs]
                .flatMap((conn) => conn.sendRequest.mock.calls as Array<[string, unknown]>)
                .filter(([method, params]) => method !== 'initialize' && !isBackgroundCommand(method, params))
    }
}

/** Opens a document and lets the diagnostics nudges and warm-ups it schedules run out. */
async function openDocument(harness: Harness, uri: string, languageId: string, text: string): Promise<void> {
    harness.upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } })
    await vi.advanceTimersByTimeAsync(10_000)
}

/** Scripts the original children for the scenario, once setup traffic is done. */
function arm(harness: Harness, vtsls: Generation, vueLs: Generation = hangAll): void {
    script(harness.vtsls[0]!, vtsls)
    script(harness.vueLs[0]!, vueLs)
}

/** Every line the proxy logged, whatever the level. */
function loggedLines(): string[] {
    return [logger.error, logger.warn, logger.info, logger.debug].flatMap((log) => vi.mocked(log).mock.calls.map((call) => String(call[1])))
}

function documentsOpened(harness: Harness): number {
    return [...harness.vtsls, ...harness.vueLs].reduce((count, conn) => count + notifications(conn, 'textDocument/didOpen').length, 0)
}

/**
 * The request fails at `budgetMs` and not a millisecond earlier, and from then on
 * nothing is done for it. `restartsMayContinue` is for a deadline that falls inside a
 * restart: that restart is for the child's sake and runs on.
 */
async function expectDeadlineError(
    harness: Harness,
    method: string,
    request: Promise<unknown>,
    options: { budgetMs?: number; restartsMayContinue?: boolean } = {}
): Promise<void> {
    const budgetMs = options.budgetMs ?? REQUEST_DEADLINE_MS
    const outcome = vi.fn()
    request.then(
        (value) => outcome({ value }),
        (error: unknown) => outcome({ error })
    )

    await vi.advanceTimersByTimeAsync(budgetMs - 1)
    expect(outcome, 'the request must still be in progress just before the deadline').not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toHaveBeenCalledOnce()
    const { error } = outcome.mock.calls[0]![0] as { error?: unknown }
    expect(error).toBeInstanceOf(ResponseError)
    expect((error as ResponseError<unknown>).code).toBe(LSPErrorCodes.RequestFailed)
    expect((error as ResponseError<unknown>).message).toContain(method)
    expect((error as ResponseError<unknown>).message).toContain(`${budgetMs / 1000} s`)
    // The ladder itself ended there too, rather than sitting out a wait first.
    expect(loggedLines()).toContain(`${method} abandoned work stopped ${budgetMs}ms after the request started`)

    // Nothing more is asked of the child servers for an abandoned request: no further
    // ladder stage, no retry, no document opened for a lookup, and no restart on its behalf.
    const sentAtDeadline = harness.foregroundRequests().length
    const openedAtDeadline = documentsOpened(harness)
    const spawnedAtDeadline = harness.vtsls.length + harness.vueLs.length
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.foregroundRequests().length).toBe(sentAtDeadline)
    if (options.restartsMayContinue !== true) {
        expect(harness.vtsls.length + harness.vueLs.length).toBe(spawnedAtDeadline)
        expect(documentsOpened(harness)).toBe(openedAtDeadline)
    }

    // A stage that caught the deadline as an ordinary failure, and carried on to the
    // next one, would have logged it as that stage's error.
    expect(loggedLines().filter((line) => line.includes(`within ${budgetMs}ms`))).toEqual([])
}

const VUE_URI = 'file:///workspace/src/App.vue'
const VUE_TEXT = `<script setup lang="ts">\nimport { helper } from './helper'\nhelper()\n</script>\n`
const TS_URI = 'file:///workspace/src/main.ts'
const TS_TEXT = `import { helper } from './helper'\nhelper()\n`
/** On `helper` in the import clause of both documents. */
const VUE_IMPORT_POSITION = { line: 1, character: 10 }
const TS_IMPORT_POSITION = { line: 0, character: 10 }

function notifications(conn: MockConnection, method: string): unknown[] {
    return (conn.sendNotification.mock.calls as Array<[string, unknown]>).filter(([name]) => name === method).map(([, params]) => params)
}

describe('per-request deadline', () => {
    let tmpDir: string

    beforeEach(() => {
        vi.clearAllMocks()
        vi.useFakeTimers()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-deadline-'))
    })

    afterEach(() => {
        vi.useRealTimers()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('uses a deadline that leaves a margin before the client gives up at 60 s', () => {
        expect(REQUEST_DEADLINE_MS).toBe(45_000)
        expect(DOWNSTREAM_REQUEST_TIMEOUT_MS).toBe(15_000)
    })

    it('textDocument/definition (.vue): stops the ladder when both servers keep hanging', async () => {
        const harness = await start({ vtsls: [hangAll] })
        await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: VUE_IMPORT_POSITION })

        await expectDeadlineError(harness, 'textDocument/definition', request)
    })

    it('textDocument/definition (.ts): abandons the import fallbacks and still closes the probe document', async () => {
        // The first request answers empty; goToSourceDefinition then hangs through a
        // restart (15 s + 1 s + 15 s), and the probe is in flight when the deadline hits.
        const emptyThenHang: Generation = { on: (method, params) => (method === 'textDocument/definition' && isFor(params, TS_URI) ? [] : HANG) }
        const harness = await start({ vtsls: [hangAll] })
        await openDocument(harness, TS_URI, 'typescript', TS_TEXT)
        arm(harness, emptyThenHang)

        const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: TS_URI }, position: TS_IMPORT_POSITION })

        await expectDeadlineError(harness, 'textDocument/definition', request)

        const current = harness.vtsls[harness.vtsls.length - 1]!
        const probesOpened = notifications(current, 'textDocument/didOpen').filter((params) => isProbe(params))
        const probesClosed = notifications(current, 'textDocument/didClose').filter((params) => isProbe(params))
        expect(probesOpened).toHaveLength(1)
        expect(probesClosed).toHaveLength(1)
    })

    it('textDocument/implementation: does not wait out a slow restart and the retry after it', async () => {
        // 15 s timeout, a first replacement whose initialize never answers (1 s + 15 s),
        // a second one that starts (1 s) and hangs on the retry.
        const harness = await start({ vtsls: [{ initialize: 'hang', on: () => HANG }, hangAll] })
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/implementation', { textDocument: { uri: TS_URI }, position: { line: 1, character: 1 } })

        await expectDeadlineError(harness, 'textDocument/implementation', request)
    })

    it('textDocument/documentSymbol (.vue): does not wait out a slow vue_ls restart and the retry after it', async () => {
        const harness = await start({ vtsls: [hangAll], vueLs: [{ initialize: 'hang', on: () => HANG }, hangAll] })
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: VUE_URI } })

        await expectDeadlineError(harness, 'textDocument/documentSymbol', request)
    })

    it('textDocument/hover (.vue): stops inside the definition-backed fallback', async () => {
        // vtsls hangs on everything and vue_ls has nothing: hover (5 s), quickinfo (5 s),
        // then the definition ladder (5 s + 5 s) and its goToSourceDefinition stage, whose
        // retry after a restart (15 s + 1 s + 15 s) is in flight when the deadline hits.
        const harness = await start({ vtsls: [hangAll] })
        await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
        arm(harness, hangAll, { on: () => null })

        const request = harness.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: VUE_URI }, position: VUE_IMPORT_POSITION })

        await expectDeadlineError(harness, 'textDocument/hover', request)
    })

    it('textDocument/prepareCallHierarchy (.vue): stops after two stages each needed a restart, and closes the target it opened', async () => {
        // The target is not open on the servers: it is read from disk and opened for the lookup.
        const targetPath = path.join(tmpDir, 'helper.ts')
        fs.writeFileSync(targetPath, 'export function helper() {}\n')
        const targetUri = pathToFileURL(targetPath).href
        const targetRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 22 } }
        const symbols = [{ name: 'helper', kind: 12, range: targetRange, selectionRange: targetRange }]
        // Each generation answers what the previous one hung on, then hangs on the next
        // stage: definition (restart at 15 s), documentSymbol (restart at 31 s), and the
        // prepare on the target, which is in flight when the deadline hits.
        const prepareEmpty: Generation = { on: (method) => (method === 'textDocument/prepareCallHierarchy' ? [] : HANG) }
        const definitionAnswers: Generation = { on: (method) => (method === 'textDocument/definition' ? [{ uri: targetUri, range: targetRange }] : HANG) }
        const symbolsAnswer: Generation = { on: (method) => (method === 'textDocument/documentSymbol' ? symbols : HANG) }
        const harness = await start({ vtsls: [definitionAnswers, symbolsAnswer, hangAll] })
        await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
        arm(harness, prepareEmpty)

        const request = harness.upstream.triggerRequest('textDocument/prepareCallHierarchy', {
            textDocument: { uri: VUE_URI },
            position: { line: 2, character: 2 }
        })

        await expectDeadlineError(harness, 'textDocument/prepareCallHierarchy', request)

        const current = harness.vtsls[harness.vtsls.length - 1]!
        expect(notifications(current, 'textDocument/didOpen').filter((params) => isFor(params, targetUri))).toHaveLength(1)
        expect(notifications(current, 'textDocument/didClose').filter((params) => isFor(params, targetUri))).toHaveLength(1)
    })

    it('callHierarchy/incomingCalls: stops resolving reference locations one by one', async () => {
        const itemUri = 'file:///workspace/src/helper.ts'
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }
        const references = Array.from({ length: 8 }, (_, index) => ({ uri: `file:///workspace/src/caller${index}.ts`, range }))
        const generation: Generation = {
            on: (method) => {
                if (method === 'callHierarchy/incomingCalls') return []
                if (method === 'textDocument/references') return references
                return HANG
            }
        }
        const harness = await start({ vtsls: [generation] })
        arm(harness, generation)

        const request = harness.upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: { uri: itemUri, name: 'helper', kind: 12, range, selectionRange: range }
        })

        await expectDeadlineError(harness, 'callHierarchy/incomingCalls', request)
    })

    it('callHierarchy/incomingCalls: asks for the symbols of a file once, however many references it holds', async () => {
        const itemUri = 'file:///workspace/src/helper.ts'
        const range = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 6 } })
        const callerA = 'file:///workspace/src/callerA.ts'
        const callerB = 'file:///workspace/src/callerB.ts'
        const references = [0, 1, 2].flatMap((line) => [
            { uri: callerA, range: range(line) },
            { uri: callerB, range: range(line) }
        ])
        const generation: Generation = {
            on: (method, params) => {
                if (method === 'callHierarchy/incomingCalls') return []
                if (method === 'textDocument/references') return references
                if (method === 'textDocument/documentSymbol') {
                    const whole = { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } }
                    return [{ name: isFor(params, callerA) ? 'runA' : 'runB', kind: 12, range: whole, selectionRange: range(0) }]
                }
                return HANG
            }
        }
        const harness = await start({ vtsls: [generation] })
        arm(harness, generation)

        const result = (await harness.upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: { uri: itemUri, name: 'helper', kind: 12, range: range(0), selectionRange: range(0) }
        })) as Array<{ from: { name: string }; fromRanges: unknown[] }>

        expect(result.map((call) => [call.from.name, call.fromRanges.length])).toEqual([
            ['runA', 3],
            ['runB', 3]
        ])
        expect(harness.foregroundRequests().filter(([method]) => method === 'textDocument/documentSymbol')).toHaveLength(2)
    })

    it('callHierarchy/outgoingCalls (.vue): does not wait out a slow vue_ls restart for the symbol lookup', async () => {
        const text = `<script setup lang="ts">\nfunction run() {\n  helper()\n}\nfunction helper() {}\n</script>\n`
        const range = { start: { line: 1, character: 9 }, end: { line: 1, character: 12 } }
        const outgoingEmpty: Generation = { on: (method) => (method === 'callHierarchy/outgoingCalls' ? [] : HANG) }
        const harness = await start({ vtsls: [hangAll], vueLs: [{ initialize: 'hang', on: () => HANG }, hangAll] })
        await openDocument(harness, VUE_URI, 'vue', text)
        arm(harness, outgoingEmpty)

        const request = harness.upstream.triggerRequest('callHierarchy/outgoingCalls', {
            item: { uri: VUE_URI, name: 'run', kind: 12, range, selectionRange: range }
        })

        await expectDeadlineError(harness, 'callHierarchy/outgoingCalls', request)
    })

    it('textDocument/diagnostic: fails instead of reporting no diagnostics when the commands never answer', async () => {
        const harness = await start({ vtsls: [{ initialize: 'hang', on: () => HANG }, hangAll] })
        await openDocument(harness, TS_URI, 'typescript', TS_TEXT)
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/diagnostic', { textDocument: { uri: TS_URI } })

        await expectDeadlineError(harness, 'textDocument/diagnostic', request)
    })

    it('textDocument/documentSymbol (.vue): fails at the deadline when it falls inside the restart the request asked for', async () => {
        // No replacement ever starts: the request times out at 15 s and the restart is
        // still trying (1 s + 15 s per attempt) when the deadline passes.
        const neverStarts: Generation = { initialize: 'hang', on: () => HANG }
        const harness = await start({ vtsls: [hangAll], vueLs: [neverStarts] })
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/documentSymbol', { textDocument: { uri: VUE_URI } })

        await expectDeadlineError(harness, 'textDocument/documentSymbol', request, { restartsMayContinue: true })
    })

    describe('a deadline inside one particular stage', () => {
        const SCRIPT_POSITION = { line: 2, character: 2 }
        const definitionsSent = (harness: Harness): number => harness.foregroundRequests().filter(([method]) => method === 'textDocument/definition').length

        it('textDocument/definition (.vue): during the wait before the retry, which is then never sent', async () => {
            const harness = await start({ vtsls: [hangAll] }, { requestDeadlineMs: 500 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, { on: (method) => (method === 'textDocument/definition' ? [] : HANG) }, { on: () => null })
            const timersBefore = vi.getTimerCount()

            const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })
            const settled = request.catch(() => {})
            await vi.advanceTimersByTimeAsync(500)
            await settled

            // The 1 s wait ended with the deadline instead of running out.
            expect(vi.getTimerCount()).toBe(timersBefore)
            await vi.advanceTimersByTimeAsync(60_000)
            // One to vtsls and one to vue_ls before the wait; no retry after it.
            expect(definitionsSent(harness)).toBe(2)
            expect(loggedLines().filter((line) => line.includes('within 500ms'))).toEqual([])
        })

        it('textDocument/definition (.vue): during the retry', async () => {
            let definitions = 0
            const emptyThenHang: Generation = { on: (method) => (method === 'textDocument/definition' && definitions++ === 0 ? [] : HANG) }
            const harness = await start({ vtsls: [hangAll] }, { requestDeadlineMs: 3000 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, emptyThenHang, { on: () => null })

            const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })

            await expectDeadlineError(harness, 'textDocument/definition', request, { budgetMs: 3000 })
            expect(definitionsSent(harness)).toBe(3)
        })

        it('textDocument/definition (.vue): during the request at the normalized template position', async () => {
            const text = `<template>\n  <div>{{ user.name }}</div>\n</template>\n<script setup lang="ts">\nconst user = { name: 'a' }\n</script>\n`
            const onUser = { line: 1, character: 10 }
            const emptyAtRequestPosition: Generation = {
                on: (method, params) =>
                    method === 'textDocument/definition' && (params as { position: { character: number } }).position.character === onUser.character ? [] : HANG
            }
            const harness = await start({ vtsls: [hangAll] }, { requestDeadlineMs: 2000 })
            await openDocument(harness, VUE_URI, 'vue', text)
            arm(harness, emptyAtRequestPosition, { on: () => null })

            const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: onUser })

            await expectDeadlineError(harness, 'textDocument/definition', request, { budgetMs: 2000 })
            expect(definitionsSent(harness)).toBe(2)
        })

        it('textDocument/definition (.vue): during the restart it waits for after the first attempt timed out', async () => {
            // The attempt times out at 5 s, vue_ls has nothing, and the first
            // replacement vtsls does not start until 22 s.
            const harness = await start({ vtsls: [{ initialize: 'hang', on: () => HANG }, hangAll] }, { requestDeadlineMs: 10_000 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, hangAll, { on: () => null })

            const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })

            await expectDeadlineError(harness, 'textDocument/definition', request, { budgetMs: 10_000, restartsMayContinue: true })
            expect(definitionsSent(harness)).toBe(2)
        })

        it('textDocument/definition (.vue): during the restart it waits for after the retry timed out', async () => {
            let definitions = 0
            const emptyThenHang: Generation = { on: (method) => (method === 'textDocument/definition' && definitions++ === 0 ? [] : HANG) }
            const harness = await start({ vtsls: [{ initialize: 'hang', on: () => HANG }, hangAll] }, { requestDeadlineMs: 10_000 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, emptyThenHang, { on: () => null })

            const request = harness.upstream.triggerRequest('textDocument/definition', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })

            await expectDeadlineError(harness, 'textDocument/definition', request, { budgetMs: 10_000, restartsMayContinue: true })
            // vtsls, vue_ls, the vtsls retry at 1 s, and vue_ls again after it timed out.
            expect(definitionsSent(harness)).toBe(4)
        })

        it('textDocument/hover (.vue): during the wait before the loading retry, which is then never sent', async () => {
            const loading = { contents: { kind: 'markdown', value: '(loading...) const helper' } }
            const harness = await start({ vtsls: [hangAll] }, { requestDeadlineMs: 100 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, { on: (method) => (method === 'textDocument/hover' ? loading : HANG) }, { on: () => null })
            const timersBefore = vi.getTimerCount()

            const request = harness.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })
            const settled = request.catch(() => {})
            await vi.advanceTimersByTimeAsync(100)
            await settled

            expect(vi.getTimerCount()).toBe(timersBefore)
            await vi.advanceTimersByTimeAsync(60_000)
            expect(harness.foregroundRequests().filter(([method]) => method === 'textDocument/hover')).toHaveLength(1)
            expect(loggedLines().filter((line) => line.includes('within 100ms'))).toEqual([])
        })

        it('textDocument/hover (.vue): during the quick-info fallback', async () => {
            // hover times out on vtsls (5 s), vue_ls has nothing, and quick info is sent
            // once vtsls has restarted (6 s); it is in flight at 7 s.
            const harness = await start({ vtsls: [hangAll] }, { requestDeadlineMs: 7000 })
            await openDocument(harness, VUE_URI, 'vue', VUE_TEXT)
            arm(harness, hangAll, { on: () => null })

            const request = harness.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: VUE_URI }, position: SCRIPT_POSITION })

            await expectDeadlineError(harness, 'textDocument/hover', request, { budgetMs: 7000 })
            const quickInfo = harness.foregroundRequests().filter(([, params]) => JSON.stringify(params).includes('_vue:quickinfo'))
            expect(quickInfo).toHaveLength(1)
        })
    })

    it('cancels the child request in flight when the deadline passes', async () => {
        const harness = await start({ vtsls: [{ initialize: 'hang', on: () => HANG }, hangAll] })
        arm(harness, hangAll)
        const params = { textDocument: { uri: TS_URI }, position: { line: 1, character: 1 } }

        const request = harness.upstream.triggerRequest('textDocument/implementation', params)
        await expectDeadlineError(harness, 'textDocument/implementation', request)

        // The first attempt timed out on the original child; the retry was in flight on
        // the second replacement when the client request was given up.
        expect(harness.vtsls[0]!.cancelledRequests).toEqual([['textDocument/implementation', params]])
        expect(harness.vtsls[2]!.cancelledRequests).toEqual([['textDocument/implementation', params]])
    })

    it('cancels a stage it stops waiting for, so the child is free for the next one', async () => {
        const harness = await start({ vtsls: [hangAll] })
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('workspace/symbol', { query: 'helper' })
        await vi.advanceTimersByTimeAsync(5000)

        // No workspace on disk to scan, so the local fallback answers empty.
        await expect(request).resolves.toEqual([])
        expect(harness.vtsls[0]!.cancelledRequests).toEqual([['workspace/symbol', { query: 'helper' }]])
        expect(harness.vtsls).toHaveLength(1)
    })

    it('does not cancel a request the child answered', async () => {
        const harness = await start({ vtsls: [hangAll] })

        await harness.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: TS_URI }, position: { line: 1, character: 1 } })
        await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS * 2)

        expect(harness.vtsls[0]!.cancelledRequests).toEqual([])
    })

    it('still answers a request that needed one restart', async () => {
        const answer = [{ uri: 'file:///workspace/src/impl.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
        const harness = await start({ vtsls: [{ on: (method) => (method === 'textDocument/implementation' ? answer : HANG) }] })
        arm(harness, hangAll)

        const request = harness.upstream.triggerRequest('textDocument/implementation', { textDocument: { uri: TS_URI }, position: { line: 1, character: 1 } })
        await vi.advanceTimersByTimeAsync(DOWNSTREAM_REQUEST_TIMEOUT_MS + 1000)

        await expect(request).resolves.toEqual(answer)
    })

    it('leaves no deadline timer behind once a request is answered', async () => {
        const harness = await start({ vtsls: [hangAll] })
        const timersBefore = vi.getTimerCount()

        await expect(
            harness.upstream.triggerRequest('textDocument/hover', { textDocument: { uri: TS_URI }, position: { line: 1, character: 1 } })
        ).resolves.toBeNull()

        expect(vi.getTimerCount()).toBe(timersBefore)
    })
})

function isFor(params: unknown, uri: string): boolean {
    return (params as { textDocument?: { uri?: string } }).textDocument?.uri === uri
}

function isProbe(params: unknown): boolean {
    return isInternalProbeUri((params as { textDocument?: { uri?: string } }).textDocument?.uri ?? '')
}
