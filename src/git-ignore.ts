import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The paths git ignores below a directory, relative to it and `/`-separated. A directory
 * whose whole content is ignored is one entry in `directories`; ignored files anywhere
 * else are in `files`. Look paths up through `gitIgnoreKey`.
 */
export interface GitIgnoredPaths {
    directories: ReadonlySet<string>
    files: ReadonlySet<string>
}

export type GitIgnoredPathsResult = { ok: true; paths: GitIgnoredPaths } | { ok: false; reason: string }

// The command takes 10–40 ms on the repositories it was measured on (30 ms with 4,000
// ignored files and a 300 MB ignored node_modules, which it does not enter). It runs
// synchronously, so the timeout is also the longest it can hold up the proxy.
export const GIT_IGNORED_PATHS_TIMEOUT_MS = 2_000
// 200 KB on that repository. A work tree that needs more than this to name what it
// ignores is scanned as if it ignored nothing.
export const GIT_IGNORED_PATHS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

// Untracked paths that the standard exclude sources (every .gitignore, .git/info/exclude,
// the global excludes file) ignore, below the current directory and relative to it.
// `--directory` names a wholly ignored directory once instead of listing its content, and
// git does not read into it; `-z` separates entries with NUL and leaves names unquoted.
const GIT_IGNORED_PATHS_ARGS = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']

const NON_ASCII = /[^\0-\x7f]/

/**
 * The form paths are compared in. git on macOS reports names precomposed whatever the
 * filesystem stores, while a directory read returns them as stored.
 */
export function gitIgnoreKey(relativePath: string): string {
    return NON_ASCII.test(relativePath) ? relativePath.normalize('NFC') : relativePath
}

/**
 * Parses the output of the command above. Null when it names the directory itself: the
 * workspace root is ignored, and so is everything in it.
 */
export function parseGitIgnoredPaths(output: string): GitIgnoredPaths | null {
    const directories = new Set<string>()
    const files = new Set<string>()
    for (const entry of output.split('\0')) {
        if (entry.length === 0) {
            continue
        }
        if (entry === './') {
            return null
        }
        if (entry.endsWith('/')) {
            directories.add(gitIgnoreKey(entry.slice(0, -1)))
        } else {
            files.add(gitIgnoreKey(entry))
        }
    }
    return { directories, files }
}

/** The environment for a read-only git query about the repository containing its cwd. */
function gitQueryEnv(): NodeJS.ProcessEnv {
    // A read-only query: do not take the locks `git status` and the like wait on.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
    // Inherited from a git hook or wrapper, these would point git at another repository.
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    delete env.GIT_INDEX_FILE
    return env
}

function firstLine(text: string): string {
    return (text.trim().split('\n', 1)[0] ?? '').slice(0, 200)
}

function describeSpawnError(error: Error, timeoutMs: number, maxOutputBytes: number): string {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT') {
        return `git timed out after ${timeoutMs}ms`
    }
    if (code === 'ENOBUFS') {
        return `git printed more than ${maxOutputBytes} bytes`
    }
    return `git could not be run: ${error.message}`
}

/**
 * Asks git which paths below `rootPath` it ignores. Blocks until git answers or the
 * timeout passes. Any failure — git is not installed, `rootPath` is not inside a work
 * tree, the command fails, takes too long or prints too much — is a result with the
 * reason, never an exception.
 */
export function listGitIgnoredPaths(rootPath: string, options: { timeoutMs?: number; maxOutputBytes?: number } = {}): GitIgnoredPathsResult {
    const timeoutMs = options.timeoutMs ?? GIT_IGNORED_PATHS_TIMEOUT_MS
    const maxOutputBytes = options.maxOutputBytes ?? GIT_IGNORED_PATHS_MAX_OUTPUT_BYTES
    let result: childProcess.SpawnSyncReturns<string>
    try {
        result = childProcess.spawnSync('git', GIT_IGNORED_PATHS_ARGS, {
            cwd: rootPath,
            env: gitQueryEnv(),
            // Piped, never inherited: the proxy's stdout is the JSON-RPC transport.
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding: 'utf8',
            timeout: timeoutMs,
            // The timeout bounds how long the proxy is held up, so it must not depend on
            // git honoring a request to stop.
            killSignal: 'SIGKILL',
            maxBuffer: maxOutputBytes,
            windowsHide: true
        })
    } catch (err: unknown) {
        return { ok: false, reason: `git could not be run: ${err instanceof Error ? err.message : String(err)}` }
    }

    if (result.error !== undefined) {
        return { ok: false, reason: describeSpawnError(result.error, timeoutMs, maxOutputBytes) }
    }
    if (result.status !== 0) {
        return { ok: false, reason: `git exit=${result.status ?? result.signal} ${firstLine(result.stderr ?? '')}`.trimEnd() }
    }

    const paths = parseGitIgnoredPaths(result.stdout ?? '')
    if (paths === null) {
        return { ok: false, reason: 'the workspace root is itself ignored by git' }
    }
    return { ok: true, paths }
}

export const GIT_WORK_TREE_ROOT_TIMEOUT_MS = 2_000

/**
 * The top directory of the git work tree containing `dirPath` (a linked worktree or a
 * submodule is its own work tree), or null when `dirPath` is not in one, is inside a
 * `.git` directory, or git cannot answer within the timeout. Blocks until git answers.
 *
 * git reports its top with symlinks resolved (`/private/tmp/…` on macOS for `/tmp/…`).
 * When climbing `dirPath` itself reaches the same directory, that spelling is returned
 * instead, so it still prefixes the paths and URIs the client sends.
 */
export function findGitWorkTreeRoot(dirPath: string, options: { timeoutMs?: number } = {}): string | null {
    let result: childProcess.SpawnSyncReturns<string>
    try {
        result = childProcess.spawnSync('git', ['rev-parse', '--show-toplevel', '--show-cdup'], {
            cwd: dirPath,
            env: gitQueryEnv(),
            // Piped, never inherited: the proxy's stdout is the JSON-RPC transport.
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding: 'utf8',
            timeout: options.timeoutMs ?? GIT_WORK_TREE_ROOT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            windowsHide: true
        })
    } catch {
        return null
    }
    if (result.error !== undefined || result.status !== 0) {
        return null
    }

    const [toplevel = '', cdup = ''] = (result.stdout ?? '').split('\n')
    if (toplevel.length === 0 || !path.isAbsolute(toplevel)) {
        return null
    }
    const climbed = path.resolve(dirPath, cdup)
    try {
        if (fs.realpathSync(climbed) === fs.realpathSync(toplevel)) {
            return climbed
        }
    } catch {
        // Fall back to git's own spelling.
    }
    return path.resolve(toplevel)
}
