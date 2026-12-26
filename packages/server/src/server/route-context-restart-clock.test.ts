import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, op, t } from '@korajs/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { type SqliteServerStore, createSqliteServerStore } from '../store/sqlite-server-store'
import { KoraSyncServer } from './kora-sync-server'
import { type ProductionHttpRouteContext, createRouteContext } from './route-context'

const schema = defineSchema({
	version: 1,
	collections: { items: { fields: { name: t.string(), stock: t.number() } } },
})

describe('a server restarted with its clock behind', () => {
	let dir: string
	let store: SqliteServerStore

	/** Another node id gives a cold clock, as a new process has, without a second process. */
	const start = async (nodeId: string): Promise<ProductionHttpRouteContext> => {
		store = createSqliteServerStore({ filename: join(dir, 'server.db'), nodeId })
		await store.setSchema(schema)
		return createRouteContext(new KoraSyncServer({ store }), store)
	}

	const restartBehind = async (ms: number): Promise<ProductionHttpRouteContext> => {
		const first = await start('server-1')
		await first.apply({
			collection: 'items',
			type: 'insert',
			recordId: 'i1',
			data: { name: 'before', stock: 5 },
		})
		await store.close()
		const now = Date.now()
		vi.spyOn(Date, 'now').mockImplementation(() => now - ms)
		return start('server-2')
	}

	const rename = {
		collection: 'items',
		type: 'update',
		recordId: 'i1',
		data: { name: 'after' },
	} as const

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'kora-server-clock-'))
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await store.close()
		rmSync(dir, { recursive: true, force: true })
	})

	test('its own route writes still replace what the record holds', async () => {
		const ctx = await restartBehind(50_000)
		expect((await ctx.apply(rename)).ok).toBe(true)
		const sold = await ctx.applyConditional({
			collection: 'items',
			id: 'i1',
			if: { stock: { $gt: 0 } },
			update: { stock: op.decrement(1) },
			reject: { code: 'out_of_stock', message: 'None left.' },
		})
		expect(sold.ok).toBe(true)
		expect(await store.findRecord('items', 'i1')).toMatchObject({ name: 'after', stock: 4 })
	})

	test('a clock further behind than the ingest tolerance refuses the write, never drops it', async () => {
		const ctx = await restartBehind(3 * 60 * 60_000)
		expect(await ctx.apply(rename)).toMatchObject({ ok: false, code: 'INVALID_TIMESTAMP' })
		expect(await store.findRecord('items', 'i1')).toMatchObject({ name: 'before' })
	})
})
