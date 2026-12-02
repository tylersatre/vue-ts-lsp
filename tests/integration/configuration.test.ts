import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TextDocumentSyncKind } from 'vscode-languageserver-protocol'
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
import { initGitRepository, isolateGitConfig, writeWorkspaceFile, type GitConfigIsolation } from '../helpers/git-workspace.js'

const { setupProxy } = await import('@src/proxy.js')

describe('workspace/configuration handling', () => {
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection

    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }

    beforeEach(() => {
        vi.clearAllMocks()
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()
    })

    it('responds to workspace/configuration from vtsls with plugin settings', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{ section: '' }]
        })

        expect(result).toEqual([
            expect.objectContaining({
                vtsls: expect.objectContaining({
                    tsserver: expect.objectContaining({
                        globalPlugins: expect.arrayContaining([expect.objectContaining({ name: '@vue/typescript-plugin' })])
                    })
                })
            })
        ])
    })

    it('responds to workspace/configuration with empty section returning full settings', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{}]
        })

        const arr = result as Array<Record<string, unknown>>
        expect(arr).toHaveLength(1)
        expect(arr[0]).toHaveProperty('vtsls')
    })

    it("leaves vtsls.typescript.globalTsdk out when the proxy's TypeScript has no tsserver.js", async () => {
        // The mocked resolver above points at a directory without a tsserver.js.
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = (await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{}, { section: 'vtsls.typescript.globalTsdk' }]
        })) as [{ vtsls: Record<string, unknown> }, unknown]

        expect(result[0].vtsls).not.toHaveProperty('typescript')
        expect(result[0].vtsls['autoUseWorkspaceTsdk']).toBe(true)
        expect(result[1]).toBeNull()
    })

    it('responds to workspace/configuration from vue_ls with vue settings', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vueLsConn.triggerRequest('workspace/configuration', {
            items: [{ section: '' }]
        })

        expect(result).toEqual([
            expect.objectContaining({
                vue: expect.objectContaining({ hybridMode: true })
            })
        ])
    })

    it('resolves dot-path sections for workspace/configuration', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{ section: 'vtsls.tsserver.globalPlugins' }]
        })

        const arr = result as Array<unknown>
        expect(arr).toHaveLength(1)
        expect(arr[0]).toEqual(expect.arrayContaining([expect.objectContaining({ name: '@vue/typescript-plugin' })]))
    })

    it('returns null for unknown section paths', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{ section: 'nonexistent.path' }]
        })

        expect(result).toEqual([null])
    })

    it('logs workspace/configuration requests at debug level', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{ section: '' }]
        })

        expect(logger.debug).toHaveBeenCalledWith('proxy', expect.stringContaining('workspace/configuration from vtsls'))
    })

    it('injects workspace.configuration capability into vtsls init params', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const [, params] = vtslsConn.sendRequest.mock.calls[0] as [string, Record<string, unknown>]
        const caps = params['capabilities'] as Record<string, unknown>
        const workspace = caps['workspace'] as Record<string, unknown>
        expect(workspace['configuration']).toBe(true)
    })

    it('injects workspace.configuration capability into vue_ls init params', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const [, params] = vueLsConn.sendRequest.mock.calls[0] as [string, Record<string, unknown>]
        const caps = params['capabilities'] as Record<string, unknown>
        const workspace = caps['workspace'] as Record<string, unknown>
        expect(workspace['configuration']).toBe(true)
    })

    it('configures vtsls during initialize and Vue after initialized', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)
        upstream.triggerNotification('initialized', {})

        expect(vtslsConn.sendNotification).toHaveBeenCalledWith(
            'workspace/didChangeConfiguration',
            expect.objectContaining({
                settings: expect.objectContaining({
                    vtsls: expect.anything()
                })
            })
        )
        expect(vueLsConn.sendNotification).toHaveBeenCalledWith(
            'workspace/didChangeConfiguration',
            expect.objectContaining({
                settings: expect.objectContaining({
                    vue: expect.objectContaining({ hybridMode: true })
                })
            })
        )
    })

    it('re-registers workspace/configuration handler after vtsls crash recovery', async () => {
        const newVtsls = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: () => newVtsls as unknown as MessageConnection,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        await new Promise<void>((r) => setTimeout(r, 0))
        await Promise.resolve()

        const result = await newVtsls.triggerRequest('workspace/configuration', {
            items: [{ section: '' }]
        })

        expect(result).toEqual([
            expect.objectContaining({
                vtsls: expect.objectContaining({
                    tsserver: expect.anything()
                })
            })
        ])
    })

    it('sends workspace/didChangeConfiguration to vtsls after crash recovery', async () => {
        const newVtsls = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: () => newVtsls as unknown as MessageConnection,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)

        vtslsConn.triggerClose()
        await new Promise<void>((r) => setTimeout(r, 0))
        await Promise.resolve()

        expect(newVtsls.sendNotification).toHaveBeenCalledWith(
            'workspace/didChangeConfiguration',
            expect.objectContaining({
                settings: expect.objectContaining({
                    vtsls: expect.anything()
                })
            })
        )
    })

    it('sends workspace/didChangeConfiguration to vue_ls after crash recovery', async () => {
        const newVueLs = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVueLs: () => newVueLs as unknown as MessageConnection,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', initParams)

        vueLsConn.triggerClose()
        await new Promise<void>((r) => setTimeout(r, 0))
        await Promise.resolve()

        expect(newVueLs.sendNotification).toHaveBeenCalledWith(
            'workspace/didChangeConfiguration',
            expect.objectContaining({
                settings: expect.objectContaining({
                    vue: expect.objectContaining({ hybridMode: true })
                })
            })
        )
    })

    it('includes typescript settings in vtsls workspace/configuration response', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)

        const result = await vtslsConn.triggerRequest('workspace/configuration', {
            items: [{ section: 'typescript' }]
        })

        const arr = result as Array<Record<string, unknown>>
        expect(arr).toHaveLength(1)
        expect(arr[0]).toEqual(
            expect.objectContaining({
                tsserver: expect.objectContaining({
                    maxTsServerMemory: 8192,
                    log: 'off'
                })
            })
        )
    })
})

// Claude Code sends its working directory as the root, and that follows `cd`. A root below
// the project's tsconfig.json made tsserver (projectRootPath) miss it: `paths` aliases in
// .vue files stopped resolving.
describe('workspace root below the top of a git work tree', () => {
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection
    let gitConfig: GitConfigIsolation
    let top: string
    let sub: string

    beforeEach(() => {
        vi.clearAllMocks()
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()
        gitConfig = isolateGitConfig()
        top = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-widen-'))), 'repo')
        sub = path.join(top, 'ezfeesheet', 'js')
        writeWorkspaceFile(top, 'tsconfig.json', '{"compilerOptions":{"paths":{"App/*":["./ezfeesheet/js/*"]}}}')
        writeWorkspaceFile(top, 'ezfeesheet/js/main.ts', '')
        writeWorkspaceFile(top, 'node_modules/typescript/lib/tsserver.js', '')
        writeWorkspaceFile(top, '.claude/vue-ts-lsp.json', '{"logLevel":"debug"}')
        initGitRepository(top)
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(path.dirname(top), { recursive: true, force: true })
    })

    const subParams = () => ({
        rootUri: pathToFileURL(sub).href,
        workspaceFolders: [{ uri: pathToFileURL(sub).href, name: 'js' }],
        capabilities: {}
    })

    function initializeParamsSentTo(conn: MockConnection): Record<string, unknown> {
        const call = conn.sendRequest.mock.calls.find(([method]) => method === 'initialize') as [string, Record<string, unknown>] | undefined
        expect(call).toBeDefined()
        return call![1]
    }

    it('starts both children at the top of the work tree', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', subParams())

        const expected = { rootUri: pathToFileURL(top).href, workspaceFolders: [{ uri: pathToFileURL(top).href, name: 'repo' }] }
        expect(initializeParamsSentTo(vtslsConn)).toMatchObject(expected)
        expect(initializeParamsSentTo(vueLsConn)).toMatchObject(expected)
        expect(logger.info).toHaveBeenCalledWith('proxy', expect.stringContaining(`workspace root ${sub} widened to its git work tree ${top}`))
    })

    it('pins vtsls to the TypeScript nearest the client root in every settings path', async () => {
        const tsdk = path.join(top, 'node_modules', 'typescript', 'lib')
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', subParams())

        const init = initializeParamsSentTo(vtslsConn) as { initializationOptions: { settings: { typescript: { tsdk?: string } } } }
        expect(init.initializationOptions.settings.typescript.tsdk).toBe(tsdk)
        expect(vtslsConn.sendNotification).toHaveBeenCalledWith(
            'workspace/didChangeConfiguration',
            expect.objectContaining({ settings: expect.objectContaining({ typescript: expect.objectContaining({ tsdk }) }) })
        )
        const result = (await vtslsConn.triggerRequest('workspace/configuration', { items: [{ section: 'typescript.tsdk' }] })) as unknown[]
        expect(result).toEqual([tsdk])
    })

    it('keeps the pinned TypeScript for a recovered vtsls', async () => {
        const tsdk = path.join(top, 'node_modules', 'typescript', 'lib')
        const newVtsls = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection, {
            spawnVtsls: () => newVtsls as unknown as MessageConnection,
            delayMs: 0
        })
        await upstream.triggerRequest('initialize', subParams())

        vtslsConn.triggerClose()
        await new Promise<void>((r) => setTimeout(r, 0))
        await Promise.resolve()

        const init = initializeParamsSentTo(newVtsls) as { rootUri: string; initializationOptions: { settings: { typescript: { tsdk?: string } } } }
        expect(init.rootUri).toBe(pathToFileURL(top).href)
        expect(init.initializationOptions.settings.typescript.tsdk).toBe(tsdk)
    })

    it('reads .claude/vue-ts-lsp.json from the top of the work tree', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', subParams())

        expect(logger.setLogLevel).toHaveBeenCalledWith('debug')
    })

    it("prefers a .claude/vue-ts-lsp.json in the client's own root", async () => {
        writeWorkspaceFile(sub, '.claude/vue-ts-lsp.json', '{"logLevel":"warn"}')
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', subParams())

        expect(logger.setLogLevel).toHaveBeenCalledWith('warn')
        expect(logger.setLogLevel).not.toHaveBeenCalledWith('debug')
    })

    it('sends no typescript.tsdk when the root is already the top', async () => {
        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', {
            rootUri: pathToFileURL(top).href,
            workspaceFolders: [{ uri: pathToFileURL(top).href, name: 'repo' }],
            capabilities: {}
        })

        const init = initializeParamsSentTo(vtslsConn) as { rootUri: string; initializationOptions: { settings: { typescript: Record<string, unknown> } } }
        expect(init.rootUri).toBe(pathToFileURL(top).href)
        expect(init.initializationOptions.settings.typescript).not.toHaveProperty('tsdk')
    })
})
