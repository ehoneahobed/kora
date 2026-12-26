import type { HLCTimestamp, SchemaDefinition, VersionVector } from '@korajs/core'
import { HybridLogicalClock, quoteIdent } from '@korajs/core'
import { COMPACTION_BASELINE_META_KEY } from '../compaction/types'
import type { StorageAdapter, Transaction } from '../types'

/**
 * The newest HLC stamp this database has seen, as a serialized timestamp in `_kora_meta`.
 *
 * Every local write reads it (in the statement that reserves its sequence number) and
 * raises it in its own transaction, so a write sorts after everything the database has
 * seen whichever tab, process or run of the app wrote it, and whatever the device's
 * clock says by then.
 */
export const CLOCK_MARK_META_KEY = 'clock_mark'

/**
 * How far {@link loadClockFloor} has read each operation table: the last row's `rowid` and
 * operation id by collection, and the last compaction by then, as JSON. It makes an open read only the rows added since,
 * and finds the rows a release that knows no mark added.
 */
export const CLOCK_SCAN_META_KEY = 'clock_scan'

/** Collections read by one statement (SQLite limits the terms of a compound SELECT). */
const COLLECTIONS_PER_STATEMENT = 40

/** Read the mark inside another statement: a scalar subquery, NULL when there is none. */
export const CLOCK_MARK_SUBQUERY = `(SELECT value FROM _kora_meta WHERE key = '${CLOCK_MARK_META_KEY}')`

/** The last row read of one operation table. */
type ScanPosition = [rowid: number, operationId: string | null]

interface ScanRecord {
	/** The last compaction when the tables were read; another one removed rows since. */
	compaction: string | null
	tables: Record<string, ScanPosition>
}

const NOTHING_READ: ScanRecord = { compaction: null, tables: {} }

/** A serialized stamp as a timestamp, or null when it is absent or not readable. */
export function parseStamp(stamp: unknown): HLCTimestamp | null {
	if (typeof stamp !== 'string' || stamp.length === 0) return null
	try {
		const parsed = HybridLogicalClock.deserialize(stamp)
		return Number.isInteger(parsed.wallTime) && Number.isInteger(parsed.logical) ? parsed : null
	} catch {
		return null
	}
}

/** Raise the mark to at least `stamp`. Never lowers it. */
export async function raiseClockMark(
	db: Pick<Transaction, 'execute'>,
	stamp: HLCTimestamp,
): Promise<void> {
	// Serialized stamps sort as text exactly as the clock compares them.
	await db.execute(
		`INSERT INTO _kora_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
		[CLOCK_MARK_META_KEY, HybridLogicalClock.serialize(stamp)],
	)
}

/**
 * Set the mark to the newest stamp the database holds within `horizon`, after a clock rebase
 * moved the operations that carried other ones. The versions of the records count too: they
 * outlive operations that were compacted away.
 *
 * @param tx - The rebase's transaction
 * @param horizon - The latest wall time an operation of this device can rightly carry
 * @param fallback - The stamp for a database that holds none
 * @returns The stamp every new write must sort after
 */
export async function settleClockMark(
	tx: Transaction,
	schema: SchemaDefinition,
	horizon: number,
	fallback: HLCTimestamp,
): Promise<HLCTimestamp> {
	const before = HybridLogicalClock.serialize({ wallTime: horizon + 1, logical: 0, nodeId: '' })
	let newest: string | null = null
	for (const collection of Object.keys(schema.collections)) {
		const rows = await tx.query<{ stamp: string | null }>(
			`SELECT MAX(timestamp) AS stamp FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE timestamp < ?
			 UNION ALL SELECT MAX(_version) FROM ${quoteIdent(collection)} WHERE _version < ?`,
			[before, before],
		)
		for (const { stamp } of rows) {
			if (stamp !== null && (newest === null || stamp > newest)) newest = stamp
		}
	}
	const settled = parseStamp(newest) ?? fallback
	await tx.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
		CLOCK_MARK_META_KEY,
		HybridLogicalClock.serialize(settled),
	])
	return settled
}

/**
 * The newest stamp this database has seen: the mark, and whatever was written since the
 * last open without raising it (an older release, rows a bulk copy added).
 *
 * Reads the end of each operation table only. A table whose last read row is gone (its log
 * was compacted, or replaced by a restore) is read in full once, with the versions of its
 * records, which still carry the stamps of operations that were compacted away.
 *
 * @param adapter - The open database
 * @param schema - The schema whose collections are read
 * @param options - `full`: read every table in full, whatever was recorded
 * @returns The newest stamp, or null for a database that has none
 */
export async function loadClockFloor(
	adapter: StorageAdapter,
	schema: SchemaDefinition,
	options: { full?: boolean } = {},
): Promise<HLCTimestamp | null> {
	const meta = await adapter.query<{ key: string; value: string }>(
		'SELECT key, value FROM _kora_meta WHERE key IN (?, ?, ?)',
		[CLOCK_MARK_META_KEY, CLOCK_SCAN_META_KEY, COMPACTION_BASELINE_META_KEY],
	)
	const stored = new Map(meta.map((row) => [row.key, row.value]))
	const compaction = stored.get(COMPACTION_BASELINE_META_KEY) ?? null
	const scan = options.full ? NOTHING_READ : parseScan(stored.get(CLOCK_SCAN_META_KEY))
	const recorded = scan.compaction === compaction ? scan.tables : {}
	const mark = parseStamp(stored.get(CLOCK_MARK_META_KEY))
	let newest = mark
	const consider = (value: unknown): void => {
		const stamp = parseStamp(value)
		if (stamp && (newest === null || HybridLogicalClock.compare(stamp, newest) > 0)) newest = stamp
	}

	const positions: Record<string, ScanPosition> = {}
	const inFull: string[] = []
	const collections = Object.keys(schema.collections)
	for (let start = 0; start < collections.length; start += COLLECTIONS_PER_STATEMENT) {
		const part = collections.slice(start, start + COLLECTIONS_PER_STATEMENT)
		const params: unknown[] = []
		const terms = part.map((collection) => {
			const table = quoteIdent(`_kora_ops_${collection}`)
			const from = recorded[collection]?.[0] ?? 0
			params.push(collection, from)
			return `SELECT ? AS collection, (SELECT id FROM ${table} WHERE rowid = ?) AS anchor,
				(SELECT MAX(rowid) FROM ${table}) AS last_row,
				(SELECT id FROM ${table} ORDER BY rowid DESC LIMIT 1) AS last_id`
		})
		const rows = await adapter.query<{
			collection: string
			anchor: string | null
			last_row: number | null
			last_id: string | null
		}>(terms.join(' UNION ALL '), params)
		for (const row of rows) {
			const last: ScanPosition = [row.last_row ?? 0, row.last_id]
			positions[row.collection] = last
			const from = recorded[row.collection]
			if (from === undefined || from[1] !== row.anchor) {
				inFull.push(row.collection)
			} else if (last[0] > from[0]) {
				const tail = await adapter.query<{ stamp: string | null }>(
					`SELECT MAX(timestamp) AS stamp FROM ${quoteIdent(`_kora_ops_${row.collection}`)} WHERE rowid > ?`,
					[from[0]],
				)
				consider(tail[0]?.stamp)
			}
		}
	}
	for (const collection of inFull) {
		const rows = await adapter.query<{ stamp: string | null }>(
			`SELECT MAX(timestamp) AS stamp FROM ${quoteIdent(`_kora_ops_${collection}`)}
			 UNION ALL SELECT MAX(_version) FROM ${quoteIdent(collection)}`,
		)
		for (const row of rows) consider(row.stamp)
	}

	// The mark first: positions that claimed rows whose stamps were not kept would hide them.
	if (newest !== null && newest !== mark) await raiseClockMark(adapter, newest)
	const nextScan = JSON.stringify({ compaction, tables: positions } satisfies ScanRecord)
	if (nextScan !== stored.get(CLOCK_SCAN_META_KEY)) {
		await adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			CLOCK_SCAN_META_KEY,
			nextScan,
		])
	}
	return newest
}

/**
 * Whether the server already holds an operation stamped after `wallTime`: one its version
 * vector covers, or one compacted away here (only acknowledged operations are). Every row
 * later than that is read, so ask only when the clock stands beyond it.
 *
 * @param db - The database
 * @param schema - The schema whose collections are read
 * @param serverVector - What the server holds, by node
 * @param wallTime - The latest stamp the server's clock would accept
 */
export async function serverHoldsStampAfter(
	db: Pick<StorageAdapter, 'query'>,
	schema: SchemaDefinition,
	serverVector: VersionVector,
	wallTime: number,
): Promise<boolean> {
	const from = HybridLogicalClock.serialize({ wallTime: wallTime + 1, logical: 0, nodeId: '' })
	for (const collection of Object.keys(schema.collections)) {
		const operations = await db.query<{
			node_id: string
			sequence_number: number
			timestamp: string
		}>(
			`SELECT node_id, sequence_number, timestamp FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE timestamp >= ?`,
			[from],
		)
		if (operations.some((op) => op.sequence_number <= (serverVector.get(op.node_id) ?? 0))) {
			return true
		}
		const logged = new Set(operations.map((op) => op.timestamp))
		const versions = await db.query<{ version: string }>(
			`SELECT _version AS version FROM ${quoteIdent(collection)} WHERE _version >= ?`,
			[from],
		)
		if (versions.some((row) => !logged.has(row.version))) return true
	}
	return false
}

function parseScan(value: string | undefined): ScanRecord {
	if (value === undefined) return NOTHING_READ
	try {
		const parsed = JSON.parse(value) as { compaction?: unknown; tables?: unknown } | null
		if (parsed === null || typeof parsed.tables !== 'object' || parsed.tables === null) {
			return NOTHING_READ
		}
		const tables: Record<string, ScanPosition> = {}
		for (const [collection, position] of Object.entries(parsed.tables)) {
			if (!Array.isArray(position)) continue
			const [rowid, id] = position as unknown[]
			if (typeof rowid !== 'number') continue
			tables[collection] = [rowid, typeof id === 'string' ? id : null]
		}
		return {
			compaction: typeof parsed.compaction === 'string' ? parsed.compaction : null,
			tables,
		}
	} catch {
		// Unreadable: every table is read in full, once.
		return NOTHING_READ
	}
}
