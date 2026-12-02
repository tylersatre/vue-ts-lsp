import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setLogLevel, initFileLogging, type LogLevel } from './logger.js'
import { createUpstreamConnection, installStdoutGuard, writeCliOutput } from './upstream.js'
import { spawnServer, vtslsCommand, vueLsCommand } from './spawn.js'
import { setupProxy } from './proxy.js'

const VALID_LEVELS = new Set<LogLevel>(['error', 'warn', 'info', 'debug'])

export function parseArgs(argv: string[]): { logLevel: LogLevel } {
    let logLevel: LogLevel = 'error'
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--log-level' && i + 1 < argv.length) {
            const candidate = argv[i + 1]
            if (VALID_LEVELS.has(candidate as LogLevel)) {
                logLevel = candidate as LogLevel
            }
        } else if (argv[i]?.startsWith('--log-level=')) {
            const candidate = argv[i]!.slice('--log-level='.length)
            if (VALID_LEVELS.has(candidate as LogLevel)) {
                logLevel = candidate as LogLevel
            }
        }
    }
    return { logLevel }
}

export function hasExplicitLogLevelArg(argv: string[]): boolean {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--log-level' && i + 1 < argv.length) {
            const candidate = argv[i + 1]
            if (VALID_LEVELS.has(candidate as LogLevel)) {
                return true
            }
        } else if (argv[i]?.startsWith('--log-level=')) {
            const candidate = argv[i]!.slice('--log-level='.length)
            if (VALID_LEVELS.has(candidate as LogLevel)) {
                return true
            }
        }
    }
    return false
}

export type CliCommand = 'serve' | 'version' | 'help'

/**
 * Picks what this invocation does. Only `-v`/`--version` and `-h`/`--help` stop the server from
 * starting (the first one given wins); every other argument, `--stdio` and unknown flags
 * included, leaves the normal server mode, since an LSP client may pass arguments of its own.
 */
export function parseCliCommand(argv: readonly string[]): CliCommand {
    for (const arg of argv) {
        if (arg === '--') {
            break
        }
        if (arg === '--version' || arg === '-v') {
            return 'version'
        }
        if (arg === '--help' || arg === '-h') {
            return 'help'
        }
    }
    return 'serve'
}

/**
 * Reads the version from the package manifest at run time. The default path resolves to the
 * package root from both `src/index.ts` and the bundled `dist/index.js`, one level below it.
 */
export function readPackageVersion(manifest: URL = new URL('../package.json', import.meta.url)): string {
    const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown }
    if (typeof version !== 'string' || version === '') {
        throw new Error(`No version in ${fileURLToPath(manifest)}`)
    }
    return version
}

export function usageText(): string {
    return [
        'Usage: vue-ts-lsp [options]',
        '',
        'Unified Vue + TypeScript language server: an LSP proxy over stdio for vtsls and',
        'vue-language-server. It is meant to be launched by an LSP client such as Claude Code,',
        'not run by hand.',
        '',
        'Options:',
        '  --log-level <level>   Logging verbosity: error (default), warn, info, debug.',
        '                        Also accepted as --log-level=<level>.',
        '  -v, --version         Print the version and exit.',
        '  -h, --help            Print this help and exit.',
        ''
    ].join('\n')
}

export interface CliCommandDeps {
    write?: (text: string) => Promise<void>
    readVersion?: () => string
}

/** Prints the output of `--version` or `--help` and returns the exit code; nothing else is started. */
export async function runCliCommand(command: Exclude<CliCommand, 'serve'>, deps: CliCommandDeps = {}): Promise<number> {
    const { write = writeCliOutput, readVersion = readPackageVersion } = deps
    try {
        await write(command === 'version' ? `${readVersion()}\n` : usageText())
        return 0
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        process.stderr.write(`[vue-ts-lsp] ${command === 'version' ? 'Could not print the version' : 'Could not print the help'}: ${msg}\n`)
        return 1
    }
}

/**
 * Defense-in-depth: notification sends go through safeSendNotification, but any
 * rejection that still escapes must not terminate the proxy (Node's default), which
 * would orphan both child servers.
 */
export function installUnhandledRejectionGuard(): void {
    process.on('unhandledRejection', (reason: unknown) => {
        const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
        process.stderr.write(`[vue-ts-lsp] Unhandled promise rejection: ${msg}\n`)
    })
}

function startServer(argv: string[]): void {
    // First, before anything below can write: from here on only the JSON-RPC transport reaches stdout.
    installStdoutGuard()
    installUnhandledRejectionGuard()
    const { logLevel } = parseArgs(argv)
    const cliLogLevel = hasExplicitLogLevelArg(argv) ? logLevel : null
    setLogLevel(logLevel)

    try {
        initFileLogging()
    } catch {
        process.stderr.write('[vue-ts-lsp] Warning: could not initialize file logging\n')
    }

    const upstream = createUpstreamConnection()
    const vtslsCfg = vtslsCommand()
    const vueLsCfg = vueLsCommand()
    const { conn: vtsls, kill: killVtsls } = spawnServer(vtslsCfg.command, vtslsCfg.args)
    const { conn: vueLs, kill: killVueLs } = spawnServer(vueLsCfg.command, vueLsCfg.args)
    setupProxy(upstream, vtsls, vueLs, {
        cliLogLevel,
        spawnVtsls: () => spawnServer(vtslsCfg.command, vtslsCfg.args, { exitOnProcessError: false }),
        spawnVueLs: () => spawnServer(vueLsCfg.command, vueLsCfg.args, { exitOnProcessError: false }),
        killVtsls,
        killVueLs
    })
}

export interface MainDeps {
    startServer?: (argv: string[]) => void
    runCliCommand?: (command: Exclude<CliCommand, 'serve'>) => Promise<number>
}

/**
 * The entrypoint: `--version`/`--help` print and set the exit code without starting
 * anything (the process ends once the output is flushed); anything else starts the server.
 */
export async function main(argv: string[], deps: MainDeps = {}): Promise<void> {
    const command = parseCliCommand(argv)
    if (command === 'serve') {
        ;(deps.startServer ?? startServer)(argv)
        return
    }
    process.exitCode = await (deps.runCliCommand ?? runCliCommand)(command)
}

// Resolve symlinks so npm-linked binaries still satisfy the entrypoint guard.
if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    void main(process.argv.slice(2))
}
