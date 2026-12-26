import { createHash } from 'node:crypto'
import {
	HybridLogicalClock,
	type Operation,
	type SchemaDefinition,
	createFoldState,
	serializeFoldState,
} from '@korajs/core'
import { SCOPE_ENTRY_NODE_ID, type ScopeEntryOperation } from './scope-entry'

/**
 * Records remembered as being on the device. Forgetting one costs a placeholder the device
 * already has, never a gap.
 */
const MAX_REMEMBERED = 20_000

const PLACEHOLDER_ID_PREFIX = 'scope-entry-parent-'

/** What a placeholder takes on the wire, roughly: the names in it are short. */
const PLACEHOLDER_BYTES = 450

/** Before every operation: whatever the device holds or gets of the record wins over it. */
const EARLIEST = HybridLogicalClock.serialize({ wallTime: 0, logical: 0, nodeId: 'kora' })
/** After every operation: creation keeps the earliest time, so the record's own replaces it. */
const LATEST = HybridLogicalClock.serialize({
	wallTime: 999_999_999_999_999,
	logical: 0,
	nodeId: 'kora',
})

/** A record named by a relation field of another one. */
export interface RecordName {
	readonly collection: string
	readonly recordId: string
}

/**
 * A place for a record on a device that may not have it.
 *
 * A device's database checks a reference when the record that makes it is written. A record that
 * names one the device lacks, because it is deleted, not this user's to read, or still to come,
 * would be refused, and the download would stand still at it for good. The placeholder goes
 * first: an insert with no values that carries the state "existed, never written, so not live".
 * The device keeps a hidden row for it, as it does for a record deleted while it was looking on.
 *
 * It says nothing but the name, which the record that follows says anyway. Joined with any state
 * the device has or gets later it changes nothing: a live record stays live, a deleted one stays
 * deleted, and the real record, whenever it comes, replaces it.
 */
export function buildParentPlaceholder(
	{ collection, recordId }: RecordName,
	schemaVersion: number,
): ScopeEntryOperation {
	const id = createHash('sha256').update(`${collection}\u0000${recordId}`).digest('hex')
	return {
		id: `${PLACEHOLDER_ID_PREFIX}${id}`,
		nodeId: SCOPE_ENTRY_NODE_ID,
		type: 'insert',
		collection,
		recordId,
		data: {},
		previousData: null,
		timestamp: { wallTime: 0, logical: 0, nodeId: SCOPE_ENTRY_NODE_ID },
		sequenceNumber: 0,
		causalDeps: [],
		schemaVersion,
		fieldVersions: {},
		foldState: serializeFoldState({
			...createFoldState(collection, recordId),
			cr: { t: LATEST, o: '' },
			u: { t: EARLIEST, o: '' },
		}),
	}
}

/** True for an operation made by {@link buildParentPlaceholder}. */
export function isParentPlaceholder(op: Operation): boolean {
	return op.nodeId === SCOPE_ENTRY_NODE_ID && op.id.startsWith(PLACEHOLDER_ID_PREFIX)
}

/**
 * Which records the device has a row for, as far as one unbroken stretch of its stream tells.
 * Only records others can name are remembered.
 */
export class NamedRecords {
	private readonly relations = new Map<string, { field: string; to: string }[]>()
	private readonly parentCollections = new Set<string>()
	private readonly onDevice = new Set<string>()

	constructor(schema: SchemaDefinition | null) {
		for (const { from, field, to } of Object.values(schema?.relations ?? {})) {
			const fields = this.relations.get(from) ?? []
			fields.push({ field, to })
			this.relations.set(from, fields)
			this.parentCollections.add(to)
		}
	}

	/** Start over: what was sent may not have arrived. */
	forget(): void {
		this.onDevice.clear()
	}

	/** Note that the device has a row for the record once it stored what was sent so far. */
	add({ collection, recordId }: RecordName): void {
		if (!this.parentCollections.has(collection)) return
		const key = nameKey(collection, recordId)
		// Newest last, so that the oldest is forgotten first.
		this.onDevice.delete(key)
		this.onDevice.add(key)
		if (this.onDevice.size <= MAX_REMEMBERED) return
		for (const oldest of this.onDevice) {
			this.onDevice.delete(oldest)
			break
		}
	}

	/** The records `op` names that the device may have no row for, each once. */
	unknownParents(op: Operation): RecordName[] {
		const relations = this.relations.get(op.collection)
		if (!relations || op.type === 'delete' || !op.data) return []
		const found = new Map<string, RecordName>()
		for (const { field, to } of relations) {
			const recordId = op.data[field]
			if (typeof recordId !== 'string') continue
			if (to === op.collection && recordId === op.recordId) continue
			const key = nameKey(to, recordId)
			if (!this.onDevice.has(key)) found.set(key, { collection: to, recordId })
		}
		return [...found.values()]
	}

	/**
	 * About how many bytes the placeholders before `op` take, leaving out those of records in
	 * `counted`, to which it adds the ones it counts.
	 */
	placeholderBytes(op: Operation, counted: Set<string>): number {
		let bytes = 0
		for (const { collection, recordId } of this.unknownParents(op)) {
			const key = nameKey(collection, recordId)
			if (counted.has(key)) continue
			counted.add(key)
			bytes += PLACEHOLDER_BYTES
		}
		return bytes
	}
}

/**
 * `collections` in an order that has the collections a record names before its own, so that most
 * records are there before anything names them. Those that name each other keep the order of
 * their names.
 */
export function parentsFirst(schema: SchemaDefinition, collections: Iterable<string>): string[] {
	const wanted = new Set(collections)
	const relations = Object.values(schema.relations ?? {})
	const ordered: string[] = []
	const seen = new Set<string>()
	const visit = (collection: string): void => {
		if (seen.has(collection)) return
		seen.add(collection)
		const parents = relations.filter((r) => r.from === collection).map((r) => r.to)
		for (const parent of parents.sort()) visit(parent)
		if (wanted.has(collection)) ordered.push(collection)
	}
	for (const collection of [...wanted].sort()) visit(collection)
	return ordered
}

function nameKey(collection: string, recordId: string): string {
	return `${collection}\n${recordId}`
}
