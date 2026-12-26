import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type HLCTimestamp,
	HybridLogicalClock,
	createOperation,
	defineSchema,
	t,
} from '@korajs/core'
import type { Operation } from '@korajs/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BetterSqlite3Adapter } from '../adapters/better-sqlite3-adapter'
import { COMPACTION_BASELINE_META_KEY } from '../compaction/types'
import { CLOCK_MARK_META_KEY, CLOCK_SCAN_META_KEY } from './clock-floor'
import { Store } from './store'

const schema = defineSchema({
	version: 1,
	collections: {
		goods: { fields: { name: t.string(), quantity: t.number().merge('counter') } },
		notes: { fields: { text: t.string() } },
	},
})

const START = 1_800_000_000_000
const MINUTE = 60_000

describe('the clock after a restart', () => {
	let folder: string
	let path: string
	let now: number
	const open: Store[] = []

	beforeEach(() => {
		folder = mkdtempSync(join(tmpdir(), 'kora-clock-floor-'))
		path = join(folder, 'app.db')
		now = START
		vi.spyOn(Date, 'now').mockImplementation(() => now)
	})

	afterEach(async () => {
		for (const store of open.splice(0)) await store.close().catch(() => undefined)
		vi.restoreAllMocks()
		rmSync(folder, { recursive: true, force: true })
	})

	async function start(nodeId?: string, file = path): Promise<Store> {
		const store = new Store({
			schema,
			adapter: new BetterSqlite3Adapter(file),
			...(nodeId === undefined ? {} : { nodeId }),
		})
		await store.open()
		open.push(store)
		return store
	}

	async function stop(store: Store): Promise<void> {
		open.splice(open.indexOf(store), 1)
		await store.close()
	}

	async function log(store: Store): Promise<Operation[]> {
		const operations: Operation[] = []
		for (const [nodeId, last] of store.getVersionVector()) {
			operations.push(...(await store.getOperationRange(nodeId, 1, last)))
		}
		return operations
	}

	async function newest(store: Store): Promise<HLCTimestamp> {
		const stamps = (await log(store)).map((op) => op.timestamp)
		return stamps.reduce((a, b) => (HybridLogicalClock.compare(a, b) > 0 ? a : b))
	}

	async function remote(
		wallTime: number,
		recordId: string,
		sequenceNumber: number,
	): Promise<Operation> {
		return createOperation(
			{
				nodeId: 'other-device',
				type: 'insert',
				collection: 'goods',
				recordId,
				data: { name: 'Remote', quantity: 5 },
				previousData: null,
				sequenceNumber,
				causalDeps: [],
				schemaVersion: 1,
			},
			new HybridLogicalClock('other-device', { now: () => wallTime }),
		)
	}

	test('a change made after a restart with the clock 2 minutes back is kept', async () => {
		let store = await start()
		const { id } = await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		await stop(store)
		now -= 2 * MINUTE
		store = await start()
		await store.collection('goods').update(id, { quantity: 9 })
		await store.collection('goods').update(id, { name: 'Soap, large' })
		const row = await store.collection('goods').findById(id)
		expect([row?.quantity, row?.name]).toEqual([9, 'Soap, large'])
	})

	test('a delete made after a restart with a slow clock is kept', async () => {
		let store = await start()
		const { id } = await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		await store.collection('goods').update(id, { name: 'Soap 2' })
		await stop(store)
		now -= 3 * 24 * 60 * MINUTE
		store = await start()
		await store.collection('goods').delete(id)
		expect(await store.collection('goods').findById(id)).toBeNull()
	})

	test('a new record sorts after everything already in the log', async () => {
		let store = await start()
		await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		const before = await newest(store)
		await stop(store)
		now -= 60 * MINUTE
		store = await start()
		await store.collection('notes').insert({ text: 'later' })
		const note = (await log(store)).find((op) => op.collection === 'notes')
		expect(note).toBeDefined()
		expect(HybridLogicalClock.compare(note?.timestamp ?? before, before)).toBeGreaterThan(0)
	})

	test('a change sorts after what another device sent before the restart', async () => {
		let store = await start()
		await store.applyRemoteOperation(await remote(START + 4 * MINUTE, 'r1', 1))
		await stop(store)
		store = await start()
		await store.collection('goods').update('r1', { name: 'Mine' })
		expect((await store.collection('goods').findById('r1'))?.name).toBe('Mine')
	})

	test('a database written by a release without a clock mark is read once', async () => {
		let store = await start()
		const { id } = await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		await stop(store)
		const raw = new BetterSqlite3Adapter(path)
		await raw.open(schema)
		await raw.execute('DELETE FROM _kora_meta WHERE key IN (?, ?)', [
			CLOCK_MARK_META_KEY,
			CLOCK_SCAN_META_KEY,
		])
		await raw.close()
		now -= 60 * MINUTE
		store = await start()
		await store.collection('notes').insert({ text: 'later' })
		const note = (await log(store)).find((op) => op.collection === 'notes')
		expect(note?.timestamp.wallTime).toBe(START)
		await store.collection('goods').update(id, { name: 'Soap 2' })
		expect((await store.collection('goods').findById(id))?.name).toBe('Soap 2')
	})

	test('rows an older release added after the mark was written are seen', async () => {
		let store = await start()
		await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		await stop(store)
		// The next open records how far it read.
		store = await start()
		await stop(store)
		const late = START + 30 * MINUTE
		const raw = new BetterSqlite3Adapter(path)
		await raw.open(schema)
		await raw.execute(
			`INSERT INTO _kora_ops_notes (id, node_id, type, record_id, data, previous_data, timestamp, sequence_number, causal_deps, schema_version)
			 VALUES ('old-release-op', 'old', 'insert', 'n1', '{"text":"x"}', NULL, ?, 1, '[]', 1)`,
			[HybridLogicalClock.serialize({ wallTime: late, logical: 0, nodeId: 'old' })],
		)
		await raw.close()
		store = await start()
		await store.collection('goods').insert({ name: 'Late', quantity: 1 })
		expect((await newest(store)).wallTime).toBe(late)
		expect((await newest(store)).nodeId).toBe(store.getNodeId())
	})

	test('a log whose newest operation was compacted away still counts', async () => {
		let store = await start()
		const { id } = await store.collection('goods').insert({ name: 'Soap', quantity: 10 })
		await stop(store)
		const raw = new BetterSqlite3Adapter(path)
		await raw.open(schema)
		await raw.execute('DELETE FROM _kora_ops_goods')
		// An older release compacts: it records when, and knows no mark.
		await raw.execute('DELETE FROM _kora_meta WHERE key = ?', [CLOCK_MARK_META_KEY])
		await raw.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			COMPACTION_BASELINE_META_KEY,
			String(START),
		])
		await raw.close()
		now -= 60 * MINUTE
		store = await start()
		await store.collection('notes').insert({ text: 'later' })
		const note = (await log(store)).find((op) => op.collection === 'notes')
		expect(note?.timestamp.wallTime).toBe(START)
		expect(await store.collection('goods').findById(id)).toBeDefined()
	})

	test('a second tab of the database never writes before the first', async () => {
		const first = await start('tab-one')
		const second = await start('tab-two')
		now += 10 * MINUTE
		const { id } = await first.collection('goods').insert({ name: 'Soap', quantity: 1 })
		now -= 10 * MINUTE
		await second.collection('notes').insert({ text: 'after the soap' })
		await second.collection('goods').update(id, { name: 'Soap 2' })
		const rows = await second.collection('goods').findById(id)
		expect(rows?.name).toBe('Soap 2')
		const operations = await second.getOperationRange('tab-two', 1, 2)
		const soap = (await second.getOperationRange('tab-one', 1, 1))[0]
		for (const op of operations) {
			expect(
				HybridLogicalClock.compare(op.timestamp, soap?.timestamp ?? op.timestamp),
			).toBeGreaterThan(0)
		}
	})

	test('a restored backup is counted in the clock', async () => {
		const source = await start('source', join(folder, 'source.db'))
		now += 20 * MINUTE
		await source.collection('goods').insert({ name: 'Soap', quantity: 1 })
		const backup = await source.exportBackup()
		now -= 20 * MINUTE
		let store = await start()
		await store.importBackup(backup)
		await stop(store)
		store = await start()
		await store.collection('notes').insert({ text: 'later' })
		const note = (await log(store)).find((op) => op.collection === 'notes')
		expect(note?.timestamp.wallTime).toBe(START + 20 * MINUTE)
	})

	test('a clock kept from before a restart does not refuse the server before the offset is known', async () => {
		// The device's clock is an hour slow: what the server sends lies in its future.
		let store = await start()
		await store.collection('goods').insert({ name: 'Soap', quantity: 1 })
		await stop(store)
		now -= 60 * MINUTE
		store = await start()
		expect(await store.applyRemoteOperation(await remote(START + 10 * MINUTE, 'r2', 1))).toBe(
			'applied',
		)
	})
})
