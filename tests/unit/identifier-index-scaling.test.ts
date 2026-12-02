import { describe, it, expect } from 'vitest'
import ts from 'typescript'
import type { Position, Range } from 'vscode-languageserver-protocol'
import { offsetToPosition, offsetsToRange } from '@src/helpers/position-utils.js'
import { getIdentifierIndex, collectIdentifierReferencesInDocument, deleteIdentifierIndexEntry } from '@src/helpers/references.js'
import { collectWorkspaceSymbols } from '@src/helpers/symbols.js'

/**
 * `offsetToPosition` as it was before it kept a table of line starts: it cut the text
 * at the offset and split what came before into lines, which re-reads the document for
 * every offset. Kept here as the reference for "the results did not change".
 */
function referenceOffsetToPosition(text: string, offset: number): Position {
    const prior = text.slice(0, offset).split('\n')
    return { line: prior.length - 1, character: prior[prior.length - 1]!.length }
}

function referenceRange(text: string, start: number, end: number): Range {
    return { start: referenceOffsetToPosition(text, start), end: referenceOffsetToPosition(text, end) }
}

/** The inverse, written independently of the code under test. */
function positionToOffset(text: string, position: Position): number {
    const lines = text.split('\n')
    let offset = 0
    for (let line = 0; line < position.line; line += 1) {
        offset += lines[line]!.length + 1
    }
    return offset + position.character
}

function textInRange(text: string, range: Range): string {
    return text.slice(positionToOffset(text, range.start), positionToOffset(text, range.end))
}

const MULTI_LINE = [
    "import { helper } from './helper'",
    '',
    'export interface Options {',
    '    retries: number',
    '}',
    '',
    'export type Mode = "fast" | "slow"',
    '',
    'export enum Level { Low, High }',
    '',
    'export class Runner {',
    '    run(options: Options): number {',
    '        return helper(options.retries)',
    '    }',
    '}',
    '',
    'export function start(mode: Mode) {',
    '    const runner = new Runner()',
    '    return runner.run({ retries: mode === "fast" ? 1 : 3 })',
    '}',
    'export const again = () => start("slow")',
    ''
].join('\n')

const SINGLE_LINE =
    'function a(b,c){var d=b+c;return e(d,"s")}function e(f,g){return f+g}var h=a(1,2),i=e(h,h);class J{k(l){return a(l,i)}}const m=()=>new J().k(h);'

const CRLF = MULTI_LINE.replace(/\n/g, '\r\n')

const UNICODE = [
    '// résumé — naïve café',
    'const café = 1',
    'const 变量 = café + 1',
    'function größe(名前: number) { return 名前 + 变量 }',
    'const 𝒳 = größe(café) // astral identifier',
    'export const total = 𝒳 + größe(变量)',
    ''
].join('\n')

const NO_TRAILING_NEWLINE = 'const first = 1\nconst second = first'

const VUE = [
    '<script setup lang="ts">',
    "import { ref } from 'vue'",
    'const count = ref(0)',
    'function increment() {',
    '    count.value += 1',
    '}',
    '</script>',
    '',
    '<template>',
    '    <button @click="increment">{{ count }}</button>',
    "    <p :title=\"count > 1 ? 'many' : 'one'\">{{ count }}</p>",
    '</template>',
    ''
].join('\n')

const SAMPLES: Array<[name: string, uri: string, text: string]> = [
    ['multi-line', 'file:///samples/multi-line.ts', MULTI_LINE],
    ['single-line', 'file:///samples/single-line.js', SINGLE_LINE],
    ['CRLF', 'file:///samples/crlf.ts', CRLF],
    ['unicode identifiers', 'file:///samples/unicode.ts', UNICODE],
    ['no trailing newline', 'file:///samples/no-trailing-newline.ts', NO_TRAILING_NEWLINE],
    ['Vue SFC', 'file:///samples/Component.vue', VUE]
]

describe('offsetToPosition', () => {
    const texts: Array<[string, string]> = [
        ...SAMPLES.map(([name, , text]): [string, string] => [name, text]),
        ['empty', ''],
        ['newlines only', '\n\n\n'],
        ['lone carriage returns', 'a\rb\r\nc\n\rd']
    ]

    it.each(texts)('gives the same position as cutting and splitting the text, at every offset: %s', (_name, text) => {
        for (let offset = -text.length - 3; offset <= text.length + 3; offset += 1) {
            expect(offsetToPosition(text, offset), `offset ${offset}`).toEqual(referenceOffsetToPosition(text, offset))
        }
    })

    it('treats unusual offsets as the cut did', () => {
        for (const offset of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 7.9, -7.9, 0.5, -0.5]) {
            expect(offsetToPosition(MULTI_LINE, offset), `offset ${offset}`).toEqual(referenceOffsetToPosition(MULTI_LINE, offset))
        }
    })

    it('answers for whichever text it is given when calls for two texts alternate', () => {
        for (let offset = 0; offset <= Math.max(MULTI_LINE.length, UNICODE.length); offset += 7) {
            expect(offsetToPosition(MULTI_LINE, offset)).toEqual(referenceOffsetToPosition(MULTI_LINE, offset))
            expect(offsetToPosition(UNICODE, offset)).toEqual(referenceOffsetToPosition(UNICODE, offset))
        }
        expect(offsetsToRange(CRLF, 3, 40)).toEqual(referenceRange(CRLF, 3, 40))
    })

    it('tells two texts of the same length apart when calls for them alternate', () => {
        const first = 'ab\ncd\nefgh\n'
        const second = 'a\nbcde\nf\ngh'
        expect(second).toHaveLength(first.length)

        for (let round = 0; round < 2; round += 1) {
            for (let offset = 0; offset <= first.length; offset += 1) {
                expect(offsetToPosition(first, offset), `first, offset ${offset}`).toEqual(referenceOffsetToPosition(first, offset))
                expect(offsetToPosition(second, offset), `second, offset ${offset}`).toEqual(referenceOffsetToPosition(second, offset))
            }
        }
        expect(offsetToPosition(first, 7)).toEqual({ line: 2, character: 1 })
        expect(offsetToPosition(second, 7)).toEqual({ line: 2, character: 0 })
    })
})

/** The identifier index computed the way `getIdentifierIndex` did, with the reference conversion. */
function referenceIdentifierIndex(text: string, scriptKind: ts.ScriptKind, filename: string): Map<string, Range[]> {
    const index = new Map<string, Range[]>()
    const sourceFile = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, scriptKind)
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            const ranges = index.get(node.text) ?? []
            ranges.push(referenceRange(text, node.getStart(sourceFile), node.getEnd()))
            index.set(node.text, ranges)
        }
        ts.forEachChild(node, visit)
    }
    visit(sourceFile)
    return index
}

describe('identifier index results', () => {
    const scripts = SAMPLES.filter(([, uri]) => !uri.endsWith('.vue'))

    it.each(scripts)('indexes the same identifiers at the same ranges as before: %s', (_name, uri, text) => {
        const scriptKind = uri.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS
        const expected = referenceIdentifierIndex(text, scriptKind, uri.endsWith('.js') ? 'document.js' : 'document.ts')
        expect(expected.size).toBeGreaterThan(1)

        const index = getIdentifierIndex(uri, text)

        expect(new Map(index)).toEqual(expected)
        for (const [name, ranges] of index) {
            for (const range of ranges) {
                expect(textInRange(text, range)).toBe(name)
            }
        }
    })

    it('finds every reference in a single-line document at its column', () => {
        expect(collectIdentifierReferencesInDocument('file:///samples/single-line.js', SINGLE_LINE, 'h').map((location) => location.range)).toEqual(
            [...SINGLE_LINE.matchAll(/\bh\b/g)].map((match) => ({
                start: { line: 0, character: match.index },
                end: { line: 0, character: match.index + 1 }
            }))
        )
    })

    it('counts CRLF line ends and unicode identifiers in UTF-16 units, as before', () => {
        expect(collectIdentifierReferencesInDocument('file:///samples/crlf.ts', CRLF, 'Runner').map((location) => location.range)).toEqual([
            { start: { line: 10, character: 13 }, end: { line: 10, character: 19 } },
            { start: { line: 17, character: 23 }, end: { line: 17, character: 29 } }
        ])
        expect(collectIdentifierReferencesInDocument('file:///samples/unicode.ts', UNICODE, '𝒳').map((location) => location.range)).toEqual([
            { start: { line: 4, character: 6 }, end: { line: 4, character: 8 } },
            { start: { line: 5, character: 21 }, end: { line: 5, character: 23 } }
        ])
        expect(collectIdentifierReferencesInDocument('file:///samples/unicode.ts', UNICODE, '变量').map((location) => location.range)).toEqual([
            { start: { line: 2, character: 6 }, end: { line: 2, character: 8 } },
            { start: { line: 3, character: 41 }, end: { line: 3, character: 43 } },
            { start: { line: 5, character: 32 }, end: { line: 5, character: 34 } }
        ])
    })

    it('finds script and template references in a Vue file at the same ranges as before', () => {
        const locations = collectIdentifierReferencesInDocument('file:///samples/Component.vue', VUE, 'count')

        expect(locations.map((location) => location.range)).toEqual([
            { start: { line: 2, character: 6 }, end: { line: 2, character: 11 } },
            { start: { line: 4, character: 4 }, end: { line: 4, character: 9 } },
            { start: { line: 9, character: 34 }, end: { line: 9, character: 39 } },
            { start: { line: 10, character: 15 }, end: { line: 10, character: 20 } },
            { start: { line: 10, character: 46 }, end: { line: 10, character: 51 } }
        ])
        for (const location of locations) {
            expect(textInRange(VUE, location.range)).toBe('count')
        }
    })
})

describe('workspace symbol collection results', () => {
    it.each(SAMPLES)('reports each symbol at the range of its name and declaration: %s', (_name, uri, text) => {
        const symbols = collectWorkspaceSymbols(text, uri)

        expect(symbols.length).toBeGreaterThan(1)
        for (const symbol of symbols) {
            expect(textInRange(text, symbol.selectionRange), symbol.name).toBe(symbol.name)
            expect(textInRange(text, symbol.range), symbol.name).toContain(symbol.name)
            // Both ends are positions the reference conversion produces for some offset.
            for (const position of [symbol.range.start, symbol.range.end, symbol.selectionRange.start, symbol.selectionRange.end]) {
                expect(referenceOffsetToPosition(text, positionToOffset(text, position))).toEqual(position)
            }
        }
    })

    it('keeps the names, kinds and positions for a multi-line and a CRLF document', () => {
        const summarize = (text: string, uri: string): string[] =>
            collectWorkspaceSymbols(text, uri).map(
                (symbol) => `${symbol.name}:${symbol.kind}@${symbol.selectionRange.start.line}:${symbol.selectionRange.start.character}`
            )
        const expected = [
            'Options:11@2:17',
            'Mode:26@6:12',
            'Level:10@8:12',
            'Runner:5@10:13',
            'run:6@11:4',
            'start:12@16:16',
            'runner:13@17:10',
            'again:12@20:13'
        ]

        expect(summarize(MULTI_LINE, 'file:///samples/multi-line.ts')).toEqual(expected)
        expect(summarize(CRLF, 'file:///samples/crlf.ts')).toEqual(expected)
    })

    it('keeps the names and columns for a single-line document', () => {
        // Each symbol with the text its name is found by: the name starts `offset` characters into it.
        const declarations: Array<[name: string, snippet: string, offset: number]> = [
            ['a', 'function a(', 9],
            ['d', 'var d=', 4],
            ['e', 'function e(', 9],
            ['h', 'var h=', 4],
            ['i', ',i=e(', 1],
            ['J', 'class J{', 6],
            ['k', '{k(l)', 1],
            ['m', 'const m=', 6]
        ]

        expect(collectWorkspaceSymbols(SINGLE_LINE, 'file:///samples/single-line.js').map((symbol) => [symbol.name, symbol.selectionRange.start])).toEqual(
            declarations.map(([name, snippet, offset]) => [name, { line: 0, character: SINGLE_LINE.indexOf(snippet) + offset }])
        )
    })
})

/**
 * Scaling is measured as a ratio, not against a time limit: the same work on a document
 * four times the size may cost at most ten times as much. Linear work costs four times as
 * much, measured here at 3.1 to 7.1 over repeated runs. A step that re-reads the document
 * for every identifier, the cause of references requests stalling on minified bundles,
 * tends to sixteen times and was measured at 12.4 to 13.7 on these inputs. Each side is
 * the fastest of several runs of the process's own CPU time, so a loaded machine or a
 * paused process inflates neither.
 */
describe('cost on long lines', () => {
    const SMALL_BYTES = 64 * 1024
    const FACTOR = 4
    const MAX_COST_RATIO = 10
    const RUNS = 5

    /** Minified-looking script. The dash makes it a two-byte string, as real bundles with any non-Latin-1 character are. */
    function bundle(bytes: number, separator: string): string {
        const parts: string[] = ['var dash="—"']
        let size = parts[0]!.length
        for (let index = 0; size < bytes; index += 1) {
            const part = `function f${index}(a${index},b${index}){var c${index}=a${index}+b${index};return g${index}(c${index},"s${index}")}`
            parts.push(part)
            size += part.length + separator.length
        }
        return parts.join(separator)
    }

    function cpuMs(work: () => void): number {
        const before = process.cpuUsage()
        work()
        const used = process.cpuUsage(before)
        return (used.user + used.system) / 1000
    }

    function fastest(work: (run: number) => void): number {
        let best = Number.POSITIVE_INFINITY
        for (let run = 0; run < RUNS; run += 1) {
            best = Math.min(
                best,
                cpuMs(() => work(run))
            )
        }
        return best
    }

    const shapes: Array<[name: string, separator: string]> = [
        ['one line', ';'],
        ['one statement per line', ';\n']
    ]

    it.each(shapes)(
        'builds the identifier index in time proportional to the document: %s',
        (name, separator) => {
            const small = bundle(SMALL_BYTES, separator)
            const large = bundle(SMALL_BYTES * FACTOR, separator)
            const indexOnce =
                (text: string, label: string) =>
                (run: number): void => {
                    // A fresh URI each run: the index is cached per URI and text.
                    const uri = `file:///scaling/${name.replace(/ /g, '-')}/${label}-${run}.js`
                    expect(getIdentifierIndex(uri, text).size).toBeGreaterThan(text.length / 200)
                    deleteIdentifierIndexEntry(uri)
                }
            indexOnce(small, 'warm-up')(0)

            const smallCost = fastest(indexOnce(small, 'small'))
            const largeCost = fastest(indexOnce(large, 'large'))

            expect(largeCost / smallCost, `${small.length} chars: ${smallCost} ms, ${large.length} chars: ${largeCost} ms`).toBeLessThan(MAX_COST_RATIO)
        },
        120_000
    )

    it.each(shapes)(
        'collects workspace symbols in time proportional to the document: %s',
        (_name, separator) => {
            const small = bundle(SMALL_BYTES, separator)
            const large = bundle(SMALL_BYTES * FACTOR, separator)
            const collectOnce = (text: string) => (): void => {
                expect(collectWorkspaceSymbols(text, 'file:///scaling/symbols.js').length).toBeGreaterThan(text.length / 200)
            }
            collectOnce(small)()

            const smallCost = fastest(collectOnce(small))
            const largeCost = fastest(collectOnce(large))

            expect(largeCost / smallCost, `${small.length} chars: ${smallCost} ms, ${large.length} chars: ${largeCost} ms`).toBeLessThan(MAX_COST_RATIO)
        },
        120_000
    )
})
