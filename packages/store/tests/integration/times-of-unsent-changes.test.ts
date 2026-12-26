import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HybridLogicalClock, createOperation, defineSchema, t } from '@korajs/core'
import type { Operation } from '@korajs/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BetterSqlite3Adapter } from '../../src/adapters/better-sqlite3-adapter'
import { serializeOperation } from '../../src/serialization/serializer'
import { Store } from '../../src/store/store'

/*
 * What a change means does not depend on the day it is sent: it keeps the time it was made at,
 * as well as that can be known, whatever the device's clock said meanwhile.
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const START = Date.parse('2026-03-02T08:00:00Z')

const schema = defineSchema({
	version: 1,
	collections: {
		items: { fields: { price: t.number().default(0) } },
		sales: { fields: { n: t.number() } },
	},
})

describe('the time of changes made before the server could be asked', () => {
	/** What the time really is, how wrong this device's clock is, and its monotonic clock. */
	let now = START
	let error = 0
	let monotonic = 0
	let dir = ''
	let store: Store
	let adapter: BetterSqlite3Adapter

	const open = async (): Promise<void> => {
		adapter = new BetterSqlite3Adapter(join(dir, 'device.db'))
		store = new Store({ schema, adapter })
		await store.open()
	}
	const restart = async (): Promise<void> => {
		await store.close()
		monotonic = 0
		await open()
	}
	const pass = (ms: number): void => {
		now += ms
		monotonic += ms
	}
	/** Time passes while the device sleeps, on a platform whose monotonic clock stops then. */
	const sleep = (ms: number): void => {
		now += ms
	}
	/** What a handshake does with the clock: measure it, then settle what was not sent. */
	const connect = async (held: ReadonlyArray<Operation> = []): Promise<void> => {
		const server = new Map<string, number>()
		for (const op of held) {
			server.set(op.nodeId, Math.max(server.get(op.nodeId) ?? 0, op.sequenceNumber))
		}
		store.setClockReferenceOffset(now - Date.now())
		await store.rebaseUnsyncedOperations([], now, {
			serverVector: server,
			// A server accepts whatever is no later than what it holds.
			acceptsThroughMs: Math.max(now + MINUTE, ...held.map((op) => op.timestamp.wallTime)),
		})
	}
	const log = async (): Promise<Operation[]> =>
		(await store.getAllOperations()).sort((a, b) =>
			HybridLogicalClock.compare(a.timestamp, b.timestamp),
		)
	/** When each sale was made by its stamp, in minutes from the start. */
	const minutes = async (): Promise<Array<[number, number]>> =>
		(await log())
			.filter((op) => op.collection === 'sales')
			.map((op) => [Number(op.data?.n), Math.round((op.timestamp.wallTime - START) / MINUTE)])
	const sale = (n: number): Promise<{ id: string }> =>
		store.collection('sales').insert({ n }) as Promise<{ id: string }>

	beforeEach(async () => {
		now = START
		error = 0
		monotonic = 0
		dir = mkdtempSync(join(tmpdir(), 'kora-times-'))
		vi.spyOn(Date, 'now').mockImplementation(() => now + error)
		vi.spyOn(performance, 'now').mockImplementation(() => monotonic)
		await open()
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await store.close()
		rmSync(dir, { recursive: true, force: true })
	})

	test.each([
		['2 minutes fast', 2 * MINUTE],
		['5 days fast', 5 * DAY],
		['3 hours slow', -3 * HOUR],
		['5 days slow', -5 * DAY],
		['a flat battery: in 1970', -START],
	])('a clock %s: changes of a weekend keep their times', async (_name, wrong) => {
		error = wrong
		await sale(1)
		pass(26 * HOUR)
		const second = await sale(2)
		pass(20 * HOUR)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 26 * 60],
		])
		const row = await store.collection('sales').findById(second.id)
		expect(row?.createdAt).toBe(START + 26 * HOUR)
	})

	test('a change that already has the right stamp is not reported as rewritten', async () => {
		await sale(1)
		const before = await log()
		store.setClockReferenceOffset(0)
		// The clock was set between the measurement and this: even now is beyond the limit.
		const result = await store.rebaseUnsyncedOperations([], now, { acceptsThroughMs: now - DAY })
		expect(result).toMatchObject({ rebasedCount: 0, idMapping: {} })
		expect(await log()).toEqual(before)
	})

	test('the clock leaps between the measurement and the correction', async () => {
		// The measurement does not cover what follows: its times are still recorded.
		await sale(0)
		store.setClockReferenceOffset(now - Date.now())
		error = HOUR
		await store.rebaseUnsyncedOperations([], now + HOUR, { acceptsThroughMs: now + MINUTE })
		await sale(1)
		const pending = await adapter.query('SELECT sequence_number FROM _kora_clock_pending')
		expect(pending).toEqual([{ sequence_number: 2 }])
	})

	test('refused, with nothing recorded: it still follows what its node wrote before', async () => {
		// The server holds the first price, stamped 30 s ahead; the second is a day ahead.
		error = 30_000
		const item = (await store.collection('items').insert({ price: 1 })) as { id: string }
		const held = await log()
		await store.collection('items').update(item.id, { price: 2 })
		const update = (await log()).find((op) => op.type === 'update')
		if (!update) throw new Error('an update expected')
		await adapter.execute('DELETE FROM _kora_clock_pending')
		await adapter.execute(
			'UPDATE _kora_ops_items SET timestamp = ?, causal_deps = ? WHERE id = ?',
			[HybridLogicalClock.serialize({ ...update.timestamp, wallTime: now + DAY }), '[]', update.id],
		)
		await connect(held)
		expect((await log()).map((op) => op.data?.price)).toEqual([1, 2])
		expect((await log())[1]?.timestamp.wallTime).toBeLessThan(now + MINUTE)
	})

	test('a restart in between: the clock was as wrong before it', async () => {
		error = 2 * MINUTE
		await sale(1)
		pass(DAY)
		await restart()
		await sale(2)
		pass(DAY)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 24 * 60],
		])
	})

	test('a sleep in between', async () => {
		error = 5 * MINUTE
		await sale(1)
		sleep(2 * DAY)
		await sale(2)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 48 * 60],
		])
	})

	test('measured before: later changes are stamped right from the start', async () => {
		error = -3 * HOUR
		await connect()
		await restart()
		pass(HOUR)
		await sale(1)
		const [made] = await log()
		expect(made?.timestamp.wallTime).toBe(now)
	})

	test('a clock put right halfway: both parts keep their times', async () => {
		error = 5 * DAY
		await connect()
		await restart()
		pass(HOUR)
		await sale(1)
		// The person sets it while the app runs.
		error = 0
		pass(HOUR)
		await sale(2)
		// And the app starts again: what was measured no longer holds.
		await restart()
		pass(HOUR)
		await sale(3)
		await connect()
		expect(await minutes()).toEqual([
			[1, 60],
			[2, 120],
			[3, 180],
		])
	})

	test('first slow, then fast, closed in between', async () => {
		await connect()
		error = -3 * HOUR
		await restart()
		pass(HOUR)
		await sale(1)
		pass(HOUR)
		error = 5 * DAY
		await restart()
		pass(HOUR)
		await sale(2)
		await connect()
		const [first, second] = await minutes()
		// The second is known. The first was never measured: it lies between the last contact
		// and the second, and before it.
		expect(second).toEqual([2, 180])
		expect(first?.[1]).toBeGreaterThanOrEqual(0)
		expect(first?.[1]).toBeLessThanOrEqual(180)
	})

	test('days in the future that nothing measured never reach past the next start', async () => {
		error = 5 * DAY
		await sale(1)
		pass(10 * MINUTE)
		await sale(2)
		error = 0
		await restart()
		pass(DAY)
		await sale(3)
		await connect()
		const times = await minutes()
		expect(times.map(([n]) => n)).toEqual([1, 2, 3])
		expect(times[1]?.[1]).toBeLessThanOrEqual(10)
		// How far apart they were made is known, whatever the clock said.
		expect((times[1]?.[1] ?? 0) - (times[0]?.[1] ?? 0)).toBe(10)
		expect(times[2]?.[1]).toBe(24 * 60 + 10)
	})

	test('a clock that was right all along: nothing is rewritten', async () => {
		await sale(1)
		pass(3 * DAY)
		await sale(2)
		const before = (await log()).map((op) => op.id)
		await connect()
		expect((await log()).map((op) => op.id)).toEqual(before)
	})

	test('what the server holds is never touched, and later changes follow it', async () => {
		error = 5 * MINUTE
		await sale(1)
		const held = await log()
		pass(MINUTE)
		await sale(2)
		await connect(held)
		const after = await log()
		expect(after[0]?.id).toBe(held[0]?.id)
		// Its cause carries a later stamp for good, so it sorts right after that.
		expect(after[1]?.data?.n).toBe(2)
		expect(after[1]?.timestamp.wallTime).toBe(held[0]?.timestamp.wallTime)
	})

	test('two people on one device: their changes keep their order', async () => {
		const item = (await store.collection('items').insert({ price: 100 })) as { id: string }
		await connect()
		await connect(await log())
		await restart()
		error = 5 * MINUTE
		pass(HOUR)
		await store.bindPrincipal('first')
		await store.collection('items').update(item.id, { price: 1 })
		const firstNode = store.getNodeId()
		pass(MINUTE)
		await store.bindPrincipal('second')
		expect(store.getNodeId()).not.toBe(firstNode)
		await store.collection('items').update(item.id, { price: 2 })
		// The second one's session settles both.
		await connect([])
		const prices = (await log()).filter((op) => op.type === 'update')
		expect(prices.map((op) => op.data?.price)).toEqual([1, 2])
		expect(prices.map((op) => op.timestamp.wallTime - START)).toEqual([HOUR, HOUR + MINUTE])
		expect((await store.collection('items').findById(item.id))?.price).toBe(2)
	})

	test('moved to another node, a change keeps its time', async () => {
		error = 5 * MINUTE
		await sale(1)
		pass(HOUR)
		await sale(2)
		await store.rotateNodeId((await log()).map((op) => op.id))
		pass(HOUR)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 60],
		])
	})

	test('the queue follows in the same transaction', async () => {
		error = 5 * MINUTE
		await sale(1)
		await sale(2)
		for (const op of await log()) await enqueue(op)
		await connect()
		expect(await queuedIds()).toEqual((await log()).map((op) => op.id).sort())
	})

	test('killed before any statement of the correction: the next start ends the same', async () => {
		error = 5 * MINUTE
		const item = (await store.collection('items').insert({ price: 0 })) as { id: string }
		for (let n = 1; n <= 3; n++) {
			pass(HOUR)
			await sale(n)
			await store.collection('items').update(item.id, { price: n })
		}
		for (const op of await log()) await enqueue(op)
		pass(HOUR)

		// What the disk holds before each statement is what a kill at that moment leaves.
		const file = join(dir, 'device.db')
		const left: string[] = []
		const photograph = (): void => {
			const copy = join(dir, `killed-${left.length}.db`)
			for (const end of ['', '-wal', '-journal']) {
				if (existsSync(file + end)) copyFileSync(file + end, copy + end)
			}
			left.push(copy)
		}
		const transaction = adapter.transaction.bind(adapter)
		vi.spyOn(adapter, 'transaction').mockImplementation((run) =>
			transaction((tx) => {
				const execute = tx.execute.bind(tx)
				return run(
					new Proxy(tx, {
						get: (target, key) =>
							key === 'execute'
								? (sql: string, params?: unknown[]) => {
										photograph()
										return execute(sql, params)
									}
								: Reflect.get(target, key),
					}),
				)
			}),
		)
		await connect()
		photograph()
		const settled = (await log()).map((op) => op.id)
		expect(left.length).toBeGreaterThan(20)

		for (const copy of left) {
			await store.close()
			adapter = new BetterSqlite3Adapter(copy)
			store = new Store({ schema, adapter })
			await store.open()
			expect(await queuedIds()).toEqual((await log()).map((op) => op.id).sort())
			await connect()
			expect((await log()).map((op) => op.id)).toEqual(settled)
			expect(await queuedIds()).toEqual([...settled].sort())
			expect((await store.collection('items').findById(item.id))?.price).toBe(3)
		}
	}, 30_000)

	test('an entry whose operation the log renamed is repaired when the store opens', async () => {
		await sale(1)
		await sale(2)
		const [first, second] = await log()
		if (!first || !second) throw new Error('two operations expected')
		await enqueue(second)
		// What an earlier release left: an entry under an old id.
		await enqueue({ ...first, id: 'before-the-restamp' })
		await restart()
		expect(await queuedIds()).toEqual([first.id, second.id].sort())
	})

	test('a queued write the log does not hold is never dropped when the store opens', async () => {
		await sale(1)
		const [op] = await log()
		if (!op) throw new Error('one operation expected')
		// The queue has the only copy of these: no such number, and a number another write has.
		await enqueue({ ...op, id: 'no-such-number', sequenceNumber: 99 })
		await enqueue({ ...op, id: 'number-taken', recordId: 'another-record' })
		await restart()
		expect(await queuedIds()).toEqual(['no-such-number', 'number-taken'])
	})

	/** Leave the database as a release that records no times would have. */
	const forgetTimes = async (): Promise<void> => {
		await adapter.execute('DROP TABLE _kora_clock_pending')
		await adapter.execute('DROP TABLE _kora_clock_runs')
		await adapter.execute("DELETE FROM _kora_meta WHERE key LIKE 'clock_%'")
	}
	/** What an older release does, once the device went back to it: write, and record nothing. */
	const olderReleaseSells = async (n: number): Promise<Operation> => {
		const [last] = await adapter.query<{ sequence_number: number }>(
			`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES ('${store.getNodeId()}', 1)
			 ON CONFLICT(node_id) DO UPDATE SET sequence_number = sequence_number + 1 RETURNING sequence_number`,
		)
		const op = await createOperation(
			{
				nodeId: store.getNodeId(),
				type: 'insert',
				collection: 'sales',
				recordId: `older-${n}`,
				data: { n },
				previousData: null,
				sequenceNumber: last?.sequence_number ?? 0,
				causalDeps: [],
				schemaVersion: 1,
			},
			new HybridLogicalClock(store.getNodeId(), { now: () => Date.now() }),
		)
		const row = Object.entries(serializeOperation(op))
		await adapter.execute(
			`INSERT INTO _kora_ops_sales (${row.map(([column]) => column).join(', ')}) VALUES (${row.map(() => '?').join(', ')})`,
			row.map(([, value]) => value),
		)
		return op
	}
	const pendingTimes = async (): Promise<number[]> =>
		(
			await adapter.query<{ n: number }>(
				'SELECT sequence_number AS n FROM _kora_clock_pending ORDER BY n',
			)
		).map(({ n }) => n)

	test.each([
		['all of them queued', 2],
		['one not queued yet', 1],
		['none queued yet', 0],
	])('changes of an earlier release get today’s clock’s times: %s', async (_name, queued) => {
		error = 5 * MINUTE
		await sale(1)
		pass(DAY)
		await sale(2)
		for (const op of (await log()).slice(0, queued)) await enqueue(op)
		await forgetTimes()
		await restart()
		pass(DAY)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 24 * 60],
		])
	})

	test('changes made after going back to an older release are corrected too', async () => {
		error = 5 * MINUTE
		await sale(1)
		pass(HOUR)
		await olderReleaseSells(2)
		pass(HOUR)
		await restart()
		await sale(3)
		pass(HOUR)
		await olderReleaseSells(4)
		await restart()
		expect(await pendingTimes()).toEqual([1, 2, 3, 4])
		pass(HOUR)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 60],
			[3, 120],
			[4, 180],
		])
	})

	test('an older release whose clock was set back: its changes keep their order', async () => {
		await sale(1)
		pass(HOUR)
		error = -3 * HOUR
		await olderReleaseSells(2)
		await olderReleaseSells(3)
		await restart()
		pass(HOUR)
		await sale(4)
		await connect()
		expect((await minutes()).map(([n]) => n)).toEqual([1, 2, 3, 4])
	})

	test('what is right already, sent or acknowledged is not taken for an older release’s', async () => {
		await connect()
		// Right as it is written: nothing is recorded, and nothing is to correct.
		await sale(1)
		await restart()
		expect(await pendingTimes()).toEqual([])
		const sent = await olderReleaseSells(2)
		await adapter.execute('INSERT INTO _kora_sync_queue (id, payload) VALUES (?, ?)', [
			sent.id,
			JSON.stringify({ ...serializeOperation(sent), _collection: 'sales', _sent: 1 }),
		])
		await restart()
		expect(await pendingTimes()).toEqual([])
		await olderReleaseSells(3)
		await store.saveOwnAckedThrough(store.getNodeId(), 3)
		await restart()
		expect(await pendingTimes()).toEqual([])
		expect(await adapter.query('SELECT id FROM _kora_clock_runs')).toEqual([])
	})

	test('a change of an older release that the server holds after all is left alone', async () => {
		error = 5 * MINUTE
		const op = await olderReleaseSells(1)
		await restart()
		expect(await pendingTimes()).toEqual([1])
		pass(HOUR)
		// Read from the log it is queued again, and the queue does not know that it was sent.
		await store.rebaseUnsyncedOperations([op.id], now, {
			serverVector: new Map([[op.nodeId, op.sequenceNumber]]),
			acceptsThroughMs: now + MINUTE,
		})
		expect((await log()).map(({ id }) => id)).toEqual([op.id])
	})

	test('a change stamped before its own cause still follows it', async () => {
		// An earlier release could do that, when the clock was set back in between.
		const item = (await store.collection('items').insert({ price: 1 })) as { id: string }
		await store.collection('items').update(item.id, { price: 2 })
		const [insert, update] = await log()
		if (!insert || !update) throw new Error('two operations expected')
		expect(update.causalDeps).toContain(insert.id)
		error = 5 * MINUTE
		const ahead = (minutes: number): string =>
			HybridLogicalClock.serialize({
				...insert.timestamp,
				wallTime: now + minutes * MINUTE,
			})
		await adapter.execute('UPDATE _kora_ops_items SET timestamp = ? WHERE id = ?', [
			ahead(6),
			insert.id,
		])
		await adapter.execute('UPDATE _kora_ops_items SET timestamp = ? WHERE id = ?', [
			ahead(5),
			update.id,
		])
		await adapter.execute('DELETE FROM _kora_clock_pending')
		await restart()
		await connect()
		const [first, second] = await log()
		expect([first?.type, second?.type]).toEqual(['insert', 'update'])
		expect(second?.causalDeps).toEqual([first?.id])
		expect(second?.timestamp.wallTime).toBeLessThanOrEqual(now + MINUTE)
	})

	describe('two tabs, each with its own node', () => {
		let tab: Store
		const other = '0190ffff-0000-7000-8000-000000000001'

		beforeEach(async () => {
			tab = new Store({
				schema,
				adapter: new BetterSqlite3Adapter(join(dir, 'device.db')),
				nodeId: other,
			})
			await tab.open()
		})
		afterEach(async () => {
			await tab.close()
		})

		test('what a live tab stamped ahead stays its own, and holds nobody else ahead', async () => {
			const item = (await store.collection('items').insert({ price: 1 })) as { id: string }
			error = 10 * MINUTE
			await tab.collection('items').update(item.id, { price: 2 })
			const its = (await log()).filter((op) => op.nodeId === other)
			expect(its[0]?.timestamp.wallTime).toBeGreaterThan(now + 5 * MINUTE)
			await store.collection('items').update(item.id, { price: 3 })
			vi.spyOn(store, 'claimLocalNode').mockResolvedValue(null)
			await connect()

			const after = await log()
			expect(after.filter((op) => op.nodeId === other)).toEqual(its)
			// Nothing of this tab is stamped later than a server accepts, or it would not be sent.
			const mine = (await log()).filter((op) => op.nodeId !== other && op.type === 'update')
			expect(mine.map((op) => op.data?.price)).toEqual([3])
			for (const op of mine) expect(op.timestamp.wallTime).toBeLessThanOrEqual(now + MINUTE)
			await sale(1)
			const [made] = (await log()).filter((op) => op.collection === 'sales')
			expect(made?.timestamp.wallTime).toBeLessThanOrEqual(now + MINUTE)
		})

		const remote = (recordId: string, wallTime: number, sequence = 1): Promise<Operation> =>
			createOperation(
				{
					nodeId: 'far-away',
					type: 'insert',
					collection: 'items',
					recordId,
					data: { price: 7 },
					previousData: null,
					sequenceNumber: sequence,
					causalDeps: [],
					schemaVersion: 1,
				},
				new HybridLogicalClock('far-away', { now: () => wallTime }),
			)

		test.each(['one by one', 'as a batch'])(
			'what one tab received %s, a write of the other sorts after',
			async (how) => {
				const op = await remote('r1', now + 2 * MINUTE)
				if (how === 'as a batch') {
					await store.applyRemoteBatch(async (batch) => {
						await batch.applyRemoteOperation(op)
					})
				} else {
					await store.applyRemoteOperation(op)
				}
				// Another record: only the database's mark tells this tab of it.
				await tab.collection('sales').insert({ n: 1 })
				const [made] = (await log()).filter((each) => each.nodeId === other)
				if (!made) throw new Error('the other tab wrote nothing')
				expect(HybridLogicalClock.compare(op.timestamp, made.timestamp)).toBeLessThan(0)
			},
		)

		test('a write sorts after the version of its record, also where no mark tells of it', async () => {
			const op = await remote('r1', now + 2 * MINUTE)
			await store.applyRemoteOperation(op)
			// As a tab of an earlier release leaves it: it knows no mark.
			await adapter.execute("DELETE FROM _kora_meta WHERE key = 'clock_mark'")
			await tab.collection('items').update('r1', { price: 8 })
			expect((await store.collection('items').findById('r1'))?.price).toBe(8)
			const [made] = (await log()).filter((each) => each.nodeId === other)
			if (!made) throw new Error('the other tab wrote nothing')
			expect(HybridLogicalClock.compare(op.timestamp, made.timestamp)).toBeLessThan(0)
		})
	})

	test('a change sorts after the value it replaced, which a server held already', async () => {
		// Written by another device whose stamp lies a little ahead: the change was made later.
		const item = (await store.collection('items').insert({ price: 1 })) as { id: string }
		await connect()
		await connect(await log())
		await restart()
		const op = await createOperation(
			{
				nodeId: 'far-away',
				type: 'update',
				collection: 'items',
				recordId: item.id,
				data: { price: 7 },
				previousData: { price: 1 },
				sequenceNumber: 1,
				causalDeps: [],
				schemaVersion: 1,
			},
			new HybridLogicalClock('far-away', { now: () => now + 40 * SECOND }),
		)
		await store.applyRemoteOperation(op)
		error = 5 * MINUTE
		sleep(5 * SECOND)
		await store.collection('items').update(item.id, { price: 8 })
		await adapter.execute("UPDATE _kora_ops_items SET causal_deps = '[]' WHERE data LIKE '%8%'")
		await connect([...(await log()).slice(0, 1), op])
		expect((await log()).at(-1)?.data?.price).toBe(8)
		expect((await store.collection('items').findById(item.id))?.price).toBe(8)
	})

	async function enqueue(op: Operation): Promise<void> {
		await adapter.execute('INSERT INTO _kora_sync_queue (id, payload) VALUES (?, ?)', [
			op.id,
			JSON.stringify({ ...serializeOperation(op), _collection: op.collection }),
		])
	}
	async function queuedIds(): Promise<string[]> {
		const rows = await adapter.query<{ id: string; payload: string }>(
			'SELECT id, payload FROM _kora_sync_queue',
		)
		for (const row of rows) expect(JSON.parse(row.payload).id).toBe(row.id)
		return rows.map((row) => row.id).sort()
	}
})
