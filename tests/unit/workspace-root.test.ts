import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { InitializeParams } from 'vscode-languageserver-protocol'
import { widenWorkspaceRoots, type WidenWorkspaceRootsDeps } from '@src/helpers/workspace-root.js'

const TOP = path.resolve('/repo')
const SUB = path.join(TOP, 'packages', 'app', 'src')
const HOME = path.resolve('/home/dev')

function uri(dirPath: string): string {
    return pathToFileURL(dirPath).href
}

function params(dirPath: string, extra: Partial<InitializeParams> = {}): InitializeParams {
    return {
        processId: null,
        rootUri: uri(dirPath),
        workspaceFolders: [{ uri: uri(dirPath), name: path.basename(dirPath) }],
        capabilities: {},
        ...extra
    }
}

function deps(overrides: Partial<WidenWorkspaceRootsDeps> = {}): WidenWorkspaceRootsDeps {
    return {
        findWorkTreeRoot: (dirPath) => (dirPath === TOP || dirPath.startsWith(TOP + path.sep) ? TOP : null),
        refusedRoots: [HOME],
        typescriptLibIn: () => null,
        proxyTsdk: '/proxy/node_modules/typescript/lib',
        ...overrides
    }
}

describe('widenWorkspaceRoots', () => {
    it('widens a root below the top of its git work tree to that top', () => {
        const result = widenWorkspaceRoots(params(SUB, { rootPath: SUB }), deps())

        expect(result.params.rootUri).toBe(uri(TOP))
        expect(result.params.rootPath).toBe(TOP)
        expect(result.params.workspaceFolders).toEqual([{ uri: uri(TOP), name: path.basename(TOP) }])
        expect(result.widened).toEqual([{ from: SUB, to: TOP }])
    })

    it('keeps the other initialize params', () => {
        const original = params(SUB, { capabilities: { workspace: { configuration: true } }, clientInfo: { name: 'claude-code' } })
        const result = widenWorkspaceRoots(original, deps())

        expect(result.params.capabilities).toBe(original.capabilities)
        expect(result.params.clientInfo).toEqual({ name: 'claude-code' })
        expect(original.rootUri).toBe(uri(SUB))
    })

    it('leaves a root that is already the top of its work tree alone', () => {
        const original = params(TOP)
        const result = widenWorkspaceRoots(original, deps())

        expect(result.params.rootUri).toBe(original.rootUri)
        expect(result.params.workspaceFolders).toEqual(original.workspaceFolders)
        expect(result.widened).toEqual([])
        expect(result.workspaceTsdk).toBeNull()
    })

    it('leaves a root outside git alone', () => {
        const outside = path.resolve('/elsewhere/project')
        const result = widenWorkspaceRoots(params(outside), deps())

        expect(result.params.rootUri).toBe(uri(outside))
        expect(result.widened).toEqual([])
    })

    it('never widens to the home directory', () => {
        const below = path.join(HOME, 'projects', 'app')
        const result = widenWorkspaceRoots(params(below), deps({ findWorkTreeRoot: () => HOME }))

        expect(result.params.rootUri).toBe(uri(below))
        expect(result.widened).toEqual([])
    })

    it('never widens to the filesystem root', () => {
        const fsRoot = path.parse(process.cwd()).root
        const below = path.join(fsRoot, 'srv', 'app')
        const result = widenWorkspaceRoots(params(below), deps({ findWorkTreeRoot: () => fsRoot }))

        expect(result.params.rootUri).toBe(uri(below))
        expect(result.widened).toEqual([])
    })

    it('ignores a reported top that is not an ancestor of the root', () => {
        const result = widenWorkspaceRoots(params(SUB), deps({ findWorkTreeRoot: () => path.resolve('/other') }))

        expect(result.params.rootUri).toBe(uri(SUB))
        expect(result.widened).toEqual([])
    })

    it('leaves non-file URIs alone', () => {
        const result = widenWorkspaceRoots(
            { processId: null, rootUri: 'untitled:workspace', workspaceFolders: [{ uri: 'vscode-vfs://host/repo', name: 'repo' }], capabilities: {} },
            deps({ findWorkTreeRoot: () => TOP })
        )

        expect(result.params.rootUri).toBe('untitled:workspace')
        expect(result.params.workspaceFolders).toEqual([{ uri: 'vscode-vfs://host/repo', name: 'repo' }])
    })

    it('keeps a null rootUri and absent workspace folders as they are', () => {
        const result = widenWorkspaceRoots({ processId: null, rootUri: null, capabilities: {} }, deps())

        expect(result.params.rootUri).toBeNull()
        expect(result.params.workspaceFolders).toBeUndefined()
    })

    it('merges workspace folders that widen to the same top', () => {
        const other = path.join(TOP, 'packages', 'lib')
        const result = widenWorkspaceRoots(
            {
                processId: null,
                rootUri: uri(SUB),
                workspaceFolders: [
                    { uri: uri(SUB), name: 'src' },
                    { uri: uri(other), name: 'lib' }
                ],
                capabilities: {}
            },
            deps()
        )

        expect(result.params.workspaceFolders).toEqual([{ uri: uri(TOP), name: path.basename(TOP) }])
    })

    it('asks git once per directory', () => {
        const asked: string[] = []
        widenWorkspaceRoots(
            params(SUB, { rootPath: SUB }),
            deps({
                findWorkTreeRoot: (dirPath) => {
                    asked.push(dirPath)
                    return TOP
                }
            })
        )

        expect(asked).toEqual([SUB])
    })

    describe('workspaceTsdk', () => {
        const installed = (dirs: Record<string, boolean>) => (dirPath: string) =>
            dirPath in dirs ? { lib: path.join(dirPath, 'node_modules', 'typescript', 'lib'), hasTsserver: dirs[dirPath]! } : null

        it('pins the TypeScript nearest the client root', () => {
            const app = path.join(TOP, 'packages', 'app')
            const result = widenWorkspaceRoots(params(SUB), deps({ typescriptLibIn: installed({ [app]: true, [TOP]: true }) }))

            expect(result.workspaceTsdk).toBe(path.join(app, 'node_modules', 'typescript', 'lib'))
        })

        it('pins the TypeScript at the widened root when nothing nearer has one', () => {
            const result = widenWorkspaceRoots(params(SUB), deps({ typescriptLibIn: installed({ [TOP]: true }) }))

            expect(result.workspaceTsdk).toBe(path.join(TOP, 'node_modules', 'typescript', 'lib'))
        })

        it('pins the proxy TypeScript when the nearest one has no tsserver.js', () => {
            const result = widenWorkspaceRoots(params(SUB), deps({ typescriptLibIn: installed({ [SUB]: false, [TOP]: true }) }))

            expect(result.workspaceTsdk).toBe('/proxy/node_modules/typescript/lib')
        })

        it('does not look above the widened root', () => {
            const looked: string[] = []
            const result = widenWorkspaceRoots(
                params(SUB),
                deps({
                    typescriptLibIn: (dirPath) => {
                        looked.push(dirPath)
                        return null
                    }
                })
            )

            expect(result.workspaceTsdk).toBeNull()
            expect(looked).toEqual([SUB, path.dirname(SUB), path.join(TOP, 'packages'), TOP])
        })

        it('is not set when the root is not widened', () => {
            const result = widenWorkspaceRoots(params(TOP), deps({ typescriptLibIn: installed({ [TOP]: true }) }))

            expect(result.workspaceTsdk).toBeNull()
        })
    })
})
