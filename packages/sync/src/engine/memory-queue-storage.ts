import type { Operation } from '@korajs/core'
import type { QueueStorage } from '../types'

/**
 * In-memory QueueStorage implementation for testing.
 * Operations are lost on process restart — production should use
 * IndexedDB or OPFS-backed storage.
 */
export class MemoryQueueStorage implements QueueStorage {
	private operations: Map<string, Operation> = new Map()
	private readonly sent = new Set<string>()
	private readonly epochs = new Map<string, string>()

	async load(): Promise<Operation[]> {
		return [...this.operations.values()]
	}

	async enqueue(op: Operation): Promise<void> {
		this.operations.set(op.id, op)
	}

	async dequeue(ids: string[]): Promise<void> {
		for (const id of ids) {
			this.operations.delete(id)
			this.sent.delete(id)
			this.epochs.delete(id)
		}
	}

	async markSent(ops: Operation[], epochs?: ReadonlyMap<string, string>): Promise<void> {
		for (const { id } of ops) {
			if (!this.operations.has(id)) continue
			this.sent.add(id)
			const epoch = epochs?.get(id)
			if (epoch !== undefined) this.epochs.set(id, epoch)
		}
	}

	async loadSentIds(): Promise<string[]> {
		return [...this.sent]
	}

	async loadSentEpochs(): Promise<ReadonlyMap<string, string>> {
		return new Map(this.epochs)
	}

	async count(): Promise<number> {
		return this.operations.size
	}
}
