import type { Position, Range } from 'vscode-languageserver-protocol'
import type { CallHierarchyItemLike, LspLocation } from '../proxy-types.js'

export function lineCharToOffset(text: string, position: Position): number {
    const lines = text.split('\n')
    let offset = 0
    for (let line = 0; line < position.line && line < lines.length; line += 1) {
        offset += lines[line]!.length + 1
    }
    return offset + position.character
}

function computeLineStarts(text: string): number[] {
    const lineStarts = [0]
    for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', newline + 1)) {
        lineStarts.push(newline + 1)
    }
    return lineStarts
}

// The index builders convert every identifier and symbol of a document, one offset at a
// time. Reading the text up to each offset made that quadratic in the document's size
// (building the identifier index of a 1.5 MB, two-line minified bundle took 36 s, now
// 0.1 s), so the line starts of the text last asked about are kept: one pass over it,
// then a binary search per offset. The builders run synchronously, so the entry is
// dropped on the next turn of the event loop rather than keeping a large text alive.
let lineStartsOfLastText: { text: string; lineStarts: number[] } | null = null
let lineStartsReleaseScheduled = false

function lineStartsOf(text: string): number[] {
    if (lineStartsOfLastText === null || lineStartsOfLastText.text !== text) {
        lineStartsOfLastText = { text, lineStarts: computeLineStarts(text) }
        if (!lineStartsReleaseScheduled) {
            lineStartsReleaseScheduled = true
            setImmediate(() => {
                lineStartsReleaseScheduled = false
                lineStartsOfLastText = null
            })
        }
    }
    return lineStartsOfLastText.lineStarts
}

/** Where `text.slice(0, offset)` ends: an offset outside the text counts the way it does there. */
function endOfPrefix(text: string, offset: number): number {
    // NaN and -0 both count as 0.
    const whole = Math.trunc(offset) || 0
    return whole < 0 ? Math.max(text.length + whole, 0) : Math.min(whole, text.length)
}

/**
 * The line and UTF-16 column of an offset, with lines ending at `\n` only (a `\r` before
 * it is the last character of its line). Meant for many offsets of one text: each call
 * for a different text than the one before reads that text once to find its lines.
 */
export function offsetToPosition(text: string, offset: number): Position {
    const end = endOfPrefix(text, offset)
    const lineStarts = lineStartsOf(text)
    // The last line that starts at or before the offset.
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
        const middle = (low + high + 1) >> 1
        if (lineStarts[middle]! <= end) {
            low = middle
        } else {
            high = middle - 1
        }
    }
    return { line: low, character: end - lineStarts[low]! }
}

export function offsetsToRange(text: string, start: number, end: number): Range {
    return {
        start: offsetToPosition(text, start),
        end: offsetToPosition(text, end)
    }
}

export function distanceToRange(offset: number, start: number, end: number): number {
    if (offset >= start && offset <= end) return 0
    return offset < start ? start - offset : offset - end
}

export function rangeContains(range: Range, position: Position): boolean {
    return comparePosition(position, range.start) >= 0 && comparePosition(position, range.end) <= 0
}

export function comparePosition(a: Position, b: Position): number {
    if (a.line !== b.line) return a.line - b.line
    return a.character - b.character
}

export function rangeSpan(range: Range): number {
    return (range.end.line - range.start.line) * 100_000 + (range.end.character - range.start.character)
}

export function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max)
}

export function getLineWindow(text: string, offset: number): { lineStart: number; lineEnd: number; localOffset: number } {
    let lineStart = offset
    while (lineStart > 0 && text[lineStart - 1] !== '\n') {
        lineStart -= 1
    }

    let lineEnd = offset
    while (lineEnd < text.length && text[lineEnd] !== '\n') {
        lineEnd += 1
    }

    return { lineStart, lineEnd, localOffset: offset - lineStart }
}

export function isPosition(value: unknown): value is Position {
    return (
        value !== null &&
        typeof value === 'object' &&
        'line' in value &&
        'character' in value &&
        typeof (value as { line: unknown }).line === 'number' &&
        typeof (value as { character: unknown }).character === 'number'
    )
}

export function isRange(value: unknown): value is Range {
    return (
        value !== null &&
        typeof value === 'object' &&
        'start' in value &&
        'end' in value &&
        isPosition((value as { start: unknown }).start) &&
        isPosition((value as { end: unknown }).end)
    )
}

export function isLocation(value: unknown): value is LspLocation {
    return (
        value !== null &&
        typeof value === 'object' &&
        'uri' in value &&
        typeof (value as { uri: unknown }).uri === 'string' &&
        'range' in value &&
        isRange((value as { range: unknown }).range)
    )
}

export function isCallHierarchyItem(value: unknown): value is CallHierarchyItemLike {
    return (
        value !== null &&
        typeof value === 'object' &&
        'uri' in value &&
        typeof (value as { uri: unknown }).uri === 'string' &&
        'name' in value &&
        typeof (value as { name: unknown }).name === 'string' &&
        'kind' in value &&
        typeof (value as { kind: unknown }).kind === 'number' &&
        'range' in value &&
        isRange((value as { range: unknown }).range) &&
        'selectionRange' in value &&
        isRange((value as { selectionRange: unknown }).selectionRange)
    )
}
