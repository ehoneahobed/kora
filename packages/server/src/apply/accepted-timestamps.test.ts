import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOperation, defineSchema, t } from '@korajs/core'
import type { Operation } from '@korajs/core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryServerStore } from '../store/memory-server-store'
import { PostgresServerStore } from '../store/postgres-server-store'
import type { ServerStore } from '../store/server-store'
import { createSqliteServerStore } from '../store/sqlite-server-store'
import { timestampsAheadThrough } from './accepted-timestamps'
import { applyServerOperation } from './apply-server-operation'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PG_URL = process.env.KORA_PG_TEST_URL
const PG_SCHEMA = 'accepted_timestamps'

const schema = defineSchema({
	version: 1,
	collections: { items: { fields: { name: t.string() } } },
})

interface Backend {
	name: string
	open(): Promise<{ store: ServerStore; close(): Promise<void> }>
}

const backends: Backend[] = [
	{
		name: 'memory',
		open: async () => {
			const store = new MemoryServerStore('server')
			return { store, close: () => store.close() }
		},
	},
	{
		name: 'sqlite',
		open: async () => {
			const dir = mkdtempSync(join(tmpdir(), 'kora-accepted-'))
			const store = createSqliteServerStore({ filename: join(dir, 's.db'), nodeId: 'server' })
			return {
				store,
				close: async () => {
					await store.close()
					rmSync(dir, { recursive: true, force: true })
				},
			}
		},
	},
	...(PG_URL
		? [
				{
					name: 'postgres',
					open: async () => {
						const client = postgres(PG_URL, {
							max: 4,
							connection: { search_path: PG_SCHEMA },
							onnotice: () => {},
						})
						await client.unsafe(`DROP SCHEMA IF EXISTS ${PG_SCHEMA} CASCADE`)
						await client.unsafe(`CREATE SCHEMA ${PG_SCHEMA}`)
						const store = new PostgresServerStore(drizzle(client), 'server')
						return {
							store,
							close: async () => {
								await store.close()
								await client.unsafe(`DROP SCHEMA IF EXISTS ${PG_SCHEMA} CASCADE`)
								await client.end()
							},
						}
					},
				},
			]
		: []),
]

describe.each(backends)('timestamps a server accepts: $name', (backend) => {
	let store: ServerStore
	let close: () => Promise<void>
	let now = Date.parse('2026-03-02T08:00:00Z')
	let sequence = 0

	beforeEach(async () => {
		now = Date.parse('2026-03-02T08:00:00Z')
		sequence = 0
		vi.spyOn(Date, 'now').mockImplementation(() => now)
		const opened = await backend.open()
		store = opened.store
		close = opened.close
		await store.setSchema(schema)
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await close()
	})

	const insertAt = async (wallTime: number): Promise<Operation> => {
		sequence++
		return createOperation(
			{
				nodeId: 'device',
				type: 'insert',
				collection: 'items',
				recordId: `r${sequence}`,
				data: { name: 'x' },
				previousData: null,
				sequenceNumber: sequence,
				causalDeps: [],
				schemaVersion: 1,
			},
			{ now: () => ({ wallTime, logical: 0, nodeId: 'device' }) } as never,
		)
	}

	test('nothing ahead: a stamp beyond the tolerance is refused, and may be sent again', async () => {
		expect(await timestampsAheadThrough(store)).toBeNull()
		const refused = await applyServerOperation(store, await insertAt(now + 2 * MINUTE))
		expect(refused.rejection).toMatchObject({ code: 'INVALID_TIMESTAMP', retriable: true })
		expect(await store.getOperationCount()).toBe(0)
	})

	test('a clock put right after running ahead: up to what the log holds, and no further', async () => {
		now += DAY
		const held = await insertAt(now)
		expect((await applyServerOperation(store, held)).rejection).toBeUndefined()
		expect(await timestampsAheadThrough(store)).toBeNull()
		now -= DAY
		expect(await timestampsAheadThrough(store)).toBe(held.timestamp.wallTime + 1_000)

		const upTo = await applyServerOperation(store, await insertAt(held.timestamp.wallTime))
		expect(upTo.rejection).toBeUndefined()
		const beyond = await insertAt(held.timestamp.wallTime + 1_001)
		expect((await applyServerOperation(store, beyond)).rejection).toMatchObject({
			code: 'INVALID_TIMESTAMP',
		})

		// Real time catches up: the usual rule again.
		now += DAY
		expect(await timestampsAheadThrough(store)).toBeNull()
	})
})
