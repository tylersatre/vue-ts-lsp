import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import type { InitializeParams } from 'vscode-languageserver-protocol'
import type { ProxyContext } from './proxy-context.js'
import type { PathAliasConfig } from './proxy-types.js'
import { GIT_IGNORE_RETRY_INTERVAL_MS, MAX_FALLBACK_SCAN_FILE_BYTES, WORKSPACE_SCAN_CACHE_TTL_MS, WORKSPACE_SCAN_SLICE_MS } from './proxy-types.js'
import { resolveProxyTsdk, uriToFilePath } from './proxy-utils.js'
import { deleteIdentifierIndexEntry, sweepIdentifierIndexCache } from './helpers/references.js'
import { loadWorkspaceConfig } from './config.js'
import { findGitWorkTreeRoot, gitIgnoreKey, listGitIgnoredPaths, type GitIgnoredPaths } from './git-ignore.js'
import { widenWorkspaceRoots, type WidenedWorkspaceRoots } from './helpers/workspace-root.js'
import { normalizeUriIdentity } from './helpers/uri.js'
import { RequestDeadlineExceededError, type RequestDeadline } from './helpers/request-deadline.js'
import * as logger from './logger.js'

/**
 * The fallback scans (references, workspace symbols) walk the workspace and read its
 * source files. These caches let the scans of a burst of requests share one directory
 * walk and one read per file. Entries are invalidated per-URI on document lifecycle
 * events and expire after a short TTL as a safety net for files changed outside the
 * editor.
 */
export interface WorkspaceScanCache {
    fileLists: Map<string, { files: string[]; cachedAt: number }>
    fileTexts: Map<string, { text: string | null; cachedAt: number }>
    /**
     * What git ignores below each workspace root. It lives and dies with `fileLists`: the
     * walk that fills a listing asks git once, and the walks of a burst share the answer.
     */
    gitIgnoredPaths: Map<string, { paths: GitIgnoredPaths; cachedAt: number }>
    /**
     * Roots git could not answer for. Document lifecycle events leave these alone: git is
     * asked again `GIT_IGNORE_RETRY_INTERVAL_MS` after it failed (or after a configuration
     * reload), so a missing or slow git is not waited for on every walk. `loggedReasons`
     * keeps a failure that repeats on each retry out of the log.
     */
    gitIgnoreUnavailable: Map<string, { failedAt: number; loggedReasons: Set<string> }>
    /**
     * Counts invalidations. A walk that gives up the event loop part-way compares it
     * before storing its result: what it saw before an invalidation may be out of date.
     */
    generation: number
}

export function createWorkspaceScanCache(): WorkspaceScanCache {
    return {
        fileLists: new Map(),
        fileTexts: new Map(),
        gitIgnoredPaths: new Map(),
        gitIgnoreUnavailable: new Map(),
        generation: 0
    }
}

function readCacheEntry<T>(cache: Map<string, T & { cachedAt: number }>, key: string): T | undefined {
    const entry = cache.get(key)
    if (entry === undefined) {
        return undefined
    }
    if (Date.now() - entry.cachedAt > WORKSPACE_SCAN_CACHE_TTL_MS) {
        cache.delete(key)
        return undefined
    }
    return entry
}

// Bounds resident memory, not correctness: one fallback scan can read the whole
// workspace, and nothing else evicts entries in an idle session.
const WORKSPACE_TEXT_CACHE_MAX_ENTRIES = 4096

function sweepExpiredEntries(cache: Map<string, { cachedAt: number }>): void {
    const now = Date.now()
    for (const [key, entry] of cache) {
        if (now - entry.cachedAt > WORKSPACE_SCAN_CACHE_TTL_MS) {
            cache.delete(key)
        }
    }
}

/**
 * Runs on every document lifecycle event. The file listing always resets because agents
 * create files on disk without a didOpen (the next lifecycle event is the only signal
 * that the directory contents may have changed), and with it what git ignores, which
 * those new files can change. Expired text entries are swept here so idle sessions don't
 * retain the whole workspace's source.
 */
export function invalidateWorkspaceCachesForUri(ctx: ProxyContext, uri: string): void {
    const identity = normalizeUriIdentity(uri)
    ctx.workspaceScanCache.generation += 1
    ctx.workspaceScanCache.fileTexts.delete(identity)
    ctx.workspaceScanCache.fileLists.clear()
    ctx.workspaceScanCache.gitIgnoredPaths.clear()
    sweepExpiredEntries(ctx.workspaceScanCache.fileTexts)
    deleteIdentifierIndexEntry(identity)
    sweepIdentifierIndexCache()
}

export function clearWorkspaceScanCaches(ctx: ProxyContext): void {
    ctx.workspaceScanCache.generation += 1
    ctx.workspaceScanCache.fileLists.clear()
    ctx.workspaceScanCache.fileTexts.clear()
    ctx.workspaceScanCache.gitIgnoredPaths.clear()
    ctx.workspaceScanCache.gitIgnoreUnavailable.clear()
    ctx.pathAliasConfigCache.clear()
}

export function getWorkspaceRootPathFromInitParams(params: InitializeParams | null): string | null {
    const rootUri = params?.rootUri ?? params?.workspaceFolders?.[0]?.uri ?? null
    return rootUri === null ? null : uriToFilePath(rootUri)
}

function typescriptLibIn(dirPath: string): { lib: string; hasTsserver: boolean } | null {
    const lib = path.join(dirPath, 'node_modules', 'typescript', 'lib')
    try {
        if (!fs.statSync(path.join(dirPath, 'node_modules', 'typescript')).isDirectory()) {
            return null
        }
    } catch {
        return null
    }
    return { lib, hasTsserver: fs.existsSync(path.join(lib, 'tsserver.js')) }
}

function realpathOrSelf(filePath: string): string {
    try {
        return fs.realpathSync(filePath)
    } catch {
        return path.resolve(filePath)
    }
}

/**
 * The client's `initialize` params with each workspace root widened to the top of its git
 * work tree (see helpers/workspace-root.ts for why). Every later use of the workspace root,
 * the children's included, goes through the result.
 */

export function widenInitParamsToGitWorkTree(params: InitializeParams): WidenedWorkspaceRoots {
    const home = os.homedir()
    const realHome = realpathOrSelf(home)
    return widenWorkspaceRoots(params, {
        // The home directory is refused however either side is spelled: HOME is often a
        // symlinked spelling (/home -> /var/home) of the directory git reports.
        findWorkTreeRoot: (dirPath) => {
            const top = findGitWorkTreeRoot(dirPath)
            return top !== null && realpathOrSelf(top) === realHome ? null : top
        },
        refusedRoots: [home],
        typescriptLibIn,
        proxyTsdk: resolveProxyTsdk()
    })
}

export function getWorkspaceRootPath(ctx: ProxyContext): string | null {
    return getWorkspaceRootPathFromInitParams(ctx.savedInitParams)
}

export function isIgnoredWorkspaceDirectory(ctx: ProxyContext, rootPath: string, dirPath: string): boolean {
    if (ctx.workspaceConfig.ignoreDirectories.length === 0) {
        return false
    }

    const relativePath = path.relative(rootPath, dirPath)
    if (relativePath.length === 0 || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return false
    }

    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    return ctx.workspaceConfig.ignoreDirectories.includes(normalizedRelativePath)
}

/**
 * The directory whose `.claude/vue-ts-lsp.json` applies: the nearest one that has the file,
 * from the client's own root up to the (possibly widened) workspace root; the workspace
 * root when none has it.
 */
function workspaceConfigDirectory(workspaceRootPath: string, clientRootPath: string | null): string {
    if (clientRootPath === null || !isSameOrInside(workspaceRootPath, clientRootPath)) {
        return workspaceRootPath
    }
    let dir = clientRootPath
    for (;;) {
        if (fs.existsSync(path.join(dir, '.claude', 'vue-ts-lsp.json')) || path.resolve(dir) === path.resolve(workspaceRootPath)) {
            return dir
        }
        const parent = path.dirname(dir)
        if (parent === dir) {
            return workspaceRootPath
        }
        dir = parent
    }
}

/**
 * Loads `.claude/vue-ts-lsp.json` (see workspaceConfigDirectory). `clientRootPath` is the
 * root the client sent, before widening. `ignoreDirectories` entries are relative to the
 * directory holding `.claude`; they are stored relative to the workspace root the scans use.
 */
export function applyWorkspaceConfigFromInitParams(ctx: ProxyContext, params: InitializeParams, clientRootPath: string | null = null): void {
    const workspaceRootPath = getWorkspaceRootPathFromInitParams(params)
    ctx.workspaceConfig = { ignoreDirectories: [], logLevel: null }
    // Config affects what the scans see (ignoreDirectories, path aliases) — start fresh.
    clearWorkspaceScanCaches(ctx)
    if (workspaceRootPath === null) {
        logger.debug('proxy', 'workspace config skipped reason=no-workspace-root')
        return
    }

    const configDirectory = workspaceConfigDirectory(workspaceRootPath, clientRootPath)
    const result = loadWorkspaceConfig(configDirectory)
    const prefix = path.relative(workspaceRootPath, configDirectory).replace(/\\/g, '/')
    ctx.workspaceConfig =
        prefix.length === 0 ? result.config : { ...result.config, ignoreDirectories: result.config.ignoreDirectories.map((entry) => `${prefix}/${entry}`) }
    for (const warning of result.warnings) {
        logger.warn('proxy', `workspace config ${warning}`)
    }
    if (ctx.crashOptions?.cliLogLevel == null && result.config.logLevel !== null) {
        logger.setLogLevel(result.config.logLevel)
    }

    logger.debug(
        'proxy',
        `workspace config path=${result.path ?? '-'} ignoreDirectories=${ctx.workspaceConfig.ignoreDirectories.length} logLevel=${ctx.workspaceConfig.logLevel ?? '-'} cliOverride=${ctx.crashOptions?.cliLogLevel ?? '-'}`
    )
}

export function loadPathAliasConfigs(ctx: ProxyContext, rootPath: string): PathAliasConfig[] {
    const cached = ctx.pathAliasConfigCache.get(rootPath)
    if (cached !== undefined) {
        return cached
    }

    const configs: PathAliasConfig[] = []
    for (const configName of ['tsconfig.json', 'jsconfig.json']) {
        const configPath = path.join(rootPath, configName)
        if (!fs.existsSync(configPath)) {
            continue
        }

        const readResult = ts.readConfigFile(configPath, ts.sys.readFile)
        if (readResult.error !== undefined || readResult.config === undefined) {
            continue
        }

        // Let TypeScript resolve extends (including package configs) and preserve
        // the directory where relative options were declared. Only options are
        // needed here: do not enumerate an entire project's input files.
        const { options: compilerOptions } = ts.parseJsonConfigFileContent(
            readResult.config,
            { ...ts.sys, readDirectory: () => [] },
            path.dirname(configPath),
            undefined,
            configPath
        )
        if (compilerOptions.baseUrl === undefined && compilerOptions.paths === undefined) {
            continue
        }

        // TypeScript retains pathsBasePath for paths inherited without baseUrl.
        const pathsBasePath = typeof compilerOptions.pathsBasePath === 'string' ? compilerOptions.pathsBasePath : path.dirname(configPath)
        configs.push({
            baseUrl: compilerOptions.baseUrl ?? pathsBasePath,
            paths: compilerOptions.paths ?? {}
        })
    }

    ctx.pathAliasConfigCache.set(rootPath, configs)
    return configs
}

export function resolveFileCandidate(basePath: string): string | null {
    // Runtime import extensions can refer to TypeScript source even when emitted
    // JavaScript is present beside it. Match TypeScript's extension substitution
    // before falling back to the ordinary Vue/extensionless candidate scan.
    const extension = path.extname(basePath)
    const sourceExtensions: Record<string, string[]> = {
        '.js': ['.ts', '.tsx', '.d.ts', '.js', '.jsx'],
        '.jsx': ['.tsx', '.ts', '.d.ts', '.jsx', '.js'],
        '.mjs': ['.mts', '.d.mts', '.mjs'],
        '.cjs': ['.cts', '.d.cts', '.cjs']
    }
    const substitutions = sourceExtensions[extension]?.map((candidateExtension) => basePath.slice(0, -extension.length) + candidateExtension) ?? []
    const candidates = new Set<string>([
        ...substitutions,
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        `${basePath}.js`,
        `${basePath}.jsx`,
        `${basePath}.d.ts`,
        `${basePath}.vue`,
        path.join(basePath, 'index.ts'),
        path.join(basePath, 'index.tsx'),
        path.join(basePath, 'index.js'),
        path.join(basePath, 'index.jsx'),
        path.join(basePath, 'index.d.ts'),
        path.join(basePath, 'index.vue')
    ])

    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate
        }
    }

    return null
}

export function applyPathPattern(pattern: string, target: string, specifier: string): string | null {
    const wildcardIndex = pattern.indexOf('*')
    if (wildcardIndex < 0) {
        return pattern === specifier ? target : null
    }

    const prefix = pattern.slice(0, wildcardIndex)
    const suffix = pattern.slice(wildcardIndex + 1)
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) {
        return null
    }

    const middle = specifier.slice(prefix.length, specifier.length - suffix.length)
    return target.replace('*', middle)
}

/**
 * The alias configs of the nearest directory with a tsconfig.json or jsconfig.json, from
 * `fromDir` up to the workspace root, as tsserver picks a file's project — the root may be
 * a git top above the project's own tsconfig.json (see widenInitParamsToGitWorkTree). A
 * nearer config without aliases ends the search. A file outside the root uses the root's.
 */
function nearestPathAliasConfigs(ctx: ProxyContext, fromDir: string, rootPath: string): PathAliasConfig[] {
    if (!isSameOrInside(rootPath, fromDir)) {
        return loadPathAliasConfigs(ctx, rootPath)
    }
    let dir = fromDir
    for (;;) {
        if (path.resolve(dir) === path.resolve(rootPath) || fs.existsSync(path.join(dir, 'tsconfig.json')) || fs.existsSync(path.join(dir, 'jsconfig.json'))) {
            return loadPathAliasConfigs(ctx, dir)
        }
        const parent = path.dirname(dir)
        if (parent === dir) {
            return loadPathAliasConfigs(ctx, rootPath)
        }
        dir = parent
    }
}

function isSameOrInside(ancestor: string, dirPath: string): boolean {
    const relative = path.relative(ancestor, dirPath)
    return !relative.startsWith('..') && !path.isAbsolute(relative)
}

export function resolveWorkspaceModuleSpecifier(ctx: ProxyContext, requestUri: string, moduleSpecifier: string): string | null {
    const requestPath = uriToFilePath(requestUri)
    if (requestPath === null) {
        return null
    }

    if (moduleSpecifier.startsWith('.')) {
        return resolveFileCandidate(path.resolve(path.dirname(requestPath), moduleSpecifier))
    }

    if (path.isAbsolute(moduleSpecifier)) {
        return resolveFileCandidate(moduleSpecifier)
    }

    const workspaceRootPath = getWorkspaceRootPath(ctx)
    if (workspaceRootPath === null) {
        return null
    }

    for (const config of nearestPathAliasConfigs(ctx, path.dirname(requestPath), workspaceRootPath)) {
        for (const [pattern, targets] of Object.entries(config.paths)) {
            for (const target of targets) {
                const mapped = applyPathPattern(pattern, target, moduleSpecifier)
                if (mapped === null) {
                    continue
                }
                const resolved = resolveFileCandidate(path.resolve(config.baseUrl, mapped))
                if (resolved !== null) {
                    return resolved
                }
            }
        }
    }

    return null
}

const SKIPPED_WORKSPACE_DIRECTORIES = new Set(['.git', '.cache', '.idea', '.next', '.nuxt', '.turbo', '.vite', 'coverage', 'dist', 'node_modules', 'tmp'])
const WORKSPACE_SOURCE_FILE_PATTERN = /\.(?:vue|[cm]?[jt]sx?)$/i

/**
 * What git ignores below the workspace root, or null when the scans go without: the root
 * is not in a git work tree, or git is missing, failed or took too long. A failure is
 * never an error for the request being served; git is asked again after
 * `GIT_IGNORE_RETRY_INTERVAL_MS`, and each distinct reason is logged once.
 */
function getGitIgnoredPaths(ctx: ProxyContext, rootPath: string): GitIgnoredPaths | null {
    const cache = ctx.workspaceScanCache
    const failure = cache.gitIgnoreUnavailable.get(rootPath)
    if (failure !== undefined) {
        const sinceFailureMs = Date.now() - failure.failedAt
        // A clock that moved backwards says nothing about how long ago that was: ask again.
        if (sinceFailureMs >= 0 && sinceFailureMs < GIT_IGNORE_RETRY_INTERVAL_MS) {
            return null
        }
    }
    const cached = readCacheEntry(cache.gitIgnoredPaths, rootPath)
    if (cached !== undefined) {
        return cached.paths
    }

    const result = listGitIgnoredPaths(rootPath)
    if (!result.ok) {
        const loggedReasons = failure?.loggedReasons ?? new Set<string>()
        cache.gitIgnoreUnavailable.set(rootPath, { failedAt: Date.now(), loggedReasons })
        if (!loggedReasons.has(result.reason)) {
            loggedReasons.add(result.reason)
            logger.debug('proxy', `workspace scan gitignore unavailable, scanning without it root=${rootPath} reason=${result.reason}`)
        }
        return null
    }
    if (failure !== undefined) {
        cache.gitIgnoreUnavailable.delete(rootPath)
        logger.debug('proxy', `workspace scan gitignore available again root=${rootPath}`)
    }
    cache.gitIgnoredPaths.set(rootPath, { paths: result.paths, cachedAt: Date.now() })
    return result.paths
}

/**
 * Whether a fallback scan leaves this file out for its size. The size comes from a stat,
 * so the file is never read to find out. A document the client has open is scanned from
 * the document store whatever its size on disk.
 */
function isOversizedForFallbackScan(ctx: ProxyContext, filePath: string): boolean {
    let size: number
    try {
        size = fs.statSync(filePath).size
    } catch {
        // Reading it will fail the same way; the scans already handle that.
        return false
    }
    return size > MAX_FALLBACK_SCAN_FILE_BYTES && ctx.documentStore.get(pathToFileURL(filePath).href) === undefined
}

/**
 * The directory walk behind the listing: the source files a fallback scan reads. It
 * leaves out what git ignores (the client drops results in gitignored locations anyway),
 * the built-in and configured directories, and files too large to be source. It pauses
 * before each directory it reads, so the listing can give up the event loop there, and
 * returns the files at the end.
 */
function* walkWorkspaceSourceFiles(ctx: ProxyContext, rootPath: string): Generator<void, string[], void> {
    const gitIgnored = getGitIgnoredPaths(ctx, rootPath)
    const files: string[] = []
    // `relative` is the path below the root with `/` separators, as git prints it.
    const stack = [{ directory: rootPath, relative: '' }]
    let gitIgnoredDirectories = 0
    let gitIgnoredFiles = 0
    let oversizedFiles = 0

    while (stack.length > 0) {
        yield
        const current = stack.pop()!
        let entries: fs.Dirent[]
        try {
            entries = fs.readdirSync(current.directory, { withFileTypes: true })
        } catch {
            continue
        }

        for (const entry of entries) {
            const fullPath = path.join(current.directory, entry.name)
            const relativePath = current.relative.length === 0 ? entry.name : `${current.relative}/${entry.name}`
            if (entry.isDirectory()) {
                if (SKIPPED_WORKSPACE_DIRECTORIES.has(entry.name) || isIgnoredWorkspaceDirectory(ctx, rootPath, fullPath)) {
                    continue
                }
                if (gitIgnored !== null && gitIgnored.directories.has(gitIgnoreKey(relativePath))) {
                    gitIgnoredDirectories += 1
                    continue
                }
                stack.push({ directory: fullPath, relative: relativePath })
                continue
            }

            if (!entry.isFile() || !WORKSPACE_SOURCE_FILE_PATTERN.test(entry.name)) {
                continue
            }
            if (gitIgnored !== null && gitIgnored.files.has(gitIgnoreKey(relativePath))) {
                gitIgnoredFiles += 1
                continue
            }
            if (isOversizedForFallbackScan(ctx, fullPath)) {
                oversizedFiles += 1
                continue
            }
            files.push(fullPath)
        }
    }

    if (gitIgnoredDirectories + gitIgnoredFiles + oversizedFiles > 0) {
        logger.debug(
            'proxy',
            `workspace file listing files=${files.length} skipped gitIgnoredDirectories=${gitIgnoredDirectories} gitIgnoredFiles=${gitIgnoredFiles} oversizedFiles=${oversizedFiles} (over ${MAX_FALLBACK_SCAN_FILE_BYTES} bytes)`
        )
    }
    return files
}

/**
 * Paces a whole-workspace scan that runs for one client request. The scan calls
 * `checkpoint()` between units of work (a directory, a file): it rejects with the
 * request's deadline error once the deadline has passed, and gives the event loop a turn
 * whenever the scan has run for `sliceMs` without one, so the proxy keeps answering other
 * requests and forwarding notifications while a large workspace is scanned.
 */
export class WorkspaceScanSlice {
    private sliceStartedAt = Date.now()

    constructor(
        private readonly deadline?: RequestDeadline,
        private readonly sliceMs: number = WORKSPACE_SCAN_SLICE_MS
    ) {}

    async checkpoint(): Promise<void> {
        this.deadline?.throwIfExpired()
        const sliceElapsedMs = Date.now() - this.sliceStartedAt
        // A clock that moved backwards says nothing about how long the slice ran: yield.
        if (sliceElapsedMs >= 0 && sliceElapsedMs < this.sliceMs) {
            return
        }

        await new Promise<void>((resolve) => setImmediate(resolve))
        // Whatever ran in between may have taken the rest of the request's time.
        this.deadline?.throwIfExpired()
        this.sliceStartedAt = Date.now()
    }
}

/**
 * The workspace source files a fallback scan reads, for a client request: cached, and
 * walked with one checkpoint per directory.
 */
export async function listWorkspaceSourceFilesSliced(ctx: ProxyContext, rootPath: string, slice: WorkspaceScanSlice): Promise<string[]> {
    const cached = readCacheEntry(ctx.workspaceScanCache.fileLists, rootPath)
    if (cached !== undefined) {
        return cached.files
    }

    const generation = ctx.workspaceScanCache.generation
    const walk = walkWorkspaceSourceFiles(ctx, rootPath)
    let directoriesRead = 0
    let step = walk.next()
    while (step.done !== true) {
        try {
            await slice.checkpoint()
        } catch (err: unknown) {
            if (err instanceof RequestDeadlineExceededError) {
                logger.debug('proxy', `${err.method} workspace file listing abandoned at the request deadline directories=${directoriesRead}`)
            }
            throw err
        }
        step = walk.next()
        directoriesRead += 1
    }

    const files = step.value
    // Invalidated while the walk was paused: a directory read before that may have
    // changed since, so this listing serves this request only.
    if (ctx.workspaceScanCache.generation === generation) {
        ctx.workspaceScanCache.fileLists.set(rootPath, { files, cachedAt: Date.now() })
    }
    return files
}

/**
 * Calls `visit` with the URI of every workspace source file, in listing order, with a
 * checkpoint before each file. Rejects with the deadline error when the deadline passes;
 * what `visit` collected until then is incomplete and must not be used as a result.
 */
export async function forEachWorkspaceSourceFileSliced(
    ctx: ProxyContext,
    rootPath: string,
    slice: WorkspaceScanSlice,
    scanName: string,
    visit: (uri: string) => void
): Promise<void> {
    const files = await listWorkspaceSourceFilesSliced(ctx, rootPath, slice)
    let scanned = 0
    try {
        for (const filePath of files) {
            await slice.checkpoint()
            visit(pathToFileURL(filePath).href)
            scanned += 1
        }
    } catch (err: unknown) {
        if (err instanceof RequestDeadlineExceededError) {
            logger.debug('proxy', `${scanName} abandoned at the request deadline scanned=${scanned}/${files.length}`)
        }
        throw err
    }
}

export function getDocumentText(ctx: ProxyContext, uri: string): string | null {
    const doc = ctx.documentStore.get(uri)
    if (doc !== undefined) {
        return doc.content
    }

    const identity = normalizeUriIdentity(uri)
    const cached = readCacheEntry(ctx.workspaceScanCache.fileTexts, identity)
    if (cached !== undefined) {
        return cached.text
    }

    const filePath = uriToFilePath(uri)
    if (filePath === null) {
        return null
    }

    let text: string | null
    try {
        text = fs.readFileSync(filePath, 'utf8')
    } catch {
        text = null
    }
    if (ctx.workspaceScanCache.fileTexts.size >= WORKSPACE_TEXT_CACHE_MAX_ENTRIES) {
        sweepExpiredEntries(ctx.workspaceScanCache.fileTexts)
        if (ctx.workspaceScanCache.fileTexts.size >= WORKSPACE_TEXT_CACHE_MAX_ENTRIES) {
            ctx.workspaceScanCache.fileTexts.clear()
        }
    }
    ctx.workspaceScanCache.fileTexts.set(identity, { text, cachedAt: Date.now() })
    return text
}
