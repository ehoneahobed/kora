import { HybridLogicalClock, MAX_LOGICAL, quoteIdent } from '@korajs/core'
import type { HLCTimestamp, Operation, SchemaDefinition, VersionVector } from '@korajs/core'
import { parseFieldVersions, serializeFieldVersions } from '../lww/field-versions'
import { serializeRowVersion } from '../lww/row-version'
import { idChunks } from '../query/id-chunks'
import { deserializeOperationWithCollection, serializeOperation } from '../serialization/serializer'
import { parseStamp } from '../store/clock-floor'
import {
	CLOCK_NOISE_MS,
	CLOCK_PENDING_TABLE,
	CLOCK_RUNS_TABLE,
	LEGACY_CLOCK_RUN,
	saveMeasuredClock,
} from '../store/device-time'
import type { OperationRow, RawCollectionRow, StorageAdapter, Transaction } from '../types'
import { rehashOperation } from './rehash-operation'
import { loadOwnSharedThrough } from './sync-durability'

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
	/**
	 * The newest stamp beyond what the server accepts on an operation that must keep it, because
	 * other devices may hold it: the server takes it once its time gets there. Else null.
	 */
	waitsForStamp: number | null
}

/**
 * How far ahead of its own clock a sync server accepts an operation. An operation stamped
 * later than this was never stored by it, whatever this device remembers of sending it.
 */
export const SERVER_FUTURE_TOLERANCE_MS = 60_000

function emptyResult(): ClockRebaseResult {
	return {
		operations: [],
		idMapping: {},
		rebasedCount: 0,
		newMaxTimestamp: null,
		waitsForStamp: null,
	}
}

/** What the caller of `Store.rebaseUnsyncedOperations` knows of the server's state. */
export interface RebaseOptions {
	/** What the server holds, by node: those operations are never touched. */
	serverVector?: VersionVector
	/** Operations that were sent and may be stored although no acknowledgement came. */
	sentOpIds?: ReadonlySet<string>
	/** The latest wall time the server accepts. Default: `correctedNowMs` plus its tolerance. */
	acceptsThroughMs?: number
}

/** What the store knows that decides which operations are re-stamped, and to when. */
export interface RebaseContext extends RebaseOptions {
	/** Operations the caller knows the server never stored, beside the recorded ones. */
	unsyncedOpIds: readonly string[]
	/** The nodes whose operations may be re-stamped: this store's, and those no live tab holds. */
	nodeIds: readonly string[]
	/** The server's time now. */
	correctedNowMs: number
	/** Server time minus this device's wall clock, as just measured. */
	errorMs: number
	/** The server's time at the contact before this one, if there was one. */
	lastContactMs: number | null
	/** Runs of the clock that were measured, with how far off their times are. */
	shifts: ReadonlyMap<string, number>
	/**
	 * Runs last in the rewrite's transaction, with the rewritten operations: what must be
	 * durable with the rewrite (re-folding their records) commits with it.
	 */
	inTransaction?: (
		tx: Transaction,
		operations: readonly Operation[],
		idMapping: Record<string, string>,
	) => Promise<void>
}

/** An operation that may be re-stamped, with what is known of when it was made. */
interface Candidate {
	op: Operation
	/** The run of the clock it was made in; null when that was not recorded. */
	run: string | null
	/** When it was made, by the clock of that run. */
	at: number
	/** The record's newest stamp when it was made. */
	after: HLCTimestamp | null
}

/**
 * Bring the operations the server has not seen to the time they were really made at, now
 * that the server's clock tells how wrong this device's was.
 *
 * Each is moved by the error of the clock that stamped it, never to "now": a change made on
 * Monday keeps meaning Monday whatever day it is sent, so it neither beats a change another
 * device made on Tuesday nor reports a later `createdAt`. An operation whose time was right
 * is left alone.
 *
 * This is safe for the reason rewriting unpushed git commits is safe: an operation the server
 * never stored was never shared, so no replica holds its old id or stamp. Stored operations
 * are immutable and never touched.
 *
 * What holds whatever the clocks did: the operations keep the order they were made in on this
 * device, over all its local nodes (people who share it) and also after their causes and
 * after the value they replaced. The time itself is exact, to about a second, when the clock
 * was measured in the same run of the app ({@link DeviceTime}). A run that was closed
 * before it reached a server is judged by the measurement before it or the one after it (see
 * {@link shiftOfRun}); when the clock was changed in between and neither fits, its times lie
 * somewhere between the last contact and the run after it.
 */
export async function rebaseUnsyncedOperationsInLog(
	adapter: StorageAdapter,
	schema: SchemaDefinition,
	context: RebaseContext,
): Promise<ClockRebaseResult> {
	let result: ClockRebaseResult = emptyResult()
	await adapter.transaction(async (tx) => {
		const horizon = context.acceptsThroughMs ?? context.correctedNowMs + SERVER_FUTURE_TOLERANCE_MS
		// Read inside the transaction: no local write lands between it and the rewrite.
		const { found, sharedAhead } = await readCandidates(tx, schema, context, horizon)
		const candidates = causesFirst(found)
		const times = timesMadeAt(candidates, context, await readRuns(tx))
		const ordered = candidates.map((candidate) => candidate.op)
		const newTimestamps = await restamp(
			tx,
			schema,
			candidates,
			times,
			horizon,
			new Set(sharedAhead.map(HybridLogicalClock.serialize)),
		)

		// Recompute content-addressed ids in the original (causal) order. A version-2 id
		// (protocol v2, CORE-1) covers causalDeps, so each dependency's new id must be known
		// before its dependents are hashed: deps among the rebased set are remapped first.
		// Deps on non-rebased (already acknowledged or foreign) operations keep their ids.
		// Each operation keeps its own hash version: a version-1 operation (written before
		// beta.13) is re-hashed with version 1. The deserialized `data` has the embedded
		// metadata keys already stripped, matching exactly what the creation path hashed.
		const idMapping: Record<string, string> = {}
		const replaced: Array<[Operation, Operation]> = []
		for (let i = 0; i < ordered.length; i++) {
			const op = ordered[i]
			const ts = newTimestamps[i]
			if (!op || !ts) {
				continue
			}
			const causalDeps = op.causalDeps.map((dep) => idMapping[dep] ?? dep)
			// By value: the stamp worked out anew can be the one it has.
			if (
				HybridLogicalClock.compare(ts, op.timestamp) === 0 &&
				causalDeps.every((dep, j) => dep === op.causalDeps[j])
			) {
				continue
			}
			const newId = await rehashOperation({ ...op, timestamp: ts, causalDeps })
			idMapping[op.id] = newId
			replaced.push([op, { ...op, id: newId, timestamp: ts, causalDeps }])
		}
		const newOperations = replaced.map(([, next]) => next)

		// Write phase, in the same transaction: a crash can never leave the log with a mix of
		// old and new stamps (which would corrupt causal deps).
		const hasQueue = await queueHoldsAny(tx)
		for (const [oldOp, newOp] of replaced) {
			const opsTable = `_kora_ops_${oldOp.collection}`
			const row = serializeOperation(newOp)
			await tx.execute(
				`UPDATE ${quoteIdent(opsTable)} SET id = ?, timestamp = ?, causal_deps = ? WHERE id = ?`,
				[row.id, row.timestamp, row.causal_deps, oldOp.id],
			)
			// The outbound queue follows in the same transaction: an app that dies here never
			// comes back to a queue that names an operation the log no longer holds.
			if (hasQueue) {
				await tx.execute(
					'UPDATE OR REPLACE _kora_sync_queue SET id = ?, payload = ? WHERE id = ?',
					[newOp.id, JSON.stringify({ ...row, _collection: newOp.collection }), oldOp.id],
				)
			}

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
		// Their times are settled. What another live tab wrote stays for its own session.
		await forgetPending(tx, context.nodeIds)
		await saveMeasuredClock(tx, { error: context.errorMs, at: context.correctedNowMs })
		await context.inTransaction?.(tx, newOperations, idMapping)

		result = {
			operations: newOperations,
			idMapping,
			rebasedCount: newOperations.length,
			newMaxTimestamp: newOperations.reduce<HLCTimestamp | null>(
				(max, op) =>
					max === null || HybridLogicalClock.compare(op.timestamp, max) > 0 ? op.timestamp : max,
				null,
			),
			waitsForStamp: sharedAhead.reduce<number | null>(
				(latest, stamp) => Math.max(latest ?? 0, stamp.wallTime),
				null,
			),
		}
	})
	return result
}

/**
 * The operations that may be re-stamped, in the order they were made: every one whose time was
 * recorded, and any stamped beyond what the server accepts, which it therefore never stored.
 *
 * Never one that was acknowledged before, also when the server has lost it since (its database
 * was replaced by an older copy): other devices may hold it, and under a second id they would
 * apply it twice. Stamped beyond what the server accepts now, it waits until the server's time
 * gets there, and `sharedAhead` holds its stamp: what replaced it has to wait behind it.
 */
async function readCandidates(
	tx: Transaction,
	schema: SchemaDefinition,
	context: RebaseContext,
	horizon: number,
): Promise<{ found: Candidate[]; sharedAhead: HLCTimestamp[] }> {
	const nodes = context.nodeIds.map(() => '?').join(', ')
	const named = new Set(context.unsyncedOpIds)
	const found = new Map<string, Candidate>()
	const sharedThrough = new Map<string, number>()
	for (const nodeId of context.nodeIds) {
		sharedThrough.set(nodeId, await loadOwnSharedThrough(tx, nodeId))
	}
	const sharedAhead: HLCTimestamp[] = []
	const shared = (op: Operation): boolean =>
		op.sequenceNumber <= (sharedThrough.get(op.nodeId) ?? 0)
	const stored = (op: Operation): boolean =>
		!named.has(op.id) && op.sequenceNumber <= (context.serverVector?.get(op.nodeId) ?? 0)
	const pending = await tx.query<{ n: number }>(
		`SELECT EXISTS(SELECT 1 FROM ${CLOCK_PENDING_TABLE} WHERE node_id IN (${nodes})) AS n`,
		[...context.nodeIds],
	)
	const beyond = HybridLogicalClock.serialize({ wallTime: horizon + 1, logical: 0, nodeId: '' })
	for (const collection of Object.keys(schema.collections)) {
		const table = quoteIdent(`_kora_ops_${collection}`)
		if (Number(pending[0]?.n ?? 0) > 0) {
			const rows = await tx.query<
				OperationRow & { _run: string; _at: number; _after: string | null }
			>(
				`SELECT o.*, p.run AS _run, p.at AS _at, p.after AS _after FROM ${CLOCK_PENDING_TABLE} p
				 CROSS JOIN ${table} o ON o.node_id = p.node_id AND o.sequence_number = p.sequence_number
				 WHERE p.node_id IN (${nodes})`,
				[...context.nodeIds],
			)
			for (const row of rows) {
				const op = deserializeOperationWithCollection(row, collection)
				const sent = context.sentOpIds?.has(op.id) === true && op.timestamp.wallTime <= horizon
				// Of an older release's write even the queue does not tell that it was never sent.
				const legacy = row._run.startsWith(LEGACY_CLOCK_RUN)
				const held = op.sequenceNumber <= (context.serverVector?.get(op.nodeId) ?? 0)
				if (sent || shared(op) || (legacy ? held : stored(op))) continue
				found.set(op.id, { op, run: row._run, at: Number(row._at), after: parseStamp(row._after) })
			}
		}
		const ahead = await tx.query<OperationRow>(
			`SELECT * FROM ${table} WHERE timestamp >= ? AND node_id IN (${nodes})`,
			[beyond, ...context.nodeIds],
		)
		for (const row of ahead) {
			if (found.has(row.id)) continue
			const op = deserializeOperationWithCollection(row, collection)
			if (shared(op)) sharedAhead.push(op.timestamp)
			else if (!stored(op))
				found.set(op.id, { op, run: null, at: op.timestamp.wallTime, after: null })
		}
	}
	return { found: inOrderMade([...found.values()]), sharedAhead }
}

/**
 * By stamp: this release never stamps a write before one the device made earlier. An older one
 * did when the clock had been set back, so its writes also follow what their node numbered
 * before them.
 */
function inOrderMade(candidates: Candidate[]): Candidate[] {
	const newest = new Map<string, HLCTimestamp>()
	const place = new Map<Candidate, HLCTimestamp>()
	for (const candidate of [...candidates].sort(
		(a, b) => a.op.sequenceNumber - b.op.sequenceNumber,
	)) {
		const { nodeId, timestamp } = candidate.op
		const before = newest.get(nodeId)
		const later = !before || HybridLogicalClock.compare(timestamp, before) > 0
		if (later) newest.set(nodeId, timestamp)
		const behind = !later && candidate.run?.startsWith(LEGACY_CLOCK_RUN)
		place.set(candidate, behind && before ? before : timestamp)
	}
	const placeOf = (candidate: Candidate): HLCTimestamp =>
		place.get(candidate) ?? candidate.op.timestamp
	return candidates.sort(
		(a, b) =>
			HybridLogicalClock.compare(placeOf(a), placeOf(b)) ||
			a.op.sequenceNumber - b.op.sequenceNumber,
	)
}

interface RecordedRun {
	id: string
	error: number
	known: number
	/** When it began, by its own clock; null when an earlier release did not say. */
	began: number | null
}

async function readRuns(tx: Transaction): Promise<Map<string, RecordedRun>> {
	const rows = await tx.query<RecordedRun>(
		`SELECT id, error, known, began FROM ${CLOCK_RUNS_TABLE}`,
	)
	return new Map(rows.map((row) => [row.id, row]))
}

/** When each operation was really made, as well as that can be known. */
function timesMadeAt(
	candidates: readonly Candidate[],
	context: RebaseContext,
	recorded: ReadonlyMap<string, RecordedRun>,
): number[] {
	const now = context.correctedNowMs
	// A server clock that ran ahead then says nothing about what lies before now.
	const lastContact =
		context.lastContactMs !== null && context.lastContactMs <= now + CLOCK_NOISE_MS
			? context.lastContactMs
			: Number.NEGATIVE_INFINITY

	const spans = new Map<string, { from: number; to: number; first: number; last: number }>()
	candidates.forEach(({ run, at }, index) => {
		if (run === null) return
		const span = spans.get(run)
		if (span === undefined) {
			spans.set(run, { from: at, to: at, first: index, last: index })
			return
		}
		span.from = Math.min(span.from, at)
		span.to = Math.max(span.to, at)
		span.last = index
	})

	const oldestFirst = [...spans].sort(([, a], [, b]) => a.first - b.first)
	// Where each run may begin: after the ones before it, as the measurement they rested on has
	// them. That measurement was newer then, so of two runs it puts in the wrong order the
	// clock was changed in the later one.
	const mayBegin = new Map<string, number>()
	let end = lastContact
	for (const [run, span] of oldestFirst) {
		mayBegin.set(run, end)
		const { known } = recorded.get(run) ?? { known: 0 }
		if (known === 1 && !context.shifts.has(run) && span.to <= now) end = Math.max(end, span.to)
	}
	// Newest first: when the run after it began bounds each run, and its clock is the next
	// measurement for the one before.
	const moved = new Map<string, { shift: number; earliest: number; latest: number }>()
	const later: Array<{ first: number; began: number }> = []
	let nextError = context.errorMs
	for (const [run, span] of oldestFirst.reverse()) {
		const latest = later.reduce(
			(end, next) => (next.first > span.last ? Math.min(end, next.began) : end),
			now,
		)
		const known = recorded.get(run)
		const measured = context.shifts.get(run)
		const toNextError = nextError - (known?.error ?? 0)
		// Today's clock is as wrong as the run took it to be: nothing changed since.
		const unchanged = Math.abs(context.errorMs - (known?.error ?? 0)) <= CLOCK_NOISE_MS
		const earliest = unchanged ? lastContact : Math.min(mayBegin.get(run) ?? lastContact, latest)
		const shift =
			measured ??
			shiftOfRun(span, {
				earliest,
				latest,
				toNextError,
				hadMeasurement: known?.known === 1,
			})
		const exact = measured !== undefined
		moved.set(run, {
			shift: Math.abs(shift) <= CLOCK_NOISE_MS ? 0 : shift,
			earliest: exact ? Number.NEGATIVE_INFINITY : earliest,
			latest: exact ? now : latest,
		})
		const began = Math.min(known?.began ?? span.from, span.from) + shift
		later.push({ first: span.first, began: exact ? began : Math.max(began, earliest) })
		nextError = (known?.error ?? 0) + shift
	}

	return candidates.map(({ run, at }) => {
		const known = run === null ? undefined : moved.get(run)
		// Nothing was recorded (it was sent and refused, or an earlier release wrote it): its
		// stamp and the error of today's clock are all there is.
		if (known === undefined) return Math.min(at + Math.min(0, context.errorMs), now)
		return Math.round(Math.min(Math.max(at + known.shift, known.earliest), known.latest))
	})
}

/**
 * How far off the clock of a run was that ended before it could be measured.
 *
 * Its times rest on the measurement before it, if there was one. They stand if they fit
 * between the last contact with the server and the run after it; else the clock was changed
 * since, and the next measurement is tried. Without an earlier measurement the next one comes
 * first. When neither fits, the run is placed right before the one after it, which keeps the
 * time between its operations.
 */
function shiftOfRun(
	span: { from: number; to: number },
	bounds: { earliest: number; latest: number; toNextError: number; hadMeasurement: boolean },
): number {
	const fits = (shift: number): boolean =>
		span.from + shift >= bounds.earliest - CLOCK_NOISE_MS &&
		span.to + shift <= bounds.latest + CLOCK_NOISE_MS
	const guesses = bounds.hadMeasurement ? [0, bounds.toNextError] : [bounds.toNextError, 0]
	return guesses.find(fits) ?? bounds.latest - span.to
}

/**
 * The stamp of each operation for the time it was made at: after the one made before it, after
 * its causes and after the value it replaced. A stamp that already says so is kept.
 */
async function restamp(
	tx: Transaction,
	schema: SchemaDefinition,
	candidates: readonly Candidate[],
	times: readonly number[],
	horizon: number,
	sharedAhead: ReadonlySet<string>,
): Promise<HLCTimestamp[]> {
	const kept = candidates.map((candidate) => candidate.op.timestamp)
	const near = (a: number, b: number): boolean => Math.abs(a - b) <= CLOCK_NOISE_MS
	const right = kept.every(
		(stamp, i) =>
			near(stamp.wallTime, times[i] ?? stamp.wallTime) &&
			stamp.wallTime <= horizon &&
			(i === 0 || HybridLogicalClock.compare(kept[i - 1] ?? stamp, stamp) < 0),
	)
	if (right) return kept

	const causes = await readStampsOfCauses(tx, schema, candidates)
	const earlier = await readEarlierStamps(tx, candidates)
	const moving = new Set(
		candidates.map(({ op }) => `${op.recordId}|${op.timestamp.wallTime}:${op.timestamp.logical}`),
	)
	const stamps: HLCTimestamp[] = []
	let previous: HLCTimestamp | null = null
	for (const [i, { op, after }] of candidates.entries()) {
		let floor: HLCTimestamp | null = previous
		const raise = (stamp: HLCTimestamp | null | undefined): void => {
			if (!stamp) return
			// Beyond the horizon it is another tab's, not yet settled, unless it cannot change.
			if (stamp.wallTime > horizon && !sharedAhead.has(HybridLogicalClock.serialize(stamp))) return
			if (floor === null || HybridLogicalClock.compare(stamp, floor) > 0) floor = stamp
		}
		// The replaced value moves too when it was written here, and sorts before this already.
		if (after !== null && !moving.has(`${op.recordId}|${after.wallTime}:${after.logical}`)) {
			raise(after)
		}
		raise(earlier.get(op.id))
		for (const dep of op.causalDeps) raise(causes.get(dep))
		const time = times[i] ?? op.timestamp.wallTime
		const next = stampAfter(floor, time, op.nodeId)
		previous =
			near(next.wallTime, op.timestamp.wallTime) &&
			op.timestamp.wallTime <= horizon &&
			(floor === null || HybridLogicalClock.compare(op.timestamp, floor) > 0)
				? op.timestamp
				: next
		stamps.push(previous)
	}
	return stamps
}

function stampAfter(floor: HLCTimestamp | null, time: number, nodeId: string): HLCTimestamp {
	const wallTime = Math.max(0, time)
	if (floor === null || wallTime > floor.wallTime) return { wallTime, logical: 0, nodeId }
	return floor.logical < MAX_LOGICAL
		? { wallTime: floor.wallTime, logical: floor.logical + 1, nodeId }
		: { wallTime: floor.wallTime + 1, logical: 0, nodeId }
}

/** The stamps of the operations the candidates name as causes and that do not move themselves. */
async function readStampsOfCauses(
	tx: Transaction,
	schema: SchemaDefinition,
	candidates: readonly Candidate[],
): Promise<Map<string, HLCTimestamp>> {
	const own = new Set(candidates.map((candidate) => candidate.op.id))
	const wanted = new Set<string>()
	for (const { op } of candidates) {
		for (const dep of op.causalDeps) if (!own.has(dep)) wanted.add(dep)
	}
	const stamps = new Map<string, HLCTimestamp>()
	for (const part of idChunks([...wanted])) {
		const marks = part.map(() => '?').join(', ')
		for (const collection of Object.keys(schema.collections)) {
			const rows = await tx.query<{ id: string; timestamp: string }>(
				`SELECT id, timestamp FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE id IN (${marks})`,
				part,
			)
			for (const row of rows) {
				const stamp = parseStamp(row.timestamp)
				if (stamp !== null) stamps.set(row.id, stamp)
			}
		}
	}
	return stamps
}

/**
 * For the candidates about which nothing was recorded, the newest stamp their own node gave
 * the record before them, among the operations that do not move. What they replaced is not
 * known, but that much came first for certain.
 */
async function readEarlierStamps(
	tx: Transaction,
	candidates: readonly Candidate[],
): Promise<Map<string, HLCTimestamp>> {
	const moving = new Set(candidates.map((candidate) => candidate.op.id))
	const byCollection = new Map<string, Map<string, Operation[]>>()
	for (const { op, run } of candidates) {
		if (run !== null) continue
		const records = byCollection.get(op.collection) ?? new Map<string, Operation[]>()
		byCollection.set(op.collection, records)
		const onRecord = records.get(op.recordId)
		if (onRecord) onRecord.push(op)
		else records.set(op.recordId, [op])
	}
	const stamps = new Map<string, HLCTimestamp>()
	for (const [collection, records] of byCollection) {
		for (const part of idChunks([...records.keys()])) {
			const rows = await tx.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE record_id IN (${part.map(() => '?').join(', ')})`,
				part,
			)
			for (const row of rows) {
				const stamp = moving.has(row.id) ? null : parseStamp(row.timestamp)
				if (stamp === null) continue
				for (const op of records.get(row.record_id) ?? []) {
					if (op.nodeId !== row.node_id || op.sequenceNumber <= row.sequence_number) continue
					const known = stamps.get(op.id)
					if (!known || HybridLogicalClock.compare(stamp, known) > 0) stamps.set(op.id, stamp)
				}
			}
		}
	}
	return stamps
}

async function queueHoldsAny(tx: Transaction): Promise<boolean> {
	const rows = await tx.query<{ n: number }>('SELECT EXISTS(SELECT 1 FROM _kora_sync_queue) AS n')
	return Number(rows[0]?.n ?? 0) > 0
}

async function forgetPending(tx: Transaction, nodeIds: readonly string[]): Promise<void> {
	await tx.execute(
		`DELETE FROM ${CLOCK_PENDING_TABLE} WHERE node_id IN (${nodeIds.map(() => '?').join(', ')})`,
		[...nodeIds],
	)
	await tx.execute(
		`DELETE FROM ${CLOCK_RUNS_TABLE} WHERE id NOT IN (SELECT run FROM ${CLOCK_PENDING_TABLE})`,
	)
}

/** The operations in the given order, moved only where one names a later one as its cause. */
function causesFirst(candidates: readonly Candidate[]): Candidate[] {
	const byId = new Map(candidates.map((candidate) => [candidate.op.id, candidate]))
	const placed = new Set<string>()
	const ordered: Candidate[] = []
	for (const first of candidates) {
		// Depth first with an explicit stack: an offline queue can be one chain of thousands.
		const stack = [first]
		for (let next = stack[0]; next !== undefined; next = stack[stack.length - 1]) {
			if (placed.has(next.op.id)) {
				stack.pop()
				continue
			}
			const cause = next.op.causalDeps
				.map((dep) => byId.get(dep))
				.find((dep) => dep !== undefined && !placed.has(dep.op.id))
			if (cause !== undefined) {
				stack.push(cause)
				continue
			}
			placed.add(next.op.id)
			ordered.push(next)
			stack.pop()
		}
	}
	return ordered
}
