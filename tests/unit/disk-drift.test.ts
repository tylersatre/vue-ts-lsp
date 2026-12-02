import { describe, it, expect } from 'vitest'
import { DocumentStore } from '@src/documents.js'
import { decodeDiskText, isSameDiskStamp, isSameDocumentText, takeLeastRecentlyChecked, type DiskStamp } from '@src/helpers/disk-drift.js'

const stamp = (mtimeMs: number, size = 10, ctimeMs = mtimeMs): DiskStamp => ({ mtimeMs, ctimeMs, size })

describe('isSameDiskStamp', () => {
    it('treats a document that was never verified as changed', () => {
        expect(isSameDiskStamp(undefined, stamp(1))).toBe(false)
    })

    it('matches only when mtime, ctime and size are all unchanged', () => {
        expect(isSameDiskStamp(stamp(1), stamp(1))).toBe(true)
        expect(isSameDiskStamp(stamp(1), stamp(2))).toBe(false)
        expect(isSameDiskStamp(stamp(1, 10), stamp(1, 11))).toBe(false)
        expect(isSameDiskStamp(stamp(1, 10, 1), stamp(1, 10, 2))).toBe(false)
    })
})

describe('decodeDiskText', () => {
    it('decodes UTF-8', () => {
        expect(decodeDiskText(Buffer.from('const café = 1\n', 'utf8'))).toBe('const café = 1\n')
    })

    it('decodes UTF-16LE when the file starts with its byte-order mark', () => {
        const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('const wide = 1\n', 'utf16le')])
        expect(decodeDiskText(bytes)).toBe('const wide = 1\n')
    })

    it('drops a leading UTF-8 byte-order mark and nothing else', () => {
        expect(decodeDiskText(Buffer.from('\uFEFFconst a = 1\r\n', 'utf8'))).toBe('const a = 1\r\n')
        expect(decodeDiskText(Buffer.from('a\uFEFFb', 'utf8'))).toBe('a\uFEFFb')
        expect(decodeDiskText(Buffer.from('\uFEFF', 'utf8'))).toBe('')
    })

    it('decodes an empty file as empty text', () => {
        expect(decodeDiskText(Buffer.alloc(0))).toBe('')
    })
})

describe('takeLeastRecentlyChecked', () => {
    const lastChecked = (checks: Record<string, number>) => (item: string) => checks[item]

    it('returns everything in order when there is no more than the requested count', () => {
        expect(takeLeastRecentlyChecked(['a', 'b', 'c'], lastChecked({ a: 3, b: 1 }), 3)).toEqual(['a', 'b', 'c'])
        expect(takeLeastRecentlyChecked([], lastChecked({}), 3)).toEqual([])
    })

    it('prefers items that were never checked, then those checked longest ago', () => {
        const checks = { a: 5, b: 2, d: 9, e: 1 }
        expect(takeLeastRecentlyChecked(['a', 'b', 'c', 'd', 'e'], lastChecked(checks), 3)).toEqual(['c', 'e', 'b'])
    })

    it('keeps the given order among items checked equally long ago', () => {
        expect(takeLeastRecentlyChecked(['a', 'b', 'c', 'd'], lastChecked({ a: 1, b: 1, c: 1, d: 1 }), 2)).toEqual(['a', 'b'])
        expect(takeLeastRecentlyChecked(['a', 'b', 'c', 'd'], lastChecked({}), 2)).toEqual(['a', 'b'])
    })

    it('reaches every item however the list is reshuffled between passes', () => {
        const items = Array.from({ length: 11 }, (_, index) => `item-${index}`)
        const checks: Record<string, number> = {}
        for (let pass = 1; pass <= 4; pass += 1) {
            // Drop a different item each pass, as a request for that document would.
            const candidates = items.filter((_, index) => index !== pass % 2)
            for (const item of takeLeastRecentlyChecked(candidates, lastChecked(checks), 3)) {
                checks[item] = pass
            }
            checks[items[pass % 2]!] = pass
        }
        expect(Object.keys(checks).sort()).toEqual([...items].sort())
    })
})

describe('isSameDocumentText', () => {
    it('matches identical text', () => {
        expect(isSameDocumentText('a\nb\n', 'a\nb\n')).toBe(true)
    })

    it('ignores the line-ending style', () => {
        expect(isSameDocumentText('a\nb\n', 'a\r\nb\r\n')).toBe(true)
        expect(isSameDocumentText('a\r\nb\r\n', 'a\nb\n')).toBe(true)
    })

    it('ignores a leading byte-order mark', () => {
        expect(isSameDocumentText('a\n', '\uFEFFa\n')).toBe(true)
        expect(isSameDocumentText('\uFEFFa\n', 'a\n')).toBe(true)
    })

    it('reports any other difference', () => {
        expect(isSameDocumentText('a\nb\n', 'a\nc\n')).toBe(false)
        expect(isSameDocumentText('a\nb\n', 'a\nb')).toBe(false)
        expect(isSameDocumentText('a\nb\n', 'a\n\nb\n')).toBe(false)
        expect(isSameDocumentText('a b', 'a\uFEFFb')).toBe(false)
    })
})

describe('DocumentStore downstream versions', () => {
    const uri = 'file:///workspace/doc.ts'

    it('uses the client version downstream until the document is re-synced from disk', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'a')
        expect(store.getDownstreamVersion(uri)).toBe(4)

        store.change(uri, 5, [{ text: 'b' }])
        expect(store.getDownstreamVersion(uri)).toBe(5)

        // A client that never drifts is never renumbered, even if its versions go backwards.
        store.change(uri, 2, [{ text: 'c' }])
        expect(store.getDownstreamVersion(uri)).toBe(2)
        expect(store.get(uri)).toEqual({ content: 'c', version: 2, languageId: 'typescript' })
    })

    it('has no downstream version for a document that is not open', () => {
        const store = new DocumentStore()
        expect(store.getDownstreamVersion(uri)).toBeUndefined()
        expect(store.resyncFromDisk(uri, 'disk', stamp(1))).toBeUndefined()
        store.markVerified(uri, stamp(1))
        expect(store.get(uri)).toBeUndefined()
    })

    it('re-syncs content with a higher downstream version while keeping the client version', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'client')
        const before = store.get(uri)

        expect(store.resyncFromDisk(uri, 'disk', stamp(1))).toBe(5)

        const after = store.get(uri)!
        expect(after).toEqual({ content: 'disk', version: 4, languageId: 'typescript', downstreamVersion: 5, diskStamp: stamp(1) })
        expect(store.getDownstreamVersion(uri)).toBe(5)
        // In-flight work compares the info object to notice a content replacement.
        expect(after).not.toBe(before)

        expect(store.resyncFromDisk(uri, 'disk again', stamp(2))).toBe(6)
        expect(store.get(uri)).toMatchObject({ content: 'disk again', version: 4, downstreamVersion: 6 })
    })

    it('keeps the protocol URI across a re-sync', () => {
        const store = new DocumentStore()
        store.open('file:///workspace/My%20Doc.ts', 'typescript', 1, 'client')
        store.resyncFromDisk('file:///workspace/My Doc.ts', 'disk', stamp(1))
        expect(store.getProtocolUri('file:///workspace/My Doc.ts')).toBe('file:///workspace/My%20Doc.ts')
    })

    it('sends a client change after a re-sync with a strictly higher downstream version', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'client')
        store.resyncFromDisk(uri, 'disk', stamp(1))

        store.change(uri, 5, [{ text: 'edit' }])
        expect(store.get(uri)).toMatchObject({ content: 'edit', version: 5, downstreamVersion: 6 })

        store.change(uri, 6, [{ text: 'edit 2' }])
        expect(store.get(uri)).toMatchObject({ version: 6, downstreamVersion: 7 })
    })

    it("adopts the client's version again once it is ahead of the downstream version", () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'client')
        store.resyncFromDisk(uri, 'disk', stamp(1))

        store.change(uri, 20, [{ text: 'edit' }])
        expect(store.getDownstreamVersion(uri)).toBe(20)

        store.change(uri, 21, [{ text: 'edit 2' }])
        expect(store.getDownstreamVersion(uri)).toBe(21)
    })

    it('continues downstream numbering when an open drifted document is opened again', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'client')
        store.resyncFromDisk(uri, 'disk', stamp(1))

        store.open(uri, 'typescript', 4, 'reopened')

        expect(store.get(uri)).toEqual({ content: 'reopened', version: 4, languageId: 'typescript', downstreamVersion: 6 })
    })

    it('continues above the downstream numbering of a closed document when it is opened again at a version already used', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 4, 'client')
        store.resyncFromDisk(uri, 'disk', stamp(1))
        store.close(uri)

        store.open(uri, 'typescript', 1, 'fresh')

        expect(store.get(uri)).toEqual({ content: 'fresh', version: 1, languageId: 'typescript', downstreamVersion: 6 })
        expect(store.getDownstreamVersion(uri)).toBe(6)
    })

    it('records a verification stamp and drops it when the client changes the document', () => {
        const store = new DocumentStore()
        store.open(uri, 'typescript', 1, 'client')
        store.markVerified(uri, stamp(7))
        expect(store.get(uri)?.diskStamp).toEqual(stamp(7))

        store.change(uri, 2, [{ text: 'edit' }])
        expect(store.get(uri)).toEqual({ content: 'edit', version: 2, languageId: 'typescript' })
    })
})
