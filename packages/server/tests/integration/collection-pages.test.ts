/**
 * The bulk reads full downloads are built from (`readCollectionPage`, `getRecordFoldStates`) on
 * every server store: memory, SQLite, and Postgres when KORA_PG_TEST_URL is set.
 */
import { defineSchema, t } from '@korajs/core'
import { afterAll, describe, expect, test } from 'vitest'
import { KoraSyncServer } from '../../src/server/kora-sync-server'
import { NamedRecords } from '../../src/session/parent-placeholder'
import { RescopePager } from '../../src/session/rescope-pager'
import type { MaterializedRecord, ServerStore } from '../../src/store/server-store'
import { deliveryStoreKinds, removeDeliveryTempFiles } from '../fixtures/delivery-stores'
import { dropTrackedPgSchemas } from '../fixtures/pg-test-schemas'

afterAll(dropTrackedPgSchemas)
afterAll(removeDeliveryTempFiles)

const schema = defineSchema({
	version: 1,
	collections: {
		items: {
			fields: {
				shop: t.string(),
				state: t.enum(['open', 'done']).default('open'),
				size: t.number().default(0),
				tags: t.array(t.string()).default([]),
				note: t.string().optional(),
			},
		},
	},
})

/** Ids whose order differs between languages, byte order and case folding. */
const IDS = ['a', 'B', 'b', 'Z', 'é', 'z', 'a-1', 'a_1', 'a1', '10', '9', "o'x", '💡', 'ﬀ']

for (const kind of deliveryStoreKinds()) {
	describe(`bulk reads on ${kind.name}`, () => {
		async function setup(): Promise<{
			store: ServerStore
			server: KoraSyncServer
			close: () => Promise<void>
		}> {
			const handle = await kind.make()
			await handle.store.setSchema(schema, {})
			const server = new KoraSyncServer({
				store: handle.store,
				relayRetransmitIntervalMs: 0,
				deliveryPollIntervalMs: 0,
			})
			const context = server.getKoraContext()
			for (const [i, id] of IDS.entries()) {
				await context.apply({
					type: 'insert',
					collection: 'items',
					recordId: id,
					data: { shop: i % 3 === 0 ? 'x' : i % 3 === 1 ? 'y\'"' : 'z', size: i, tags: ['t'] },
				})
			}
			await context.apply({ type: 'delete', collection: 'items', recordId: 'b' })
			await context.apply({
				type: 'update',
				collection: 'items',
				recordId: 'a',
				data: { state: 'done', note: 'changed' },
			})
			return {
				store: handle.store,
				server,
				close: async () => {
					await server.stop()
					await handle.done()
				},
			}
		}

		const read = async (
			store: ServerStore,
			options: Parameters<NonNullable<ServerStore['readCollectionPage']>>[1],
		): Promise<MaterializedRecord[]> => {
			if (!store.readCollectionPage) throw new Error('no paged reads')
			return store.readCollectionPage('items', options)
		}

		test('pages of any size give every live record once, in one order', async () => {
			const { store, close } = await setup()
			const all = (await read(store, { limit: 100 })).map((row) => row.id)
			expect([...all].sort()).toEqual(IDS.filter((id) => id !== 'b').sort())
			for (const limit of [1, 2, 5, all.length]) {
				const seen: string[] = []
				for (let after: string | null = null; ; ) {
					const rows: MaterializedRecord[] = await read(store, { after, limit })
					expect(rows.length).toBeLessThanOrEqual(limit)
					seen.push(...rows.map((row) => row.id))
					const last = rows[rows.length - 1]
					if (!last) break
					after = last.id
				}
				expect(seen).toEqual(all)
			}
			await close()
		})

		test('gives records the way a query does', async () => {
			const { store, close } = await setup()
			const queried = new Map(
				(await store.queryCollection('items')).map((row) => [row.id, row] as const),
			)
			for (const row of await read(store, { limit: 100 })) expect(row).toEqual(queried.get(row.id))
			await close()
		})

		test('keeps to the values asked for, quotes and all', async () => {
			const { store, close } = await setup()
			const ids = async (anyOf: ReadonlyArray<Record<string, string[]>>): Promise<string[]> =>
				(await read(store, { anyOf, limit: 100 })).map((row) => row.id).sort()
			const of = (test: (i: number) => boolean): string[] =>
				IDS.filter((id, i) => id !== 'b' && test(i)).sort()
			expect(await ids([{ shop: ['x'] }])).toEqual(of((i) => i % 3 === 0))
			expect(await ids([{ shop: ['y\'"', 'z'] }])).toEqual(of((i) => i % 3 !== 0))
			expect(await ids([{ shop: ['x'], state: ['done'] }])).toEqual(['a'])
			expect(await ids([{ id: ['é', "o'x"] }, { state: ['done'] }])).toEqual(
				['a', 'é', "o'x"].sort(),
			)
			expect(await ids([{ shop: [] }])).toEqual([])
			expect(await ids([])).toEqual([])
			const many = Array.from({ length: 5_000 }, (_, i) => `none-${i}`)
			expect(await ids([{ shop: [...many, 'x'] }])).toEqual(of((i) => i % 3 === 0))
			await close()
		})

		test('reads the states of many records as it reads one', async () => {
			const { store, close } = await setup()
			if (!store.getRecordFoldStates || !store.getRecordFoldState) throw new Error('no fold states')
			const ids = [...IDS, 'missing', ...Array.from({ length: 1_200 }, (_, i) => `none-${i}`)]
			const states = await store.getRecordFoldStates('items', ids)
			for (const id of [...IDS, 'missing']) {
				const one = await store.getRecordFoldState('items', id)
				expect(states.get(id) ?? null, id).toEqual(one)
			}
			expect(await store.getRecordFoldStates('items', [])).toEqual(new Map())
			await close()
		})

		test.each([true, false])(
			'the pager reads everything within its limit (paged reads: %s)',
			async (paged) => {
				const { store, close } = await setup()
				const source = paged
					? store
					: (new Proxy(store, {
							get: (target, key) => {
								if (key === 'readCollectionPage' || key === 'getRecordFoldStates') return undefined
								const value = Reflect.get(target, key)
								return typeof value === 'function' ? value.bind(target) : value
							},
						}) as ServerStore)
				const pager = new RescopePager({
					store: source,
					schema,
					held: { items: { shop: 'z' } },
					current: { items: {} },
					collections: ['items', 'items', 'unknown'],
					named: new NamedRecords(schema),
					after: null,
					stopped: () => false,
					maxBytes: 250,
					entryFor: async (_collection, row) =>
						({
							operation: { recordId: row.id },
							encoded: {},
							bytes: row.id === 'B' ? 900 : 100,
						}) as never,
				})
				const seen: string[] = []
				let last = false
				while (!last) {
					const page = await pager.page()
					const ids = page.entries.map((entry) => entry.operation.recordId)
					expect(ids.length).toBeLessThanOrEqual(ids.includes('B') ? 1 : 2)
					seen.push(...ids)
					if (ids.length > 0) expect(page.cursor?.recordId).toBe(ids[ids.length - 1])
					last = page.last
				}
				expect(seen.sort()).toEqual(IDS.filter((id, i) => id !== 'b' && i % 3 !== 2).sort())
				await close()
			},
		)
	})
}
