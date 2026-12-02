import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { InitializeParams, WorkspaceFolder } from 'vscode-languageserver-protocol'

/**
 * Claude Code sends its working directory as the workspace root, and that directory
 * follows `cd`, so it can be any folder inside a project. vtsls hands each workspace
 * folder to tsserver as `projectRootPath`, and tsserver stops looking for a tsconfig.json
 * there: a session rooted in a subfolder loses the project's tsconfig.json (its `paths`,
 * its `include` of `.vue` files) and its files land in an inferred project. The root is
 * therefore widened to the top of the git work tree that contains it.
 */

export interface WorkspaceRootWidening {
    from: string
    to: string
}

export interface WidenWorkspaceRootsDeps {
    /** The top of the git work tree containing a directory, or null. */
    findWorkTreeRoot: (dirPath: string) => string | null
    /** Directories never used as a widened root: the home directory and the filesystem root. */
    refusedRoots: readonly string[]
    /** The `lib` directory of `typescript` installed in `dirPath`'s node_modules, if any. */
    typescriptLibIn: (dirPath: string) => { lib: string; hasTsserver: boolean } | null
    /** The proxy's own TypeScript `lib` (the fallback vtsls runs), or null. */
    proxyTsdk: string | null
}

export interface WidenedWorkspaceRoots {
    params: InitializeParams
    widened: WorkspaceRootWidening[]
    /**
     * Set only when the first root was widened: the TypeScript `lib` vtsls should run
     * (`typescript.tsdk`), the nearest one to the client's own root (see nearestWorkspaceTsdk).
     */
    workspaceTsdk: string | null
}

function filePathOf(uri: string): string | null {
    if (!uri.startsWith('file:')) {
        return null
    }
    try {
        return fileURLToPath(uri)
    } catch {
        return null
    }
}

function isStrictAncestor(ancestor: string, dirPath: string): boolean {
    const relative = path.relative(ancestor, dirPath)
    return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * The TypeScript for vtsls once its workspace folder is `toDir`: the nearest
 * node_modules/typescript from `fromDir` up to `toDir`, the way Node resolves a package.
 * vtsls itself looks only in `<folder>/node_modules/typescript`, so without the pin a
 * TypeScript installed in the client's root would be lost. When the client's root has one,
 * this is the same TypeScript vtsls ran before widening; when only a parent folder has one,
 * that one is used where vtsls used to fall back to the proxy's own TypeScript. A nearest
 * TypeScript without tsserver.js (7.x), which vtsls skips, maps to the proxy's own, as before.
 */
function nearestWorkspaceTsdk(fromDir: string, toDir: string, deps: WidenWorkspaceRootsDeps): string | null {
    let dir = fromDir
    for (;;) {
        const found = deps.typescriptLibIn(dir)
        if (found !== null) {
            return found.hasTsserver ? found.lib : deps.proxyTsdk
        }
        if (path.resolve(dir) === path.resolve(toDir)) {
            return null
        }
        const parent = path.dirname(dir)
        if (parent === dir) {
            return null
        }
        dir = parent
    }
}

/**
 * Rewrites `rootUri`, `rootPath` and `workspaceFolders` so that each local root that lies
 * below the top of its git work tree becomes that top. Roots outside git, already at the
 * top, not `file:` URIs, or whose top is a refused directory are left as they are.
 * Workspace folders that widen to the same directory are merged.
 */
export function widenWorkspaceRoots(params: InitializeParams, deps: WidenWorkspaceRootsDeps): WidenedWorkspaceRoots {
    const refused = new Set(deps.refusedRoots.map((root) => path.resolve(root)))
    const tops = new Map<string, string | null>()
    const widened: WorkspaceRootWidening[] = []

    const widenPath = (dirPath: string): string | null => {
        let top = tops.get(dirPath)
        if (top === undefined) {
            top = deps.findWorkTreeRoot(dirPath)
            if (top !== null && (!isStrictAncestor(top, dirPath) || refused.has(path.resolve(top)) || path.parse(top).root === top)) {
                top = null
            }
            tops.set(dirPath, top)
            if (top !== null) {
                widened.push({ from: dirPath, to: top })
            }
        }
        return top
    }

    const widenUri = (uri: string): { uri: string; top: string | null; from: string | null } => {
        const dirPath = filePathOf(uri)
        if (dirPath === null) {
            return { uri, top: null, from: null }
        }
        const top = widenPath(dirPath)
        return top === null ? { uri, top: null, from: dirPath } : { uri: pathToFileURL(top).href, top, from: dirPath }
    }

    let workspaceTsdk: string | null = null
    let tsdkDecided = false
    const decideTsdk = (from: string | null, top: string | null): void => {
        if (tsdkDecided) {
            return
        }
        tsdkDecided = true
        if (from !== null && top !== null) {
            workspaceTsdk = nearestWorkspaceTsdk(from, top, deps)
        }
    }

    const next: InitializeParams = { ...params }

    if (typeof params.rootUri === 'string') {
        const result = widenUri(params.rootUri)
        next.rootUri = result.uri
        decideTsdk(result.from, result.top)
    }

    if (typeof params.rootPath === 'string') {
        next.rootPath = widenPath(params.rootPath) ?? params.rootPath
    }

    if (Array.isArray(params.workspaceFolders)) {
        const seen = new Set<string>()
        const folders: WorkspaceFolder[] = []
        for (const folder of params.workspaceFolders) {
            const result = widenUri(folder.uri)
            decideTsdk(result.from, result.top)
            if (seen.has(result.uri)) {
                continue
            }
            seen.add(result.uri)
            folders.push(result.top === null ? folder : { uri: result.uri, name: path.basename(result.top) })
        }
        next.workspaceFolders = folders
    }

    return { params: next, widened, workspaceTsdk }
}
