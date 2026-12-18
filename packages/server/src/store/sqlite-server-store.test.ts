import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Operation } from '@korajs/core'
import { defineSchema, t } from '@korajs/core'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { SqliteServerStore, createSqliteServerStore } from './sqlite-server-store'

// Each fixture operation takes its own sequence number by default: a node never reuses
// one for different content, and the server refuses it (SEQUENCE_CONFLICT, W3 step 4).
let fixtureSequence = 1000
function nextFixtureSequence(): number {
	fixtureSequence += 1
	return fixtureSequence
}

function createTestOp(overrides: Partial<Operation> = {}): Operation {
	return {
		id: `op-${Math.random().toString(36).slice(2)}`,
		nodeId: 'node-a',
		type: 'insert',
		collection: 'todos',
		recordId: 'rec-1',
		data: { title: 'test' },
		previousData: null,
		timestamp: { wallTime: 1000, logical: 0, nodeId: 'node-a' },
		sequenceNumber: nextFixtureSequence(),
		causalDeps: [],
		schemaVersion: 1,
		...overrides,
	}
}

describe('SqliteServerStore', () => {
	let store: SqliteServerStore

	beforeEach(() => {
		const sqlite = new Database(':memory:')
		const db = drizzle(sqlite)
		store = new SqliteServerStore(db, 'server-1')
	})

	afterEach(async () => {
		await store.close()
	})

	test('full-resync requests: store-assigned tokens, per user and per node, monotonic completion', async () => {
		expect(await store.getFullResyncState('u1', 'node-1')).toEqual({ requested: null, done: null })
		const first = await store.requestFullResync({ userId: 'u1' })
		const second = await store.requestFullResync({ nodeId: 'node-1' })
		expect(second).toBeGreaterThan(first)
		expect(await store.getFullResyncState('u1', 'node-1')).toEqual({
			requested: second,
			done: null,
		})
		expect(await store.getFullResyncState('u1', 'node-2')).toEqual({ requested: first, done: null })
		expect(await store.getFullResyncState(null, 'node-2')).toEqual({ requested: null, done: null })
		await store.completeFullResync('node-1', second)
		await store.completeFullResync('node-1', first)
		expect(await store.getFullResyncState('u1', 'node-1')).toEqual({
			requested: second,
			done: second,
		})
		const third = await store.requestFullResync({ userId: 'u1', nodeId: 'node-1' })
		expect(third).toBeGreaterThan(second)
		expect(await store.getFullResyncState('u1', 'node-1')).toEqual({
			requested: third,
			done: second,
		})
	})

	test('getVersionVector returns empty map initially', () => {
		const vv = store.getVersionVector()
		expect(vv.size).toBe(0)
	})

	test('a configured plain node id is a legacy authority, not the authoring id (RT-62)', () => {
		expect(store.getNodeId()).toMatch(/^kora:server:[0-9a-f-]{36}:[0-9a-f]{24}$/)
		expect(store.getAuthoritativeNodeIds()).toEqual([store.getNodeId(), 'server-1'])
	})

	test('getNodeId is a kora:server: id in the persisted deployment, fresh per start', () => {
		const sqlite = new Database(':memory:')
		const db = drizzle(sqlite)
		const autoStore = new SqliteServerStore(db)
		expect(autoStore.getNodeId()).toMatch(
			/^kora:server:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9a-f]{24}$/,
		)
		// Same database, new store instance (a restart): the same deployment, a fresh instance,
		// so a restored database can never hand back an instance id already used.
		const restarted = new SqliteServerStore(db).getNodeId()
		expect(restarted).not.toBe(autoStore.getNodeId())
		expect(restarted.split(':')[2]).toBe(autoStore.getNodeId().split(':')[2])
	})

	test('materializes concurrent atomic increments to the composed sum', async () => {
		const schema = defineSchema({
			version: 1,
			collections: { counters: { fields: { count: t.number().default(0) } } },
		})
		await store.setSchema(schema)

		// Insert base, then three concurrent increments (distinct nodes, each read the
		// base value 0, so each carries its resolved value delta and its atomic intent).
		await store.applyRemoteOperation(
			createTestOp({
				id: 'ins',
				collection: 'counters',
				recordId: 'c1',
				type: 'insert',
				data: { count: 0 },
				timestamp: { wallTime: 1000, logical: 0, nodeId: 'node-a' },
			}),
		)
		const increment = (id: string, node: string, wall: number, delta: number): Operation =>
			createTestOp({
				id,
				nodeId: node,
				collection: 'counters',
				recordId: 'c1',
				type: 'update',
				data: { count: delta },
				previousData: { count: 0 },
				atomicOps: { count: { type: 'increment', value: delta } },
				timestamp: { wallTime: wall, logical: 0, nodeId: node },
				sequenceNumber: 1,
			})
		await store.applyRemoteOperation(increment('a', 'node-a', 1001, 5))
		await store.applyRemoteOperation(increment('b', 'node-b', 1002, 3))
		await store.applyRemoteOperation(increment('c', 'node-c', 1003, 2))

		// Persisted, then rebuilt from the log through HLC-ordered replay: 0 + 5 + 3 + 2.
		const record = await store.findRecord('counters', 'c1')
		expect(record?.count).toBe(10)

		// The atomic intent round-trips through serialization (not just the resolved data).
		const [roundTripped] = await store.getOperationRange('node-b', 1, 1)
		expect(roundTripped?.atomicOps).toEqual({ count: { type: 'increment', value: 3 } })
	})

	test('applyRemoteOperation stores the operation and advances version vector', async () => {
		const op = createTestOp({ nodeId: 'node-a', sequenceNumber: 1 })

		const result = await store.applyRemoteOperation(op)

		expect(result).toBe('applied')
		expect(store.getVersionVector().get('node-a')).toBe(1)
		expect(await store.getOperationCount()).toBe(1)
	})

	test('applyRemoteOperation deduplicates by operation id', async () => {
		const op = createTestOp({ id: 'op-1', sequenceNumber: 1 })

		expect(await store.applyRemoteOperation(op)).toBe('applied')
		expect(await store.applyRemoteOperation(op)).toBe('duplicate')
		expect(await store.getOperationCount()).toBe(1)
	})

	test('version vector advances to highest sequence number per node', async () => {
		const op1 = createTestOp({ id: 'op-1', nodeId: 'node-a', sequenceNumber: 1 })
		const op3 = createTestOp({ id: 'op-3', nodeId: 'node-a', sequenceNumber: 3 })
		const op2 = createTestOp({ id: 'op-2', nodeId: 'node-a', sequenceNumber: 2 })

		await store.applyRemoteOperation(op1)
		await store.applyRemoteOperation(op3)
		await store.applyRemoteOperation(op2)

		// Should be 3, not 2 (max wins)
		expect(store.getVersionVector().get('node-a')).toBe(3)
	})

	test('getOperationRange filters by nodeId and sequence range', async () => {
		await store.applyRemoteOperation(createTestOp({ id: 'a1', nodeId: 'a', sequenceNumber: 1 }))
		await store.applyRemoteOperation(createTestOp({ id: 'a2', nodeId: 'a', sequenceNumber: 2 }))
		await store.applyRemoteOperation(createTestOp({ id: 'a3', nodeId: 'a', sequenceNumber: 3 }))
		await store.applyRemoteOperation(createTestOp({ id: 'b1', nodeId: 'b', sequenceNumber: 1 }))

		const range = await store.getOperationRange('a', 2, 3)
		expect(range).toHaveLength(2)
		expect(range[0]?.id).toBe('a2')
		expect(range[1]?.id).toBe('a3')
	})

	test('getOperationRange returns results sorted by sequenceNumber', async () => {
		// Insert out of order
		await store.applyRemoteOperation(createTestOp({ id: 'a3', nodeId: 'a', sequenceNumber: 3 }))
		await store.applyRemoteOperation(createTestOp({ id: 'a1', nodeId: 'a', sequenceNumber: 1 }))
		await store.applyRemoteOperation(createTestOp({ id: 'a2', nodeId: 'a', sequenceNumber: 2 }))

		const range = await store.getOperationRange('a', 1, 3)
		expect(range.map((op) => op.sequenceNumber)).toEqual([1, 2, 3])
	})

	test('getOperationRange returns empty array for unknown node', async () => {
		const range = await store.getOperationRange('unknown', 1, 10)
		expect(range).toEqual([])
	})

	test('getOperationCount returns total number of operations', async () => {
		expect(await store.getOperationCount()).toBe(0)

		await store.applyRemoteOperation(createTestOp({ id: 'op-1' }))
		await store.applyRemoteOperation(createTestOp({ id: 'op-2' }))
		expect(await store.getOperationCount()).toBe(2)
	})

	test('close prevents further operations', async () => {
		await store.close()

		await expect(store.applyRemoteOperation(createTestOp())).rejects.toThrow(
			'SqliteServerStore is closed',
		)
		await expect(store.getOperationRange('a', 1, 1)).rejects.toThrow('SqliteServerStore is closed')
		await expect(store.getOperationCount()).rejects.toThrow('SqliteServerStore is closed')
	})

	test('preserves all operation fields through serialization round-trip', async () => {
		const op = createTestOp({
			id: 'roundtrip-1',
			nodeId: 'node-x',
			type: 'update',
			collection: 'projects',
			recordId: 'rec-42',
			data: { title: 'updated', priority: 'high' },
			previousData: { title: 'original', priority: 'low' },
			timestamp: { wallTime: 999999, logical: 7, nodeId: 'node-x' },
			sequenceNumber: 42,
			causalDeps: ['dep-1', 'dep-2'],
			schemaVersion: 3,
		})

		await store.applyRemoteOperation(op)

		const [retrieved] = await store.getOperationRange('node-x', 42, 42)
		expect(retrieved).toBeDefined()
		expect(retrieved?.id).toBe(op.id)
		expect(retrieved?.nodeId).toBe(op.nodeId)
		expect(retrieved?.type).toBe(op.type)
		expect(retrieved?.collection).toBe(op.collection)
		expect(retrieved?.recordId).toBe(op.recordId)
		expect(retrieved?.data).toEqual(op.data)
		expect(retrieved?.previousData).toEqual(op.previousData)
		expect(retrieved?.timestamp).toEqual(op.timestamp)
		expect(retrieved?.sequenceNumber).toBe(op.sequenceNumber)
		expect(retrieved?.causalDeps).toEqual(op.causalDeps)
		expect(retrieved?.schemaVersion).toBe(op.schemaVersion)
	})

	test('handles delete operations with null data', async () => {
		const op = createTestOp({
			id: 'del-1',
			type: 'delete',
			data: null,
			previousData: null,
			sequenceNumber: 1,
		})

		await store.applyRemoteOperation(op)

		const [retrieved] = await store.getOperationRange('node-a', 1, 1)
		expect(retrieved?.type).toBe('delete')
		expect(retrieved?.data).toBeNull()
		expect(retrieved?.previousData).toBeNull()
	})

	test('tracks multiple nodes in version vector', async () => {
		await store.applyRemoteOperation(
			createTestOp({ id: 'a1', nodeId: 'node-a', sequenceNumber: 5 }),
		)
		await store.applyRemoteOperation(
			createTestOp({ id: 'b1', nodeId: 'node-b', sequenceNumber: 3 }),
		)
		await store.applyRemoteOperation(
			createTestOp({ id: 'c1', nodeId: 'node-c', sequenceNumber: 1 }),
		)

		const vv = store.getVersionVector()
		expect(vv.size).toBe(3)
		expect(vv.get('node-a')).toBe(5)
		expect(vv.get('node-b')).toBe(3)
		expect(vv.get('node-c')).toBe(1)
	})

	test('materializes a reserved-word collection with a camelCase field', async () => {
		// `order` is a SQL keyword and `answerText` is camelCase — both only work
		// because every generated identifier is quoted. This proves the fix holds
		// on the server materialization path, not just the client store.
		const sqlite = new Database(':memory:')
		const db = drizzle(sqlite)
		const s = new SqliteServerStore(db, 'server-idsafe')
		const schema = defineSchema({
			version: 1,
			collections: { order: { fields: { answerText: t.string() } } },
		})
		await s.setSchema(schema)

		await s.applyRemoteOperation({
			id: 'op-idsafe-1',
			nodeId: 'node-a',
			type: 'insert',
			collection: 'order',
			recordId: 'rec-order-1',
			data: { answerText: 'hello' },
			previousData: null,
			timestamp: { wallTime: 1000, logical: 0, nodeId: 'node-a' },
			sequenceNumber: 1,
			causalDeps: [],
			schemaVersion: 1,
		})

		const rows = await s.queryCollection('order')
		expect(rows).toHaveLength(1)
		expect(rows[0]?.answerText).toBe('hello')

		const found = await s.findRecord('order', 'rec-order-1')
		expect(found?.answerText).toBe('hello')

		await s.close()
	})
})

describe('SqliteServerStore.close() and the database handle', () => {
	test('a store from createSqliteServerStore closes the connection it opened', async () => {
		const root = mkdtempSync(join(tmpdir(), 'kora-test-sqlite-close-'))
		try {
			const filename = join(root, 'kora-server.db')
			const store = createSqliteServerStore({ filename })
			await store.applyRemoteOperation(createTestOp({ id: 'op-close-1' }))
			// WAL mode: the -wal file exists while a connection is open, and the last
			// connection to close checkpoints and removes it.
			expect(existsSync(`${filename}-wal`)).toBe(true)
			await store.close()
			expect(existsSync(`${filename}-wal`)).toBe(false)

			// The data was checkpointed into the main file and a new store reads it.
			const reopened = createSqliteServerStore({ filename })
			expect(await reopened.getOperationCount()).toBe(1)
			await reopened.close()
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	test('close() is idempotent', async () => {
		const store = createSqliteServerStore({})
		await store.close()
		await expect(store.close()).resolves.toBeUndefined()
	})

	test('close() during exportBackup waits for it (it awaits before reading)', async () => {
		const store = createSqliteServerStore({})
		await store.applyRemoteOperation(createTestOp({ id: 'op-export-1' }))
		// exportBackup passes the open check, then awaits a module import before it
		// reads; close() starts in between.
		const exported = store.exportBackup()
		const closing = store.close()
		await expect(exported).resolves.toBeInstanceOf(Uint8Array)
		await closing
		await expect(store.exportBackup()).rejects.toThrow('SqliteServerStore is closed')
	})

	test('close() during importBackup waits for it to restore', async () => {
		const source = createSqliteServerStore({})
		await source.applyRemoteOperation(createTestOp({ id: 'op-import-1' }))
		const backup = await source.exportBackup()
		await source.close()

		const store = createSqliteServerStore({})
		const imported = store.importBackup(backup)
		const closing = store.close()
		await expect(imported).resolves.toMatchObject({ operationsRestored: 1, success: true })
		await closing
	})

	test('a read that bypasses the write gate, made after close() began, gets the store error', async () => {
		const store = createSqliteServerStore({})
		const exported = store.exportBackup()
		const closing = store.close()
		// Not the driver's "The database connection is not open".
		await expect(store.listEncryptionKeyRecords()).rejects.toThrow('SqliteServerStore is closed')
		await expect(store.getOperationCount()).rejects.toThrow('SqliteServerStore is closed')
		await exported
		await closing
		await expect(store.listEncryptionKeyRecords()).rejects.toThrow('SqliteServerStore is closed')
	})

	test('a transaction running when close() begins finishes its reads and commit first', async () => {
		const store = createSqliteServerStore({})
		let release: () => void = () => {}
		const paused = new Promise<void>((resolve) => {
			release = resolve
		})
		let started: () => void = () => {}
		const running = new Promise<void>((resolve) => {
			started = resolve
		})
		const committed = store.transact(async (view) => {
			started()
			await paused
			// Reads through the view after close() began (one bypasses the write gate).
			await view.listEncryptionKeyRecords?.()
			expect(await view.getOperationCount()).toBe(0)
			return [createTestOp({ id: 'op-tx-1' })]
		})
		await running
		const closing = store.close()
		release()
		await expect(committed).resolves.toMatchObject({ committed: true })
		await closing
		await expect(store.getOperationCount()).rejects.toThrow('SqliteServerStore is closed')
	})

	test('work a finished call left behind gets the store error after close()', async () => {
		const store = createSqliteServerStore({})
		let detached: Promise<number> | null = null
		let fire: () => void = () => {}
		const trigger = new Promise<void>((resolve) => {
			fire = resolve
		})
		await store.transact(async (view) => {
			// Spawned inside the call, so it inherits the call's async context, but it
			// runs only after the call returned and the store closed.
			detached = trigger.then(() => view.getOperationCount())
			return []
		})
		await store.close()
		fire()
		await expect(detached).rejects.toThrow('SqliteServerStore is closed')
	})

	test('a store built on a caller-owned connection leaves it open', async () => {
		const sqlite = new Database(':memory:')
		const store = new SqliteServerStore(drizzle(sqlite), 'server-1')
		await store.close()
		expect(sqlite.open).toBe(true)
		sqlite.close()
	})
})
