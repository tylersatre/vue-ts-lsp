/** What `stat` reported for a file the last time an open document was compared with it. */
export interface DiskStamp {
    mtimeMs: number
    ctimeMs: number
    size: number
}

/** False for a document that has not been verified against the disk yet. */
export function isSameDiskStamp(recorded: DiskStamp | undefined, current: DiskStamp): boolean {
    return recorded !== undefined && recorded.mtimeMs === current.mtimeMs && recorded.ctimeMs === current.ctimeMs && recorded.size === current.size
}

/**
 * Decodes file bytes for a document the proxy takes from disk: UTF-16LE when the file
 * starts with that byte-order mark (read as UTF-8 it would be mojibake), UTF-8
 * otherwise. The mark itself is dropped — it is not part of the text, and left in
 * place it would shift every column on the first line by one against a client that
 * sends the text without it.
 */
export function decodeDiskText(bytes: Buffer): string {
    const text = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Up to `count` items: never-checked ones first, then those checked longest ago, with
 * the given order kept among equals. `lastChecked` returns a number that grows with
 * each check, or undefined. Choosing by age rather than by position means every item
 * is reached however the list is reshuffled between checks. Everything, in order,
 * when there are no more than `count`.
 */
export function takeLeastRecentlyChecked<T>(items: readonly T[], lastChecked: (item: T) => number | undefined, count: number): T[] {
    if (items.length <= count) {
        return [...items]
    }
    return items
        .map((item, index) => ({ item, index, checked: lastChecked(item) ?? Number.NEGATIVE_INFINITY }))
        .sort((a, b) => (a.checked === b.checked ? a.index - b.index : a.checked < b.checked ? -1 : 1))
        .slice(0, count)
        .map(({ item }) => item)
}

/**
 * Whether an open document and its file hold the same text. The line-ending style and
 * a leading byte-order mark are ignored: the client keeps both on disk when it edits a
 * file but may send the text without them, and neither changes what the child servers
 * report.
 */
export function isSameDocumentText(openText: string, diskText: string): boolean {
    return openText === diskText || comparableText(openText) === comparableText(diskText)
}

function comparableText(text: string): string {
    const withoutMark = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    return withoutMark.includes('\r\n') ? withoutMark.replaceAll('\r\n', '\n') : withoutMark
}
