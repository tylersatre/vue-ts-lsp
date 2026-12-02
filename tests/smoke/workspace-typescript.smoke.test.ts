import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node'
import { setupProxy } from '@src/proxy.js'
import { spawnServer, vtslsCommand, vueLsCommand } from '@src/spawn.js'
import { smokeEnabled } from './fixture-workspace.js'

const SMOKE_TIMEOUT_MS = 45_000
const smokeDescribe = smokeEnabled ? describe.sequential : describe.skip
const VALUE_TEXT = 'export const answer: number = 42\n'
const TSSERVER_PATH_LOG = '[vtsls] Using tsserver from: '
/** The `lib` directory of the TypeScript the proxy itself depends on. */
const PROXY_TYPESCRIPT_LIB = path.dirname(createRequire(import.meta.url).resolve('typescript'))

interface WorkspaceHarness {
    root: string
    client: MessageConnection
    valueUri: string
    /** Version of the tsserver vtsls is running, asked of tsserver itself. */
    tsserverVersion: () => Promise<string>
    /** Path of the tsserver.js vtsls reported starting. */
    tsserverPath: () => Promise<string>
}

// Filled as each resource is created, so a harness that fails half-way is still torn down.
const cleanups: Array<() => void | Promise<void>> = []

/** What `npm i -D typescript` installs since 7.0: a `lib` with no `tsserver.js` or `typescript.js`. */
function installTypeScript7Shape(root: string): void {
    const lib = path.join(root, 'node_modules', 'typescript', 'lib')
    fs.mkdirSync(lib, { recursive: true })
    fs.writeFileSync(path.join(lib, '..', 'package.json'), JSON.stringify({ name: 'typescript', version: '7.0.2', bin: { tsc: './bin/tsc' } }))
    fs.writeFileSync(path.join(lib, 'tsc.js'), '')
    fs.writeFileSync(path.join(lib, 'getExePath.js'), '')
    fs.writeFileSync(path.join(lib, 'version.cjs'), "module.exports = { version: '7.0.2' }\n")
}

/** A workspace TypeScript vtsls can run: the proxy's own copy, linked into the workspace. */
function linkUsableTypeScript(root: string): void {
    fs.mkdirSync(path.join(root, 'node_modules'))
    fs.symlinkSync(path.dirname(PROXY_TYPESCRIPT_LIB), path.join(root, 'node_modules', 'typescript'), 'junction')
}

async function createWorkspaceHarness(prepare: (root: string) => void): Promise<WorkspaceHarness> {
    // realpath: tsserver reports resolved paths, and the macOS temp directory is a symlink.
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-workspace-ts-')))
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] }))
    fs.writeFileSync(path.join(root, 'src', 'value.ts'), VALUE_TEXT)
    prepare(root)

    const upstreamToProxy = new PassThrough()
    const proxyToUpstream = new PassThrough()
    const client = createMessageConnection(new StreamMessageReader(proxyToUpstream), new StreamMessageWriter(upstreamToProxy))
    const server = createMessageConnection(new StreamMessageReader(upstreamToProxy), new StreamMessageWriter(proxyToUpstream))
    const { command: vtslsBin, args: vtslsArgs } = vtslsCommand()
    const vtsls = spawnServer(vtslsBin, vtslsArgs)
    cleanups.push(() => {
        vtsls.kill()
        vtsls.conn.dispose()
    })
    const { command: vueLsBin, args: vueLsArgs } = vueLsCommand()
    const vueLs = spawnServer(vueLsBin, vueLsArgs)
    cleanups.push(() => {
        vueLs.kill()
        vueLs.conn.dispose()
    })
    cleanups.push(() => {
        client.dispose()
        server.dispose()
    })

    const tsserverPaths: string[] = []
    client.onNotification('textDocument/publishDiagnostics', () => {})
    client.onNotification('window/showMessage', () => {})
    client.onNotification('window/logMessage', (params: { message?: string }) => {
        if (params.message?.startsWith(TSSERVER_PATH_LOG)) {
            tsserverPaths.push(params.message.slice(TSSERVER_PATH_LOG.length).trim())
        }
    })
    setupProxy(server, vtsls.conn, vueLs.conn, { killVtsls: vtsls.kill, killVueLs: vueLs.kill })
    server.listen()
    client.listen()

    const rootUri = pathToFileURL(root).href
    const valueUri = pathToFileURL(path.join(root, 'src', 'value.ts')).href
    await client.sendRequest('initialize', {
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(root) }],
        capabilities: {}
    })
    // Registered last so it runs first: ask for a clean shutdown before the kills above.
    cleanups.push(async () => {
        try {
            await client.sendRequest('shutdown')
        } catch {
            // the children are killed either way
        }
    })
    client.sendNotification('initialized', {})
    client.sendNotification('textDocument/didOpen', {
        textDocument: { uri: valueUri, languageId: 'typescript', version: 1, text: VALUE_TEXT }
    })

    return {
        root,
        client,
        valueUri,
        tsserverVersion: async () => {
            const response = (await vtsls.conn.sendRequest('workspace/executeCommand', {
                command: 'typescript.tsserverRequest',
                arguments: ['status', {}]
            })) as { body?: { version?: string } }
            return response.body?.version ?? 'unknown'
        },
        tsserverPath: async () => {
            const deadline = Date.now() + 10_000
            while (tsserverPaths.length === 0) {
                if (Date.now() > deadline) throw new Error('vtsls never reported which tsserver it started')
                await new Promise((resolve) => setTimeout(resolve, 50))
            }
            return tsserverPaths[tsserverPaths.length - 1]!
        }
    }
}

smokeDescribe('tsserver chosen for the workspace', () => {
    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) {
            await cleanup()
        }
    })

    it(
        "runs the proxy's own TypeScript when the workspace has TypeScript 7 installed",
        async () => {
            const harness = await createWorkspaceHarness(installTypeScript7Shape)

            expect(await harness.tsserverVersion()).toBe(ts.version)
            expect(await harness.tsserverPath()).toBe(path.join(PROXY_TYPESCRIPT_LIB, 'tsserver.js'))

            const hover = await harness.client.sendRequest('textDocument/hover', {
                textDocument: { uri: harness.valueUri },
                position: { line: 0, character: 14 }
            })
            expect(JSON.stringify(hover)).toContain('const answer: number')
        },
        SMOKE_TIMEOUT_MS
    )

    it(
        "runs the proxy's own TypeScript when the workspace has no TypeScript installed",
        async () => {
            const harness = await createWorkspaceHarness(() => {})

            expect(await harness.tsserverVersion()).toBe(ts.version)
            expect(await harness.tsserverPath()).toBe(path.join(PROXY_TYPESCRIPT_LIB, 'tsserver.js'))
        },
        SMOKE_TIMEOUT_MS
    )

    it(
        "runs the workspace's TypeScript when it ships a tsserver.js",
        async () => {
            const harness = await createWorkspaceHarness(linkUsableTypeScript)

            await harness.tsserverVersion()
            expect(await harness.tsserverPath()).toBe(path.join(harness.root, 'node_modules', 'typescript', 'lib', 'tsserver.js'))
        },
        SMOKE_TIMEOUT_MS
    )
})
