import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HybridLogicalClock, defineSchema, t } from '@korajs/core'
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
	})

	test('an entry whose operation the log renamed is repaired when the store opens', async () => {
		await sale(1)
		await sale(2)
		const [first, second] = await log()
		if (!first || !second) throw new Error('two operations expected')
		await enqueue(second)
		// What an earlier release left: one entry under an old id, one of no operation at all.
		await enqueue({ ...first, id: 'before-the-restamp' })
		await enqueue({ ...first, id: 'gone', sequenceNumber: 99 })
		await restart()
		expect(await queuedIds()).toEqual([first.id, second.id].sort())
	})

	test('changes an earlier release queued get the times today’s clock gives them', async () => {
		error = 5 * MINUTE
		await sale(1)
		pass(DAY)
		await sale(2)
		for (const op of await log()) await enqueue(op)
		await adapter.execute('DROP TABLE _kora_clock_pending')
		await adapter.execute('DROP TABLE _kora_clock_runs')
		await restart()
		pass(DAY)
		await connect()
		expect(await minutes()).toEqual([
			[1, 0],
			[2, 24 * 60],
		])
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
