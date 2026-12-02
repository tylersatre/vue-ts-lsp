import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
    hasExplicitLogLevelArg,
    installUnhandledRejectionGuard,
    main,
    parseArgs,
    parseCliCommand,
    readPackageVersion,
    runCliCommand,
    usageText
} from '@src/index.js'

const packageVersion = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version

describe('parseArgs', () => {
    it('defaults to logLevel:error', () => {
        expect(parseArgs([])).toMatchObject({ logLevel: 'error' })
    })

    it('parses --log-level=warn', () => {
        expect(parseArgs(['--log-level=warn'])).toMatchObject({ logLevel: 'warn' })
    })

    it('parses --log-level info (space-separated)', () => {
        expect(parseArgs(['--log-level', 'info'])).toMatchObject({
            logLevel: 'info'
        })
    })

    it('parses --log-level=debug', () => {
        expect(parseArgs(['--log-level=debug'])).toMatchObject({
            logLevel: 'debug'
        })
    })

    it('parses --log-level=error', () => {
        expect(parseArgs(['--log-level=error'])).toMatchObject({
            logLevel: 'error'
        })
    })

    it('ignores invalid log level, keeps default', () => {
        expect(parseArgs(['--log-level=verbose'])).toMatchObject({
            logLevel: 'error'
        })
    })

    it('ignores invalid space-separated log level', () => {
        expect(parseArgs(['--log-level', 'trace'])).toMatchObject({
            logLevel: 'error'
        })
    })

    it('returns both fields correctly with no args', () => {
        expect(parseArgs([])).toEqual({ logLevel: 'error' })
    })
})

describe('hasExplicitLogLevelArg', () => {
    it('returns true for valid equals-form log levels', () => {
        expect(hasExplicitLogLevelArg(['--log-level=debug'])).toBe(true)
    })

    it('returns true for valid space-separated log levels', () => {
        expect(hasExplicitLogLevelArg(['--log-level', 'warn'])).toBe(true)
    })

    it('returns false when no log-level flag is provided', () => {
        expect(hasExplicitLogLevelArg([])).toBe(false)
    })

    it('returns false for invalid log-level flags', () => {
        expect(hasExplicitLogLevelArg(['--log-level=trace'])).toBe(false)
        expect(hasExplicitLogLevelArg(['--log-level', 'verbose'])).toBe(false)
    })
})

describe('installUnhandledRejectionGuard', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('registers a handler that logs to stderr without exiting the process', () => {
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('process.exit called')
        })
        let handler: ((reason: unknown) => void) | undefined
        const onSpy = vi.spyOn(process, 'on').mockImplementation((event: string | symbol, listener: (...args: unknown[]) => void) => {
            if (event === 'unhandledRejection') {
                handler = listener
            }
            return process
        })

        installUnhandledRejectionGuard()

        expect(onSpy).toHaveBeenCalledWith('unhandledRejection', expect.any(Function))
        expect(handler).toBeDefined()
        expect(() => handler!(new Error('write EPIPE'))).not.toThrow()
        expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('write EPIPE'))
        expect(exitSpy).not.toHaveBeenCalled()
    })
})

describe('parseCliCommand', () => {
    it('serves when there are no arguments', () => {
        expect(parseCliCommand([])).toBe('serve')
    })

    it.each([['--version'], ['-v']])('returns version for %s', (flag) => {
        expect(parseCliCommand([flag])).toBe('version')
    })

    it.each([['--help'], ['-h']])('returns help for %s', (flag) => {
        expect(parseCliCommand([flag])).toBe('help')
    })

    it('finds the flag among log-level arguments', () => {
        expect(parseCliCommand(['--log-level=debug', '--version'])).toBe('version')
        expect(parseCliCommand(['--log-level', 'info', '-h'])).toBe('help')
    })

    it('lets the first of --version and --help win', () => {
        expect(parseCliCommand(['--help', '--version'])).toBe('help')
        expect(parseCliCommand(['-v', '-h'])).toBe('version')
    })

    it('keeps serving for --stdio and unknown flags', () => {
        expect(parseCliCommand(['--stdio'])).toBe('serve')
        expect(parseCliCommand(['--some-future-flag', '--log-level=warn'])).toBe('serve')
        expect(parseCliCommand(['--versions', '--helpful', '-vh'])).toBe('serve')
    })

    it('does not treat arguments after -- as options', () => {
        expect(parseCliCommand(['--', '--version'])).toBe('serve')
    })
})

describe('readPackageVersion', () => {
    it("reads the package's own version", () => {
        expect(readPackageVersion()).toBe(packageVersion)
    })

    it('throws when the manifest has no version', () => {
        const dir = mkdtempSync(join(tmpdir(), 'vue-ts-lsp-manifest-'))
        try {
            const manifest = join(dir, 'package.json')
            writeFileSync(manifest, '{"name":"x"}')
            expect(() => readPackageVersion(pathToFileURL(manifest))).toThrow(/version/)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('usageText', () => {
    it('describes the program and every option', () => {
        const text = usageText()
        expect(text).toMatch(/^Usage: vue-ts-lsp/)
        expect(text).toContain('Claude Code')
        expect(text).toContain('stdio')
        for (const option of ['--log-level <level>', '--log-level=<level>', 'error', 'warn', 'info', 'debug', '-v, --version', '-h, --help']) {
            expect(text).toContain(option)
        }
        expect(text.endsWith('\n')).toBe(true)
    })
})

describe('runCliCommand', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('writes the bare version and a newline, and exits 0', async () => {
        const write = vi.fn(async (_text: string) => {})
        await expect(runCliCommand('version', { write })).resolves.toBe(0)
        expect(write).toHaveBeenCalledExactlyOnceWith(`${packageVersion}\n`)
    })

    it('writes the usage text and exits 0', async () => {
        const write = vi.fn(async (_text: string) => {})
        await expect(runCliCommand('help', { write })).resolves.toBe(0)
        expect(write).toHaveBeenCalledExactlyOnceWith(usageText())
    })

    it('reports a version that cannot be read on stderr and exits 1', async () => {
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const write = vi.fn(async (_text: string) => {})
        const readVersion = (): string => {
            throw new Error('ENOENT: package.json')
        }

        await expect(runCliCommand('version', { write, readVersion })).resolves.toBe(1)

        expect(write).not.toHaveBeenCalled()
        expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('ENOENT: package.json'))
    })

    it('exits 1 when the output cannot be written', async () => {
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const write = vi.fn(async (_text: string) => {
            throw new Error('write EPIPE')
        })

        await expect(runCliCommand('help', { write })).resolves.toBe(1)

        expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('write EPIPE'))
    })
})

describe('main', () => {
    afterEach(() => {
        process.exitCode = undefined
    })

    it.each([
        [['--version'], 'version'],
        [['-v'], 'version'],
        [['--help'], 'help'],
        [['--stdio', '-h'], 'help']
    ] as const)('%j prints without starting the server', async (argv, command) => {
        const startServer = vi.fn()
        const run = vi.fn().mockResolvedValue(0)

        await main([...argv], { startServer, runCliCommand: run })

        expect(startServer).not.toHaveBeenCalled()
        expect(run).toHaveBeenCalledWith(command)
        expect(process.exitCode).toBe(0)
    })

    it('sets the exit code the command returns', async () => {
        await main(['--version'], { startServer: vi.fn(), runCliCommand: vi.fn().mockResolvedValue(1) })

        expect(process.exitCode).toBe(1)
    })

    it.each([[[]], [['--stdio']], [['--log-level', 'debug']], [['--', '--version']]])('%j starts the server', async (argv) => {
        const startServer = vi.fn()
        const run = vi.fn()

        await main([...argv], { startServer, runCliCommand: run })

        expect(startServer).toHaveBeenCalledWith(argv)
        expect(run).not.toHaveBeenCalled()
    })
})
