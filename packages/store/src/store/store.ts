import {
	CausalTracker,
	HybridLogicalClock,
	KORA_STORAGE_FORMAT,
	KoraError,
	assertOperationTransformCoverage,
	createVersionVector,
	deriveSideEffectOpId,
	deserializeFoldState,
	expandFieldVersionedOperations,
	finalizeSchema,
	foldPlanFingerprints,
	generateUUIDv7,
	isReservedNodeId,
	isServerNodeId,
	mismatchedFoldFields,
	operationSchemaView,
	quoteIdent,
	replayOperationsForRecord,
} from '@korajs/core'
import type {
	FoldState,
	HLCTimestamp,
	KoraEventEmitter,
	MergeTrace,
	OfflineCompletion,
	OfflineMarksSnapshot,
	OfflineUnitKey,
	Operation,
	OperationLog,
	OperationTransform,
	SchemaDefinition,
	SecretKeyProvider,
	VersionVector,
} from '@korajs/core'
import {
	currentWriteObserver,
	notifyWriteObserver,
	recordMatchesCollectionScope,
} from '@korajs/core/internal'
import { DDL_STATE_TABLE_SQL } from '../adapters/ddl-state'
import { readBackupManifest as readManifest } from '../backup/backup'
import type { BackupManifest, BackupOptions, RestoreOptions, RestoreResult } from '../backup/types'
import { Collection } from '../collection/collection'
import { compactOperationLog } from '../compaction/compact-operation-log'
import type { CompactionResult, CompactionStrategy } from '../compaction/types'
import {
	NodeOwnedByAnotherUserError,
	OptimisticLockError,
	SchemaVersionAheadError,
	StorageFormatAheadError,
	StoreNotOpenError,
	StoreReadOnlyError,
	WriteNotDurableError,
} from '../errors'
import { compactFoldedLog } from '../fold/compact-folded-log'
import { countsTwice } from '../fold/counts-twice'
import { LEGACY_BODIES_META_KEY, canonicalizeLegacyLogBodies } from '../fold/legacy-bodies'
import {
	COMPACTED_THROUGH_TABLE,
	type DeferredPrior,
	FOLD_MATERIALIZATION_CURRENT,
	FOLD_MATERIALIZATION_LEGACY,
	FOLD_MATERIALIZATION_META_KEY,
	FOLD_STATE_TABLE,
	FOLD_TABLES_DDL,
	RecordFolder,
	isCompacted,
} from '../fold/record-folder'
import {
	type KeptRecords,
	type RematerializationMode,
	rematerializeDatabase,
} from '../fold/rematerialize'
import { RemoteBatchPrefetch } from '../fold/remote-batch-prefetch'
import {
	LOG_QUARANTINE_TABLE,
	type LogIntegrityReport,
	scanLogIntegrity,
} from '../log-integrity/log-integrity'
import {
	type FieldVersions,
	effectiveFieldVersion,
	fieldVersionsForFields,
	parseFieldVersions,
	resolvePerFieldLww,
	serializeFieldVersions,
} from '../lww/field-versions'
import { isIncomingNewerThanRow, serializeRowVersion } from '../lww/row-version'
import { runSchemaMigrations } from '../migrations/run-migrations'
import {
	STORAGE_FORMAT_META_KEY,
	STORED_FORMAT_SQL,
	STORED_SCHEMA_VERSION_SQL,
	parseFormatAhead,
	parseSchemaAhead,
	storedSchemaVersion,
} from '../migrations/schema-ceiling'
import type { VersionGate } from '../multi-tab/version-gate'
import { WriteGate, type WriteScope } from '../multi-tab/write-gate'
import type { LocalMutationContext } from '../mutations/types'
import { isStorageFullError } from '../mutations/write-context'
import { OverlayController } from '../overlay/overlay-controller'
import type { ForeignApply } from '../overlay/pending-writes'
import { groupOrderKeys, readGroupBasesIfNeeded, trackGroup } from '../overlay/write-overlay'
import { QueryBuilder } from '../query/query-builder'
import {
	buildFieldFastForwardUpdateQuery,
	buildInsertQuery,
	buildLwwSoftDeleteQuery,
} from '../query/sql-builder'
import { RelationEnforcer } from '../relations/relation-enforcer'
import { buildReplaySnapshot } from '../replay/replay-to'
import type { ReplaySnapshot } from '../replay/replay-to'
import {
	type PurgeOutcome,
	SEED_TABLE_DDL,
	type SeedInput,
	type SeedMeta,
	type SeedOutcome,
	type SeedRow,
	listSeedsInTx,
	purgeSeedsInTx,
	seedRecordsInTx,
} from '../seed/seed-store'
import { SequenceManager } from '../sequences/sequence-manager'
import {
	SCOPE_ENTRY_NODE_ID,
	deserializeOperationWithCollection,
	deserializeRecord,
	isParentPlaceholder,
	serializeOperation,
	serializeRecord,
} from '../serialization/serializer'
import { ensureStoredTextCodec } from '../serialization/stored-text-migration'
import type { StagingMergeHost } from '../staging/staging-merge'
import { ReplicaEventBuffer, StagingReplica } from '../staging/staging-replica'
import {
	type RecordsChangeListener,
	SubscriptionManager,
} from '../subscription/subscription-manager'
import {
	type AdoptionSchedule,
	type LocalNodeRecord,
	type TerminalRejection,
	assignLocalNodePrincipal,
	confirmLocalNodePrincipal,
	dropLocalNode,
	ensureLocalSyncRecordTables,
	findAuthoredHere,
	findTerminalRejections,
	forgetLocalNode,
	listLocalNodes,
	loadAcceptedCycle,
	loadAdoptionSchedule,
	markLocalNodeAccepted,
	markLocalNodeRefused,
	noteReceivedUnderLocalNode,
	recallForgottenNodes,
	recordLocalNodeRefusedFor,
	recordTerminalRejections,
	registerLocalNode,
	retireLocalNode,
	reviveLocalNode,
	saveAdoptionSchedule,
	seedTerminalRejectionsOnce,
	setLocalNodePrincipal,
} from '../sync/local-sync-records'
import {
	clearOfflineMarks,
	deleteOfflineViewMarks,
	loadOfflineMarks,
	openOfflineUnit,
} from '../sync/offline-marks'
import {
	type NewOfflinePin,
	type OfflinePinWriteResult,
	type StoredOfflinePin,
	type StoredOfflinePinHold,
	addOfflinePinHold,
	ensureOfflinePin,
	ensureOfflinePinTables,
	keepOfflinePin,
	loadOfflinePinHolds,
	loadOfflinePins,
	markOfflinePinCompleted,
	pruneOfflinePinHolds,
	releaseOfflinePin,
	removeOfflinePinHold,
} from '../sync/offline-pins'
import type { ClockRebaseResult, RebaseOptions } from '../sync/rebase-unsynced-operations'
import {
	SERVER_FUTURE_TOLERANCE_MS,
	rebaseUnsyncedOperationsInLog,
} from '../sync/rebase-unsynced-operations'
import { renumberOperationRow, rewriteDependentsInTx } from '../sync/rehash-operation'
import type { ResequenceResult } from '../sync/rehash-operation'
import { repairQueue } from '../sync/repair-queue'
import { dropRewrittenQueueEntries } from '../sync/rotate-node-id'
import type { NodeRotationResult } from '../sync/rotate-node-id'
import { rotateUnsyncedOperationsInLog } from '../sync/rotate-node-id'
import type { UnappliedOperation } from '../sync/sync-durability'
import { rebaseUnappliedOperations } from '../sync/sync-durability'
import {
	ensureUnappliedTable,
	loadAcceptedDownlinkScope,
	loadOwnAckedThrough,
	loadOwnSharedThrough,
	loadUnappliedOperations,
	removeUnappliedOperations,
	saveAcceptedDownlinkScope,
	saveOwnAckedThrough,
	saveUnappliedOperations,
	saveUnappliedOperationsInTx,
} from '../sync/sync-durability'
import {
	DELIVERY_ANCHOR_META_PREFIX,
	DELIVERY_WATERMARK_META_KEY,
	DELTA_CURSOR_META_KEY,
	NODE_TOKEN_META_KEY,
	collectOperationsAheadOfServer,
	deleteDeliveryWatermark,
	isHistoryRecoveryPending,
	loadAllDeliveryWatermarks,
	loadAuthoritativeNodeIds,
	loadDeliveryWatermark,
	loadDeltaCursor,
	loadHistoryEpoch,
	loadLastAckedServerVector,
	loadNodeToken,
	loadRevokedAuthoritativeNodeIds,
	mergeVersionVectors,
	nodeTokenKey,
	saveAuthoritativeNodeIds,
	saveDeliveryWatermark,
	saveDeliveryWatermarkInTx,
	saveDeltaCursor,
	saveHistoryEpoch,
	saveLastAckedServerVector,
	saveNodeToken,
	saveRevokedAuthoritativeNodeIds,
} from '../sync/sync-state'
import {
	type TransactionCommitOptions,
	TransactionContext,
	type TransactionRegistrar,
} from '../transaction/transaction-context'
import { WriteBehindTransaction } from '../transaction/write-behind'
import type { WriteDurabilityState, WriteOptions } from '../types'
import type {
	ApplyRemoteOptions,
	ApplyResult,
	LocalMutationHandler,
	MaterializedRowSnapshot,
	MetaRow,
	OperationRow,
	ProvisionalSideEffect,
	RawCollectionRow,
	RemoteApplyBatch,
	RemoteBatchCollectionReader,
	RowVersionState,
	StorageAdapter,
	StoreConfig,
	StoreIsolation,
	Transaction,
	VersionVectorRow,
} from '../types'
import {
	loadClockFloor,
	raiseClockMark,
	serverHoldsStampAfter,
	settleClockMark,
} from './clock-floor'
import {
	CLOCK_NOISE_MS,
	DeviceTime,
	StoreClock,
	ensureClockTables,
	loadMeasuredClock,
	noteTimedThrough,
} from './device-time'
import { dropLegacyIndexes } from './legacy-indexes'
import {
	acquireNodeLock,
	acquireNodeLockGranted,
	isNodeLockHeld,
	nodeLockName,
	tryAcquireNodeLock,
} from './node-lock'
import { relaxValueDomainConstraints } from './relax-constraints'
import { allocateNextSequenceInTransaction } from './sequence-allocator'
import {
	SEQ_CONFLICTS_TABLE,
	insertConflictRow,
	isOperationLogged,
	loadRetainedConflictRows,
	repairSequenceUniqueness,
} from './sequence-repair'
import { savePerTabNodeId } from './tab-node-id'
import { resolvePerTabNodeId } from './tab-node-id'

/**
 * Store is the main orchestrator. It owns a schema, a storage adapter,
 * a clock, and a subscription manager. It creates Collection instances
 * for each schema collection, and provides the sync contract via
 * applyRemoteOperation and getOperationRange.
 *
 * @example
 * ```typescript
 * const store = new Store({ schema, adapter })
 * await store.open()
 * const todo = await store.collection('todos').insert({ title: 'Hello' })
 * await store.close()
 * ```
 */
/** `_kora_meta` key: per-collection fold plan fingerprints the rows were folded with (RT-63). */
const FOLD_PLAN_META_KEY = 'fold_plan_fingerprints'
/** Parse a stored eviction report; anything unreadable is no report. */
function parseStoredEviction(
	raw: string | null,
): import('../adapters/storage-evidence').StorageEviction | null {
	if (raw === null) return null
	try {
		const parsed = JSON.parse(raw) as Partial<
			import('../adapters/storage-evidence').StorageEviction
		> | null
		if (
			parsed === null ||
			typeof parsed !== 'object' ||
			typeof parsed.dbName !== 'string' ||
			typeof parsed.detectedAt !== 'number' ||
			!Array.isArray(parsed.evidence) ||
			typeof parsed.lostWrites?.count !== 'number'
		) {
			return null
		}
		return {
			dbName: parsed.dbName,
			detectedAt: parsed.detectedAt,
			lastOpenedAt: typeof parsed.lastOpenedAt === 'number' ? parsed.lastOpenedAt : null,
			evidence: parsed.evidence.filter(
				(item): item is 'manifest' | 'localStorage' =>
					item === 'manifest' || item === 'localStorage',
			),
			lostWrites: { count: parsed.lostWrites.count, certain: parsed.lostWrites.certain === true },
		}
	} catch {
		return null
	}
}

/** `_kora_meta` key: this database's epoch, written once its first durable open completed. */
const DB_EPOCH_META_KEY = 'db_epoch'
/** `_kora_meta` key: a detected storage loss the app has not acknowledged yet (JSON). */
const STORAGE_EVICTED_META_KEY = 'storage_evicted'
/** `_kora_meta` key: a full resync was requested to settle row snapshots (RT-68). */
const SNAPSHOT_RESYNC_META_KEY = 'fold_snapshot_resync'
/**
 * Node id of provisional side effects (RT-69). In the reserved `kora:` namespace: no
 * device authors under it, and its effects never enter the log or the upload queue.
 */
const PROVISIONAL_NODE_ID = 'kora:provisional'

/** How long opening a store on a pinned node waits for a repair of that node to finish. */
const PINNED_NODE_LOCK_WAIT_MS = 60_000

/** A node id this client must never author under (RT-61): Kora's reserved namespace. */
export class ReservedNodeIdError extends KoraError {
	constructor(nodeId: string, source: string) {
		super(
			`Node id "${nodeId}" (${source}) is in Kora's reserved "kora:" namespace; devices never author under it.`,
			'RESERVED_NODE_ID',
			{ nodeId, source, fix: 'Configure a node id that does not start with "kora:".' },
		)
		this.name = 'ReservedNodeIdError'
	}
}

/**
 * Per collection, the record ids that own quarantined log rows (RT-68); a
 * quarantined row whose record id cannot be read keeps its whole collection.
 */
async function loadQuarantinedRecords(adapter: StorageAdapter): Promise<KeptRecords> {
	const records = new Map<string, Set<string>>()
	const collections = new Set<string>()
	const exists = await adapter.query<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
		[LOG_QUARANTINE_TABLE],
	)
	if (exists.length === 0) return { records, collections }
	const rows = await adapter.query<{ collection: string; row_json: string }>(
		`SELECT collection, row_json FROM ${LOG_QUARANTINE_TABLE}`,
	)
	for (const row of rows) {
		let recordId: unknown = null
		try {
			recordId = (JSON.parse(row.row_json) as { record_id?: unknown }).record_id
		} catch {
			recordId = null
		}
		if (typeof recordId === 'string' && recordId.length > 0) {
			const set = records.get(row.collection) ?? new Set<string>()
			set.add(recordId)
			records.set(row.collection, set)
		} else {
			collections.add(row.collection)
		}
	}
	return { records, collections }
}

/** Collections whose stored fold states hold a field of another fold kind than the schema's. */
async function collectionsWithMismatchedStates(
	adapter: StorageAdapter,
	schema: SchemaDefinition,
): Promise<string[]> {
	const out: string[] = []
	for (const collection of Object.keys(schema.collections)) {
		const rows = await adapter.query<{ state: string }>(
			`SELECT state FROM ${FOLD_STATE_TABLE} WHERE collection = ?`,
			[collection],
		)
		for (const row of rows) {
			let state: FoldState
			try {
				state = deserializeFoldState(row.state)
			} catch {
				continue
			}
			if (mismatchedFoldFields(state, schema).length > 0) {
				out.push(collection)
				break
			}
		}
	}
	return out
}

/**
 * Make `nodeId` the database's node id (`_kora_meta.node_id`). The unkeyed legacy node
 * token belongs to the node id it replaces, so it moves to that node's own key first:
 * it must never be presented as the new node's token.
 */
/** Parent ids looked up per query by a delivery batch (under SQLite's variable limit). */
const PARENT_LOOKUP_CHUNK = 400

async function moveDatabaseNodeId(tx: Transaction, nodeId: string): Promise<void> {
	const meta = await tx.query<MetaRow>("SELECT value FROM _kora_meta WHERE key = 'node_id'")
	const previous = meta[0]?.value
	if (previous === nodeId) return
	const legacy = await tx.query<MetaRow>('SELECT value FROM _kora_meta WHERE key = ?', [
		NODE_TOKEN_META_KEY,
	])
	if (legacy[0] && previous) {
		await tx.execute('INSERT OR IGNORE INTO _kora_meta (key, value) VALUES (?, ?)', [
			nodeTokenKey(previous),
			legacy[0].value,
		])
	}
	await tx.execute('DELETE FROM _kora_meta WHERE key = ?', [NODE_TOKEN_META_KEY])
	await tx.execute("INSERT OR REPLACE INTO _kora_meta (key, value) VALUES ('node_id', ?)", [nodeId])
}

/** Result of {@link Store.bindPrincipal} (RT-42). */
export interface PrincipalBinding {
	/** The node id local writes use from now on. */
	nodeId: string
	/** The node id in use before the call. */
	previousNodeId: string
	/** The store moved to another node id. */
	switched: boolean
	/** The node id is pinned and belongs to another user: nothing may upload it now. */
	conflict: boolean
}

/** `_kora_meta` key prefix of the records an access narrowing kept (per collection). */
const ACCESS_NARROWING_META_PREFIX = 'access_narrowing_kept:'

/** What an access narrowing remembers of a collection: its scope, the records it kept and those a server retracted. */
interface KeptOutsideNarrowing {
	scope: Record<string, unknown> | null
	kept: string[]
	retracted?: string[]
	/**
	 * The delivery view (signature) the narrowing was for. A list is judged only under that view:
	 * under another, its records may be inside the scope. Absent: stored before views were tagged.
	 */
	view?: string
}

/** Thrown inside a transaction to roll it back when the delivery it is for no longer stands. */
class StaleStoreWrite extends KoraError {
	constructor() {
		super('The delivery position moved before the write committed', 'STALE_STORE_WRITE')
		this.name = 'StaleStoreWrite'
	}
}

/** `_kora_meta` key of the access read rules' key the device was last re-scoped under. */
const ACCESS_RULES_KEY_META_KEY = 'access_rules_key'

/** What the transactional part of a W7 remote apply did (published after commit). */
interface FoldedApplyOutcome {
	duplicate: boolean
	revived: boolean
	traces: MergeTrace[]
}

/** Whether an IndexedDB durability failure permanently retired this store's lineage. */
function isSnapshotSuperseded(error: unknown): boolean {
	let current: unknown = error
	const seen = new Set<unknown>()
	while (typeof current === 'object' && current !== null && !seen.has(current)) {
		seen.add(current)
		const candidate = current as { context?: unknown; cause?: unknown }
		if (
			typeof candidate.context === 'object' &&
			candidate.context !== null &&
			'code' in candidate.context &&
			(candidate.context as { code?: unknown }).code === 'SNAPSHOT_SUPERSEDED'
		) {
			return true
		}
		current = candidate.cause
	}
	return false
}

/** `_kora_meta` key prefix of a view's delivery anchor; the view signature follows it. */

/** Meta key: every collection table was relaxed (RT-101); later opens skip the check. */
const VALUE_DOMAIN_RELAXED_META_KEY = 'value_domain_relaxed'

export class Store implements OperationLog {
	private writeDurabilityFailing = false
	private writeDurabilitySince = 0
	private writeDurabilityMessage = ''
	/** A superseded IndexedDB lineage can never become durable in this store instance. */
	private writeDurabilityPermanentlyFailed = false
	private opened = false
	private nodeId = ''
	/** Records an access narrowing kept for their unsent writes (loaded lazily). */
	private keptOutsideNarrowing: Map<
		string,
		{ scope: Record<string, unknown> | null; kept: string[]; retracted?: string[] }
	> | null = null
	private sequenceNumber = 0
	private versionVector: VersionVector = createVersionVector()
	private clock: HybridLogicalClock | null = null
	/** The time of this device; outlives the node's clock, which a node switch replaces. */
	private readonly deviceTime = new DeviceTime()
	private collections = new Map<string, Collection>()
	private subscriptionManager: SubscriptionManager
	private sequenceManager: SequenceManager | null = null

	private readonly schema: SchemaDefinition
	private readonly adapter: StorageAdapter
	/**
	 * Admits this store's writes until the tab is superseded by a newer build of the app
	 * (version gate, section 5): then every write entry point refuses with
	 * `BuildSupersededError` and retirement waits for every write it admitted.
	 */
	private readonly writeGate = new WriteGate()
	private readonly configNodeId: string | undefined
	/** The one user this database belongs to (`StoreConfig.databaseOwner`), or null. */
	private readonly databaseOwner: string | null
	/** The owner of the pinned node while it belongs to another user than the signed-in one (F9). */
	private pinnedNodeOwnedBy: string | null = null
	/** The sync server refused the pinned node as another user's (F9). */
	private pinnedNodeRefusedByServer = false
	/** Set while the app must not write locally ({@link setReadOnly}). */
	private readOnlyReason: string | null = null
	/** The user of the last {@link bindPrincipal}. */
	private signedInPrincipal: string | null = null
	/**
	 * Delivery positions of operations the sync engine is about to apply, by operation id
	 * (see {@link noteDeliveryPosition}); `replay` marks a quarantine replay.
	 */
	private readonly deliveryPositions = new Map<
		string,
		{ position?: number; replay: boolean; isCurrent?: () => boolean }
	>()
	/** Who `stamp('userId')` fields are filled with: the signed-in user, null when signed out. */
	private stampingUser: string | null = null
	private readonly dbName: string
	private readonly isolation: StoreIsolation
	private readonly emitter: KoraEventEmitter | null
	private localMutationHandler: LocalMutationHandler | null
	/**
	 * The instant-updates overlay of this store (S4), or null (the default). It is created
	 * here, per store, from `StoreConfig.instantUpdates`; nothing outside the store holds a
	 * process-wide one.
	 */
	private readonly overlayController: OverlayController | null
	private relationEnforcer: RelationEnforcer | null = null
	private causalTracker: CausalTracker | null = null
	private readonly secretKeyProvider: SecretKeyProvider | undefined
	/** Releases the per-tab node lock (RT-40); null when none is held. */
	private releaseNodeLock: (() => Promise<void>) | null = null
	/** How rows are materialized ({@link StoreConfig.materialization}). */
	private readonly materialization: 'fold' | 'legacy'
	/** The W7 record fold; null under legacy materialization. */
	private readonly folder: RecordFolder | null
	/** True once every row of the database is a materialization of its fold state. */
	private foldActive = false
	private foreignKeyIndex: Map<string, Array<{ field: string; to: string }>> | null = null
	/**
	 * How many seeds the database holds (0 almost always). The remote-apply path asks only when
	 * it is not zero, so a database without seeds pays nothing per operation.
	 */
	private seedCount = 0
	/** Schema transforms applied at fold time (RT-84); never to stored operations. */
	private readonly operationTransforms: readonly OperationTransform[]
	/** Largest operation a local write may produce (RT-86); default in the write path. */
	private readonly maxOperationBytes: number | undefined
	/** The version gate this store's writes follow (configured, or the adapter's). */
	private readonly versionGate: VersionGate | null

	constructor(config: StoreConfig) {
		// A schema from the first-paint `defineSchema` is completed and validated here.
		finalizeSchema(config.schema)
		this.materialization = config.materialization ?? 'fold'
		this.operationTransforms = config.operationTransforms ?? []
		this.maxOperationBytes = config.maxOperationBytes
		this.folder =
			this.materialization === 'fold'
				? new RecordFolder(config.schema, this.operationTransforms)
				: null
		this.schema = config.schema
		this.adapter = config.adapter
		const versionGate = config.versionGate ?? config.adapter.getVersionGate?.() ?? null
		// The same instance the write gate follows decides close-time draining (an injected
		// gate on an adapter that does not expose one, e.g. better-sqlite3 or Tauri).
		this.versionGate = versionGate
		if (versionGate) {
			versionGate.onSuperseded(({ current, newer }) =>
				this.writeGate.close({ currentBuild: current.build, newerBuild: newer.build }),
			)
			versionGate.addRetireStep('drain', () => this.writeGate.drain())
		}
		this.configNodeId = config.nodeId
		this.databaseOwner =
			typeof config.databaseOwner === 'string' && config.databaseOwner.length > 0
				? config.databaseOwner
				: null
		this.dbName = config.dbName ?? 'kora-db'
		this.isolation = config.isolation ?? 'shared'
		this.emitter = config.emitter ?? null
		this.localMutationHandler = config.localMutationHandler ?? null
		this.secretKeyProvider = config.secretKeyProvider
		const instantUpdates = config.instantUpdates
		this.overlayController =
			instantUpdates === undefined || instantUpdates === false
				? null
				: new OverlayController({
						options: instantUpdates === true ? {} : instantUpdates,
						adapter: config.adapter,
						emit: (event) => this.emitter?.emit(event),
						writesRefused: () => config.adapter.refusesWrites?.() ?? false,
						// A decided unknown outcome has no commit to announce it: re-run the queries.
						refresh: (collection) => this.subscriptionManager.invalidateFromPeer(collection),
						...(config.instantUpdatesInternals
							? { internals: config.instantUpdatesInternals }
							: {}),
					})
		this.subscriptionManager = new SubscriptionManager({
			onQuerySubscribed: config.onQuerySubscribed,
			// Instant-UI overlay: null (every overlay path inert) unless the store has one.
			pendingWrites: () => this.overlayController?.registry ?? null,
			// A successful SQL read proves the adapter answers: decide writes whose commit
			// answer was lost (M2).
			...(this.overlayController
				? {
						onRead: (collection: string) => {
							if (this.overlayController?.registry.unknownEntries(collection).length) {
								void this.overlayController.resolveUnknown(collection)
							}
						},
						onPatched: (info: {
							queryId: string
							collection: string
							resultCount: number
							durationMs: number
						}) => this.emitter?.emit({ type: 'query:patched', ...info }),
					}
				: {}),
			getDefinition: (collection) => this.schema.collections[collection],
			// STORE-12: every subscription failure is observable (DevTools, app listeners).
			onQueryError: (failure) => {
				const code =
					failure.error instanceof KoraError ? failure.error.code : failure.error.name || 'Error'
				this.emitter?.emit({
					type: 'query:error',
					queryId: failure.queryId,
					collection: failure.collection,
					phase: failure.phase,
					code,
					message: failure.error.message,
				})
			},
		})
	}

	/**
	 * Open the store: initialize the database, load or generate a node ID,
	 * restore the sequence number and version vector, and create Collection instances.
	 */
	async open(): Promise<void> {
		this.keptOutsideNarrowing = null
		try {
			await this.adapter.open(this.schema)
		} catch (error) {
			const formatAhead =
				error instanceof StorageFormatAheadError
					? { stored: error.storedFormat, code: error.codeFormat }
					: parseFormatAhead(error)
			if (formatAhead !== null) throw this.formatAhead(formatAhead.stored)
			const ahead =
				error instanceof SchemaVersionAheadError
					? { stored: error.storedVersion, code: error.codeVersion }
					: parseSchemaAhead(error)
			if (ahead !== null) throw this.schemaAhead(ahead.stored)
			throw error
		}
		try {
			await this.openOverAdapter()
		} catch (error) {
			// The adapter is open (and in a browser holds the leader and version gate locks):
			// a store that failed to open releases it, so no tab waits on a tab that never
			// became usable.
			await this.adapter.close().catch(() => undefined)
			throw error
		}
		this.opened = true
		try {
			// A replace restore that stopped between its transaction and re-applying this
			// device's unsynced writes journaled them: apply them now.
			const journal = await this.adapter.query<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_kora_restore_pending'",
			)
			if (journal.length > 0) {
				const { replayInterruptedRestore } = await import('../backup/restore')
				await replayInterruptedRestore(this.adapter, (operation) =>
					this.applyRemoteOperation(operation),
				)
			}
		} catch (error) {
			this.opened = false
			await this.adapter.close().catch(() => undefined)
			throw error
		}
	}

	/** The part of {@link open} that runs once the adapter is open. */
	private async openOverAdapter(): Promise<void> {
		// A database with neither a node id nor an epoch was created by THIS open: checked
		// before anything below writes either (storage-loss detection, offline-readiness
		// design 6.1). Only adapters that keep evidence outside the database are asked.
		const evidence = this.adapter.getStorageEvidence?.() ?? null
		const createdByThisOpen = evidence !== null && (await this.isDatabaseNew())
		// A database a build with a newer storage format opened is refused the same way,
		// before anything here writes to it (version gate, section 3).
		const storedFormat = storedSchemaVersion(
			await this.adapter.query<{ value: unknown }>(STORED_FORMAT_SQL),
		)
		if (storedFormat > KORA_STORAGE_FORMAT) {
			await this.adapter.close().catch(() => undefined)
			throw this.formatAhead(storedFormat)
		}
		// A database a newer build already migrated is refused before anything here writes
		// to it (RT-109). The DDL executors refuse it before their DDL; this also covers
		// adapters that restore their data after it (the IndexedDB fallback).
		const stored = storedSchemaVersion(
			await this.adapter.query<{ value: unknown }>(STORED_SCHEMA_VERSION_SQL),
		)
		if (stored > this.schema.version) {
			await this.adapter.close().catch(() => undefined)
			throw this.schemaAhead(stored)
		}
		if (stored > 0 && stored < this.schema.version) {
			// A migration will run (it can rebuild tables, dropping their indexes): clear the DDL
			// fingerprint first, so the next open re-applies the full DDL even if this one stops
			// part way (see applyDdlUnlessUnchanged in the SQLite WASM worker).
			await this.adapter.execute(DDL_STATE_TABLE_SQL)
			await this.adapter.execute('DELETE FROM _kora_ddl_state')
			// A migration can bring back a table an older release wrote (a collection re-added):
			// check every table again.
			await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [
				VALUE_DOMAIN_RELAXED_META_KEY,
			])
		}
		if (storedFormat < KORA_STORAGE_FORMAT) {
			// Written once per format change, by the first build that uses it; never lowered.
			await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
				STORAGE_FORMAT_META_KEY,
				String(KORA_STORAGE_FORMAT),
			])
		}
		await this.adapter.execute(
			'CREATE TABLE IF NOT EXISTS _kora_scope_retractions (collection TEXT NOT NULL, record_id TEXT NOT NULL, position REAL, PRIMARY KEY (collection, record_id))',
		)
		// The delivery position the record was hidden at (null: unknown, a marker from an
		// older client or a retraction without one). It decides which operations show the
		// record again (see scopeVisibilityAfter).
		const retractionColumns = await this.adapter.query<{ name: string }>(
			'PRAGMA table_info(_kora_scope_retractions)',
		)
		if (!retractionColumns.some((column) => column.name === 'position')) {
			await this.adapter.execute('ALTER TABLE _kora_scope_retractions ADD COLUMN position REAL')
		}
		for (const ddl of FOLD_TABLES_DDL) await this.adapter.execute(ddl)
		await this.adapter.execute(SEED_TABLE_DDL)
		await this.refreshSeedCount()
		// Local-only tables of `app.offline.keep()` (pins and component holds).
		await ensureOfflinePinTables(this.adapter)
		// Which journaled writes (writes made before the store opened) already reached this
		// store. Local only, never synced; written in the same transaction as the write.
		await this.adapter.execute(
			'CREATE TABLE IF NOT EXISTS _kora_journal_applied (op_key TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
		)
		this.foldActive = false

		// Tables created before beta.13 restate enum membership and requiredness as CHECK /
		// NOT NULL constraints that cannot evolve with the schema: rebuild them once without
		// (RT-101). Validation is the single authority for the value domain.
		// Once every table is relaxed it stays relaxed (this release creates no such
		// constraints), so later opens skip reading every table's catalog. A database an earlier
		// release wrote has no mark and is checked.
		if ((await this.readMeta(VALUE_DOMAIN_RELAXED_META_KEY)) !== '1') {
			await relaxValueDomainConstraints(this.adapter, this.schema)
			await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
				VALUE_DOMAIN_RELAXED_META_KEY,
				'1',
			])
		}
		// Indexes named under the old, colliding scheme are replaced (STORE-15).
		await dropLegacyIndexes(this.adapter, this.schema)

		// Load or generate node ID
		const persistedNodeId = await this.readPersistedNodeId()
		this.nodeId = await this.loadOrGenerateNodeId()
		// Every node id this database authors under is registered (RT-38, RT-40).
		await registerLocalNode(this.adapter, this.nodeId)
		// A queue entry an earlier release left under an id a rotation already re-authored
		// (a crash between its two steps) is dropped: the queue holds the new copy.
		await dropRewrittenQueueEntries(this.adapter)
		// So is one whose operation the log holds under another id, or not at all.
		await repairQueue(this.adapter, Object.keys(this.schema.collections))
		await this.registerUnregisteredAuthors(persistedNodeId)
		const ownNodeIds = await this.retireMovedPinnedNode(persistedNodeId)

		// Log integrity first (W8 step 0): repair rows an earlier release damaged and
		// quarantine the unrecoverable ones, before anything reads or folds the log.
		await this.scanLog('quick')

		// (node_id, sequence_number) is unique in the operation log: repair any
		// duplicates an earlier version wrote, then enforce it with an index (W6).
		await repairSequenceUniqueness(this.adapter, this.schema, ownNodeIds)
		// The terminal rejections an earlier release kept only in the app's list become
		// durable markers (RT-36).
		await seedTerminalRejectionsOnce(this.adapter)
		// Raw-string columns use the lossless stored-text codec (RT-65); rows written
		// before it get their U+FFFF re-encoded once, before anything reads them.
		await ensureStoredTextCodec(this.adapter, this.schema)
		if (this.isolation === 'per-tab' && !this.configNodeId) {
			// A live tab holds its node's lock, so a later tab adopts the node's unsynced
			// writes only after this tab is gone (RT-40).
			this.releaseNodeLock = acquireNodeLock(nodeLockName(this.dbName, this.nodeId))
		} else if (this.configNodeId !== undefined) {
			// A pinned node (an auth device id) is shared by this database's tabs: each holds
			// it shared, so a repair of the node after the database moved off it (a shared
			// browser's next account) never runs while a tab still writes under it.
			// The grant is awaited: a request queued behind a repair's exclusive lock is not a hold,
			// and a tab that wrote meanwhile would upload the operations the repair is re-authoring.
			const granted = await acquireNodeLockGranted(
				nodeLockName(this.dbName, this.nodeId),
				'shared',
				PINNED_NODE_LOCK_WAIT_MS,
			)
			if (!granted) {
				throw new KoraError(
					`Another tab is repairing the local node "${this.nodeId}" and did not finish within ${PINNED_NODE_LOCK_WAIT_MS / 1000} seconds. Nothing was written. Close the other tab or reload this one to try again.`,
					'NODE_REPAIR_IN_PROGRESS',
					{ nodeId: this.nodeId, waitedMs: PINNED_NODE_LOCK_WAIT_MS },
				)
			}
			this.releaseNodeLock = granted
		}
		await ensureClockTables(this.adapter, Object.keys(this.schema.collections), this.nodeId)
		this.deviceTime.start(await loadMeasuredClock(this.adapter))
		this.clock = new StoreClock(this.nodeId, this.deviceTime)
		// Everything this device has seen, whatever its physical clock says today: a flat
		// battery, a corrected clock or a time step must not make a new change sort before
		// the value it changes. Before the migrations below, whose backfills are writes too.
		const seen = await loadClockFloor(this.adapter, this.schema)
		if (seen !== null) this.clock.restore(seen)
		this.causalTracker = new CausalTracker()

		// The fold is active for writes as soon as the database's rows are known to be
		// fold materializations (W7); a pre-W7 database is re-materialized after its
		// schema migrations, whose backfills then write the legacy way.
		if (this.folder) {
			this.folder.setAuthoritativeNodeIds((await loadAuthoritativeNodeIds(this.adapter)) ?? [])
			this.foldActive =
				(await this.readMeta(FOLD_MATERIALIZATION_META_KEY)) === FOLD_MATERIALIZATION_CURRENT
		}

		// Run schema migrations if needed. Backfills write operations through the local
		// write path, so the node id and clock must exist first (STORE-13).
		try {
			// Transforms that cannot read the stored log would fold those operations as
			// absent and erase them from their records: refuse to open instead (RT-103).
			await this.assertTransformCoverage()
			await this.runMigrationsIfNeeded()
			await this.ensureLegacyBodiesCanonical()
			await this.ensureMaterialization()
		} catch (error) {
			this.releaseNodeLock?.()
			this.releaseNodeLock = null
			throw error
		}

		// Initialize sequence manager
		this.sequenceManager = new SequenceManager(this.adapter, this.nodeId)

		// Load sequence number and version vector
		this.sequenceNumber = await this.loadSequenceNumber()
		this.versionVector = await this.loadVersionVector()

		// Create RelationEnforcer if the schema has relations.
		// The enforcer is shared across all Collection instances so that
		// cascading deletes can cross collection boundaries.
		const hasRelations = Object.keys(this.schema.relations).length > 0
		this.relationEnforcer = hasRelations ? new RelationEnforcer({ schema: this.schema }) : null

		// Create collection instances
		for (const [name, definition] of Object.entries(this.schema.collections)) {
			const col = new Collection(
				name,
				definition,
				this.schema,
				this.adapter,
				this.clock,
				this.nodeId,
				(collectionName, operation) => this.publishLocalOperation(collectionName, operation),
				this.relationEnforcer,
				this.localMutationHandler,
				this.causalTracker,
				this.secretKeyProvider,
				(error) => this.reportStorageError(error),
				(error, operationIds) => this.reportWriteDurabilityError(error, operationIds),
				() => this.reportWriteDurabilityRestored(),
				() => this.activeFold(),
				this.maxOperationBytes,
				() => this.assertLocalWriteAllowed(),
				() => this.stampingUser,
				this.overlayController?.overlay,
			)
			this.collections.set(name, col)
		}
		await this.finishStorageEvidence(evidence, createdByThisOpen)
	}

	/** True when `_kora_meta` holds neither a node id nor an epoch: the database is new. */
	private async isDatabaseNew(): Promise<boolean> {
		try {
			const rows = await this.adapter.query<{ key: string }>(
				'SELECT key FROM _kora_meta WHERE key IN (?, ?)',
				['node_id', DB_EPOCH_META_KEY],
			)
			return rows.length === 0
		} catch {
			// Unreadable: never claim a database is new (that would report a loss).
			return false
		}
	}

	/**
	 * After the first durable open: report a vanished database, give this one an epoch, and
	 * refresh the evidence kept outside it. Never fails the open: evidence is advisory.
	 */
	private async finishStorageEvidence(
		evidence: import('../adapters/storage-evidence').StorageEvidence | null,
		createdByThisOpen: boolean,
	): Promise<void> {
		this.storageEvidence = evidence
		if (evidence === null) return
		try {
			const eviction = createdByThisOpen ? evidence.detectEviction() : null
			if (eviction !== null) {
				this.storageEviction = eviction
				// Durable until acknowledged: a reload before the app told the user keeps it.
				await this.writeMeta(STORAGE_EVICTED_META_KEY, JSON.stringify(eviction))
			} else {
				this.storageEviction = parseStoredEviction(await this.readMeta(STORAGE_EVICTED_META_KEY))
			}
			let epoch = await this.readMeta(DB_EPOCH_META_KEY)
			if (epoch === null) {
				epoch = generateUUIDv7()
				await this.writeMeta(DB_EPOCH_META_KEY, epoch)
			}
			await evidence.recordEpoch(epoch, createdByThisOpen)
			if (eviction !== null) {
				this.emitter?.emit({
					type: 'store:storage-evicted',
					dbName: this.dbName,
					detectedAt: eviction.detectedAt,
					lastOpenedAt: eviction.lastOpenedAt,
					evidence: eviction.evidence,
					lostWrites: eviction.lostWrites,
					message: `The local database "${this.dbName}" existed on this device and its storage was deleted${
						eviction.lostWrites.count > 0
							? `; ${eviction.lostWrites.certain ? '' : 'at least '}${eviction.lostWrites.count} write(s) that only it held are lost`
							: ''
					}. It was reopened empty and will sync again.`,
				})
			}
		} catch (error) {
			console.warn(`[kora] Could not update the storage evidence of "${this.dbName}":`, error)
		}
	}

	/**
	 * A detected loss of this database's storage (`store:storage-evicted`) the app has not
	 * acknowledged yet, or null.
	 */
	getStorageEviction(): import('../adapters/storage-evidence').StorageEviction | null {
		return this.storageEviction
	}

	/** The app told the user about the storage loss: forget it, durably. */
	async acknowledgeStorageEviction(): Promise<void> {
		this.ensureOpen()
		if (this.storageEviction === null) return
		this.storageEviction = null
		await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [STORAGE_EVICTED_META_KEY])
	}

	/** Whether the adapter keeps storage-loss evidence for this database (browser, durable). */
	hasStorageEvidence(): boolean {
		return this.storageEvidence !== null
	}

	/**
	 * Record how many writes only this device holds, next to the database (storage
	 * manifest), so a vanished database can say what it lost. `exact` is true when no write
	 * follows this recording. A no-op on adapters that keep no evidence.
	 */
	async recordUnsyncedWrites(count: number, exact: boolean): Promise<void> {
		await this.storageEvidence?.recordUnsynced(count, exact)
	}

	/**
	 * Before a close, while this tab retires for a newer build (version gate, section 5 step
	 * 4): wait for every admitted write, then make them durable or throw `PersistenceError`
	 * (`context.code: 'UNSAVED_WRITES'`) with everything still open. A no-op otherwise.
	 * `app.close()` calls it before it tears anything down.
	 */
	async prepareClose(): Promise<void> {
		const gate = this.versionGate
		if (!gate?.isSuperseded() || gate.getState() !== 'retiring') return
		await this.writeGate.drain()
		await gate.assertClosable()
	}

	/**
	 * Close the store: clear subscriptions and close the adapter.
	 */
	async close(): Promise<void> {
		await this.prepareClose()
		this.overlayController?.dispose()
		this.subscriptionManager.clear()
		this.collections.clear()
		this.opened = false
		try {
			await this.adapter.close()
		} finally {
			const release = this.releaseNodeLock
			this.releaseNodeLock = null
			await release?.()
		}
	}

	/**
	 * Check the operation log (W8 step 0): every row must round-trip through the
	 * canonical operation serializer. Rows an earlier release damaged in a recoverable
	 * way (a JSON-encoded timestamp written by a beta.12 backup restore) are repaired;
	 * unrecoverable rows move to the quarantine table, where no fold reads them. Also
	 * reports sequence gaps in this database's own nodes (compaction, a lost tail).
	 *
	 * The store runs a quick variant (SQL prefilter) on every open. Rebuilding state from
	 * the log must only run on a `clean` report.
	 *
	 * @param options - `repair: false` only reports; `mode: 'quick'` checks only the rows
	 *   a SQL prefilter flags (default `'full'`: every row)
	 * @returns The integrity report; emits `store:log-integrity` when rows changed
	 */
	async verifyLogIntegrity(options?: {
		repair?: boolean
		mode?: 'full' | 'quick'
	}): Promise<LogIntegrityReport> {
		this.ensureOpen()
		return this.scanLog(options?.mode ?? 'full', options?.repair ?? true)
	}

	private async scanLog(mode: 'full' | 'quick', repair = true): Promise<LogIntegrityReport> {
		const localNodeIds = (await listLocalNodes(this.adapter)).map((node) => node.nodeId)
		const report = await scanLogIntegrity(this.adapter, this.schema, {
			mode,
			repair,
			localNodeIds,
		})
		if (repair && (report.repaired.length > 0 || report.newlyQuarantined.length > 0)) {
			this.emitter?.emit({
				type: 'store:log-integrity',
				dbName: this.dbName,
				repaired: report.repaired.length,
				quarantined: report.newlyQuarantined.length,
				gaps: report.gaps.length,
				clean: report.clean,
				message: `Operation log of "${this.dbName}": ${report.repaired.length} row(s) repaired, ${report.newlyQuarantined.length} row(s) quarantined (${LOG_QUARANTINE_TABLE}).`,
			})
		}
		return report
	}

	/**
	 * Get a Collection instance for CRUD operations.
	 * @throws {StoreNotOpenError} If the store is not open
	 * @throws {KoraError} `UNKNOWN_COLLECTION` if the collection name is not in the schema
	 */
	collection(name: string): CollectionAccessor {
		this.ensureOpen()
		const col = this.collections.get(name)
		if (!col) {
			throw new KoraError(
				`Unknown collection "${name}". Available: ${[...this.collections.keys()].join(', ')}`,
				'UNKNOWN_COLLECTION',
				{ collection: name },
			)
		}

		const definition = this.schema.collections[name]
		if (!definition) {
			throw new KoraError(`Collection definition not found for "${name}"`, 'UNKNOWN_COLLECTION', {
				collection: name,
			})
		}

		const gate = this.writeGate
		return {
			insert: (data: Record<string, unknown>, options?: WriteOptions) =>
				gate.run({ collection: name, operation: 'insert' }, () => col.insert(data, options)),
			insertMany: (rows: readonly Record<string, unknown>[], options?: WriteOptions) =>
				gate.run({ collection: name, operation: 'insertMany' }, () =>
					col.insertMany(rows, options),
				),
			findById: (id: string) => col.findById(id),
			update: (id: string, data: Record<string, unknown>, options?: WriteOptions) =>
				gate.run({ collection: name, operation: 'update' }, () => col.update(id, data, options)),
			delete: (id: string, options?: WriteOptions) =>
				gate.run({ collection: name, operation: 'delete' }, () => col.delete(id, options)),
			where: (conditions) =>
				new QueryBuilder(
					name,
					definition,
					this.adapter,
					this.subscriptionManager,
					conditions,
					this.schema,
				),
		}
	}

	/**
	 * Get the current version vector.
	 */
	getVersionVector(): VersionVector {
		this.ensureOpen()
		return new Map(this.versionVector)
	}

	/**
	 * Get the node ID for this store instance.
	 */
	/**
	 * Records the offset between server time and this device's clock
	 * (serverTime - localTime), learned at sync handshake. Lets the store's HLC
	 * validate remote timestamps correctly even when the local clock is wrong, and stamp
	 * new writes by the server's time when this device's clock is ahead of it.
	 */
	setClockReferenceOffset(offsetMs: number, acceptsThroughMs?: number): void {
		if (!this.clock) return
		this.deviceTime.measure(offsetMs, acceptsThroughMs)
		// The time the clock reads is the server's from here on.
		this.clock.setReferenceOffset(0, acceptsThroughMs)
	}

	/**
	 * The offset set with {@link setClockReferenceOffset}, corrected when this device's clock
	 * was set back since; null when none was set.
	 */
	getClockReferenceOffset(): number | null {
		return this.deviceTime.measuredError()
	}

	/**
	 * The wall time new writes are stamped at or after (the clock's newest timestamp), in
	 * milliseconds; 0 when nothing was ever stamped. Compared with a trusted time it tells
	 * whether this device's log runs ahead (see {@link rebaseUnsyncedOperations}).
	 */
	getClockWallTime(): number {
		return this.clock?.currentWallTime() ?? 0
	}

	getNodeId(): string {
		this.ensureOpen()
		return this.nodeId
	}

	/**
	 * Whether the journaled write with this key already reached the store. Answered from the
	 * table the write's own transaction filled, so it is exact after a crash at any point.
	 */
	async hasJournalApplied(opKey: string): Promise<boolean> {
		this.ensureOpen()
		const rows = await this.adapter.query<{ op_key: string }>(
			'SELECT op_key FROM _kora_journal_applied WHERE op_key = ?',
			[opKey],
		)
		return rows.length > 0
	}

	/**
	 * Forget journaled-write keys whose journal entries are gone (`opKeys`), and any key older
	 * than `olderThanMs` (an entry that old was pruned long ago).
	 */
	async forgetJournalApplied(opKeys: readonly string[], olderThanMs?: number): Promise<void> {
		this.ensureOpen()
		for (const key of opKeys) {
			await this.adapter.execute('DELETE FROM _kora_journal_applied WHERE op_key = ?', [key])
		}
		if (olderThanMs !== undefined) {
			await this.adapter.execute('DELETE FROM _kora_journal_applied WHERE applied_at < ?', [
				Date.now() - olderThanMs,
			])
		}
	}

	/** The schema transforms the fold applies (transforms at fold time, RT-84). */
	getOperationTransforms(): readonly OperationTransform[] {
		return this.operationTransforms
	}

	/**
	 * Apply a remote operation received from sync.
	 * Checks for duplicates, applies to the data table, persists the operation,
	 * and updates the version vector.
	 */
	applyRemoteOperation(stored: Operation, options?: ApplyRemoteOptions): Promise<ApplyResult> {
		// A refused operation is not applied and advances nothing: the newer build receives
		// it again from the delivery watermark (version gate, section 5 step 2).
		const foreign = this.overlayController?.registry.beginForeign(stored.collection)
		const applied = this.writeGate.run(
			{ collection: stored.collection, operation: 'apply-remote' },
			() => this.applyRemoteOperationNow(stored, options),
		)
		return foreign ? applied.finally(foreign.end) : applied
	}

	private async applyRemoteOperationNow(
		stored: Operation,
		options?: ApplyRemoteOptions,
	): Promise<ApplyResult> {
		const result = await this.applyRemoteOperationUnmarked(stored, options)
		// The server sent this record: it is readable again, so a narrowing that kept it
		// only for its unsent writes no longer applies to it. A quarantine replay does not
		// say that: the operation was delivered at an earlier point of the stream. Nor does one at
		// position 0, a place for a record that another one names.
		const delivered = this.deliveryPositions.get(stored.id)
		if (result !== 'skipped' && delivered?.replay !== true && delivered?.position !== 0)
			await this.forgetKeptOutsideNarrowing(stored.collection, stored.recordId)
		return result
	}

	private async applyRemoteOperationUnmarked(
		stored: Operation,
		options?: ApplyRemoteOptions,
	): Promise<ApplyResult> {
		this.ensureOpen()

		const collection = stored.collection
		const definition = this.schema.collections[collection]
		if (!definition) {
			return 'skipped'
		}
		const fold = this.activeFold()
		if (fold) {
			// The fold reads the operation through the schema transforms itself (RT-84).
			return this.applyRemoteFolded(stored, fold, options)
		}
		// Legacy materialization writes rows directly: it materializes the operation as
		// this schema reads it, and logs the operation exactly as written (RT-84).
		const view = operationSchemaView(stored, this.schema.version, this.operationTransforms)
		if (view === null) return 'skipped'
		const op = view

		// Materialization may use overridden data/timestamp (authoritative merge
		// results), but the LOG below always stores the canonical operation:
		// operations are immutable and content-addressed, so merged values must
		// never be persisted under the original operation's id.
		const materializeTimestamp = options?.materializeTimestamp ?? op.timestamp
		const remoteVersion = serializeRowVersion(materializeTimestamp)
		const wallTime = materializeTimestamp.wallTime
		const materializeSource = options?.materializeData ?? op.data
		const deliveryPosition = this.deliveryPositionOf(stored, options)
		// Duration is reported to DevTools only; it never orders anything.
		const startedAt = Date.now()
		const outcome = { duplicate: false, revived: false }

		// Apply the operation to the data table (LWW-guarded; op log always appended below)
		try {
			await this.adapter.transaction(async (tx) => {
				this.assertDeliveryStillCurrent(stored.id)
				// Content-addressed dedup INSIDE the write transaction: two concurrent
				// deliveries of one operation serialize here, and the second sees the
				// first's row instead of failing on the primary key (STORE-15).
				if (await isOperationLogged(tx, collection, op.id)) {
					outcome.duplicate = true
					// A re-delivery shows a retracted record again only when it was delivered
					// after the retraction (scopeVisibilityAfter).
					if (
						(await scopeVisibilityAfter(tx, op, deliveryPosition, true)) === 'shown' &&
						!(await endsInDomainDelete(tx, collection, op.recordId, op))
					) {
						await tx.execute(`UPDATE ${quoteIdent(collection)} SET _deleted = 0 WHERE id = ?`, [
							op.recordId,
						])
						outcome.revived = true
					}
					return
				}
				// Whether this operation shows the record if a retraction hides it (and
				// clears the marker then), decided once, before anything is written.
				const visibility = await scopeVisibilityAfter(tx, op, deliveryPosition, false)
				// A record a retraction keeps hidden is never revived by a tombstone merge.
				const reactivate = options?.reactivateIfDeleted === true && visibility !== 'hidden'

				// Advance the local HLC; severe clock drift throws ClockDriftError (surfaced as sync:apply-failed).
				if (this.clock) {
					// A scope entry's newest field version can be later than its timestamp (the
					// record's creation, RT-27): the clock must move past every version it carries.
					this.clock.receive(op.fieldVersions ? newestFieldVersion(op) : op.timestamp)
				}

				// Optimistic-concurrency guard: if the caller computed its data from a
				// snapshot, verify the row hasn't changed since. Throwing rolls the
				// whole transaction back (nothing written, op NOT logged) so the caller
				// can recompute against fresh state and retry.
				const checkGuard = (row: RawCollectionRow | undefined): void => {
					const guard = options?.guardRowState
					if (!guard) {
						return
					}
					const version = typeof row?._version === 'string' ? row._version : null
					const fieldVersions =
						typeof row?._field_versions === 'string' ? row._field_versions : null
					if (version !== guard.version || fieldVersions !== guard.fieldVersions) {
						throw new OptimisticLockError(collection, op.recordId)
					}
				}

				if (options?.logOnly) {
					// Append-only: the caller (after folding the record's log) determined
					// this op does not change the authoritative row. Persist it for future
					// folds but leave the row untouched. Fall through to op-log insert + VV.
				} else if (
					op.type === 'insert' &&
					op.data &&
					op.fieldVersions &&
					!options?.materializeData &&
					!options?.forceMaterialize &&
					!options?.materializeTimestamp
				) {
					// Server scope-entry insert (RT-27): every field carries its own version.
					await this.applyFieldVersionedInsert(tx, op, definition, op.data, checkGuard, visibility)
				} else if (op.type === 'insert' && materializeSource) {
					const serializedData = serializeRecord(materializeSource, definition.fields)
					const existing = await tx.query<RawCollectionRow>(
						`SELECT _updated_at, _version, _field_versions, _deleted FROM ${collection} WHERE id = ?`,
						[op.recordId],
					)
					const row = existing[0]
					checkGuard(row)

					if (!row) {
						const record: Record<string, unknown> = {
							id: op.recordId,
							...serializedData,
							_created_at: wallTime,
							_updated_at: wallTime,
							_version: remoteVersion,
							// Stamp every inserted field so per-field LWW has a real baseline.
							_field_versions: serializeFieldVersions(
								fieldVersionsForFields(Object.keys(serializedData), remoteVersion),
							),
							// A record retracted before its insert applied (a quarantined insert
							// replayed after the retraction that followed it) is written hidden.
							...(visibility === 'hidden' ? { _deleted: 1 } : {}),
						}
						const insertQuery = buildInsertQuery(collection, record)
						await tx.execute(insertQuery.sql, insertQuery.params)

						// Catch up on operations delivered BEFORE this insert (transports may
						// reorder): any update/delete already logged for this record was
						// applied while no row existed, so it never materialized. The row is
						// a fold of the log — fold the orphans now, in timestamp order,
						// inside this same transaction. Per-field LWW makes the result
						// identical to what an in-order device computed.
						await this.foldOrphanedOperations(tx, collection, definition, op.recordId, op)
					} else if (row._deleted === 1 && visibility === 'hidden') {
						// Hidden by a scope retraction this operation does not undo: it is
						// logged below, the row stays hidden.
					} else if (
						row._deleted === 1 &&
						visibility === 'shown' &&
						!(await endsInDomainDelete(tx, collection, op.recordId, op))
					) {
						// The row is hidden by a scope retraction (a view change, not a domain
						// delete) and the record is in the scope again (RT-19). Show it again
						// and merge per field,
						// exactly like an insert collision on a live row: fields this device
						// holds newer versions of are kept.
						const { winners, merged } = resolvePerFieldLww(
							parseFieldVersions(row._field_versions),
							Object.keys(serializedData),
							remoteVersion,
							typeof row._version === 'string' ? row._version : undefined,
						)
						const fieldChanges: Record<string, unknown> = {
							_deleted: 0,
							_field_versions: serializeFieldVersions(merged),
						}
						for (const field of winners) {
							fieldChanges[field] = serializedData[field]
						}
						// `_created_at` is left alone: the record was created long before it
						// re-entered this device's view.
						const reactivateQuery = buildFieldFastForwardUpdateQuery(
							collection,
							op.recordId,
							fieldChanges,
							remoteVersion,
							wallTime,
						)
						await tx.execute(reactivateQuery.sql, reactivateQuery.params)
					} else if (row._deleted === 1) {
						// Insert vs tombstone: a strictly newer insert resurrects the record
						// with its full field set; an older one is stale (delete wins).
						if (isIncomingNewerThanRow(materializeTimestamp, row)) {
							const fieldChanges: Record<string, unknown> = {
								...serializedData,
								_deleted: 0,
								_field_versions: serializeFieldVersions(
									fieldVersionsForFields(Object.keys(serializedData), remoteVersion),
								),
							}
							const upsert = buildFieldFastForwardUpdateQuery(
								collection,
								op.recordId,
								fieldChanges,
								remoteVersion,
								wallTime,
								{ maxCreatedAt: wallTime },
							)
							await tx.execute(upsert.sql, upsert.params)
						}
					} else {
						// Insert collision on a LIVE row (relayed insert racing a local one,
						// or an insert-vs-insert merge). A plain INSERT would violate the
						// primary key; resolve per-field instead, exactly like an update, so
						// every node converges no matter which insert (or interleaved
						// update) it saw first. `_created_at` converges to the max insert
						// wall time seen, applied even when every field loses.
						const currentVersions = parseFieldVersions(row._field_versions)
						const rowVersion = typeof row._version === 'string' ? row._version : undefined
						const fieldChanges: Record<string, unknown> = {}
						let fieldVersionsJson: string
						if (options?.forceMaterialize) {
							// Authoritative merged insert: every field is written.
							const merged = { ...currentVersions }
							for (const field of Object.keys(serializedData)) {
								fieldChanges[field] = serializedData[field]
								merged[field] = remoteVersion
							}
							fieldVersionsJson = serializeFieldVersions(merged)
						} else {
							const { winners, merged } = resolvePerFieldLww(
								currentVersions,
								Object.keys(serializedData),
								remoteVersion,
								rowVersion,
							)
							for (const field of winners) {
								fieldChanges[field] = serializedData[field]
							}
							fieldVersionsJson = serializeFieldVersions(merged)
						}
						const upsert = buildFieldFastForwardUpdateQuery(
							collection,
							op.recordId,
							{ ...fieldChanges, _field_versions: fieldVersionsJson },
							remoteVersion,
							wallTime,
							{ maxCreatedAt: wallTime },
						)
						await tx.execute(upsert.sql, upsert.params)
					}
				} else if (op.type === 'update' && materializeSource) {
					const serializedChanges = serializeRecord(materializeSource, definition.fields)
					const changedFields = Object.keys(serializedChanges)

					// Read the current per-field versions INSIDE the transaction so the
					// resolve-then-write is atomic with respect to any concurrent local
					// mutation — this is what prevents a relayed remote op from clobbering
					// a newer local edit that lands between the read and the write.
					const currentRows = await tx.query<RawCollectionRow>(
						`SELECT _version, _field_versions FROM ${quoteIdent(collection)} WHERE id = ?`,
						[op.recordId],
					)
					const currentRow = currentRows[0]
					checkGuard(currentRow)

					if (currentRow) {
						const currentVersions = parseFieldVersions(currentRow._field_versions)
						const rowVersion =
							typeof currentRow._version === 'string' ? currentRow._version : undefined

						if (options?.forceMaterialize) {
							// Authoritative merged result (richtext / add-wins-set / constraint
							// resolution computed by the merge engine): write every changed
							// field and stamp its per-field version to this op's version, while
							// advancing the row watermark monotonically.
							const merged = { ...currentVersions }
							for (const field of changedFields) {
								merged[field] = remoteVersion
							}
							const fieldChanges: Record<string, unknown> = {
								...serializedChanges,
								_field_versions: serializeFieldVersions(merged),
							}
							if (reactivate) {
								fieldChanges._deleted = 0
							}
							const forceQuery = buildFieldFastForwardUpdateQuery(
								collection,
								op.recordId,
								fieldChanges,
								remoteVersion,
								wallTime,
							)
							await tx.execute(forceQuery.sql, forceQuery.params)
						} else {
							// Deterministic field-level LWW: write only the fields this op
							// wins (strictly newer than the field's stored version). Same
							// result on every node regardless of arrival order.
							const { winners, merged } = resolvePerFieldLww(
								currentVersions,
								changedFields,
								remoteVersion,
								rowVersion,
							)
							if (winners.length > 0 || reactivate) {
								const winningChanges: Record<string, unknown> = {
									_field_versions: serializeFieldVersions(merged),
								}
								for (const field of winners) {
									winningChanges[field] = serializedChanges[field]
								}
								if (reactivate) {
									winningChanges._deleted = 0
								}
								const forceQuery = buildFieldFastForwardUpdateQuery(
									collection,
									op.recordId,
									winningChanges,
									remoteVersion,
									wallTime,
								)
								await tx.execute(forceQuery.sql, forceQuery.params)
							}
						}
					}
					// currentRow absent: nothing materialized to update (insert not yet
					// applied, or hard-absent). The op is still appended to the log below;
					// the pipeline handles tombstone reactivation separately.
				} else if (op.type === 'delete') {
					const deleteQuery = buildLwwSoftDeleteQuery(
						collection,
						op.recordId,
						wallTime,
						remoteVersion,
					)
					await tx.execute(deleteQuery.sql, deleteQuery.params)
				}
				if (
					visibility === 'shown' &&
					op.type === 'update' &&
					!(await endsInDomainDelete(tx, collection, op.recordId, op))
				) {
					// Delivered after the retraction: the server holds the record in this view
					// again (the insert branches above show it themselves). Only the retraction's
					// hide is lifted: a domain delete newer than every write (this device's own
					// delete, under the marker) still holds, as it would without the marker.
					await tx.execute(`UPDATE ${quoteIdent(collection)} SET _deleted = 0 WHERE id = ?`, [
						op.recordId,
					])
				}

				// Persist the operation
				await this.appendRemoteOperationRow(tx, stored)

				// Version vector: MAX with the stored value, never a value computed outside
				// this transaction (another tab may have advanced it). The in-memory
				// vector is updated only after commit.
				await tx.execute(
					`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
					[op.nodeId, op.sequenceNumber],
				)
				await raiseClockMark(tx, op.fieldVersions ? newestFieldVersion(op) : op.timestamp)
				// The position can move while the statements above ran; checked again
				// before the commit so a stale delivery's write rolls back.
				this.assertDeliveryStillCurrent(stored.id)
			})
		} catch (error) {
			this.reportStorageError(error)
			throw error
		}

		// Committed. A duplicate still advances this runtime's vector and refreshes
		// its queries: another tab sharing the database may have applied the
		// operation first, and this tab must not stay blind to it (STORE-10).
		this.recordOperationSequence(op)
		if (outcome.duplicate) {
			if (outcome.revived) {
				this.subscriptionManager.invalidate(collection)
			} else {
				this.subscriptionManager.notify(collection, op)
			}
			return 'duplicate'
		}

		this.subscriptionManager.notify(collection, op)
		this.emitter?.emit({
			type: 'operation:applied',
			operation: op,
			duration: Date.now() - startedAt,
		})

		return 'applied'
	}

	/**
	 * W7 remote apply: append the operation, then merge it into its record's fold
	 * state, which re-materializes the row, all in one write transaction. There is no
	 * read-decide-write race to guard: the state is read and written inside the
	 * transaction, and the merge does not depend on the order operations arrive in.
	 */
	private async applyRemoteFolded(
		op: Operation,
		fold: RecordFolder,
		options: ApplyRemoteOptions | undefined,
	): Promise<ApplyResult> {
		const deliveryPosition = this.deliveryPositionOf(op, options)
		const startedAt = Date.now()
		let outcome: FoldedApplyOutcome = { duplicate: false, revived: false, traces: [] }
		let completed = false
		try {
			await this.adapter.transaction(async (tx) => {
				this.assertDeliveryStillCurrent(op.id)
				outcome = await this.applyRemoteFoldedInTx(tx, op, fold, deliveryPosition)
				if (!outcome.duplicate) {
					await raiseClockMark(tx, op.fieldVersions ? newestFieldVersion(op) : op.timestamp)
				}
				// Checked again before the commit: the position can move while the fold ran.
				this.assertDeliveryStillCurrent(op.id)
				completed = true
			})
		} catch (error) {
			this.reportStorageError(error)
			// The commit's outcome may be unknown (it rejected after the transaction body
			// finished): if the operation is in the log, it landed and is published below,
			// not left for a retry to find as a duplicate that emits nothing (M2).
			if (!(completed && !outcome.duplicate && (await this.commitLanded(op)))) throw error
		}
		return this.publishRemoteApply(op, outcome, options, Date.now() - startedAt)
	}

	/**
	 * The transactional part of a W7 remote apply: dedup, retraction visibility, append,
	 * fold and version vector, all through `tx`. Nothing in memory is published here
	 * (see {@link publishRemoteApply}), so a caller that rolls `tx` back leaves no trace
	 * except the HLC having seen the timestamp (monotonic, harmless).
	 */
	private async applyRemoteFoldedInTx(
		tx: Transaction,
		op: Operation,
		fold: RecordFolder,
		deliveryPosition: number | undefined,
	): Promise<FoldedApplyOutcome> {
		const collection = op.collection
		const outcome: FoldedApplyOutcome = { duplicate: false, revived: false, traces: [] }
		if ((await isOperationLogged(tx, collection, op.id)) || (await isCompacted(tx, op))) {
			outcome.duplicate = true
			// A re-delivery shows a retracted record again only when it was delivered
			// after the retraction (scopeVisibilityAfter): then with every field of its
			// state (writes merged while it was hidden included).
			if ((await scopeVisibilityAfter(tx, op, deliveryPosition, true)) === 'shown') {
				const state = await fold.loadState(tx, collection, op.recordId)
				if (state) {
					await fold.materializeRow(tx, state, 'all', { clearRetraction: true })
				}
				outcome.revived = true
			}
			return outcome
		}
		const visibility = await scopeVisibilityAfter(tx, op, deliveryPosition, false)
		if (this.clock) {
			// A scope entry's newest field version can be later than its timestamp (the
			// record's creation, RT-27): the clock must move past every version it carries.
			this.clock.receive(op.fieldVersions ? newestFieldVersion(op) : op.timestamp)
		}
		if (isParentPlaceholder(op) && (await this.isSeeded(tx, op))) {
			// It says nothing about the record, which the device already shows as it was read. The
			// row it is to keep a place with is there; it is logged for when the seed goes.
			await this.appendRemoteOperationRow(tx, op)
			return outcome
		}
		const releasedSeed = await this.releaseSeedFor(tx, op, fold)
		await this.appendRemoteOperationRow(tx, op)
		const applied = await fold.applyInTx(tx, op, 'remote', {
			reveal: visibility === 'shown',
		})
		// A seeded record the user had written to kept its snapshot; with the insert now in the
		// log the snapshot is replaced by the exact fold (RT-68).
		if (releasedSeed && op.type === 'insert') {
			await fold.settleSnapshotInTx(tx, collection, op.recordId)
		}
		outcome.traces = applied.traces
		await tx.execute(
			`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
			[op.nodeId, op.sequenceNumber],
		)
		return outcome
	}

	/**
	 * {@link applyRemoteFoldedInTx} answered from what a delivery batch read up front (C3b,
	 * `RemoteBatchPrefetch`): the same writes in the same order, without the reads. Returns
	 * null, having done nothing, when this operation or its record is not one the cache can
	 * answer for (a retracted record, a base, a snapshot, a shared node id, a taken sequence
	 * number, a record the batch changed by another route); the caller then applies it the
	 * per-operation way.
	 */
	private async applyRemoteFoldedPrefetched(
		tx: Transaction,
		op: Operation,
		fold: RecordFolder,
		prefetch: RemoteBatchPrefetch,
		deferred: DeferredPrior[],
	): Promise<FoldedApplyOutcome | null> {
		if (!prefetch.covers(op)) return null
		const record = prefetch.eligible(op.collection, op.recordId)
		if (record === null) return null
		const outcome: FoldedApplyOutcome = { duplicate: false, revived: false, traces: [] }
		if (prefetch.isDuplicate(op)) {
			// No retraction marker (eligible): a re-delivery shows nothing again.
			outcome.duplicate = true
			return outcome
		}
		if (prefetch.needsCarefulAppend(op)) return null
		if (this.clock) {
			this.clock.receive(op.fieldVersions ? newestFieldVersion(op) : op.timestamp)
		}
		await this.appendRemoteOperationRow(tx, op, true)
		const applied = await fold.applyKnownInTx(
			tx,
			op,
			{ state: record.state, row: record.row },
			deferred,
		)
		outcome.traces = applied.traces
		await tx.execute(
			`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
			[op.nodeId, op.sequenceNumber],
		)
		prefetch.noteApplied(op, record, applied)
		return outcome
	}

	/** After commit: the in-memory effects of a committed remote apply. */
	private publishRemoteApply(
		op: Operation,
		outcome: FoldedApplyOutcome,
		options: ApplyRemoteOptions | undefined,
		duration: number,
	): ApplyResult {
		const collection = op.collection
		this.recordOperationSequence(op)
		if (outcome.duplicate) {
			if (outcome.revived) {
				this.subscriptionManager.invalidate(collection)
			} else {
				this.subscriptionManager.notify(collection, op)
			}
			return 'duplicate'
		}
		this.subscriptionManager.notify(collection, op)
		this.emitMergeTraces(op, outcome.traces)
		options?.onMergeTraces?.(outcome.traces)
		this.emitter?.emit({ type: 'operation:applied', operation: op, duration })
		return 'applied'
	}

	/**
	 * Apply a delivery batch of remote operations in ONE storage transaction (C3,
	 * docs/design/fast-first-sync.md). `fn` receives a {@link RemoteApplyBatch} whose
	 * writes all go through that transaction; each operation (and retraction) runs in its
	 * own savepoint, so a failing one is rolled back alone and the caller decides what
	 * to do (quarantine it, or abort the batch).
	 *
	 * Everything this runtime publishes (version vector, subscription notifications,
	 * `operation:applied`, merge traces, effects the caller registered with
	 * {@link RemoteApplyBatch.afterCommit}) is held until the transaction commits and
	 * runs in registration order after it; a rolled-back batch publishes nothing.
	 *
	 * @returns `fn`'s result, or `null` when this store cannot batch (legacy
	 *   materialization, or records an access narrowing kept for unsent writes: those
	 *   paths keep their per-operation bookkeeping) and the caller must apply one by one
	 * @throws Whatever `fn` throws (the transaction is rolled back), or a storage error
	 */
	applyRemoteBatch<T>(fn: (batch: RemoteApplyBatch) => Promise<T>): Promise<{ value: T } | null> {
		// A retired tab applies no inbound batch: the refusal advances no watermark, and the
		// newer build receives the batch again from its own delivery watermark (version gate,
		// section 5 step 2). The drain waits for a batch already admitted.
		const foreign = this.overlayController?.registry.beginForeign()
		const applied = this.writeGate.run({ operation: 'apply-remote-batch' }, () =>
			this.applyRemoteBatchNow(fn, foreign),
		)
		return foreign ? applied.finally(foreign.end) : applied
	}

	private async applyRemoteBatchNow<T>(
		fn: (batch: RemoteApplyBatch) => Promise<T>,
		foreign?: ForeignApply,
	): Promise<{ value: T } | null> {
		this.ensureOpen()
		const fold = this.activeFold()
		if (!fold) return null
		// A record a narrowing kept is forgotten by the next operation that reaches it,
		// through a cache outside the transaction: that bookkeeping stays per operation.
		if ((await this.loadKeptOutsideNarrowing()).size > 0) return null
		// DDL cannot run inside the batch's transaction on every adapter: create first.
		await ensureUnappliedTable(this.adapter)
		const effects: Array<() => void> = []
		let value: T | undefined
		// Set once `fn` returned inside the transaction: a later rejection is then a commit
		// whose outcome is unknown, not a failure of the batch's own work.
		let completed = false
		// The newest operation this attempt added to the log (not a duplicate): all or none
		// of the transaction landed, so finding it proves the whole batch did.
		let probe: Operation | null = null
		// The newest stamp of the batch: the clock mark is raised to it once, before the commit.
		let newestStamp: HLCTimestamp | null = null
		try {
			await this.adapter.transaction(async (tx) => {
				let savepoints = 0
				// One write-behind buffer for the whole delivery batch: a step that reads nothing
				// adds its statements and sends nothing, so consecutive steps travel in one worker
				// request (up to the buffer's bound) instead of one round trip per operation (K1:
				// 20k operations were 20k requests with both threads idle). Reads, and every use
				// of the raw transaction below, send the buffer first, so order is kept.
				const group = new WriteBehindTransaction(tx)
				const prefetch = new RemoteBatchPrefetch(this.schema)
				// Prior operations of merge traces, read together before the commit (C3b).
				const deferred: DeferredPrior[] = []
				// A statement that failed in the buffer surfaces at a LATER step's read, write or
				// the final flush, so the step that sees it is not the one that caused it. Such a
				// failure is not a verdict on that step: it ends the whole batch, which is rolled
				// back and applied operation by operation (the caller's fallback), where every
				// failure is attributed to its own operation as before.
				const groupFailure = (error: unknown): KoraError =>
					new KoraError(
						`A write of a delivery batch failed in the shared write buffer: ${
							error instanceof Error ? error.message : String(error)
						}`,
						'DELIVERY_BATCH_WRITE_FAILED',
						{ cause: error instanceof Error ? error.message : String(error) },
					)
				// The raw transaction for everything outside a step (prefetch, reads, the quarantine
				// and watermark rows): the buffer is sent first, and a failure of it ends the batch.
				const flushGroup = async (): Promise<void> => {
					try {
						await group.flush()
					} catch (error) {
						await group.settled()
						throw groupFailure(error)
					}
				}
				const direct: Transaction = {
					execute: async (sql, params) => {
						await flushGroup()
						await tx.execute(sql, params)
					},
					query: async (sql, params) => {
						await flushGroup()
						return tx.query(sql, params)
					},
				}
				// A step whose write cannot fail on a constraint joins the batch's buffer (below); one
				// that can (a record pointing at a parent the database does not hold yet, a
				// retraction) is flushed on its own, so its failure is its own: `strictStep`.
				//
				// A pipelined step runs in a savepoint whose statements join the batch's buffer.
				// One that throws before its savepoint was sent is simply cut out of the buffer; one
				// whose savepoint was already sent (a read of the step flushed it) is undone with
				// ROLLBACK TO after every sent statement settled, so nothing of it lands later.
				const pipelinedStep = async <R>(work: (step: Transaction) => Promise<R>): Promise<R> => {
					const name = `kora_batch_${++savepoints}`
					const mark = effects.length
					const deferredMark = deferred.length
					const issuedMark = group.issued
					try {
						await group.execute(`SAVEPOINT ${name}`)
						const result = await work(group)
						await group.execute(`RELEASE ${name}`)
						return result
					} catch (error) {
						// Only this step is undone; the effects it registered go with it.
						effects.length = mark
						deferred.length = deferredMark
						await group.settled()
						if (group.failed) throw groupFailure(error)
						if (!group.truncateTo(issuedMark)) {
							// The step's savepoint was sent: undo it in the database.
							group.discardUnsent()
							await tx.execute(`ROLLBACK TO ${name}`)
							await tx.execute(`RELEASE ${name}`)
						}
						throw error
					}
				}
				// The step alone in its own buffer, flushed when it ends: a failing statement
				// rejects that step's own await, and on a failure every statement already sent
				// settles before the ROLLBACK TO, so nothing of the step lands after it is undone.
				const strictStep = async <R>(work: (step: Transaction) => Promise<R>): Promise<R> => {
					await flushGroup()
					const name = `kora_batch_${++savepoints}`
					const mark = effects.length
					const deferredMark = deferred.length
					const step = new WriteBehindTransaction(tx)
					try {
						await step.execute(`SAVEPOINT ${name}`)
						const result = await work(step)
						await step.execute(`RELEASE ${name}`)
						await step.flush()
						return result
					} catch (error) {
						effects.length = mark
						deferred.length = deferredMark
						await step.settled()
						// A step that failed before anything was sent never opened its savepoint.
						if (step.discardUnsent()) {
							await tx.execute(`ROLLBACK TO ${name}`)
							await tx.execute(`RELEASE ${name}`)
						}
						throw error
					}
				}
				const inSavepoint = <R>(
					work: (step: Transaction) => Promise<R>,
					pipelined = false,
				): Promise<R> => (pipelined ? pipelinedStep(work) : strictStep(work))
				// Parents the database (or an earlier step of this batch) holds, per collection:
				// a child whose parents are all known cannot fail its foreign key, so it may be
				// pipelined. Only a prediction: a wrong "known" fails the buffer, which rolls the
				// batch back for the per-operation path; a wrong "unknown" only costs speed.
				const parents = new Map<string, Set<string>>()
				const foreignKeys = this.foreignKeysByCollection()
				const parentIdsOf = (op: Operation): Array<{ to: string; id: string } | null> =>
					(foreignKeys.get(op.collection) ?? []).map(({ field, to }) => {
						const id = op.data?.[field]
						return typeof id === 'string' ? { to, id } : null
					})
				const canPipeline = (op: Operation): boolean => {
					const keys = foreignKeys.get(op.collection)
					if (keys === undefined || op.data === null) return true
					for (const [index, { field }] of keys.entries()) {
						const value = op.data[field]
						if (value === undefined || value === null) continue
						const parent = parentIdsOf(op)[index]
						if (!parent || !parents.get(parent.to)?.has(parent.id)) return false
					}
					return true
				}
				const loadParents = async (operations: readonly Operation[]): Promise<void> => {
					const wanted = new Map<string, Set<string>>()
					for (const op of operations) {
						for (const parent of parentIdsOf(op)) {
							if (!parent || parents.get(parent.to)?.has(parent.id)) continue
							const ids = wanted.get(parent.to) ?? new Set<string>()
							ids.add(parent.id)
							wanted.set(parent.to, ids)
						}
					}
					for (const [collection, ids] of wanted) {
						const list = [...ids]
						for (let start = 0; start < list.length; start += PARENT_LOOKUP_CHUNK) {
							const part = list.slice(start, start + PARENT_LOOKUP_CHUNK)
							const rows = await direct.query<{ id: string }>(
								`SELECT id FROM ${quoteIdent(collection)} WHERE id IN (${part.map(() => '?').join(', ')})`,
								part,
							)
							const known = parents.get(collection) ?? new Set<string>()
							for (const row of rows) known.add(row.id)
							parents.set(collection, known)
						}
					}
				}
				const applyStep = (
					op: Operation,
					options: Parameters<RemoteApplyBatch['applyRemoteOperation']>[1],
				): Promise<ApplyResult> =>
					inSavepoint(async (step) => {
						if (!this.schema.collections[op.collection]) return 'skipped'
						// From here the collection's rows may change before the batch publishes.
						foreign?.touch(op.collection)
						const startedAt = Date.now()
						const position = options?.deliveryPosition
						let outcome = await this.applyRemoteFoldedPrefetched(step, op, fold, prefetch, deferred)
						if (outcome === null) {
							outcome = await this.applyRemoteFoldedInTx(step, op, fold, position)
							// Whatever that route wrote, the cache does not know: the record is read
							// from the transaction from now on, and the operation's sequence number
							// is taken (a later operation of the same node and number is a conflict).
							prefetch.markDirty(op.collection, op.recordId)
							prefetch.noteAppended(op)
						}
						const applied = outcome
						const duration = Date.now() - startedAt
						const result: ApplyResult = applied.duplicate ? 'duplicate' : 'applied'
						if (!applied.duplicate) {
							probe = op
							const stamp = op.fieldVersions ? newestFieldVersion(op) : op.timestamp
							if (newestStamp === null || HybridLogicalClock.compare(stamp, newestStamp) > 0) {
								newestStamp = stamp
							}
							if (op.type === 'insert') {
								const known = parents.get(op.collection) ?? new Set<string>()
								known.add(op.recordId)
								parents.set(op.collection, known)
							}
						}
						effects.push(() => {
							this.publishRemoteApply(op, applied, options, duration)
						})
						return result
					}, canPipeline(op))
				const batch: RemoteApplyBatch = {
					tx,
					flush: flushGroup,
					prefetch: async (operations) => {
						await prefetch.load(direct, operations)
						await loadParents(operations)
					},
					applyRemoteOperation: async (op, options) => {
						const probeBefore = probe
						try {
							return await applyStep(op, options)
						} catch (error) {
							// The step is undone, so what the cache learned from it is wrong: the
							// record is read from the transaction from now on.
							prefetch.markDirty(op.collection, op.recordId)
							prefetch.noteAppended(op)
							// Nor may it prove the commit landed: a strict step sets the probe before
							// its flush, which can still fail and roll the step back.
							probe = probeBefore
							throw error
						}
					},
					applyScopeRetraction: (collection, recordId, position) =>
						inSavepoint(async (step) => {
							if (!this.schema.collections[collection]) return
							prefetch.markDirty(collection, recordId)
							// Undone: the caller goes on operation by operation, where the hide can wait.
							if ((await this.unannouncedWrites(step, collection)).has(recordId)) {
								throw new StaleStoreWrite()
							}
							await this.applyScopeRetractionInTx(step, collection, recordId, position)
							effects.push(() => this.subscriptionManager.invalidate(collection, [recordId]))
						}),
					applyProvisionalSideEffects: async (parent, sideEffects) => {
						const built = await this.buildProvisionalSideEffects(parent, sideEffects)
						if (built.length === 0) return 0
						return inSavepoint(async (step) => {
							for (const op of built) {
								prefetch.markDirty(op.collection, op.recordId)
								await fold.applyProvisionalInTx(step, op, parent.id)
							}
							const touched = new Set(built.map((op) => op.collection))
							effects.push(() => {
								for (const collection of touched) this.subscriptionManager.invalidate(collection)
							})
							return built.length
						})
					},
					findMaterializedRow: (collection, recordId) =>
						this.findMaterializedRowIn(direct, collection, recordId),
					read: (collection) => this.readInTransaction(direct, collection),
					saveInboundQuarantine: (entries, watermark) =>
						saveUnappliedOperationsInTx(direct, entries, watermark),
					saveDeliveryWatermark: (signature, watermark, completion, anchor) =>
						saveDeliveryWatermarkInTx(direct, signature, watermark, completion, anchor),
					afterCommit: (effect) => {
						effects.push(effect)
					},
				}
				value = await fn(batch)
				await flushGroup()
				if (deferred.length > 0) await fold.resolveDeferredPriors(tx, deferred)
				if (newestStamp !== null) await raiseClockMark(tx, newestStamp)
				completed = true
			})
		} catch (error) {
			this.reportStorageError(error)
			// The commit's outcome may be unknown (it rejected after `fn` finished, for example
			// a leader change cut the COMMIT's answer). When the batch's newest operation is in
			// the log the whole transaction landed (it is atomic): publish its effects and
			// return as committed, instead of letting the caller re-apply the batch operation
			// by operation as duplicates, which emit no `operation:applied` or merge trace
			// (M2). Otherwise it rolled back, or nothing of it can be proven: rethrow.
			const newest: Operation | null = probe
			if (!(completed && newest !== null && (await this.commitLanded(newest)))) throw error
		}
		for (const effect of effects) {
			try {
				effect()
			} catch (error) {
				// The batch is committed: one failing listener must not keep the others (or
				// the caller's acknowledgement) from running.
				console.error('[kora] post-commit effect of a remote batch failed', error)
			}
		}
		return { value: value as T }
	}

	/**
	 * After a transaction that rejected although its body finished: whether `op`, which that
	 * transaction added to the log, is in the log now (so the commit landed). A lookup that
	 * itself fails proves nothing, so it answers false and the caller reports the original error.
	 */
	private async commitLanded(op: Operation): Promise<boolean> {
		try {
			return await isOperationLogged(this.adapter, op.collection, op.id)
		} catch {
			return false
		}
	}

	/** DevTools: every fold decision that was a conflict, plus one completion per merge. */
	private emitMergeTraces(op: Operation, traces: MergeTrace[]): void {
		if (!this.emitter || traces.length === 0) return
		const first = traces[0] as MergeTrace
		this.emitter.emit({ type: 'merge:started', operationA: first.operationA, operationB: op })
		for (const trace of traces) this.emitter.emit({ type: 'merge:conflict', trace })
		this.emitter.emit({ type: 'merge:completed', trace: first })
	}

	/**
	 * A remote operation applied for a delivery whose position moved while it waited for the
	 * database writes nothing: asked first thing inside the write transaction (the wait for
	 * the adapter's mutex is unbounded), the transaction rolls back.
	 */
	private assertDeliveryStillCurrent(operationId: string): void {
		const isCurrent = this.deliveryPositions.get(operationId)?.isCurrent
		if (isCurrent !== undefined && !isCurrent()) throw new StaleStoreWrite()
	}

	/** The delivery position of a remote operation being applied, if known. */
	private deliveryPositionOf(
		op: Operation,
		options: ApplyRemoteOptions | undefined,
	): number | undefined {
		return options?.deliveryPosition ?? this.deliveryPositions.get(op.id)?.position
	}

	/**
	 * The columns of each collection that reference another collection's rows, as the
	 * schema's tables declare them (`REFERENCES`): a write of one can fail on a missing parent.
	 */
	private foreignKeysByCollection(): Map<string, Array<{ field: string; to: string }>> {
		if (this.foreignKeyIndex) return this.foreignKeyIndex
		const index = new Map<string, Array<{ field: string; to: string }>>()
		for (const relation of Object.values(this.schema.relations ?? {})) {
			const list = index.get(relation.from) ?? []
			list.push({ field: relation.field, to: relation.to })
			index.set(relation.from, list)
		}
		this.foreignKeyIndex = index
		return index
	}

	/** The record fold, once the database's rows are fold materializations. */
	private activeFold(): RecordFolder | undefined {
		return this.foldActive && this.folder ? this.folder : undefined
	}

	/**
	 * The record's W7 fold state (null under legacy materialization or when the
	 * record has none). For DevTools, tests and the server-comparison harness.
	 */
	async getFoldState(collection: string, recordId: string): Promise<FoldState | null> {
		this.ensureOpen()
		const fold = this.activeFold()
		if (!fold) return null
		let state: FoldState | null = null
		await this.adapter.transaction(async (tx) => {
			state = await fold.loadState(tx, collection, recordId)
		})
		return state
	}

	/** Whether rows are materialized by the W7 fold (false under `materialization: 'legacy'`). */
	isFoldMaterialized(): boolean {
		return this.activeFold() !== undefined
	}

	private async readMeta(key: string): Promise<string | null> {
		const rows = await this.adapter.query<MetaRow>('SELECT value FROM _kora_meta WHERE key = ?', [
			key,
		])
		return rows[0]?.value ?? null
	}

	private async writeMeta(key: string, value: string): Promise<void> {
		await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			key,
			value,
		])
	}

	/**
	 * Write every genuine beta.12 clear of the op log into its logged body, once per
	 * database (RT-83, RT-85): the fold folds bodies as written, so the clear must be in
	 * the body. Records already materialized by the fold are re-folded.
	 */
	private async ensureLegacyBodiesCanonical(): Promise<void> {
		const folder = this.folder
		if (!folder) return
		if ((await this.readMeta(LEGACY_BODIES_META_KEY)) !== null) return
		const rewritten = await canonicalizeLegacyLogBodies(this.adapter, this.schema, this.nodeId)
		if (rewritten.length > 0 && this.foldActive) {
			const seen = new Set<string>()
			await this.adapter.transaction(async (tx) => {
				for (const { collection, recordId } of rewritten) {
					const key = `${collection}\u0000${recordId}`
					if (seen.has(key)) continue
					seen.add(key)
					await folder.refoldInTx(tx, collection, recordId)
				}
			})
		}
		await this.writeMeta(LEGACY_BODIES_META_KEY, String(rewritten.length))
	}

	/**
	 * Make every row a materialization of its record's fold state (W7), once per
	 * database and fold-state version. Runs after the W8 log-integrity scan: a
	 * clean log is rebuilt with the fold; an incomplete (compacted) log rebuilds on
	 * top of the rows as base snapshots; a log with quarantined rows is never
	 * rebuilt from (rows are kept and become base snapshots), and
	 * `store:rematerialized` reports which happened.
	 */
	private async ensureMaterialization(forceSnapshot = false): Promise<void> {
		const current = await this.readMeta(FOLD_MATERIALIZATION_META_KEY)
		if (!this.folder) {
			if (current !== FOLD_MATERIALIZATION_LEGACY) {
				await this.writeMeta(FOLD_MATERIALIZATION_META_KEY, FOLD_MATERIALIZATION_LEGACY)
			}
			return
		}
		if (current === FOLD_MATERIALIZATION_CURRENT) {
			this.foldActive = true
			await this.ensureFoldPlan()
			return
		}
		const report = await this.scanLog('full')
		// Only the records that own a quarantined row are kept as they are (RT-68); the
		// rest are rebuilt from a log that is complete for them unless it was compacted
		// or has holes.
		const kept = await loadQuarantinedRecords(this.adapter)
		// A hole in an own node's sequence that a quarantined row explains belongs to
		// that row's record (kept above), not to the whole log.
		const quarantinedSeqs = new Set(
			report.quarantined.map((row) => `${row.nodeId ?? ''}\u0000${row.sequenceNumber ?? ''}`),
		)
		const unexplainedGaps = report.gaps.filter((gap) => {
			for (let s = gap.from; s <= gap.to; s++) {
				if (!quarantinedSeqs.has(`${gap.nodeId}\u0000${s}`)) return true
			}
			return false
		})
		const mode: Exclude<RematerializationMode, 'kept'> =
			!forceSnapshot && unexplainedGaps.length === 0 && report.compactedAt === null
				? 'log'
				: 'snapshot+log'
		const result = await rematerializeDatabase(this.adapter, this.schema, this.folder, mode, kept)
		await this.writeMeta(FOLD_MATERIALIZATION_META_KEY, FOLD_MATERIALIZATION_CURRENT)
		await this.writeMeta(
			FOLD_PLAN_META_KEY,
			JSON.stringify(foldPlanFingerprints(this.schema, this.operationTransforms)),
		)
		this.foldActive = true
		if (result.snapshots > 0) await this.requestSnapshotResync()
		if (result.changedRows > 0) {
			// Other tabs on this database hear about it once the bus is wired (RT-98).
			for (const collection of Object.keys(this.schema.collections)) {
				this.subscriptionManager.invalidate(collection)
			}
		}
		if (result.records > 0) {
			this.emitter?.emit({
				type: 'store:rematerialized',
				dbName: this.dbName,
				mode: result.mode,
				records: result.records,
				changedRows: result.changedRows,
				message:
					result.mode === 'kept'
						? `Operation log of "${this.dbName}" has quarantined rows: the records that own them were kept as they were (row snapshots); ${result.records} record(s) re-materialized, ${result.changedRows} row(s) changed.`
						: `Re-materialized ${result.records} record(s) of "${this.dbName}" with the per-field fold (${result.mode}); ${result.changedRows} row(s) changed.`,
			})
		}
	}

	/**
	 * Refuse to open when a schema version in the local operation log has no transform
	 * path to the current schema (RT-103). Operations of a NEWER schema (authored by an
	 * upgraded peer) are not checked: they are kept aside until this device upgrades.
	 */
	private async assertTransformCoverage(): Promise<void> {
		const transforms = this.operationTransforms
		if (transforms === undefined || transforms.length === 0) return
		const versions = new Set<number>()
		for (const collection of Object.keys(this.schema.collections)) {
			const rows = await this.adapter.query<{ v: number }>(
				`SELECT DISTINCT schema_version AS v FROM ${quoteIdent(`_kora_ops_${collection}`)}`,
			)
			for (const row of rows) {
				const version = Number(row.v)
				if (version < this.schema.version) versions.add(version)
			}
		}
		assertOperationTransformCoverage(
			versions,
			this.schema.version,
			transforms,
			`local database "${this.dbName}"`,
		)
	}

	/**
	 * Re-fold the records of every collection whose fold plan changed since the rows
	 * were materialized (RT-63): a field that became `merge('counter')`, an array that
	 * became append-only, a new or edited resolver. Their stored states hold fields of
	 * the old kind, which the fold refuses (`FoldStateError`). Each record is rebuilt
	 * from its log with the new plan; compacted bases and row snapshots are adapted
	 * (a re-planned field restarts from its materialized value at its version). The
	 * client's equivalent of the server stores' `fold_plan_fingerprint`.
	 */
	private async ensureFoldPlan(): Promise<void> {
		const folder = this.folder
		if (!folder) return
		const current = foldPlanFingerprints(this.schema, this.operationTransforms)
		const storedRaw = await this.readMeta(FOLD_PLAN_META_KEY)
		let changed: string[]
		if (storedRaw === null) {
			// Materialized before the fingerprint was recorded: re-fold the collections
			// whose stored states actually hold a field of another kind.
			changed = await collectionsWithMismatchedStates(this.adapter, this.schema)
		} else {
			let stored: Record<string, unknown> = {}
			try {
				stored = JSON.parse(storedRaw) as Record<string, unknown>
			} catch {
				stored = {}
			}
			changed = Object.keys(current).filter((name) => stored[name] !== current[name])
		}
		if (changed.length > 0) {
			const result = await rematerializeDatabase(
				this.adapter,
				this.schema,
				folder,
				'log',
				undefined,
				changed,
			)
			if (result.snapshots > 0) await this.requestSnapshotResync()
			for (const collection of changed) this.subscriptionManager.invalidate(collection)
			this.emitter?.emit({
				type: 'store:rematerialized',
				dbName: this.dbName,
				mode: result.mode,
				records: result.records,
				changedRows: result.changedRows,
				message: `The fold plan of ${changed.map((name) => `"${name}"`).join(', ')} changed (schema): re-folded ${result.records} record(s) of "${this.dbName}"; ${result.changedRows} row(s) changed.`,
			})
		}
		await this.writeMeta(FOLD_PLAN_META_KEY, JSON.stringify(current))
	}

	/**
	 * Row snapshots were created (RT-68): ask the sync server for a full resync (the
	 * delivery watermarks restart at 0, as after a restore), so each such record gets
	 * its complete history back; {@link settleSnapshotRecords} then drops the
	 * snapshots once the resync has caught up.
	 */
	private async requestSnapshotResync(): Promise<void> {
		// Every watermark restarts at 0 and the stream replays: a full resync (I12).
		this.overlayController?.clear()
		await this.clearSeedsAtClearPoint('a full resync')
		await this.adapter.transaction(async (tx) => {
			await tx.execute('UPDATE _kora_meta SET value = ? WHERE key = ? OR key LIKE ?', [
				'0',
				DELIVERY_WATERMARK_META_KEY,
				`${DELIVERY_WATERMARK_META_KEY}:%`,
			])
			await tx.execute('DELETE FROM _kora_meta WHERE key = ?', [DELTA_CURSOR_META_KEY])
			await tx.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
				SNAPSHOT_RESYNC_META_KEY,
				'pending',
			])
		})
	}

	/**
	 * Records whose state still folds against a row snapshot (approximate: a late
	 * concurrent write older than a field's version is not folded, RT-68).
	 */
	async getSnapshotRecords(): Promise<Array<{ collection: string; recordId: string }>> {
		this.ensureOpen()
		const folder = this.folder
		if (!folder) return []
		let out: Array<{ collection: string; recordId: string }> = []
		await this.adapter.transaction(async (tx) => {
			out = await folder.listSnapshotRecords(tx)
		})
		return out
	}

	/**
	 * Called by sync when a delivery stream has caught up (its final batch fully
	 * applied). After the full resync {@link requestSnapshotResync} asked for, every
	 * row-snapshot record whose insert is back in the log is re-folded from its
	 * complete history and stops being approximate (RT-68). Also retires the
	 * provisional cascades of remote deletes (RT-69): the server's own copies were
	 * delivered by now, and any it did not derive must not stay applied locally.
	 *
	 * With `provisionalOnly` only the provisional cascades are retired (RT-93: a stream
	 * batch from a server that derives no cascades, which is not the end of a resync).
	 *
	 * @param options - `provisionalOnly`: leave row snapshots for the next catch-up
	 * @returns How many snapshots were dropped
	 */
	async settleAfterCatchUp(options: { provisionalOnly?: boolean } = {}): Promise<number> {
		this.ensureOpen()
		const folder = this.activeFold()
		if (!folder) return 0
		const pending =
			options.provisionalOnly !== true &&
			(await this.readMeta(SNAPSHOT_RESYNC_META_KEY)) === 'pending'
		let settled = 0
		const touched = new Set<string>()
		await this.adapter.transaction(async (tx) => {
			for (const { collection, recordId } of await folder.listProvisionalRecords(tx)) {
				await folder.deleteProvisional(tx, collection, recordId, null)
				await folder.refoldInTx(tx, collection, recordId)
				touched.add(collection)
			}
			if (pending) {
				for (const { collection, recordId } of await folder.listSnapshotRecords(tx)) {
					if (await folder.settleSnapshotInTx(tx, collection, recordId)) {
						settled += 1
						touched.add(collection)
					}
				}
				await tx.execute('DELETE FROM _kora_meta WHERE key = ?', [SNAPSHOT_RESYNC_META_KEY])
			}
		})
		for (const collection of touched) this.subscriptionManager.invalidate(collection)
		return settled
	}

	/**
	 * Apply the cascades / set-nulls of a REMOTE delete as local-only provisional
	 * effects (RT-69): folded into the children like operations, but never logged,
	 * sequenced or queued for upload. The server derives and relays its own copy;
	 * when it arrives (same parent, same record) the provisional effect is retired.
	 *
	 * @param parent - The remote delete
	 * @param effects - Its side effects, as the referential check derived them
	 */
	async applyProvisionalSideEffects(
		parent: Operation,
		effects: ReadonlyArray<ProvisionalSideEffect>,
	): Promise<number> {
		this.ensureOpen()
		const folder = this.activeFold()
		if (!folder || effects.length === 0) return 0
		const touched = new Set<string>()
		let applied = 0
		const built = await this.buildProvisionalSideEffects(parent, effects)
		await this.adapter.transaction(async (tx) => {
			for (const op of built) {
				await folder.applyProvisionalInTx(tx, op, parent.id)
				touched.add(op.collection)
				applied += 1
			}
		})
		for (const collection of touched) this.subscriptionManager.invalidate(collection)
		return applied
	}

	/** The provisional operations of a remote delete's side effects (RT-69). */
	private async buildProvisionalSideEffects(
		parent: Operation,
		effects: ReadonlyArray<ProvisionalSideEffect>,
	): Promise<Operation[]> {
		// Stamped right after the parent (its HLC, next logical ticks), exactly like the
		// server's copy, so a write to the child later than the delete still wins.
		const clock = new HybridLogicalClock(PROVISIONAL_NODE_ID, {
			now: () => parent.timestamp.wallTime,
		})
		clock.advanceTo(parent.timestamp)
		const built: Operation[] = []
		for (const effect of effects) {
			if (!this.schema.collections[effect.collection]) continue
			const op: Operation = {
				id: await deriveSideEffectOpId(parent.id, `provisional/${effect.ruleId}`, effect.recordId),
				nodeId: PROVISIONAL_NODE_ID,
				type: effect.type,
				collection: effect.collection,
				recordId: effect.recordId,
				data: effect.type === 'delete' ? null : effect.data,
				previousData: effect.type === 'delete' ? null : effect.previousData,
				timestamp: clock.now(),
				sequenceNumber: 0,
				causalDeps: [parent.id],
				schemaVersion: this.schema.version,
			}
			built.push(op)
		}
		return built
	}

	/**
	 * Node ids whose writes win `merge('server-authoritative')` fields (the server's,
	 * from the sync handshake). Every `kora:server:` id is authoritative by prefix, so
	 * only explicit ids (legacy server node ids, configured extras) are kept: the device
	 * persists the UNION of every explicit id it has learned and never drops one (RT-75).
	 * Handshakes differ per server instance (each lists what it knows), so a list that
	 * omits an id is not a revocation.
	 *
	 * Revocation is explicit (RT-81): ids a handshake lists in `revokedAuthoritativeNodeIds`
	 * are removed from the union, persisted as revoked, and never learned again. Records
	 * of collections with such fields are re-folded only when the explicit set changes
	 * (grows, or loses a revoked id).
	 *
	 * @param nodeIds - The server's authoritative node ids (one handshake's list)
	 * @param revokedNodeIds - Explicit ids the server revoked (one handshake's list)
	 */
	async setAuthoritativeNodeIds(
		nodeIds: readonly string[],
		revokedNodeIds: readonly string[] = [],
	): Promise<void> {
		this.ensureOpen()
		const folder = this.folder
		const persisted = await loadAuthoritativeNodeIds(this.adapter)
		const persistedRevoked = await loadRevokedAuthoritativeNodeIds(this.adapter)
		const revoked = new Set(
			[...persistedRevoked, ...revokedNodeIds].filter((id) => !isServerNodeId(id)),
		)
		if (revoked.size > persistedRevoked.length) {
			await saveRevokedAuthoritativeNodeIds(this.adapter, [...revoked].sort())
		}
		const previous = new Set(
			[...(persisted ?? []), ...(folder ? folder.getAuthoritativeNodeIds() : [])].filter(
				(id) => !isServerNodeId(id),
			),
		)
		const known = new Set([...previous].filter((id) => !revoked.has(id)))
		const dropped = previous.size - known.size
		const learned = [...new Set(nodeIds)].filter(
			(id) => !isServerNodeId(id) && !known.has(id) && !revoked.has(id),
		)
		const next = [...known, ...learned].sort()
		const stored = persisted === null ? null : [...persisted].sort()
		if (stored === null || JSON.stringify(stored) !== JSON.stringify(next)) {
			// One persisted list (`sync_authoritative_node_ids`) serves the fold and the
			// sync engine's verification exemptions, so they can never disagree.
			await saveAuthoritativeNodeIds(this.adapter, next)
		}
		if (!folder) return
		folder.setAuthoritativeNodeIds(next)
		if (learned.length === 0 && dropped === 0) return
		const fold = this.activeFold()
		if (!fold) return
		for (const collection of Object.keys(this.schema.collections)) {
			if (!fold.hasAuthoritativeFields(collection)) continue
			const ids = await this.adapter.query<{ record_id: string }>(
				`SELECT record_id FROM ${FOLD_STATE_TABLE} WHERE collection = ?`,
				[collection],
			)
			await this.adapter.transaction(async (tx) => {
				for (const { record_id } of ids) await fold.refoldInTx(tx, collection, record_id)
			})
			this.subscriptionManager.invalidate(collection)
		}
	}

	/**
	 * A log rewrite's in-transaction step (rebase, rotation, re-author): re-fold the records
	 * of the rewritten operations in the transaction that rewrites them, so a crash can never
	 * leave a fold state with the old stamps or ids. `more` runs first in the same
	 * transaction. `touched` collects the records, for invalidating views after the commit.
	 */
	private refoldInRewrite(
		touched: Map<string, Set<string>>,
		more?: (tx: Transaction) => Promise<void>,
	): (tx: Transaction, operations: readonly Operation[]) => Promise<void> {
		return async (tx, operations) => {
			await more?.(tx)
			const fold = this.activeFold()
			if (!fold) return
			for (const operation of operations) {
				const records = touched.get(operation.collection) ?? new Set<string>()
				records.add(operation.recordId)
				touched.set(operation.collection, records)
			}
			for (const [collection, records] of touched) {
				for (const recordId of records) await fold.refoldInTx(tx, collection, recordId)
			}
		}
	}

	/** Views over records a rewrite re-folded in its transaction read them again. */
	private invalidateRefolded(touched: Map<string, Set<string>>): void {
		for (const [collection, records] of touched) {
			this.subscriptionManager.invalidate(collection, [...records])
		}
	}

	/**
	 * Re-fold the records of these operations from base + log (W7 exclusion: an
	 * operation with a terminal-rejection marker is left out).
	 */
	private async refoldRecordsOf(operationIds: readonly string[]): Promise<void> {
		const fold = this.activeFold()
		if (!fold || operationIds.length === 0) return
		const touched = new Map<string, Set<string>>()
		for (const collection of Object.keys(this.schema.collections)) {
			const table = quoteIdent(`_kora_ops_${collection}`)
			for (let i = 0; i < operationIds.length; i += 500) {
				const chunk = operationIds.slice(i, i + 500)
				const rows = await this.adapter.query<{ record_id: string }>(
					`SELECT DISTINCT record_id FROM ${table} WHERE id IN (${chunk.map(() => '?').join(', ')})`,
					chunk,
				)
				for (const row of rows) {
					const set = touched.get(collection) ?? new Set<string>()
					set.add(row.record_id)
					touched.set(collection, set)
				}
			}
		}
		if (touched.size === 0) return
		await this.adapter.transaction(async (tx) => {
			for (const [collection, records] of touched) {
				for (const recordId of records) await fold.refoldInTx(tx, collection, recordId)
			}
		})
		for (const [collection, records] of touched) {
			this.subscriptionManager.invalidate(collection, [...records])
		}
	}

	/**
	 * Append a remote operation to the log. If another operation of the same node
	 * already holds its sequence number (a beta.12 device could produce such
	 * pairs), the log keeps the existing row and this one is recorded in the
	 * sequence-conflicts table, where dedup and record folds still see it.
	 */
	private async appendRemoteOperationRow(
		tx: Transaction,
		op: Operation,
		/**
		 * The caller read (C3b) that no node of this database authored `op` and that no
		 * operation of its node holds its sequence number: both checks are skipped.
		 */
		knownFresh = false,
	): Promise<void> {
		// Received under one of this database's own node ids (a beta.12 shared browser gave
		// several users' databases one node): another database's write, never re-authored here.
		if (!knownFresh) await noteReceivedUnderLocalNode(tx, op.nodeId, op.id)
		const table = quoteIdent(`_kora_ops_${op.collection}`)
		const holder = knownFresh
			? []
			: await tx.query<{ id: string }>(
					`SELECT id FROM ${table} WHERE node_id = ? AND sequence_number = ?`,
					[op.nodeId, op.sequenceNumber],
				)
		const opRow = serializeOperation(op)
		if (holder.length > 0) {
			await insertConflictRow(
				tx,
				op.collection,
				opRow,
				'remote-sequence-conflict',
				null,
				null,
				Date.now(),
			)
			return
		}
		const opInsert = buildInsertQuery(
			`_kora_ops_${op.collection}`,
			opRow as unknown as Record<string, unknown>,
		)
		await tx.execute(opInsert.sql, opInsert.params)
	}

	/**
	 * Record where in the delivery stream an operation the sync engine is about to apply
	 * was delivered (`replay`: it is a quarantine replay), or clear it (`null`). The
	 * remote apply of that operation decides a retracted record's visibility by it
	 * (scopeVisibilityAfter). Keyed by operation id, so side effects the apply derives
	 * for other records never inherit it.
	 */
	noteDeliveryPosition(
		operationId: string,
		position: { position?: number; replay: boolean; isCurrent?: () => boolean } | null,
	): void {
		if (position === null) this.deliveryPositions.delete(operationId)
		else this.deliveryPositions.set(operationId, position)
	}

	/**
	 * A delivery run starts at `watermark` (every handshake). Everything a run up to the
	 * watermark positioned is at most `watermark + 0.5` (a scope entry at the watermark's
	 * own sequence). Anything above was positioned by a run that went further: the stream
	 * restarted lower (another view, a server rollback, a forced full resync). Retraction
	 * markers above move to `watermark + 0.25` and quarantined operations above to
	 * `watermark`, so they come before everything the new run delivers: an operation it
	 * delivers shows a record again, and a quarantined one stays behind the retraction it
	 * came before. A resumed stream moves nothing.
	 */
	async rebaseDeliveryRun(watermark: number): Promise<void> {
		this.ensureOpen()
		const ceiling = watermark + 0.5
		await this.adapter.execute(
			'UPDATE _kora_scope_retractions SET position = ? WHERE position IS NOT NULL AND position > ?',
			[watermark + 0.25, ceiling],
		)
		await rebaseUnappliedOperations(this.adapter, watermark, ceiling)
	}

	/**
	 * Hide a record from this client's authorized materialized view. This writes no
	 * replicated operation and therefore cannot be mistaken for a domain deletion.
	 * The marker records `position`, where in delivery order the record was hidden: only
	 * an operation delivered after it shows the record again (unknown: see
	 * scopeVisibilityAfter).
	 *
	 * With `pending`, a record of an access collection that has unsent writes by the time the
	 * transaction runs is not hidden but deferred (see {@link deferScopeRetraction}), and the
	 * answer is false.
	 */
	async applyScopeRetraction(
		collection: string,
		recordId: string,
		position?: number,
		options: { isCurrent?: () => boolean; pending?: () => ReadonlySet<string> } = {},
	): Promise<boolean> {
		this.ensureOpen()
		if (!this.schema.collections[collection]) return true
		let applied = true
		const cache = await this.loadKeptOutsideNarrowing()
		let deferred: KeptOutsideNarrowing | null = null
		try {
			await this.adapter.transaction(async (tx) => {
				// The transaction waits for the adapter's mutex, an unbounded wait: whether the delivery
				// the hide is for still stands is asked inside it, before the first write. (The check
				// before the commit rolls back everything stale on its own; this one saves the writes.)
				if (options.isCurrent && !options.isCurrent()) {
					applied = false
					return
				}
				if (
					options.pending &&
					this.schema.access?.collections[collection] &&
					((await this.unannouncedWrites(tx, collection)).has(recordId) ||
						options.pending().has(recordId))
				) {
					applied = false
					deferred = deferredRetraction(cache.get(collection), recordId)
					await this.writeKeptOutsideNarrowingInTx(tx, collection, deferred)
				} else await this.applyScopeRetractionInTx(tx, collection, recordId, position)
				// And again before the commit: the position can move while the writes ran, and the
				// hide then rolls back (a hide of the previous view must not outlive it).
				if (options.isCurrent && !options.isCurrent()) throw new StaleStoreWrite()
			})
		} catch (error) {
			if (!(error instanceof StaleStoreWrite)) throw error
			applied = false
			deferred = null
		}
		if (deferred) cache.set(collection, deferred)
		if (applied) this.subscriptionManager.invalidate(collection, [recordId])
		return applied
	}

	/**
	 * The records of `collection` with writes of this store that are committed but not published
	 * yet (`operation:created` follows a commit a few turns later): nobody counts them as unsent.
	 */
	private async unannouncedWrites(tx: Transaction, collection: string): Promise<Set<string>> {
		const rows = await tx.query<{ record_id: string }>(
			`SELECT record_id FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE node_id = ? AND sequence_number > ?`,
			[this.nodeId, this.versionVector.get(this.nodeId) ?? 0],
		)
		return new Set(rows.map((row) => row.record_id))
	}

	/** The writes of {@link applyScopeRetraction}, through `tx`. */
	private async applyScopeRetractionInTx(
		tx: Transaction,
		collection: string,
		recordId: string,
		position: number | undefined,
	): Promise<void> {
		await tx.execute(`UPDATE ${quoteIdent(collection)} SET _deleted = 1 WHERE id = ?`, [recordId])
		// The later of two known positions holds (a re-sent earlier retraction never moves
		// it back); an unknown one makes the order unknown.
		await tx.execute(
			`INSERT INTO _kora_scope_retractions (collection, record_id, position) VALUES (?, ?, ?)
				ON CONFLICT (collection, record_id) DO UPDATE SET position = CASE
					WHEN excluded.position IS NULL OR _kora_scope_retractions.position IS NULL THEN excluded.position
					ELSE MAX(_kora_scope_retractions.position, excluded.position) END`,
			[collection, recordId, position ?? null],
		)
	}

	/**
	 * Hide every live row of `collection` outside `scope` (null: the whole collection),
	 * except the records in `keep` (records with unsent local operations). Judged on
	 * local values. Returns the ids hidden.
	 *
	 * Pass `keep` as a function: it is asked in the transaction that hides, after the rows are
	 * read. A set made before that lacks the writes committed meanwhile, and the server never
	 * sends a device its own writes back: such a record would stay hidden for good.
	 *
	 * A kept record outside the scope is remembered (in `_kora_meta`, so a restart keeps
	 * it): {@link recheckAccessNarrowing} hides it once its operations are refused.
	 */
	async applyCollectionNarrowing(
		collection: string,
		scope: Record<string, unknown> | null,
		keep: ReadonlySet<string> | (() => ReadonlySet<string>),
		position?: number,
		options: { isCurrent?: () => boolean; view?: string } = {},
	): Promise<string[]> {
		this.ensureOpen()
		const definition = this.schema.collections[collection]
		if (!definition) return []
		// Every await below is a place the delivery position can move. The whole narrowing (every
		// hide and the record of what it kept) is one transaction that asks first thing inside it,
		// and once more before it commits, whether the position it is for still stands: a narrowing
		// for a position that moved changes nothing, and none of it is left half applied.
		const current = (): boolean => options.isCurrent?.() !== false
		const retracted: string[] = []
		const kept: string[] = []
		const cache = await this.loadKeptOutsideNarrowing()
		let nextState: KeptOutsideNarrowing | null = null
		try {
			await this.adapter.transaction(async (tx) => {
				if (!current()) throw new StaleStoreWrite()
				const rows = await tx.query<RawCollectionRow>(
					`SELECT * FROM ${quoteIdent(collection)} WHERE _deleted = 0`,
				)
				// In this order: a write announced after the first look is in the second.
				const unannounced = await this.unannouncedWrites(tx, collection)
				const pending = typeof keep === 'function' ? keep() : keep
				const unsent = new Set([...pending, ...unannounced])
				// A record with an unsent delete is not live, but would be if the delete is refused.
				// Read from the log: a delete that sync has not taken note of counts as well, and one
				// too many does no harm.
				const deleted = await tx.query<RawCollectionRow>(
					`SELECT * FROM ${quoteIdent(collection)} WHERE _deleted = 1 AND id IN (SELECT record_id FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE type = 'delete' AND node_id = ? AND sequence_number > ?)`,
					[this.nodeId, (await loadOwnAckedThrough(tx, this.nodeId)) ?? 0],
				)
				for (const row of deleted) unsent.add(String(row.id))
				rows.push(...deleted)
				for (const row of rows) {
					const record = deserializeRecord(row, definition.fields)
					const recordId = String(record.id)
					if (scope !== null && recordMatchesCollectionScope(record, scope)) continue
					;(unsent.has(recordId) ? kept : retracted).push(recordId)
				}
				if (!current()) throw new StaleStoreWrite()
				for (const recordId of retracted) {
					await this.applyScopeRetractionInTx(tx, collection, recordId, position)
				}
				// Read in the same turn as the write that stores it: a deferral recorded while the
				// hides ran is part of what is kept.
				const deferred = cache.get(collection)?.retracted ?? []
				nextState =
					kept.length > 0 || deferred.length > 0
						? {
								scope,
								kept,
								retracted: deferred,
								...(options.view !== undefined ? { view: options.view } : {}),
							}
						: null
				await this.writeKeptOutsideNarrowingInTx(tx, collection, nextState)
				if (!current()) throw new StaleStoreWrite()
			})
		} catch (error) {
			if (error instanceof StaleStoreWrite) return []
			throw error
		}
		if (nextState === null) cache.delete(collection)
		else cache.set(collection, nextState)
		if (retracted.length > 0) this.subscriptionManager.invalidate(collection, retracted)
		return retracted
	}

	/**
	 * Defer a scope retraction of a record of an access collection while the record has
	 * unsent writes: they upload and the server judges them, and the record is hidden
	 * once none is pending ({@link recheckAccessNarrowing}). Returns false (retract now)
	 * for any other collection. With `isCurrent`, nothing is recorded for a delivery whose
	 * position moved (asked inside the transaction that writes it).
	 */
	async deferScopeRetraction(
		collection: string,
		recordId: string,
		options: { isCurrent?: () => boolean } = {},
	): Promise<boolean> {
		this.ensureOpen()
		if (!this.schema.access?.collections[collection]) return false
		const cache = await this.loadKeptOutsideNarrowing()
		const current = (): boolean => options.isCurrent?.() !== false
		let recorded: KeptOutsideNarrowing | null = null
		try {
			await this.adapter.transaction(async (tx) => {
				if (!current()) throw new StaleStoreWrite()
				recorded = deferredRetraction(cache.get(collection), recordId)
				await this.writeKeptOutsideNarrowingInTx(tx, collection, recorded)
				if (!current()) throw new StaleStoreWrite()
			})
		} catch (error) {
			// The caller must not hide the record either: report it as deferred.
			if (error instanceof StaleStoreWrite) return true
			throw error
		}
		if (recorded !== null) cache.set(collection, recorded)
		return true
	}

	/**
	 * Hide the records an access narrowing kept for their unsent operations once none of
	 * their operations is pending any more (refused, or quarantined) and they are still
	 * outside the narrowed scope. Returns the records hidden.
	 *
	 * @param pending - The record ids of a collection that still have unsent operations
	 */
	async recheckAccessNarrowing(
		pending: (collection: string) => ReadonlySet<string>,
		options: { retractedOnly?: boolean; position?: number; view?: string } = {},
	): Promise<Array<{ collection: string; recordId: string }>> {
		this.ensureOpen()
		const hidden: Array<{ collection: string; recordId: string }> = []
		for (const [collection, state] of await this.loadKeptOutsideNarrowing()) {
			const definition = this.schema.collections[collection]
			const stillPending = pending(collection)
			const live = async (recordId: string): Promise<Record<string, unknown> | null> => {
				if (!definition) return null
				const rows = await this.adapter.query<RawCollectionRow>(
					`SELECT * FROM ${quoteIdent(collection)} WHERE id = ? AND _deleted = 0`,
					[recordId],
				)
				const row = rows[0]
				return row ? deserializeRecord(row, definition.fields) : null
			}
			// Records the server retracted: hidden once nothing of theirs is pending, whatever
			// became of the writes (an accepted write does not make a record readable).
			const retracted: string[] = []
			for (const recordId of state.retracted ?? []) {
				if (stillPending.has(recordId)) {
					retracted.push(recordId)
					continue
				}
				if (await live(recordId)) {
					// Written again just now: it waits for that one too.
					if (
						await this.applyScopeRetraction(collection, recordId, options.position, {
							pending: () => pending(collection),
						})
					) {
						hidden.push({ collection, recordId })
					} else retracted.push(recordId)
				}
			}
			// Records a narrowing kept: judged against it once their writes were refused.
			const kept: string[] = []
			for (const recordId of state.kept) {
				// Under another view the narrowing's scope says nothing about the record (the view
				// that is current may include it): it stays, judged when its own view is back.
				const otherView =
					state.view !== undefined && options.view !== undefined && state.view !== options.view
				if (options.retractedOnly || otherView || stillPending.has(recordId)) {
					kept.push(recordId)
					continue
				}
				const record = await live(recordId)
				if (!record) continue
				if (state.scope !== null && recordMatchesCollectionScope(record, state.scope)) continue
				await this.applyScopeRetraction(collection, recordId, options.position)
				hidden.push({ collection, recordId })
			}
			if (
				kept.length !== state.kept.length ||
				retracted.length !== (state.retracted ?? []).length
			) {
				await this.saveKeptOutsideNarrowing(
					collection,
					kept.length > 0 || retracted.length > 0
						? { ...state, scope: state.scope, kept, retracted }
						: null,
				)
			}
		}
		return hidden
	}

	/** Drop one record from the records an access narrowing kept (it was re-sent). */
	private async forgetKeptOutsideNarrowing(collection: string, recordId: string): Promise<void> {
		const states = await this.loadKeptOutsideNarrowing()
		const state = states.get(collection)
		if (!state) return
		if (!state.kept.includes(recordId) && !(state.retracted ?? []).includes(recordId)) return
		const kept = state.kept.filter((id) => id !== recordId)
		const retracted = (state.retracted ?? []).filter((id) => id !== recordId)
		await this.saveKeptOutsideNarrowing(
			collection,
			kept.length > 0 || retracted.length > 0 ? { ...state, kept, retracted } : null,
		)
	}

	private async loadKeptOutsideNarrowing(): Promise<Map<string, KeptOutsideNarrowing>> {
		if (this.keptOutsideNarrowing) return this.keptOutsideNarrowing
		const rows = await this.adapter.query<{ key: string; value: string }>(
			'SELECT key, value FROM _kora_meta WHERE key LIKE ?',
			[`${ACCESS_NARROWING_META_PREFIX}%`],
		)
		const out = new Map<string, KeptOutsideNarrowing>()
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.value) as {
					scope?: Record<string, unknown> | null
					kept?: unknown
					retracted?: unknown
					view?: unknown
				}
				if (!Array.isArray(parsed.kept)) continue
				out.set(row.key.slice(ACCESS_NARROWING_META_PREFIX.length), {
					scope: parsed.scope ?? null,
					kept: parsed.kept.filter((id): id is string => typeof id === 'string'),
					retracted: Array.isArray(parsed.retracted)
						? parsed.retracted.filter((id): id is string => typeof id === 'string')
						: [],
					...(typeof parsed.view === 'string' ? { view: parsed.view } : {}),
				})
			} catch {
				// A malformed entry cannot name a scope: drop it rather than guess.
				await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [row.key])
			}
		}
		this.keptOutsideNarrowing = out
		return out
	}

	/** The meta write of {@link saveKeptOutsideNarrowing} through `tx` (the cache is the caller's, after the commit). */
	private async writeKeptOutsideNarrowingInTx(
		tx: Transaction,
		collection: string,
		state: KeptOutsideNarrowing | null,
	): Promise<void> {
		const key = `${ACCESS_NARROWING_META_PREFIX}${collection}`
		if (state === null) {
			await tx.execute('DELETE FROM _kora_meta WHERE key = ?', [key])
			return
		}
		await tx.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			key,
			JSON.stringify(state),
		])
	}

	private async saveKeptOutsideNarrowing(
		collection: string,
		state: KeptOutsideNarrowing | null,
	): Promise<void> {
		const key = `${ACCESS_NARROWING_META_PREFIX}${collection}`
		const cache = await this.loadKeptOutsideNarrowing()
		// Durable first: the cache only ever reflects what is stored, so a failed write is
		// retried (a re-sent batch) instead of being taken as done.
		if (state === null) {
			await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [key])
			cache.delete(collection)
			return
		}
		await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			key,
			JSON.stringify(state),
		])
		cache.set(collection, state)
	}

	/**
	 * Hide all live rows that no longer match a newly accepted server scope. With
	 * `shouldContinue`, stops before the next retraction once it returns false (the
	 * sync session that accepted the scope ended) and returns the rows already hidden.
	 */
	async applyScopeNarrowing(
		scopes: Record<string, Record<string, unknown>>,
		options: { shouldContinue?: () => boolean; position?: number } = {},
	): Promise<Array<{ collection: string; recordId: string }>> {
		this.ensureOpen()
		const shouldContinue = options.shouldContinue ?? (() => true)
		const retractions: Array<{ collection: string; recordId: string }> = []
		for (const [collection, definition] of Object.entries(this.schema.collections)) {
			if (!shouldContinue()) return retractions
			const rows = await this.adapter.query<RawCollectionRow>(
				`SELECT * FROM ${quoteIdent(collection)} WHERE _deleted = 0`,
			)
			const predicate = scopes[collection]
			for (const row of rows) {
				const record = deserializeRecord(row, definition.fields)
				// The one shared matcher (conjunction or `$or`, fails closed), so the device
				// hides exactly what the server stopped delivering.
				const matches = predicate !== undefined && recordMatchesCollectionScope(record, predicate)
				if (!matches) {
					if (!shouldContinue()) return retractions
					await this.applyScopeRetraction(collection, String(record.id), options.position)
					retractions.push({ collection, recordId: String(record.id) })
				}
			}
		}
		return retractions
	}

	/**
	 * Materialize a server scope-entry insert (RT-19) whose fields each carry their
	 * own version (RT-27). The entry restates the record's current server values; a
	 * single whole-row stamp would let a field the server last wrote long ago
	 * overwrite this device's newer unsynced edit of it, after which the device's own
	 * operation uploads and wins on the server (divergence). So every field is resolved
	 * on its own, by last-write-wins against this row's `_field_versions`:
	 *
	 * - no row: inserted with each field stamped at its own version, `_created_at`
	 *   at the record's creation (the entry's `timestamp`), then any orphaned
	 *   updates/deletes are folded in as for any insert;
	 * - live row, or a row hidden by a scope retraction: per-field LWW (a retracted
	 *   row is shown again; `_created_at` is kept);
	 * - domain tombstone: revived only when the entry's newest field version is
	 *   newer than the tombstone, then per-field LWW.
	 *
	 * Deterministic and idempotent: the outcome depends only on the stored and
	 * incoming per-field versions, and a re-applied entry wins no field.
	 */
	private async applyFieldVersionedInsert(
		tx: Transaction,
		op: Operation,
		definition: NonNullable<SchemaDefinition['collections'][string]>,
		data: Record<string, unknown>,
		checkGuard: (row: RawCollectionRow | undefined) => void,
		visibility: ScopeVisibility,
	): Promise<void> {
		const collection = op.collection
		const serialized = serializeRecord(data, definition.fields)
		const versions = op.fieldVersions ?? {}
		const latest = newestFieldVersion(op)
		const latestVersion = serializeRowVersion(latest)
		const incoming: FieldVersions = {}
		for (const field of Object.keys(serialized)) {
			// A field without its own version (renamed by a schema transform) falls back
			// to the entry's newest version: the single-stamp rule of RT-19.
			const version = versions[field]
			incoming[field] = version ? serializeRowVersion(version) : latestVersion
		}

		const rows = await tx.query<RawCollectionRow>(
			`SELECT _updated_at, _version, _field_versions, _deleted FROM ${quoteIdent(collection)} WHERE id = ?`,
			[op.recordId],
		)
		const row = rows[0]
		checkGuard(row)

		if (!row) {
			const record: Record<string, unknown> = {
				id: op.recordId,
				...serialized,
				_created_at: op.timestamp.wallTime,
				_updated_at: latest.wallTime,
				_version: latestVersion,
				_field_versions: serializeFieldVersions(incoming),
				...(visibility === 'hidden' ? { _deleted: 1 } : {}),
			}
			const insertQuery = buildInsertQuery(collection, record)
			await tx.execute(insertQuery.sql, insertQuery.params)
			await this.foldOrphanedOperations(tx, collection, definition, op.recordId, op)
			return
		}

		if (row._deleted === 1) {
			// Hidden by a retraction this entry does not undo: nothing changes.
			if (visibility === 'hidden') return
			// A domain delete newer than everything the entry carries still wins, also under
			// a retraction marker the entry lifts (this device's own delete).
			const retractedOnly =
				visibility === 'shown' && !(await endsInDomainDelete(tx, collection, op.recordId, op))
			if (!retractedOnly && !isIncomingNewerThanRow(latest, row)) return
		}

		const current = parseFieldVersions(row._field_versions)
		const rowVersion = typeof row._version === 'string' ? row._version : undefined
		const merged: FieldVersions = { ...current }
		const changes: Record<string, unknown> = {}
		for (const [field, version] of Object.entries(incoming)) {
			if (version > effectiveFieldVersion(current, field, rowVersion)) {
				changes[field] = serialized[field]
				merged[field] = version
			}
		}
		if (row._deleted === 1) {
			changes._deleted = 0
		}
		changes._field_versions = serializeFieldVersions(merged)
		const update = buildFieldFastForwardUpdateQuery(
			collection,
			op.recordId,
			changes,
			latestVersion,
			latest.wallTime,
		)
		await tx.execute(update.sql, update.params)
	}

	/**
	 * Materialize update/delete operations that were logged for a record BEFORE
	 * its insert arrived (reordered delivery). Runs inside the insert's write
	 * transaction, folding each orphan in timestamp order through the exact
	 * per-field LWW / LWW-delete rules the normal apply paths use, so the final
	 * row state equals what a device that received the operations in causal
	 * order computed. Called only when the insert created a previously-absent
	 * row — in that case every logged update/delete for the record is
	 * necessarily an orphan (rows are soft-deleted, never removed, so a row
	 * that is absent now was never materialized).
	 */
	private async foldOrphanedOperations(
		tx: Transaction,
		collection: string,
		definition: NonNullable<SchemaDefinition['collections'][string]>,
		recordId: string,
		insertOp: Operation,
	): Promise<void> {
		const orphanRows = [
			...(await tx.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE record_id = ? AND type IN ('update', 'delete')`,
				[recordId],
			)),
			...(await loadRetainedConflictRows(
				(sql, params) => tx.query(sql, params),
				collection,
				recordId,
				['update', 'delete'],
			)),
		]
		if (orphanRows.length === 0) {
			return
		}

		const orphans = orphanRows
			.map((r) => deserializeOperationWithCollection(r, collection))
			.sort((a, b) => HybridLogicalClock.compare(a.timestamp, b.timestamp))

		for (const orphan of orphans) {
			const orphanVersion = serializeRowVersion(orphan.timestamp)
			const orphanWall = orphan.timestamp.wallTime

			if (orphan.type === 'update' && orphan.data) {
				const orphanChanges = serializeRecord(orphan.data, definition.fields)
				const rows = await tx.query<RawCollectionRow>(
					`SELECT _version, _field_versions FROM ${quoteIdent(collection)} WHERE id = ?`,
					[recordId],
				)
				const current = rows[0]
				if (!current) {
					continue
				}
				const { winners, merged } = resolvePerFieldLww(
					parseFieldVersions(current._field_versions),
					Object.keys(orphanChanges),
					orphanVersion,
					typeof current._version === 'string' ? current._version : undefined,
				)
				if (winners.length > 0) {
					const winningChanges: Record<string, unknown> = {
						_field_versions: serializeFieldVersions(merged),
					}
					for (const field of winners) {
						winningChanges[field] = orphanChanges[field]
					}
					const query = buildFieldFastForwardUpdateQuery(
						collection,
						recordId,
						winningChanges,
						orphanVersion,
						orphanWall,
					)
					await tx.execute(query.sql, query.params)
				}
			} else if (orphan.type === 'delete') {
				const query = buildLwwSoftDeleteQuery(collection, recordId, orphanWall, orphanVersion)
				await tx.execute(query.sql, query.params)
			}
		}

		// Atomic-op fields need composition, not last-write-wins: the per-field LWW
		// loop above would keep only one concurrent increment's resolved value and drop
		// the rest. Re-materialize just the atomic fields by folding [insert, ...orphans]
		// in HLC order through the shared atomic-aware replay — the same fold the server
		// and the live apply path use — so an atomic op that arrived before its insert
		// (reordered delivery) composes correctly instead of losing deltas. Only the
		// field VALUES are overwritten; their per-field versions were already stamped to
		// the latest writer by the loop above, so future LWW stays correct.
		const atomicFields = new Set<string>()
		for (const orphan of orphans) {
			if (orphan.type === 'update' && orphan.atomicOps) {
				for (const field of Object.keys(orphan.atomicOps)) {
					atomicFields.add(field)
				}
			}
		}
		if (atomicFields.size > 0) {
			// A scope-entry insert expands into its per-field writes (RT-27).
			const ordered = expandFieldVersionedOperations([insertOp, ...orphans])
			const folded = replayOperationsForRecord(ordered)
			if (folded) {
				const composed: Record<string, unknown> = {}
				for (const field of atomicFields) {
					if (field in folded) {
						composed[field] = folded[field]
					}
				}
				const serialized = serializeRecord(composed, definition.fields)
				const cols = Object.keys(serialized)
				if (cols.length > 0) {
					const setClause = cols.map((c) => `${quoteIdent(c)} = ?`).join(', ')
					await tx.execute(`UPDATE ${quoteIdent(collection)} SET ${setClause} WHERE id = ?`, [
						...cols.map((c) => serialized[c]),
						recordId,
					])
				}
			}
		}
	}

	/**
	 * Get operations from a node within a sequence number range.
	 * Implements the OperationLog interface for computeDelta.
	 */
	async getRange(nodeId: string, fromSeq: number, toSeq: number): Promise<Operation[]> {
		return this.getOperationRange(nodeId, fromSeq, toSeq)
	}

	/**
	 * Get operations from a node within a sequence number range.
	 */
	async getOperationRange(nodeId: string, fromSeq: number, toSeq: number): Promise<Operation[]> {
		this.ensureOpen()
		const allOps: Operation[] = []

		for (const collectionName of Object.keys(this.schema.collections)) {
			const rows = await this.adapter.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collectionName}`)} WHERE node_id = ? AND sequence_number >= ? AND sequence_number <= ? ORDER BY sequence_number ASC`,
				[nodeId, fromSeq, toSeq],
			)
			for (const row of rows) {
				allOps.push(deserializeOperationWithCollection(row, collectionName))
			}
		}

		// Sort by sequence number across collections
		allOps.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
		return allOps
	}

	/**
	 * A node's next operations with `afterSeq < sequence <= toSeq`, in sequence order: the first
	 * `limit`, and any other that shares the last one's sequence (legacy pairs), so the next
	 * page can start above it. Costs what it returns, whatever gaps the sequence numbers have.
	 */
	async getOperationsAfter(
		nodeId: string,
		afterSeq: number,
		toSeq: number,
		limit: number,
	): Promise<Operation[]> {
		this.ensureOpen()
		const found: Operation[] = []
		for (const collectionName of Object.keys(this.schema.collections)) {
			const rows = await this.adapter.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collectionName}`)} WHERE node_id = ? AND sequence_number > ? AND sequence_number <= ? ORDER BY sequence_number ASC LIMIT ?`,
				[nodeId, afterSeq, toSeq, limit],
			)
			for (const row of rows) found.push(deserializeOperationWithCollection(row, collectionName))
		}
		found.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
		const last = found[limit - 1]
		return last ? found.filter((op) => op.sequenceNumber <= last.sequenceNumber) : found
	}

	/**
	 * Load every operation from the local append-only log across all collections.
	 * Used by sync delta computation, backup export, and time-travel replay.
	 */
	async getAllOperations(): Promise<Operation[]> {
		this.ensureOpen()
		const allOps: Operation[] = []

		for (const collectionName of Object.keys(this.schema.collections)) {
			const rows = await this.adapter.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collectionName}`)} ORDER BY sequence_number ASC`,
			)
			for (const row of rows) {
				allOps.push(deserializeOperationWithCollection(row, collectionName))
			}
		}

		return allOps
	}

	/**
	 * Rebuild an in-memory snapshot of materialized state at a causal cut in the op log.
	 * Does not mutate the live store — intended for DevTools time-travel inspection.
	 *
	 * @param operationId - Content-addressed id of the operation to replay through (inclusive)
	 * @throws {OperationError} When the operation id is not present in the local log
	 */
	async replayTo(operationId: string): Promise<ReplaySnapshot> {
		this.ensureOpen()
		const start = Date.now()
		const allOps = await this.getAllOperations()
		const aliasRows = await this.adapter.query<{ id: string; reemitted_as: string }>(
			`SELECT id, reemitted_as FROM ${SEQ_CONFLICTS_TABLE} WHERE reemitted_as IS NOT NULL AND reemitted_as <> id`,
		)
		const aliases = new Map(aliasRows.map((row) => [row.id, row.reemitted_as]))
		const snapshot = buildReplaySnapshot(
			this.schema,
			allOps,
			operationId,
			aliases,
			this.operationTransforms,
		)

		if (this.emitter) {
			this.emitter.emit({
				type: 'replay:completed',
				targetOperationId: operationId,
				operationsApplied: snapshot.operationsApplied.length,
				duration: Date.now() - start,
			})
		}

		return snapshot
	}

	/**
	 * Persist a merge trace to the durable audit log.
	 */
	async appendAuditTrace(trace: import('../audit/types').PersistedAuditTrace): Promise<void> {
		// An async function: a closed store rejects the promise (callers such as the audit
		// bridge rely on `.catch`) instead of throwing inside an event listener.
		this.ensureOpen()
		// Traces appended in the same turn (a delivery batch publishes all of its merge
		// traces together after its commit) are written in one transaction, in order, instead
		// of one autocommit write each (C3b). The returned promise settles with its trace.
		return new Promise<void>((resolve, reject) => {
			this.auditQueue.push({ trace, resolve, reject })
			if (!this.auditFlushScheduled) {
				this.auditFlushScheduled = true
				queueMicrotask(() => {
					void this.flushAuditQueue()
				})
			}
		})
	}

	private readonly auditQueue: Array<{
		trace: import('../audit/types').PersistedAuditTrace
		resolve: () => void
		reject: (error: unknown) => void
	}> = []
	private auditFlushScheduled = false

	private async flushAuditQueue(): Promise<void> {
		const group = this.auditQueue.splice(0)
		this.auditFlushScheduled = false
		if (group.length === 0) return
		try {
			const { appendAuditTrace: append, appendAuditTraces: appendAll } = await import(
				'../audit/audit-trace-store'
			)
			if (group.length > 1) {
				try {
					await appendAll(
						this.adapter,
						group.map((entry) => entry.trace),
					)
					for (const entry of group) entry.resolve()
					return
				} catch {
					// Not written as a group: each trace is written (and fails) on its own.
				}
			}
			for (const entry of group) {
				try {
					await append(this.adapter, entry.trace)
					entry.resolve()
				} catch (error) {
					entry.reject(error)
				}
			}
		} catch (error) {
			for (const entry of group) entry.reject(error)
		}
	}

	/**
	 * Read persisted audit traces with optional filters.
	 */
	async getAuditTraces(
		query?: import('../audit/types').AuditTraceQuery,
	): Promise<import('../audit/types').PersistedAuditTrace[]> {
		this.ensureOpen()
		const { readAuditTraces } = await import('../audit/audit-trace-store')
		return readAuditTraces(this.adapter, query)
	}

	/**
	 * Export operations and merge traces as a portable audit bundle.
	 */
	async exportAudit(options?: import('../audit/types').AuditExportOptions): Promise<Uint8Array> {
		this.ensureOpen()
		const { exportAudit: doExport } = await import('../audit/export-audit')
		return doExport(this.adapter, this.schema, this.nodeId, this.schema.version, options)
	}

	/**
	 * Get the schema definition.
	 */
	getSchema(): SchemaDefinition {
		return this.schema
	}

	/**
	 * The instant-updates overlay of this store, or null when it was not built with
	 * `instantUpdates`. Internal: `createApp` reads it for `app.storage.writes`, tests for
	 * the registry.
	 *
	 * @internal
	 */
	getOverlayController(): OverlayController | null {
		return this.overlayController
	}

	/**
	 * Route local CRUD through the unified apply pipeline (korajs ApplyPipeline).
	 */
	setLocalMutationHandler(handler: LocalMutationHandler | null): void {
		this.localMutationHandler = handler
		for (const col of this.collections.values()) {
			col.setMutationHandler(handler)
		}
	}

	/**
	 * Notify this store that another same-origin runtime committed an operation to
	 * the shared local database. The operation has already been persisted and
	 * materialized by the database owner; this method only advances in-memory causal
	 * watermarks and invalidates local reactive queries so already-open tabs stay
	 * live without reapplying or rewriting the operation.
	 */
	notifyExternalOperation(operation: Operation): void {
		this.ensureOpen()
		const definition = this.schema.collections[operation.collection]
		if (!definition) {
			return
		}
		this.recordOperationSequence(operation)
		this.subscriptionManager.invalidateFromPeer(operation.collection)
	}

	/**
	 * Notify this store that another same-origin runtime changed rows of a collection
	 * in the shared local database without an operation this tab can see (a re-fold,
	 * a scope retraction, a restore; RT-98). Only re-runs the affected live queries.
	 *
	 * @param collection - The collection whose rows changed
	 */
	notifyExternalChange(collection: string): void {
		this.ensureOpen()
		if (!this.schema.collections[collection]) return
		this.subscriptionManager.invalidateFromPeer(collection)
	}

	/**
	 * Listen to every committed change this store makes to collection rows: local
	 * writes, remote applies, and changes without a new operation (re-folds, scope
	 * retraction, cascade settling, rematerialization, restore). The cross-tab bus
	 * relays these to other tabs on the same database (RT-98).
	 *
	 * @returns An unsubscribe function
	 */
	onRecordsChanged(listener: RecordsChangeListener): () => void {
		return this.subscriptionManager.onRecordsChanged(listener)
	}

	/**
	 * Build the local write context for a collection: everything the single local
	 * write path needs (used by Collection writes and by ApplyPipeline).
	 */
	createMutationContext(
		collection: string,
		options?: {
			extraCausalDeps?: string[]
			/**
			 * Stamp the writes with this clock instead of the store's (it must be this
			 * node's). Used for the side effects of a remote delete, stamped right after
			 * the delete like the server's copy (seam 5), never with the device's "now".
			 */
			clock?: HybridLogicalClock
		},
	): LocalMutationContext {
		this.ensureOpen()
		const definition = this.schema.collections[collection]
		if (!definition || !this.clock) {
			throw new StoreNotOpenError()
		}
		const beforeLocalDelete = this.localMutationHandler?.beforeLocalDelete
		const fold = this.activeFold()
		// Writes with a custom clock or extra causal parents are system writes (the side
		// effects of a remote delete): never shown early, they are not the user's edits.
		const overlay =
			options?.clock === undefined && options?.extraCausalDeps === undefined
				? this.overlayController?.overlay
				: undefined
		return {
			...(fold ? { fold } : {}),
			...(overlay ? { overlay } : {}),
			collection,
			definition,
			schema: this.schema,
			adapter: this.adapter,
			clock: options?.clock ?? this.clock,
			...(options?.clock ? { clockFollowsParent: true } : {}),
			nodeId: this.nodeId,
			onMutation: (collectionName, operation) =>
				this.publishLocalOperation(collectionName, operation),
			relationEnforcer: this.relationEnforcer,
			causalTracker: this.causalTracker,
			...(options?.extraCausalDeps ? { extraCausalDeps: options.extraCausalDeps } : {}),
			...(this.secretKeyProvider ? { secretKeyProvider: this.secretKeyProvider } : {}),
			...(this.maxOperationBytes !== undefined
				? { maxOperationBytes: this.maxOperationBytes }
				: {}),
			assertLocalWriteAllowed: () => this.assertLocalWriteAllowed(),
			signedInUser: () => this.stampingUser,
			...(beforeLocalDelete
				? { beforeLocalDelete: beforeLocalDelete.bind(this.localMutationHandler) }
				: {}),
			onStorageError: (error) => this.reportStorageError(error),
			onWriteDurabilityError: (error, operationIds) =>
				this.reportWriteDurabilityError(error, operationIds),
			onWriteDurable: () => this.reportWriteDurabilityRestored(),
		}
	}

	/**
	 * Load a materialized row by ID, including soft-deleted tombstones.
	 */
	async findMaterializedRow(
		collection: string,
		recordId: string,
	): Promise<MaterializedRowSnapshot | null> {
		this.ensureOpen()
		return this.findMaterializedRowIn(this.adapter, collection, recordId)
	}

	/**
	 * A collection's reads through `tx`, with the same SQL and deserialization as
	 * `store.collection(name)` (the same {@link QueryBuilder}, on a read-only view of `tx`).
	 */
	private readInTransaction(tx: Transaction, collection: string): RemoteBatchCollectionReader {
		const definition = this.schema.collections[collection]
		if (!definition) {
			throw new KoraError(`Unknown collection "${collection}"`, 'UNKNOWN_COLLECTION', {
				collection,
			})
		}
		const readOnly = (method: string): never => {
			throw new KoraError(
				`A remote batch's read view cannot ${method}: write through the batch.`,
				'REMOTE_BATCH_READ_ONLY',
				{ collection, method },
			)
		}
		const view: StorageAdapter = {
			open: async () => readOnly('open'),
			close: async () => readOnly('close'),
			execute: async () => readOnly('execute'),
			query: <T>(sql: string, params?: unknown[]) => tx.query<T>(sql, params),
			transaction: async () => readOnly('transaction'),
			migrate: async () => readOnly('migrate'),
		}
		return {
			findById: async (id) => {
				const rows = await tx.query<RawCollectionRow>(
					`SELECT * FROM ${quoteIdent(collection)} WHERE id = ? AND _deleted = 0`,
					[id],
				)
				const row = rows[0]
				return row ? deserializeRecord(row, definition.fields) : null
			},
			where: (conditions) =>
				new QueryBuilder(
					collection,
					definition,
					view,
					this.subscriptionManager,
					conditions,
					this.schema,
				),
		}
	}

	/** {@link findMaterializedRow} through a given handle (a transaction, or the adapter). */
	private async findMaterializedRowIn(
		reader: Pick<Transaction, 'query'>,
		collection: string,
		recordId: string,
	): Promise<MaterializedRowSnapshot | null> {
		const definition = this.schema.collections[collection]
		if (!definition) {
			return null
		}

		const rows = await reader.query<RawCollectionRow>(
			`SELECT * FROM ${quoteIdent(collection)} WHERE id = ?`,
			[recordId],
		)
		const row = rows[0]
		if (!row) {
			return null
		}

		return {
			record: deserializeRecord(row, definition.fields),
			deleted: row._deleted === 1,
		}
	}

	/**
	 * Raw version state of a materialized row, for optimistic-concurrency guarded
	 * applies: capture this snapshot before computing a merge, pass it as
	 * `guardRowState`, and the apply refuses to write if the row changed since.
	 * Returns null when no row exists (which is itself a valid guard state — the
	 * apply then requires the row to still be absent).
	 */
	async getRowVersionState(collection: string, recordId: string): Promise<RowVersionState | null> {
		this.ensureOpen()
		if (!this.schema.collections[collection]) {
			return null
		}
		const rows = await this.adapter.query<RawCollectionRow>(
			`SELECT _version, _field_versions FROM ${quoteIdent(collection)} WHERE id = ?`,
			[recordId],
		)
		const row = rows[0]
		if (!row) {
			return null
		}
		return {
			version: typeof row._version === 'string' ? row._version : null,
			fieldVersions: typeof row._field_versions === 'string' ? row._field_versions : null,
		}
	}

	/**
	 * Latest operation from this device for a record (used for delete-vs-update merge on sync).
	 */
	/**
	 * Load the last server version vector acknowledged by this client (persisted in `_kora_meta`).
	 */
	async loadLastAckedServerVector(): Promise<VersionVector> {
		this.ensureOpen()
		return loadLastAckedServerVector(this.adapter)
	}

	/**
	 * Persist the last server version vector this client believes the server has applied.
	 */
	async saveLastAckedServerVector(vector: VersionVector): Promise<void> {
		this.ensureOpen()
		await saveLastAckedServerVector(this.adapter, vector)
	}

	/**
	 * Load the per-device node token the sync server issued for this node id (RT-12).
	 */
	async loadNodeToken(nodeId?: string): Promise<string | null> {
		this.ensureOpen()
		return loadNodeToken(this.adapter, nodeId ?? this.nodeId)
	}

	/**
	 * Persist the per-device node token under its node id (the current one by default).
	 */
	async saveNodeToken(token: string, nodeId?: string): Promise<void> {
		this.ensureOpen()
		await saveNodeToken(this.adapter, token, nodeId ?? this.nodeId)
	}

	/**
	 * Load the node ids the sync server named authoritative (protocol v2), or null when
	 * no protocol-2 server ever answered.
	 */
	async loadAuthoritativeNodeIds(): Promise<string[] | null> {
		this.ensureOpen()
		return loadAuthoritativeNodeIds(this.adapter)
	}

	/**
	 * Persist the node ids the sync server named authoritative (protocol v2). Same as
	 * {@link setAuthoritativeNodeIds}: merged into the union of learned explicit ids,
	 * and the fold re-folds affected records only when that set grows.
	 */
	async saveAuthoritativeNodeIds(nodeIds: string[]): Promise<void> {
		await this.setAuthoritativeNodeIds(nodeIds)
	}

	/**
	 * Load persisted delta cursor for resuming paginated initial sync.
	 */
	async loadDeltaCursor(): Promise<string | null> {
		this.ensureOpen()
		return loadDeltaCursor(this.adapter)
	}

	/**
	 * Persist or clear the delta cursor for paginated initial sync resume.
	 */
	async saveDeltaCursor(cursor: string | null): Promise<void> {
		this.ensureOpen()
		await saveDeltaCursor(this.adapter, cursor)
	}

	/**
	 * Load the persisted delivery watermark for a view signature (0 when none recorded).
	 * Defaults to the unfiltered view so existing single-watermark reads keep working.
	 */
	async loadDeliveryWatermark(signature = ''): Promise<number> {
		this.ensureOpen()
		return loadDeliveryWatermark(this.adapter, signature)
	}

	/**
	 * Persist the delivery watermark for a view signature so it survives a client restart.
	 */
	async saveDeliveryWatermark(
		signature: string,
		watermark: number,
		completion?: OfflineCompletion,
		anchor?: string,
	): Promise<void> {
		this.ensureOpen()
		await this.clearOverlayOnWatermarkReset(signature, watermark)
		await saveDeliveryWatermark(this.adapter, signature, watermark, completion, anchor)
	}

	/**
	 * A view's delivery watermark going back to 0 is a full resync (a forced resync, a
	 * snapshot resync, a sequence-conflict recovery): the stream replays the view, so
	 * nothing pending is kept over it (I12). Only reads when something is pending.
	 */
	private async clearOverlayOnWatermarkReset(signature: string, watermark: number): Promise<void> {
		const controller = this.overlayController
		if (!controller || watermark !== 0 || controller.registry.list().length === 0) return
		if ((await loadDeliveryWatermark(this.adapter, signature)) > 0) controller.clear()
	}

	/** Record that a delivery unit is about to apply operations (offline-readiness 4.1). */
	async openOfflineUnit(unit: OfflineUnitKey): Promise<void> {
		this.ensureOpen()
		await openOfflineUnit(this.adapter, unit)
	}

	/** Delete every completion mark (clear-before-apply, watermark resets). */
	async clearOfflineMarks(): Promise<void> {
		this.ensureOpen()
		await clearOfflineMarks(this.adapter)
	}

	/** Every completion mark and open unit key. */
	async loadOfflineMarks(): Promise<OfflineMarksSnapshot> {
		this.ensureOpen()
		return loadOfflineMarks(this.adapter)
	}

	/** Every pin of `app.offline.keep()`, oldest first. */
	async loadOfflinePins(): Promise<StoredOfflinePin[]> {
		this.ensureOpen()
		return loadOfflinePins(this.adapter)
	}

	/** Every component hold on a pin, across all tabs. */
	async loadOfflinePinHolds(): Promise<StoredOfflinePinHold[]> {
		this.ensureOpen()
		return loadOfflinePinHolds(this.adapter)
	}

	/**
	 * `keep()`: record a pin (idempotent) and mark it explicit. Refused past the pin limit
	 * (`OFFLINE_PIN_LIMIT`). Durable when the promise resolves, on the IndexedDB fallback too.
	 */
	async keepOfflinePin(pin: NewOfflinePin): Promise<OfflinePinWriteResult> {
		this.ensureOpen()
		return this.writeOfflinePins(() => keepOfflinePin(this.adapter, pin, Date.now()))
	}

	/** `release()`: clear the explicit flag; the pin goes when no component holds it. */
	async releaseOfflinePin(
		id: string,
		options: { stillHeld?: boolean } = {},
	): Promise<OfflinePinWriteResult> {
		this.ensureOpen()
		return this.writeOfflinePins(() => releaseOfflinePin(this.adapter, id, options))
	}

	/** Create a pin without marking it kept by the app (explicit-mode holds). */
	async ensureOfflinePin(pin: NewOfflinePin): Promise<OfflinePinWriteResult> {
		this.ensureOpen()
		return this.writeOfflinePins(() => ensureOfflinePin(this.adapter, pin, Date.now()))
	}

	/** A component starts holding a pin, creating it when absent. */
	async addOfflinePinHold(
		pin: NewOfflinePin,
		hold: Omit<StoredOfflinePinHold, 'pinId'>,
	): Promise<OfflinePinWriteResult> {
		this.ensureOpen()
		return this.writeOfflinePins(() => addOfflinePinHold(this.adapter, pin, hold, Date.now()))
	}

	/** A component stops holding a pin; the pin goes with its last holder unless explicit. */
	async removeOfflinePinHold(pinId: string, holder: string): Promise<OfflinePinWriteResult> {
		this.ensureOpen()
		return this.writeOfflinePins(() => removeOfflinePinHold(this.adapter, pinId, holder))
	}

	/** Delete the holds of tabs for which `isStale(tabId)` is true, and pins only they kept. */
	async pruneOfflinePinHolds(
		isStale: (tabId: string) => boolean,
	): Promise<{ holdsRemoved: number; pinsRemoved: number }> {
		this.ensureOpen()
		return this.writeOfflinePins(() => pruneOfflinePinHolds(this.adapter, isStale))
	}

	/** Record when a pin was last seen complete (display only). */
	async markOfflinePinCompleted(id: string, at: number | null): Promise<void> {
		this.ensureOpen()
		// Display only: no durability barrier (a lost value is re-derived).
		await this.trackWrite({ operation: 'offline-pin-completed' }, () =>
			markOfflinePinCompleted(this.adapter, id, at),
		)
	}

	private writeOfflinePins<T>(write: () => Promise<T>): Promise<T> {
		// Through the write gate (a superseded tab writes nothing), and durable before it
		// resolves: on the IndexedDB fallback that means a stored snapshot.
		return this.trackWrite({ operation: 'offline-pin' }, async () => {
			const result = await write()
			await this.adapter.ensureDurable?.()
			return result
		})
	}

	/**
	 * Resolves once everything committed so far is in a persisted snapshot, without forcing
	 * one. Null on adapters whose commits are durable.
	 */
	whenPersisted(): Promise<void> | null {
		this.ensureOpen()
		return this.adapter.whenPersisted ? this.adapter.whenPersisted() : null
	}

	/** The server history this database is in step with, as the sync layer saved it (JSON). */
	async loadHistoryEpoch(): Promise<string | null> {
		this.ensureOpen()
		return loadHistoryEpoch(this.adapter)
	}

	async saveHistoryEpoch(record: string): Promise<void> {
		this.ensureOpen()
		await saveHistoryEpoch(this.adapter, record)
	}

	/** By node id, the sequence up to which {@link compact} dropped operations from the log. */
	async getCompactedThrough(): Promise<VersionVector> {
		this.ensureOpen()
		const through = createVersionVector()
		if (!this.activeFold()) return through
		const rows = await this.adapter.query<{ node_id: string; sequence_number: number }>(
			`SELECT node_id, sequence_number FROM ${COMPACTED_THROUGH_TABLE}`,
		)
		for (const row of rows) through.set(row.node_id, row.sequence_number)
		return through
	}

	/**
	 * Load every persisted view watermark, keyed by signature.
	 */
	async loadAllDeliveryWatermarks(): Promise<Record<string, number>> {
		this.ensureOpen()
		return loadAllDeliveryWatermarks(this.adapter)
	}

	/**
	 * Delete a persisted view watermark (safe: the view back-fills from 0 when next visited).
	 */
	async deleteDeliveryWatermark(signature: string): Promise<void> {
		this.ensureOpen()
		await this.clearOverlayOnWatermarkReset(signature, 0)
		await deleteDeliveryWatermark(this.adapter, signature)
		await deleteOfflineViewMarks(this.adapter, signature)
		await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [
			`${DELIVERY_ANCHOR_META_PREFIX}${signature}`,
		])
	}

	/**
	 * Record delivered operations the sync engine deliberately did not apply (inbound
	 * quarantine, W4) and, when given, advance a view's delivery watermark in the same
	 * transaction, so the watermark never passes an operation that is neither applied nor
	 * recorded.
	 */
	async saveInboundQuarantine(
		entries: UnappliedOperation[],
		watermark?: {
			signature: string
			watermark: number
			completion?: OfflineCompletion
			anchor?: string
		},
	): Promise<void> {
		this.ensureOpen()
		await saveUnappliedOperations(this.adapter, entries, watermark)
	}

	/** Every quarantined inbound operation, oldest delivery first. */
	async loadInboundQuarantine(): Promise<UnappliedOperation[]> {
		this.ensureOpen()
		return loadUnappliedOperations(this.adapter)
	}

	/** Remove quarantined inbound operations (applied on replay, or reconciled). */
	async removeInboundQuarantine(operationIds: string[]): Promise<void> {
		this.ensureOpen()
		await removeUnappliedOperations(this.adapter, operationIds)
	}

	/**
	 * The contiguous acknowledged prefix of this device's own operations for a node id,
	 * or null when none was recorded under that contract (W3).
	 */
	async loadOwnAckedThrough(nodeId: string): Promise<number | null> {
		this.ensureOpen()
		return loadOwnAckedThrough(this.adapter, nodeId)
	}

	/**
	 * How far a node's operations were ever acknowledged. Unlike the prefix this never goes back:
	 * other devices may hold those operations, so they are never given another id.
	 */
	async loadOwnSharedThrough(nodeId: string): Promise<number> {
		this.ensureOpen()
		return loadOwnSharedThrough(this.adapter, nodeId)
	}

	/** Persist the contiguous acknowledged own-operation prefix for a node id. */
	async saveOwnAckedThrough(nodeId: string, sequence: number): Promise<void> {
		this.ensureOpen()
		await saveOwnAckedThrough(this.adapter, nodeId, sequence)
	}

	/** The downlink scope the sync server last accepted (null when none). */
	async loadAcceptedDownlinkScope(): Promise<Record<string, Record<string, unknown>> | null> {
		this.ensureOpen()
		return loadAcceptedDownlinkScope(this.adapter)
	}

	/** Persist (or clear) the downlink scope the sync server last accepted. */
	/**
	 * Delivery anchors by view signature, each with the watermark it belongs to. The sync
	 * engine reports a view's anchor at handshake only while it still matches the view's
	 * watermark, which is how a server whose log was rewound by a restore recognizes it.
	 */
	async loadDeliveryAnchors(): Promise<Record<string, { watermark: number; anchor: string }>> {
		this.ensureOpen()
		const rows = await this.adapter.query<{ key: string; value: string }>(
			'SELECT key, value FROM _kora_meta WHERE substr(key, 1, ?) = ?',
			[DELIVERY_ANCHOR_META_PREFIX.length, DELIVERY_ANCHOR_META_PREFIX],
		)
		const anchors: Record<string, { watermark: number; anchor: string }> = {}
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.value) as { watermark?: unknown; anchor?: unknown }
				if (typeof parsed.watermark === 'number' && typeof parsed.anchor === 'string') {
					anchors[row.key.slice(DELIVERY_ANCHOR_META_PREFIX.length)] = {
						watermark: parsed.watermark,
						anchor: parsed.anchor,
					}
				}
			} catch {
				// An unreadable anchor is no anchor: the handshake omits it.
			}
		}
		return anchors
	}

	/** Persist a view's delivery anchor, replacing the previous one. */
	async saveDeliveryAnchor(
		signature: string,
		record: { watermark: number; anchor: string },
	): Promise<void> {
		this.ensureOpen()
		await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			`${DELIVERY_ANCHOR_META_PREFIX}${signature}`,
			JSON.stringify({ watermark: record.watermark, anchor: record.anchor }),
		])
	}

	/** The access read rules' key this device was last fully re-scoped under (null: none). */
	async loadAccessRulesKey(): Promise<string | null> {
		this.ensureOpen()
		const rows = await this.adapter.query<{ value: string }>(
			'SELECT value FROM _kora_meta WHERE key = ?',
			[ACCESS_RULES_KEY_META_KEY],
		)
		return rows[0]?.value ?? null
	}

	/** Persist the access read rules' key this device was fully re-scoped under. */
	async saveAccessRulesKey(key: string): Promise<void> {
		this.ensureOpen()
		await this.adapter.execute('INSERT OR REPLACE INTO _kora_meta (key, value) VALUES (?, ?)', [
			ACCESS_RULES_KEY_META_KEY,
			key,
		])
	}

	async saveAcceptedDownlinkScope(
		scope: Record<string, Record<string, unknown>> | null,
	): Promise<void> {
		this.ensureOpen()
		await saveAcceptedDownlinkScope(this.adapter, scope)
	}

	/**
	 * Local operations not yet reflected on the server version vector.
	 */
	async getUnsyncedOperations(serverVector: VersionVector): Promise<Operation[]> {
		this.ensureOpen()
		return collectOperationsAheadOfServer(
			this.getVersionVector(),
			serverVector,
			(nodeId, fromSeq, toSeq) => this.getOperationRange(nodeId, fromSeq, toSeq),
		)
	}

	/**
	 * Move this device to a fresh node id, re-authoring its never-acknowledged
	 * operations under it (RT-21). Used when the sync server refuses the current node
	 * id (`NODE_ID_CLAIMED`): the device keeps every local write and uploads it under
	 * the new id. Acknowledged history stays under the old id. Persisted atomically;
	 * later writes use the new id.
	 *
	 * @param unsyncedOpIds - Ids of this node's operations the server never acknowledged
	 * @returns The new node id and the rewritten operations (for the outbound queue)
	 * @throws {KoraError} When the node id is pinned (`StoreConfig.nodeId`, or per-tab isolation)
	 */
	async rotateNodeId(unsyncedOpIds: string[]): Promise<NodeRotationResult> {
		this.ensureOpen()
		if (this.configNodeId || this.isolation === 'per-tab') {
			throw new KoraError(
				'This store uses a pinned node id, so it cannot move to a fresh one after the sync server refused it.',
				'NODE_ID_PINNED',
				{
					nodeId: this.nodeId,
					fix: 'Remove StoreConfig.nodeId, or give the device a node id no other device uses.',
				},
			)
		}
		const oldNodeId = this.nodeId
		const oldClock = this.clock
		const oldBinding = (await listLocalNodes(this.adapter)).find(
			(node) => node.nodeId === oldNodeId,
		)
		const freshNodeId = generateUUIDv7()
		const touched = new Map<string, Set<string>>()
		await ensureLocalSyncRecordTables(this.adapter)
		const result = await rotateUnsyncedOperationsInLog(
			this.adapter,
			this.schema,
			unsyncedOpIds,
			oldNodeId,
			freshNodeId,
			{
				// Registered, bound and re-folded in the rewrite's transaction: the re-authored
				// operations have new ids that their records' fold states must name, and keep
				// their author (RT-50), so they are never held as unassigned.
				inTransaction: this.refoldInRewrite(touched, async (tx) => {
					await registerLocalNode(tx, freshNodeId)
					if (oldBinding?.principal) {
						await setLocalNodePrincipal(
							tx,
							freshNodeId,
							oldBinding.principal,
							oldBinding.binding ?? 'app',
						)
					}
				}),
			},
		)
		this.nodeId = result.nodeId
		const clock = new StoreClock(this.nodeId, this.deviceTime)
		if (oldClock) clock.advanceTo({ ...oldClock.now(), nodeId: this.nodeId })
		this.clock = clock
		this.causalTracker = new CausalTracker()
		this.sequenceManager = new SequenceManager(this.adapter, this.nodeId)
		this.versionVector = await this.loadVersionVector()
		// The persisted counter (MAX with the stored value, W6), not a local count.
		this.sequenceNumber = this.versionVector.get(this.nodeId) ?? result.operations.length
		for (const collection of this.collections.values()) {
			collection.rebindNode(clock, this.nodeId, this.relationEnforcer, this.causalTracker)
		}
		this.invalidateRefolded(touched)
		return result
	}

	/**
	 * Re-author another local node's never-acknowledged operations under a fresh node id
	 * bound to `principal` (the user they belong to). Used when the sync server refuses an
	 * adopted node whose writes belong to the signed-in user (the app assigned them, or
	 * the node was created for them) but which no claims-aware server ever accepted: a
	 * beta.12 database's node with history the server recorded no owner for. The store's
	 * own node id, clock and counters are untouched; the fresh node is registered, so the
	 * sync engine adopts it like any other local node.
	 *
	 * @param fromNodeId - The refused local node (never the store's own)
	 * @param unsyncedOpIds - Ids of its operations the server never acknowledged
	 * @param principal - The user the writes belong to (the fresh node's binding)
	 * @returns The fresh node id and the rewritten operations (for the outbound queue)
	 * @throws {KoraError} `NODE_ID_UNKNOWN` when `fromNodeId` is the store's own node or
	 *   not a local node
	 */
	async reauthorLocalNode(
		fromNodeId: string,
		unsyncedOpIds: string[],
		principal: string,
	): Promise<NodeRotationResult> {
		this.ensureOpen()
		const from = (await listLocalNodes(this.adapter)).find((node) => node.nodeId === fromNodeId)
		if (fromNodeId === this.nodeId || !from) {
			throw new KoraError(
				`Node id "${fromNodeId}" is not another local node of this database, so its writes cannot be re-authored.`,
				'NODE_ID_UNKNOWN',
				{ nodeId: fromNodeId, storeNodeId: this.nodeId },
			)
		}
		const freshNodeId = generateUUIDv7()
		const touched = new Map<string, Set<string>>()
		await ensureLocalSyncRecordTables(this.adapter)
		const result = await rotateUnsyncedOperationsInLog(
			this.adapter,
			this.schema,
			unsyncedOpIds,
			fromNodeId,
			freshNodeId,
			{
				moveDatabaseNode: false,
				inTransaction: this.refoldInRewrite(touched, async (tx) => {
					await registerLocalNode(tx, freshNodeId)
					await setLocalNodePrincipal(tx, freshNodeId, principal, 'fresh')
				}),
			},
		)
		this.versionVector = await this.loadVersionVector()
		this.invalidateRefolded(touched)
		return result
	}

	/**
	 * Re-author a retired local node's operations under this store's own node (a browser
	 * shared between accounts: see `LocalNodeRecord.retired`). The caller passes the ones
	 * the sync server does NOT hold (it asked by id) and that it never refused for good;
	 * the server's version-vector entry for a shared node says nothing about this
	 * database's writes, so it is never used here. Each keeps its type, record, data and
	 * HLC wall time and counter, and takes the own node id (in `nodeId` and
	 * `timestamp.nodeId`), the own node's next sequence numbers (allocated in the same
	 * transaction as every local write's), and a recomputed content id; causal deps among
	 * them are rewritten and materialized versions re-stamped (the node-rotation path).
	 *
	 * When a rewritten timestamp would equal one the own node already used (a device clock
	 * that went back), the operations go to a fresh node bound to the same user instead,
	 * which uploads like any adopted node.
	 *
	 * @param fromNodeId - The retired node (never the store's own)
	 * @param operationIds - Its operations to re-author
	 * @returns The node they now belong to, the rewritten operations and the id mapping
	 * @throws {KoraError} `NODE_ID_UNKNOWN` when `fromNodeId` is the store's own node or not
	 *   a retired local node
	 */
	async reauthorIntoOwnNode(
		fromNodeId: string,
		operationIds: string[],
	): Promise<NodeRotationResult> {
		this.ensureOpen()
		const nodes = await listLocalNodes(this.adapter)
		const from = nodes.find((node) => node.nodeId === fromNodeId)
		if (fromNodeId === this.nodeId || !from?.retired) {
			throw new KoraError(
				`Node id "${fromNodeId}" is not a retired local node of this database, so its writes cannot be re-authored under it.`,
				'NODE_ID_UNKNOWN',
				{ nodeId: fromNodeId, storeNodeId: this.nodeId },
			)
		}
		const ownPrincipal = nodes.find((node) => node.nodeId === this.nodeId)?.principal ?? null
		const principal = from.principal ?? null
		let result: NodeRotationResult
		const touched = new Map<string, Set<string>>()
		if (principal !== null && principal === ownPrincipal) {
			try {
				result = await rotateUnsyncedOperationsInLog(
					this.adapter,
					this.schema,
					operationIds,
					fromNodeId,
					this.nodeId,
					{ moveDatabaseNode: false, append: true, inTransaction: this.refoldInRewrite(touched) },
				)
			} catch (error) {
				if (!(error instanceof KoraError) || error.code !== 'TIMESTAMP_TAKEN') throw error
				touched.clear()
				result = await this.reauthorUnderFreshNode(fromNodeId, operationIds, principal, touched)
			}
		} else if (principal !== null) {
			result = await this.reauthorUnderFreshNode(fromNodeId, operationIds, principal, touched)
		} else {
			throw new KoraError(
				`Node id "${fromNodeId}" has no recorded user, so its writes cannot be re-authored for anyone.`,
				'NODE_ID_UNKNOWN',
				{ nodeId: fromNodeId, storeNodeId: this.nodeId },
			)
		}
		this.versionVector = await this.loadVersionVector()
		this.sequenceNumber = this.versionVector.get(this.nodeId) ?? this.sequenceNumber
		this.invalidateRefolded(touched)
		return result
	}

	/**
	 * Which of `operations` change something else again when they are applied a second time under
	 * another id (an increment, a delta of a counter): a copy of one of them must never reach a
	 * device that may hold the first.
	 */
	findCountedTwice(operations: readonly Operation[]): Set<string> {
		return new Set(
			operations
				.filter((op) => countsTwice(op, this.schema, this.operationTransforms ?? []))
				.map((op) => op.id),
		)
	}

	private async reauthorUnderFreshNode(
		fromNodeId: string,
		operationIds: string[],
		principal: string,
		touched: Map<string, Set<string>>,
	): Promise<NodeRotationResult> {
		const freshNodeId = generateUUIDv7()
		await ensureLocalSyncRecordTables(this.adapter)
		return rotateUnsyncedOperationsInLog(
			this.adapter,
			this.schema,
			operationIds,
			fromNodeId,
			freshNodeId,
			{
				moveDatabaseNode: false,
				inTransaction: this.refoldInRewrite(touched, async (tx) => {
					await registerLocalNode(tx, freshNodeId)
					await setLocalNodePrincipal(tx, freshNodeId, principal, 'fresh')
				}),
			},
		)
	}

	/**
	 * Move this database back to a node id it authored under before (RT-38): after the
	 * sync server refused the current node, the device tries a node a returning user
	 * owns. Nothing is rewritten; later writes use `nodeId`.
	 *
	 * @throws {KoraError} When the node id is pinned, or `nodeId` is not a local node
	 */
	async switchNodeId(nodeId: string): Promise<void> {
		this.ensureOpen()
		if (this.configNodeId || this.isolation === 'per-tab') {
			throw new KoraError(
				'This store uses a pinned node id, so it cannot switch to another one.',
				'NODE_ID_PINNED',
				{ nodeId: this.nodeId },
			)
		}
		if (nodeId === this.nodeId) return
		if (isReservedNodeId(nodeId)) throw new ReservedNodeIdError(nodeId, 'switchNodeId')
		const known = (await listLocalNodes(this.adapter)).some((node) => node.nodeId === nodeId)
		if (!known) {
			throw new KoraError(
				`Node id "${nodeId}" was never used by this database, so the store cannot switch to it.`,
				'NODE_ID_UNKNOWN',
				{ nodeId },
			)
		}
		await this.adapter.transaction((tx) => moveDatabaseNodeId(tx, nodeId))
		await this.rebindToNode(nodeId)
	}

	/** Point the clock, sequence counter and collections at `nodeId` (already persisted). */
	private async rebindToNode(nodeId: string): Promise<void> {
		// Another node, user or database state: nothing pending describes it (I12).
		this.overlayController?.clear()
		const oldClock = this.clock
		this.nodeId = nodeId
		const clock = new StoreClock(this.nodeId, this.deviceTime)
		if (oldClock) clock.advanceTo({ ...oldClock.now(), nodeId: this.nodeId })
		this.clock = clock
		this.causalTracker = new CausalTracker()
		this.sequenceManager = new SequenceManager(this.adapter, this.nodeId)
		this.versionVector = await this.loadVersionVector()
		this.sequenceNumber = this.versionVector.get(this.nodeId) ?? 0
		for (const collection of this.collections.values()) {
			collection.rebindNode(clock, this.nodeId, this.relationEnforcer, this.causalTracker)
		}
	}

	/**
	 * Bind this database's writes to the signed-in user (RT-42). Call it whenever the
	 * signed-in user is known or changes, BEFORE the next local write (`createApp` does
	 * so at start and on every auth change of `sync.authClient`).
	 *
	 * - The current node belongs to `principal`: nothing changes.
	 * - The current node is unbound and has no history (no write, never synced): it is
	 *   bound to `principal` (every write under it from now on is theirs).
	 * - The current node is unbound but has history (a database from before RT-42, or
	 *   writes made while nobody was signed in): its owner is NOT guessed (RT-50). The
	 *   store moves to `principal`'s own node, and the old node's owner is learned from
	 *   the sync server (the first accepted handshake as it binds it; a refusal rules
	 *   that user out). A node that never synced cannot be attributed by anyone: its
	 *   unsynced writes are held for the app to assign or discard (`app.sync.assignHeld`,
	 *   `app.sync.discardHeld`).
	 * - It belongs to another user: the store moves to `principal`'s own local node (the
	 *   most recent one, not held), or to a fresh node bound to `principal`. Nothing is
	 *   rewritten: the other user's unsynced writes stay under their node, and sync never
	 *   uploads them on this user's session (they count as `heldOperations`).
	 *
	 * A pinned node id (`StoreConfig.nodeId`, such as an auth device id) cannot move:
	 * `conflict` is then true when it belongs to another user, and sync refuses to
	 * upload it under `principal`; an unbound pinned node with history stays unbound
	 * until the server accepts it for a user. Under `per-tab` isolation the tab moves to
	 * a fresh per-tab node.
	 *
	 * @param principal - The signed-in user id
	 * @returns The node now in use and whether it changed
	 */
	async bindPrincipal(principal: string): Promise<PrincipalBinding> {
		// A different user than the last one: their view starts without the previous
		// user's pending writes (I12).
		const changingUser = this.signedInPrincipal !== null && principal !== this.signedInPrincipal
		if (changingUser) this.overlayController?.clear()
		// Another user is signing in: until their node is bound, no insert is stamped with
		// either user (it would be written on the previous user's node, as them). Set before
		// anything is awaited, so no insert can slip in between.
		if (principal !== this.stampingUser) this.stampingUser = null
		// What was read for the previous user must not be readable by this one (I5).
		if (changingUser) await this.clearSeedsAtClearPoint('a change of user')
		const binding = await this.bindPrincipalToNode(principal)
		// The server's word was about the previous user; another user may own the node.
		if (principal !== this.signedInPrincipal) this.pinnedNodeRefusedByServer = false
		// While the pinned node belongs to another user, local writes are refused (F9):
		// they could only be written under that user's node and would upload as theirs.
		this.pinnedNodeOwnedBy = binding.conflict
			? ((await listLocalNodes(this.adapter)).find((node) => node.nodeId === this.nodeId)
					?.principal ?? null)
			: null
		this.signedInPrincipal = principal
		this.stampingUser = principal
		return binding
	}

	/**
	 * The user signed out: inserts stop stamping `stamp('userId')` fields with the previous
	 * user. The node binding is left as it is (the next sign-in decides it).
	 */
	clearSignedInUser(): void {
		// Sign-out: what this tab was showing as pending was the signed-out user's (I12).
		this.overlayController?.clear()
		this.stampingUser = null
		// The purge is asynchronous; a failure is reported (SEED_PURGE_FAILED), not lost.
		void this.clearSeedsAtClearPoint('sign-out').catch(() => undefined)
	}

	/**
	 * The sync server refused this store's pinned node id because another user owns it
	 * (`owned: true`), or later accepted it (`false`). A pinned node cannot move to a fresh
	 * id, so writes made under it could only ever upload as its owner: while the server
	 * says so, local writes are refused (F9). A no-op for a store whose node is not pinned
	 * (it moves to a fresh node instead).
	 *
	 * @param owned - Whether the server reported the node owned by another user
	 */
	setPinnedNodeOwnedElsewhere(owned: boolean): void {
		if (!this.configNodeId) return
		this.pinnedNodeRefusedByServer = owned
	}

	/**
	 * Make this store read-only (a reason) or writable again (null). While read-only, every local
	 * write (insert, update, delete, transaction) throws {@link StoreReadOnlyError} before anything
	 * is recorded; reads, subscriptions and incoming sync carry on. It applies to this app instance
	 * only and is not persisted.
	 *
	 * @param reason - Why, in words a person reads ("previewing as Ama"); null to allow writes again
	 */
	setReadOnly(reason: string | null): void {
		this.readOnlyReason = reason && reason.trim() !== '' ? reason : null
	}

	/** The reason this store is read-only, or null when it is writable. */
	getReadOnlyReason(): string | null {
		return this.readOnlyReason
	}

	/** Throws when a local write is not allowed now (read-only, or the node is another user's). */
	assertWritable(): void {
		this.assertLocalWriteAllowed()
	}

	/** Refuse a local write while read-only, or while the pinned node belongs to another user (F9). */
	private assertLocalWriteAllowed(): void {
		if (this.readOnlyReason !== null) throw new StoreReadOnlyError(this.readOnlyReason)
		if (this.pinnedNodeOwnedBy === null && !this.pinnedNodeRefusedByServer) return
		throw new NodeOwnedByAnotherUserError(this.nodeId, this.signedInPrincipal)
	}

	private async bindPrincipalToNode(principal: string): Promise<PrincipalBinding> {
		this.ensureOpen()
		const previousNodeId = this.nodeId
		const nodes = await listLocalNodes(this.adapter)
		const current = nodes.find((node) => node.nodeId === this.nodeId)
		const owner = current?.principal ?? null
		if (owner === principal) {
			return { nodeId: this.nodeId, previousNodeId, switched: false, conflict: false }
		}
		if (owner === null) {
			const written = (await this.loadVersionVector()).get(this.nodeId) ?? 0
			if (written === 0 && !(current?.accepted ?? false)) {
				await setLocalNodePrincipal(this.adapter, this.nodeId, principal, 'fresh')
				return { nodeId: this.nodeId, previousNodeId, switched: false, conflict: false }
			}
			if (this.configNodeId) {
				// Cannot move: the server decides whose it is at the first handshake.
				return { nodeId: this.nodeId, previousNodeId, switched: false, conflict: false }
			}
		} else if (this.configNodeId) {
			return { nodeId: this.nodeId, previousNodeId, switched: false, conflict: true }
		}
		if (this.isolation === 'per-tab') {
			// A per-tab node belongs to its tab; another user in this tab gets a fresh one.
			const fresh = generateUUIDv7()
			await registerLocalNode(this.adapter, fresh)
			await setLocalNodePrincipal(this.adapter, fresh, principal, 'fresh')
			savePerTabNodeId(this.dbName, fresh)
			this.releaseNodeLock?.()
			this.releaseNodeLock = acquireNodeLock(nodeLockName(this.dbName, fresh))
			await this.rebindToNode(fresh)
			return { nodeId: fresh, previousNodeId, switched: true, conflict: false }
		}
		const own = nodes
			.filter((node) => node.principal === principal && !node.held)
			.sort((a, b) => b.createdAt - a.createdAt)[0]
		if (own) {
			await this.switchNodeId(own.nodeId)
			return { nodeId: own.nodeId, previousNodeId, switched: true, conflict: false }
		}
		const fresh = generateUUIDv7()
		await this.adapter.transaction((tx) => moveDatabaseNodeId(tx, fresh))
		await registerLocalNode(this.adapter, fresh)
		await setLocalNodePrincipal(this.adapter, fresh, principal, 'fresh')
		await this.rebindToNode(fresh)
		return { nodeId: fresh, previousNodeId, switched: true, conflict: false }
	}

	/**
	 * A sync handshake as `nodeId` was accepted for `principal` (RT-50): bind an unbound
	 * node (or replace a guessed binding) from the server's answer.
	 */
	async confirmNodePrincipal(nodeId: string, principal: string): Promise<void> {
		this.ensureOpen()
		await confirmLocalNodePrincipal(this.adapter, nodeId, principal)
	}

	/**
	 * The sync server refused `nodeId` for `principal` (RT-50): clear a guessed binding,
	 * and remember that an unbound node is not theirs.
	 */
	async recordNodeRefusedFor(nodeId: string, principal: string): Promise<void> {
		this.ensureOpen()
		await recordLocalNodeRefusedFor(this.adapter, nodeId, principal)
	}

	/**
	 * Assign a held, unbound local node's writes to `principal` (RT-50): an explicit app
	 * decision for writes nobody can attribute (a database that never synced).
	 *
	 * @returns false when the node is unknown, the store's own, already bound, or was
	 *   refused for `principal` by the server
	 */
	async assignNodePrincipal(nodeId: string, principal: string): Promise<boolean> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return false
		return assignLocalNodePrincipal(this.adapter, nodeId, principal)
	}

	/**
	 * Forget a local node other than the store's own whatever it still holds (RT-50: the
	 * app discarded its held writes, which were marked never to upload first).
	 */
	async dropLocalNode(nodeId: string): Promise<void> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return
		await dropLocalNode(this.adapter, nodeId)
	}

	/** The adoption schedule of this database's local nodes (RT-46). */
	async loadAdoptionSchedule(): Promise<AdoptionSchedule> {
		this.ensureOpen()
		return loadAdoptionSchedule(this.adapter)
	}

	/** Persist the adoption schedule (RT-46). */
	async saveAdoptionSchedule(schedule: AdoptionSchedule): Promise<void> {
		this.ensureOpen()
		await saveAdoptionSchedule(this.adapter, schedule)
	}

	/**
	 * Raise a local node's sequence counter to at least `floor`, in a transaction (the
	 * same MAX every reservation uses, W6), so the next write never reuses a number the
	 * server already holds (RT-35: the device lost the tail of its log, for example on a
	 * reload inside the IndexedDB snapshot window or after restoring an older copy).
	 *
	 * @returns Whether the counter moved
	 */
	async raiseSequenceFloor(nodeId: string, floor: number): Promise<boolean> {
		this.ensureOpen()
		let raised = false
		await this.adapter.transaction(async (tx) => {
			const rows = await tx.query<VersionVectorRow>(
				'SELECT sequence_number FROM _kora_version_vector WHERE node_id = ?',
				[nodeId],
			)
			const current = rows[0]?.sequence_number ?? 0
			if (floor <= current) return
			await tx.execute(
				`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
				[nodeId, floor],
			)
			raised = true
		})
		if (raised) {
			const previous = this.versionVector.get(nodeId) ?? 0
			this.versionVector.set(nodeId, Math.max(previous, floor))
			if (nodeId === this.nodeId) this.sequenceNumber = Math.max(this.sequenceNumber, floor)
		}
		return raised
	}

	/**
	 * Give one of a local node's operations a fresh sequence number above `floor`
	 * (RT-35): the server refused it with `SEQUENCE_CONFLICT` because it holds another
	 * operation of this node under that number (one this device lost). A version-1
	 * operation keeps its id (its hash does not cover the sequence number), exactly like
	 * the W6 sequence repair; a version-2 operation (protocol v2) is re-hashed under the
	 * new number, so it carries a new id. The old identity is recorded in
	 * `_kora_seq_conflicts` (`reemitted_as`).
	 *
	 * A new id would leave later operations naming the old one in `causalDeps`: those in
	 * `rewritableDependents` (operations the server never stored: never sent) are
	 * rewritten to name the new id, and re-hashed, transitively, in the same
	 * transaction. Dependents already sent keep their ids (the server may hold them);
	 * their dep resolves through the `_kora_seq_conflicts` record. Every touched record
	 * is re-folded (fold stamps carry operation ids).
	 *
	 * @param rewritableDependents - Ids of this node's operations that were never sent
	 * @returns The renumbered operation and the rewritten dependents, or null when the
	 *   operation is not in the log
	 */
	async resequenceOperation(
		operationId: string,
		nodeId: string,
		floor: number,
		rewritableDependents: readonly string[] = [],
	): Promise<ResequenceResult | null> {
		this.ensureOpen()
		const found: { result: ResequenceResult | null } = { result: null }
		const collections = Object.keys(this.schema.collections)
		await this.adapter.transaction(async (tx) => {
			for (const collection of collections) {
				const table = quoteIdent(`_kora_ops_${collection}`)
				const rows = await tx.query<OperationRow>(
					`SELECT * FROM ${table} WHERE id = ? AND node_id = ?`,
					[operationId, nodeId],
				)
				const row = rows[0]
				if (!row) continue
				await tx.execute(
					`INSERT INTO _kora_version_vector (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
					[nodeId, floor],
				)
				const sequence = await allocateNextSequenceInTransaction(tx, nodeId)
				// A version-2 id covers the sequence number (CORE-1): such an operation is
				// re-hashed under the new number (the server never stored it).
				await noteTimedThrough(tx, nodeId, sequence)
				const moved = await renumberOperationRow(tx, collection, row, sequence)
				await insertConflictRow(
					tx,
					collection,
					row,
					'server-sequence-conflict',
					moved.id,
					sequence,
					Date.now(),
				)
				const idMapping: Record<string, string> = moved.id !== row.id ? { [row.id]: moved.id } : {}
				const rewritable = new Set(rewritableDependents)
				rewritable.delete(row.id)
				const dependents =
					moved.id !== row.id
						? await rewriteDependentsInTx(tx, collections, nodeId, idMapping, rewritable)
						: []
				found.result = { operation: moved, dependents, idMapping }
				return
			}
		})
		const result = found.result
		if (!result) return null
		this.recordOperationSequence(result.operation)
		if (Object.keys(result.idMapping).length > 0) {
			await this.refoldRecordsOf([result.operation.id, ...result.dependents.map((op) => op.id)])
		}
		return result
	}

	/**
	 * Durability barrier (RT-35): resolves once every write committed so far is durable
	 * on this device. Sync awaits it before an operation leaves the device.
	 */
	async ensureDurable(): Promise<void> {
		this.ensureOpen()
		await this.adapter.ensureDurable?.()
	}

	/** Record operations the server refused for good (RT-36). Never cleared. */
	async recordTerminalRejections(entries: TerminalRejection[]): Promise<void> {
		this.ensureOpen()
		await recordTerminalRejections(this.adapter, entries)
		// The server never stored these operations: re-fold their records without them,
		// so this device converges to the server's state (W7 step 2).
		await this.refoldRecordsOf(entries.map((entry) => entry.operationId))
	}

	/** Which of these operation ids the server refused for good (RT-36). */
	async findTerminalRejections(operationIds: string[]): Promise<Set<string>> {
		this.ensureOpen()
		return findTerminalRejections(this.adapter, operationIds)
	}

	/** Every node id this database authored operations under (RT-38, RT-40). */
	async listLocalNodes(): Promise<LocalNodeRecord[]> {
		this.ensureOpen()
		return listLocalNodes(this.adapter)
	}

	/** Forget a drained local node other than this store's own (RT-40). */
	async forgetLocalNode(nodeId: string): Promise<void> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return
		await forgetLocalNode(this.adapter, nodeId)
	}

	/** Put the nodes {@link forgetLocalNode} forgot back: the server's history was replaced. */
	async recallForgottenNodes(): Promise<void> {
		this.ensureOpen()
		await recallForgottenNodes(this.adapter)
	}

	/** The current refusal cycle: the count of accepted sync handshakes (RT-38). */
	async loadAcceptedCycle(): Promise<number> {
		this.ensureOpen()
		return loadAcceptedCycle(this.adapter)
	}

	/** Record an accepted sync handshake as `nodeId` (RT-38). */
	async markLocalNodeAccepted(nodeId: string): Promise<void> {
		this.ensureOpen()
		await markLocalNodeAccepted(this.adapter, nodeId)
	}

	/** Record that the sync server refused `nodeId`; `held` holds its writes (RT-38). */
	async markLocalNodeRefused(nodeId: string, held: boolean): Promise<void> {
		this.ensureOpen()
		await markLocalNodeRefused(this.adapter, nodeId, held)
	}

	/**
	 * Retire another local node whose writes belong to `principal` (bound as `binding`):
	 * it is never used for a session again, and its writes the server does not hold are
	 * re-authored under this store's node ({@link reauthorIntoOwnNode}).
	 */
	async retireLocalNode(
		nodeId: string,
		principal: string,
		binding: 'app' | 'fresh' | 'database',
	): Promise<void> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return
		await retireLocalNode(this.adapter, nodeId, principal, binding)
	}

	/**
	 * Which of `operations` (all of local node `nodeId`) this database authored itself
	 * rather than received under that node (see `findAuthoredHere` in local-sync-records).
	 */
	async findAuthoredHere(
		nodeId: string,
		operations: ReadonlyArray<{ id: string; sequenceNumber: number }>,
	): Promise<Set<string>> {
		this.ensureOpen()
		return findAuthoredHere(this.adapter, nodeId, operations)
	}

	/**
	 * Take over another local node's unsynced writes (RT-40): resolves to a release
	 * function when no live tab uses `nodeId` (its lock is free), or null when one does.
	 * Without Web Locks (Node, old browsers) the node is assumed free.
	 */
	async claimLocalNode(nodeId: string): Promise<(() => void) | null> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return null
		return tryAcquireNodeLock(nodeLockName(this.dbName, nodeId))
	}

	/** Whether a live tab holds `nodeId` (per-tab isolation, RT-40). */
	async isLocalNodeLive(nodeId: string): Promise<boolean> {
		this.ensureOpen()
		if (nodeId === this.nodeId) return true
		return isNodeLockHeld(nodeLockName(this.dbName, nodeId))
	}

	/**
	 * Whether the server already holds an operation stamped after `wallTime`: proof, when that
	 * is the latest it would accept now, that the server's clock stepped back.
	 *
	 * @param serverVector - The server's version vector
	 * @param wallTime - The latest stamp the server's clock would accept
	 */
	async serverHoldsStampAfter(serverVector: VersionVector, wallTime: number): Promise<boolean> {
		this.ensureOpen()
		return serverHoldsStampAfter(this.adapter, this.schema, serverVector, wallTime)
	}

	/**
	 * Bring the local operations the server has not seen to the time they were really made at,
	 * now that its clock tells how wrong this device's was (`rebaseUnsyncedOperationsInLog`
	 * says how, and what is guaranteed). Operations whose time was right are left alone, and
	 * stored ones are immutable and never touched.
	 *
	 * Covers every local node no live tab holds, not only this store's: people who share a
	 * device see one another's changes before they are sent, so those must keep their order.
	 *
	 * The durable outbound queue follows in the same transaction. No data-change notifications
	 * are emitted: materialized values are unchanged, only their times move.
	 *
	 * @param unsyncedOpIds - Operations the server certainly never stored
	 * @param correctedNowMs - The server's time now
	 * @param options - What else the caller knows of the server's state
	 */
	async rebaseUnsyncedOperations(
		unsyncedOpIds: string[],
		correctedNowMs: number,
		options: RebaseOptions = {},
	): Promise<ClockRebaseResult> {
		this.ensureOpen()
		const horizon = options.acceptsThroughMs ?? correctedNowMs + SERVER_FUTURE_TOLERANCE_MS
		const measured = this.deviceTime.measuredError()
		const errorMs = correctedNowMs - Date.now()
		if (measured === null || Math.abs(measured - errorMs) > CLOCK_NOISE_MS) {
			this.setClockReferenceOffset(errorMs, options.acceptsThroughMs)
		}
		// Under the write gate, so a tab whose build was superseded cannot rewrite the log. The
		// read phase and the rewrite share one transaction (rebaseUnsyncedOperationsInLog), so no
		// local write lands between them.
		return this.writeGate.run({ operation: 'rebase' }, async () => {
			const claims: Array<() => void> = []
			const run = this.deviceTime.pendingRun()
			// Local writes that start from now on wait until the outcome is settled (the remap
			// committed, or undone): the adapter's lock wakes a queued write before this code
			// learns whether the rewrite committed. Taken before any await.
			const releaseWrites = this.causalTracker?.hold()
			// Re-stamped operations order differently: their records are re-folded in the
			// rewrite's transaction, so a crash never leaves the old stamps in a fold state.
			const touched = new Map<string, Set<string>>()
			const refold = this.refoldInRewrite(touched)
			// Undoes the head remap when the rewrite does not commit.
			let undoRemap: (() => void) | undefined
			let result: ClockRebaseResult
			try {
				const nodeIds = [this.nodeId]
				for (const { nodeId } of await listLocalNodes(this.adapter)) {
					if (nodeId === this.nodeId) continue
					// A live tab still writes under its node: its own session settles those.
					const release = await this.claimLocalNode(nodeId)
					if (release === null) continue
					claims.push(release)
					nodeIds.push(nodeId)
				}
				result = await rebaseUnsyncedOperationsInLog(this.adapter, this.schema, {
					unsyncedOpIds,
					nodeIds,
					correctedNowMs,
					acceptsThroughMs: horizon,
					errorMs: this.deviceTime.measuredError() ?? errorMs,
					lastContactMs: this.deviceTime.lastContact(),
					shifts: this.deviceTime.measuredShifts(),
					serverVector: options.serverVector,
					sentOpIds: options.sentOpIds,
					inTransaction: async (tx, operations, idMapping) => {
						if (operations.length === 0 && (this.clock?.currentWallTime() ?? 0) <= horizon) return
						await refold(tx, operations)
						const newest = await settleClockMark(tx, this.schema, horizon, {
							wallTime: correctedNowMs,
							logical: 0,
							nodeId: this.nodeId,
						})
						// Last in the rewrite's transaction, before it commits: a local write queued
						// behind it (writes build their causalDeps inside their own transaction)
						// already sees the new ids and a clock past every rewritten stamp. The
						// store's code after the transaction would run too late.
						undoRemap = this.causalTracker?.remapIds(idMapping)
						// Also backwards: nothing carries the future stamps any more, and a clock
						// left there would stamp every new write in the future too. Harmless if the
						// rewrite then rolls back: the next write reads the mark, which rolled back
						// with it, and starts after it.
						this.clock?.resetTo(newest)
					},
				})
				this.deviceTime.settle(correctedNowMs, run)
			} catch (error) {
				undoRemap?.()
				throw error
			} finally {
				for (const release of claims) release()
				releaseWrites?.()
			}
			this.invalidateRefolded(touched)
			return result
		})
	}

	/**
	 * Count of local operations ahead of the server version vector.
	 */
	async countUnsyncedOperations(serverVector: VersionVector): Promise<number> {
		const ops = await this.getUnsyncedOperations(serverVector)
		return ops.length
	}

	/**
	 * Compact the local operation log. Only removes ops the server has acknowledged
	 * (per {@link CompactionStrategy}). With the W7 fold (STORE-14), the effect of the
	 * removed operations is first joined into each record's base fold state, so a
	 * re-fold (rejection exclusion, a later re-materialization) and the merge of a
	 * late operation stay exact; delete, atomic and custom-resolver operations are
	 * kept, and a re-delivered compacted id is a duplicate by its node's compacted
	 * prefix.
	 */
	compact(strategy: CompactionStrategy): Promise<CompactionResult> {
		return this.writeGate.run({ operation: 'compact' }, () => this.compactNow(strategy))
	}

	private async compactNow(strategy: CompactionStrategy): Promise<CompactionResult> {
		this.ensureOpen()
		const fold = this.activeFold()
		// While lost history is being sent back to a replaced server, this log may hold the only
		// copy: nothing is dropped until that is done.
		if (strategy.mode === 'never' || (await isHistoryRecoveryPending(this.adapter))) {
			return compactOperationLog(
				this.adapter,
				this.schema,
				{ mode: 'never' },
				createVersionVector(),
			)
		}

		const serverVector = strategy.serverVector ?? (await loadLastAckedServerVector(this.adapter))
		if (fold) {
			return compactFoldedLog(this.adapter, this.schema, fold, strategy, serverVector)
		}
		return compactOperationLog(this.adapter, this.schema, strategy, serverVector)
	}

	/**
	 * Merge session remote vector with persisted last-acked vector (max per node).
	 */
	mergeServerVectors(sessionVector: VersionVector, persistedVector: VersionVector): VersionVector {
		return mergeVersionVectors(persistedVector, sessionVector)
	}

	async getLatestLocalOperationForRecord(
		collection: string,
		recordId: string,
	): Promise<Operation | null> {
		this.ensureOpen()
		const rows = await this.adapter.query<OperationRow>(
			`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE node_id = ? AND record_id = ? ORDER BY sequence_number DESC LIMIT 1`,
			[this.nodeId, recordId],
		)
		const row = rows[0]
		if (!row) {
			return null
		}
		return deserializeOperationWithCollection(row, collection)
	}

	/**
	 * Latest operation for a record from any node (for 3-way merge when local op log is empty).
	 */
	async getLatestOperationForRecord(
		collection: string,
		recordId: string,
	): Promise<Operation | null> {
		this.ensureOpen()
		const rows = await this.adapter.query<OperationRow>(
			`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE record_id = ?`,
			[recordId],
		)

		let latest: Operation | null = null
		for (const row of rows) {
			const op = deserializeOperationWithCollection(row, collection)
			if (!latest || HybridLogicalClock.compare(op.timestamp, latest.timestamp) > 0) {
				latest = op
			}
		}
		return latest
	}

	/**
	 * All operations for a record, sorted in HLC total order (wallTime, logical,
	 * nodeId). Used by the apply pipeline to materialize atomic-op fields by folding
	 * the record's log, matching the server's materialization exactly.
	 */
	async getOperationsForRecord(collection: string, recordId: string): Promise<Operation[]> {
		this.ensureOpen()
		const rows = [
			...(await this.adapter.query<OperationRow>(
				`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE record_id = ?`,
				[recordId],
			)),
			// Other nodes' operations kept only in the sequence-conflicts table still
			// belong to the record's history.
			...(await loadRetainedConflictRows(
				(sql, params) => this.adapter.query(sql, params),
				collection,
				recordId,
			)),
		]
		const ops = rows.map((row) => deserializeOperationWithCollection(row, collection))
		ops.sort((a, b) => HybridLogicalClock.compare(a.timestamp, b.timestamp))
		return ops
	}

	/** Expose the subscription manager for direct access (e.g., by QueryBuilder) */
	getSubscriptionManager(): SubscriptionManager {
		return this.subscriptionManager
	}

	/**
	 * Get the sequence manager for offline-safe sequence generation.
	 * @throws {StoreNotOpenError} If the store is not open
	 */
	getSequenceManager(): SequenceManager {
		this.ensureOpen()
		if (!this.sequenceManager) {
			throw new StoreNotOpenError()
		}
		return this.sequenceManager
	}

	/**
	 * Create a TransactionContext for atomic multi-collection operations.
	 * The returned context buffers all mutations and commits them atomically.
	 *
	 * After commit, the caller is responsible for notifying subscriptions
	 * and emitting events for each operation.
	 */
	createTransaction(): TransactionContext {
		this.ensureOpen()
		if (!this.clock) {
			throw new StoreNotOpenError()
		}
		const beforeLocalDelete = this.localMutationHandler?.beforeLocalDelete
		const fold = this.activeFold()
		return new TransactionContext({
			...(this.maxOperationBytes !== undefined
				? { maxOperationBytes: this.maxOperationBytes }
				: {}),
			assertLocalWriteAllowed: () => this.assertLocalWriteAllowed(),
			// Instant updates (S6a): rows the callback reads can serve as the group's bases.
			...(this.overlayController
				? {
						readToken: (collection: string) =>
							this.overlayController?.registry.seedStamp(collection) ?? -1,
					}
				: {}),
			// Captured with the node id below: a transaction's inserts are stamped as the user
			// whose node authors them, even if another user signs in before it commits.
			signedInUser: (
				(user) => () =>
					user
			)(this.stampingUser),
			...(fold ? { fold } : {}),
			schema: this.schema,
			adapter: this.adapter,
			clock: this.clock,
			nodeId: this.nodeId,
			relationEnforcer: this.relationEnforcer,
			causalTracker: this.causalTracker,
			...(this.secretKeyProvider ? { secretKeyProvider: this.secretKeyProvider } : {}),
			...(beforeLocalDelete
				? { beforeLocalDelete: beforeLocalDelete.bind(this.localMutationHandler) }
				: {}),
			onStorageError: (error) => this.reportStorageError(error),
		})
	}

	/**
	 * Execute a function within a transaction. All mutations performed on the
	 * TransactionContext are committed atomically. Subscription notifications
	 * are batched and fired after the commit.
	 *
	 * If the function throws, the transaction is rolled back and the error is re-thrown.
	 *
	 * @param fn - Function receiving a TransactionContext for buffered operations
	 * @returns The operations that were committed
	 */
	transaction(fn: (tx: TransactionContext) => Promise<void>): Promise<Operation[]> {
		return this.writeGate.run({ operation: 'transaction' }, () => this.transactionNow(fn))
	}

	private async transactionNow(
		fn: (tx: TransactionContext) => Promise<void>,
	): Promise<Operation[]> {
		// The transaction commits after the callback's awaits: the observer of the code
		// that started it is captured now, while it is current.
		const observer = currentWriteObserver()
		const tx = this.createTransaction()
		try {
			await fn(tx)
		} catch (error) {
			tx.rollback()
			throw error
		}
		const { operations } = await tx.commit(this.transactionOverlayOptions())
		notifyWriteObserver(observer, operations)

		// Notify subscriptions and emit events after commit
		for (const op of operations) {
			this.publishLocalOperation(op.collection, op)
		}

		if (this.adapter.ensureDurable) {
			try {
				await this.adapter.ensureDurable()
				this.reportWriteDurabilityRestored()
			} catch (error) {
				this.reportStorageError(error)
				throw this.reportWriteDurabilityError(
					error,
					operations.map((operation) => operation.id),
				)
			}
		}

		return operations
	}

	/**
	 * Instant updates for a transaction (S6a): predict its sealed buffer as one entry group.
	 * Undefined (the commit runs exactly as without the overlay) unless the store has one.
	 */
	private transactionOverlayOptions(): TransactionCommitOptions | undefined {
		const overlay = this.overlayController?.overlay
		if (!overlay) return undefined
		const fold = this.activeFold()
		const env = {
			schema: this.schema,
			nodeId: this.nodeId,
			adapter: this.adapter,
			assertLocalWriteAllowed: () => this.assertLocalWriteAllowed(),
			...(fold ? { fold } : {}),
		}
		return {
			prepare: (writes, observed) => {
				// Writes called while this group reads wait for it, and it for earlier readers.
				const order = groupOrderKeys(writes)
				const turn = overlay.registry.order.enter(order.keys, { all: order.all })
				const start = (): TransactionRegistrar | Promise<TransactionRegistrar> => {
					try {
						const reads = readGroupBasesIfNeeded(env, overlay, writes, observed)
						if (reads instanceof Promise) turn.hold()
						const registrar = (resolved: Awaited<typeof reads>): TransactionRegistrar => {
							return () => {
								try {
									return trackGroup(env, overlay, writes, resolved, observed)
								} finally {
									// Registered in the step that starts the storage transaction.
									turn.release()
								}
							}
						}
						return reads instanceof Promise
							? reads.then(registrar, (error) => {
									turn.release()
									throw error
								})
							: registrar(reads)
					} catch (error) {
						turn.release()
						throw error
					}
				}
				return turn.wait ? turn.wait.then(start) : start()
			},
		}
	}

	/**
	 * Export all data as a portable backup binary.
	 * Includes operations, version vector, metadata, and optionally materialized records.
	 *
	 * @param options - Backup options (includeRecords, collections, onProgress)
	 * @returns Backup as a Uint8Array
	 */
	async exportBackup(options?: BackupOptions): Promise<Uint8Array> {
		this.ensureOpen()
		const { exportBackup: doExport } = await import('../backup/backup')
		return doExport(this.adapter, this.schema, this.nodeId, this.schema.version, options)
	}

	/**
	 * Restore data from a backup binary (format version 2, STORE-5).
	 *
	 * - `merge: true`: every backup operation is applied through the remote-apply path
	 *   (deduplicated by id, merged per field), the version vector advances by MAX, and
	 *   nothing of the exporting device's identity or sync state is imported.
	 * - Replace (default): the data is replaced by the backup's while this device keeps
	 *   its node id, local nodes and principal bindings, its own sequence counters never
	 *   move backwards, and unsynced own writes are kept (see
	 *   `RestoreOptions.keepUnsyncedWrites`). Then {@link reloadFromDisk} runs.
	 *
	 * A version-1 file (Kora 1.0.0-beta.12 and earlier) is converted first, exactly as
	 * `convertBackupV1` does (`result.convertedFromVersion: 1`); one holding an operation
	 * whose timestamp cannot be recovered is refused (`BACKUP_OPERATION_INVALID`).
	 *
	 * @param data - The backup data
	 * @param options - Restore options (merge, collections, keepUnsyncedWrites, onProgress)
	 * @param internal - `applyOperation`: the app's remote-apply path (defaults to
	 *   {@link applyRemoteOperation}); `createApp` passes the merge-aware pipeline sync uses
	 * @returns Result of the restore operation
	 */
	importBackup(
		data: Uint8Array,
		options?: RestoreOptions,
		internal?: { applyOperation?: (operation: Operation) => Promise<ApplyResult> },
	): Promise<RestoreResult> {
		return this.writeGate.run({ operation: 'import-backup' }, () =>
			this.importBackupNow(data, options, internal),
		)
	}

	private async importBackupNow(
		data: Uint8Array,
		options?: RestoreOptions,
		internal?: { applyOperation?: (operation: Operation) => Promise<ApplyResult> },
	): Promise<RestoreResult> {
		this.ensureOpen()
		// The restore rewrites rows underneath any pending write (I12).
		this.overlayController?.clear()
		await this.clearSeedsAtClearPoint('a restore')
		const started = Date.now()
		const onProgress = options?.onProgress ?? (() => {})
		const { BackupFormatError, convertBackupV1, parseBackup, readBackupManifest } = await import(
			'../backup/backup'
		)
		const { restoreMerge, restoreReplace } = await import('../backup/restore')
		onProgress({ phase: 'verifying', progress: 0, message: 'Verifying backup' })
		let parsed: Awaited<ReturnType<typeof parseBackup>>
		let convertedFromVersion: 1 | undefined
		try {
			// A version-1 file (beta.12 and earlier) is converted here, with the same
			// deterministic rules as convertBackupV1 (F3): the exporting device's identity is
			// dropped and damaged timestamps are recovered. An operation that cannot be
			// recovered still refuses the file; dropping it stays an explicit choice.
			let bytes = data
			if (readBackupManifest(data).version === 1) {
				bytes = await convertBackupV1(data)
				convertedFromVersion = 1
			}
			parsed = await parseBackup(
				bytes,
				options?.collections ? { collections: options.collections } : undefined,
			)
		} catch (error) {
			if (!(error instanceof BackupFormatError)) throw error
			return {
				operationsRestored: 0,
				recordsRestored: 0,
				success: false,
				error: error.message,
				errorCode: error.code,
				duration: Date.now() - started,
			}
		}
		if (parsed.manifest.schemaVersion > this.schema.version) {
			return {
				operationsRestored: 0,
				recordsRestored: 0,
				success: false,
				error: `The backup was written by schema version ${parsed.manifest.schemaVersion}; this app runs version ${this.schema.version}. Update the app before restoring it.`,
				errorCode: 'BACKUP_SCHEMA_NEWER',
				duration: Date.now() - started,
			}
		}
		onProgress({ phase: 'restoring', progress: 0.3, message: 'Restoring' })
		const explicitAuthorities = new Set((await loadAuthoritativeNodeIds(this.adapter)) ?? [])
		const host = {
			adapter: this.adapter,
			schema: this.schema,
			applyOperation:
				internal?.applyOperation ?? ((op: Operation) => this.applyRemoteOperation(op)),
			listLocalNodes: () => listLocalNodes(this.adapter),
			isServerAuthority: (nodeId: string) =>
				isReservedNodeId(nodeId) || explicitAuthorities.has(nodeId),
		}
		if (options?.merge) await this.mergeBackupFoldState(parsed, options.collections !== undefined)
		const counts = options?.merge
			? await restoreMerge(host, parsed, options.collections !== undefined)
			: await restoreReplace(host, parsed, {
					collections: options?.collections ?? null,
					keepUnsyncedWrites: options?.keepUnsyncedWrites ?? true,
				})
		if (!options?.merge && this.folder) {
			// Restored rows and log replace what the fold states described: rebuild them,
			// from the backup's base states and log (RT-66). A file from an earlier
			// release carries no base states, and its log may have been compacted: its
			// records are rebuilt on top of its rows instead (row snapshots).
			await this.adapter.execute('DELETE FROM _kora_meta WHERE key = ?', [
				FOLD_MATERIALIZATION_META_KEY,
			])
			this.foldActive = false
			await this.ensureMaterialization(parsed.manifest.includesFoldState !== true)
		}
		await this.reloadFromDisk()
		onProgress({ phase: 'restoring', progress: 1, message: 'Done' })
		return {
			operationsRestored: counts.operationsRestored,
			recordsRestored: counts.recordsRestored,
			...(options?.merge ? {} : { unsyncedWritesKept: counts.unsyncedWritesKept }),
			...(counts.serverOperationsSkipped
				? { serverOperationsSkipped: counts.serverOperationsSkipped }
				: {}),
			...(convertedFromVersion ? { convertedFromVersion } : {}),
			success: true,
			duration: Date.now() - started,
		}
	}

	/**
	 * Merge mode (RT-66): join the backup's compacted base states and row snapshots
	 * into this database's, and re-fold those records, before the backup's operations
	 * are applied. The join is the fold's state-based merge, so the result equals
	 * folding both devices' histories together. Compacted prefixes advance by MAX
	 * (unfiltered restores only: the prefix is per node, across collections).
	 */
	private async mergeBackupFoldState(
		parsed: import('../backup/backup').ParsedBackup,
		filtered: boolean,
	): Promise<void> {
		const folder = this.activeFold()
		if (!folder) return
		const touched = new Map<string, Set<string>>()
		await this.adapter.transaction(async (tx) => {
			for (const [rows, kind] of [
				[parsed.foldBases, 'base'],
				[parsed.foldSnapshots, 'snapshot'],
			] as const) {
				for (const row of rows) {
					if (!this.schema.collections[row.collection]) continue
					let state: FoldState
					try {
						state = deserializeFoldState(row.state)
					} catch {
						continue
					}
					if (state.c !== row.collection || state.r !== row.recordId) continue
					if (kind === 'base') await folder.joinIntoBase(tx, state)
					else await folder.saveSnapshot(tx, state)
					const ids = touched.get(row.collection) ?? new Set<string>()
					ids.add(row.recordId)
					touched.set(row.collection, ids)
				}
			}
			if (!filtered) {
				for (const [nodeId, sequence] of parsed.compactedThrough) {
					await tx.execute(
						`INSERT INTO ${COMPACTED_THROUGH_TABLE} (node_id, sequence_number) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET sequence_number = MAX(sequence_number, excluded.sequence_number)`,
						[nodeId, sequence],
					)
				}
			}
			for (const [collection, ids] of touched) {
				for (const recordId of ids) await folder.refoldInTx(tx, collection, recordId)
			}
		})
		for (const [collection, ids] of touched)
			this.subscriptionManager.invalidate(collection, [...ids])
	}

	/**
	 * Re-read this store's state from the database after it changed underneath it (a
	 * backup restore): the node id, version vector and own sequence counter, the clock
	 * (advanced past every timestamp in the log), and a fresh causal tracker. Every live
	 * query re-runs. The local node registry and terminal rejections are always read
	 * from the database, so they need no reload.
	 */
	async reloadFromDisk(): Promise<void> {
		this.ensureOpen()
		// Before the node is rebound and the queries re-run (I12).
		this.overlayController?.clear()
		await this.clearSeedsAtClearPoint('a reload from disk')
		let nodeId = this.nodeId
		if (!this.configNodeId && this.isolation !== 'per-tab') {
			const rows = await this.adapter.query<MetaRow>(
				"SELECT value FROM _kora_meta WHERE key = 'node_id'",
			)
			nodeId = rows[0]?.value ?? this.nodeId
		}
		await this.rebindToNode(nodeId)
		// The tables hold other rows than the ones read before: all of them count again.
		const newest = await loadClockFloor(this.adapter, this.schema, { full: true })
		if (newest !== null) this.clock?.advanceTo(newest)
		for (const collection of Object.keys(this.schema.collections)) {
			this.subscriptionManager.invalidate(collection)
		}
	}

	/**
	 * Read backup manifest without loading the entire backup.
	 *
	 * @param data - The raw backup data
	 * @returns The backup manifest
	 */
	static readBackupManifest(data: Uint8Array): BackupManifest {
		return readManifest(data)
	}

	private recordOperationSequence(operation: Operation): void {
		const prev = this.versionVector.get(operation.nodeId) ?? 0
		if (operation.sequenceNumber > prev) {
			this.versionVector.set(operation.nodeId, operation.sequenceNumber)
		}
		if (operation.nodeId === this.nodeId) {
			this.sequenceNumber = Math.max(this.sequenceNumber, operation.sequenceNumber)
		}
	}

	/** Post-commit publication of a committed local operation. */
	private publishLocalOperation(collection: string, operation: Operation): void {
		this.recordOperationSequence(operation)
		this.subscriptionManager.notify(collection, operation)
		this.emitter?.emit({ type: 'operation:created', operation })
	}

	/**
	 * Map an out-of-space storage failure to `store:quota-exceeded` (STORE-15).
	 * The error itself still propagates to the caller; this only makes the
	 * condition observable on every adapter, not just IndexedDB.
	 */
	private reportStorageError(error: unknown): void {
		if (!isStorageFullError(error)) return
		this.emitter?.emit({
			type: 'store:quota-exceeded',
			dbName: this.dbName,
			message: error instanceof Error ? error.message : String(error),
		})
	}

	/**
	 * Whether resolved local writes are durable (`app.storage.writes`). `failing` after a
	 * committed write could not be confirmed on durable storage; `permanent` when its
	 * snapshot lineage was superseded, which holds until the page is reloaded.
	 */
	getWriteDurability(): WriteDurabilityState {
		if (!this.writeDurabilityFailing) return { state: 'durable' }
		return {
			state: 'failing',
			permanent: this.writeDurabilityPermanentlyFailed,
			since: this.writeDurabilitySince,
			message: this.writeDurabilityMessage,
		}
	}

	private reportWriteDurabilityError(
		error: unknown,
		operationIds: readonly string[],
	): WriteNotDurableError {
		const wrapped = new WriteNotDurableError(operationIds, error)
		if (!this.writeDurabilityFailing) this.writeDurabilitySince = Date.now()
		this.writeDurabilityFailing = true
		this.writeDurabilityMessage = wrapped.message
		if (isSnapshotSuperseded(error)) this.writeDurabilityPermanentlyFailed = true
		this.emitter?.emit({
			type: 'store:write-durability',
			dbName: this.dbName,
			state: 'failing',
			message: wrapped.message,
			operationIds: [...operationIds],
		})
		return wrapped
	}

	private reportWriteDurabilityRestored(): void {
		// Once IndexedDB refuses this tab's lineage, no later barrier from the same
		// live store can prove its committed writes durable. Only a fresh store after
		// reload may report recovery.
		if (!this.writeDurabilityFailing || this.writeDurabilityPermanentlyFailed) return
		this.writeDurabilityFailing = false
		this.emitter?.emit({
			type: 'store:write-durability',
			dbName: this.dbName,
			state: 'restored',
			message: 'Local writes are durable again.',
			operationIds: [],
		})
	}

	/** Report a database a newer storage format opened (`store:format-ahead`), build the error. */
	private formatAhead(storedFormat: number): StorageFormatAheadError {
		const error = new StorageFormatAheadError(this.dbName, storedFormat, KORA_STORAGE_FORMAT)
		this.emitter?.emit({
			type: 'store:format-ahead',
			dbName: this.dbName,
			storedFormat,
			codeFormat: KORA_STORAGE_FORMAT,
			message: error.message,
		})
		return error
	}

	/**
	 * Run `fn` as one write of this store: refused with `BuildSupersededError` (nothing
	 * started) once the tab is superseded by a newer build, and waited for by retirement
	 * otherwise. The app routes its own write entry points (blobs) through it.
	 */
	/** Evidence kept outside the database (null: the adapter keeps none). */
	private storageEvidence: import('../adapters/storage-evidence').StorageEvidence | null = null
	/** A detected storage loss the app has not acknowledged yet. */
	private storageEviction: import('../adapters/storage-evidence').StorageEviction | null = null

	trackWrite<T>(scope: WriteScope, fn: () => Promise<T>): Promise<T> {
		return this.writeGate.run(scope, fn)
	}

	/**
	 * Writes this store admitted that have not settled yet: local writes, transactions and
	 * applied sync batches. A reload while this is above zero can lose a write the user
	 * already saw (instant updates), so updates and unload guards wait for zero.
	 */
	pendingWriteCount(): number {
		return this.writeGate.pendingCount()
	}

	/** Resolves once every write admitted so far, and any admitted meanwhile, has settled. Never rejects. */
	whenWritesSettled(): Promise<void> {
		return this.writeGate.drain()
	}

	/** Whether this store refuses writes because a newer build superseded its tab. */
	isWriteRefused(): boolean {
		return this.writeGate.isClosed()
	}

	/** Report a database a newer build migrated (`store:schema-ahead`) and build the error. */
	private schemaAhead(storedVersion: number): SchemaVersionAheadError {
		const error = new SchemaVersionAheadError(this.dbName, storedVersion, this.schema.version)
		this.emitter?.emit({
			type: 'store:schema-ahead',
			dbName: this.dbName,
			storedVersion,
			codeVersion: this.schema.version,
			message: error.message,
		})
		return error
	}

	/**
	 * Run pending schema migrations (STORE-13, NEW-STORE-1): one transaction per version
	 * (DDL, backfills, `schema_version`); backfills write operations through the local
	 * write path so they sync, unless declared `localOnly`.
	 */
	private async runMigrationsIfNeeded(): Promise<void> {
		const clock = this.clock
		if (!clock) throw new StoreNotOpenError()
		const fold = this.activeFold()
		await runSchemaMigrations({
			adapter: this.adapter,
			schema: this.schema,
			env: {
				...(fold ? { fold } : {}),
				schema: this.schema,
				clock,
				nodeId: this.nodeId,
				relationEnforcer: null,
				...(this.secretKeyProvider ? { secretKeyProvider: this.secretKeyProvider } : {}),
			},
			causalTracker: this.causalTracker,
			onOperation: (operation) => this.publishLocalOperation(operation.collection, operation),
		})
	}

	/**
	 * The pinned node of a database that belongs to one user moved (the user's auth device
	 * id changed: on a browser shared between accounts each account gets its own, and a
	 * beta.12 browser gave every account the same one). The previous node may be shared
	 * with another user's database, so it is retired: never used for a session, adopted or
	 * handed over again. Its writes are this user's (the database is opened only for them);
	 * those the server does not hold are re-authored under this user's node once the server
	 * says which it holds (`reauthorIntoOwnNode`). A retired node that is pinned again is
	 * revived.
	 *
	 * @returns The node ids this database authored its own operations under, for the
	 *   sequence-uniqueness repair
	 */
	private async retireMovedPinnedNode(persistedNodeId: string | null): Promise<string[]> {
		const own = [this.nodeId]
		const nodes = await listLocalNodes(this.adapter)
		if (nodes.find((node) => node.nodeId === this.nodeId)?.retired) {
			await reviveLocalNode(this.adapter, this.nodeId)
		}
		if (
			this.configNodeId !== undefined &&
			this.isolation !== 'per-tab' &&
			this.databaseOwner !== null &&
			persistedNodeId !== null &&
			persistedNodeId !== this.nodeId &&
			!isReservedNodeId(persistedNodeId)
		) {
			await retireLocalNode(this.adapter, persistedNodeId, this.databaseOwner)
		}
		for (const node of await listLocalNodes(this.adapter)) {
			if (node.retired && node.principal === this.databaseOwner && node.nodeId !== this.nodeId) {
				own.push(node.nodeId)
			}
		}
		return own
	}

	/** The node id the database persisted before this open, if any. */
	private async readPersistedNodeId(): Promise<string | null> {
		const rows = await this.adapter.query<MetaRow>(
			"SELECT value FROM _kora_meta WHERE key = 'node_id'",
		)
		return rows[0]?.value ?? null
	}

	/**
	 * Register node ids this database authored under that the registry does not know
	 * yet: the node id a pinned `nodeId` (the auth device id) just replaced, and the
	 * authors of queued operations. A beta.12 database had no registry, and a template
	 * app created before its user signed in authored under a random node; once the
	 * store is pinned to the device id, that node's queued writes would otherwise sit in
	 * the queue forever, neither uploaded nor reported. Registered, they are adopted or
	 * held (`status.heldNodes`) like any other local node's writes. Only the outbound
	 * queue is read: received operations never enter it.
	 */
	private async registerUnregisteredAuthors(persistedNodeId: string | null): Promise<void> {
		const authors = new Set<string>()
		if (
			persistedNodeId !== null &&
			persistedNodeId !== this.nodeId &&
			!isReservedNodeId(persistedNodeId)
		) {
			// The database's own previous node: never "from the queue".
			await registerLocalNode(this.adapter, persistedNodeId)
		}
		const queued = await this.adapter.query<{ payload: string }>(
			'SELECT payload FROM _kora_sync_queue',
		)
		for (const row of queued) {
			try {
				const nodeId = (JSON.parse(row.payload) as { node_id?: unknown }).node_id
				if (typeof nodeId === 'string' && nodeId.length > 0) authors.add(nodeId)
			} catch {
				// An unreadable queue row is surfaced by the queue's own load.
			}
		}
		authors.delete(this.nodeId)
		if (persistedNodeId !== null) authors.delete(persistedNodeId)
		for (const nodeId of authors) {
			if (isReservedNodeId(nodeId)) continue
			await registerLocalNode(this.adapter, nodeId, { fromQueue: true })
		}
	}

	private async loadOrGenerateNodeId(): Promise<string> {
		// The `kora:` namespace is Kora's own (server nodes `kora:server:<id>` are
		// authoritative by prefix, RT-61): a device never authors under such an id.
		if (this.configNodeId && isReservedNodeId(this.configNodeId)) {
			throw new ReservedNodeIdError(this.configNodeId, 'StoreConfig.nodeId')
		}
		if (this.configNodeId) {
			if (this.isolation !== 'per-tab') {
				await this.adapter.execute(
					"INSERT OR REPLACE INTO _kora_meta (key, value) VALUES ('node_id', ?)",
					[this.configNodeId],
				)
			}
			return this.configNodeId
		}

		if (this.isolation === 'per-tab') {
			return resolvePerTabNodeId(this.dbName)
		}

		// Try to load existing node ID
		const rows = await this.adapter.query<MetaRow>(
			"SELECT value FROM _kora_meta WHERE key = 'node_id'",
		)
		if (rows[0] && !isReservedNodeId(rows[0].value)) {
			return rows[0].value
		}

		// Generate a new node id (a UUIDv7, never in the reserved `kora:` namespace). A
		// persisted reserved id (written by something other than this client) is never
		// adopted: the database gets a fresh identity instead.
		const newNodeId = generateUUIDv7()
		await this.adapter.execute(
			"INSERT OR REPLACE INTO _kora_meta (key, value) VALUES ('node_id', ?)",
			[newNodeId],
		)
		return newNodeId
	}

	private async loadSequenceNumber(): Promise<number> {
		const rows = await this.adapter.query<VersionVectorRow>(
			'SELECT sequence_number FROM _kora_version_vector WHERE node_id = ?',
			[this.nodeId],
		)
		return rows[0]?.sequence_number ?? 0
	}

	private async loadVersionVector(): Promise<VersionVector> {
		const rows = await this.adapter.query<VersionVectorRow>(
			'SELECT node_id, sequence_number FROM _kora_version_vector',
		)
		const vector = createVersionVector()
		for (const row of rows) {
			vector.set(row.node_id, row.sequence_number)
		}
		return vector
	}

	/**
	 * Open a staging replica: a scratch in-memory store of the same schema that a large
	 * first sync is applied into, then merged here in one controlled pass (see
	 * {@link StagingReplica}). Null when this store cannot stage: the adapter has no scratch
	 * database, rows are not fold materializations, an access narrowing kept records for
	 * unsent writes, the log holds quarantined rows, or the schema has a `restrict`
	 * relation (a remote delete is judged against the live children, which staging does not
	 * hold). The caller then replicates straight into this store, as before.
	 */
	async beginStaging(
		options: { explicit?: boolean; cancelWaitMs?: number } = {},
	): Promise<StagingReplica | null> {
		this.ensureOpen()
		if (this.adapter.prefersStaging === false && options.explicit !== true) return null
		if (!this.isFoldMaterialized() || !this.adapter.createStagingAdapter) return null
		if (Object.values(this.schema.relations).some((relation) => relation.onDelete === 'restrict')) {
			return null
		}
		if ((await this.loadKeptOutsideNarrowing()).size > 0) return null
		if ((await loadQuarantinedRecords(this.adapter)).records.size > 0) return null
		const adapter = await this.adapter.createStagingAdapter()
		if (!adapter) return null
		// Secondary indexes are built once, by the merge's inserts into the live tables: the
		// staging tables keep only the indexes the apply path reads.
		const stagingSchema: SchemaDefinition = {
			...this.schema,
			collections: Object.fromEntries(
				Object.entries(this.schema.collections).map(([name, definition]) => [
					name,
					{ ...definition, indexes: [] },
				]),
			),
		}
		const events = new ReplicaEventBuffer(this.emitter)
		const staging = new Store({
			schema: stagingSchema,
			adapter,
			dbName: `${this.dbName}__staging`,
			materialization: 'fold',
			operationTransforms: this.operationTransforms,
			...(this.maxOperationBytes !== undefined
				? { maxOperationBytes: this.maxOperationBytes }
				: {}),
			// Buffered: an operation in the replica is not in this database yet, so nothing
			// announced about it may reach this database's listeners until the merge committed.
			emitter: events,
		})
		try {
			await staging.open()
			// The replica validates remote timestamps exactly as this store's clock does: with
			// the same server reference offset (a device whose clock is minutes slow would
			// otherwise quarantine the stream as drift) and, when no offset is known, with the
			// same cold or warm start (a warm clock refuses a far-future stamp, a cold one
			// cannot tell, and the replica must not be the more trusting of the two).
			const offset = this.deviceTime.measuredError()
			if (offset !== null) {
				staging.setClockReferenceOffset(offset, this.deviceTime.holdsThrough())
			} else if (this.clock?.hasObservedTime()) staging.setClockReferenceOffset(0)
			if (!staging.isFoldMaterialized())
				throw new Error('the staging store is not fold-materialized')
			// The fold of server-authoritative fields depends on the server's node ids.
			await staging.setAuthoritativeNodeIds((await this.loadAuthoritativeNodeIds()) ?? [])
		} catch (error) {
			await staging.close().catch(() => undefined)
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: `${this.dbName}__staging`,
				message: `The staging database could not be opened; replicating into the live database instead: ${
					error instanceof Error ? error.message : String(error)
				}`,
				code: 'STAGING_UNAVAILABLE',
			})
			return null
		}
		const authorities = (store: Store): string =>
			JSON.stringify([...(store.folder?.getAuthoritativeNodeIds() ?? [])].sort())
		const stagedAuthorities = authorities(this)
		let replica: StagingReplica | null = null
		const host: StagingMergeHost = {
			schema: this.schema,
			transaction: (fn) =>
				this.writeGate.run({ operation: 'staging-merge' }, () => this.adapter.transaction(fn)),
			localNodeIds: async () => {
				const nodes = await listLocalNodes(this.adapter)
				return new Set([this.nodeId, ...nodes.map((node) => node.nodeId)])
			},
			touchCollection: (collection) => {
				foreign?.touch(collection)
			},
			noteVersionVector: (entries) => {
				for (const [nodeId, sequenceNumber] of entries) {
					if (sequenceNumber > (this.versionVector.get(nodeId) ?? 0)) {
						this.versionVector.set(nodeId, sequenceNumber)
					}
				}
			},
			receiveTimestamp: (timestamp) => {
				try {
					this.clock?.receive(timestamp)
				} catch (error) {
					// The same operations were validated against this clock while they were staged;
					// a timestamp it refuses now is reported, never fatal (clock drift never blocks).
					this.emitter?.emit({
						type: 'store:persistence-error',
						dbName: this.dbName,
						message: `The newest staged timestamp was not adopted by the clock: ${
							error instanceof Error ? error.message : String(error)
						}`,
						code: 'STAGING_CLOCK_NOT_ADOPTED',
					})
				}
			},
			invalidate: (collection) => this.subscriptionManager.invalidate(collection),
			purgeSeeds: async (tx, collection, ids) => {
				const folder = this.activeFold()
				if (!folder) return
				const only =
					collection !== null && ids !== null
						? ids.map((recordId) => ({ collection, recordId }))
						: undefined
				await purgeSeedsInTx(tx, only, { refold: refoldWith(folder) })
			},
			settleSnapshots: (collection, ids) => this.settleSnapshots(collection, ids),
			replay: async (operation) => {
				await this.applyRemoteOperation(operation)
			},
			assertWritable: () => {
				this.ensureOpen()
			},
			shouldContinue: () => this.opened && !(replica?.isClosed() ?? false),
		}
		// Instant-update verification must not trust rows the merge is about to write.
		const foreign = this.overlayController?.registry.beginForeign()
		replica = new StagingReplica(
			staging,
			adapter,
			host,
			() => authorities(this) === authorities(staging) && authorities(this) === stagedAuthorities,
			() => foreign?.end(),
			events,
			options.cancelWaitMs,
		)
		const created = replica
		return created
	}

	/**
	 * Keep the records a read-through answer showed, so this device can answer the same queries
	 * from its own database before replication delivers them (first-visit parity S4b, 5.6).
	 * Seeds are no operations: nothing is logged, sequenced or uploaded. A record the database
	 * already holds history for is not touched, and every skip is reported.
	 *
	 * @param inputs - Records of an answer, in the delivery wire form
	 * @param meta - The frontier and grant key the answer was read at
	 * @returns Which records were seeded and which were skipped, with the reason
	 */
	async seedRecords(inputs: readonly SeedInput[], meta: SeedMeta): Promise<SeedOutcome> {
		this.ensureOpen()
		const folder = this.activeFold()
		if (!folder) {
			return {
				seeded: [],
				skipped: inputs.map((input) => ({
					collection: input.collection,
					id: input.id,
					reason: 'fold-inactive' as const,
				})),
			}
		}
		const collections = [...new Set(inputs.map((input) => input.collection))]
		const foreign = this.overlayController?.registry.beginForeign()
		let outcome: SeedOutcome = { seeded: [], skipped: [] }
		// An upper bound before the seeds exist, never below the truth (see releaseSeedFor).
		this.seedCount += inputs.length
		try {
			await this.writeGate.run({ operation: 'seed' }, () =>
				this.adapter.transaction(async (tx) => {
					outcome = await seedRecordsInTx(tx, folder, this.schema, inputs, meta, (timestamp) =>
						this.adoptSeedTimestamp(timestamp),
					)
				}),
			)
		} finally {
			foreign?.end()
			await this.refreshSeedCount()
		}
		for (const collection of collections) {
			const ids = outcome.seeded.filter((s) => s.collection === collection).map((s) => s.id)
			if (ids.length > 0) this.subscriptionManager.invalidate(collection, ids)
		}
		return outcome
	}

	/**
	 * Delete seeds: all of them, or those of `only`. A seeded record this device never wrote to
	 * is removed as if it had never been read; one it wrote to keeps its snapshot (the marker
	 * goes) so the user's edit stays visible, and is returned as `retained`. Used by the merge,
	 * by a change of grant and by the clear points (sign-out, user switch, resync, restore).
	 */
	async purgeSeeds(
		only?: ReadonlyArray<{ collection: string; recordId: string }>,
	): Promise<PurgeOutcome> {
		this.ensureOpen()
		return this.purgeSeedsNow(only)
	}

	/** {@link purgeSeeds} without the open check: a resync can be requested while the store opens. */
	private async purgeSeedsNow(
		only?: ReadonlyArray<{ collection: string; recordId: string }>,
	): Promise<PurgeOutcome> {
		const folder = this.activeFold()
		const outcome: PurgeOutcome = { removed: [], retained: [] }
		if (!folder) return outcome
		const foreign = this.overlayController?.registry.beginForeign()
		try {
			await this.writeGate.run({ operation: 'seed-purge' }, () =>
				this.adapter.transaction(async (tx) => {
					const result = await purgeSeedsInTx(tx, only, { refold: refoldWith(folder) })
					outcome.removed = result.removed
					outcome.retained = result.retained
				}),
			)
		} finally {
			foreign?.end()
			await this.refreshSeedCount()
		}
		const touched = [...outcome.removed, ...outcome.retained]
		for (const collection of new Set(touched.map((seed) => seed.collection))) {
			this.subscriptionManager.invalidate(
				collection,
				touched.filter((seed) => seed.collection === collection).map((seed) => seed.recordId),
			)
		}
		return outcome
	}

	/**
	 * Drop the row snapshots (RT-68) of records whose real history is now in the log, and
	 * re-fold them exactly. Called after a merge replayed the operations of seeded records.
	 *
	 * @returns The records that still have only a snapshot as history (orphaned), reported
	 *   as a `SEED_ORPHANED` persistence notice; they keep the snapshot so edits stay visible
	 */
	async settleSnapshots(collection: string, ids: readonly string[]): Promise<readonly string[]> {
		this.ensureOpen()
		await this.refreshSeedCount()
		const folder = this.activeFold()
		if (!folder || ids.length === 0) return []
		const orphaned: string[] = []
		await this.writeGate.run({ operation: 'seed-settle' }, () =>
			this.adapter.transaction(async (tx) => {
				orphaned.length = 0
				for (const id of ids) {
					const held = await tx.query<{ n: number }>(
						'SELECT COUNT(*) AS n FROM _kora_fold_snapshot WHERE collection = ? AND record_id = ?',
						[collection, id],
					)
					if ((held[0]?.n ?? 0) === 0) continue
					if (!(await folder.settleSnapshotInTx(tx, collection, id))) orphaned.push(id)
				}
			}),
		)
		if (orphaned.length > 0) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: this.dbName,
				message: `${orphaned.length} seeded record(s) of "${collection}" have no history from the server and keep the snapshot they were read as, so the edits made on them stay visible.`,
				code: 'SEED_ORPHANED',
			})
		}
		for (const id of ids) this.subscriptionManager.invalidate(collection, [id])
		return orphaned
	}

	/**
	 * Delete the seeds read under a grant other than `grantKey` (a revoked membership must not
	 * leave seeded rows behind, 5.6.4). A seed the device has written to is left as it is: the
	 * user's own edit is theirs, and the server judges the upload.
	 *
	 * @returns The seeds that were deleted
	 */
	async purgeSeedsExceptGrant(grantKey: string): Promise<SeedRow[]> {
		this.ensureOpen()
		const folder = this.activeFold()
		if (!folder) return []
		const removed: SeedRow[] = []
		await this.writeGate.run({ operation: 'seed-purge' }, () =>
			this.adapter.transaction(async (tx) => {
				const stale = (await listSeedsInTx(tx)).filter((seed) => seed.grantKey !== grantKey)
				if (stale.length === 0) return
				const result = await purgeSeedsInTx(tx, stale, {
					writtenSeeds: 'leave',
					refold: refoldWith(folder),
				})
				removed.push(...result.removed)
			}),
		)
		await this.refreshSeedCount()
		for (const collection of new Set(removed.map((seed) => seed.collection))) {
			this.subscriptionManager.invalidate(
				collection,
				removed.filter((seed) => seed.collection === collection).map((seed) => seed.recordId),
			)
		}
		return removed
	}

	/**
	 * A clear point (sign-out, user switch, full resync, restore, reload): what was read under
	 * the previous state must not outlive it, whatever the reason, so a failure is never
	 * swallowed.
	 */
	private async clearSeedsAtClearPoint(point: string): Promise<void> {
		try {
			await this.purgeSeedsNow()
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: this.dbName,
				message: `Seeded records could not be cleared at ${point}: ${
					error instanceof Error ? error.message : String(error)
				}`,
				code: 'SEED_PURGE_FAILED',
			})
			throw error
		}
	}

	/**
	 * Seeds exist only while replication goes to the staging replica (I3): the first remote
	 * operation that reaches the main database for a seeded record releases that record's seed,
	 * so the operation folds exactly as it would have without one. A record the device wrote to
	 * keeps its snapshot until its insert arrives.
	 *
	 * @returns Whether a seed was released
	 */
	private async releaseSeedFor(
		tx: Transaction,
		op: Operation,
		fold: RecordFolder,
	): Promise<boolean> {
		if (!(await this.isSeeded(tx, op))) return false
		await purgeSeedsInTx(tx, [{ collection: op.collection, recordId: op.recordId }], {
			refold: refoldWith(fold),
		})
		// Not decremented: the transaction may still roll back, and a count that is too low would
		// let a later operation skip a seed it must release. It is recomputed after a commit.
		return true
	}

	private async isSeeded(tx: Transaction, op: Operation): Promise<boolean> {
		if (this.seedCount === 0) return false
		const held = await tx.query<{ n: number }>(
			'SELECT COUNT(*) AS n FROM _kora_seed WHERE collection = ? AND record_id = ?',
			[op.collection, op.recordId],
		)
		return (held[0]?.n ?? 0) > 0
	}

	private async refreshSeedCount(): Promise<void> {
		const rows = await this.adapter.query<{ n: number }>('SELECT COUNT(*) AS n FROM _kora_seed')
		this.seedCount = rows[0]?.n ?? 0
	}

	/** The seed markers the database holds. */
	async listSeeds(): Promise<SeedRow[]> {
		this.ensureOpen()
		let rows: SeedRow[] = []
		await this.adapter.transaction(async (tx) => {
			rows = await listSeedsInTx(tx)
		})
		return rows
	}

	/** Advance the clock past a seeded record's newest write; false when the clock refuses it. */
	private adoptSeedTimestamp(timestamp: HLCTimestamp): boolean {
		try {
			this.clock?.receive(timestamp)
			return true
		} catch {
			return false
		}
	}

	private ensureOpen(): void {
		if (!this.opened) {
			throw new StoreNotOpenError()
		}
	}
}

/**
 * Public-facing collection accessor. Provides CRUD + where.
 */
export interface CollectionAccessor {
	insert(
		data: Record<string, unknown>,
		options?: import('../types').WriteOptions,
	): Promise<import('../types').CollectionRecord>
	/**
	 * Insert several records in ONE storage transaction: all of them or none. Every
	 * row is validated before anything is written; each becomes its own insert
	 * operation, in input order, sharing one `transactionId`. Live queries are
	 * notified once, after the commit. Much faster than an `insert` loop for bulk
	 * writes (one transaction and one commit instead of one per record).
	 *
	 * @returns The inserted records, in input order
	 */
	insertMany(
		rows: readonly Record<string, unknown>[],
		options?: import('../types').WriteOptions,
	): Promise<import('../types').CollectionRecord[]>
	findById(id: string): Promise<import('../types').CollectionRecord | null>
	update(
		id: string,
		data: Record<string, unknown>,
		options?: import('../types').WriteOptions,
	): Promise<import('../types').CollectionRecord>
	delete(id: string, options?: import('../types').WriteOptions): Promise<void>
	where(conditions: Record<string, unknown>): QueryBuilder
}

/**
 * The newest HLC an operation carries: its timestamp, or for a scope-entry insert
 * (RT-27) the greatest of its timestamp and every per-field version.
 */
function newestFieldVersion(op: Operation): HLCTimestamp {
	let newest = op.timestamp
	for (const version of Object.values(op.fieldVersions ?? {})) {
		if (HybridLogicalClock.compare(version, newest) > 0) newest = version
	}
	return newest
}

/**
 * Whether a record's operations end in a domain delete: its newest delete (log and
 * retained conflicts) is newer than its newest insert or update, `incoming` included
 * on its own side (a delete is a delete, an insert or update a write; it may be a
 * duplicate of a logged operation). The rule a fold applies ("the later of the newest delete and the
 * newest write decides"), used by legacy materialization, which shares `_deleted` between
 * a domain tombstone and a scope retraction's hide, before it lifts that hide.
 */
async function endsInDomainDelete(
	tx: Transaction,
	collection: string,
	recordId: string,
	incoming: Operation | null,
): Promise<boolean> {
	const rows = [
		...(await tx.query<OperationRow>(
			`SELECT * FROM ${quoteIdent(`_kora_ops_${collection}`)} WHERE record_id = ?`,
			[recordId],
		)),
		...(await loadRetainedConflictRows(
			(sql, params) => tx.query(sql, params),
			collection,
			recordId,
		)),
	]
	// The incoming operation counts on its own side: a delete (a duplicate re-delivery of
	// one, possibly) is a delete, never a write that would tie with its logged copy.
	let newestDelete: HLCTimestamp | null = incoming?.type === 'delete' ? incoming.timestamp : null
	let newestWrite: HLCTimestamp | null =
		incoming && incoming.type !== 'delete' ? newestFieldVersion(incoming) : null
	for (const row of rows) {
		const op = deserializeOperationWithCollection(row, collection)
		if (op.type === 'delete') {
			if (newestDelete === null || HybridLogicalClock.compare(op.timestamp, newestDelete) > 0) {
				newestDelete = op.timestamp
			}
			continue
		}
		const written = newestFieldVersion(op)
		if (newestWrite === null || HybridLogicalClock.compare(written, newestWrite) > 0) {
			newestWrite = written
		}
	}
	if (newestDelete === null) return false
	return newestWrite === null || HybridLogicalClock.compare(newestDelete, newestWrite) > 0
}

/**
 * What a remote operation does to a record a scope retraction hid (RT-19):
 * - `'none'`: the record has no retraction marker.
 * - `'shown'`: the operation comes after the retraction in delivery order, so the server
 *   holds the record in this device's view again. The marker is cleared and the row shown.
 * - `'hidden'`: the operation comes before the retraction (a quarantined insert replayed
 *   later, a duplicate re-delivery). It is logged and folded; the row stays hidden.
 */
type ScopeVisibility = 'none' | 'shown' | 'hidden'

/** `state` with the retraction of `recordId` waiting for its unsent writes. */
function deferredRetraction(
	state: KeptOutsideNarrowing | undefined,
	recordId: string,
): KeptOutsideNarrowing {
	const { retracted = [], ...rest } = state ?? { scope: null, kept: [] }
	return { ...rest, retracted: [...new Set([...retracted, recordId])] }
}

/**
 * Decide {@link ScopeVisibility} for `op` at delivery position `position`, and clear the
 * marker when the record is shown again.
 *
 * The server delivers an operation only while its record is in the device's view at the
 * operation's delivery sequence, and retracts the record at the sequence where it leaves.
 * So whichever comes later in delivery order, the record's latest delivered operation or
 * its latest retraction, decides whether the device may show it: the operation shows it
 * when its position is after the marker's.
 *
 * Positions are global delivery sequences (one log per server): an operation and a
 * retraction sit at their own sequence, a scope entry at its trigger's sequence + 0.5
 * (after a retraction at that sequence). A narrowing hides as of base + 0.25 (at the
 * start of a batch with base b), or watermark + 0.25 (at the handshake, or once unsent
 * writes resolved). A stream that restarts lower moves the earlier run's positions
 * before itself (rebaseDeliveryRun), so the new run decides.
 *
 * When either position is unknown (a relay, the version-vector delta, an older server or
 * a marker written before positions existed) the order cannot be told. The rule of
 * earlier releases then holds: a server scope entry or a new insert shows the record
 * again; an update, a delete or a duplicate of an ordinary operation does not.
 *
 * Position 0 is before everything: a server sends it with a scope entry that only makes a
 * place for a record another one names, and says nothing about whether it may be shown.
 */
async function scopeVisibilityAfter(
	tx: Transaction,
	op: Operation,
	position: number | undefined,
	duplicate: boolean,
): Promise<ScopeVisibility> {
	const rows = await tx.query<{ position: number | null }>(
		'SELECT position FROM _kora_scope_retractions WHERE collection = ? AND record_id = ?',
		[op.collection, op.recordId],
	)
	const marker = rows[0]
	if (marker === undefined) return 'none'
	const hiddenAt = marker.position === null ? null : Number(marker.position)
	const shown =
		position !== undefined && (hiddenAt !== null || position === 0)
			? position > (hiddenAt ?? 0)
			: isScopeEntryOperation(op) || (!duplicate && op.type === 'insert')
	if (!shown) return 'hidden'
	await tx.execute('DELETE FROM _kora_scope_retractions WHERE collection = ? AND record_id = ?', [
		op.collection,
		op.recordId,
	])
	return 'shown'
}

/** Whether `op` is a server scope entry: the insert that brings a record into view. */
function isScopeEntryOperation(op: Operation): boolean {
	return op.type === 'insert' && op.nodeId === SCOPE_ENTRY_NODE_ID
}

/** The purge's way to fold a record again, see `purgeSeedsInTx`. */
function refoldWith(
	fold: RecordFolder,
): (tx: Transaction, collection: string, recordId: string) => Promise<unknown> {
	return (tx, collection, recordId) => fold.refoldInTx(tx, collection, recordId)
}
