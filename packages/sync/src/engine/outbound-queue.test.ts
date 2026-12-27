import type { Operation } from '@korajs/core'
import { describe, expect, test } from 'vitest'
import { MemoryQueueStorage } from './memory-queue-storage'
import { OutboundQueue } from './outbound-queue'

function makeOp(id: string, seq: number, deps: string[] = []): Operation {
	return {
		id,
		nodeId: 'node-1',
		type: 'insert',
		collection: 'todos',
		recordId: `rec-${id}`,
		data: { title: `Op ${id}` },
		previousData: null,
		timestamp: { wallTime: 1000 + seq, logical: 0, nodeId: 'node-1' },
		sequenceNumber: seq,
		causalDeps: deps,
		schemaVersion: 1,
	}
}

describe('OutboundQueue', () => {
	test('initializes from empty storage', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()
		expect(queue.size).toBe(0)
		expect(queue.hasOperations).toBe(false)
		expect(queue.isInitialized).toBe(true)
	})

	test('enqueue adds operations', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))

		expect(queue.size).toBe(2)
		expect(queue.hasOperations).toBe(true)
	})

	test('enqueue deduplicates by operation ID', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		const op = makeOp('op-1', 1)
		await queue.enqueue(op)
		await queue.enqueue(op) // Same ID — should be ignored

		expect(queue.size).toBe(1)
	})

	test('enqueue persists to storage', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		expect(await storage.count()).toBe(1)
	})

	test('initialize loads from storage', async () => {
		const storage = new MemoryQueueStorage()
		await storage.enqueue(makeOp('op-1', 1))
		await storage.enqueue(makeOp('op-2', 2))

		const queue = new OutboundQueue(storage)
		await queue.initialize()

		expect(queue.size).toBe(2)
	})

	test('maintains causal order after enqueue', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		// Enqueue dependent first, then dependency
		const dep = makeOp('op-1', 1)
		const dependent = makeOp('op-2', 2, ['op-1'])

		await queue.enqueue(dependent)
		await queue.enqueue(dep)

		const peeked = queue.peek(2)
		// op-1 should come before op-2 (causal order)
		expect(peeked[0]?.id).toBe('op-1')
		expect(peeked[1]?.id).toBe('op-2')
	})

	test('takeBatch returns operations and moves to in-flight', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))
		await queue.enqueue(makeOp('op-3', 3))

		const batch = queue.takeBatch(2)
		expect(batch).not.toBeNull()
		expect(batch?.operations).toHaveLength(2)
		expect(batch?.batchId).toBeDefined()

		// Only 1 left in queue (the 3rd was not taken)
		expect(queue.size).toBe(1)
		// But totalPending includes in-flight
		expect(queue.totalPending).toBe(3)
	})

	test('takeBatch returns null for empty queue', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		expect(queue.takeBatch(10)).toBeNull()
	})

	test('takeBatch respects batchSize', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		for (let i = 1; i <= 5; i++) {
			await queue.enqueue(makeOp(`op-${i}`, i))
		}

		const batch = queue.takeBatch(3)
		expect(batch?.operations).toHaveLength(3)
		expect(queue.size).toBe(2)
	})

	test('acknowledge removes batch from storage', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))

		const batch = queue.takeBatch(2)
		if (!batch) throw new Error('Expected batch')

		await queue.acknowledge(batch.batchId)
		expect(await storage.count()).toBe(0)
		expect(queue.totalPending).toBe(0)
	})

	test('acknowledge is no-op for unknown batchId', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		// Should not throw
		await queue.acknowledge('unknown-batch')
	})

	test('removeByIds drops ops from queue and storage', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))
		await queue.removeByIds(['op-1'])

		expect(queue.size).toBe(1)
		expect(queue.peek(1)[0]?.id).toBe('op-2')
		expect(await storage.count()).toBe(1)
	})

	test('returnBatch restores operations to queue', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))

		const batch = queue.takeBatch(2)
		if (!batch) throw new Error('Expected batch')
		expect(queue.size).toBe(0)

		queue.returnBatch(batch.batchId)
		expect(queue.size).toBe(2)
	})

	test('returnBatch is no-op for unknown batchId', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		// Should not throw
		queue.returnBatch('unknown-batch')
		expect(queue.size).toBe(0)
	})

	test('multiple in-flight batches', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		for (let i = 1; i <= 6; i++) {
			await queue.enqueue(makeOp(`op-${i}`, i))
		}

		const batch1 = queue.takeBatch(3)
		const batch2 = queue.takeBatch(3)

		expect(batch1?.operations).toHaveLength(3)
		expect(batch2?.operations).toHaveLength(3)
		expect(queue.size).toBe(0)
		expect(queue.totalPending).toBe(6)

		if (!batch1 || !batch2) throw new Error('Expected both batches')

		// Acknowledge first batch
		await queue.acknowledge(batch1.batchId)
		expect(queue.totalPending).toBe(3)

		// Return second batch
		queue.returnBatch(batch2.batchId)
		expect(queue.size).toBe(3)
		expect(queue.totalPending).toBe(3)
	})

	test('peek returns operations without removing them', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))

		const peeked = queue.peek(1)
		expect(peeked).toHaveLength(1)
		expect(queue.size).toBe(2) // Unchanged
	})

	test('peek with count larger than queue returns all', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()

		await queue.enqueue(makeOp('op-1', 1))

		const peeked = queue.peek(10)
		expect(peeked).toHaveLength(1)
	})

	test('causal order preserved through storage roundtrip', async () => {
		const storage = new MemoryQueueStorage()

		// Add ops in reverse causal order
		const op1 = makeOp('op-1', 1)
		const op2 = makeOp('op-2', 2, ['op-1'])
		const op3 = makeOp('op-3', 3, ['op-2'])

		await storage.enqueue(op3)
		await storage.enqueue(op1)
		await storage.enqueue(op2)

		const queue = new OutboundQueue(storage)
		await queue.initialize()

		const peeked = queue.peek(3)
		expect(peeked[0]?.id).toBe('op-1')
		expect(peeked[1]?.id).toBe('op-2')
		expect(peeked[2]?.id).toBe('op-3')
	})
})

describe('OutboundQueue: id release and sent flags (W3)', () => {
	test('acknowledge releases ids, so an acked op can be enqueued again (SYNC-6)', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()
		await queue.enqueue(makeOp('op-1', 1))
		const batch = queue.takeBatch(10)
		if (!batch) throw new Error('batch')
		await queue.acknowledge(batch.batchId)
		expect(queue.has('op-1')).toBe(false)
		await queue.enqueue(makeOp('op-1', 1))
		expect(queue.size).toBe(1)
	})

	test('acknowledgeThrough reports what was acknowledged and what returned', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()
		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2, ['op-1']))
		const batch = queue.takeBatch(10)
		if (!batch) throw new Error('batch')
		const result = await queue.acknowledgeThrough(batch.batchId, 1)
		expect(result.acknowledged.map((op) => op.id)).toEqual(['op-1'])
		expect(result.returned.map((op) => op.id)).toEqual(['op-2'])
		expect(queue.getAll().map((op) => op.id)).toEqual(['op-2'])
	})

	test('sent flags persist through storage and survive a return to the queue', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()
		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))
		const batch = queue.takeBatch(1)
		if (!batch) throw new Error('batch')
		await queue.markSent(batch.batchId)
		queue.returnBatch(batch.batchId)
		expect(queue.wasSent('op-1')).toBe(true)
		expect(queue.wasSent('op-2')).toBe(false)

		const reloaded = new OutboundQueue(storage)
		await reloaded.initialize()
		expect(reloaded.wasSent('op-1')).toBe(true)
		reloaded.clearSent(['op-1'])
		expect(reloaded.wasSent('op-1')).toBe(false)
	})

	test('keeps the server history an operation was first sent to, over restarts and refusals', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()
		await queue.enqueue(makeOp('noted', 1))
		await queue.enqueue(makeOp('unknown', 2))
		await queue.enqueue(makeOp('unsent', 3))
		const send = async (on: OutboundQueue, epoch?: string): Promise<void> => {
			const batch = on.takeBatch(1)
			if (!batch) throw new Error('batch')
			await on.markSent(batch.batchId, epoch)
			on.returnBatch(batch.batchId)
		}
		await send(queue, 'first')
		// Sent again to a server put back since, which refuses it: the first may still have had it.
		await send(queue, 'second')
		queue.clearSent(['noted'])
		await send(queue, 'second')
		const first = queue.takeBatch(1)
		await send(queue)
		if (first) queue.returnBatch(first.batchId)

		const reloaded = new OutboundQueue(storage)
		await reloaded.initialize()
		for (const each of [queue, reloaded]) {
			expect(each.wasSentBefore('noted', 'first')).toBe(false)
			expect(each.wasSentBefore('noted', 'second')).toBe(true)
			expect(each.wasSentBefore('unknown', 'first')).toBe(true)
			expect(each.wasSentBefore('unsent', 'first')).toBe(false)
		}
		await reloaded.replace(['noted'], [])
		await reloaded.enqueue(makeOp('noted', 1))
		expect(reloaded.wasSentBefore('noted', 'second')).toBe(false)
	})

	test('rejectRecord (scope retraction) never takes an operation already on the wire', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()
		const sentOp = { ...makeOp('op-1', 1), recordId: 'r' }
		const unsentOp = { ...makeOp('op-2', 2), recordId: 'r' }
		await queue.enqueue(sentOp)
		await queue.enqueue(unsentOp)
		const batch = queue.takeBatch(1)
		if (!batch) throw new Error('batch')
		await queue.markSent(batch.batchId)
		const removed = await queue.rejectRecord('todos', 'r')
		// The sent one may be stored by the server: its ack or rejection resolves it.
		expect(removed.map((op) => op.id)).toEqual(['op-2'])
		expect(queue.has('op-1')).toBe(true)
		expect(queue.getInFlight().map((op) => op.id)).toEqual(['op-1'])
	})

	test('replace swaps only the named queued operations', async () => {
		const queue = new OutboundQueue(new MemoryQueueStorage())
		await queue.initialize()
		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))
		await queue.replace(['op-2'], [makeOp('op-2b', 2)])
		const ids = queue.getAll().map((op) => op.id)
		expect(ids.sort()).toEqual(['op-1', 'op-2b'])
		expect(queue.has('op-2')).toBe(false)
	})

	test.each(['enqueue', 'dequeue'] as const)(
		'a replace whose %s fails leaves everything pending',
		async (step) => {
			const storage = new MemoryQueueStorage()
			const queue = new OutboundQueue(storage)
			await queue.initialize()
			await queue.enqueue(makeOp('op-1', 1))
			await queue.enqueue(makeOp('op-2', 2))
			storage[step] = async () => {
				throw new Error('disk full')
			}
			await expect(
				queue.replace(['op-1', 'op-2'], [makeOp('op-1b', 1), makeOp('op-2b', 2)]),
			).rejects.toThrow('disk full')
			expect(queue.getAll().map((op) => op.id)).toEqual(['op-1', 'op-2'])
			const stored = (await storage.load()).map((op) => op.id)
			expect(stored).toEqual(expect.arrayContaining(['op-1', 'op-2']))
		},
	)

	test('an operation replaced by itself stays pending', async () => {
		const storage = new MemoryQueueStorage()
		const queue = new OutboundQueue(storage)
		await queue.initialize()
		await queue.enqueue(makeOp('op-1', 1))
		await queue.enqueue(makeOp('op-2', 2))
		await queue.replace(['op-1', 'op-2'], [makeOp('op-1', 1), makeOp('op-2b', 2)])
		expect(queue.getAll().map((op) => op.id)).toEqual(['op-1', 'op-2b'])
		expect((await storage.load()).map((op) => op.id).sort()).toEqual(['op-1', 'op-2b'])
	})
})
