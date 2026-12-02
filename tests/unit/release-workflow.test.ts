import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RELEASE_WORKFLOW_PATH = path.resolve(process.cwd(), '.github', 'workflows', 'release.yml')

const CI_WORKFLOW_PATH = path.resolve(process.cwd(), '.github', 'workflows', 'ci.yml')
const STDOUT_GUARD_PATTERN = String.raw`console\.[A-Za-z]+\(|process\.stdout`
// The one allowed stdout reference, anchored to its file and to the whole line of
// `grep -rn` output (`file:line:text`). Only constructs that mean the same in POSIX ERE
// and in a JS RegExp, so the tests below can apply it directly.
const STDOUT_GUARD_ALLOWLIST = String.raw`^src/upstream\.ts:[0-9]+: *const stdout = process\.stdout$`
const STDOUT_GUARD_FILTER = `grep -vE '${STDOUT_GUARD_ALLOWLIST}'`

const WORKFLOWS = [
    { name: 'ci', file: CI_WORKFLOW_PATH },
    { name: 'release', file: RELEASE_WORKFLOW_PATH }
]

/** Every `grep -v…` exclusion in the workflow, with the pattern it filters on. */
function exclusionFilters(workflow: string): string[] {
    return [...workflow.matchAll(/grep\s+-[A-Za-z]*v[A-Za-z]*\s+(\S.*?)(?=\s*(?:;|\||$))/gm)].map((match) => match[1]!)
}

/** Applies the workflow's own exclusion to `grep -rn` output lines; returns the lines the check still flags. */
function flaggedBy(workflow: string, lines: string[]): string[] {
    const filters = exclusionFilters(workflow)
    expect(filters).toHaveLength(1)
    const quoted = /^'([^']*)'$/.exec(filters[0]!)
    expect(quoted).not.toBeNull()
    const allowed = new RegExp(quoted![1]!)
    return lines.filter((line) => !allowed.test(line))
}

function guardLineAsGrepOutput(): string {
    const lines = fs.readFileSync(path.resolve(process.cwd(), 'src', 'upstream.ts'), 'utf8').split('\n')
    const index = lines.findIndex((line) => line.includes('process.stdout'))
    expect(index).toBeGreaterThanOrEqual(0)
    return `src/upstream.ts:${index + 1}:${lines[index]}`
}

describe('release workflow', () => {
    it('installs smoke fixture dependencies before running tests', () => {
        const workflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8')
        const installStep = 'run: npm run install:smoke-fixture'
        const testStep = 'run: npm test'

        expect(workflow).toContain(installStep)
        expect(workflow.indexOf(installStep)).toBeGreaterThanOrEqual(0)
        expect(workflow.indexOf(testStep)).toBeGreaterThan(workflow.indexOf(installStep))
    })

    it('runs the broadened stdout guard before publishing', () => {
        const workflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8')
        expect(workflow).toContain(STDOUT_GUARD_PATTERN)
        expect(workflow).toContain(STDOUT_GUARD_FILTER)
    })

    it('requests npm provenance on the publish step', () => {
        const workflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8')
        expect(workflow).toContain('NPM_CONFIG_PROVENANCE')
    })
})

describe('ci workflow', () => {
    it('runs the broadened stdout guard (not just console.log)', () => {
        const workflow = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8')
        expect(workflow).toContain(STDOUT_GUARD_PATTERN)
        expect(workflow).toContain(STDOUT_GUARD_FILTER)
    })

    it('allowlists a line that exists exactly once in the transport module', () => {
        const upstream = fs.readFileSync(path.resolve(process.cwd(), 'src', 'upstream.ts'), 'utf8')
        const stdoutReferences = upstream.split('\n').filter((line) => line.includes('process.stdout'))
        expect(stdoutReferences.map((line) => line.trim())).toEqual(['const stdout = process.stdout'])
    })

    it('runs format:check', () => {
        const workflow = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8')
        expect(workflow).toContain('npm run format:check')
    })

    it('runs the test suite with coverage so thresholds gate PRs', () => {
        const workflow = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8')
        expect(workflow).toContain('npm run test:coverage')
    })
})

describe.each(WORKFLOWS)('stdout guard exclusion in the $name workflow', ({ file }) => {
    const workflow = fs.readFileSync(file, 'utf8')

    it('is the single pinned, anchored line filter', () => {
        expect(exclusionFilters(workflow)).toEqual([`'${STDOUT_GUARD_ALLOWLIST}'`])
        expect(workflow).not.toContain('--exclude')
    })

    // The exclusion must stay line-scoped: excluding the whole upstream.ts file
    // would whitelist debug prints in the module that owns the stdout transport.
    it('does not exclude the whole transport module', () => {
        const otherUpstreamLines = [
            "src/upstream.ts:12:    console.log('debug')",
            "src/upstream.ts:40:    process.stdout.write('debug')",
            'src/upstream.ts:41:    const stdout = process.stdout // and more'
        ]
        expect(flaggedBy(workflow, otherUpstreamLines)).toEqual(otherUpstreamLines)
    })

    it('lets through only the real guard line', () => {
        const guardLine = guardLineAsGrepOutput()
        const lookalikes = [
            'src/other.ts:3:const stdout = process.stdout.write.bind(process.stdout)',
            'src/other.ts:9:    const stdout = process.stdout; stdout.write("debug")',
            'src/other.ts:27:    const stdout = process.stdout',
            'src/proxy.ts:1:// const stdout = process.stdout',
            'src/upstream.ts:40:const stdout = process.stdout.write.bind(process.stdout)',
            'src/upstream.ts:41:// const stdout = process.stdout',
            'src/upstream.tsx:27:    const stdout = process.stdout',
            'src/helpers/src/upstream.ts:27:    const stdout = process.stdout'
        ]
        expect(flaggedBy(workflow, [guardLine, ...lookalikes])).toEqual(lookalikes)
    })
})

describe('dependency policy', () => {
    it('tells Dependabot never to offer TypeScript major updates (no TS 7 API)', () => {
        const dependabot = fs.readFileSync(path.resolve(process.cwd(), '.github', 'dependabot.yml'), 'utf8')
        expect(dependabot).toContain('dependency-name: typescript')
        expect(dependabot).toContain('version-update:semver-major')
    })

    it('keeps typescript pinned to the 6.x line', () => {
        const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
            dependencies: Record<string, string>
        }
        expect(pkg.dependencies['typescript']).toMatch(/^\^6\./)
    })
})
