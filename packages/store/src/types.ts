import type {
	ApplyResult,
	HLCTimestamp,
	KoraEventEmitter,
	OfflineCompletion,
	Operation,
	OperationTransform,
	SchemaDefinition,
	SecretKeyProvider,
} from '@korajs/core'
import type { UnappliedOperation } from './sync/sync-durability'

/**
 * Transaction interface for executing multiple operations atomically.
 */
/** Options of `StorageAdapter.transaction`. */
export interface TransactionOptions {
	/** Take the write lock when the transaction begins (see `StorageAdapter.transaction`). */
	immediate?: boolean
}

export interface Transaction {
	execute(sql: string, params?: unknown[]): Promise<void>
	query<T>(sql: string, params?: unknown[]): Promise<T[]>
	/**
	 * Optional: run several write statements of this transaction, in order, in one
	 * call (one worker message for the SQLite WASM adapter). Stops at the first
	 * failing statement and rejects; statements before it ran inside the
	 * transaction, which the caller then rolls back like after any failed
	 * `execute`. Adapters without it get the statements one `execute` at a time.
	 */
	executeBatch?(statements: readonly TransactionStatement[]): Promise<void>
}

/** One write statement of {@link Transaction.executeBatch}. */
export interface TransactionStatement {
	readonly sql: string
	readonly params?: unknown[]
}

/**
 * Migration plan containing SQL statements and optional data transforms.
 */
export interface MigrationPlan {
	statements: string[]
	transforms?: Array<(row: Record<string, unknown>) => Record<string, unknown>>
}

export type StorageFallbackReason = 'lock-conflict' | 'timeout' | 'unsupported'

export interface StorageOpenState {
	/** True when the selected adapter can survive reload/browser restart. */
	persistent: boolean
	/** The concrete storage mode the adapter is using after open. */
	mode: 'opfs' | 'indexeddb' | 'memory' | 'native' | 'unknown'
	/** Present when a primary storage mode degraded during open. */
	fallbackReason?: StorageFallbackReason
	/** OPFS pool that owns the database file (one pool per database), when known. */
	poolName?: string
	/**
	 * SQLite journal mode the database actually runs with, when known (NEW-STORE-11).
	 * OPFS (opfs-sahpool): `delete`, the rollback journal; WAL is not available on
	 * that VFS. In-memory fallback: `memory`. Native better-sqlite3: `wal`.
	 */
	journalMode?: string
}

/**
 * Storage adapter interface. All storage backends must implement this.
 * Operations are async to support both sync (better-sqlite3) and async (IndexedDB, WASM) backends.
 */
export interface StorageAdapter {
	/** Open or create the database */
	open(schema: SchemaDefinition): Promise<void>

	/** Close the database and release resources */
	close(): Promise<void>

	/** Execute a write query (INSERT, UPDATE, DELETE) within a transaction */
	execute(sql: string, params?: unknown[]): Promise<void>

	/** Execute a read query (SELECT) */
	query<T>(sql: string, params?: unknown[]): Promise<T[]>

	/**
	 * Execute multiple operations atomically.
	 *
	 * `options.immediate` asks for the write lock at the start (SQLite `BEGIN IMMEDIATE`) for a
	 * transaction that reads and then writes, so two connections to one file (two processes)
	 * queue up instead of failing with `database is locked`. Adapters with a single connection
	 * ignore it.
	 */
	transaction(fn: (tx: Transaction) => Promise<void>, options?: TransactionOptions): Promise<void>

	/** Apply a schema migration */
	migrate(from: number, to: number, migration: MigrationPlan): Promise<void>

	/**
	 * Optional post-open storage state. Adapters that can silently degrade at
	 * runtime should expose this so higher-level runtimes can promote to a durable
	 * fallback before app code starts reading or writing user data.
	 */
	getStorageOpenState?(): StorageOpenState | null

	/**
	 * Optional: true while the adapter refuses every write (it has no durable storage and
	 * the app did not opt into that, `StorageDurabilityError`). The instant-updates overlay
	 * asks before it shows a write, so it never shows one the adapter will refuse.
	 */
	refusesWrites?(): boolean

	/**
	 * Optional durability barrier (RT-35): resolve once every write committed before the
	 * call is durable, reject when it cannot be made durable. Adapters whose commits are
	 * durable when they resolve (SQLite on a file or OPFS) omit it; an adapter that
	 * persists asynchronously (the IndexedDB snapshot fallback) must implement it.
	 */
	ensureDurable?(): Promise<void>

	/**
	 * Optional: resolves once every write committed so far is in a persisted snapshot,
	 * WITHOUT forcing one (it waits for the next debounced snapshot). Adapters whose writes
	 * are durable on commit omit it. Used to know when a completion mark reached disk.
	 */
	whenPersisted?(): Promise<void>

	/**
	 * Optional: the version gate this adapter's tab declares (browser adapters). The store
	 * closes its write gate when the tab is superseded and drains its writes as the first
	 * retirement step; the app adds its own steps (prompt, sync).
	 */
	getVersionGate?(): import('./multi-tab/version-gate').VersionGate | null

	/**
	 * Optional: the evidence kept outside the database that it existed (storage manifest and
	 * `localStorage` marker), captured when it was opened. Browser adapters that persist
	 * durably return one; the store uses it to tell a vanished database from a first visit
	 * and to keep the records current.
	 */
	getStorageEvidence?(): import('./adapters/storage-evidence').StorageEvidence | null

	/**
	 * Optional: a new, empty scratch database of the same engine, in memory, that the
	 * store replicates a large first sync into before merging it into this database
	 * (`docs/design/first-visit-parity.md` 6). The caller opens and closes it.
	 * Memory, not a file: nothing of it survives a crash or a reload (a torn staging
	 * database can never be trusted, decision D10), it needs no pool slot, and its journal
	 * lives in memory. Adapters without a cheap scratch database omit it; the store then
	 * replicates straight into this database, as before.
	 */
	createStagingAdapter?(): Promise<StorageAdapter | null>
	/**
	 * Whether staged replication pays off on this adapter without being asked for. Browser
	 * OPFS databases pay a journaled commit per batch that a memory replica avoids; native
	 * SQLite has no such cost, so a second pass only adds work and it stages only when the
	 * app opts in (`sync.bulkReplication: true` or an object). Absent means true.
	 */
	readonly prefersStaging?: boolean
}

/**
 * Routes local mutations through a unified apply pipeline (korajs ApplyPipeline).
 *
 * Every local write — including each entry of an `app.transaction` commit — is
 * built and persisted by the store's single local write path; the handler adds
 * pipeline behaviour around it.
 */
export interface LocalMutationHandler {
	insert(
		collection: string,
		data: Record<string, unknown>,
		options?: WriteOptions,
	): Promise<CollectionRecord>
	/**
	 * Insert several records in one storage transaction, all or none (see
	 * `CollectionAccessor.insertMany`). Optional: without it the store writes the
	 * batch through its own local write path.
	 */
	insertMany?(
		collection: string,
		rows: readonly Record<string, unknown>[],
		options?: WriteOptions,
	): Promise<CollectionRecord[]>
	update(
		collection: string,
		id: string,
		data: Record<string, unknown>,
		options?: WriteOptions,
	): Promise<CollectionRecord>
	delete(collection: string, id: string, options?: WriteOptions): Promise<void>
	/**
	 * Called inside the write transaction for every local delete (single-record,
	 * transactional and cascaded), after the delete operation is built and before
	 * referential side effects run. Reads must go through `tx`. Throwing aborts
	 * the whole write.
	 */
	beforeLocalDelete?(operation: Operation, tx: Transaction): Promise<void>
}

export type StoreIsolation = 'shared' | 'per-tab'

/**
 * The key under which the journal of writes made before the store opened passes the ids and
 * the time it fixed when the user acted (see {@link FixedWrite}). A symbol, not a field, so it
 * is not part of `WriteOptions`: no caller can pick a record id or back-date an auto timestamp
 * through the public types. `korajs` builds the same key with `Symbol.for`.
 */
export const FIXED_WRITE_KEY: symbol = Symbol.for('korajs.store.fixedWrite')

/** What the journal fixes when the user acts, so replaying a write after a crash lands on the same record. */
export interface FixedWrite {
	/** The id of an insert. */
	recordId?: string
	/** One id per row of an `insertMany`, in input order. */
	recordIds?: readonly string[]
	/** The time the user made the write; auto timestamps use it. */
	writtenAt?: number
	/**
	 * Identity of the journaled write. The store records it in the SAME transaction as the write
	 * (`_kora_journal_applied`, local only, never synced), so a replay can ask whether the write
	 * already happened instead of guessing from the operation log.
	 */
	opKey?: string
}

/** Read the fixed ids and time off the options of a write, if the journal set them. */
export function readFixedWrite(options: WriteOptions | undefined): FixedWrite | undefined {
	return (options as { [FIXED_WRITE_KEY]?: FixedWrite } | undefined)?.[FIXED_WRITE_KEY]
}

/**
 * Per-write options of `insert`, `insertMany`, `update` and `delete`.
 */
export interface WriteOptions {
	/**
	 * Wait for the commit before this write is shown: no instant-updates prediction for
	 * this one write, so live queries show it when its transaction has committed, exactly
	 * as with `store.instantUpdates` off. It adds no durability: the write is stored the
	 * same way either way, and its promise resolves at the same point. Has no effect when
	 * instant updates are off.
	 */
	durable?: boolean
}

/**
 * Options of `createApp({ store: { instantUpdates } })`: show this tab's own writes in
 * its live queries before their storage transaction commits.
 *
 * The write path is unchanged (same operations, ids and order); the view is a tab-local
 * prediction that the database overwrites at commit, and that disappears if the write
 * fails. A row shown this way is NOT saved: only the write's promise resolving means
 * that. Off by default in beta.15.
 */
export interface InstantUpdatesOptions {
	/** Writes shown but not yet committed, per tab. Beyond it, writes wait for the commit. Default 256. */
	maxPendingWrites?: number
	/** Estimated bytes of pending and settling writes. Default 8 MiB. */
	maxPendingBytes?: number
	/** Largest number of records one write may touch and still be shown early. Default 100. */
	maxRecordsPerWrite?: number
}

export interface StoreConfig {
	schema: SchemaDefinition
	adapter: StorageAdapter
	/**
	 * The version gate of this database when the adapter does not own one (an adapter that
	 * ignores it, an embedder that opens the gate itself). Defaults to
	 * `adapter.getVersionGate()`.
	 */
	versionGate?: import('./multi-tab/version-gate').VersionGate | null
	/** Database name used for per-tab node id keys. Defaults to 'kora-db'. */
	dbName?: string
	/**
	 * `shared` (default): one node id per database in `_kora_meta`.
	 * `per-tab`: unique node id per browser tab via sessionStorage.
	 */
	isolation?: StoreIsolation
	/** Optional node ID. If omitted, one is generated or loaded from the database. */
	nodeId?: string
	/**
	 * The one user this database belongs to: it is opened only for them (`createApp` sets
	 * it with `store.namespaceByAuthUser`). With a pinned {@link nodeId}, a database whose
	 * pinned node moved retires the previous one: its writes are this user's, and those the
	 * sync server does not hold are re-authored under this user's node (a browser shared
	 * between accounts gives each account a device id, and so a node, of its own).
	 */
	databaseOwner?: string
	/** Optional event emitter. When provided, local mutations emit 'operation:created' events. */
	emitter?: KoraEventEmitter
	/** Routes local mutations through a unified apply pipeline when provided. */
	localMutationHandler?: LocalMutationHandler
	/** Called when a reactive query subscription is registered (for sync query subsets). */
	onQuerySubscribed?: (descriptor: QueryDescriptor) => () => void
	/**
	 * Supplies the key used to encrypt `encrypted` secret fields at write time.
	 * Required only when the schema declares encrypted secret fields.
	 */
	secretKeyProvider?: SecretKeyProvider
	/**
	 * How rows are materialized. `'fold'` (default, W7): every write merges into the
	 * record's per-field CRDT fold state, which re-materializes the row. `'legacy'`:
	 * the beta.12 per-field LWW write paths, kept only so tests can build the database a
	 * beta.12 device left behind and prove it is repaired. Applications never set it.
	 * Switching modes on an existing database re-materializes it on open.
	 */
	materialization?: 'fold' | 'legacy'
	/**
	 * Schema transforms applied at fold time (RT-84): an operation authored under an
	 * older schema version is stored exactly as written and folded as
	 * `operationSchemaView(op, schema.version, transforms)` reads it. Pass the same list
	 * as the sync engine's `operationTransforms` (`createApp` does). Transforms must be
	 * pure and deterministic; they are part of the fold plan fingerprint, so changing
	 * them re-folds once.
	 */
	operationTransforms?: readonly OperationTransform[]
	/**
	 * Largest serialized operation a local write may produce, in bytes (RT-86). Set it to
	 * the sync server's `maxOperationBytes`. A write over it is refused with
	 * `OperationTooLargeError` and nothing is written. Default 256 KiB, the server's
	 * default.
	 */
	maxOperationBytes?: number
	/**
	 * Show this store's own local writes in its live queries before their transaction
	 * commits (`true`, or limits). Per store, default off. See {@link InstantUpdatesOptions}.
	 */
	instantUpdates?: boolean | InstantUpdatesOptions
	/**
	 * Test and benchmark hooks of the instant-updates overlay. Internal: not part of the
	 * public API and free to change.
	 *
	 * @internal
	 */
	instantUpdatesInternals?: import('./overlay/overlay-controller').OverlayControllerInternals
}

/**
 * Operators for where clause conditions.
 */
export interface WhereOperators {
	$eq?: unknown
	$ne?: unknown
	$gt?: number | string
	$gte?: number | string
	$lt?: number | string
	$lte?: number | string
	$in?: unknown[]
}

/**
 * Where clause: field name to value (shorthand for $eq) or WhereOperators.
 */
export type WhereClause = Record<string, unknown | WhereOperators>

/**
 * Order direction for sorting query results.
 */
export type OrderByDirection = 'asc' | 'desc'

/**
 * Order-by clause: field name and optional direction.
 */
export interface OrderByClause {
	field: string
	direction: OrderByDirection
}

/**
 * Internal representation of a query to be compiled to SQL.
 */
export interface QueryDescriptor {
	collection: string
	where: WhereClause
	orderBy: OrderByClause[]
	limit?: number
	offset?: number
	/** Relation names to include in results (for relational queries). */
	include?: string[]
	/** Resolved collection names for included relations (for subscription tracking). */
	includeCollections?: string[]
}

/**
 * Callback for reactive subscriptions. Receives the current result set.
 */
export type SubscriptionCallback<T> = (results: T[]) => void

/**
 * Where a subscription failure happened.
 * - `initial`: the first run of the query, before any result was delivered.
 * - `refresh`: a re-run after a write to a collection the query reads.
 * - `callback`: the query succeeded but the subscriber's own callback threw.
 */
export type QueryErrorPhase = 'initial' | 'refresh' | 'callback'

/**
 * A failure delivered to a subscriber's `onError` (STORE-12). The previous result
 * set stays current; the subscription stays registered and is re-run on the next
 * write, and a later success is delivered even if it equals the last results.
 */
export interface QuerySubscriptionError {
	/** The error thrown by the query or the callback. */
	error: Error
	phase: QueryErrorPhase
	/** The collection the query reads. */
	collection: string
	/** Subscription id, the same `queryId` carried by the `query:error` event. */
	queryId: string
}

/**
 * Options for `QueryBuilder.subscribe()`.
 */
/**
 * Where a subscription's rows come from and whether they are the whole answer.
 * - `server`: an answer read from the server before the local store opened (complete for the query).
 * - `local`: the local store; `complete` is false until the device holds the full scope
 *   (a first visit that is still replicating shows only what it holds so far).
 * - `pending`: no result yet.
 */
export interface QueryCoverage {
	source: 'local' | 'server' | 'pending'
	complete: boolean
}

export interface SubscribeOptions {
	/**
	 * Called with the coverage of the rows delivered to the callback, when it changes. A query
	 * that reports nothing is a plain local query: `{ source: 'local', complete: true }`.
	 */
	onCoverage?: (coverage: QueryCoverage) => void
	/**
	 * Called when the query fails (or the callback throws) instead of the failure
	 * becoming an unhandled rejection. Every failure is also emitted as a
	 * `query:error` event; without `onError` it is additionally logged.
	 */
	onError?: (failure: QuerySubscriptionError) => void
}

/**
 * Serialized row in the operations log table.
 */
export interface OperationRow {
	id: string
	node_id: string
	type: string
	record_id: string
	data: string | null
	previous_data: string | null
	timestamp: string
	sequence_number: number
	causal_deps: string
	schema_version: number
}

/**
 * Record type returned from collection queries.
 * Includes the id and mapped metadata fields.
 */
export interface CollectionRecord {
	id: string
	createdAt: number
	updatedAt: number
	[key: string]: unknown
}

export type { ReplaySnapshot } from './replay/replay-to'

/**
 * Internal row shape returned from SQL queries on collection tables.
 */
export interface RawCollectionRow {
	id: string
	_created_at: number
	_updated_at: number
	_version?: string
	/** JSON map of per-field last-writer HLC versions: { field -> serialized HLC }. */
	_field_versions?: string
	_deleted: number
	[key: string]: unknown
}

/**
 * A registered subscription tracked by the SubscriptionManager.
 */
export interface Subscription<T = CollectionRecord> {
	id: string
	descriptor: QueryDescriptor
	callback: SubscriptionCallback<T>
	executeFn: () => Promise<T[]>
	lastResults: T[]
	/** Result-set comparator (structural, per field kind). */
	resultsEqual?: (prev: readonly T[], next: readonly T[]) => boolean
	onError?: (failure: QuerySubscriptionError) => void
	/** Monotonic run counter: a slower, older run never overwrites a newer result. */
	runsStarted?: number
	lastAppliedRun?: number
	/** True after a failure until the next successful delivery. */
	errored?: boolean
	/** True once a result set has been delivered to the callback. */
	delivered?: boolean
	/**
	 * Instant-UI overlay (S3). The last authoritative (SQL) result, before any pending
	 * write was applied; null until the first result arrives. `lastResults` is what was
	 * last delivered to the callback (the design's `displayed`).
	 */
	base?: T[] | null
	/** Overlay epoch when the read that produced `base` was issued (design 5.5). */
	baseIssuedAt?: number
	/** Whether the evaluator may patch this query (decided once, on first use). */
	patchable?: boolean
	/**
	 * Pending writes the last patch could not apply to this query (limit pages, ties):
	 * its display did not include them, so the settle check does not compare them.
	 */
	skippedWrites?: ReadonlySet<string>
}

export type { ApplyResult } from '@korajs/core'

/**
 * Options for applying a remote operation to materialized storage.
 */
export interface ApplyRemoteOptions {
	/**
	 * W7: receives the merge traces of the operation (conflicting field decisions),
	 * after commit. The store also emits them as `merge:*` events.
	 */
	onMergeTraces?: (traces: import('@korajs/core').MergeTrace[]) => void
	/** When true, a winning remote update clears soft-delete on the row. */
	reactivateIfDeleted?: boolean
	/**
	 * Where in the server's delivery stream this operation was delivered. Decides whether
	 * it shows a record a scope retraction hid: only when it comes after the retraction.
	 * Usually supplied by the sync engine through `Store.noteDeliveryPosition` instead.
	 */
	deliveryPosition?: number
	/**
	 * When true, materialize the update unconditionally, bypassing the LWW
	 * version guard. Used only for authoritative three-way merge results: the
	 * merged value already incorporates the current local row, so it must be
	 * written even when its timestamp ties the current row version (which
	 * happens on the device that authored the newer of two concurrent edits —
	 * without this, that device's CRDT/merge result is silently dropped).
	 */
	forceMaterialize?: boolean
	/**
	 * Data to materialize into the row INSTEAD of `op.data`, without altering
	 * what is stored in the append-only operation log. Merge results must never
	 * be persisted under the original operation's content-addressed id (ops are
	 * immutable); the pipeline passes the merged values here so the log keeps
	 * the canonical operation while the row reflects the merge.
	 */
	materializeData?: Record<string, unknown>
	/**
	 * Version timestamp to stamp on the materialized row INSTEAD of
	 * `op.timestamp` (e.g. max(local, remote) for a merge result). The logged
	 * operation keeps its own timestamp.
	 */
	materializeTimestamp?: HLCTimestamp
	/**
	 * Optimistic-concurrency guard: the row version state the caller observed
	 * when it computed the data it is now applying. Inside the write
	 * transaction, if the row's current `_version` / `_field_versions` no longer
	 * match this snapshot, the apply throws `OptimisticLockError` (rolling back,
	 * writing nothing) so the caller can recompute against fresh state.
	 */
	guardRowState?: RowVersionState
	/**
	 * When true, append the operation to the log (advancing the version vector and
	 * enabling dedup) WITHOUT materializing anything into the row. Used when a fold
	 * of the record's log has determined the operation does not change the
	 * authoritative row state (e.g. a stale update that loses to a newer delete):
	 * the op must still be persisted so a later fold — for example an atomic
	 * resurrection composing this op's delta — is complete, but the row (a clean
	 * tombstone) must be left untouched, with no zombie fields and no version regression.
	 */
	logOnly?: boolean
}

/**
 * Raw version state of a materialized row, used for optimistic-concurrency
 * guarded applies. `null` means the row (or column value) was absent.
 */
export interface RowVersionState {
	version: string | null
	fieldVersions: string | null
}

/** A cascade or set-null a remote delete derived, folded as a provisional effect (RT-69). */
export interface ProvisionalSideEffect {
	type: 'delete' | 'update'
	collection: string
	recordId: string
	data: Record<string, unknown> | null
	previousData: Record<string, unknown> | null
	ruleId: string
}

/** Reads of one collection through a remote batch's transaction (see `RemoteApplyBatch.read`). */
export interface RemoteBatchCollectionReader {
	findById(id: string): Promise<CollectionRecord | null>
	where(conditions: WhereClause): {
		exec(): Promise<CollectionRecord[]>
		count(): Promise<number>
	}
}

/**
 * One delivery batch being applied in a single storage transaction (C3,
 * `Store.applyRemoteBatch`). Every write goes through {@link tx}; every operation and
 * retraction runs in its own savepoint, so a failing one is undone alone. Nothing is
 * published (notifications, events, version vector) until the transaction commits.
 */
export interface RemoteApplyBatch {
	/** The batch's transaction, for reads that must see the batch's own writes. */
	readonly tx: Transaction
	/**
	 * Optional (C3b): tell the batch which operations it is about to apply, so it reads
	 * what they need (log, fold states, rows) in a few queries instead of a dozen per
	 * operation. An operation not announced is applied exactly as before. Call it before
	 * the first `applyRemoteOperation` of those operations.
	 */
	prefetch(operations: readonly Operation[]): Promise<void>
	/**
	 * Write every statement the batch has buffered (steps whose writes cannot fail share one
	 * buffer and are sent together). Call it before a check that decides whether the batch may
	 * still commit: a check made before it does not cover the writes that are still waiting.
	 */
	flush(): Promise<void>
	/**
	 * Append and fold one remote operation (W7) in a savepoint. Rejects (with only this
	 * operation rolled back) when it cannot be applied.
	 */
	applyRemoteOperation(
		op: Operation,
		options?: Pick<ApplyRemoteOptions, 'onMergeTraces' | 'deliveryPosition'>,
	): Promise<ApplyResult>
	/** Hide a record a scope retraction removed from this view (see `Store.applyScopeRetraction`). */
	applyScopeRetraction(collection: string, recordId: string, position?: number): Promise<void>
	/** Fold a remote delete's provisional side effects (see `Store.applyProvisionalSideEffects`). */
	applyProvisionalSideEffects(
		parent: Operation,
		effects: ReadonlyArray<ProvisionalSideEffect>,
	): Promise<number>
	/** A materialized row as the batch sees it (its own writes included). */
	findMaterializedRow(collection: string, recordId: string): Promise<MaterializedRowSnapshot | null>
	/**
	 * Read a collection as the batch sees it (its own writes included), with exactly the
	 * queries `store.collection(name)` runs: `findById` (live records only) and
	 * `where(conditions).exec()` / `.count()`. For checks that must see the state right
	 * after one operation of the batch (the optimistic constraint check).
	 */
	read(collection: string): RemoteBatchCollectionReader
	/** Record quarantined operations (and the watermark advance) in the batch's transaction. */
	saveInboundQuarantine(
		entries: UnappliedOperation[],
		watermark?: {
			signature: string
			watermark: number
			completion?: OfflineCompletion
			anchor?: string
		},
	): Promise<void>
	/**
	 * Persist a view's delivery watermark in the batch's transaction, with the completion
	 * mark of a final batch and the delivery anchor (set in the same transaction).
	 */
	saveDeliveryWatermark(
		signature: string,
		watermark: number,
		completion?: OfflineCompletion,
		anchor?: string,
	): Promise<void>
	/**
	 * Run `effect` once the batch committed, in registration order with the store's own
	 * notifications. Dropped when the step that registered it (or the batch) rolls back.
	 */
	afterCommit(effect: () => void): void
}

/**
 * Snapshot of a materialized row, including soft-deleted records.
 */
export interface MaterializedRowSnapshot {
	/** Deserialized application record (excludes tombstone metadata). */
	record: CollectionRecord
	/** Whether the row is soft-deleted (_deleted = 1). */
	deleted: boolean
}

/**
 * Metadata row from _kora_meta table.
 */
export interface MetaRow {
	key: string
	value: string
}

/**
 * Version vector row from _kora_version_vector table.
 */
export interface VersionVectorRow {
	node_id: string
	sequence_number: number
}

/**
 * Whether resolved local writes are durable (`app.storage.writes`). `failing` after a
 * committed write could not be confirmed on durable storage (IndexedDB fallback only);
 * `permanent` means its snapshot lineage was superseded and nothing in this page can
 * prove it saved: reload before making more changes.
 */
export type WriteDurabilityState =
	| { readonly state: 'durable' }
	| {
			readonly state: 'failing'
			readonly permanent: boolean
			readonly since: number
			readonly message: string
	  }
