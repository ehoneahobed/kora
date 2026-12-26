import { HybridLogicalClock, MAX_LOGICAL, quoteIdent } from '@korajs/core'
import type { HLCTimestamp, Operation, SchemaDefinition } from '@korajs/core'
import { parseFieldVersions, serializeFieldVersions } from '../lww/field-versions'
import { serializeRowVersion } from '../lww/row-version'
import { buildInsertQuery } from '../query/sql-builder'
import { deserializeOperationWithCollection, serializeOperation } from '../serialization/serializer'
import type { OperationRow, RawCollectionRow, StorageAdapter, Transaction } from '../types'
import { rehashOperation } from './rehash-operation'

/**
 * Result of re-stamping unsynced operations after a clock correction.
 */
export interface ClockRebaseResult {
	/** The rewritten operations, in causal order (original HLC total order preserved). */
	operations: Operation[]
	/** Maps each old (pre-rebase) operation id to its new content-addressed id. */
	idMapping: Record<string, string>
	/** Number of operations that were re-stamped. */
	rebasedCount: number
	/** Highest timestamp assigned during the rebase, or null when nothing was rebased. */
	newMaxTimestamp: HLCTimestamp | null
}

/**
 * How far ahead of its own clock a sync server accepts an operation. An operation stamped
 * later than this was never stored by it, whatever this device remembers of sending it.
 */
export const SERVER_FUTURE_TOLERANCE_MS = 60_000

/**
 * The serialized logical counter is zero-padded to 5 digits; a logical value
 * needing more digits would break the lexicographic ordering of the stored
 * timestamp / `_version` columns. Overflow spills into wallTime instead.
 * Derived from the clock's own cap so the two can never drift apart.
 */
const LOGICAL_COUNTER_LIMIT = MAX_LOGICAL + 1

function emptyResult(): ClockRebaseResult {
	return { operations: [], idMapping: {}, rebasedCount: 0, newMaxTimestamp: null }
}

/**
 * Re-stamp unsynced (never server-acknowledged) operations after a fast device
 * clock was corrected, so sync can resume immediately instead of waiting for
 * real time to catch up with the future timestamps.
 *
 * This is safe for exactly the same reason rewriting unpushed git commits is
 * safe: unacknowledged operations have never been shared, so no other replica
 * can hold a reference to their old ids or timestamps. Acknowledged operations
 * are immutable forever and are never touched here.
 *
 * The relative order of the rebased operations is preserved: they are sorted by
 * their original HLC total order and assigned consecutive logical counters on a
 * single new wall time, chosen to sort after every non-rebased operation in the
 * log (and after corrected "now"). An operation another one names as a cause always comes
 * first, also when a slow clock once stamped the two the other way round.
 *
 * With `options.nodeId`, every operation of that node stamped further ahead than a server
 * accepts is re-stamped too, named or not: it cannot have been stored, and left as it is it
 * would hold this device's clock in the future.
 */
export async function rebaseUnsyncedOperationsInLog(
	adapter: StorageAdapter,
	schema: SchemaDefinition,
	unsyncedOpIds: string[],
	correctedNowMs: number,
	options: {
		/** The store's own node: its far-future operations are re-stamped as well. */
		nodeId?: string
		/**
		 * Runs last in the rewrite's transaction, with the rewritten operations: what must be
		 * durable with the rewrite (re-folding their records) commits with it.
		 */
		inTransaction?: (
			tx: Transaction,
			operations: readonly Operation[],
			rewrite: {
				idMapping: Record<string, string>
				newMaxTimestamp: HLCTimestamp | null
				/** The newest stamp a write must now sort after, or null when the log is empty. */
				newestStamp: HLCTimestamp | null
			},
		) => Promise<void>
	} = {},
): Promise<ClockRebaseResult> {
	if (unsyncedOpIds.length === 0 && options.nodeId === undefined) {
		return emptyResult()
	}
	let result: ClockRebaseResult = emptyResult()
	await adapter.transaction(async (tx) => {
		const rebaseIds = new Set(unsyncedOpIds)

		// Read phase, inside the transaction (no local write lands between it and the rewrite).
		// A single full scan per collection serves two purposes at once:
		// locating the rebased rows and finding the max timestamp of everything else.
		// This avoids SQL IN-list size limits and keeps the logic trivially correct
		// (correctness over performance; the op log is compacted periodically anyway).
		const rebased: Operation[] = []
		// Serialized HLC strings sort lexicographically in the same order as
		// HybridLogicalClock.compare, so a plain string max is a timestamp max.
		let maxOtherSerializedTs: string | null = null
		// Rows beyond this are pending writes of another local node (a closed tab, a user who
		// is not signed in): re-stamped when that node syncs. Sorting after them would keep
		// this node's operations in the future as well, and refused with them.
		const horizon = correctedNowMs + SERVER_FUTURE_TOLERANCE_MS
		const isAhead = (stamp: string): boolean =>
			HybridLogicalClock.deserialize(stamp).wallTime > horizon

		for (const collectionName of Object.keys(schema.collections)) {
			const rows = await tx.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collectionName}`)}`,
			)
			for (const row of rows) {
				const ahead = isAhead(row.timestamp)
				if (rebaseIds.has(row.id) || (ahead && row.node_id === options.nodeId)) {
					rebased.push(deserializeOperationWithCollection(row, collectionName))
				} else if (
					!ahead &&
					(maxOtherSerializedTs === null || row.timestamp > maxOtherSerializedTs)
				) {
					maxOtherSerializedTs = row.timestamp
				}
			}
		}

		const maxOther =
			maxOtherSerializedTs === null ? null : HybridLogicalClock.deserialize(maxOtherSerializedTs)
		if (rebased.length === 0) {
			await options.inTransaction?.(tx, [], {
				idMapping: {},
				newMaxTimestamp: null,
				newestStamp: maxOther,
			})
			return
		}

		// The new wall time must sort after both corrected real time and every
		// operation that stays in the log, or the rebased ops could lose LWW
		// conflicts they previously won locally (silent data reordering).
		const maxOtherWallTime = maxOther?.wallTime ?? Number.NEGATIVE_INFINITY
		const baseWallTime = Math.max(correctedNowMs, maxOtherWallTime + 1)

		// Preserve the ORIGINAL total order so causal relationships (dep before
		// dependent) survive the re-stamp.
		const ordered = causesFirst(
			rebased.sort((a, b) => HybridLogicalClock.compare(a.timestamp, b.timestamp)),
		)

		const newTimestamps: HLCTimestamp[] = ordered.map((op, i) => ({
			// Spill into wallTime past the 5-digit logical serialization limit so the
			// serialized order stays correct even for enormous offline queues.
			wallTime: baseWallTime + Math.floor(i / LOGICAL_COUNTER_LIMIT),
			logical: i % LOGICAL_COUNTER_LIMIT,
			nodeId: op.nodeId,
		}))

		// Recompute content-addressed ids in the original (causal) order. A version-2 id
		// (protocol v2, CORE-1) covers causalDeps, so each dependency's new id must be known
		// before its dependents are hashed: deps among the rebased set are remapped first.
		// Deps on non-rebased (already acknowledged or foreign) operations keep their ids.
		// Each operation keeps its own hash version: a version-1 operation (written before
		// beta.13) is re-hashed with version 1. The deserialized `data` has the embedded
		// metadata keys already stripped, matching exactly what the creation path hashed.
		const idMapping: Record<string, string> = {}
		const newOperations: Operation[] = []
		for (let i = 0; i < ordered.length; i++) {
			const op = ordered[i]
			const ts = newTimestamps[i]
			if (!op || !ts) {
				continue
			}
			const causalDeps = op.causalDeps.map((dep) => idMapping[dep] ?? dep)
			const newId = await rehashOperation({ ...op, timestamp: ts, causalDeps })
			idMapping[op.id] = newId
			newOperations.push({ ...op, id: newId, timestamp: ts, causalDeps })
		}

		// Write phase, in the same transaction: a crash can never leave the log with a mix of
		// old and new stamps (which would corrupt causal deps).
		for (let i = 0; i < ordered.length; i++) {
			const oldOp = ordered[i]
			const newOp = newOperations[i]
			if (!oldOp || !newOp) {
				continue
			}
			const opsTable = `_kora_ops_${oldOp.collection}`
			await tx.execute(`DELETE FROM ${quoteIdent(opsTable)} WHERE id = ?`, [oldOp.id])
			const opInsert = buildInsertQuery(
				opsTable,
				serializeOperation(newOp) as unknown as Record<string, unknown>,
			)
			await tx.execute(opInsert.sql, opInsert.params)

			// Only touch materialized rows whose current version stamp came from
			// this exact operation — a row last written by a different (newer,
			// non-rebased) op must keep its version, or LWW guards would lie.
			const oldVersion = serializeRowVersion(oldOp.timestamp)
			const newVersion = serializeRowVersion(newOp.timestamp)
			await tx.execute(
				`UPDATE ${quoteIdent(oldOp.collection)} SET _version = ?, _updated_at = ? WHERE id = ? AND _version = ?`,
				[newVersion, newOp.timestamp.wallTime, oldOp.recordId, oldVersion],
			)

			// Per-field versions stamped by this operation carry the same old (pre-
			// rebase) version string, so re-stamp them too — otherwise field-level
			// LWW would keep comparing against the uncorrected timestamp forever.
			const rows = await tx.query<RawCollectionRow>(
				`SELECT _field_versions FROM ${quoteIdent(oldOp.collection)} WHERE id = ?`,
				[oldOp.recordId],
			)
			const fieldVersions = parseFieldVersions(rows[0]?._field_versions)
			let changed = false
			for (const [field, version] of Object.entries(fieldVersions)) {
				if (version === oldVersion) {
					fieldVersions[field] = newVersion
					changed = true
				}
			}
			if (changed) {
				await tx.execute(
					`UPDATE ${quoteIdent(oldOp.collection)} SET _field_versions = ? WHERE id = ?`,
					[serializeFieldVersions(fieldVersions), oldOp.recordId],
				)
			}

			// The insert op also stamped `_created_at` (the developer-visible
			// `createdAt`). Replicas materialize it from the rebased op's corrected
			// wallTime, so the originating device must re-stamp its own row too or
			// `createdAt` diverges forever after a clock rebase. Match on the old
			// (pre-rebase) created time so only rows this op created are touched.
			if (oldOp.type === 'insert') {
				await tx.execute(
					`UPDATE ${quoteIdent(oldOp.collection)} SET _created_at = ? WHERE id = ? AND _created_at = ?`,
					[newOp.timestamp.wallTime, oldOp.recordId, oldOp.timestamp.wallTime],
				)
			}
		}
		// sequenceNumbers are intentionally unchanged, so `_kora_version_vector`
		// needs no update: the version vector tracks sequences, not timestamps.
		const newMaxTimestamp = newTimestamps[newTimestamps.length - 1] ?? null
		await options.inTransaction?.(tx, newOperations, {
			idMapping,
			newMaxTimestamp,
			// Later than every other row by construction (see baseWallTime).
			newestStamp: newMaxTimestamp,
		})

		result = {
			operations: newOperations,
			idMapping,
			rebasedCount: newOperations.length,
			newMaxTimestamp,
		}
	})
	return result
}

/** The operations in the given order, moved only where one names a later one as its cause. */
function causesFirst(operations: readonly Operation[]): Operation[] {
	const byId = new Map(operations.map((op) => [op.id, op]))
	const placed = new Set<string>()
	const ordered: Operation[] = []
	for (const first of operations) {
		// Depth first with an explicit stack: an offline queue can be one chain of thousands.
		const stack = [first]
		while (stack.length > 0) {
			const op = stack[stack.length - 1] as Operation
			if (placed.has(op.id)) {
				stack.pop()
				continue
			}
			const cause = op.causalDeps
				.map((dep) => byId.get(dep))
				.find((dep) => dep !== undefined && !placed.has(dep.id))
			if (cause !== undefined) {
				stack.push(cause)
				continue
			}
			placed.add(op.id)
			ordered.push(op)
			stack.pop()
		}
	}
	return ordered
}
