import type { Operation, OperationInput } from '@korajs/core'
import { HybridLogicalClock, createOperation, foldRecord, materialize } from '@korajs/core'
import { computeOperationId } from '@korajs/core/internal'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BetterSqlite3Adapter } from '../../src/adapters/better-sqlite3-adapter'
import { serializeRowVersion } from '../../src/lww/row-version'
import { Store } from '../../src/store/store'
import { fullSchema } from '../fixtures/test-schema'

/** How far the simulated fast clock runs ahead of real time. */
const CLOCK_AHEAD_MS = 10 * 60_000

/**
 * Re-derive an operation's content-addressed id from its own fields,
 * independently of the rebase implementation, to prove the hash input matches
 * what the original creation path (createOperation) would have produced.
 */
async function deriveId(op: Operation): Promise<string> {
	const input: OperationInput = {
		nodeId: op.nodeId,
		type: op.type,
		collection: op.collection,
		recordId: op.recordId,
		data: op.data,
		previousData: op.previousData,
		sequenceNumber: op.sequenceNumber,
		causalDeps: op.causalDeps,
		schemaVersion: op.schemaVersion,
		...(op.atomicOps !== undefined ? { atomicOps: op.atomicOps } : {}),
	}
	// The operation's own hash version (2 since protocol v2 also covers causalDeps).
	return op.hashVersion === 2
		? computeOperationId({ ...input, timestamp: op.timestamp }, 2)
		: computeOperationId(input, HybridLogicalClock.serialize(op.timestamp))
}

describe('Integration: rebaseUnsyncedOperations', () => {
	let adapter: BetterSqlite3Adapter
	let store: Store
	let realNow: number

	beforeEach(async () => {
		adapter = new BetterSqlite3Adapter(':memory:')
		store = new Store({ schema: fullSchema, adapter, nodeId: 'rebase-node' })
		await store.open()
		realNow = Date.now()
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await store.close()
	})

	/** Run `fn` with Date.now() pinned to a fixed value, then restore. */
	async function withClockAt<T>(timeMs: number, fn: () => Promise<T>): Promise<T> {
		const spy = vi.spyOn(Date, 'now').mockReturnValue(timeMs)
		try {
			return await fn()
		} finally {
			spy.mockRestore()
		}
	}

	test('re-stamps future ops preserving order, remapping deps, and updating materialized rows', async () => {
		const todos = store.collection('todos')

		// Create ops through the normal store API with a fast clock.
		const future = realNow + CLOCK_AHEAD_MS
		const { insertedIds } = await withClockAt(future, async () => {
			const a = await todos.insert({ title: 'A', tags: ['x'] })
			const b = await todos.insert({ title: 'B' })
			await todos.update(a.id, { title: 'A2', completed: true })
			return { insertedIds: [a.id, b.id] }
		})

		const originalOps = await store.getAllOperations()
		expect(originalOps).toHaveLength(3)
		const originalById = new Map(originalOps.map((op) => [op.id, op]))
		const originalOrder = [...originalOps].sort((x, y) =>
			HybridLogicalClock.compare(x.timestamp, y.timestamp),
		)

		const result = await store.rebaseUnsyncedOperations(
			originalOps.map((op) => op.id),
			realNow,
		)

		expect(result.rebasedCount).toBe(3)
		expect(result.operations).toHaveLength(3)
		expect(result.newMaxTimestamp).not.toBeNull()

		// Order preservation: new ops in the same relative order as the originals,
		// each at the time it was made at (within the millisecond or two the test took).
		for (let i = 0; i < result.operations.length; i++) {
			const newOp = result.operations[i]
			const oldOp = originalOrder[i]
			if (!newOp || !oldOp) throw new Error('missing op')
			expect(result.idMapping[oldOp.id]).toBe(newOp.id)
			expect(newOp.recordId).toBe(oldOp.recordId)
			expect(Math.abs(newOp.timestamp.wallTime - realNow)).toBeLessThan(1_000)
			const before = result.operations[i - 1]
			if (before) {
				expect(HybridLogicalClock.compare(before.timestamp, newOp.timestamp)).toBeLessThan(0)
			}
			expect(newOp.timestamp.nodeId).toBe(oldOp.nodeId)
			// Ids changed (timestamp is part of the content hash)
			expect(newOp.id).not.toBe(oldOp.id)
			// Data payload untouched
			expect(newOp.data).toEqual(oldOp.data)
			expect(newOp.previousData).toEqual(oldOp.previousData)
			expect(newOp.sequenceNumber).toBe(oldOp.sequenceNumber)
		}

		// Id re-derivation: each new id matches an independent recomputation of
		// the content hash for the new timestamp.
		for (const newOp of result.operations) {
			expect(await deriveId(newOp)).toBe(newOp.id)
		}

		// Causal deps remapped: the update depended on insert ops; all deps must
		// now point at new ids (every dep was itself rebased here).
		const updateOp = result.operations.find((op) => op.type === 'update')
		expect(updateOp).toBeDefined()
		expect(updateOp?.causalDeps.length).toBeGreaterThan(0)
		const newIdSet = new Set(result.operations.map((op) => op.id))
		for (const dep of updateOp?.causalDeps ?? []) {
			expect(newIdSet.has(dep)).toBe(true)
			expect(originalById.has(dep)).toBe(false)
		}

		// The op log now contains only the new ids.
		const logAfter = await store.getAllOperations()
		expect(logAfter.map((op) => op.id).sort()).toEqual([...newIdSet].sort())

		// Materialized rows carry the new version stamps.
		const [recordAId, recordBId] = insertedIds
		const rowA = await adapter.query<{ _version: string; _updated_at: number }>(
			'SELECT _version, _updated_at FROM todos WHERE id = ?',
			[recordAId ?? ''],
		)
		const opsForA = result.operations.filter((op) => op.recordId === recordAId)
		const latestForA = opsForA[opsForA.length - 1]
		if (!latestForA || !rowA[0]) throw new Error('missing row/op for record A')
		expect(rowA[0]._version).toBe(serializeRowVersion(latestForA.timestamp))
		expect(rowA[0]._updated_at).toBe(latestForA.timestamp.wallTime)

		const rowB = await adapter.query<{ _version: string; _updated_at: number }>(
			'SELECT _version, _updated_at FROM todos WHERE id = ?',
			[recordBId ?? ''],
		)
		const insertForB = result.operations.find((op) => op.recordId === recordBId)
		if (!insertForB || !rowB[0]) throw new Error('missing row/op for record B')
		expect(rowB[0]._version).toBe(serializeRowVersion(insertForB.timestamp))

		// Records remain readable with unchanged values.
		const foundA = await todos.findById(recordAId ?? '')
		expect(foundA?.title).toBe('A2')
		expect(foundA?.completed).toBe(true)
	})

	test('an operation sorts after its cause the server holds, which stays untouched', async () => {
		const todos = store.collection('todos')

		// Non-rebased op slightly in the future relative to correctedNow.
		const keepWall = realNow + 30_000
		const kept = await withClockAt(keepWall, async () => todos.insert({ title: 'kept' }))
		// Rebased op far in the future.
		const moved = await withClockAt(realNow + CLOCK_AHEAD_MS, async () =>
			todos.insert({ title: 'moved' }),
		)

		const allOps = await store.getAllOperations()
		const keptOp = allOps.find((op) => op.recordId === kept.id)
		const movedOp = allOps.find((op) => op.recordId === moved.id)
		if (!keptOp || !movedOp) throw new Error('setup failed')

		const result = await store.rebaseUnsyncedOperations([movedOp.id], realNow, {
			serverVector: new Map([[store.getNodeId(), keptOp.sequenceNumber]]),
		})

		// It was made at about correctedNow, before the stamp its cause carries for good.
		expect(result.rebasedCount).toBe(1)
		const movedTo = result.operations[0]?.timestamp
		if (!movedTo) throw new Error('nothing was re-stamped')
		expect(movedTo.wallTime).toBe(keptOp.timestamp.wallTime)
		expect(HybridLogicalClock.compare(keptOp.timestamp, movedTo)).toBeLessThan(0)

		// The non-rebased op keeps its id, timestamp, and materialized version.
		const logAfter = await store.getAllOperations()
		const keptAfter = logAfter.find((op) => op.recordId === kept.id)
		expect(keptAfter?.id).toBe(keptOp.id)
		expect(keptAfter?.timestamp).toEqual(keptOp.timestamp)
		const keptRow = await adapter.query<{ _version: string }>(
			'SELECT _version FROM todos WHERE id = ?',
			[kept.id],
		)
		expect(keptRow[0]?._version).toBe(serializeRowVersion(keptOp.timestamp))
	})

	test('legacy: materialized row is left alone when its current version came from a non-rebased op', async () => {
		// The beta.12 paths left the row alone. Under the W7 fold the row is always the
		// fold of the (rebased) log: see the next test.
		await store.close()
		adapter = new BetterSqlite3Adapter(':memory:')
		store = new Store({
			schema: fullSchema,
			adapter,
			nodeId: 'rebase-node',
			materialization: 'legacy',
		})
		await store.open()
		const todos = store.collection('todos')

		// Future insert (will be rebased) followed by another node's update that owns the
		// row's current _version.
		const updateOp = await withClockAt(realNow + CLOCK_AHEAD_MS, async () => {
			const record = await todos.insert({ title: 'v1' })
			const op = await createOperation(
				{
					nodeId: 'another-node',
					type: 'update',
					collection: 'todos',
					recordId: record.id,
					data: { title: 'v2' },
					previousData: { title: 'v1' },
					sequenceNumber: 1,
					causalDeps: [],
					schemaVersion: 1,
				},
				new HybridLogicalClock('another-node', { now: () => realNow + CLOCK_AHEAD_MS + 1_000 }),
			)
			await store.applyRemoteOperation(op)
			return op
		})
		const insertOp = (await store.getAllOperations()).find((op) => op.type === 'insert')
		if (!insertOp) throw new Error('setup failed')

		await store.rebaseUnsyncedOperations([insertOp.id], realNow)

		// The row version belongs to the (non-rebased) update op and must survive.
		const row = await adapter.query<{ _version: string }>(
			'SELECT _version FROM todos WHERE id = ?',
			[insertOp.recordId],
		)
		expect(row[0]?._version).toBe(serializeRowVersion(updateOp.timestamp))
	})

	test('W7: after a rebase the row is the fold of the re-stamped log', async () => {
		const todos = store.collection('todos')
		const record = await withClockAt(realNow + CLOCK_AHEAD_MS, async () =>
			todos.insert({ title: 'v1', completed: false }),
		)
		await todos.update(record.id, { completed: true })
		const insertOp = (await store.getAllOperations()).find((op) => op.type === 'insert')
		if (!insertOp) throw new Error('setup failed')

		const result = await store.rebaseUnsyncedOperations([insertOp.id], realNow)
		const rebased = result.operations[0]
		if (!rebased) throw new Error('nothing rebased')

		// The fold state names the re-stamped insert; the row reflects every op in the log.
		const state = await store.getFoldState('todos', record.id)
		expect(state?.cr?.o).toBe(rebased.id)
		const row = await todos.findById(record.id)
		// Rebasing only the insert puts it after the update (keptWall + 1), so by HLC the
		// insert is now the newest writer of `completed`: the row says what the server's
		// fold of the same log will say.
		const log = (await store.getAllOperations()).filter((op) => op.recordId === record.id)
		const folded = foldRecord(log, fullSchema).state
		expect(row).toMatchObject(folded ? (materialize(folded) ?? {}) : {})
		expect(row?.title).toBe('v1')
	})

	test("the node's other future operations are re-stamped with the named ones, and the clock comes back", async () => {
		const todos = store.collection('todos')
		await withClockAt(realNow + CLOCK_AHEAD_MS, async () => {
			await todos.insert({ title: 'named' })
			await todos.insert({ title: 'not named' })
		})
		const named = (await store.getAllOperations())[0]
		if (!named) throw new Error('setup failed')
		expect(store.getClockWallTime()).toBeGreaterThan(realNow + CLOCK_AHEAD_MS - 1)

		const result = await store.rebaseUnsyncedOperations([named.id], realNow)
		expect(result.rebasedCount).toBe(2)
		expect(store.getClockWallTime()).toBeLessThan(realNow + 60_000)
		await withClockAt(realNow, async () => {
			await todos.insert({ title: 'after' })
		})
		const newest = Math.max(...(await store.getAllOperations()).map((op) => op.timestamp.wallTime))
		expect(newest).toBeLessThan(realNow + 60_000)
	})

	test('empty input and unknown ids are no-ops', async () => {
		const todos = store.collection('todos')
		await todos.insert({ title: 'untouched' })
		const before = await store.getAllOperations()

		const emptyResult = await store.rebaseUnsyncedOperations([], realNow)
		expect(emptyResult).toEqual({
			operations: [],
			idMapping: {},
			rebasedCount: 0,
			newMaxTimestamp: null,
			waitsForStamp: null,
		})

		const unknownResult = await store.rebaseUnsyncedOperations(['does-not-exist'], realNow)
		expect(unknownResult.rebasedCount).toBe(0)

		expect(await store.getAllOperations()).toEqual(before)
	})

	test('advances the store clock so post-rebase writes sort after rebased ops', async () => {
		const todos = store.collection('todos')
		await withClockAt(realNow + CLOCK_AHEAD_MS, async () => todos.insert({ title: 'future' }))
		const ops = await store.getAllOperations()

		const result = await store.rebaseUnsyncedOperations(
			ops.map((op) => op.id),
			realNow,
		)
		const maxTs = result.newMaxTimestamp
		if (!maxTs) throw new Error('expected a rebased timestamp')

		// A brand-new write issued right after the rebase must sort after every
		// rebased operation, or the log's total order would be violated.
		const next = await todos.insert({ title: 'after rebase' })
		const nextOps = await store.getAllOperations()
		const nextOp = nextOps.find((op) => op.recordId === next.id)
		if (!nextOp) throw new Error('missing post-rebase op')
		expect(HybridLogicalClock.compare(nextOp.timestamp, maxTs)).toBeGreaterThan(0)
	})

	test('order preservation holds for many ops with random future timestamps', async () => {
		const todos = store.collection('todos')
		const count = 25
		// Random distinct future offsets create a shuffled creation order.
		const offsets = Array.from({ length: count }, (_, i) => 60_000 + i * 1_000)
		for (let i = offsets.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1))
			const a = offsets[i]
			const b = offsets[j]
			if (a !== undefined && b !== undefined) {
				offsets[i] = b
				offsets[j] = a
			}
		}

		for (const offset of offsets) {
			await withClockAt(realNow + CLOCK_AHEAD_MS + offset, async () =>
				todos.insert({ title: `op-${offset}` }),
			)
		}

		const ops = await store.getAllOperations()
		const originalOrder = [...ops].sort((a, b) =>
			HybridLogicalClock.compare(a.timestamp, b.timestamp),
		)

		const result = await store.rebaseUnsyncedOperations(
			ops.map((op) => op.id),
			realNow,
		)

		expect(result.rebasedCount).toBe(count)
		// New timestamps are strictly increasing and aligned with original order.
		for (let i = 0; i < result.operations.length; i++) {
			const newOp = result.operations[i]
			const oldOp = originalOrder[i]
			if (!newOp || !oldOp) throw new Error('missing op')
			expect(newOp.recordId).toBe(oldOp.recordId)
			if (i > 0) {
				const prev = result.operations[i - 1]
				if (!prev) throw new Error('missing op')
				expect(HybridLogicalClock.compare(newOp.timestamp, prev.timestamp)).toBeGreaterThan(0)
			}
		}
	})

	test('per-field version stamps written by rebased ops are re-stamped too', async () => {
		const todos = store.collection('todos')
		const future = realNow + CLOCK_AHEAD_MS

		// Insert stamps every field; a later update re-stamps only `title`.
		const record = await withClockAt(future, async () => {
			const r = await todos.insert({ title: 'v1', tags: ['x'] })
			await todos.update(r.id, { title: 'v2' })
			return r
		})

		const ops = await store.getAllOperations()
		const result = await store.rebaseUnsyncedOperations(
			ops.map((op) => op.id),
			realNow,
		)

		// Every per-field version on the row must now be one of the NEW serialized
		// stamps — none may still reference a pre-rebase (future) timestamp, or
		// field-level LWW would keep comparing against the uncorrected clock.
		const rows = await adapter.query<{ _field_versions: string }>(
			'SELECT _field_versions FROM todos WHERE id = ?',
			[record.id],
		)
		const fieldVersions = JSON.parse(rows[0]?._field_versions ?? '{}') as Record<string, string>
		expect(Object.keys(fieldVersions).length).toBeGreaterThan(0)

		const newStamps = new Set(result.operations.map((op) => serializeRowVersion(op.timestamp)))
		for (const [field, version] of Object.entries(fieldVersions)) {
			expect(newStamps.has(version), `field "${field}" still has a pre-rebase stamp`).toBe(true)
		}

		// The update op was the last writer of `title`; its NEW stamp must be the
		// one recorded for that field.
		const rebasedUpdate = result.operations.find((op) => op.type === 'update')
		if (!rebasedUpdate) throw new Error('missing rebased update')
		expect(fieldVersions.title).toBe(serializeRowVersion(rebasedUpdate.timestamp))
	})
})
