import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
    findGitWorkTreeRoot,
    GIT_IGNORED_PATHS_MAX_OUTPUT_BYTES,
    GIT_IGNORED_PATHS_TIMEOUT_MS,
    gitIgnoreKey,
    listGitIgnoredPaths,
    parseGitIgnoredPaths,
    type GitIgnoredPathsResult
} from '@src/git-ignore.js'
import { git, initGitRepository, isolateGitConfig, stubGitExecutable, writeWorkspaceFile, type GitConfigIsolation } from '../helpers/git-workspace.js'

const posix = process.platform === 'win32' ? it.skip : it

function expectPaths(result: GitIgnoredPathsResult): { directories: string[]; files: string[] } {
    if (!result.ok) {
        throw new Error(`expected git to answer, got: ${result.reason}`)
    }
    return { directories: [...result.paths.directories].sort(), files: [...result.paths.files].sort() }
}

function expectReason(result: GitIgnoredPathsResult): string {
    if (result.ok) {
        throw new Error('expected git to fail')
    }
    return result.reason
}

describe('parseGitIgnoredPaths', () => {
    it('splits NUL-separated entries into directories and files', () => {
        const paths = parseGitIgnoredPaths('.artifacts/\0build/out.js\0logs/\0logs/a.log\0my dir/sub dir/\0root-ignored.ts\0')

        expect([...paths!.directories]).toEqual(['.artifacts', 'logs', 'my dir/sub dir'])
        expect([...paths!.files]).toEqual(['build/out.js', 'logs/a.log', 'root-ignored.ts'])
    })

    it('returns empty sets when nothing is ignored', () => {
        const paths = parseGitIgnoredPaths('')

        expect(paths!.directories.size).toBe(0)
        expect(paths!.files.size).toBe(0)
    })

    it('keeps names that would be quoted without -z: newlines, quotes and backslashes', () => {
        const paths = parseGitIgnoredPaths('odd\nname/\0say "hi".ts\0back\\slash.ts\0')

        expect([...paths!.directories]).toEqual(['odd\nname'])
        expect([...paths!.files]).toEqual(['say "hi".ts', 'back\\slash.ts'])
    })

    it('stores non-ASCII names in the form gitIgnoreKey looks them up in', () => {
        const composed = 'ünï cödé'.normalize('NFC')
        const decomposed = composed.normalize('NFD')

        const paths = parseGitIgnoredPaths(`${decomposed}/\0src/${decomposed}.ts\0`)

        expect(paths!.directories.has(gitIgnoreKey(composed))).toBe(true)
        expect(paths!.directories.has(gitIgnoreKey(decomposed))).toBe(true)
        expect(paths!.files.has(gitIgnoreKey(`src/${composed}.ts`))).toBe(true)
        expect(gitIgnoreKey('plain/ascii path.ts')).toBe('plain/ascii path.ts')
    })

    it('returns null when the directory itself is ignored', () => {
        expect(parseGitIgnoredPaths('./\0')).toBeNull()
    })
})

describe('listGitIgnoredPaths', () => {
    let workDir: string
    let gitConfig: GitConfigIsolation

    beforeEach(() => {
        gitConfig = isolateGitConfig()
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-git-ignore-')))
        writeWorkspaceFile(workDir, 'src/main.ts', 'export const main = 1\n')
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('bounds how long git may run and how much it may print', () => {
        expect(GIT_IGNORED_PATHS_TIMEOUT_MS).toBe(2_000)
        expect(GIT_IGNORED_PATHS_MAX_OUTPUT_BYTES).toBe(16 * 1024 * 1024)
    })

    it('names a wholly ignored directory once and ignored files elsewhere individually', () => {
        initGitRepository(workDir)
        writeWorkspaceFile(workDir, '.gitignore', 'node_modules/\n*.log\nbuild/*\n!build/keep.ts\n')
        writeWorkspaceFile(workDir, 'node_modules/pkg/index.js', '')
        writeWorkspaceFile(workDir, 'node_modules/pkg/lib/deep.js', '')
        writeWorkspaceFile(workDir, 'build/out.js', '')
        writeWorkspaceFile(workDir, 'build/keep.ts', '')
        writeWorkspaceFile(workDir, 'src/debug.log', '')

        const { directories, files } = expectPaths(listGitIgnoredPaths(workDir))

        expect(directories).toEqual(['node_modules'])
        expect(files).toEqual(['build/out.js', 'src/debug.log'])
    })

    it('lists the ignored files one by one in a directory that also holds a tracked file', () => {
        initGitRepository(workDir)
        writeWorkspaceFile(workDir, '.gitignore', 'vendor/\n')
        writeWorkspaceFile(workDir, 'vendor/tracked.js', '')
        writeWorkspaceFile(workDir, 'vendor/untracked.js', '')
        writeWorkspaceFile(workDir, 'vendor/nested/untracked.js', '')
        git(workDir, 'add', '--force', 'vendor/tracked.js')

        const { directories, files } = expectPaths(listGitIgnoredPaths(workDir))

        expect(directories).toEqual(['vendor/nested'])
        expect(files).toEqual(['vendor/untracked.js'])
    })

    it('reports nothing ignored in a repository without ignore rules', () => {
        initGitRepository(workDir)

        expect(expectPaths(listGitIgnoredPaths(workDir))).toEqual({ directories: [], files: [] })
    })

    it('fails with the reason outside a git work tree', () => {
        expect(expectReason(listGitIgnoredPaths(workDir))).toMatch(/^git exit=128 fatal: not a git repository/i)
    })

    it('fails with the reason when the directory does not exist', () => {
        expect(expectReason(listGitIgnoredPaths(path.join(workDir, 'missing')))).toMatch(/^git could not be run: .*ENOENT/)
    })

    it('ignores a GIT_DIR inherited from the environment', () => {
        initGitRepository(workDir)
        writeWorkspaceFile(workDir, '.gitignore', 'out/\n')
        writeWorkspaceFile(workDir, 'out/bundle.js', '')
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-git-elsewhere-'))
        try {
            initGitRepository(elsewhere)
            vi.stubEnv('GIT_DIR', path.join(elsewhere, '.git'))
            vi.stubEnv('GIT_WORK_TREE', elsewhere)

            expect(expectPaths(listGitIgnoredPaths(workDir))).toEqual({ directories: ['out'], files: [] })
        } finally {
            fs.rmSync(elsewhere, { recursive: true, force: true })
        }
    })

    it('ignores a GIT_INDEX_FILE inherited from the environment', () => {
        initGitRepository(workDir)
        writeWorkspaceFile(workDir, '.gitignore', 'vendor/\n')
        writeWorkspaceFile(workDir, 'vendor/tracked.js', '')
        git(workDir, 'add', '--force', 'vendor/tracked.js')
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-git-elsewhere-'))
        try {
            // Against another (here: empty) index the tracked file would count as untracked,
            // and the directory that holds it as wholly ignored.
            vi.stubEnv('GIT_INDEX_FILE', path.join(elsewhere, 'index'))

            expect(expectPaths(listGitIgnoredPaths(workDir))).toEqual({ directories: [], files: [] })
        } finally {
            fs.rmSync(elsewhere, { recursive: true, force: true })
        }
    })

    posix('fails with the reason when git is not installed', () => {
        const emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-no-git-'))
        try {
            vi.stubEnv('PATH', emptyDirectory)

            expect(expectReason(listGitIgnoredPaths(workDir))).toMatch(/^git could not be run: .*ENOENT/)
        } finally {
            fs.rmSync(emptyDirectory, { recursive: true, force: true })
        }
    })

    posix('stops a git that does not answer within the timeout', () => {
        stubGitExecutable(path.join(workDir, '.fake-bin'), 'exec /bin/sleep 30')
        const startedAt = Date.now()

        const reason = expectReason(listGitIgnoredPaths(workDir, { timeoutMs: 200 }))

        expect(reason).toBe('git timed out after 200ms')
        // Stopped by the timeout, not by the 30 s the command would have run for.
        expect(Date.now() - startedAt).toBeLessThan(20_000)
    })

    posix('stops a git that ignores the request to terminate', () => {
        // An ignored SIGTERM stays ignored in the command the shell replaces itself with.
        stubGitExecutable(path.join(workDir, '.fake-bin'), "trap '' TERM\nexec /bin/sleep 5")
        const startedAt = Date.now()

        const reason = expectReason(listGitIgnoredPaths(workDir, { timeoutMs: 200 }))

        expect(reason).toBe('git timed out after 200ms')
        // Killed at the timeout: well before the 5 s the command runs for when only asked to stop.
        expect(Date.now() - startedAt).toBeLessThan(3_000)
    })

    posix('fails when git prints more than the bound instead of buffering it', () => {
        stubGitExecutable(path.join(workDir, '.fake-bin'), 'i=0\nwhile [ $i -lt 200 ]; do printf "%s\\0" "ignored/path/number/$i.js"; i=$((i+1)); done')

        expect(expectReason(listGitIgnoredPaths(workDir, { maxOutputBytes: 1024 }))).toBe('git printed more than 1024 bytes')
        // The same output fits the default bound.
        expect(expectPaths(listGitIgnoredPaths(workDir)).files).toHaveLength(200)
    })

    posix('fails with the first line of what git wrote to stderr when it exits with an error', () => {
        stubGitExecutable(path.join(workDir, '.fake-bin'), 'echo "fatal: index file corrupt" >&2\necho "second line" >&2\nexit 128')

        expect(expectReason(listGitIgnoredPaths(workDir))).toBe('git exit=128 fatal: index file corrupt')
    })
})

describe('findGitWorkTreeRoot', () => {
    let baseDir: string
    let gitConfig: GitConfigIsolation

    beforeEach(() => {
        gitConfig = isolateGitConfig()
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-work-tree-root-')))
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        gitConfig.remove()
        fs.rmSync(baseDir, { recursive: true, force: true })
    })

    it('returns the top of the work tree for a directory below it', () => {
        const top = path.join(baseDir, 'repo')
        writeWorkspaceFile(top, 'packages/app/src/main.ts', '')
        initGitRepository(top)

        expect(findGitWorkTreeRoot(path.join(top, 'packages', 'app', 'src'))).toBe(top)
    })

    it('returns the directory itself at the top', () => {
        const top = path.join(baseDir, 'repo')
        fs.mkdirSync(top)
        initGitRepository(top)

        expect(findGitWorkTreeRoot(top)).toBe(top)
    })

    it('returns null outside a work tree and for a missing directory', () => {
        // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp directory.
        vi.stubEnv('GIT_CEILING_DIRECTORIES', baseDir)
        const plain = path.join(baseDir, 'plain')
        fs.mkdirSync(plain)

        expect(findGitWorkTreeRoot(plain)).toBeNull()
        expect(findGitWorkTreeRoot(path.join(baseDir, 'missing'))).toBeNull()
    })

    it('returns null inside the .git directory', () => {
        const top = path.join(baseDir, 'repo')
        fs.mkdirSync(top)
        initGitRepository(top)

        expect(findGitWorkTreeRoot(path.join(top, '.git'))).toBeNull()
    })

    posix('keeps the spelling of a path reached through a symlink', () => {
        const top = path.join(baseDir, 'repo')
        writeWorkspaceFile(top, 'src/main.ts', '')
        initGitRepository(top)
        const link = path.join(baseDir, 'link')
        fs.symlinkSync(top, link)

        expect(findGitWorkTreeRoot(path.join(link, 'src'))).toBe(link)
    })

    posix('returns null when git fails', () => {
        stubGitExecutable(path.join(baseDir, '.fake-bin'), 'exit 128')

        expect(findGitWorkTreeRoot(baseDir)).toBeNull()
    })
})
