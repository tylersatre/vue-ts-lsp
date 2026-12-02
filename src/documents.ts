import type { DiskStamp } from './helpers/disk-drift.js'
import { normalizeUriIdentity } from './helpers/uri.js'

export interface DocumentInfo {
    content: string
    /** The client's version of this content: the only version ever reported upstream. */
    version: number
    languageId: string
    /**
     * The last version sent to the child servers, tracked from the first time the proxy
     * re-syncs this document from disk behind the client's back, or from an open below a
     * version already used for it before it was closed. Absent means the child servers
     * are sent the client's versions untouched.
     */
    downstreamVersion?: number
    /** The file's stat when `content` was last found to match the disk; absent means unverified. */
    diskStamp?: DiskStamp
}

interface ContentChange {
    range?: {
        start: { line: number; character: number }
        end: { line: number; character: number }
    }
    text: string
}

/**
 * How many closed documents keep their last downstream version. Only documents the proxy
 * re-synced from disk have one, and an entry goes as soon as the document is opened again.
 */
const MAX_CLOSED_DOWNSTREAM_VERSIONS = 1024

export class DocumentStore {
    private readonly docs = new Map<string, { uri: string; info: DocumentInfo }>()
    /**
     * The last version sent downstream for a closed document whose downstream numbering
     * had run ahead of the client's. A publish computed before the close can still arrive
     * after the client opens the document again, under a version the client is about to
     * reuse (its counters are not reset), so the next open continues above this one.
     */
    private readonly closedDownstreamVersions = new Map<string, number>()

    open(uri: string, languageId: string, version: number, content: string): void {
        const identity = normalizeUriIdentity(uri)
        const previous = this.docs.get(identity)
        const info: DocumentInfo = { content, version, languageId }
        if (previous?.info.downstreamVersion !== undefined) {
            // Still open on the child servers, so their numbering continues.
            info.downstreamVersion = nextDownstreamVersion(previous.info, version)
        } else if (previous === undefined) {
            const closedDownstreamVersion = this.closedDownstreamVersions.get(identity)
            this.closedDownstreamVersions.delete(identity)
            if (closedDownstreamVersion !== undefined && version <= closedDownstreamVersion) {
                // A version the child servers have already seen for the closed document.
                info.downstreamVersion = closedDownstreamVersion + 1
            }
        }
        this.docs.set(identity, { uri: previous?.uri ?? uri, info })
    }

    change(uri: string, version: number, changes: ContentChange[]): void {
        const stored = this.docs.get(normalizeUriIdentity(uri))
        if (stored === undefined) return
        let content = stored.info.content
        for (const change of changes) {
            content = applyContentChange(content, change)
        }
        if (stored.info.downstreamVersion !== undefined) {
            stored.info.downstreamVersion = nextDownstreamVersion(stored.info, version)
        }
        stored.info.content = content
        stored.info.version = version
        // The client's text is authoritative but has not been compared with the disk.
        delete stored.info.diskStamp
    }

    /**
     * Replaces an open document's content with what is on disk, without a client edit.
     * The client's version stays; the returned version is the one to send downstream,
     * higher than anything sent for this document so far. The info object is replaced so
     * that work in flight can tell the content changed underneath it.
     */
    resyncFromDisk(uri: string, content: string, diskStamp: DiskStamp): number | undefined {
        const identity = normalizeUriIdentity(uri)
        const stored = this.docs.get(identity)
        if (stored === undefined) return undefined
        const downstreamVersion = (stored.info.downstreamVersion ?? stored.info.version) + 1
        this.docs.set(identity, {
            uri: stored.uri,
            info: { content, version: stored.info.version, languageId: stored.info.languageId, downstreamVersion, diskStamp }
        })
        return downstreamVersion
    }

    /** Records that the open content matched the file when it had this stat. */
    markVerified(uri: string, diskStamp: DiskStamp): void {
        const stored = this.docs.get(normalizeUriIdentity(uri))
        if (stored !== undefined) {
            stored.info.diskStamp = diskStamp
        }
    }

    /** The version the child servers hold for an open document. */
    getDownstreamVersion(uri: string): number | undefined {
        const info = this.docs.get(normalizeUriIdentity(uri))?.info
        return info === undefined ? undefined : (info.downstreamVersion ?? info.version)
    }

    close(uri: string): void {
        const identity = normalizeUriIdentity(uri)
        const downstreamVersion = this.docs.get(identity)?.info.downstreamVersion
        this.docs.delete(identity)
        if (downstreamVersion === undefined) {
            return
        }
        this.closedDownstreamVersions.delete(identity)
        this.closedDownstreamVersions.set(identity, downstreamVersion)
        if (this.closedDownstreamVersions.size > MAX_CLOSED_DOWNSTREAM_VERSIONS) {
            // The oldest close: its late publishes are long settled.
            const oldest = this.closedDownstreamVersions.keys().next().value
            if (oldest !== undefined) {
                this.closedDownstreamVersions.delete(oldest)
            }
        }
    }

    get(uri: string): DocumentInfo | undefined {
        return this.docs.get(normalizeUriIdentity(uri))?.info
    }

    /** The URI spelling originally used to open this document downstream. */
    getProtocolUri(uri: string): string | undefined {
        return this.docs.get(normalizeUriIdentity(uri))?.uri
    }

    getAll(): ReadonlyMap<string, DocumentInfo> {
        return new Map(Array.from(this.docs.values(), ({ uri, info }) => [uri, info]))
    }
}

/**
 * Versions sent downstream must keep increasing while a document stays open on a child
 * server. Once a disk re-sync has used a number the client does not know about, the
 * client's next version may collide with it, so it is moved past the last one sent.
 */
function nextDownstreamVersion(info: DocumentInfo, clientVersion: number): number {
    return Math.max(clientVersion, (info.downstreamVersion ?? info.version) + 1)
}

function applyContentChange(content: string, change: ContentChange): string {
    if (change.range === undefined) {
        return change.text
    }
    const lines = content.split('\n')
    const startOffset = lineCharToOffset(lines, change.range.start.line, change.range.start.character)
    const endOffset = lineCharToOffset(lines, change.range.end.line, change.range.end.character)
    return content.slice(0, startOffset) + change.text + content.slice(endOffset)
}

export function computeDocumentEnd(content: string): {
    line: number
    character: number
} {
    const lines = content.split('\n')
    const lastLine = lines.length - 1
    const lastLineLength = lines[lastLine]!.length
    return { line: lastLine, character: lastLineLength }
}

function lineCharToOffset(lines: string[], line: number, character: number): number {
    let offset = 0
    for (let i = 0; i < line && i < lines.length; i++) {
        offset += lines[i]!.length + 1
    }
    return offset + character
}
