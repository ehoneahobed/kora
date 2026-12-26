import type { SchemaDefinition } from '@korajs/core'
import type { DeliveredOperation, MaterializedRecord } from '../store/server-store'

/**
 * Most operations looked through for records that changed since a unit was planned. Past that
 * every parent counts as changed: some go out twice, none is missing.
 */
const MAX_CHANGES_READ = 10_000
/** Operations and parents read at once: each may be as large as a record is allowed to be. */
const CHANGES_PER_READ = 100
const PARENTS_PER_READ = 50
/** Parents remembered as being on the device. Forgetting them costs a repeat, never a gap. */
const MAX_REMEMBERED = 20_000

/** A record named by a relation field of another one. */
export interface RecordName {
	readonly collection: string
	readonly recordId: string
}

/** What has to happen before a record can be stored on the device. */
export interface ParentsOf {
	/** To send before it, each after its own parents. Only names: a chain can be long. */
	readonly missing: RecordName[]
	/**
	 * Whether a parent, or one of theirs, is deleted or not this device's to read, so that it
	 * cannot be sent: `'gone'` when the device surely lacks it, `'unsure'` when it may still hold
	 * it from before. A device cannot store a record without its parents.
	 */
	readonly broken: 'gone' | 'unsure' | null
}

/** Answers for the records of one read (see {@link RescopeParents.lookAhead}). */
export interface ParentReader {
	readonly parentsOf: (row: MaterializedRecord) => Promise<ParentsOf>
	/** The row of a parent, or null when it is not live. */
	readonly read: (name: RecordName) => Promise<MaterializedRecord | null>
}

/** What {@link RescopeParents} knows of the unit and reads from the store. */
export interface RescopeParentsOptions {
	readonly schema: SchemaDefinition
	/** The collections of the unit, in the order they are walked. */
	readonly order: readonly string[]
	/** The device's watermark: it holds what it may read up to here. */
	readonly base: number
	/** Every operation up to this one is in the rows the unit reads. */
	readonly through: number
	/** Whether the unit leaves a record out because the device held it at `base`. */
	readonly heldAtBase: (collection: string, row: MaterializedRecord) => boolean
	/** Whether the device may read a record now. */
	readonly readable: (collection: string, row: MaterializedRecord) => boolean
	readonly readRecords: (collection: string, ids: string[]) => Promise<MaterializedRecord[]>
	readonly headSequence: () => Promise<number>
	readonly changesAfter: (sequence: number, limit: number) => Promise<DeliveredOperation[]>
}

/**
 * Finds the records an entry names that the device may not have yet.
 *
 * A device's database checks foreign keys as each record is written, so a record that names one
 * it does not hold blocks its download for good. Walking parent collections first
 * ({@link parentsFirst}) is enough for most records. It is not for a parent that
 *
 * - was created, or became readable, after the walk passed its place;
 * - is in the same collection, or in one that names this collection back;
 * - is not part of the unit (it has no access rules, or the device could read it before) and
 *   changed since the device's watermark: it comes with the ordinary stream, after the unit.
 *
 * Those are sent just before the record that names them. Sending one twice does no harm: an
 * entry is merged like any other write.
 */
export class RescopeParents {
	private readonly relations = new Map<string, { field: string; to: string }[]>()
	/**
	 * Parents dealt with, newest last. One that names a record that cannot be sent is in the same
	 * state as that record's other children.
	 */
	private readonly settled = new Map<string, ParentsOf['broken']>()
	/** Records changed since `base` (or `through`), with the sequence of the last change. */
	private readonly changed = new Map<string, number>()
	private readonly parentCollections = new Set<string>()
	/** Changes are known from `base`, not only from `through`. */
	private readonly knownFromBase: boolean
	private readUpTo: number
	private changesRead = 0
	private tooManyChanges = false

	constructor(private readonly options: RescopeParentsOptions) {
		const { schema, base, through } = options
		for (const relation of Object.values(schema.relations ?? {})) {
			const fields = this.relations.get(relation.from) ?? []
			fields.push({ field: relation.field, to: relation.to })
			this.relations.set(relation.from, fields)
			this.parentCollections.add(relation.to)
		}
		this.knownFromBase = base > 0 && through - base <= MAX_CHANGES_READ
		this.readUpTo = this.knownFromBase ? base : through
	}

	/** Note that a record goes to the device with the page being built, or why it cannot. */
	sent(collection: string, recordId: string, broken: ParentsOf['broken'] = null): void {
		if (!this.parentCollections.has(collection)) return
		this.settled.set(nameKey({ collection, recordId }), broken)
		// The oldest goes first: the walk up a long chain stops at the newest it finds here.
		if (this.settled.size > MAX_REMEMBERED) {
			for (const oldest of this.settled.keys()) {
				this.settled.delete(oldest)
				break
			}
		}
	}

	/** Forget what was sent: the pages it went out with do not count. */
	forget(): void {
		this.settled.clear()
	}

	/**
	 * Prepare to answer for the records of one read, so their parents are read together.
	 */
	async lookAhead(collection: string, rows: readonly MaterializedRecord[]): Promise<ParentReader> {
		const names = new Map<string, RecordName>()
		for (const row of rows) {
			for (const name of this.namesIn(collection, row)) names.set(nameKey(name), name)
		}
		// After the rows were read: a parent they name was stored before them.
		if (names.size > 0) await this.readChanges()
		const pending = new Map<string, RecordName>()
		for (const [key, name] of names) {
			if (!this.settled.has(key)) pending.set(key, name)
		}
		// One read's worth of each collection, so that a page never holds more than that.
		const reads = new Map<string, Map<string, MaterializedRecord | null>>()
		const read = async (name: RecordName): Promise<MaterializedRecord | null> => {
			const key = nameKey(name)
			const found = reads.get(name.collection)?.get(key)
			if (found !== undefined) return found
			const known = new Map<string, MaterializedRecord | null>()
			reads.set(name.collection, known)
			const ids = [name.recordId]
			pending.delete(key)
			for (const [other, { collection: to, recordId }] of pending) {
				if (ids.length >= PARENTS_PER_READ) break
				if (to !== name.collection) continue
				pending.delete(other)
				if (!this.settled.has(other)) ids.push(recordId)
			}
			for (const recordId of ids) known.set(nameKey({ ...name, recordId }), null)
			for (const row of await this.options.readRecords(name.collection, ids)) {
				known.set(nameKey({ ...name, recordId: row.id }), row)
			}
			return known.get(key) ?? null
		}
		return { parentsOf: (row) => this.parentsOf(collection, row, read), read }
	}

	private async parentsOf(
		collection: string,
		row: MaterializedRecord,
		read: (name: RecordName) => Promise<MaterializedRecord | null>,
	): Promise<ParentsOf> {
		const missing: RecordName[] = []
		const held: RecordName[] = []
		let broken: ParentsOf['broken'] = null
		const seen = new Set([nameKey({ collection, recordId: row.id })])
		// A list of steps rather than recursion: a chain of replies can be thousands long.
		const steps: ({ visit: RecordName } | { done: RecordName; has: boolean })[] = []
		const visitParents = (of: string, record: MaterializedRecord): void => {
			for (const visit of this.namesIn(of, record)) steps.push({ visit })
		}
		visitParents(collection, row)
		for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
			if ('done' in step) {
				const list = step.has ? held : missing
				list.push(step.done)
				continue
			}
			const name = step.visit
			const key = nameKey(name)
			if (seen.has(key)) continue
			seen.add(key)
			const known = this.settled.get(key)
			if (known !== undefined) {
				broken = worse(broken, known)
				continue
			}
			const parent = await read(name)
			if (parent === null || !this.options.readable(name.collection, parent)) {
				broken = worse(broken, this.options.base === 0 ? 'gone' : 'unsure')
				continue
			}
			steps.push({ done: name, has: this.has(name, parent, collection) })
			visitParents(name.collection, parent)
		}
		if (broken === null) for (const name of held) this.sent(name.collection, name.recordId)
		return { missing, broken }
	}

	/** Whether the device has a parent it may read: from the walk, or from before the unit. */
	private has(parent: RecordName, row: MaterializedRecord, walking: string): boolean {
		if (this.tooManyChanges) return false
		const { order, through, base, heldAtBase } = this.options
		const lastChange = this.changed.get(nameKey(parent)) ?? 0
		const place = order.indexOf(parent.collection)
		if (place !== -1 && !heldAtBase(parent.collection, row)) {
			return place < order.indexOf(walking) && lastChange <= through
		}
		return this.knownFromBase && lastChange <= base
	}

	private *namesIn(collection: string, row: MaterializedRecord): Generator<RecordName> {
		for (const { field, to } of this.relations.get(collection) ?? []) {
			const recordId = row[field]
			if (typeof recordId === 'string') yield { collection: to, recordId }
		}
	}

	/** Note which possible parents changed, up to the newest operation there is. */
	private async readChanges(): Promise<void> {
		const head = await this.options.headSequence()
		while (this.readUpTo < head && !this.tooManyChanges) {
			const operations = await this.options.changesAfter(this.readUpTo, CHANGES_PER_READ)
			for (const { operation, deliverySequence } of operations) {
				this.readUpTo = Math.max(this.readUpTo, deliverySequence)
				if (this.parentCollections.has(operation.collection)) {
					this.changed.set(nameKey(operation), deliverySequence)
				}
			}
			this.changesRead += operations.length
			if (operations.length < CHANGES_PER_READ) this.readUpTo = Math.max(this.readUpTo, head)
			// What lies between `base` and `through` was counted when it was decided to read it.
			const allowance = this.knownFromBase ? 2 * MAX_CHANGES_READ : MAX_CHANGES_READ
			if (this.changesRead > allowance) {
				this.tooManyChanges = true
				this.changed.clear()
			}
		}
	}
}

/**
 * `collections` in an order that has the collections a record names before its own. Those that
 * name each other keep the order of their names; {@link RescopeParents} covers them.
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

function worse(a: ParentsOf['broken'], b: ParentsOf['broken']): ParentsOf['broken'] {
	if (a === 'gone' || b === 'gone') return 'gone'
	return a ?? b
}

function nameKey(name: RecordName): string {
	return `${name.collection}\n${name.recordId}`
}
