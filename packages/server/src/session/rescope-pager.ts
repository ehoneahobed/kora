import type { FieldDescriptor, FoldState, Operation, SchemaDefinition } from '@korajs/core'
import { recordMatchesCollectionScope, scopeBranches } from '@korajs/core/internal'
import type { SerializedOperation } from '@korajs/sync'
import { type RescopeBasis, sameGrant } from '../access/access-delivery'
import type { CollectionPageOptions, MaterializedRecord, ServerStore } from '../store/server-store'
import { type ParentsOf, RescopeParents, parentsFirst } from './rescope-parents'
import type { RescopeCursor } from './rescope-token'

/** Most entries in one page, whatever their size: a client applies a page in one go. */
export const MAX_PAGE_ENTRIES = 500
/** Records read at once before the size of this collection's records is known. */
const FIRST_READ_RECORDS = 50
const MAX_READ_RECORDS = 500
/**
 * Records looked at for one page, found or not. A device that may read few of many still gets a
 * page now and then, so a cut connection never costs it more than this.
 */
const MAX_SCANNED_PER_PAGE = 10_000

/** One record of a re-scope unit, ready to send. */
export interface RescopeEntry {
	readonly operation: Operation
	/** The operation as it goes on the wire, and its size there. */
	readonly encoded: SerializedOperation
	readonly bytes: number
	/** A record this one names cannot be sent (see {@link ParentsOf}). */
	readonly broken?: ParentsOf['broken']
}

/** A bounded part of a re-scope unit. */
export interface RescopePage {
	readonly entries: RescopeEntry[]
	/** Where the next page starts; null when there is none. */
	readonly next: RescopeCursor | null
}

/** What a {@link RescopePager} reads and how it turns a record into an entry. */
export interface RescopePagerOptions {
	readonly store: ServerStore
	readonly schema: SchemaDefinition
	readonly held: RescopeBasis['held']
	readonly current: RescopeBasis['current']
	/** The collections of the unit, in any order. */
	readonly collections: Iterable<string>
	/** The device's watermark: what it held then is not sent again. */
	readonly base: number
	/** Every operation up to this one was stored before the first page is read. */
	readonly through: number
	/** What the device may read of a collection that is not part of the unit. */
	readonly scopeOutside: (collection: string) => Record<string, unknown> | null
	/** Whether the device's query view takes a record it may read. */
	readonly inView: (collection: string, row: MaterializedRecord) => boolean
	/** Most bytes in a page; a single larger record is sent on its own. */
	readonly maxBytes: number
	/** The entry of a record, or null when this device is not sent it. */
	readonly entryFor: (
		collection: string,
		row: MaterializedRecord,
		foldState: FoldState | null | undefined,
	) => Promise<RescopeEntry | null>
}

/**
 * Walks the records a re-scope unit sends, collection by collection in the store's `id` order,
 * holding one page at a time. A record goes out after those it names ({@link RescopeParents}). Every page is read when it is asked for: what is sent is the
 * record as it is then, and a record that changes after its page was read reaches the device
 * with the ordinary stream, like any other change.
 */
export class RescopePager {
	private readonly collections: string[]
	private readonly averageBytes = new Map<string, number>()
	private readonly parents: RescopeParents
	/** Where the last page built ended. */
	private reached: RescopeCursor | null = null

	constructor(private readonly options: RescopePagerOptions) {
		const { held, current, store, schema } = options
		this.collections = parentsFirst(schema, options.collections).filter((collection) => {
			const after = own(current, collection)
			return after !== undefined && !sameGrant({ g: own(held, collection) ?? null }, { g: after })
		})
		const admits = (scope: Record<string, unknown> | null | undefined, row: MaterializedRecord) =>
			scope !== null &&
			scope !== undefined &&
			recordMatchesCollectionScope({ ...row, id: row.id }, scope)
		this.parents = new RescopeParents({
			schema,
			order: this.collections,
			base: options.base,
			through: options.through,
			heldAtBase: (collection, row) => admits(own(held, collection), row),
			readable: (collection, row) =>
				admits(own(current, collection) ?? options.scopeOutside(collection), row) &&
				options.inView(collection, row),
			readRecords: (collection, ids) => readRecordsById(store, collection, ids),
			headSequence: () => store.getMaxDeliverySequence(),
			changesAfter: (sequence, limit) => store.getOperationsAfterDelivery(sequence, limit),
		})
	}

	/** Read the page that starts after `cursor` (null: the first). */
	async page(cursor: RescopeCursor | null): Promise<RescopePage> {
		// A page read again, or from elsewhere: the one built before never reached the device.
		if (cursor === null || cursor !== this.reached) this.parents.forget()
		const page = await this.build(cursor)
		this.reached = page.next
		return page
	}

	private async build(cursor: RescopeCursor | null): Promise<RescopePage> {
		const { store, maxBytes, held, current, entryFor } = this.options
		const entries: RescopeEntry[] = []
		let bytes = 0
		let scanned = 0
		let last = cursor
		// A collection the walk no longer has: the plan it belonged to is gone, start over.
		const start = cursor === null ? 0 : Math.max(0, this.collections.indexOf(cursor.collection))
		const add = (collection: string, entry: RescopeEntry): boolean => {
			if (entries.length > 0 && bytes + entry.bytes > maxBytes) return false
			entries.push(entry)
			bytes += entry.bytes
			this.parents.sent(collection, entry.operation.recordId, entry.broken)
			return true
		}
		const full = (): boolean => bytes >= maxBytes || entries.length >= MAX_PAGE_ENTRIES
		for (const collection of this.collections.slice(start)) {
			const before = own(held, collection)
			const after = own(current, collection)
			if (after === undefined) continue
			let from = cursor?.collection === collection ? cursor.recordId : null
			for (;;) {
				const limit = this.readLimit(collection, maxBytes - bytes)
				const rows = await readRecords(store, this.options.schema, collection, after, from, limit)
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
				const { parentsOf, read } = await this.parents.lookAhead(collection, wanted)
				for (const row of rows) {
					const at = { collection, recordId: row.id }
					if (sendable.has(row)) {
						const entry = await entryFor(collection, row, states?.get(row.id) ?? null)
						if (entry) {
							this.noteSize(collection, entry.bytes)
							// Read again for the next page rather than kept: by the time it is sent
							// the record may have changed, or no longer be this device's to read.
							const again = { entries, next: last ?? { collection, recordId: '' } }
							const { missing, broken } = await parentsOf(row)
							for (const parent of missing) {
								if (full()) return again
								const parentRow = await read(parent)
								if (parentRow === null) continue
								const ahead = await entryFor(parent.collection, parentRow, undefined)
								if (ahead && !add(parent.collection, { ...ahead, broken })) return again
							}
							if (full() || !add(collection, { ...entry, broken })) return again
						}
					}
					last = at
					scanned += 1
					if (full() || scanned >= MAX_SCANNED_PER_PAGE) return { entries, next: last }
				}
				const tail = rows[rows.length - 1]
				if (tail === undefined || rows.length < limit) break
				from = tail.id
			}
		}
		return { entries, next: null }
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

/** The live records with these ids. */
export async function readRecordsById(
	store: ServerStore,
	collection: string,
	ids: string[],
): Promise<MaterializedRecord[]> {
	const anyOf = [{ id: ids }]
	if (store.readCollectionPage) {
		return store.readCollectionPage(collection, { limit: ids.length, anyOf })
	}
	return queryAll(store, collection, anyOf)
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
