import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { InitializeParams } from 'vscode-languageserver-protocol'
import { DocumentStore } from './documents.js'
import { DiagnosticsStore } from './diagnostics.js'
import { createWorkspaceScanCache, type WorkspaceScanCache } from './proxy-workspace.js'
import { RetryTracker } from './recovery.js'
import type { WorkspaceConfig } from './config.js'
import type {
    CrashRecoveryOptions,
    DiagnosticNudgeChannel,
    DiagnosticNudgeChannelState,
    OpenDocumentsGeterrState,
    PathAliasConfig,
    RecentPositionContext,
    TemporaryVtslsDocument
} from './proxy-types.js'
import { DOWNSTREAM_REQUEST_TIMEOUT_MS, RECOVERY_STABILITY_WINDOW_MS, REQUEST_DEADLINE_MS } from './proxy-types.js'

export interface ProxyContext {
    // Connections (mutable — reassigned during crash recovery)
    upstream: MessageConnection
    currentVtsls: MessageConnection
    currentVueLs: MessageConnection
    currentKillVtsls: (() => void) | undefined
    currentKillVueLs: (() => void) | undefined
    crashOptions: CrashRecoveryOptions | undefined
    // Only these published connection identities may contribute diagnostics.
    // Recovery sets the relevant entry to null before its delay begins.
    vtslsDiagnosticsConnection: MessageConnection | null
    vueLsDiagnosticsConnection: MessageConnection | null

    // Initialization
    savedInitParams: InitializeParams | null
    savedVueTypescriptPluginLocation: string | null
    /** `typescript.tsdk` for vtsls when the workspace root was widened (see helpers/workspace-root.ts). */
    savedWorkspaceTsdk: string | null
    workspaceConfig: WorkspaceConfig
    initializeCompletedAt: number
    loggedVueTsWarmup: boolean

    // Recovery & timing
    shuttingDown: boolean
    recoveryShutdownHandlers: Set<() => void>
    delayMs: number
    requestTimeoutMs: number
    // Overall budget for one client request, across every stage of its fallback ladder.
    requestDeadlineMs: number
    vtslsRetry: RetryTracker
    vueLsRetry: RetryTracker
    vtslsRecoveryPromise: Promise<void> | null
    vueLsRecoveryPromise: Promise<void> | null
    // Wall-clock-independent bound on self-scheduled recovery retries: the sliding
    // RetryTracker window can't stop a chain whose attempts each outlast it.
    vtslsConsecutiveRecoveryFailures: number
    vueLsConsecutiveRecoveryFailures: number
    recoveryStabilityWindowMs: number
    vtslsInitialized: boolean
    intentionalRecoveryCloses: Set<MessageConnection>
    // Published child connections whose close has been observed, i.e. dead children.
    closedChildConnections: WeakSet<MessageConnection>
    // Terminal: vue_ls recovery was abandoned and the proxy carries on with vtsls alone.
    // Nothing restarts vue_ls after this; listeners release requests pending on it.
    vueLsLost: boolean
    vueLsLostListeners: Set<() => void>

    // Stores
    documentStore: DocumentStore
    // Documents a fallback stage opened on vtsls for itself, by URI identity; the client
    // does not have them open (see openTemporaryVtslsDocument).
    temporaryVtslsDocuments: Map<string, TemporaryVtslsDocument>
    diagnosticsStore: DiagnosticsStore
    pathAliasConfigCache: Map<string, PathAliasConfig[]>
    workspaceScanCache: WorkspaceScanCache

    // Diagnostics nudging
    lastVtslsDiagnosticsAt: Map<string, number>
    diagnosticNudges: Map<DiagnosticNudgeChannel, DiagnosticNudgeChannelState>
    openDocumentsGeterr: OpenDocumentsGeterrState

    // Background queue & tracking
    activeForegroundVtslsRequests: number
    vtslsBackgroundQueue: Promise<void>
    lastPositionContext: RecentPositionContext | null

    // Recovery callbacks (wired by orchestrator to avoid circular deps)
    recoverVtsls: (reason: string, forceKill?: boolean) => Promise<void>
    recoverVueLs: (reason: string, forceKill?: boolean) => Promise<void>
    // Fatal-exit callback (wired by orchestrator): vtsls is gone for good, so shut down
    // what is left and exit non-zero for the client to restart the proxy.
    exitUnrecoverable: (reason: string) => void
}

export function createProxyContext(
    upstream: MessageConnection,
    vtsls: MessageConnection,
    vueLs: MessageConnection,
    crashOptions?: CrashRecoveryOptions
): ProxyContext {
    return {
        upstream,
        currentVtsls: vtsls,
        currentVueLs: vueLs,
        currentKillVtsls: crashOptions?.killVtsls,
        currentKillVueLs: crashOptions?.killVueLs,
        crashOptions,
        vtslsDiagnosticsConnection: vtsls,
        vueLsDiagnosticsConnection: vueLs,

        savedInitParams: null,
        savedVueTypescriptPluginLocation: null,
        savedWorkspaceTsdk: null,
        workspaceConfig: { ignoreDirectories: [], logLevel: null },
        initializeCompletedAt: 0,
        loggedVueTsWarmup: false,

        shuttingDown: false,
        recoveryShutdownHandlers: new Set(),
        delayMs: crashOptions?.delayMs ?? 1000,
        requestTimeoutMs: crashOptions?.requestTimeoutMs ?? DOWNSTREAM_REQUEST_TIMEOUT_MS,
        requestDeadlineMs: crashOptions?.requestDeadlineMs ?? REQUEST_DEADLINE_MS,
        vtslsRetry: new RetryTracker(crashOptions?.maxRestarts, crashOptions?.windowMs),
        vueLsRetry: new RetryTracker(crashOptions?.maxRestarts, crashOptions?.windowMs),
        vtslsRecoveryPromise: null,
        vueLsRecoveryPromise: null,
        vtslsConsecutiveRecoveryFailures: 0,
        vueLsConsecutiveRecoveryFailures: 0,
        recoveryStabilityWindowMs: crashOptions?.stabilityWindowMs ?? RECOVERY_STABILITY_WINDOW_MS,
        vtslsInitialized: true,
        intentionalRecoveryCloses: new Set(),
        closedChildConnections: new WeakSet(),
        vueLsLost: false,
        vueLsLostListeners: new Set(),

        documentStore: new DocumentStore(),
        temporaryVtslsDocuments: new Map(),
        diagnosticsStore: new DiagnosticsStore(),
        pathAliasConfigCache: new Map(),
        workspaceScanCache: createWorkspaceScanCache(),

        lastVtslsDiagnosticsAt: new Map(),
        diagnosticNudges: new Map([
            ['vue', { pending: new Map() }],
            ['script', { pending: new Map() }]
        ]),
        openDocumentsGeterr: { waiting: new Map(), enqueued: false, sends: 0, coveredThrough: 0 },

        activeForegroundVtslsRequests: 0,
        vtslsBackgroundQueue: Promise.resolve(),
        lastPositionContext: null,

        // Placeholder — wired by orchestrator after recovery module is set up
        recoverVtsls: () => Promise.resolve(),
        recoverVueLs: () => Promise.resolve(),
        exitUnrecoverable: () => {}
    }
}
