import type {
	CausalTracker,
	HLCTimestamp,
	HybridLogicalClock,
	Operation,
	SchemaDefinition,
	SecretKeyProvider,
} from '@korajs/core'
import { KoraError } from '@korajs/core'
import type { RecordFolder } from '../fold/record-folder'
import type { RelationEnforcer } from '../relations/relation-enforcer'
import { CLOCK_MARK_SUBQUERY, parseStamp, raiseClockMark } from '../store/clock-floor'
import { CLOCK_PENDING_TABLE, type DeviceTime, noteTimedThrough } from '../store/device-time'
import { WriteBehindTransaction } from '../transaction/write-behind'
import type { Transaction } from '../types'

/**
 * Called inside the write transaction for every local delete, after the delete
 * operation is built and before referential side effects run. Lets the unified
 * apply pipeline run its referential checks (and emit their traces) against the
 * rows the transaction sees. Throwing aborts the whole write.
 */
export type LocalDeleteHook = (operation: Operation, tx: Transaction) => Promise<void>

/**
 * Everything the single local write path needs to build and persist an
 * operation inside a storage transaction. One environment serves single-record
 * writes, `app.transaction` commits and referential cascades, so every local
 * operation is built the same way (W6).
 */
export interface WriteEnv {
	readonly schema: SchemaDefinition
	readonly clock: HybridLogicalClock
	/**
	 * `clock` runs right after another operation instead of with this device's time (the side
	 * effects of a remote delete): its stamps must equal the ones every other replica gives
	 * the same writes, so nothing this device has seen may move it.
	 */
	readonly clockFollowsParent?: boolean
	readonly nodeId: string
	readonly relationEnforcer: RelationEnforcer | null
	readonly secretKeyProvider?: SecretKeyProvider
	/** Shared by every operation of an `app.transaction` / `app.mutation` commit. */
	readonly transactionId?: string
	/** Human-readable mutation name propagated to every operation (DevTools). */
	readonly mutationName?: string
	/** See {@link LocalDeleteHook}. */
	readonly beforeLocalDelete?: LocalDeleteHook
	/**
	 * The W7 record fold. When set, a local write appends its operation and then
	 * merges it into the record's fold state, which re-materializes the row (the
	 * same path remote operations take). Absent only while a pre-W7 database is migrated, before its
	 * re-materialization, and in the store tests that build such a database: the row is
	 * then written directly, as in beta.12.
	 */
	readonly fold?: RecordFolder
	/**
	 * Largest operation a local write may produce (RT-86), the server's
	 * `maxOperationBytes`. Default `DEFAULT_MAX_OPERATION_BYTES` (256 KiB).
	 */
	readonly maxOperationBytes?: number
	/**
	 * Throws when local writes are not allowed right now: the store's pinned node
	 * belongs to another user than the one signed in (F9). Called before every local
	 * operation is built.
	 */
	readonly assertLocalWriteAllowed?: () => void
	/**
	 * The signed-in user's id, or null when the app does not know it yet. Fills fields
	 * declared `t.string().stamp('userId')` on insert.
	 */
	readonly signedInUser?: () => string | null
}

/**
 * Causal bookkeeping for the operations built inside ONE storage transaction.
 *
 * Dependencies are computed from the committed causal heads (the shared
 * {@link CausalTracker}) overlaid with the operations already built in this
 * transaction. Heads are published to the shared tracker only after the
 * transaction commits, so a rolled-back write never leaves a dependency on an
 * operation that does not exist.
 */
export class CausalScope {
	private readonly lastByCollection = new Map<string, string>()
	private lastInScope: string | null = null
	private readonly recorded: Array<{ collection: string; id: string }> = []

	constructor(
		private readonly tracker: CausalTracker | null,
		/** When true, every operation also depends on the previous one in this scope. */
		private readonly chainOperations: boolean,
	) {}

	/**
	 * Direct causal parents for the next operation in `collection`.
	 *
	 * @param collection - Collection of the operation being built
	 * @param extra - Explicit parents (e.g. the delete that caused a cascade)
	 */
	depsFor(collection: string, extra: readonly string[] = []): string[] {
		const deps: string[] = []
		const add = (id: string | undefined | null): void => {
			if (id && !deps.includes(id)) deps.push(id)
		}
		for (const id of extra) add(id)
		const local = this.lastByCollection.get(collection)
		if (local !== undefined) {
			add(local)
		} else {
			for (const id of this.tracker?.nextCausalDeps(collection, false) ?? []) add(id)
		}
		if (this.chainOperations) add(this.lastInScope)
		return deps
	}

	/** Record an operation built in this scope. */
	record(collection: string, operationId: string): void {
		this.lastByCollection.set(collection, operationId)
		this.lastInScope = operationId
		this.recorded.push({ collection, id: operationId })
	}

	/** Publish this scope's heads to the shared tracker. Call only after commit. */
	publish(): void {
		for (const { collection, id } of this.recorded) {
			this.tracker?.afterOperation(collection, id, false)
		}
	}
}

/** Rows of five values each, below the 999 parameters old SQLite builds allow. */
const TIMES_PER_STATEMENT = 150

/**
 * The sequence-number block of ONE write transaction.
 *
 * The first number is reserved with one `UPSERT ... RETURNING` on
 * `_kora_version_vector`, inside the transaction; later numbers continue the block
 * in memory, and {@link SequenceBlock.close} persists the block's end with one
 * write before the transaction commits. Write transactions are serialized and no
 * code path allocates numbers outside one, so the block is contiguous and never
 * shared; the UNIQUE `(node_id, sequence_number)` index on every op table is the
 * backstop. A rollback discards the reservation with everything else.
 */
export class SequenceBlock {
	private last: number | null = null
	private persisted = 0
	private mark: HLCTimestamp | null = null
	private newest: HLCTimestamp | null = null
	private time: DeviceTime | null = null
	/** Rows of {@link CLOCK_PENDING_TABLE}, written together by {@link close}. */
	private readonly times: unknown[][] = []

	constructor(
		private readonly tx: Transaction,
		private readonly nodeId: string,
	) {}

	/** The next number of the block. */
	async take(): Promise<number> {
		if (this.last === null) {
			const rows = await this.tx.query<{ sequence_number: number; clock_mark: string | null }>(
				`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, 1)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = sequence_number + 1
     RETURNING sequence_number, ${CLOCK_MARK_SUBQUERY} AS clock_mark`,
				[this.nodeId],
			)
			const first = rows[0]?.sequence_number
			if (first === undefined) {
				throw new KoraError(
					`Failed to reserve a sequence number for node "${this.nodeId}"`,
					'SEQUENCE_RESERVATION_FAILED',
					{ nodeId: this.nodeId },
				)
			}
			this.last = first
			this.persisted = first
			this.mark = parseStamp(rows[0]?.clock_mark)
			return first
		}
		this.last += 1
		return this.last
	}

	/**
	 * The newest stamp the database had seen when the block was reserved: what another tab
	 * wrote is in it, so an operation stamped after it sorts after everything the database
	 * holds. Null before the first {@link take}, or when nothing was ever stamped.
	 */
	get clockMark(): HLCTimestamp | null {
		return this.mark
	}

	/** Record the stamp of an operation built in this block; {@link close} persists the last. */
	noteStamp(stamp: HLCTimestamp): void {
		this.newest = stamp
	}

	/**
	 * Record when the operation with this sequence number is made, unless this device's time is
	 * known to be right. Its stamp is corrected with it once a server tells the time.
	 *
	 * @param time - The device's time
	 * @param at - The reading the operation is made at
	 * @param after - The stamp of the value it replaces, serialized
	 */
	noteTime(time: DeviceTime, sequenceNumber: number, at: number, after: string | null): void {
		this.time = time
		const run = time.pendingRun()
		if (run !== null) this.times.push([this.nodeId, sequenceNumber, run, at, after])
	}

	/**
	 * Persist the end of the block and the clock mark. Must run inside the transaction,
	 * before commit.
	 */
	async close(): Promise<void> {
		if (this.newest !== null) {
			await raiseClockMark(this.tx, this.newest)
			this.newest = null
		}
		if (this.time !== null) {
			await this.time.save(this.tx, this.times.length > 0)
			if (this.last !== null) await noteTimedThrough(this.tx, this.nodeId, this.last)
			this.time = null
			while (this.times.length > 0) {
				const rows = this.times.splice(0, TIMES_PER_STATEMENT)
				await this.tx.execute(
					`INSERT OR REPLACE INTO ${CLOCK_PENDING_TABLE} (node_id, sequence_number, run, at, after) VALUES ${rows.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
					rows.flat(),
				)
			}
		}
		if (this.last === null || this.last === this.persisted) return
		await this.tx.execute(
			'UPDATE _kora_version_vector SET sequence_number = MAX(sequence_number, ?) WHERE node_id = ?',
			[this.last, this.nodeId],
		)
		this.persisted = this.last
	}
}

/**
 * The per-transaction state of a local write: the transaction handle, its
 * sequence block and its causal scope. Every operation built in one transaction
 * takes the next number of the same contiguous block.
 */
export interface WriteScope {
	readonly tx: Transaction
	/**
	 * The same transaction, unbuffered: `await execute(...)` means the statement ran.
	 * Handed to extension hooks (`beforeLocalDelete`) that may rely on that.
	 */
	readonly immediateTx: Transaction
	readonly sequence: SequenceBlock
	readonly causal: CausalScope
}

/**
 * Run `write` with a fresh {@link WriteScope} on `tx`, then close the sequence
 * block and send every buffered statement (still inside the transaction).
 *
 * The scope's `tx` buffers writes ({@link WriteBehindTransaction}): statements are
 * sent in issue order, in batches, before any read and before this function
 * returns, so the caller's commit always follows every statement of the write. A
 * failing statement rejects this function (or the read or full-buffer `execute`
 * that sent it) and the caller's storage transaction rolls back as before.
 */
export async function withWriteScope<T>(
	tx: Transaction,
	nodeId: string,
	causal: CausalScope,
	write: (scope: WriteScope) => Promise<T>,
): Promise<T> {
	const buffered = new WriteBehindTransaction(tx)
	const scope: WriteScope = {
		tx: buffered,
		immediateTx: buffered.immediate(),
		sequence: new SequenceBlock(buffered, nodeId),
		causal,
	}
	try {
		const result = await write(scope)
		await scope.sequence.close()
		await buffered.flush()
		return result
	} catch (error) {
		// Let a batch that is still on its way settle before the caller rolls back, so
		// ROLLBACK never overtakes a statement of this transaction.
		await buffered.settled()
		throw error
	}
}

/**
 * Whether a storage error means the device ran out of space: SQLite's
 * `SQLITE_FULL` ("database or disk is full") or a browser quota error from OPFS /
 * IndexedDB. The store maps these to a `store:quota-exceeded` event (STORE-15).
 */
export function isStorageFullError(error: unknown): boolean {
	if (error === null || typeof error !== 'object') return false
	const candidate = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
	if (candidate.name === 'QuotaExceededError') return true
	if (candidate.code === 'SQLITE_FULL' || candidate.code === 'QUOTA_EXCEEDED') return true
	const message = typeof candidate.message === 'string' ? candidate.message : ''
	if (/SQLITE_FULL|database or disk is full|quota ?exceeded/i.test(message)) return true
	return candidate.cause !== undefined && candidate.cause !== error
		? isStorageFullError(candidate.cause)
		: false
}

/**
 * Wait while a rewrite of operation ids holds local writes back (see `CausalTracker.hold`).
 * Call right before starting the storage transaction, with nothing awaited between: a rewrite
 * that starts after this resolves holds the next check, not this write.
 */
export async function waitForCausalHeads(tracker: CausalTracker | null): Promise<void> {
	while (tracker?.settling) await tracker.settling
}
