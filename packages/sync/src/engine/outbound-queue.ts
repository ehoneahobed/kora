import type { Operation } from '@korajs/core'
import { HybridLogicalClock } from '@korajs/core'
import { topologicalSort } from '@korajs/core/internal'
import type { QueueStorage } from '../types'

/**
 * A batch of operations taken from the queue for sending.
 */
export interface OutboundBatch {
	/** Unique identifier for this batch */
	batchId: string
	/** Operations in this batch, in causal order */
	operations: Operation[]
}

/**
 * Outbound operation queue with pluggable persistence.
 * Manages operations waiting to be sent to the sync server.
 *
 * Operations are deduplicated by ID (content-addressed) and maintained
 * in causal order via topological sort.
 */
export class OutboundQueue {
	private queue: Operation[] = []
	private readonly seen: Set<string> = new Set()
	/**
	 * Ids that queued operations name as causal dependencies. An operation one of them is
	 * waiting for goes before it, so it cannot simply be appended. Only grows while the queue
	 * holds operations (a stale entry only costs a full sort); cleared when it empties.
	 */
	private readonly awaited: Set<string> = new Set()
	/**
	 * The latest HLC timestamp of a queued operation (a higher stale value only makes `append`
	 * fall back to a full sort). Null when nothing is queued.
	 */
	private latest: Operation['timestamp'] | null = null
	private readonly inFlight: Map<string, Operation[]> = new Map()
	/**
	 * Ids of queued operations that were put on the wire at least once. Such an op may
	 * already be stored on the server (its ack can be lost), so a clock rebase must never
	 * re-stamp it (W3 step 4). Persisted through the storage when it supports it.
	 */
	private readonly sent: Set<string> = new Set()
	/**
	 * By operation id, the history epoch the server named when the operation was first sent
	 * (`HistoryEpochRecord.epoch`). An operation sent before any epoch was named has none.
	 */
	private readonly sentIn: Map<string, string> = new Map()
	private nextBatchId = 0
	private initialized = false

	constructor(private readonly storage: QueueStorage) {}

	/**
	 * Load persisted operations from storage.
	 * Must be called before using the queue.
	 */
	async initialize(): Promise<void> {
		const stored = await this.storage.load()
		for (const op of stored) {
			if (!this.seen.has(op.id)) {
				this.seen.add(op.id)
				this.queue.push(op)
			}
		}
		// Ensure causal order
		this.resort()
		if (this.storage.loadSentIds) {
			for (const id of await this.storage.loadSentIds()) {
				if (this.seen.has(id)) this.sent.add(id)
			}
		}
		for (const [id, epoch] of (await this.storage.loadSentEpochs?.()) ?? []) {
			if (this.seen.has(id)) this.sentIn.set(id, epoch)
		}
		this.initialized = true
	}

	/**
	 * Add an operation to the outbound queue.
	 * Deduplicates by operation ID. Persists to storage.
	 */
	async enqueue(op: Operation): Promise<void> {
		if (this.seen.has(op.id)) return

		this.seen.add(op.id)
		const appended = this.append(op)
		await this.storage.enqueue(op)

		// Re-sort only when appending would not give the causal order.
		if (!appended) this.resort()
	}

	/**
	 * Put `op` at the end when that is exactly where a full sort would place it: it sorts
	 * after the current last operation (HLC), and no queued operation depends on it (a child
	 * that arrived before its parent). Its own queued dependencies are already ahead of it.
	 * A fresh local write always qualifies, so queueing a backlog costs O(n), not O(n² log n).
	 *
	 * @returns Whether it was appended (otherwise it is queued and the caller re-sorts)
	 */
	private append(op: Operation): boolean {
		// The queue's latest timestamp, not its last entry's: a causal order can put a later
		// operation before an earlier one that waited for its dependencies.
		const latest = this.latest
		const fits =
			!this.awaited.has(op.id) &&
			(latest === null || HybridLogicalClock.compare(latest, op.timestamp) < 0)
		this.queue.push(op)
		if (latest === null || HybridLogicalClock.compare(latest, op.timestamp) < 0) {
			this.latest = op.timestamp
		}
		for (const dep of op.causalDeps) this.awaited.add(dep)
		return fits
	}

	/** Sort the whole queue causally, and record what its operations wait for. */
	private resort(): void {
		if (this.queue.length > 1) this.queue = topologicalSort(this.queue)
		this.awaited.clear()
		this.latest = null
		for (const queued of this.queue) {
			for (const dep of queued.causalDeps) this.awaited.add(dep)
			if (this.latest === null || HybridLogicalClock.compare(this.latest, queued.timestamp) < 0) {
				this.latest = queued.timestamp
			}
		}
	}

	/**
	 * Add several operations at once: deduplicated by id, persisted, and causally
	 * re-sorted once (rather than once per operation).
	 */
	async enqueueMany(ops: Operation[]): Promise<void> {
		let sorted = true
		for (const op of ops) {
			if (this.seen.has(op.id)) continue
			this.seen.add(op.id)
			if (!this.append(op)) sorted = false
			await this.storage.enqueue(op)
		}
		if (!sorted) this.resort()
	}

	/**
	 * Take a batch of operations from the front of the queue.
	 * Moves them to in-flight status. Returns null if queue is empty.
	 *
	 * @param batchSize - Maximum number of operations in the batch
	 * @param accept - Only operations it accepts are taken (in queue order); the others
	 *   stay queued. The engine passes "authored under this session's node id": a session
	 *   may only upload its own node's operations (RT-38, RT-40).
	 */
	takeBatch(batchSize: number, accept?: (op: Operation) => boolean): OutboundBatch | null {
		if (this.queue.length === 0) return null

		let ops: Operation[]
		if (accept) {
			ops = []
			const kept: Operation[] = []
			for (const op of this.queue) {
				if (ops.length < batchSize && accept(op)) ops.push(op)
				else kept.push(op)
			}
			if (ops.length === 0) return null
			this.queue = kept
		} else {
			ops = this.queue.splice(0, batchSize)
		}
		// Nothing queued waits for anything: appending is safe again.
		if (this.queue.length === 0) {
			this.awaited.clear()
			this.latest = null
		}
		const batchId = `batch-${this.nextBatchId++}`
		this.inFlight.set(batchId, ops)

		return { batchId, operations: ops }
	}

	/** Whether any queued (not in-flight) operation satisfies `accept`. */
	hasOperationsMatching(accept: (op: Operation) => boolean): boolean {
		return this.queue.some(accept)
	}

	/** Number of queued (not in-flight) operations that satisfy `accept`. */
	countMatching(accept: (op: Operation) => boolean): number {
		let count = 0
		for (const op of this.queue) if (accept(op)) count++
		return count
	}

	/**
	 * Acknowledge a batch, removing its operations permanently.
	 */
	async acknowledge(batchId: string): Promise<void> {
		const ops = this.inFlight.get(batchId)
		if (!ops) return

		this.inFlight.delete(batchId)
		const ids = ops.map((op) => op.id)
		// Release the ids (SYNC-6): the seen set must only hold ops still owned by the
		// queue, or it grows forever and an acked op could never be re-enqueued (for
		// example when a restored server needs it again).
		for (const id of ids) {
			this.seen.delete(id)
			this.forgetSent(id)
		}
		await this.storage.dequeue(ids)
	}

	/**
	 * Acknowledge only operations in an in-flight batch whose local sequence number is
	 * covered by the server's ack. Any later operations return to the front of the
	 * queue for retry. This is required when the server accepts a prefix but rejects a
	 * later operation retriably (for example a stale-scope push after auth changed).
	 */
	async acknowledgeThrough(
		batchId: string,
		lastSequenceNumber: number,
	): Promise<{ acknowledged: Operation[]; returned: Operation[] }> {
		const ops = this.inFlight.get(batchId)
		if (!ops) return { acknowledged: [], returned: [] }

		this.inFlight.delete(batchId)
		const acknowledged = ops.filter((op) => op.sequenceNumber <= lastSequenceNumber)
		const retry = ops.filter((op) => op.sequenceNumber > lastSequenceNumber)

		if (retry.length > 0) {
			this.queue.unshift(...retry)
			this.resort()
		}

		if (acknowledged.length > 0) {
			const ids = acknowledged.map((op) => op.id)
			for (const id of ids) {
				this.seen.delete(id)
				this.forgetSent(id)
			}
			await this.storage.dequeue(ids)
		}
		return { acknowledged, returned: retry }
	}

	/**
	 * Record that a taken batch was put on the wire. Its operations may now be stored on
	 * the server even if no ack ever arrives, so they are excluded from clock rebases.
	 *
	 * @param epoch - The history epoch of the server they go to. The first one is kept
	 */
	async markSent(batchId: string, epoch?: string): Promise<void> {
		const ops = this.inFlight.get(batchId)
		if (!ops) return
		const fresh = ops.filter((op) => !this.sent.has(op.id))
		if (fresh.length === 0) return
		for (const op of fresh) {
			this.sent.add(op.id)
			if (epoch !== undefined && !this.sentIn.has(op.id)) this.sentIn.set(op.id, epoch)
		}
		await this.storage.markSent?.(fresh, this.sentIn)
	}

	/** Whether this queued operation was ever put on the wire. */
	wasSent(opId: string): boolean {
		return this.sent.has(opId)
	}

	/**
	 * Whether this queued operation was sent to a server with another history than `epoch`, so
	 * that one may have stored it and passed it on. True as well when it was sent and nobody
	 * noted to which (before the server named an epoch, or by an earlier release).
	 */
	wasSentBefore(opId: string, epoch: string): boolean {
		const first = this.sentIn.get(opId)
		return first === undefined ? this.sent.has(opId) : first !== epoch
	}

	private forgetSent(opId: string): void {
		this.sent.delete(opId)
		this.sentIn.delete(opId)
	}

	/**
	 * Forget the sent flag of operations the server explicitly refused without storing
	 * (for example a batch refused with INVALID_TIMESTAMP), so a clock rebase may re-stamp
	 * them. In memory only: after a restart they are conservatively treated as sent. The epoch
	 * they were first sent in stays: only the server that refused them surely lacks them.
	 */
	clearSent(opIds: string[]): void {
		for (const id of opIds) this.sent.delete(id)
	}

	/** Whether the queue owns this operation (queued or in flight). */
	has(opId: string): boolean {
		return this.seen.has(opId)
	}

	/** Every operation currently in flight, across batches. */
	getInFlight(): Operation[] {
		return [...this.inFlight.values()].flat()
	}

	/**
	 * Replace some queued (not in-flight) operations by rewritten ones, for example after
	 * a clock rebase re-stamped never-sent operations under new content-addressed ids.
	 * Operations not named in `oldIds` are untouched, and so is one that is among `newOps`
	 * under the same id: it is still to be sent.
	 */
	async replace(oldIds: string[], newOps: Operation[]): Promise<void> {
		// Stored first, new before old: when a step fails, the operations still count as pending
		// here, and what is left behind is an entry too many rather than one too few.
		const added = newOps.filter((op) => !this.seen.has(op.id))
		for (const op of added) await this.storage.enqueue(op)
		const remove = new Set(oldIds)
		for (const op of newOps) remove.delete(op.id)
		if (remove.size > 0) await this.storage.dequeue([...remove])
		this.queue = this.queue.filter((op) => !remove.has(op.id))
		for (const id of remove) {
			this.seen.delete(id)
			this.forgetSent(id)
		}
		for (const op of added) {
			if (this.seen.has(op.id)) continue
			this.seen.add(op.id)
			this.queue.push(op)
		}
		this.resort()
	}

	/**
	 * Return a failed batch to the front of the queue for retry.
	 * Prepends the operations to maintain priority.
	 */
	returnBatch(batchId: string): void {
		const ops = this.inFlight.get(batchId)
		if (!ops) return

		this.inFlight.delete(batchId)
		// Prepend returned ops, then re-sort for causal order
		this.queue.unshift(...ops)
		this.resort()
	}

	/**
	 * Number of operations waiting in the queue (not counting in-flight).
	 */
	get size(): number {
		return this.queue.length
	}

	/**
	 * Total operations including in-flight.
	 */
	get totalPending(): number {
		let inFlightCount = 0
		for (const ops of this.inFlight.values()) {
			inFlightCount += ops.length
		}
		return this.queue.length + inFlightCount
	}

	/**
	 * Whether the queue has any operations to send.
	 */
	get hasOperations(): boolean {
		return this.queue.length > 0
	}

	/**
	 * Peek at the first `count` operations without removing them.
	 */
	peek(count: number): Operation[] {
		return this.queue.slice(0, count)
	}

	/**
	 * All queued operations (not counting in-flight), in causal order.
	 */
	getAll(): Operation[] {
		return [...this.queue]
	}

	/**
	 * Atomically replace the entire queue with a new set of operations.
	 *
	 * Used after a timestamp rebase rewrote the queued operations under new
	 * content-addressed ids: the old entries must vanish from memory AND from
	 * persistent storage in one step, or a page refresh could resurrect
	 * stale-stamped ops the server would reject. Resets the seen set to exactly
	 * the new ids so the rewritten ops are not treated as duplicates.
	 */
	async replaceAll(ops: Operation[]): Promise<void> {
		const removeIds: string[] = this.queue.map((op) => op.id)
		for (const batch of this.inFlight.values()) {
			for (const op of batch) {
				removeIds.push(op.id)
			}
		}
		this.inFlight.clear()

		this.queue = [...ops]
		this.resort()
		this.seen.clear()
		this.sent.clear()
		this.sentIn.clear()
		for (const op of this.queue) {
			this.seen.add(op.id)
		}

		if (removeIds.length > 0) {
			await this.storage.dequeue(removeIds)
		}
		for (const op of this.queue) {
			await this.storage.enqueue(op)
		}
	}

	/**
	 * Whether initialize() has been called.
	 */
	get isInitialized(): boolean {
		return this.initialized
	}

	/**
	 * Remove a single operation the server permanently rejected — from the queue,
	 * from any in-flight batch, and from durable storage — so a later batch ack or
	 * a reconnect `returnBatch` can never resend or resurrect it. Returns the
	 * removed operation so the caller can record it in a durable rejected store,
	 * or null if it was not present (already acknowledged and removed).
	 */
	async reject(opId: string): Promise<Operation | null> {
		let removed: Operation | null = null

		// Common case: the op was just sent and sits in an in-flight batch.
		for (const [batchId, ops] of this.inFlight) {
			const idx = ops.findIndex((op) => op.id === opId)
			if (idx !== -1) {
				removed = ops[idx] ?? null
				ops.splice(idx, 1)
				if (ops.length === 0) {
					this.inFlight.delete(batchId)
				}
				break
			}
		}

		// Otherwise it may still be queued (not yet sent).
		if (!removed) {
			const idx = this.queue.findIndex((op) => op.id === opId)
			if (idx !== -1) {
				removed = this.queue[idx] ?? null
				this.queue.splice(idx, 1)
			}
		}

		this.seen.delete(opId)
		this.forgetSent(opId)
		await this.storage.dequeue([opId])
		return removed
	}

	/** Remove every pending/in-flight operation for a record so authorization loss cannot upload it. */
	async rejectRecord(collection: string, recordId: string): Promise<Operation[]> {
		// An operation already put on the wire may be stored by the server whatever this
		// device decides now: it stays in flight and its ack (stored) or rejection
		// resolves it. Quarantining it here would exclude from this device's fold a write
		// every other replica folds (merge breakage found in Phase 3: RT-27 retract case).
		const matching = [...this.queue, ...[...this.inFlight.values()].flat()].filter(
			(op) => op.collection === collection && op.recordId === recordId && !this.sent.has(op.id),
		)
		const removed: Operation[] = []
		for (const operation of matching) {
			const rejected = await this.reject(operation.id)
			if (rejected) removed.push(rejected)
		}
		return removed
	}

	/**
	 * Remove operations by id from queue and persistent storage.
	 * Used when ops were already sent during handshake delta exchange.
	 */
	async removeByIds(ids: string[]): Promise<void> {
		if (ids.length === 0) return
		const idSet = new Set(ids)
		this.queue = this.queue.filter((op) => !idSet.has(op.id))
		for (const id of ids) {
			this.seen.delete(id)
			this.forgetSent(id)
		}
		await this.storage.dequeue(ids)
	}
}
