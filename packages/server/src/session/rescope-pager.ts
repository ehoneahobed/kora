import type { FieldDescriptor, FoldState, Operation, SchemaDefinition } from '@korajs/core'
import { recordMatchesCollectionScope, scopeBranches } from '@korajs/core/internal'
import type { SerializedOperation } from '@korajs/sync'
import { type RescopeBasis, sameGrant } from '../access/access-delivery'
import type { CollectionPageOptions, MaterializedRecord, ServerStore } from '../store/server-store'
import { type NamedRecords, parentsFirst } from './placeholder'
import type { RescopeCursor } from './rescope-token'

/** Most entries in one page, whatever their size: a client applies a page in one go. */
export const MAX_PAGE_ENTRIES = 500
/** Records read at once before the size of this collection's records is known. */
const FIRST_READ_RECORDS = 50
const MAX_READ_RECORDS = 500
/**
 * Records looked at in one go, found or not. Where a device may read few of many, the plan is
 * checked, and other devices get their turn, after so many without an entry.
 */
const MAX_SCANNED_PER_PAGE = 10_000

/** One record of a re-scope unit, ready to send. */
export interface RescopeEntry {
	readonly operation: Operation
	/** The operation as it goes on the wire, and its size there. */
	readonly encoded: SerializedOperation
	readonly bytes: number
}

/** A bounded part of a re-scope unit. */
export interface RescopePage {
	readonly entries: RescopeEntry[]
	/** Nothing is left after this page. */
	readonly last: boolean
	/**
	 * Where a device that stored this page goes on from: the last record it was sent. Never one
	 * that was only looked at, whose name this user may not know.
	 */
	readonly cursor: RescopeCursor | null
}

/** What a {@link RescopePager} reads and how it turns a record into an entry. */
export interface RescopePagerOptions {
	readonly store: ServerStore
	readonly schema: SchemaDefinition
	readonly held: RescopeBasis['held']
	readonly current: RescopeBasis['current']
	/** The collections of the unit, in any order. */
	readonly collections: Iterable<string>
	/** What the device has a row for: what goes out before an entry counts towards its page. */
	readonly named: NamedRecords
	/** Where the device got to before, or null to start at the beginning. */
	readonly after: RescopeCursor | null
	/** Whether nobody waits for a page any more. */
	readonly stopped: () => boolean
	/** Most bytes in a page; a single larger record is sent on its own. */
	readonly maxBytes: () => number
	/** The entry of a record, or null when this device is not sent it. */
	readonly entryFor: (
		collection: string,
		row: MaterializedRecord,
		foldState: FoldState | null | undefined,
	) => Promise<RescopeEntry | null>
}

/**
 * Walks the records a re-scope unit sends, collection by collection in the store's `id` order,
 * holding one page at a time. Every page is read when it is asked for: what is sent is the
 * record as it is then, and a record that changes after its page was read reaches the device
 * with the ordinary stream, like any other change.
 */
export class RescopePager {
	private readonly collections: string[]
	private readonly averageBytes = new Map<string, number>()
	/** The last record looked at. Kept here only: the device is told of those it was sent. */
	private at: RescopeCursor | null
	private sent: RescopeCursor | null

	constructor(private readonly options: RescopePagerOptions) {
		const { held, current, schema, after } = options
		this.at = after
		this.sent = after
		this.collections = parentsFirst(schema, options.collections).filter((collection) => {
			const granted = own(current, collection)
			return (
				granted !== undefined && !sameGrant({ g: own(held, collection) ?? null }, { g: granted })
			)
		})
	}

	/** Read the next page. It may be empty: it covered many records this device is not sent. */
	async page(): Promise<RescopePage> {
		const { store, schema, held, current, named, entryFor } = this.options
		const maxBytes = this.options.maxBytes()
		const entries: RescopeEntry[] = []
		const counted = new Set<string>()
		let bytes = 0
		let scanned = 0
		const at = this.at
		// A collection the walk no longer has: the plan it belonged to is gone, start over.
		const start = at === null ? 0 : Math.max(0, this.collections.indexOf(at.collection))
		for (const collection of this.collections.slice(start)) {
			const before = own(held, collection)
			const after = own(current, collection)
			if (after === undefined) continue
			let from = at?.collection === collection ? at.recordId : null
			for (;;) {
				if (this.options.stopped()) return { entries: [], last: false, cursor: this.sent }
				const limit = this.readLimit(collection, maxBytes - bytes)
				const rows = await readRecords(store, schema, collection, after, from, limit)
				const wanted = rows.filter((row) => {
					const values = { ...row, id: row.id }
					return (
						recordMatchesCollectionScope(values, after) &&
						(before === undefined || !recordMatchesCollectionScope(values, before))
					)
				})
				const states = await this.foldStates(
					collection,
					wanted.map((row) => row.id),
				)
				const sendable = new Set(wanted)
				for (const row of rows) {
					const here = { collection, recordId: row.id }
					if (sendable.has(row)) {
						const entry = await entryFor(collection, row, states?.get(row.id) ?? null)
						if (entry) {
							this.noteSize(collection, entry.bytes)
							const size = entry.bytes + named.placeholderBytes(entry.operation, counted)
							// Read again for the next page rather than kept: by the time it is sent
							// the record may have changed, or no longer be this device's to read.
							if (entries.length > 0 && bytes + size > maxBytes) {
								return { entries, last: false, cursor: this.sent }
							}
							entries.push(entry)
							bytes += size
							this.sent = here
						}
					}
					this.at = here
					scanned += 1
					if (
						bytes >= maxBytes ||
						entries.length >= MAX_PAGE_ENTRIES ||
						scanned >= MAX_SCANNED_PER_PAGE
					) {
						return { entries, last: false, cursor: this.sent }
					}
				}
				const tail = rows[rows.length - 1]
				if (tail === undefined || rows.length < limit) break
				from = tail.id
			}
		}
		return { entries, last: true, cursor: this.sent }
	}

	/** Undefined when the store has no bulk read: the entry then asks for its own state. */
	private async foldStates(
		collection: string,
		ids: string[],
	): Promise<Map<string, FoldState> | undefined> {
		return this.options.store.getRecordFoldStates?.(collection, ids)
	}

	/** How many records to read for `room` bytes: about what fits, never a whole collection. */
	private readLimit(collection: string, room: number): number {
		const average = this.averageBytes.get(collection)
		if (average === undefined) return FIRST_READ_RECORDS
		return Math.min(MAX_READ_RECORDS, Math.max(1, Math.ceil(room / Math.max(1, average))))
	}

	private noteSize(collection: string, bytes: number): void {
		const average = this.averageBytes.get(collection)
		this.averageBytes.set(collection, average === undefined ? bytes : average * 0.9 + bytes * 0.1)
	}
}

/** Up to `limit` live records after `after` that may be in `scope` (the caller judges them). */
async function readRecords(
	store: ServerStore,
	schema: SchemaDefinition,
	collection: string,
	scope: Record<string, unknown>,
	after: string | null,
	limit: number,
): Promise<MaterializedRecord[]> {
	const anyOf = prefilter(schema, collection, scope)
	if (store.readCollectionPage) {
		return store.readCollectionPage(collection, { after, limit, ...(anyOf ? { anyOf } : {}) })
	}
	// A custom store without paged reads: every page reads what matches and keeps its part. Slow
	// for a large collection, but nothing larger than a page is sent.
	const rows = await queryAll(store, collection, anyOf)
	return rows
		.filter((row) => after === null || row.id > after)
		.sort((a, b) => (a.id < b.id ? -1 : 1))
		.slice(0, limit)
}

async function queryAll(
	store: ServerStore,
	collection: string,
	anyOf: CollectionPageOptions['anyOf'],
): Promise<MaterializedRecord[]> {
	if (!anyOf) return store.queryCollection(collection)
	const found = new Map<string, MaterializedRecord>()
	for (const filter of anyOf) {
		let queries: Record<string, unknown>[] = [{}]
		for (const [field, values] of Object.entries(filter)) {
			// One field's list is spread over queries; the caller judges the others.
			if (values.length === 1) {
				queries = queries.map((where) => ({ ...where, [field]: values[0] }))
			} else if (queries.length === 1) {
				queries = values.map((value) => ({ ...queries[0], [field]: value }))
			}
		}
		for (const where of queries) {
			for (const row of await store.queryCollection(collection, { where })) found.set(row.id, row)
		}
	}
	return [...found.values()]
}

/**
 * The part of a scope a store can filter on: text fields that equal a string or one of several.
 * Undefined when some branch has none, so every record has to be looked at.
 */
function prefilter(
	schema: SchemaDefinition,
	collection: string,
	scope: Record<string, unknown>,
): CollectionPageOptions['anyOf'] {
	const fields = schema.collections[collection]?.fields ?? {}
	const filters: Record<string, readonly string[]>[] = []
	const branches = scopeBranches(scope)
	// A scope that is not well formed admits nothing.
	if (branches.length === 0) return []
	for (const branch of branches) {
		const filter: Record<string, readonly string[]> = {}
		for (const [field, predicate] of Object.entries(branch)) {
			if (field !== 'id' && !isText(own(fields, field))) continue
			const values =
				predicate !== null && typeof predicate === 'object'
					? (predicate as { $in?: unknown }).$in
					: [predicate]
			if (Array.isArray(values) && values.every((value) => typeof value === 'string')) {
				filter[field] = values
			}
		}
		if (Object.keys(filter).length === 0) return undefined
		filters.push(filter)
	}
	return filters
}

function isText(descriptor: FieldDescriptor | undefined): boolean {
	return descriptor?.kind === 'string' || descriptor?.kind === 'enum'
}

function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}
