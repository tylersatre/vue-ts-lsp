import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'

/**
 * Real git repositories in temporary directories, for the tests of what the proxy's
 * fallback scans skip. The developer's own git configuration (a global excludes file,
 * for one) is kept out: `isolateGitConfig` points git at an empty global configuration
 * for the test and for the proxy code it runs, which inherits `process.env`.
 */

export interface GitConfigIsolation {
    /** The file `core.excludesFile` points at; write patterns to it to test global excludes. */
    globalExcludesPath: string
    remove(): void
}

/** Call from `beforeEach`; `vi.unstubAllEnvs()` and `remove()` belong in `afterEach`. */
export function isolateGitConfig(): GitConfigIsolation {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-git-config-'))
    const globalExcludesPath = path.join(directory, 'global-excludes')
    const globalConfigPath = path.join(directory, 'gitconfig')
    fs.writeFileSync(globalExcludesPath, '')
    fs.writeFileSync(globalConfigPath, `[core]\n\texcludesFile = ${globalExcludesPath.replace(/\\/g, '/')}\n`)
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfigPath)
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    // git's messages are matched in a few tests.
    vi.stubEnv('LC_ALL', 'C')
    return { globalExcludesPath, remove: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

export function git(cwd: string, ...args: string[]): string {
    return childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function initGitRepository(directory: string): void {
    git(directory, 'init', '--quiet')
}

/** Writes a file below `root`, creating its directories. Returns the absolute path. */
export function writeWorkspaceFile(root: string, relativePath: string, text: string): string {
    const filePath = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, text)
    return filePath
}

/**
 * Puts an executable named `git` that runs `script` (POSIX sh) first on the PATH, for
 * the failures a real git cannot be made to produce on demand. Not for Windows.
 */
export function stubGitExecutable(directory: string, script: string): void {
    fs.mkdirSync(directory, { recursive: true })
    const executable = path.join(directory, 'git')
    fs.writeFileSync(executable, `#!/bin/sh\n${script}\n`)
    fs.chmodSync(executable, 0o755)
    vi.stubEnv('PATH', directory)
}
