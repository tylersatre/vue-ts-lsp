import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { CallHierarchyIncomingCall, Position, Range } from 'vscode-languageserver-protocol'
import type { LogLevel } from './logger.js'
import type { RequestDeadline } from './helpers/request-deadline.js'

export type ContentChange = {
    range?: {
        start: { line: number; character: number }
        end: { line: number; character: number }
    }
    text: string
}

export type LspLocation = {
    uri: string
    range: Range
}

export type CallHierarchyItemLike = {
    uri: string
    name: string
    kind: number
    range: Range
    selectionRange: Range
    detail?: string
    data?: unknown
}

export type RecentPositionContext = {
    uri: string
    position: Position
    capturedAt: number
}

export type TsserverDisplayPartLike = {
    text: string
}

export type TsserverJSDocTagLike = {
    name: string
    text?: string | TsserverDisplayPartLike[]
}

export type TsserverQuickInfoBodyLike = {
    displayString: string
    documentation?: string | TsserverDisplayPartLike[]
    tags?: TsserverJSDocTagLike[]
}

export type IncomingCallLike = {
    from: CallHierarchyItemLike
    fromRanges: CallHierarchyIncomingCall['fromRanges']
}

export type SpawnedConnection =
    | MessageConnection
    | {
          conn: MessageConnection
          kill?: () => void
      }

export type SpawnedConnectionResult = {
    conn: MessageConnection
    kill?: () => void
}

export type DownstreamTarget = 'vtsls' | 'vue_ls'

export type DownstreamRequestPriority = 'foreground' | 'background'

export type DownstreamRequestOptions = {
    retryOnTimeout?: boolean
    timeoutMs?: number
    priority?: DownstreamRequestPriority
    /**
     * The deadline of the client request this is sent for. Once it passes the request is
     * given up, nothing is sent or retried, and no restart is started on its behalf.
     * Background work (diagnostics nudges, the tsserver bridge) has none.
     */
    deadline?: RequestDeadline
}

export type PathAliasConfig = {
    baseUrl: string
    paths: Record<string, string[]>
}

export type TsserverRequestExecuteInfo = {
    executionTarget?: number
    expectsResult?: boolean
    isAsync?: boolean
    lowPriority?: boolean
}

export class DownstreamRequestTimeoutError extends Error {
    constructor(
        readonly target: DownstreamTarget,
        readonly method: string,
        readonly timeoutMs: number,
        // The connection the request was sent on, which may no longer be the current one.
        readonly connection?: MessageConnection
    ) {
        super(`${target} ${method} timed out after ${timeoutMs}ms`)
        this.name = 'DownstreamRequestTimeoutError'
    }
}

/**
 * A restart requested for a request timeout was refused by the restart rate limit while
 * the child was still running. Nothing was killed or superseded, so this is not a failed
 * recovery: the child stays in service and only the timed-out request fails.
 */
export class RestartSkippedError extends Error {
    constructor(
        readonly target: DownstreamTarget,
        detail: string
    ) {
        super(`${target} restart skipped: ${detail}`)
        this.name = 'RestartSkippedError'
    }
}

/**
 * The child server could not be recovered and the proxy carries on without it. Nothing
 * will restart it for the life of this process, so requests to it fail at once.
 */
export class ChildServerLostError extends Error {
    constructor(readonly target: DownstreamTarget) {
        super(`${target === 'vue_ls' ? 'vue-language-server' : target} is unavailable until the proxy is restarted`)
        this.name = 'ChildServerLostError'
    }
}

export interface CrashRecoveryOptions {
    cliLogLevel?: LogLevel | null
    spawnVtsls?: () => SpawnedConnection
    spawnVueLs?: () => SpawnedConnection
    delayMs?: number
    maxRestarts?: number
    windowMs?: number
    stabilityWindowMs?: number
    killVtsls?: () => void
    killVueLs?: () => void
    shutdownTimeoutMs?: number
    requestTimeoutMs?: number
    requestDeadlineMs?: number
}

export const VUE_DEFINITION_RETRY_DELAY_MS = 1000
export const VUE_TS_WARMUP_WINDOW_MS = 5000
export const VUE_PROJECT_WARMUP_DELAY_MS = 250
export const VUE_DIAGNOSTIC_NUDGE_DELAY_MS = 150
export const SCRIPT_DIAGNOSTIC_NUDGE_DELAY_MS = 100
export const VUE_LOADING_HOVER_RETRY_DELAY_MS = 150
export const WORKSPACE_SYMBOL_CONTEXT_MAX_AGE_MS = 120_000
export const DOWNSTREAM_REQUEST_TIMEOUT_MS = 15_000
// Claude Code abandons a request 60 s after sending it and never cancels it. The proxy's
// clock starts when its handler runs, which can be later than that, so the margin covers
// a busy event loop as well as the response write.
export const REQUEST_DEADLINE_MS = 45_000
export const VUE_DEFINITION_TIMEOUT_MS = 5000
export const VUE_HOVER_TIMEOUT_MS = 5000
export const WORKSPACE_SYMBOL_TIMEOUT_MS = 5000
export const VTSLS_BACKGROUND_IDLE_POLL_MS = 50
export const VTSLS_BACKGROUND_IDLE_MAX_WAIT_MS = 3_000
export const VTSLS_BACKGROUND_REQUEST_TIMEOUT_MS = 5_000
export type DiagnosticNudgeChannel = 'vue' | 'script'

export interface DiagnosticNudgeChannelState {
    pending: Map<string, ReturnType<typeof setTimeout>>
}

/** The diagnostics request the Vue and script nudges share; see `requestOpenDocumentsGeterr`. */
export interface OpenDocumentsGeterrState {
    /** Documents whose nudge asked for the request that is waiting, with `sends` as it was when each was edited. */
    waiting: Map<string, { sendsAtEdit: number }>
    /** Whether a request is in the background queue and has not been sent yet. */
    enqueued: boolean
    /** How many requests listing every open document the proxy has handed to vtsls. */
    sends: number
    /** The `sends` number of the latest such request that reached tsserver; failed ones cover nothing. */
    coveredThrough: number
}

/** A document a fallback stage opened on vtsls for itself; see `openTemporaryVtslsDocument`. */
export interface TemporaryVtslsDocument {
    /** The URI it was opened under, which its close must use. */
    uri: string
    /** The vtsls connection it was opened on; a replacement never had it open. */
    conn: MessageConnection
    /** Fallback stages still using it: the last one to finish closes it. */
    holders: number
}

// A recovered child must stay alive this long before its crash resets the
// consecutive-recovery give-up budget.
export const RECOVERY_STABILITY_WINDOW_MS = 30_000

export const WORKSPACE_SCAN_CACHE_TTL_MS = 5_000
// How long a whole-workspace scan for a client request runs before it gives the event
// loop a turn, so other requests and notifications are not held up behind it.
export const WORKSPACE_SCAN_SLICE_MS = 20
// The largest file a whole-workspace fallback scan reads and indexes from disk. Source
// people write stays far below it (the largest in the project this was measured on is
// 80 KB), while the bundled and minified scripts that projects commit start around it
// (800 KB to 2.6 MB there) and cost a parse of the whole file for results nobody wants.
export const MAX_FALLBACK_SCAN_FILE_BYTES = 512 * 1024
// How long the scans go without git's ignore rules after git could not answer (not a
// work tree yet, a timeout, a failed spawn) before it is asked again. Long enough that a
// git that times out holds the proxy up for its 2 s at most once a minute.
export const GIT_IGNORE_RETRY_INTERVAL_MS = 60_000
export const TS_EXECUTION_TARGET_SEMANTIC = 0
// Matches the 10MB cap Claude Code applies when it reads a file for didOpen.
export const MAX_SELF_HEAL_DOCUMENT_BYTES = 10_000_000
