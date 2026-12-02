import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeStaleSmokeScratchDirectories, smokeScratchDirectory } from '../smoke/fixture-workspace.js'

describe('smoke scratch directories', () => {
    let parent: string

    beforeEach(() => {
        parent = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-scratch-'))
    })

    afterEach(() => {
        fs.rmSync(parent, { recursive: true, force: true })
    })

    it('removes scratch directories whose owning process is gone and nothing else', () => {
        const deadPid = spawnSync(process.execPath, ['-e', '']).pid
        const stale = `__first_edit_open_smoke_${deadPid}__`
        const live = `__disk_drift_smoke_${process.pid}__`
        for (const name of [stale, live, 'components', '__not_a_scratch__']) {
            fs.mkdirSync(path.join(parent, name))
        }
        fs.writeFileSync(path.join(parent, stale, 'leftover.ts'), 'export const leftover: string = 1\n')

        expect(removeStaleSmokeScratchDirectories(parent)).toEqual([stale])
        expect(fs.readdirSync(parent).sort()).toEqual([live, '__not_a_scratch__', 'components'].sort())
    })

    it('does nothing when the parent directory does not exist', () => {
        expect(removeStaleSmokeScratchDirectories(path.join(parent, 'missing'))).toEqual([])
    })

    it('names a scratch directory after its label and the current process without creating it', () => {
        const scratch = smokeScratchDirectory('example')
        expect(path.basename(scratch.path)).toBe(`__example_smoke_${process.pid}__`)
        expect(path.basename(scratch.path)).toMatch(/^__.+_smoke_\d+__$/)
        expect(fs.existsSync(scratch.path)).toBe(false)
    })
})
