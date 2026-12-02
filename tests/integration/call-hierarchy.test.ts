import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TextDocumentSyncKind } from 'vscode-languageserver-protocol'
import type { MessageConnection } from 'vscode-jsonrpc/node'

vi.mock('node:module', () => ({
    createRequire: vi.fn(() =>
        Object.assign(vi.fn(), {
            resolve: () => '/mock/vue-language-server/dist/index.cjs'
        })
    )
}))

import * as logger from '@src/logger.js'
vi.mock('@src/logger.js', () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    setLogLevel: vi.fn(),
    closeFileLogging: vi.fn().mockResolvedValue(undefined)
}))

import { createMockConnection, createDeferred, type MockConnection } from './helpers/harness.js'

const { setupProxy } = await import('@src/proxy.js')

describe('.vue call hierarchy fallbacks', () => {
    let upstream: MockConnection
    let vtslsConn: MockConnection
    let vueLsConn: MockConnection

    const initParams = {
        rootUri: 'file:///workspace',
        workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
        capabilities: {}
    }

    beforeEach(async () => {
        vi.clearAllMocks()
        upstream = createMockConnection()
        vtslsConn = createMockConnection()
        vueLsConn = createMockConnection()

        setupProxy(upstream as unknown as MessageConnection, vtslsConn as unknown as MessageConnection, vueLsConn as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', initParams)
    })

    it.each([{ initialResult: [] }, { initialResult: null }])('builds incoming LSP calls for $initialResult', async ({ initialResult }) => {
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/incomingCalls') return initialResult
            if (method === 'textDocument/references') {
                return [
                    {
                        uri: 'file:///workspace/App.vue',
                        range: {
                            start: { line: 2, character: 16 },
                            end: { line: 2, character: 21 }
                        }
                    }
                ]
            }
            return { capabilities: {} }
        })
        vueLsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/documentSymbol') {
                return [
                    {
                        name: 'template',
                        kind: 2,
                        range: {
                            start: { line: 0, character: 0 },
                            end: { line: 3, character: 0 }
                        },
                        selectionRange: {
                            start: { line: 0, character: 0 },
                            end: { line: 0, character: 8 }
                        },
                        children: [
                            {
                                name: 'button.action-button',
                                kind: 8,
                                range: {
                                    start: { line: 1, character: 2 },
                                    end: { line: 2, character: 30 }
                                },
                                selectionRange: {
                                    start: { line: 1, character: 3 },
                                    end: { line: 1, character: 9 }
                                }
                            }
                        ]
                    }
                ]
            }
            return { capabilities: {} }
        })

        const result = (await upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: {
                uri: 'file:///workspace/App.vue',
                name: 'click',
                kind: 12,
                range: {
                    start: { line: 6, character: 0 },
                    end: { line: 8, character: 1 }
                },
                selectionRange: {
                    start: { line: 6, character: 6 },
                    end: { line: 6, character: 11 }
                }
            }
        })) as Array<{ from: { name: string }; fromRanges: unknown[] }>

        expect(result).toHaveLength(1)
        expect(result[0]?.from.name).toBe('button.action-button')
        expect(result[0]?.fromRanges).toHaveLength(1)
    })

    it('builds incoming call hierarchy entries for TS store methods called from Vue templates', async () => {
        const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-callers-'))
        const storePath = path.join(tempWorkspace, 'pinia', 'estimates.ts')
        const componentPath = path.join(tempWorkspace, 'components', 'ItemDetails.vue')
        fs.mkdirSync(path.dirname(storePath), { recursive: true })
        fs.mkdirSync(path.dirname(componentPath), { recursive: true })
        fs.writeFileSync(storePath, `export const useScenariosStore = () => ({\n  runScenarioPreview() {\n    return 1\n  },\n})\n`)
        fs.writeFileSync(
            componentPath,
            `<template>\n  <button @click="scenariosStore.runScenarioPreview()">Preview Scenario</button>\n</template>\n\n<script setup lang="ts">\nconst scenariosStore = useScenariosStore()\n</script>\n`
        )

        try {
            const localUpstream = createMockConnection()
            const localVtsls = createMockConnection()
            const localVueLs = createMockConnection()
            setupProxy(localUpstream as unknown as MessageConnection, localVtsls as unknown as MessageConnection, localVueLs as unknown as MessageConnection)
            await localUpstream.triggerRequest('initialize', {
                rootUri: pathToFileURL(tempWorkspace).href,
                workspaceFolders: [{ uri: pathToFileURL(tempWorkspace).href, name: 'workspace' }],
                capabilities: {}
            })

            localUpstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: pathToFileURL(componentPath).href,
                    languageId: 'vue',
                    version: 1,
                    text: fs.readFileSync(componentPath, 'utf8')
                }
            })
            localUpstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: pathToFileURL(storePath).href,
                    languageId: 'typescript',
                    version: 1,
                    text: fs.readFileSync(storePath, 'utf8')
                }
            })

            localVtsls.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'initialize') return { capabilities: {} }
                if (method === 'callHierarchy/incomingCalls') return []
                if (method === 'textDocument/references') return []
                return { capabilities: {} }
            })
            localVueLs.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'initialize') return { capabilities: {} }
                if (method === 'textDocument/documentSymbol') {
                    return [
                        {
                            name: 'template',
                            kind: 2,
                            range: {
                                start: { line: 0, character: 0 },
                                end: { line: 2, character: 11 }
                            },
                            selectionRange: {
                                start: { line: 0, character: 0 },
                                end: { line: 0, character: 8 }
                            },
                            children: [
                                {
                                    name: 'button',
                                    kind: 8,
                                    range: {
                                        start: { line: 1, character: 2 },
                                        end: { line: 1, character: 68 }
                                    },
                                    selectionRange: {
                                        start: { line: 1, character: 3 },
                                        end: { line: 1, character: 9 }
                                    }
                                }
                            ]
                        }
                    ]
                }
                return { capabilities: {} }
            })

            const result = (await localUpstream.triggerRequest('callHierarchy/incomingCalls', {
                item: {
                    uri: pathToFileURL(storePath).href,
                    name: 'runScenarioPreview',
                    kind: 6,
                    range: {
                        start: { line: 1, character: 2 },
                        end: { line: 3, character: 3 }
                    },
                    selectionRange: {
                        start: { line: 1, character: 2 },
                        end: { line: 1, character: 21 }
                    },
                    detail: '',
                    data: { id: 1 }
                }
            })) as Array<{ from: { name: string } }>

            expect(result).toHaveLength(1)
            expect(result[0]?.from.name).toBe('button')
        } finally {
            fs.rmSync(tempWorkspace, { recursive: true, force: true })
        }
    })

    it('builds incoming call hierarchy entries for function-valued store actions used in Vue templates', async () => {
        const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-go-to-tab-'))
        const storePath = path.join(tempWorkspace, 'pinia', 'ui.ts')
        const componentPath = path.join(tempWorkspace, 'components', 'TabbedNav.vue')
        fs.mkdirSync(path.dirname(storePath), { recursive: true })
        fs.mkdirSync(path.dirname(componentPath), { recursive: true })
        fs.writeFileSync(
            storePath,
            `export const useUiStore = () => {\n  const goToTab = function (slug: string) {\n    return slug\n  }\n\n  return {\n    goToTab,\n  }\n}\n`
        )
        fs.writeFileSync(
            componentPath,
            `<template>\n  <button @click="uiStore.goToTab('title')">Title</button>\n</template>\n\n<script setup lang="ts">\nconst uiStore = useUiStore()\n</script>\n`
        )

        try {
            const localUpstream = createMockConnection()
            const localVtsls = createMockConnection()
            const localVueLs = createMockConnection()
            setupProxy(localUpstream as unknown as MessageConnection, localVtsls as unknown as MessageConnection, localVueLs as unknown as MessageConnection)
            await localUpstream.triggerRequest('initialize', {
                rootUri: pathToFileURL(tempWorkspace).href,
                workspaceFolders: [{ uri: pathToFileURL(tempWorkspace).href, name: 'workspace' }],
                capabilities: {}
            })

            localUpstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: pathToFileURL(componentPath).href,
                    languageId: 'vue',
                    version: 1,
                    text: fs.readFileSync(componentPath, 'utf8')
                }
            })
            localUpstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: pathToFileURL(storePath).href,
                    languageId: 'typescript',
                    version: 1,
                    text: fs.readFileSync(storePath, 'utf8')
                }
            })

            localVtsls.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'initialize') return { capabilities: {} }
                if (method === 'callHierarchy/incomingCalls') {
                    return [
                        {
                            from: {
                                uri: pathToFileURL(storePath).href,
                                name: 'useUiStore',
                                kind: 12,
                                range: {
                                    start: { line: 0, character: 0 },
                                    end: { line: 7, character: 1 }
                                },
                                selectionRange: {
                                    start: { line: 0, character: 13 },
                                    end: { line: 0, character: 23 }
                                }
                            },
                            fromRanges: [
                                {
                                    start: { line: 5, character: 4 },
                                    end: { line: 5, character: 11 }
                                }
                            ]
                        }
                    ]
                }
                if (method === 'textDocument/references') {
                    return [
                        {
                            uri: pathToFileURL(storePath).href,
                            range: {
                                start: { line: 5, character: 4 },
                                end: { line: 5, character: 11 }
                            }
                        }
                    ]
                }
                return { capabilities: {} }
            })
            localVueLs.sendRequest.mockImplementation(async (method: string) => {
                if (method === 'initialize') return { capabilities: {} }
                if (method === 'textDocument/documentSymbol') {
                    return [
                        {
                            name: 'template',
                            kind: 2,
                            range: {
                                start: { line: 0, character: 0 },
                                end: { line: 2, character: 11 }
                            },
                            selectionRange: {
                                start: { line: 0, character: 0 },
                                end: { line: 0, character: 8 }
                            },
                            children: [
                                {
                                    name: 'button',
                                    kind: 8,
                                    range: {
                                        start: { line: 1, character: 2 },
                                        end: { line: 1, character: 48 }
                                    },
                                    selectionRange: {
                                        start: { line: 1, character: 3 },
                                        end: { line: 1, character: 9 }
                                    }
                                }
                            ]
                        }
                    ]
                }
                return { capabilities: {} }
            })

            const result = (await localUpstream.triggerRequest('callHierarchy/incomingCalls', {
                item: {
                    uri: pathToFileURL(storePath).href,
                    name: 'goToTab',
                    kind: 12,
                    range: {
                        start: { line: 1, character: 2 },
                        end: { line: 3, character: 3 }
                    },
                    selectionRange: {
                        start: { line: 1, character: 8 },
                        end: { line: 1, character: 15 }
                    },
                    detail: ''
                }
            })) as Array<{ from: { name: string } }>

            expect(result).toHaveLength(2)
            expect(result.map((entry) => entry.from.name)).toEqual(['useUiStore', 'button'])
        } finally {
            fs.rmSync(tempWorkspace, { recursive: true, force: true })
        }
    })

    it('merges synthesized Vue template callers into non-empty incoming call hierarchy results', async () => {
        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/incomingCalls') {
                return [
                    {
                        from: {
                            uri: 'file:///workspace/src/helpers/recompute.ts',
                            name: 'recompute',
                            kind: 12,
                            range: {
                                start: { line: 4, character: 0 },
                                end: { line: 6, character: 1 }
                            },
                            selectionRange: {
                                start: { line: 4, character: 9 },
                                end: { line: 4, character: 18 }
                            }
                        },
                        fromRanges: [
                            {
                                start: { line: 5, character: 2 },
                                end: { line: 5, character: 27 }
                            }
                        ]
                    }
                ]
            }
            if (method === 'textDocument/references') {
                return [
                    {
                        uri: 'file:///workspace/components/App.vue',
                        range: {
                            start: { line: 1, character: 18 },
                            end: { line: 1, character: 43 }
                        }
                    }
                ]
            }
            return { capabilities: {} }
        })
        vueLsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/documentSymbol') {
                return [
                    {
                        name: 'template',
                        kind: 2,
                        range: {
                            start: { line: 0, character: 0 },
                            end: { line: 2, character: 11 }
                        },
                        selectionRange: {
                            start: { line: 0, character: 0 },
                            end: { line: 0, character: 8 }
                        },
                        children: [
                            {
                                name: 'button',
                                kind: 8,
                                range: {
                                    start: { line: 1, character: 2 },
                                    end: { line: 1, character: 58 }
                                },
                                selectionRange: {
                                    start: { line: 1, character: 3 },
                                    end: { line: 1, character: 9 }
                                }
                            }
                        ]
                    }
                ]
            }
            return { capabilities: {} }
        })

        const result = (await upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: {
                uri: 'file:///workspace/src/stores/property.ts',
                name: 'checkIfPropertyIsComplete',
                kind: 12,
                range: {
                    start: { line: 40, character: 0 },
                    end: { line: 48, character: 1 }
                },
                selectionRange: {
                    start: { line: 40, character: 9 },
                    end: { line: 40, character: 34 }
                },
                detail: ''
            }
        })) as Array<{ from: { name: string } }>

        expect(result).toHaveLength(2)
        expect(result.map((entry) => entry.from.name)).toEqual(['recompute', 'button'])
        expect(vtslsConn.sendRequest).toHaveBeenCalledWith('textDocument/references', {
            textDocument: { uri: 'file:///workspace/src/stores/property.ts' },
            position: { line: 40, character: 9 },
            context: { includeDeclaration: false }
        })
    })

    it('builds outgoing call hierarchy entries from Vue script calls when vtsls returns none', async () => {
        upstream.triggerNotification('textDocument/didOpen', {
            textDocument: {
                uri: 'file:///workspace/App.vue',
                languageId: 'vue',
                version: 1,
                text: `<script setup lang="ts">
const emit = defineEmits<{ (e: 'click', event: MouseEvent): void }>()
const click = (e: MouseEvent) => {
  emit('click', e)
}
</script>
`
            }
        })

        vtslsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/outgoingCalls') return []
            return { capabilities: {} }
        })
        vueLsConn.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'textDocument/documentSymbol') {
                return [
                    {
                        name: 'script setup',
                        kind: 2,
                        range: {
                            start: { line: 0, character: 0 },
                            end: { line: 5, character: 0 }
                        },
                        selectionRange: {
                            start: { line: 0, character: 0 },
                            end: { line: 0, character: 12 }
                        },
                        children: [
                            {
                                name: 'emit',
                                kind: 13,
                                range: {
                                    start: { line: 1, character: 6 },
                                    end: { line: 1, character: 10 }
                                },
                                selectionRange: {
                                    start: { line: 1, character: 6 },
                                    end: { line: 1, character: 10 }
                                }
                            },
                            {
                                name: 'click',
                                kind: 13,
                                range: {
                                    start: { line: 2, character: 6 },
                                    end: { line: 4, character: 1 }
                                },
                                selectionRange: {
                                    start: { line: 2, character: 6 },
                                    end: { line: 2, character: 11 }
                                }
                            }
                        ]
                    }
                ]
            }
            return { capabilities: {} }
        })

        const result = (await upstream.triggerRequest('callHierarchy/outgoingCalls', {
            item: {
                uri: 'file:///workspace/App.vue',
                name: 'click',
                kind: 12,
                range: {
                    start: { line: 2, character: 14 },
                    end: { line: 4, character: 1 }
                },
                selectionRange: {
                    start: { line: 2, character: 6 },
                    end: { line: 2, character: 11 }
                }
            }
        })) as Array<{ to: { name: string }; fromRanges: unknown[] }>

        expect(result).toHaveLength(1)
        expect(result[0]?.to.name).toBe('emit')
        expect(result[0]?.fromRanges).toHaveLength(1)
    })

    it('recovers prepareCallHierarchy for destructured composable returns via definition remapping', async () => {
        let targetOpened = false
        const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-prepare-'))
        const targetPath = path.join(tempWorkspace, 'helpers', 'estimate', 'useSummaryBuilder.ts')
        const targetUri = pathToFileURL(targetPath).href
        const targetText = `export function useSummaryBuilder() {\n  function buildSummary() {\n    return 1\n  }\n\n  return {\n    buildSummary,\n  }\n}\n`
        fs.mkdirSync(path.dirname(targetPath), { recursive: true })
        fs.writeFileSync(targetPath, targetText)

        try {
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: 'file:///workspace/components/ScenarioOverview.vue',
                    languageId: 'vue',
                    version: 1,
                    text: `<script setup lang="ts">
import { useSummaryBuilder } from '../utils/summary/useSummaryBuilder'
const { buildSummary } = useSummaryBuilder()
</script>
`
                }
            })
            vtslsConn.sendNotification.mockImplementation((method: string, params?: unknown) => {
                const typedParams = params as { textDocument?: { uri?: string } }
                if (method === 'textDocument/didOpen' && typedParams?.textDocument?.uri === targetUri) {
                    targetOpened = true
                }
                if (method === 'textDocument/didClose' && typedParams?.textDocument?.uri === targetUri) {
                    targetOpened = false
                }
            })

            vtslsConn.sendRequest.mockImplementation(async (method: string, params?: unknown) => {
                if (method === 'textDocument/prepareCallHierarchy') {
                    const typedParams = params as { textDocument?: { uri?: string } }
                    if (typedParams.textDocument?.uri === 'file:///workspace/components/ScenarioOverview.vue') {
                        return []
                    }
                    if (!targetOpened) {
                        return []
                    }
                    return [
                        {
                            uri: targetUri,
                            name: 'buildSummary',
                            kind: 12,
                            range: {
                                start: { line: 1, character: 2 },
                                end: { line: 3, character: 3 }
                            },
                            selectionRange: {
                                start: { line: 1, character: 11 },
                                end: { line: 1, character: 30 }
                            },
                            data: { id: 7 }
                        }
                    ]
                }
                if (method === 'textDocument/definition') {
                    return [
                        {
                            uri: targetUri,
                            range: {
                                start: { line: 5, character: 4 },
                                end: { line: 5, character: 23 }
                            }
                        }
                    ]
                }
                if (method === 'textDocument/documentSymbol') {
                    return [
                        {
                            name: 'useSummaryBuilder',
                            kind: 12,
                            range: {
                                start: { line: 0, character: 0 },
                                end: { line: 8, character: 1 }
                            },
                            selectionRange: {
                                start: { line: 0, character: 16 },
                                end: { line: 0, character: 33 }
                            }
                        },
                        {
                            name: 'buildSummary',
                            kind: 12,
                            range: {
                                start: { line: 1, character: 2 },
                                end: { line: 3, character: 3 }
                            },
                            selectionRange: {
                                start: { line: 1, character: 11 },
                                end: { line: 1, character: 30 }
                            }
                        }
                    ]
                }
                return { capabilities: {} }
            })

            const result = await upstream.triggerRequest('textDocument/prepareCallHierarchy', {
                textDocument: {
                    uri: 'file:///workspace/components/ScenarioOverview.vue'
                },
                position: { line: 2, character: 8 }
            })

            expect(result).toEqual([
                {
                    uri: targetUri,
                    name: 'buildSummary',
                    kind: 12,
                    range: {
                        start: { line: 1, character: 2 },
                        end: { line: 3, character: 3 }
                    },
                    selectionRange: {
                        start: { line: 1, character: 11 },
                        end: { line: 1, character: 30 }
                    },
                    data: { id: 7 }
                }
            ])
            expect(vtslsConn.sendRequest).toHaveBeenCalledWith('textDocument/definition', {
                textDocument: {
                    uri: 'file:///workspace/components/ScenarioOverview.vue'
                },
                position: { line: 2, character: 8 }
            })
            expect(vtslsConn.sendRequest).toHaveBeenCalledWith('textDocument/prepareCallHierarchy', {
                textDocument: { uri: targetUri },
                position: { line: 1, character: 11 }
            })
            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', {
                textDocument: {
                    uri: targetUri,
                    languageId: 'typescript',
                    version: 1,
                    text: targetText
                }
            })
            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didClose', {
                textDocument: { uri: targetUri }
            })
        } finally {
            fs.rmSync(tempWorkspace, { recursive: true, force: true })
        }
    })

    describe('a target the fallback opens on vtsls for the request', () => {
        const requestUri = 'file:///workspace/components/ScenarioOverview.vue'
        const requestParams = { textDocument: { uri: requestUri }, position: { line: 2, character: 8 } }
        const symbolRange = { start: { line: 1, character: 2 }, end: { line: 3, character: 3 } }
        const selectionRange = { start: { line: 1, character: 11 }, end: { line: 1, character: 30 } }
        const targetText = 'export function useSummaryBuilder() {\n  function buildSummary() {\n    return 1\n  }\n\n  return {\n    buildSummary,\n  }\n}\n'
        const clientText = `${targetText}// edited by the client\n`
        let tempWorkspace: string
        let targetUri: string
        /** Answers for the target's prepareCallHierarchy, in the order the requests arrive. */
        let targetAnswers: Array<ReturnType<typeof createDeferred<unknown>>>

        const item = (): unknown => ({ uri: targetUri, name: 'buildSummary', kind: 12, range: symbolRange, selectionRange, data: { id: 7 } })

        /** Open, change and close notifications vtsls received for the target, in order. */
        function targetLifecycle(): Array<[string, number | undefined]> {
            return vtslsConn.sendNotification.mock.calls
                .filter(
                    ([method, params]) => method.startsWith('textDocument/did') && (params as { textDocument: { uri: string } }).textDocument.uri === targetUri
                )
                .map(([method, params]) => [method as string, (params as { textDocument: { version?: number } }).textDocument.version])
        }

        /** What tsserver holds open after those notifications: a second open of an open document is a protocol error. */
        function vtslsHoldsTargetOpen(): boolean {
            let open = false
            for (const [method] of targetLifecycle()) {
                if (method === 'textDocument/didOpen') {
                    expect(open).toBe(false)
                    open = true
                } else if (method === 'textDocument/didClose') {
                    expect(open).toBe(true)
                    open = false
                }
            }
            return open
        }

        function openTargetFromClient(version = 3): void {
            upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: targetUri, languageId: 'typescript', version, text: clientText } })
        }

        beforeEach(() => {
            tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-prepare-race-'))
            const targetPath = path.join(tempWorkspace, 'useSummaryBuilder.ts')
            fs.writeFileSync(targetPath, targetText)
            targetUri = pathToFileURL(targetPath).href
            targetAnswers = []
            upstream.triggerNotification('textDocument/didOpen', {
                textDocument: {
                    uri: requestUri,
                    languageId: 'vue',
                    version: 1,
                    text: `<script setup lang="ts">\nimport { useSummaryBuilder } from '../utils/useSummaryBuilder'\nconst { buildSummary } = useSummaryBuilder()\n</script>\n`
                }
            })
            vtslsConn.sendRequest.mockImplementation(async (method: string, params?: { textDocument?: { uri?: string } }) => {
                if (method === 'textDocument/prepareCallHierarchy') {
                    if (params?.textDocument?.uri === requestUri) return []
                    const answer = createDeferred<unknown>()
                    targetAnswers.push(answer)
                    return answer.promise
                }
                if (method === 'textDocument/definition')
                    return [{ uri: targetUri, range: { start: { line: 5, character: 4 }, end: { line: 5, character: 23 } } }]
                if (method === 'textDocument/documentSymbol') return [{ name: 'buildSummary', kind: 12, range: symbolRange, selectionRange }]
                return { capabilities: {} }
            })
            vtslsConn.sendNotification.mockClear()
        })

        afterEach(() => {
            fs.rmSync(tempWorkspace, { recursive: true, force: true })
        })

        async function untilTargetRequested(count = 1): Promise<void> {
            for (let attempt = 0; attempt < 50 && targetAnswers.length < count; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 0))
            }
            expect(targetAnswers).toHaveLength(count)
        }

        it('opens and closes the target around the request when the client does not have it open', async () => {
            const pending = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested()
            targetAnswers[0]!.resolve([item()])

            await expect(pending).resolves.toEqual([item()])
            expect(targetLifecycle()).toEqual([
                ['textDocument/didOpen', 1],
                ['textDocument/didClose', undefined]
            ])
            expect(vtslsHoldsTargetOpen()).toBe(false)
        })

        it('leaves the target open with the client text when the client opens it while the request is in flight', async () => {
            const pending = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested()

            openTargetFromClient()
            targetAnswers[0]!.resolve([item()])
            await expect(pending).resolves.toEqual([item()])

            expect(vtslsHoldsTargetOpen()).toBe(true)
            // The client's open reaches vtsls as an open, after the temporary one is closed.
            expect(targetLifecycle()).toEqual([
                ['textDocument/didOpen', 1],
                ['textDocument/didClose', undefined],
                ['textDocument/didOpen', 3]
            ])
            expect(vtslsConn.sendNotification).toHaveBeenCalledWith('textDocument/didOpen', {
                textDocument: { uri: targetUri, languageId: 'typescript', version: 3, text: clientText }
            })

            // Later edits go to an open document, and the client's own close still closes it.
            upstream.triggerNotification('textDocument/didChange', { textDocument: { uri: targetUri, version: 4 }, contentChanges: [{ text: targetText }] })
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri: targetUri } })
            expect(
                targetLifecycle()
                    .slice(3)
                    .map(([method]) => method)
            ).toEqual(['textDocument/didChange', 'textDocument/didClose'])
            expect(vtslsHoldsTargetOpen()).toBe(false)
        })

        it('does not close the target again when the client opens and closes it while the request is in flight', async () => {
            const pending = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested()

            openTargetFromClient()
            upstream.triggerNotification('textDocument/didClose', { textDocument: { uri: targetUri } })
            targetAnswers[0]!.resolve([item()])
            await expect(pending).resolves.toEqual([item()])

            expect(targetLifecycle().map(([method]) => method)).toEqual([
                'textDocument/didOpen',
                'textDocument/didClose',
                'textDocument/didOpen',
                'textDocument/didClose'
            ])
            expect(vtslsHoldsTargetOpen()).toBe(false)
        })

        it('neither opens nor closes the target when the client already has it open', async () => {
            openTargetFromClient()
            vtslsConn.sendNotification.mockClear()

            const pending = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested()
            targetAnswers[0]!.resolve([item()])
            await expect(pending).resolves.toEqual([item()])

            expect(targetLifecycle()).toEqual([])
        })

        it('keeps the target open until the last of two overlapping requests that opened it is done', async () => {
            const first = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested(1)
            const second = upstream.triggerRequest('textDocument/prepareCallHierarchy', requestParams)
            await untilTargetRequested(2)

            targetAnswers[0]!.resolve([item()])
            await expect(first).resolves.toEqual([item()])
            // The second request is still asking about the target.
            expect(vtslsHoldsTargetOpen()).toBe(true)

            targetAnswers[1]!.resolve([item()])
            await expect(second).resolves.toEqual([item()])
            expect(targetLifecycle()).toEqual([
                ['textDocument/didOpen', 1],
                ['textDocument/didClose', undefined]
            ])
        })
    })
})

// Reported against a real project: incomingCalls for a composable returned each caller
// vtsls had already found a second time (under the .vue "script setup" symbol or a
// file-level item) and listed import lines as calls.
describe('incoming calls merged with what vtsls found', () => {
    let tempWorkspace: string

    beforeEach(() => {
        vi.clearAllMocks()
        tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-ts-lsp-incoming-merge-'))
    })

    afterEach(() => {
        fs.rmSync(tempWorkspace, { recursive: true, force: true })
    })

    function write(relativePath: string, text: string): { uri: string; text: string } {
        const filePath = path.join(tempWorkspace, relativePath)
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, text)
        return { uri: pathToFileURL(filePath).href, text }
    }

    function rangeOf(text: string, needle: string, occurrence = 1, offsetInNeedle = 0, length = 'useFocus'.length) {
        let index = -1
        for (let i = 0; i < occurrence; i++) {
            index = text.indexOf(needle, index + 1)
        }
        expect(index).toBeGreaterThanOrEqual(0)
        const start = index + offsetInNeedle
        const before = text.slice(0, start).split('\n')
        const line = before.length - 1
        const character = before[before.length - 1]!.length
        return { start: { line, character }, end: { line, character: character + length } }
    }

    it('adds only callers vtsls missed, and never import or export lines', async () => {
        const focus = write('composables/useFocus.ts', 'export function useFocus(): void {}\n')
        const modal = write(
            'components/Modal.vue',
            '<template>\n  <div />\n</template>\n\n<script setup lang="ts">\nimport { useFocus } from \'../composables/useFocus\'\nuseFocus()\n</script>\n'
        )
        const panel = write(
            'components/Panel.vue',
            '<template>\n  <button @click="useFocus()">Focus</button>\n</template>\n\n<script setup lang="ts">\nimport { useFocus } from \'../composables/useFocus\'\n</script>\n'
        )
        const spec = write('tests/useFocus.test.ts', "import { useFocus } from '../composables/useFocus'\nconst setup = () => {\n    useFocus()\n}\n")
        const barrel = write('composables/index.ts', "export { useFocus } from './useFocus'\n")

        const modalCall = rangeOf(modal.text, 'useFocus()')
        const specCall = rangeOf(spec.text, 'useFocus()')
        const panelCall = rangeOf(panel.text, 'useFocus()')
        const references = [
            { uri: modal.uri, range: rangeOf(modal.text, '{ useFocus }', 1, 2) },
            { uri: modal.uri, range: modalCall },
            { uri: panel.uri, range: rangeOf(panel.text, '{ useFocus }', 1, 2) },
            { uri: panel.uri, range: panelCall },
            { uri: spec.uri, range: rangeOf(spec.text, '{ useFocus }', 1, 2) },
            { uri: spec.uri, range: specCall },
            { uri: barrel.uri, range: rangeOf(barrel.text, '{ useFocus }', 1, 2) }
        ]
        const fileItem = (uri: string, name: string) => ({
            uri,
            name,
            kind: 2,
            range: { start: { line: 0, character: 0 }, end: { line: 8, character: 0 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
        })
        const vtslsIncoming = [
            { from: fileItem(modal.uri, 'Modal.vue'), fromRanges: [modalCall] },
            {
                from: {
                    uri: spec.uri,
                    name: 'setup',
                    kind: 12,
                    range: { start: { line: 1, character: 6 }, end: { line: 3, character: 1 } },
                    selectionRange: { start: { line: 1, character: 6 }, end: { line: 1, character: 11 } }
                },
                fromRanges: [specCall]
            }
        ]

        const upstream = createMockConnection()
        const vtsls = createMockConnection()
        const vueLs = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', {
            rootUri: pathToFileURL(tempWorkspace).href,
            workspaceFolders: [{ uri: pathToFileURL(tempWorkspace).href, name: 'workspace' }],
            capabilities: {}
        })
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: focus.uri, languageId: 'typescript', version: 1, text: focus.text } })

        vtsls.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/incomingCalls') return structuredClone(vtslsIncoming)
            if (method === 'textDocument/references') return references
            if (method === 'textDocument/documentSymbol') return []
            return { capabilities: {} }
        })
        vueLs.sendRequest.mockImplementation(async (method: string, params: { textDocument?: { uri?: string } }) => {
            if (method === 'textDocument/documentSymbol') {
                const uri = params?.textDocument?.uri
                const template = {
                    name: 'template',
                    kind: 2,
                    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 11 } },
                    selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
                    children:
                        uri === panel.uri
                            ? [
                                  {
                                      name: 'button',
                                      kind: 8,
                                      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 44 } },
                                      selectionRange: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } }
                                  }
                              ]
                            : []
                }
                const scriptSetup = {
                    name: 'script setup',
                    kind: 2,
                    range: { start: { line: 4, character: 0 }, end: { line: 7, character: 9 } },
                    selectionRange: { start: { line: 4, character: 0 }, end: { line: 4, character: 7 } }
                }
                return [template, scriptSetup]
            }
            return { capabilities: {} }
        })

        const result = (await upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: {
                uri: focus.uri,
                name: 'useFocus',
                kind: 12,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
                selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } }
            }
        })) as Array<{ from: { uri: string; name: string }; fromRanges: unknown[] }>

        expect(result).toEqual([...vtslsIncoming, { from: expect.objectContaining({ uri: panel.uri, name: 'button' }), fromRanges: [panelCall] }])
    })

    async function incomingFor(
        callee: { uri: string; text: string },
        vtslsIncoming: unknown[],
        references: Array<{ uri: string; range: unknown }>
    ): Promise<unknown> {
        const upstream = createMockConnection()
        const vtsls = createMockConnection()
        const vueLs = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', {
            rootUri: pathToFileURL(tempWorkspace).href,
            workspaceFolders: [{ uri: pathToFileURL(tempWorkspace).href, name: 'workspace' }],
            capabilities: {}
        })
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: callee.uri, languageId: 'typescript', version: 1, text: callee.text } })
        vtsls.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/incomingCalls') return structuredClone(vtslsIncoming)
            if (method === 'textDocument/references') return references
            if (method === 'textDocument/documentSymbol') return []
            return { capabilities: {} }
        })
        return upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: {
                uri: callee.uri,
                name: 'save',
                kind: 6,
                range: { start: { line: 1, character: 4 }, end: { line: 1, character: 14 } },
                selectionRange: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } }
            }
        })
    }

    const runCaller = (uri: string, fromRanges: unknown[]) => ({
        from: {
            uri,
            name: 'run',
            kind: 12,
            range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
            selectionRange: { start: { line: 1, character: 9 }, end: { line: 1, character: 12 } }
        },
        fromRanges
    })

    // tsserver records a member call's range as the whole callee expression, `store.save`,
    // while the reference covers `save` only.
    it('treats a reference inside a wider member-call range from vtsls as that call', async () => {
        const store = write('stores/user.ts', 'export const store = {\n    save() {}\n}\n')
        const caller = write('components/run.ts', "import { store } from '../stores/user'\nexport function run() {\n    store.save()\n}\n")
        const memberCall = rangeOf(caller.text, 'store.save', 1, 0, 'store.save'.length)
        const reference = rangeOf(caller.text, 'save()', 1, 0, 'save'.length)
        const vtslsIncoming = [runCaller(caller.uri, [memberCall])]

        const result = await incomingFor(store, vtslsIncoming, [{ uri: caller.uri, range: reference }])

        expect(result).toEqual(vtslsIncoming)
    })

    it('matches a call vtsls reported under another spelling of the same file URI', async () => {
        const store = write('stores/user.ts', 'export const store = {\n    save() {}\n}\n')
        const caller = write('components/run_store.ts', "import { store } from '../stores/user'\nexport function run() {\n    store.save()\n}\n")
        const call = rangeOf(caller.text, 'save()', 1, 0, 'save'.length)
        const vtslsIncoming = [runCaller(caller.uri.replace('run_store.ts', 'run%5Fstore.ts'), [call])]

        const result = await incomingFor(store, vtslsIncoming, [{ uri: caller.uri, range: call }])

        expect(result).toEqual(vtslsIncoming)
    })

    it('still drops import lines when vtsls finds no callers', async () => {
        const focus = write('composables/useFocus.ts', 'export function useFocus(): void {}\n')
        const spec = write('tests/useFocus.test.ts', "import { useFocus } from '../composables/useFocus'\nuseFocus()\n")
        const specImport = rangeOf(spec.text, '{ useFocus }', 1, 2)
        const specCall = rangeOf(spec.text, 'useFocus()')

        const upstream = createMockConnection()
        const vtsls = createMockConnection()
        const vueLs = createMockConnection()
        setupProxy(upstream as unknown as MessageConnection, vtsls as unknown as MessageConnection, vueLs as unknown as MessageConnection)
        await upstream.triggerRequest('initialize', {
            rootUri: pathToFileURL(tempWorkspace).href,
            workspaceFolders: [{ uri: pathToFileURL(tempWorkspace).href, name: 'workspace' }],
            capabilities: {}
        })
        upstream.triggerNotification('textDocument/didOpen', { textDocument: { uri: focus.uri, languageId: 'typescript', version: 1, text: focus.text } })
        vtsls.sendRequest.mockImplementation(async (method: string) => {
            if (method === 'callHierarchy/incomingCalls') return []
            if (method === 'textDocument/references') {
                return [
                    { uri: spec.uri, range: specImport },
                    { uri: spec.uri, range: specCall }
                ]
            }
            if (method === 'textDocument/documentSymbol') return []
            return { capabilities: {} }
        })

        const result = (await upstream.triggerRequest('callHierarchy/incomingCalls', {
            item: {
                uri: focus.uri,
                name: 'useFocus',
                kind: 12,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
                selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } }
            }
        })) as Array<{ fromRanges: unknown[] }>

        expect(result.flatMap((call) => call.fromRanges)).toEqual([specCall])
    })
})
