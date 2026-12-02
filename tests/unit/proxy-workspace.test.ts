import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn()
}))

import { createProxyContext, type ProxyContext } from '@src/proxy-context.js'
const {
    WorkspaceScanSlice,
    listWorkspaceSourceFilesSliced,
    getDocumentText,
    invalidateWorkspaceCachesForUri,
    applyWorkspaceConfigFromInitParams,
    applyPathPattern,
    resolveFileCandidate,
    loadPathAliasConfigs,
    resolveWorkspaceModuleSpecifier,
    widenInitParamsToGitWorkTree
} = await import('@src/proxy-workspace.js')
import { initGitRepository, isolateGitConfig, type GitConfigIsolation } from '../helpers/git-workspace.js'
const { setupDocumentLifecycleHandlers } = await import('@src/proxy-handlers.js')

type MockConnection = {
    sendRequest: ReturnType<typeof vi.fn>
    sendNotification: ReturnType<typeof vi.fn>
    onRequest: ReturnType<typeof vi.fn>
    onNotification: ReturnType<typeof vi.fn>
    onClose: ReturnType<typeof vi.fn>
    listen: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    triggerNotification: (method: string, params?: unknown) => void
}

function createMockConnection(): MockConnection {
    const notificationHandlers = new Map<string, (params: unknown) => void>()
    return {
        sendRequest: vi.fn().mockResolvedValue({ capabilities: {} }),
        sendNotification: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn((method: string, handler: (params: unknown) => void) => {
            notificationHandlers.set(method, handler)
        }),
        onClose: vi.fn(),
        listen: vi.fn(),
        dispose: vi.fn(),
        triggerNotification: (method: string, params?: unknown) => notificationHandlers.get(method)?.(params)
    }
}

describe('workspace scan caching', () => {
    let workDir: string
    let ctx: ProxyContext
    let upstream: MockConnection

    function createCtx(): ProxyContext {
        upstream = createMockConnection()
        const context = createProxyContext(
            upstream as unknown as MessageConnection,
            createMockConnection() as unknown as MessageConnection,
            createMockConnection() as unknown as MessageConnection
        )
        context.savedInitParams = {
            processId: null,
            rootUri: pathToFileURL(workDir).href,
            workspaceFolders: [{ uri: pathToFileURL(workDir).href, name: 'workspace' }],
            capabilities: {}
        }
        return context
    }

    function listWorkspaceSourceFiles(context: ProxyContext, rootPath: string): Promise<string[]> {
        return listWorkspaceSourceFilesSliced(context, rootPath, new WorkspaceScanSlice())
    }

    beforeEach(() => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-workspace-cache-'))
        fs.writeFileSync(path.join(workDir, 'target.ts'), 'export const target = 1;\n')
        fs.writeFileSync(path.join(workDir, 'importer.ts'), "import { target } from './target';\nexport const use = target;\n")
        ctx = createCtx()
    })

    afterEach(() => {
        fs.rmSync(workDir, { recursive: true, force: true })
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    describe('listWorkspaceSourceFilesSliced', () => {
        it('lists source files in the workspace', async () => {
            const files = await listWorkspaceSourceFiles(ctx, workDir)
            expect(files.map((f) => path.basename(f)).sort()).toEqual(['importer.ts', 'target.ts'])
        })

        it('caches the directory walk across repeated calls', async () => {
            const readdirSpy = vi.spyOn(fs, 'readdirSync')
            const first = await listWorkspaceSourceFiles(ctx, workDir)
            const callsAfterFirst = readdirSpy.mock.calls.length
            const second = await listWorkspaceSourceFiles(ctx, workDir)
            expect(second).toEqual(first)
            expect(readdirSpy.mock.calls.length).toBe(callsAfterFirst)
        })

        it('re-walks after the cache TTL expires', async () => {
            // Fakes the clock only, so the walk's checkpoints keep yielding to the real event loop.
            vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
            await listWorkspaceSourceFiles(ctx, workDir)
            fs.writeFileSync(path.join(workDir, 'late.ts'), 'export const late = 1;\n')

            vi.setSystemTime(Date.now() + 60_000)

            const files = await listWorkspaceSourceFiles(ctx, workDir)
            expect(files.map((f) => path.basename(f))).toContain('late.ts')
        })
    })

    describe('getDocumentText', () => {
        it('prefers the document store over disk', () => {
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            ctx.documentStore.open(uri, 'typescript', 2, 'export const fromStore = true;')
            expect(getDocumentText(ctx, uri)).toBe('export const fromStore = true;')
        })

        it('caches disk reads across repeated calls', () => {
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            const readSpy = vi.spyOn(fs, 'readFileSync')
            getDocumentText(ctx, uri)
            const callsAfterFirst = readSpy.mock.calls.length
            expect(getDocumentText(ctx, uri)).toBe('export const target = 1;\n')
            expect(readSpy.mock.calls.length).toBe(callsAfterFirst)
        })

        it('re-reads from disk after per-URI invalidation', () => {
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            expect(getDocumentText(ctx, uri)).toBe('export const target = 1;\n')

            fs.writeFileSync(path.join(workDir, 'target.ts'), 'export const target = 2;\n')
            invalidateWorkspaceCachesForUri(ctx, uri)

            expect(getDocumentText(ctx, uri)).toBe('export const target = 2;\n')
        })

        it('reads an unsaved edit made through an equivalent local file URI', () => {
            setupDocumentLifecycleHandlers(ctx)
            const importerUri = pathToFileURL(path.join(workDir, 'importer.ts')).href
            const aliasUri = importerUri.replace('file:///', 'file://localhost/')
            expect(getDocumentText(ctx, importerUri)).toContain("from './target'")

            upstream.triggerNotification('textDocument/didChange', {
                textDocument: { uri: aliasUri, version: 2 },
                contentChanges: [{ text: 'export const use = 1;\n' }]
            })

            expect(getDocumentText(ctx, importerUri)).toBe('export const use = 1;\n')
        })
    })

    describe('document lifecycle invalidation wiring', () => {
        it('didChange invalidates the changed document text', () => {
            setupDocumentLifecycleHandlers(ctx)
            const uri = pathToFileURL(path.join(workDir, 'importer.ts')).href
            getDocumentText(ctx, uri)
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(true)

            upstream.triggerNotification('textDocument/didChange', {
                textDocument: { uri, version: 2 },
                contentChanges: [{ text: 'export const use = 1;\n' }]
            })

            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(false)
        })

        it('didOpen invalidates the workspace file list', async () => {
            setupDocumentLifecycleHandlers(ctx)
            await listWorkspaceSourceFiles(ctx, workDir)
            expect(ctx.workspaceScanCache.fileLists.size).toBeGreaterThan(0)

            const newFilePath = path.join(workDir, 'brand-new.ts')
            fs.writeFileSync(newFilePath, 'export const brandNew = 1;\n')
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: { uri: pathToFileURL(newFilePath).href, languageId: 'typescript', version: 1, text: 'export const brandNew = 1;\n' }
            })

            expect((await listWorkspaceSourceFiles(ctx, workDir)).map((f) => path.basename(f))).toContain('brand-new.ts')
        })

        it('didChange makes a file created on disk without a didOpen visible to scans', async () => {
            // Agents write new files with no didOpen; the next edit event must not
            // leave scans running against a stale directory listing for the TTL.
            setupDocumentLifecycleHandlers(ctx)
            const editedUri = pathToFileURL(path.join(workDir, 'importer.ts')).href
            await listWorkspaceSourceFiles(ctx, workDir)

            fs.writeFileSync(path.join(workDir, 'agent-created.ts'), 'export const created = 1;\n')
            upstream.triggerNotification('textDocument/didChange', {
                textDocument: { uri: editedUri, version: 2 },
                contentChanges: [{ text: "import { target } from './target';\nexport const use = target;\n" }]
            })

            expect((await listWorkspaceSourceFiles(ctx, workDir)).map((f) => path.basename(f))).toContain('agent-created.ts')
        })

        it('bounds the disk-text cache and drops expired entries on invalidation', () => {
            vi.useFakeTimers({ now: Date.now() })
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            getDocumentText(ctx, uri)
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(true)

            // Entries past the TTL are swept when any lifecycle invalidation runs, so
            // an idle session doesn't retain the whole workspace's text forever.
            vi.advanceTimersByTime(60_000)
            invalidateWorkspaceCachesForUri(ctx, 'file:///unrelated.ts')
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(false)
        })

        it('lifecycle invalidation drops the identifier index for the edited document', async () => {
            const { getIdentifierIndex } = await import('@src/helpers/references.js')
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            const first = getIdentifierIndex(uri, 'export const target = 1;\n')
            expect(getIdentifierIndex(uri, 'export const target = 1;\n')).toBe(first)

            invalidateWorkspaceCachesForUri(ctx, uri)

            expect(getIdentifierIndex(uri, 'export const target = 1;\n')).not.toBe(first)
        })

        it('didSave and didClose invalidate the saved document text', () => {
            setupDocumentLifecycleHandlers(ctx)
            const uri = pathToFileURL(path.join(workDir, 'target.ts')).href
            getDocumentText(ctx, uri)
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(true)

            upstream.triggerNotification('textDocument/didSave', { textDocument: { uri } })
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(false)

            getDocumentText(ctx, uri)
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(true)
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri } })
            expect(ctx.workspaceScanCache.fileTexts.has(uri)).toBe(false)
        })
    })

    describe('workspace config reload', () => {
        it('clears scan caches and the path-alias cache', async () => {
            await listWorkspaceSourceFiles(ctx, workDir)
            ctx.pathAliasConfigCache.set(workDir, [])
            expect(ctx.workspaceScanCache.fileLists.size).toBeGreaterThan(0)

            applyWorkspaceConfigFromInitParams(ctx, ctx.savedInitParams!)

            expect(ctx.workspaceScanCache.fileLists.size).toBe(0)
            expect(ctx.pathAliasConfigCache.size).toBe(0)
        })
    })
})

describe('path alias resolution', () => {
    let workDir: string
    let ctx: ProxyContext

    beforeEach(() => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-alias-'))
        ctx = (() => {
            const context = createProxyContext(
                createMockConnection() as unknown as MessageConnection,
                createMockConnection() as unknown as MessageConnection,
                createMockConnection() as unknown as MessageConnection
            )
            context.savedInitParams = {
                processId: null,
                rootUri: pathToFileURL(workDir).href,
                workspaceFolders: [{ uri: pathToFileURL(workDir).href, name: 'workspace' }],
                capabilities: {}
            }
            return context
        })()
    })

    afterEach(() => {
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    describe('applyPathPattern', () => {
        it('substitutes the wildcard middle into the target', () => {
            expect(applyPathPattern('@/*', 'src/*', '@/stores/ui')).toBe('src/stores/ui')
        })

        it('requires prefix and suffix to match', () => {
            expect(applyPathPattern('@/*', 'src/*', 'lib/stores/ui')).toBeNull()
            expect(applyPathPattern('@/*.ts', 'src/*.ts', '@/stores/ui.js')).toBeNull()
        })

        it('handles exact patterns without wildcards', () => {
            expect(applyPathPattern('vue', 'node_modules/vue', 'vue')).toBe('node_modules/vue')
            expect(applyPathPattern('vue', 'node_modules/vue', 'vue-router')).toBeNull()
        })
    })

    describe('resolveFileCandidate', () => {
        it.each([
            ['.js', '.ts'],
            ['.js', '.tsx'],
            ['.js', '.d.ts'],
            ['.jsx', '.tsx'],
            ['.mjs', '.mts'],
            ['.mjs', '.d.mts'],
            ['.cjs', '.cts'],
            ['.cjs', '.d.cts']
        ])('resolves a %s import to its %s source before emitted JavaScript', (importExtension, sourceExtension) => {
            const sourcePath = path.join(workDir, `mod${sourceExtension}`)
            fs.writeFileSync(sourcePath, '')
            fs.writeFileSync(path.join(workDir, `mod${importExtension}`), '')
            expect(resolveFileCandidate(path.join(workDir, `mod${importExtension}`))).toBe(sourcePath)
            fs.unlinkSync(path.join(workDir, `mod${importExtension}`))
            expect(resolveFileCandidate(path.join(workDir, `mod${importExtension}`))).toBe(sourcePath)
        })

        it('prefers the exact path, then tries extensions in order', () => {
            fs.writeFileSync(path.join(workDir, 'mod.ts'), '')
            fs.writeFileSync(path.join(workDir, 'mod.js'), '')
            expect(resolveFileCandidate(path.join(workDir, 'mod'))).toBe(path.join(workDir, 'mod.ts'))
        })

        it('falls back to directory index files', () => {
            fs.mkdirSync(path.join(workDir, 'pkg'))
            fs.writeFileSync(path.join(workDir, 'pkg', 'index.vue'), '')
            expect(resolveFileCandidate(path.join(workDir, 'pkg'))).toBe(path.join(workDir, 'pkg', 'index.vue'))
        })

        it('returns null when nothing exists', () => {
            expect(resolveFileCandidate(path.join(workDir, 'missing'))).toBeNull()
        })
    })

    describe('loadPathAliasConfigs', () => {
        it('resolves package-based extends and preserves inherited baseUrl when the child overrides paths', () => {
            const packageDir = path.join(workDir, 'node_modules', '@fixture', 'tsconfig')
            fs.mkdirSync(packageDir, { recursive: true })
            fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@fixture/tsconfig', tsconfig: './base.json' }))
            fs.writeFileSync(path.join(packageDir, 'base.json'), JSON.stringify({ compilerOptions: { baseUrl: '../../../src', paths: { '@/*': ['old/*'] } } }))
            fs.writeFileSync(
                path.join(workDir, 'tsconfig.json'),
                JSON.stringify({ extends: '@fixture/tsconfig', compilerOptions: { paths: { '@/*': ['new/*'] } } })
            )
            expect(loadPathAliasConfigs(ctx, workDir)).toEqual([{ baseUrl: path.join(fs.realpathSync(workDir), 'src'), paths: { '@/*': ['new/*'] } }])
        })

        it('retains local aliases when an extended config is missing or cyclic', () => {
            fs.writeFileSync(
                path.join(workDir, 'tsconfig.json'),
                JSON.stringify({ extends: './missing.json', compilerOptions: { paths: { '@/*': ['src/*'] } } })
            )
            fs.writeFileSync(
                path.join(workDir, 'jsconfig.json'),
                JSON.stringify({ extends: './jsconfig.json', compilerOptions: { paths: { 'lib/*': ['lib/*'] } } })
            )
            expect(loadPathAliasConfigs(ctx, workDir)).toEqual([
                { baseUrl: workDir, paths: { '@/*': ['src/*'] } },
                { baseUrl: workDir, paths: { 'lib/*': ['lib/*'] } }
            ])
        })

        it.each([true, false])('inherits aliases relative to the defining config (baseUrl=%s)', (withBaseUrl) => {
            fs.mkdirSync(path.join(workDir, 'config'))
            fs.writeFileSync(
                path.join(workDir, 'config', 'base.json'),
                JSON.stringify({
                    compilerOptions: { ...(withBaseUrl ? { baseUrl: '.' } : {}), paths: { '@/*': ['src/*'] } }
                })
            )
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ extends: './config/base.json' }))
            expect(loadPathAliasConfigs(ctx, workDir)).toEqual([{ baseUrl: path.join(workDir, 'config'), paths: { '@/*': ['src/*'] } }])
        })

        it('uses child paths relative to the child config when overriding inherited paths without baseUrl', () => {
            fs.mkdirSync(path.join(workDir, 'config'))
            fs.writeFileSync(path.join(workDir, 'config', 'base.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['old/*'] } } }))
            fs.writeFileSync(
                path.join(workDir, 'tsconfig.json'),
                JSON.stringify({ extends: './config/base.json', compilerOptions: { paths: { '@/*': ['src/*'] } } })
            )
            expect(loadPathAliasConfigs(ctx, workDir)).toEqual([{ baseUrl: workDir, paths: { '@/*': ['src/*'] } }])
        })

        it('reads baseUrl and paths from tsconfig.json', () => {
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }))
            const configs = loadPathAliasConfigs(ctx, workDir)
            expect(configs).toHaveLength(1)
            expect(configs[0]!.baseUrl).toBe(workDir)
            expect(configs[0]!.paths).toEqual({ '@/*': ['src/*'] })
        })

        it('includes jsconfig.json alongside tsconfig.json', () => {
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.' } }))
            fs.writeFileSync(path.join(workDir, 'jsconfig.json'), JSON.stringify({ compilerOptions: { paths: { 'Lib/*': ['lib/*'] } } }))
            const configs = loadPathAliasConfigs(ctx, workDir)
            expect(configs).toHaveLength(2)
        })

        it('skips configs without baseUrl or paths and tolerates missing files', () => {
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
            expect(loadPathAliasConfigs(ctx, workDir)).toEqual([])
        })

        it('caches per root path', () => {
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.' } }))
            const first = loadPathAliasConfigs(ctx, workDir)
            expect(loadPathAliasConfigs(ctx, workDir)).toBe(first)
        })
    })

    describe('resolveWorkspaceModuleSpecifier', () => {
        it('resolves inherited aliases with JavaScript import extensions', () => {
            fs.mkdirSync(path.join(workDir, 'config'))
            fs.mkdirSync(path.join(workDir, 'src'))
            const targetPath = path.join(workDir, 'src', 'helper.ts')
            const importerPath = path.join(workDir, 'src', 'main.ts')
            fs.writeFileSync(targetPath, 'export const helper = 1')
            fs.writeFileSync(importerPath, "import { helper } from '@/helper.js'")
            fs.writeFileSync(path.join(workDir, 'config', 'base.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['../src/*'] } } }))
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ extends: './config/base.json' }))
            expect(resolveWorkspaceModuleSpecifier(ctx, pathToFileURL(importerPath).href, '@/helper.js')).toBe(targetPath)
        })

        it('resolves relative imports against the requesting file', () => {
            fs.mkdirSync(path.join(workDir, 'src'))
            fs.writeFileSync(path.join(workDir, 'src', 'helper.ts'), '')
            const requestUri = pathToFileURL(path.join(workDir, 'src', 'main.ts')).href
            expect(resolveWorkspaceModuleSpecifier(ctx, requestUri, './helper')).toBe(path.join(workDir, 'src', 'helper.ts'))
        })

        it('resolves aliased imports through tsconfig paths', () => {
            fs.mkdirSync(path.join(workDir, 'src', 'stores'), { recursive: true })
            fs.writeFileSync(path.join(workDir, 'src', 'stores', 'ui.ts'), '')
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }))
            const requestUri = pathToFileURL(path.join(workDir, 'main.ts')).href
            expect(resolveWorkspaceModuleSpecifier(ctx, requestUri, '@/stores/ui')).toBe(path.join(workDir, 'src', 'stores', 'ui.ts'))
        })

        it('returns null for unresolvable bare specifiers', () => {
            const requestUri = pathToFileURL(path.join(workDir, 'main.ts')).href
            expect(resolveWorkspaceModuleSpecifier(ctx, requestUri, 'left-pad')).toBeNull()
        })

        // A widened root (the git top) can sit above the project's own tsconfig.json.
        it('reads aliases from the nearest tsconfig.json between the importing file and the root', () => {
            const web = path.join(workDir, 'packages', 'web')
            fs.mkdirSync(path.join(web, 'src', 'stores'), { recursive: true })
            fs.writeFileSync(path.join(web, 'src', 'stores', 'ui.ts'), '')
            fs.writeFileSync(path.join(web, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { 'Web/*': ['./src/*'] } } }))
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ references: [{ path: './packages/web' }] }))
            const requestUri = pathToFileURL(path.join(web, 'src', 'components', 'Panel.vue')).href

            expect(resolveWorkspaceModuleSpecifier(ctx, requestUri, 'Web/stores/ui')).toBe(path.join(web, 'src', 'stores', 'ui.ts'))
        })

        it('prefers the nearest alias config over the root one', () => {
            const web = path.join(workDir, 'packages', 'web')
            fs.mkdirSync(path.join(web, 'src'), { recursive: true })
            fs.mkdirSync(path.join(workDir, 'shared'), { recursive: true })
            fs.writeFileSync(path.join(web, 'src', 'util.ts'), '')
            fs.writeFileSync(path.join(workDir, 'shared', 'util.ts'), '')
            fs.writeFileSync(path.join(web, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./shared/*'] } } }))

            expect(resolveWorkspaceModuleSpecifier(ctx, pathToFileURL(path.join(web, 'src', 'main.ts')).href, '@/util')).toBe(path.join(web, 'src', 'util.ts'))
            expect(resolveWorkspaceModuleSpecifier(ctx, pathToFileURL(path.join(workDir, 'main.ts')).href, '@/util')).toBe(
                path.join(workDir, 'shared', 'util.ts')
            )
        })

        it('stops at a nearer tsconfig.json without aliases, as tsserver does', () => {
            const web = path.join(workDir, 'packages', 'web')
            fs.mkdirSync(path.join(web, 'src'), { recursive: true })
            fs.mkdirSync(path.join(workDir, 'shared'), { recursive: true })
            fs.writeFileSync(path.join(workDir, 'shared', 'util.ts'), '')
            fs.writeFileSync(path.join(web, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./shared/*'] } } }))

            expect(resolveWorkspaceModuleSpecifier(ctx, pathToFileURL(path.join(web, 'src', 'main.ts')).href, '@/util')).toBeNull()
        })

        it('uses the root aliases for a file outside the root', () => {
            fs.mkdirSync(path.join(workDir, 'src'))
            fs.writeFileSync(path.join(workDir, 'src', 'util.ts'), '')
            fs.writeFileSync(path.join(workDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }))
            const outside = pathToFileURL(path.join(path.dirname(workDir), 'elsewhere', 'main.ts')).href

            expect(resolveWorkspaceModuleSpecifier(ctx, outside, '@/util')).toBe(path.join(workDir, 'src', 'util.ts'))
        })
    })
})

describe('workspace config below a widened root', () => {
    let workDir: string
    let ctx: ProxyContext

    beforeEach(() => {
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-config-dir-')))
        ctx = createProxyContext(
            createMockConnection() as unknown as MessageConnection,
            createMockConnection() as unknown as MessageConnection,
            createMockConnection() as unknown as MessageConnection
        )
    })

    afterEach(() => {
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    const rootParams = () => ({ processId: null, rootUri: pathToFileURL(workDir).href, capabilities: {} })

    function writeConfig(dir: string, config: unknown): void {
        fs.mkdirSync(path.join(dir, '.claude'), { recursive: true })
        fs.writeFileSync(path.join(dir, '.claude', 'vue-ts-lsp.json'), JSON.stringify(config))
    }

    it("reads the config in the client's own root and keeps ignoreDirectories relative to it", () => {
        const web = path.join(workDir, 'packages', 'web')
        writeConfig(web, { ignoreDirectories: ['generated', 'public/build'] })
        writeConfig(workDir, { ignoreDirectories: ['vendor'] })

        applyWorkspaceConfigFromInitParams(ctx, rootParams(), web)

        expect(ctx.workspaceConfig.ignoreDirectories).toEqual(['packages/web/generated', 'packages/web/public/build'])
    })

    it('falls back to the nearest parent up to the widened root', () => {
        const sub = path.join(workDir, 'app', 'js')
        fs.mkdirSync(sub, { recursive: true })
        writeConfig(workDir, { ignoreDirectories: ['vendor'], logLevel: 'debug' })

        applyWorkspaceConfigFromInitParams(ctx, rootParams(), sub)

        expect(ctx.workspaceConfig).toEqual({ ignoreDirectories: ['vendor'], logLevel: 'debug' })
    })

    it('does not look above the workspace root', () => {
        const root = path.join(workDir, 'repo')
        const sub = path.join(root, 'src')
        fs.mkdirSync(sub, { recursive: true })
        writeConfig(workDir, { ignoreDirectories: ['vendor'] })

        applyWorkspaceConfigFromInitParams(ctx, { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} }, sub)

        expect(ctx.workspaceConfig.ignoreDirectories).toEqual([])
    })
})

describe('widenInitParamsToGitWorkTree', () => {
    const posix = process.platform === 'win32' ? it.skip : it
    let baseDir: string
    let gitConfig: GitConfigIsolation

    beforeEach(() => {
        gitConfig = isolateGitConfig()
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-widen-home-')))
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(baseDir, { recursive: true, force: true })
    })

    const paramsFor = (dirPath: string) => ({ processId: null, rootUri: pathToFileURL(dirPath).href, capabilities: {} })

    // Fedora Atomic (/home -> /var/home), FreeBSD (/home -> /usr/home): HOME and the
    // working directory can spell the same home directory differently.
    posix('never widens to a git repository at the home directory, however HOME is spelled', () => {
        const realHome = path.join(baseDir, 'real', 'home')
        const sub = path.join(realHome, 'projects', 'app')
        fs.mkdirSync(sub, { recursive: true })
        initGitRepository(realHome)
        fs.symlinkSync(path.join(baseDir, 'real'), path.join(baseDir, 'sym'))
        const symHome = path.join(baseDir, 'sym', 'home')

        vi.stubEnv('HOME', symHome)
        expect(widenInitParamsToGitWorkTree(paramsFor(sub)).widened).toEqual([])

        vi.stubEnv('HOME', realHome)
        expect(widenInitParamsToGitWorkTree(paramsFor(path.join(symHome, 'projects', 'app'))).widened).toEqual([])
    })

    posix('widens to a git repository below the home directory', () => {
        const home = path.join(baseDir, 'home')
        const repo = path.join(home, 'repo')
        const sub = path.join(repo, 'src')
        fs.mkdirSync(sub, { recursive: true })
        initGitRepository(repo)
        vi.stubEnv('HOME', home)

        expect(widenInitParamsToGitWorkTree(paramsFor(sub)).widened).toEqual([{ from: sub, to: repo }])
    })
})
