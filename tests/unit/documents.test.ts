import { describe, it, expect } from 'vitest'
import { DocumentStore, computeDocumentEnd } from '@src/documents.js'

const VUE_FIXTURE = `<template>
  <div class="container">
    <button @click="handleClick" v-if="isVisible">
      {{ label }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  label: string
  initialCount?: number
}>()

const emit = defineEmits<{
  (e: 'click', count: number): void
}>()

const count = ref(props.initialCount ?? 0)
const isVisible = computed(() => count.value >= 0)

function handleClick() {
  count.value++
  emit('click', count.value)
}
</script>

<style scoped>
.container {
  padding: 1rem;
}
</style>`

describe('DocumentStore', () => {
    it('open adds document to store', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'const x = 1;')
        expect(store.get('file:///foo.ts')).toEqual({
            content: 'const x = 1;',
            version: 1,
            languageId: 'typescript'
        })
    })

    it('open overwrites existing document', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'old')
        store.open('file:///foo.ts', 'typescript', 2, 'new')
        expect(store.get('file:///foo.ts')?.content).toBe('new')
        expect(store.get('file:///foo.ts')?.version).toBe(2)
    })

    it('close removes document from store', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, '')
        store.close('file:///foo.ts')
        expect(store.get('file:///foo.ts')).toBeUndefined()
    })

    it('close with unknown URI is a no-op', () => {
        const store = new DocumentStore()
        expect(() => store.close('file:///unknown.ts')).not.toThrow()
    })

    it('change updates content with full document replacement (no range)', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'const x = 1;')
        store.change('file:///foo.ts', 2, [{ text: 'const x = 2;' }])
        expect(store.get('file:///foo.ts')).toEqual({
            content: 'const x = 2;',
            version: 2,
            languageId: 'typescript'
        })
    })

    it('change updates version', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'hello')
        store.change('file:///foo.ts', 5, [{ text: 'hello' }])
        expect(store.get('file:///foo.ts')?.version).toBe(5)
    })

    it('change applies incremental patch', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'const x = 1;\nconst y = 2;')
        store.change('file:///foo.ts', 2, [
            {
                range: {
                    start: { line: 0, character: 10 },
                    end: { line: 0, character: 11 }
                },
                text: '42'
            }
        ])
        expect(store.get('file:///foo.ts')?.content).toBe('const x = 42;\nconst y = 2;')
    })

    it('change applies multiple incremental patches sequentially', () => {
        const store = new DocumentStore()
        store.open('file:///foo.ts', 'typescript', 1, 'abc')
        store.change('file:///foo.ts', 2, [
            {
                range: {
                    start: { line: 0, character: 2 },
                    end: { line: 0, character: 3 }
                },
                text: 'Z'
            },
            {
                range: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 1 }
                },
                text: 'X'
            }
        ])
        expect(store.get('file:///foo.ts')?.content).toBe('XbZ')
    })

    it('change with unknown URI is a no-op', () => {
        const store = new DocumentStore()
        expect(() => store.change('file:///unknown.ts', 1, [{ text: 'x' }])).not.toThrow()
    })

    it('getAll returns all open documents', () => {
        const store = new DocumentStore()
        store.open('file:///a.ts', 'typescript', 1, 'a')
        store.open('file:///b.vue', 'vue', 2, 'b')
        const all = store.getAll()
        expect(all.size).toBe(2)
        expect(all.get('file:///a.ts')?.content).toBe('a')
        expect(all.get('file:///b.vue')?.content).toBe('b')
    })

    it('getAll excludes closed documents', () => {
        const store = new DocumentStore()
        store.open('file:///a.ts', 'typescript', 1, 'a')
        store.open('file:///b.ts', 'typescript', 1, 'b')
        store.close('file:///a.ts')
        expect(store.getAll().size).toBe(1)
    })

    it('shares live content across equivalent local file URI spellings while retaining the protocol URI', () => {
        const store = new DocumentStore()
        store.open('file://localhost/tmp/example.ts', 'typescript', 1, 'const value = 1;')

        expect(store.get('file:///tmp/example.ts')?.content).toBe('const value = 1;')
        store.change('file:///tmp/example.ts', 2, [{ text: 'const value = 2;' }])

        expect(store.get('file://localhost/tmp/example.ts')?.version).toBe(2)
        expect(store.getAll().get('file://localhost/tmp/example.ts')?.content).toBe('const value = 2;')
        expect(store.getAll().has('file:///tmp/example.ts')).toBe(false)
    })

    describe('a document closed after a re-sync from disk', () => {
        const stamp = { mtimeMs: 1, ctimeMs: 1, size: 1 }

        function closedAfterResync(store: DocumentStore, uri: string, clientVersion: number): number {
            store.open(uri, 'vue', clientVersion, 'old')
            const downstreamVersion = store.resyncFromDisk(uri, 'disk', stamp)!
            store.close(uri)
            return downstreamVersion
        }

        it('is opened again above the versions already sent downstream when the client reuses one', () => {
            const store = new DocumentStore()
            expect(closedAfterResync(store, 'file:///a.vue', 5)).toBe(6)

            store.open('file:///a.vue', 'vue', 6, 'disk')

            expect(store.get('file:///a.vue')).toEqual({ content: 'disk', version: 6, languageId: 'vue', downstreamVersion: 7 })
            store.change('file:///a.vue', 7, [{ text: 'edited' }])
            expect(store.getDownstreamVersion('file:///a.vue')).toBe(8)
        })

        it('keeps the client versions when they are above everything sent before, and forgets the closed document', () => {
            const store = new DocumentStore()
            closedAfterResync(store, 'file:///a.vue', 5)

            store.open('file:///a.vue', 'vue', 7, 'disk')
            store.close('file:///a.vue')
            store.open('file:///a.vue', 'vue', 1, 'disk')

            expect(store.get('file:///a.vue')).toEqual({ content: 'disk', version: 1, languageId: 'vue' })
        })

        it('leaves a document that was never re-synced alone after a close', () => {
            const store = new DocumentStore()
            store.open('file:///a.vue', 'vue', 5, 'old')
            store.close('file:///a.vue')

            store.open('file:///a.vue', 'vue', 5, 'old')

            expect(store.get('file:///a.vue')).toEqual({ content: 'old', version: 5, languageId: 'vue' })
        })

        it('remembers a bounded number of closed documents, forgetting the one closed longest ago', () => {
            const store = new DocumentStore()
            closedAfterResync(store, 'file:///first.vue', 5)
            closedAfterResync(store, 'file:///second.vue', 5)
            for (let index = 0; index < 1023; index += 1) {
                closedAfterResync(store, `file:///other${index}.vue`, 1)
            }

            store.open('file:///first.vue', 'vue', 6, 'disk')
            store.open('file:///second.vue', 'vue', 6, 'disk')

            expect(store.get('file:///first.vue')?.downstreamVersion).toBeUndefined()
            expect(store.get('file:///second.vue')?.downstreamVersion).toBe(7)
        })
    })
})

describe('computeDocumentEnd', () => {
    it('single-line content', () => {
        expect(computeDocumentEnd('const x = 1;')).toEqual({
            line: 0,
            character: 12
        })
    })

    it('multi-line content', () => {
        expect(computeDocumentEnd('line1\nline2\nline3')).toEqual({
            line: 2,
            character: 5
        })
    })

    it('content ending with newline', () => {
        expect(computeDocumentEnd('line1\nline2\n')).toEqual({
            line: 2,
            character: 0
        })
    })

    it('empty content', () => {
        expect(computeDocumentEnd('')).toEqual({ line: 0, character: 0 })
    })

    it('realistic .vue content', () => {
        const lines = VUE_FIXTURE.split('\n')
        const lastLine = lines[lines.length - 1]!
        expect(computeDocumentEnd(VUE_FIXTURE)).toEqual({
            line: lines.length - 1,
            character: lastLine.length
        })
    })
})
