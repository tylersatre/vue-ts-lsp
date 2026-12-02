import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node'
import { setupProxy } from '@src/proxy.js'
import { spawnServer, vtslsCommand, vueLsCommand } from '@src/spawn.js'
import { FIXTURE_NODE_MODULES, positionOf, smokeEnabled } from './fixture-workspace.js'
import { initGitRepository, isolateGitConfig, writeWorkspaceFile, type GitConfigIsolation } from '../helpers/git-workspace.js'

// The report this guards against: Claude Code started the proxy in a subfolder of a project
// (its working directory follows `cd`), vtsls handed that folder to tsserver as
// projectRootPath, tsserver never found the tsconfig.json above it, and `paths` aliases in
// .vue files stopped resolving. The layout mirrors that project: tsconfig.json at the git
// top with `paths` relative to it and no baseUrl, sources two levels down.

const SMOKE_TIMEOUT_MS = 60_000
const smokeDescribe = smokeEnabled ? describe.sequential : describe.skip
const TSSERVER_PATH_LOG = '[vtsls] Using tsserver from: '

const FOCUS_TEXT = 'export function useFocus(target: string): string {\n    return target\n}\n'
const PANEL_TEXT = `<template>
  <div>{{ label }}</div>
</template>

<script setup lang="ts">
import { useFocus } from 'App/composables/useFocus'

const label = useFocus('panel')
</script>
`

const cleanups: Array<() => void | Promise<void>> = []

smokeDescribe('workspace root below the project tsconfig.json', () => {
    let gitConfig: GitConfigIsolation

    beforeEach(() => {
        gitConfig = isolateGitConfig()
    })

    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) {
            await cleanup()
        }
        vi.unstubAllEnvs()
        gitConfig.remove()
    })

    it(
        'resolves tsconfig paths aliases in a .vue file when the client root is a subfolder',
        async () => {
            const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-root-widening-')))
            cleanups.push(() => fs.rmSync(top, { recursive: true, force: true }))
            writeWorkspaceFile(
                top,
                'tsconfig.json',
                JSON.stringify({
                    compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler', paths: { 'App/*': ['./web/js/*'] } },
                    include: ['web/js/**/*.ts', 'web/js/**/*.vue']
                })
            )
            const focusPath = writeWorkspaceFile(top, 'web/js/composables/useFocus.ts', FOCUS_TEXT)
            const panelPath = writeWorkspaceFile(top, 'web/js/components/Panel.vue', PANEL_TEXT)
            // vue and typescript, from the smoke fixture.
            fs.symlinkSync(path.dirname(FIXTURE_NODE_MODULES), path.join(top, 'node_modules'), 'junction')
            initGitRepository(top)

            const upstreamToProxy = new PassThrough()
            const proxyToUpstream = new PassThrough()
            const client = createMessageConnection(new StreamMessageReader(proxyToUpstream), new StreamMessageWriter(upstreamToProxy))
            const server = createMessageConnection(new StreamMessageReader(upstreamToProxy), new StreamMessageWriter(proxyToUpstream))
            const { command: vtslsBin, args: vtslsArgs } = vtslsCommand()
            const vtsls = spawnServer(vtslsBin, vtslsArgs)
            const { command: vueLsBin, args: vueLsArgs } = vueLsCommand()
            const vueLs = spawnServer(vueLsBin, vueLsArgs)
            cleanups.push(() => {
                vtsls.kill()
                vtsls.conn.dispose()
                vueLs.kill()
                vueLs.conn.dispose()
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

            const clientRoot = path.join(top, 'web', 'js')
            const clientRootUri = pathToFileURL(clientRoot).href
            await client.sendRequest('initialize', {
                rootUri: clientRootUri,
                workspaceFolders: [{ uri: clientRootUri, name: 'js' }],
                capabilities: {}
            })
            cleanups.push(async () => {
                try {
                    await client.sendRequest('shutdown')
                } catch {
                    // the children are killed either way
                }
            })
            client.sendNotification('initialized', {})

            const panelUri = pathToFileURL(panelPath).href
            client.sendNotification('textDocument/didOpen', { textDocument: { uri: panelUri, languageId: 'vue', version: 1, text: PANEL_TEXT } })

            const callSite = positionOf(PANEL_TEXT, "useFocus('panel')")
            const focusUri = pathToFileURL(focusPath).href
            let definition: unknown = null
            const deadline = Date.now() + 40_000
            // tsserver may answer from a still-loading project first.
            while (Date.now() < deadline) {
                definition = await client.sendRequest('textDocument/definition', { textDocument: { uri: panelUri }, position: callSite })
                if (JSON.stringify(definition).includes(focusUri)) break
                await new Promise((resolve) => setTimeout(resolve, 500))
            }
            expect(JSON.stringify(definition)).toContain(focusUri)

            // vtsls runs the TypeScript installed for the project, not its fallback.
            expect(tsserverPaths.length).toBeGreaterThan(0)
            expect(fs.realpathSync(tsserverPaths[tsserverPaths.length - 1]!)).toBe(
                fs.realpathSync(path.join(path.dirname(FIXTURE_NODE_MODULES), 'typescript', 'lib', 'tsserver.js'))
            )
        },
        SMOKE_TIMEOUT_MS
    )
})
