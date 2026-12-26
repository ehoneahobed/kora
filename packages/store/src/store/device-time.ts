import { HybridLogicalClock, generateUUIDv7, quoteIdent } from '@korajs/core'
import type { TimeSource } from '@korajs/core'
import { monotonicNow } from '@korajs/core/internal'
import { LOCAL_NODES_TABLE } from '../sync/local-sync-records'
import { loadOwnSharedThrough } from '../sync/sync-durability'
import { loadLastAckedServerVector } from '../sync/sync-state'
import type { StorageAdapter, Transaction } from '../types'

/**
 * Differences between two readings of the same moment below this are noise: the network's
 * delay in a measurement, or a clock that is slewed rather than set.
 */
export const CLOCK_NOISE_MS = 1_000

/**
 * The time each write not yet sent was made at, by the clock of the run that made it. Its
 * timestamp alone does not tell: a write also sorts after everything the device has seen.
 * Local only, never synced. A row goes when the time is settled against the server's.
 */
export const CLOCK_PENDING_TABLE = '_kora_clock_pending'

/** What is known of the clock each of those writes was made by. Local only. */
export const CLOCK_RUNS_TABLE = '_kora_clock_runs'

/** `_kora_meta` key: how wrong this device's clock was, and when, at the last measurement. */
export const CLOCK_ERROR_META_KEY = 'clock_error'

/** `_kora_meta` key prefix, by node: see {@link noteTimedThrough}. */
const CLOCK_TIMED_META_PREFIX = 'clock_timed_through:'

/** How the runs given to an older release's writes begin: of their clock nothing is known. */
export const LEGACY_CLOCK_RUN = 'legacy'

/** The last measurement against a server. */
export interface MeasuredClock {
	/** Server time minus this device's wall clock, in milliseconds. */
	error: number
	/** The server's time at the measurement: no later moment on this device lies before it. */
	at: number
}

/**
 * The time of this device, as well as it can be known.
 *
 * The wall clock is a guess: it may be days wrong, and a person, NTP or a flat battery can
 * move it at any moment. Within one run the monotonic clock cannot be moved, so the time runs
 * on from one starting point with it, and one measurement against a server tells by how much
 * every time of the run was off, whenever in the run it was read. A run ends when the store
 * closes, when the clock is measured, and when the wall clock leaps ahead of the monotonic
 * one: that is a sleep (on platforms whose monotonic clock stops) or a person setting the
 * clock, and the two look the same from here.
 *
 * @example
 * ```typescript
 * const time = new DeviceTime()
 * time.start(await loadMeasuredClock(adapter))
 * time.now() // the server's time, as far as the last measurement still holds
 * ```
 */
export class DeviceTime implements TimeSource {
	private run = generateUUIDv7()
	/** When the run began, by its own clock: whatever was written before lies before it. */
	private began: number | null = null
	/** Added to the wall clock to get the time. */
	private error = 0
	/** Whether `error` rests on a measurement rather than on nothing. */
	private known = false
	/** Whether it was measured since the store opened. */
	private measured = false
	/** The run the last measurement began: only its times are right as they are written. */
	private measuredRun: string | null = null
	/** The time minus the monotonic clock; null until the first reading. */
	private base: number | null = null
	/** True once the times of this run need no correction any more: they are not recorded. */
	private settled = false
	private errorSaved = true
	/** The server's time at the last measurement, in this run of the app or an earlier one. */
	private contactAt: number | null = null
	/** The newest stamp the server holds, when its clock once ran ahead of the time. */
	private heldThrough: number | undefined
	/** Runs measured since the last {@link settle}, with how far off their times were. */
	private readonly shifts = new Map<string, number>()

	constructor(
		private readonly wallClock: () => number = () => Date.now(),
		private readonly monotonicClock: () => number = monotonicNow,
	) {}

	/** Begin with what an earlier run of the app measured. Call before the first reading. */
	start(last: MeasuredClock | null): void {
		if (last === null) {
			this.now()
			return
		}
		const wall = this.wallClock()
		this.known = true
		this.error = last.error
		this.contactAt = last.at
		if (wall + last.error < last.at - CLOCK_NOISE_MS) {
			// Before the last contact with the server: impossible, so the clock was set back
			// since (a flat battery starts at 1970). The earliest time it can be is the best
			// guess, and it is never in the future.
			this.error = last.at - wall
			this.known = false
		}
		this.now()
	}

	now(): number {
		const wall = this.wallClock()
		const monotonic = this.monotonicClock()
		this.base ??= wall + this.error - monotonic
		const ahead = wall + this.error - (monotonic + this.base)
		if (ahead > CLOCK_NOISE_MS) {
			this.base += ahead
			this.beginRun()
		} else if (ahead < -CLOCK_NOISE_MS) {
			// The wall clock was set back: the time runs on, the clock is differently wrong now.
			this.error -= ahead
			this.errorSaved = false
		}
		const time = Math.max(0, Math.round(wall + this.error))
		this.began ??= time
		return time
	}

	/**
	 * The device's time now, measured against a server.
	 *
	 * @param errorMs - `serverTime - Date.now()`
	 * @param heldThroughMs - The newest stamp the server holds, when it lies ahead of its time
	 */
	measure(errorMs: number, heldThroughMs?: number): void {
		this.heldThrough = heldThroughMs
		const before = this.now()
		const time = this.wallClock() + errorMs
		const shift = time - before
		this.error = errorMs
		this.known = true
		this.measured = true
		this.base = time - this.monotonicClock()
		// A settled run was right already: what it wrote stands, whatever this server says.
		if (this.settled && Math.abs(shift) <= CLOCK_NOISE_MS) return
		if (!this.settled) this.shifts.set(this.run, (this.shifts.get(this.run) ?? 0) + shift)
		this.beginRun()
		this.measuredRun = this.run
	}

	/** The server's time when this device last reached it before now, if it is known. */
	lastContact(): number | null {
		return this.contactAt
	}

	/** Server time minus the wall clock, as measured since the store opened; null before. */
	measuredError(): number | null {
		if (!this.measured) return null
		this.now()
		return Math.round(this.error)
	}

	/** The newest stamp the server holds, when it lies ahead of its time. */
	holdsThrough(): number | undefined {
		return this.heldThrough
	}

	/** How far off the times of the runs measured since the last {@link settle} were. */
	measuredShifts(): ReadonlyMap<string, number> {
		return this.shifts
	}

	/** The run writes made now belong to, or null when their time needs no correction. */
	pendingRun(): string | null {
		return this.settled ? null : this.run
	}

	/**
	 * Everything written so far was brought to the measured time.
	 *
	 * @param contactAt - The server's time it was measured by
	 * @param run - {@link pendingRun} when that began. A run that began since is not settled,
	 *   nor one that began since the measurement: the clock leapt, and nothing says how wrong
	 *   it is now
	 */
	settle(contactAt: number, run: string | null): void {
		this.contactAt = contactAt
		this.shifts.clear()
		this.errorSaved = true
		this.settled = this.run === this.measuredRun && (run === null || run === this.run)
	}

	/**
	 * Keep what the next run of the app needs, in the transaction of a write.
	 *
	 * @param tx - The write's transaction
	 * @param recorded - Whether the write recorded a time of this run
	 */
	async save(tx: Pick<Transaction, 'execute'>, recorded: boolean): Promise<void> {
		if (recorded) {
			await tx.execute(
				`INSERT INTO ${CLOCK_RUNS_TABLE} (id, error, known, began) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET error = excluded.error, known = excluded.known`,
				[this.run, this.error, this.known ? 1 : 0, this.began],
			)
		}
		if (this.errorSaved || !this.known || this.contactAt === null) return
		this.errorSaved = true
		await saveMeasuredClock(tx, { error: this.error, at: this.contactAt })
	}

	private beginRun(): void {
		this.run = generateUUIDv7()
		this.began = null
		this.settled = false
	}
}

/** The clock of a store's node: it stamps with the {@link DeviceTime} it carries. */
export class StoreClock extends HybridLogicalClock {
	constructor(
		nodeId: string,
		readonly time: DeviceTime,
	) {
		super(nodeId, time)
		// The time is the reference already: remote stamps are judged by it.
		if (time.measuredError() !== null) this.setReferenceOffset(0, time.holdsThrough())
	}
}

/**
 * Whether `clock` is a store's. By its shape: the package's entry points may be loaded as
 * separate copies, and a class of one is not the class of the other.
 */
export function carriesDeviceTime(clock: HybridLogicalClock): clock is StoreClock {
	return 'time' in clock
}

/**
 * Note that this release numbered a node's operations up to `sequence`: it recorded when each
 * was made, or knew their times to be right. What an older release adds stays above it.
 */
export async function noteTimedThrough(
	db: Pick<Transaction, 'execute'>,
	nodeId: string,
	sequence: number,
): Promise<void> {
	await db.execute(
		`INSERT INTO _kora_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER))`,
		[`${CLOCK_TIMED_META_PREFIX}${nodeId}`, String(sequence)],
	)
}

/**
 * Create the tables (idempotent), and take over what an older release wrote and never sent:
 * before the upgrade, or when a device went back to that release for a while. Read from the log,
 * since a write can be missing from the queue (the app closed before it got there).
 *
 * What is known of such a write: it was made before this open and after everything the node
 * had written by then, whose order its sequence number tells even where a clock set back
 * stamped it earlier. Its time is its stamp, by a clock of which nothing was recorded. All
 * writes found by one open are taken as one run.
 *
 * Costs one query over the local nodes when there is nothing to take over.
 *
 * @param nodeId - The store's node, beside the registered ones
 */
export async function ensureClockTables(
	adapter: StorageAdapter,
	collections: readonly string[],
	nodeId: string,
): Promise<void> {
	const present = await adapter.query<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
		[CLOCK_PENDING_TABLE],
	)
	if (present.length === 0) {
		await adapter.transaction(async (tx) => {
			await tx.execute(
				`CREATE TABLE IF NOT EXISTS ${CLOCK_RUNS_TABLE} (id TEXT PRIMARY KEY NOT NULL, error REAL NOT NULL, known INTEGER NOT NULL, began INTEGER)`,
			)
			await tx.execute(
				`CREATE TABLE IF NOT EXISTS ${CLOCK_PENDING_TABLE} (node_id TEXT NOT NULL, sequence_number INTEGER NOT NULL, run TEXT NOT NULL, at INTEGER NOT NULL, after TEXT, PRIMARY KEY (node_id, sequence_number)) WITHOUT ROWID`,
			)
		})
	}
	const behind = await adapter.query<{ node_id: string; sequence_number: number; timed: number }>(
		`SELECT v.node_id, v.sequence_number, COALESCE(CAST(m.value AS INTEGER), 0) AS timed
		 FROM _kora_version_vector v LEFT JOIN _kora_meta m ON m.key = '${CLOCK_TIMED_META_PREFIX}' || v.node_id
		 WHERE v.sequence_number > COALESCE(CAST(m.value AS INTEGER), 0)
		 AND (v.node_id = ? OR v.node_id IN (SELECT node_id FROM ${LOCAL_NODES_TABLE}))`,
		[nodeId],
	)
	if (behind.length === 0) return
	const acknowledged = await loadLastAckedServerVector(adapter)
	const run = `${LEGACY_CLOCK_RUN}:${generateUUIDv7()}`
	await adapter.transaction(async (tx) => {
		await tx.execute(`INSERT INTO ${CLOCK_RUNS_TABLE} (id, error, known) VALUES (?, 0, 0)`, [run])
		for (const node of behind) {
			// A server had these: they keep their stamps.
			const settled = Math.max(
				node.timed,
				acknowledged.get(node.node_id) ?? 0,
				await loadOwnSharedThrough(tx, node.node_id),
			)
			for (const collection of settled < node.sequence_number ? collections : []) {
				await tx.execute(
					`INSERT OR IGNORE INTO ${CLOCK_PENDING_TABLE} (node_id, sequence_number, run, at, after)
					 SELECT o.node_id, o.sequence_number, ?, CAST(substr(o.timestamp, 1, 15) AS INTEGER), NULL
					 FROM ${quoteIdent(`_kora_ops_${collection}`)} o
					 WHERE o.node_id = ? AND o.sequence_number > ? AND NOT EXISTS (
					  SELECT 1 FROM _kora_sync_queue q WHERE q.id = o.id AND q.payload LIKE '%"_sent":1%')`,
					[run, node.node_id, settled],
				)
			}
			await noteTimedThrough(tx, node.node_id, node.sequence_number)
		}
		await tx.execute(
			`DELETE FROM ${CLOCK_RUNS_TABLE} WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ${CLOCK_PENDING_TABLE} WHERE run = ?)`,
			[run, run],
		)
	})
}

/** What the last measurement found, or null when this device never reached a server. */
export async function loadMeasuredClock(
	db: Pick<StorageAdapter, 'query'>,
): Promise<MeasuredClock | null> {
	const rows = await db.query<{ value: string }>('SELECT value FROM _kora_meta WHERE key = ?', [
		CLOCK_ERROR_META_KEY,
	])
	const value = rows[0]?.value
	if (value === undefined) return null
	try {
		const parsed = JSON.parse(value) as { error?: unknown; at?: unknown } | null
		return typeof parsed?.error === 'number' && typeof parsed.at === 'number'
			? { error: parsed.error, at: parsed.at }
			: null
	} catch {
		return null
	}
}

/** Keep a measurement for the next run of the app. */
export async function saveMeasuredClock(
	db: Pick<Transaction, 'execute'>,
	measured: MeasuredClock,
): Promise<void> {
	await db.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
		CLOCK_ERROR_META_KEY,
		JSON.stringify(measured),
	])
}
