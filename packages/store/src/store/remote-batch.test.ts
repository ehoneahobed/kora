import { type Operation, defineSchema, t } from '@korajs/core'
import { SimpleEventEmitter } from '@korajs/core/internal'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { minimalSchema } from '../../tests/fixtures/test-schema'
import { BetterSqlite3Adapter } from '../adapters/better-sqlite3-adapter'
import type { StorageAdapter, Transaction } from '../types'
import { Store } from './store'

/**
 * `Store.applyRemoteBatch` (C3): a delivery batch in one storage transaction, one
 * savepoint per step, and nothing published before the commit.
 */

/** Delegates to better-sqlite3; a statement matching `poison` fails inside transactions. */
class PoisonableAdapter extends BetterSqlite3Adapter {
	poison: ((sql: string, params: unknown[] | undefined) => boolean) | null = null
	transactions = 0
	/**
	 * How the next transactions end after their body finished: `committed-then-rejected`
	 * commits and then rejects (the answer to COMMIT was lost: a leader change, a timeout),
	 * `rolled-back-and-rejected` rolls back and rejects.
	 */
	ending: 'ok' | 'committed-then-rejected' | 'rolled-back-and-rejected' = 'ok'
	/** Makes reads fail once a transaction rejected (the lookup after a rejected commit). */
	failLookup = false
	private failReads = false

	clearLookupFailure(): void {
		this.failLookup = false
		this.failReads = false
	}

	override async transaction(fn: (tx: Transaction) => Promise<void>): Promise<void> {
		this.transactions += 1
		const ending = this.ending
		await super.transaction(async (tx) => {
			await fn({
				execute: async (sql, params) => {
					if (this.poison?.(sql, params)) throw new Error(`poisoned statement: ${sql}`)
					await tx.execute(sql, params)
				},
				query: (sql, params) => tx.query(sql, params),
			})
			if (ending === 'rolled-back-and-rejected') throw new Error('commit refused')
		})
		if (ending === 'committed-then-rejected') {
			this.failReads = this.failLookup
			throw new Error('COMMIT answer lost')
		}
	}

	override async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
		if (this.failReads) throw new Error('storage unavailable')
		return super.query<T>(sql, params)
	}
}

function insert(recordId: string, seq: number, nodeId = 'author'): Operation {
	return {
		id: `insert-${recordId}-${nodeId}`,
		nodeId,
		type: 'insert',
		collection: 'todos',
		recordId,
		data: { title: recordId, completed: false },
		previousData: null,
		timestamp: { wallTime: 1_000 + seq, logical: 0, nodeId },
		sequenceNumber: seq,
		causalDeps: [],
		schemaVersion: 1,
	}
}

function update(recordId: string, seq: number, title: string): Operation {
	return {
		id: `update-${recordId}-${seq}`,
		nodeId: 'author',
		type: 'update',
		collection: 'todos',
		recordId,
		data: { title },
		previousData: { title: recordId },
		timestamp: { wallTime: 1_000 + seq, logical: 0, nodeId: 'author' },
		sequenceNumber: seq,
		causalDeps: [],
		schemaVersion: 1,
	}
}

describe('Store.applyRemoteBatch', () => {
	let adapter: PoisonableAdapter
	let store: Store
	let emitter: SimpleEventEmitter
	let applied: string[]
	let notifications: number[]
	let unsubscribe: () => void

	beforeEach(async () => {
		adapter = new PoisonableAdapter(':memory:')
		emitter = new SimpleEventEmitter()
		store = new Store({ schema: minimalSchema, adapter, nodeId: 'device', emitter })
		await store.open()
		applied = []
		emitter.on('operation:applied', (event) => applied.push(event.operation.id))
		notifications = []
		unsubscribe = store
			.collection('todos')
			.where({})
			.subscribe((rows) => notifications.push(rows.length))
		await new Promise((resolve) => setTimeout(resolve, 0))
		notifications.length = 0
	})

	afterEach(async () => {
		unsubscribe()
		await store.close()
	})

	const rows = async (): Promise<string[]> =>
		(await store.collection('todos').where({}).exec()).map((row) => String(row.id)).sort()
	const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

	test('applies every step and the watermark in one transaction, then publishes', async () => {
		const before = adapter.transactions
		const outcome = await store.applyRemoteBatch(async (batch) => {
			for (let i = 1; i <= 20; i++) await batch.applyRemoteOperation(insert(`r${i}`, i))
			await batch.saveDeliveryWatermark('', 20)
			// Nothing is published while the transaction is open.
			expect(applied).toEqual([])
			return 'done'
		})
		expect(outcome).toEqual({ value: 'done' })
		expect(adapter.transactions - before).toBe(1)
		expect(applied).toHaveLength(20)
		expect(await rows()).toHaveLength(20)
		expect(await store.loadDeliveryWatermark('')).toBe(20)
		expect(store.getVersionVector().get('author')).toBe(20)
		await settle()
		// Coalesced: the query never saw a partial batch.
		expect(notifications).toEqual([20])
	})

	test('a batch that throws mid-way leaves no operation, no watermark and publishes nothing', async () => {
		await expect(
			store.applyRemoteBatch(async (batch) => {
				for (let i = 1; i <= 5; i++) await batch.applyRemoteOperation(insert(`r${i}`, i))
				await batch.saveDeliveryWatermark('', 10)
				batch.afterCommit(() => applied.push('caller-effect'))
				throw new Error('crash before commit')
			}),
		).rejects.toThrow('crash before commit')
		await settle()
		expect(await rows()).toEqual([])
		expect(await store.loadDeliveryWatermark('')).toBe(0)
		expect(applied).toEqual([])
		expect(notifications).toEqual([])
		expect(store.getVersionVector().get('author')).toBeUndefined()
		// The log holds none of them: a re-delivery applies them as new.
		expect(await store.getOperationRange('author', 1, 5)).toEqual([])
		const outcome = await store.applyRemoteBatch(async (batch) =>
			batch.applyRemoteOperation(insert('r1', 1)),
		)
		expect(outcome).toEqual({ value: 'applied' })
	})

	test('a statement failing in the shared buffer ends the batch, which rolls back whole', async () => {
		// The poisoned operation fails at its version-vector write. The failure surfaces at a
		// later step or the final flush, so it is not attributed to a step: the batch rolls back
		// and the engine applies it operation by operation (where a step fails alone).
		adapter.poison = (sql, params) =>
			sql.includes('_kora_version_vector') && params?.[0] === 'poison'
		const failure = await store
			.applyRemoteBatch(async (batch) => {
				await batch.applyRemoteOperation(insert('a', 1))
				await batch.applyRemoteOperation(insert('bad', 1, 'poison')).catch(() => undefined)
				await batch.applyRemoteOperation(insert('b', 2))
			})
			.then(
				() => null,
				(error: unknown) => error,
			)
		adapter.poison = null
		expect(failure).toMatchObject({ code: 'DELIVERY_BATCH_WRITE_FAILED' })
		expect(await rows()).toEqual([])
		expect(applied).toEqual([])
		expect(await store.getOperationRange('poison', 1, 1)).toEqual([])
		expect(store.getVersionVector().get('poison')).toBeUndefined()
	})

	test('a step that throws before sending anything is cut out and the batch goes on', async () => {
		const failure = await store.applyRemoteBatch(async (batch) => {
			await batch.applyRemoteOperation(insert('a', 1))
			const thrown = await batch
				.applyRemoteOperation({
					...insert('c', 2),
					collection: 'todos',
					timestamp: undefined as never,
				})
				.then(
					() => null,
					(error: unknown) => error,
				)
			await batch.applyRemoteOperation(insert('b', 3))
			return thrown
		})
		expect(failure?.value).toBeInstanceOf(Error)
		expect(await rows()).toEqual(['a', 'b'])
		expect(applied).toEqual(['insert-a-author', 'insert-b-author'])
	})

	test('later steps read the batch own earlier writes (duplicate, update, retraction)', async () => {
		await store.applyRemoteBatch(async (batch) => {
			expect(await batch.applyRemoteOperation(insert('x', 1))).toBe('applied')
			expect(await batch.applyRemoteOperation(insert('x', 1))).toBe('duplicate')
			await batch.applyRemoteOperation(update('x', 2, 'renamed'))
			expect((await batch.findMaterializedRow('todos', 'x'))?.record.title).toBe('renamed')
			await batch.applyScopeRetraction('todos', 'x', 3)
			expect((await batch.findMaterializedRow('todos', 'x'))?.deleted).toBe(true)
			// Delivered after the retraction: shows the record again (#54 ordering).
			await batch.applyRemoteOperation(update('x', 4, 'back'), { deliveryPosition: 4 })
		})
		const row = await store.collection('todos').findById('x')
		expect(row?.title).toBe('back')
	})

	test('hides no record that was just written to and that nobody was told of yet', async () => {
		await store.applyRemoteOperation(insert('x', 1))
		// The local write is committed; the answer to its commit is still on the way.
		const original = adapter.transaction.bind(adapter)
		let answer = (): void => {}
		const committed = new Promise<void>((resolve) => {
			adapter.transaction = async (fn) => {
				adapter.transaction = original
				await original(fn)
				resolve()
				await new Promise<void>((done) => {
					answer = done
				})
			}
		})
		const writing = store.collection('todos').update('x', { title: 'mine' })
		await committed
		await expect(
			store.applyRemoteBatch((batch) => batch.applyScopeRetraction('todos', 'x', 3)),
		).rejects.toThrow()
		answer()
		await writing
		expect((await store.collection('todos').findById('x'))?.title).toBe('mine')
		// Once it is known, whoever asks for the hide decides.
		await store.applyRemoteBatch((batch) => batch.applyScopeRetraction('todos', 'x', 3))
		expect(await store.collection('todos').findById('x')).toBeNull()
	})

	describe('a commit whose outcome is unknown (M2)', () => {
		test('a batch that landed although its commit rejected publishes its effects and resolves', async () => {
			adapter.ending = 'committed-then-rejected'
			const outcome = await store.applyRemoteBatch(async (batch) => {
				await batch.applyRemoteOperation(insert('a', 1))
				await batch.applyRemoteOperation(insert('b', 2))
				batch.afterCommit(() => applied.push('caller-effect'))
				await batch.saveDeliveryWatermark('', 4)
				return 'done'
			})
			adapter.ending = 'ok'
			expect(outcome).toEqual({ value: 'done' })
			// What a committed batch publishes, in order, once: not lost to a retry that finds
			// duplicates.
			expect(applied).toEqual(['insert-a-author', 'insert-b-author', 'caller-effect'])
			expect(await rows()).toEqual(['a', 'b'])
			expect(await store.loadDeliveryWatermark('')).toBe(4)
			expect(store.getVersionVector().get('author')).toBe(2)
			await settle()
			expect(notifications).toEqual([2])
			// A retry would find only duplicates, which publish nothing new.
			applied.length = 0
			const again = await store.applyRemoteBatch(async (batch) => [
				await batch.applyRemoteOperation(insert('a', 1)),
				await batch.applyRemoteOperation(insert('b', 2)),
			])
			expect(again).toEqual({ value: ['duplicate', 'duplicate'] })
			expect(applied).toEqual([])
		})

		test('merge traces of a batch that landed are reported', async () => {
			const traces: number[] = []
			await store.applyRemoteBatch(async (batch) => {
				await batch.applyRemoteOperation(insert('x', 1))
				await batch.applyRemoteOperation(update('x', 2, 'mine'))
			})
			adapter.ending = 'committed-then-rejected'
			// A concurrent write to the same field from another device: a field conflict.
			const conflicting: Operation = {
				...update('x', 3, 'theirs'),
				nodeId: 'other',
				id: 'update-x-other',
				timestamp: { wallTime: 1_500, logical: 0, nodeId: 'other' },
			}
			const conflictTraces: number[] = []
			emitter.on('merge:conflict', () => conflictTraces.push(1))
			await store.applyRemoteBatch(async (batch) => {
				await batch.applyRemoteOperation(conflicting, {
					onMergeTraces: (found) => traces.push(found.length),
				})
			})
			adapter.ending = 'ok'
			expect(applied).toContain('update-x-other')
			expect(traces).toHaveLength(1)
			expect(traces[0]).toBeGreaterThan(0)
			expect(conflictTraces.length).toBe(traces[0])
		})

		test('a batch the rejected commit rolled back is not published and the error surfaces', async () => {
			adapter.ending = 'rolled-back-and-rejected'
			await expect(
				store.applyRemoteBatch(async (batch) => {
					await batch.applyRemoteOperation(insert('a', 1))
					await batch.saveDeliveryWatermark('', 2)
				}),
			).rejects.toThrow('commit refused')
			adapter.ending = 'ok'
			await settle()
			expect(applied).toEqual([])
			expect(await rows()).toEqual([])
			expect(await store.loadDeliveryWatermark('')).toBe(0)
			// Applied as new on the retry.
			const outcome = await store.applyRemoteBatch(async (batch) =>
				batch.applyRemoteOperation(insert('a', 1)),
			)
			expect(outcome).toEqual({ value: 'applied' })
			expect(applied).toEqual(['insert-a-author'])
		})

		test('when the lookup itself fails nothing is assumed: the original error surfaces', async () => {
			adapter.ending = 'committed-then-rejected'
			adapter.failLookup = true
			await expect(
				store.applyRemoteBatch(async (batch) => batch.applyRemoteOperation(insert('a', 1))),
			).rejects.toThrow('COMMIT answer lost')
			adapter.ending = 'ok'
			adapter.clearLookupFailure()
			// Nothing was published; the retry finds a duplicate (the data is safe).
			expect(applied).toEqual([])
			const retry = await store.applyRemoteBatch(async (batch) =>
				batch.applyRemoteOperation(insert('a', 1)),
			)
			expect(retry).toEqual({ value: 'duplicate' })
		})

		test('a batch of duplicates only has nothing to prove: the error surfaces, as before', async () => {
			await store.applyRemoteBatch(async (batch) => batch.applyRemoteOperation(insert('a', 1)))
			applied.length = 0
			adapter.ending = 'committed-then-rejected'
			await expect(
				store.applyRemoteBatch(async (batch) => batch.applyRemoteOperation(insert('a', 1))),
			).rejects.toThrow('COMMIT answer lost')
			adapter.ending = 'ok'
			expect(applied).toEqual([])
		})

		test('a single remote operation that landed although its commit rejected is published', async () => {
			adapter.ending = 'committed-then-rejected'
			await expect(store.applyRemoteOperation(insert('a', 1))).resolves.toBe('applied')
			adapter.ending = 'ok'
			expect(applied).toEqual(['insert-a-author'])
			expect(await rows()).toEqual(['a'])
		})

		test('a single remote operation whose commit was rolled back rejects', async () => {
			adapter.ending = 'rolled-back-and-rejected'
			await expect(store.applyRemoteOperation(insert('a', 1))).rejects.toThrow('commit refused')
			adapter.ending = 'ok'
			expect(applied).toEqual([])
			expect(await rows()).toEqual([])
		})
	})

	test('refuses to batch under the legacy materialization', async () => {
		const legacy = new Store({
			schema: minimalSchema,
			adapter: new BetterSqlite3Adapter(':memory:') as StorageAdapter,
			nodeId: 'legacy',
			materialization: 'legacy',
		})
		await legacy.open()
		expect(await legacy.applyRemoteBatch(async () => 'never')).toBeNull()
		await legacy.close()
	})
})

describe('Store.applyRemoteBatch commit probe', () => {
	const relational = defineSchema({
		version: 1,
		collections: {
			projects: { fields: { name: t.string() } },
			tasks: { fields: { title: t.string(), projectId: t.string() } },
		},
		relations: {
			taskProject: {
				from: 'tasks',
				to: 'projects',
				type: 'many-to-one',
				field: 'projectId',
				onDelete: 'cascade',
			},
		},
	})
	const op = (
		collection: string,
		recordId: string,
		seq: number,
		data: Record<string, unknown>,
	): Operation => ({
		id: `insert-${collection}-${recordId}`,
		nodeId: 'author',
		type: 'insert',
		collection,
		recordId,
		data,
		previousData: null,
		timestamp: { wallTime: 1_000 + seq, logical: 0, nodeId: 'author' },
		sequenceNumber: seq,
		causalDeps: [],
		schemaVersion: 1,
	})

	test('a step that was rolled back is never the proof that a batch with a lost COMMIT answer landed', async () => {
		const adapter = new PoisonableAdapter(':memory:')
		const emitter = new SimpleEventEmitter()
		const store = new Store({ schema: relational, adapter, nodeId: 'device', emitter })
		await store.open()
		const applied: string[] = []
		emitter.on('operation:applied', (event) => applied.push(event.operation.id))

		adapter.ending = 'committed-then-rejected'
		const outcome = await store.applyRemoteBatch(async (batch) => {
			await batch.applyRemoteOperation(op('projects', 'p1', 1, { name: 'P' }))
			// A task whose project is unknown runs as a strict step and fails on its foreign
			// key after its fold ran: the step is undone and the caller quarantines it.
			const orphan = await batch
				.applyRemoteOperation(op('tasks', 't1', 2, { title: 'T', projectId: 'missing' }))
				.then(
					() => null,
					(error: unknown) => error,
				)
			return orphan
		})
		adapter.ending = 'ok'

		// The batch landed (the project is in the log): it resolves and publishes the project.
		expect(outcome?.value).toBeInstanceOf(Error)
		expect(applied).toEqual(['insert-projects-p1'])
		expect(await store.collection('projects').findById('p1')).not.toBeNull()
		await store.close()
	})
})
