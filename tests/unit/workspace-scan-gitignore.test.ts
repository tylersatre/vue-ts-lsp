import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import childProcess from 'node:child_process'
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
import { GIT_IGNORE_RETRY_INTERVAL_MS, WORKSPACE_SCAN_CACHE_TTL_MS } from '@src/proxy-types.js'
import * as logger from '@src/logger.js'
import {
    WorkspaceScanSlice,
    listWorkspaceSourceFilesSliced,
    getDocumentText,
    invalidateWorkspaceCachesForUri,
    clearWorkspaceScanCaches,
    applyWorkspaceConfigFromInitParams
} from '@src/proxy-workspace.js'
import { git, initGitRepository, isolateGitConfig, stubGitExecutable, writeWorkspaceFile, type GitConfigIsolation } from '../helpers/git-workspace.js'

function createMockConnection(): MessageConnection {
    return {
        sendRequest: vi.fn().mockResolvedValue({ capabilities: {} }),
        sendNotification: vi.fn(),
        onRequest: vi.fn(),
        onNotification: vi.fn(),
        onClose: vi.fn(),
        listen: vi.fn(),
        dispose: vi.fn()
    } as unknown as MessageConnection
}

const posix = process.platform === 'win32' ? it.skip : it

/** A slice that is used up as soon as it starts: every checkpoint yields. */
const yieldEveryCheckpoint = (): WorkspaceScanSlice => new WorkspaceScanSlice(undefined, 0)

/** A slice that never runs out in a test. */
const neverYield = (): WorkspaceScanSlice => new WorkspaceScanSlice(undefined, 60 * 60_000)

describe('fallback scans and gitignored paths', () => {
    let workDir: string
    let ctx: ProxyContext
    let gitConfig: GitConfigIsolation

    function createCtx(rootPath = workDir): ProxyContext {
        const context = createProxyContext(createMockConnection(), createMockConnection(), createMockConnection())
        context.savedInitParams = {
            processId: null,
            rootUri: pathToFileURL(rootPath).href,
            workspaceFolders: [{ uri: pathToFileURL(rootPath).href, name: 'workspace' }],
            capabilities: {}
        }
        return context
    }

    const write = (relativePath: string, text = 'export const value = 1\n'): string => writeWorkspaceFile(workDir, relativePath, text)

    /** The listing as sorted paths relative to the root, with `/` separators. */
    async function listed(context = ctx, rootPath = workDir): Promise<string[]> {
        return (await listWorkspaceSourceFilesSliced(context, rootPath, new WorkspaceScanSlice()))
            .map((file) => path.relative(rootPath, file).split(path.sep).join('/'))
            .sort()
    }

    function gitSpawns(spy: ReturnType<typeof vi.spyOn>): number {
        return spy.mock.calls.filter((call: unknown[]) => call[0] === 'git').length
    }

    function debugMessages(): string[] {
        return vi.mocked(logger.debug).mock.calls.map((call) => String(call[1]))
    }

    beforeEach(() => {
        vi.clearAllMocks()
        gitConfig = isolateGitConfig()
        // realpath: the listing joins paths below the root, and the tests compare prefixes.
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-scan-gitignore-')))
        write('src/main.ts')
        write('src/App.vue', '<script setup lang="ts">\nconst app = 1\n</script>\n')
        ctx = createCtx()
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    describe('in a git work tree', () => {
        beforeEach(() => {
            initGitRepository(workDir)
        })

        it('does not read a directory git ignores', async () => {
            write('.gitignore', '.artifacts/\ntest-results/\n')
            write('.artifacts/run-1/bundle.js')
            write('.artifacts/run-1/trace/assets/viewer.js')
            write('test-results/report.js')
            const readdirSpy = vi.spyOn(fs, 'readdirSync')

            expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])

            const directoriesRead = readdirSpy.mock.calls.map((call) => String(call[0]))
            expect(directoriesRead).toEqual(expect.arrayContaining([workDir, path.join(workDir, 'src')]))
            expect(directoriesRead.filter((directory) => /\.artifacts|test-results/.test(directory))).toEqual([])
        })

        it('does not list an ignored file in a directory that is not ignored', async () => {
            write('.gitignore', '*.gen.ts\n/secret.ts\n')
            write('src/api.gen.ts')
            write('src/api.ts')
            write('secret.ts')
            write('src/secret.ts')

            expect(await listed()).toEqual(['src/App.vue', 'src/api.ts', 'src/main.ts', 'src/secret.ts'])
        })

        it('honors a nested .gitignore and negations', async () => {
            write('.gitignore', 'build/*\n!build/keep.ts\n')
            write('build/out.js')
            write('build/keep.ts')
            write('packages/a/.gitignore', 'generated/\n*.tmp.ts\n!important.tmp.ts\n')
            write('packages/a/generated/client.ts')
            write('packages/a/scratch.tmp.ts')
            write('packages/a/important.tmp.ts')
            write('packages/a/index.ts')
            // The nested file applies below its own directory only.
            write('packages/b/generated/client.ts')
            write('packages/b/scratch.tmp.ts')

            expect(await listed()).toEqual([
                'build/keep.ts',
                'packages/a/important.tmp.ts',
                'packages/a/index.ts',
                'packages/b/generated/client.ts',
                'packages/b/scratch.tmp.ts',
                'src/App.vue',
                'src/main.ts'
            ])
        })

        it('still lists tracked files, and untracked files that are not ignored', async () => {
            write('.gitignore', 'legacy/\n*.snap.ts\n')
            write('legacy/tracked.ts')
            write('legacy/untracked.ts')
            write('src/tracked.snap.ts')
            write('src/untracked.snap.ts')
            write('src/new-untracked.ts')
            git(workDir, 'add', '--force', 'legacy/tracked.ts', 'src/tracked.snap.ts', 'src/main.ts')

            expect(await listed()).toEqual(['legacy/tracked.ts', 'src/App.vue', 'src/main.ts', 'src/new-untracked.ts', 'src/tracked.snap.ts'])
        })

        it('honors .git/info/exclude and the global excludes file', async () => {
            fs.appendFileSync(path.join(workDir, '.git', 'info', 'exclude'), 'local-only/\n')
            fs.writeFileSync(gitConfig.globalExcludesPath, 'everywhere/\n')
            write('local-only/notes.ts')
            write('everywhere/notes.ts')

            expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
        })

        it('matches paths with spaces and non-ASCII names, whichever way the name is normalized on disk', async () => {
            const composed = 'ünï cödé'.normalize('NFC')
            const decomposed = 'ünï cödé'.normalize('NFD')
            expect(composed).not.toBe(decomposed)
            write('.gitignore', ['my artifacts/', `${composed} out/`, `${composed} tmp/`, `* ${composed}.gen.ts`, '日本語/生成/', ''].join('\n'))
            write('my artifacts/run 1/bundle.js')
            write(`${composed} out/bundle.js`)
            // The same visible name as the pattern, stored decomposed.
            write(`${decomposed} tmp/bundle.js`)
            write(`src/api ${composed}.gen.ts`)
            write(`src/api ${decomposed}.gen.ts`)
            write('日本語/生成/client.ts')
            write('日本語/手書き.ts')
            write(`my sources/kept ${composed}.ts`)
            const readdirSpy = vi.spyOn(fs, 'readdirSync')
            // git on macOS precomposes names, so the decomposed directory matches the
            // composed pattern. Elsewhere the two are different names to git: it does not
            // ignore the decomposed directory, and neither does the scan.
            const decomposedDirectoryIgnored = process.platform === 'darwin'

            expect((await listed()).map((file) => file.normalize('NFC'))).toEqual([
                `my sources/kept ${composed}.ts`,
                'src/App.vue',
                'src/main.ts',
                ...(decomposedDirectoryIgnored ? [] : [`${composed} tmp/bundle.js`]),
                '日本語/手書き.ts'
            ])

            const directoriesRead = readdirSpy.mock.calls.map((call) => path.relative(workDir, String(call[0])).normalize('NFC'))
            expect(directoriesRead.sort()).toEqual(['', 'my sources', 'src', ...(decomposedDirectoryIgnored ? [] : [`${composed} tmp`]), '日本語'])
        })

        it('skips what git ignores below a workspace root that is a subdirectory of the work tree', async () => {
            write('.gitignore', 'generated/\n*.gen.ts\n')
            write('packages/app/src/index.ts')
            write('packages/app/src/api.gen.ts')
            write('packages/app/generated/client.ts')
            write('packages/other/index.ts')
            const rootPath = path.join(workDir, 'packages', 'app')

            expect(await listed(createCtx(rootPath), rootPath)).toEqual(['src/index.ts'])
        })

        it('lists everything, as before, when the workspace root is itself an ignored directory', async () => {
            write('.gitignore', 'sandbox/\n')
            write('sandbox/src/index.ts')
            write('sandbox/out/bundle.js')
            const rootPath = path.join(workDir, 'sandbox')

            expect(await listed(createCtx(rootPath), rootPath)).toEqual(['out/bundle.js', 'src/index.ts'])
            expect(debugMessages().filter((message) => message.includes('gitignore'))).toEqual([
                expect.stringMatching(/gitignore unavailable.*root=.*sandbox reason=.*root is itself ignored/)
            ])
        })

        it('lists everything, as before, when the workspace root is below an ignored directory', async () => {
            write('.gitignore', 'sandbox/\n')
            write('sandbox/app/src/index.ts')
            write('sandbox/app/out/bundle.js')
            const rootPath = path.join(workDir, 'sandbox', 'app')

            expect(await listed(createCtx(rootPath), rootPath)).toEqual(['out/bundle.js', 'src/index.ts'])
            // git either names the root as ignored or fails outright, depending on its version.
            expect(debugMessages().filter((message) => message.includes('gitignore'))).toEqual([
                expect.stringMatching(/gitignore unavailable.*root=.*sandbox.app reason=/)
            ])
        })

        it('applies the built-in skipped directories and ignoreDirectories on top', async () => {
            write('.gitignore', '.artifacts/\n')
            write('.artifacts/bundle.js')
            // Neither is ignored by git here.
            write('node_modules/pkg/index.js')
            write('vendor/lib/index.js')
            write('vendor-kept/index.js')
            fs.mkdirSync(path.join(workDir, '.claude'), { recursive: true })
            fs.writeFileSync(path.join(workDir, '.claude', 'vue-ts-lsp.json'), JSON.stringify({ ignoreDirectories: ['vendor'] }))
            applyWorkspaceConfigFromInitParams(ctx, ctx.savedInitParams!)

            expect(await listed()).toEqual(['src/App.vue', 'src/main.ts', 'vendor-kept/index.js'])
        })

        it('lists the same files, in the same order, whether or not the walk yields at every directory', async () => {
            write('.gitignore', '.artifacts/\n*.gen.ts\n')
            write('.artifacts/run-1/bundle.js')
            write('src/api.gen.ts')
            write('src/nested/deep/leaf.ts')
            const expected = await listWorkspaceSourceFilesSliced(createCtx(), workDir, neverYield())
            expect(expected.map((file) => path.relative(workDir, file).split(path.sep).join('/')).sort()).toEqual([
                'src/App.vue',
                'src/main.ts',
                'src/nested/deep/leaf.ts'
            ])
            const readdirSpy = vi.spyOn(fs, 'readdirSync')

            expect(await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())).toEqual(expected)

            expect(readdirSpy.mock.calls.map((call) => String(call[0])).filter((directory) => directory.includes('.artifacts'))).toEqual([])
        })

        it('leaves an open document below an ignored directory readable', async () => {
            write('.gitignore', '.artifacts/\n')
            const uri = pathToFileURL(write('.artifacts/notes.ts', 'export const onDisk = 1\n')).href
            ctx.documentStore.open(uri, 'typescript', 1, 'export const open = 1\n')

            expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
            expect(getDocumentText(ctx, uri)).toBe('export const open = 1\n')
        })

        it('runs git without a shell, with piped stdio, a timeout and a bound on its output', async () => {
            const spawnSpy = vi.spyOn(childProcess, 'spawnSync')

            await listed()

            expect(gitSpawns(spawnSpy)).toBe(1)
            const [command, args, options] = spawnSpy.mock.calls[0] as unknown as [string, string[], childProcess.SpawnSyncOptions]
            expect(command).toBe('git')
            expect(args).toEqual(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
            expect(options.cwd).toBe(workDir)
            // Never inherited: the proxy's stdout is the JSON-RPC transport.
            expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
            expect(options.shell).toBeFalsy()
            expect(options.timeout).toBeGreaterThan(0)
            expect(options.timeout).toBeLessThanOrEqual(5_000)
            expect(options.maxBuffer).toBeGreaterThan(0)
            expect(options.maxBuffer).toBeLessThanOrEqual(64 * 1024 * 1024)
        })

        describe('caching', () => {
            beforeEach(() => {
                write('.gitignore', '.artifacts/\n')
                write('.artifacts/bundle.js')
            })

            it('asks git once for listings within the cache lifetime', async () => {
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')

                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])

                expect(gitSpawns(spawnSpy)).toBe(1)
            })

            it('asks git once for a burst of concurrent listings that each walk the workspace', async () => {
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')

                const listings = await Promise.all([
                    listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint()),
                    listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint()),
                    listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())
                ])

                expect(listings[1]).toEqual(listings[0])
                expect(listings[2]).toEqual(listings[0])
                expect(listings[0].map((file) => path.basename(file)).sort()).toEqual(['App.vue', 'main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(1)
            })

            it('asks git again once the cache lifetime has passed, and sees a changed .gitignore', async () => {
                vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])

                write('.gitignore', 'src/App.vue\n')
                vi.setSystemTime(Date.now() + WORKSPACE_SCAN_CACHE_TTL_MS - 1)
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(1)

                vi.setSystemTime(Date.now() + 2)
                expect(await listed()).toEqual(['.artifacts/bundle.js', 'src/main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(2)
            })

            it('asks git again after a document lifecycle event', async () => {
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])

                // An agent wrote a new ignored directory; the edit that follows is the signal.
                write('.gitignore', '.artifacts/\nscratch/\n')
                write('scratch/attempt.ts')
                invalidateWorkspaceCachesForUri(ctx, pathToFileURL(path.join(workDir, 'src', 'main.ts')).href)

                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(2)
            })

            it('asks git again after a configuration reload', async () => {
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')
                await listed()

                clearWorkspaceScanCaches(ctx)
                await listed()

                expect(gitSpawns(spawnSpy)).toBe(2)
            })
        })
    })

    describe('when git cannot answer', () => {
        const expectedWithoutGit = ['.artifacts/bundle.js', 'src/App.vue', 'src/main.ts']

        beforeEach(() => {
            write('.gitignore', '.artifacts/\n')
            write('.artifacts/bundle.js')
        })

        function expectFallbackLoggedOnce(reason: RegExp): void {
            const messages = debugMessages().filter((message) => message.includes('gitignore'))
            expect(messages).toHaveLength(1)
            expect(messages[0]).toMatch(/gitignore unavailable/)
            expect(messages[0]).toMatch(reason)
        }

        /** Listings across everything short of the retry interval or a configuration reload: git is asked once. */
        async function expectAskedOnceUntilConfigReload(spawnSpy: ReturnType<typeof vi.spyOn>): Promise<void> {
            vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
            const failedAt = Date.now()
            expect(await listed()).toEqual(expectedWithoutGit)
            expect(await listed()).toEqual(expectedWithoutGit)
            invalidateWorkspaceCachesForUri(ctx, pathToFileURL(path.join(workDir, 'src', 'main.ts')).href)
            expect(await listed()).toEqual(expectedWithoutGit)
            vi.setSystemTime(failedAt + GIT_IGNORE_RETRY_INTERVAL_MS - 1)
            expect(await listed()).toEqual(expectedWithoutGit)
            expect(gitSpawns(spawnSpy)).toBe(1)

            clearWorkspaceScanCaches(ctx)
            expect(await listed()).toEqual(expectedWithoutGit)
            expect(gitSpawns(spawnSpy)).toBe(2)
        }

        it('lists as before outside a git work tree, logs it once, and does not ask again within the retry interval', async () => {
            const spawnSpy = vi.spyOn(childProcess, 'spawnSync')

            await expectAskedOnceUntilConfigReload(spawnSpy)

            const messages = debugMessages().filter((message) => message.includes('gitignore'))
            // Once per time git was asked: before and after the reload.
            expect(messages).toHaveLength(2)
            expect(messages[0]).toMatch(/gitignore unavailable.*reason=.*not a git repository/i)
        })

        it('lists as before in the time-sliced walk outside a git work tree', async () => {
            const files = await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())

            expect(files.map((file) => path.relative(workDir, file).split(path.sep).join('/')).sort()).toEqual(expectedWithoutGit)
            expectFallbackLoggedOnce(/not a git repository/i)
        })

        posix('lists as before when git is not installed', async () => {
            initGitRepository(workDir)
            const emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-no-git-'))
            try {
                vi.stubEnv('PATH', emptyDirectory)

                expect(await listed()).toEqual(expectedWithoutGit)
                expect(await listed()).toEqual(expectedWithoutGit)
            } finally {
                fs.rmSync(emptyDirectory, { recursive: true, force: true })
            }

            expectFallbackLoggedOnce(/reason=.*ENOENT/)
        })

        posix('lists as before when git exits with an error', async () => {
            initGitRepository(workDir)
            stubGitExecutable(path.join(workDir, '.fake-bin'), 'echo "fatal: index file corrupt" >&2\nexit 128')

            expect(await listed()).toEqual(expectedWithoutGit)

            expectFallbackLoggedOnce(/reason=.*exit=128.*index file corrupt/)
        })

        it('lists as before when git times out, and does not wait for it again within the retry interval', async () => {
            initGitRepository(workDir)
            const spawnSpy = vi.spyOn(childProcess, 'spawnSync').mockImplementation((() => ({
                pid: 1,
                output: [null, '', ''],
                stdout: '',
                stderr: '',
                status: null,
                signal: 'SIGTERM',
                error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
            })) as unknown as typeof childProcess.spawnSync)

            await expectAskedOnceUntilConfigReload(spawnSpy)

            expect(debugMessages().filter((message) => message.includes('gitignore'))[0]).toMatch(/reason=.*timed out/)
        })

        it('lists as before when asking git throws', async () => {
            initGitRepository(workDir)
            vi.spyOn(childProcess, 'spawnSync').mockImplementation(() => {
                throw new Error('spawn EAGAIN')
            })

            expect(await listed()).toEqual(expectedWithoutGit)

            expectFallbackLoggedOnce(/reason=.*EAGAIN/)
        })

        describe('retrying', () => {
            const timedOut = (() => ({
                pid: 1,
                output: [null, '', ''],
                stdout: '',
                stderr: '',
                status: null,
                signal: 'SIGKILL',
                error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
            })) as unknown as typeof childProcess.spawnSync

            const unavailableLogs = (): string[] => debugMessages().filter((message) => message.includes('gitignore unavailable'))

            /** A listing that walks the workspace: a document event has emptied the listing cache. */
            function walked(): Promise<string[]> {
                invalidateWorkspaceCachesForUri(ctx, pathToFileURL(path.join(workDir, 'src', 'main.ts')).href)
                return listed()
            }

            it('asks git again once the retry interval has passed, not before, and does not repeat the log for the same reason', async () => {
                expect(GIT_IGNORE_RETRY_INTERVAL_MS).toBe(60_000)
                vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
                const failedAt = Date.now()
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')
                expect(await walked()).toEqual(expectedWithoutGit)

                vi.setSystemTime(failedAt + GIT_IGNORE_RETRY_INTERVAL_MS - 1)
                expect(await walked()).toEqual(expectedWithoutGit)
                expect(gitSpawns(spawnSpy)).toBe(1)

                vi.setSystemTime(failedAt + GIT_IGNORE_RETRY_INTERVAL_MS)
                expect(await walked()).toEqual(expectedWithoutGit)
                expect(gitSpawns(spawnSpy)).toBe(2)

                // The interval starts again at the failed retry.
                vi.setSystemTime(failedAt + 2 * GIT_IGNORE_RETRY_INTERVAL_MS - 1)
                expect(await walked()).toEqual(expectedWithoutGit)
                expect(gitSpawns(spawnSpy)).toBe(2)
                vi.setSystemTime(failedAt + 2 * GIT_IGNORE_RETRY_INTERVAL_MS)
                expect(await walked()).toEqual(expectedWithoutGit)
                expect(gitSpawns(spawnSpy)).toBe(3)

                expect(unavailableLogs()).toEqual([expect.stringMatching(/reason=.*not a git repository/i)])
            })

            it('logs each distinct reason once across retries', async () => {
                vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
                const start = Date.now()
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync').mockImplementation(timedOut)
                await listed()

                // The retry fails differently: outside a work tree, by the real git.
                spawnSpy.mockRestore()
                vi.setSystemTime(start + GIT_IGNORE_RETRY_INTERVAL_MS)
                await listed()
                // And then times out again, and fails outside a work tree again.
                vi.spyOn(childProcess, 'spawnSync').mockImplementation(timedOut)
                vi.setSystemTime(start + 2 * GIT_IGNORE_RETRY_INTERVAL_MS)
                await listed()
                vi.restoreAllMocks()
                vi.setSystemTime(start + 3 * GIT_IGNORE_RETRY_INTERVAL_MS)
                expect(await listed()).toEqual(expectedWithoutGit)

                expect(unavailableLogs()).toEqual([expect.stringMatching(/reason=git timed out/), expect.stringMatching(/reason=.*not a git repository/i)])
            })

            it('filters by the ignore rules again once a retry succeeds', async () => {
                vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
                const start = Date.now()
                // The session started before the repository existed.
                expect(await listed()).toEqual(expectedWithoutGit)
                initGitRepository(workDir)

                vi.setSystemTime(start + GIT_IGNORE_RETRY_INTERVAL_MS - 1)
                expect(await walked()).toEqual(expectedWithoutGit)

                vi.setSystemTime(start + GIT_IGNORE_RETRY_INTERVAL_MS)
                expect(await walked()).toEqual(['src/App.vue', 'src/main.ts'])

                // From here on the answer is cached and refreshed like any other.
                const spawnSpy = vi.spyOn(childProcess, 'spawnSync')
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(0)
                vi.setSystemTime(start + GIT_IGNORE_RETRY_INTERVAL_MS + WORKSPACE_SCAN_CACHE_TTL_MS + 1)
                expect(await listed()).toEqual(['src/App.vue', 'src/main.ts'])
                expect(gitSpawns(spawnSpy)).toBe(1)
                expect(unavailableLogs()).toHaveLength(1)
            })

            it('filters by the ignore rules again in the time-sliced walk once a retry succeeds', async () => {
                vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
                const start = Date.now()
                await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())
                initGitRepository(workDir)
                vi.setSystemTime(start + GIT_IGNORE_RETRY_INTERVAL_MS)

                const files = await listWorkspaceSourceFilesSliced(ctx, workDir, yieldEveryCheckpoint())

                expect(files.map((file) => path.relative(workDir, file).split(path.sep).join('/')).sort()).toEqual(['src/App.vue', 'src/main.ts'])
            })
        })
    })
})
