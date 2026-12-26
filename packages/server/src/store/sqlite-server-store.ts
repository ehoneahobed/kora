import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type {
	AtomicOp,
	FoldState,
	HLCTimestamp,
	Operation,
	OperationTransform,
	RecordFieldVersions,
	SchemaDefinition,
	VersionVector,
} from '@korajs/core'
import { KoraError, assertOperationTransformCoverage, quoteIdent } from '@korajs/core'
import {
	type SqliteQueryFn,
	groupKey,
	parseGroupKey,
	planSqliteConstraintRelaxation,
} from '@korajs/core/internal'
import type { ApplyResult } from '@korajs/sync'
import type { SQL } from 'drizzle-orm'
import { and, asc, between, count, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { AccessIndexReadiness } from '../access/access-index-readiness'
import {
	ACCESS_COLLECTIONS_EVER_KEY,
	ACCESS_FRONTIER_KEY,
	ACCESS_INDEX_GENERATION_KEY,
	ACCESS_INDEX_REBUILDING_PREFIX,
	type GroupRecordState,
	type IndexedRecord,
	MEMBERSHIP_INDEX_FINGERPRINT_KEY,
	type MembershipIndexChanges,
	type MembershipInterval,
	desiredMemberships,
	feedsMembershipIndex,
	groupCollectionOf,
	groupDeletionChanged,
	groupRecordState,
	hasMembershipChanges,
	intervalBelongsTo,
	membershipIndexFingerprint,
	mergeAccessCollectionsEver,
	newAccessIndexGeneration,
	opensFromStart,
	parseAccessCollectionsEver,
	parseMembershipIndexFingerprint,
	reconcileIndex,
	reconcileRecord,
	writeAffectsGroupMembers,
} from '../access/membership-index'
import { UplinkAuthorizationError } from '../scopes/server-scope-filter'
import {
	DELIVERY_PARTITIONS_EPOCH_KEY,
	DELIVERY_PARTITIONS_FROM_KEY,
	DELIVERY_PARTITIONS_THROUGH_KEY,
	DELIVERY_PARTITION_BACKFILL_CHUNK,
	DELIVERY_PARTITION_FIELDS_KEY,
	DELIVERY_PARTITION_OVERRIDES_KEY,
	type DeliveryIndexRead,
	type DeliveryPartitionOverrides,
	type DeliveryPartitionPlan,
	type DeliverySources,
	MAX_DELIVERY_SOURCES,
	deliverySourceCount,
	deriveDeliveryPartitionPlan,
	mergeSequences,
	parseDeliveryPartitionOverrides,
	serializeDeliveryPartitionOverrides,
	tombstonePartitionKeysOf,
} from './delivery-partitions'
import { deliveryCounter, operations, syncState } from './drizzle-schema'
import {
	KEY_ID_SAMPLE_ROWS,
	envelopeColumn,
	envelopeKeyIds,
	parseEnvelopeColumn,
} from './envelope-column'
import { LEGACY_BODIES_META_KEY, provenLegacyClears } from './legacy-bodies'
import {
	LIVE_VIEW_BACKFILL_BATCH,
	LIVE_VIEW_BACKFILL_DELAY_MS,
	LIVE_VIEW_CURSOR_KEY_PREFIX,
	LIVE_VIEW_EPOCH_KEY,
	LIVE_VIEW_FIELDS_KEY_PREFIX,
	LIVE_VIEW_FIELDS_TTL_MS,
	LIVE_VIEW_REPLAY_PAGE,
	type LiveViewWrite,
	MAX_LIVE_VIEW_FIELDS,
	MAX_PENDING_LIVE_VIEW_REBUILDS,
	NO_LIVE_VIEW_WRITE,
	type RecordLiveViews,
	type RecordLiveViewsState,
	advanceLiveViews,
	cancellableDelay,
	emptyLiveViews,
	liveViewChangeNeeded,
	liveViewFieldsCover,
	liveViewFieldsKey,
	liveViewTrackingFor,
	liveViewsAccountFor,
	normalizeFields,
	parseLiveViewCursor,
	parseLiveViewFields,
	parseLiveViews,
	serializeLiveViews,
	yieldToEventLoop,
} from './live-views'
import {
	SERVER_LOG_INTEGRITY_META_KEY,
	SERVER_LOG_QUARANTINE_DDL,
	type ServerLogIntegrityReport,
	type ServerOperationRow,
	checkServerOperationRow,
	quarantineRowJson,
} from './log-integrity'
import { generateAllCollectionDDL, validateFieldName } from './materialization'
import {
	EMPTY_PLAN_STAMPS,
	FOLD_PLAN_FINGERPRINTS_KEY,
	type ServerPlanStamps,
	activeStampsOf,
	allActiveStamps,
	decideReplan,
	isActivePlanStamp,
	isPlannedByAnother,
	isRecordedPlanStamp,
	outdatedPlanCondition,
	serverPlanStamps,
} from './plan-stamps'
import {
	type KeptRow,
	type QuarantineScope,
	buildQuarantineScope,
	emptyQuarantineScope,
	isQuarantineAffected,
	quarantineKey,
	rebuildFromSnapshot,
} from './quarantine-base'
import { orderByClause } from './query-contract'
import {
	EMPTY_FOLD_SCHEMA,
	FOLD_MIGRATION_BATCH,
	FOLD_PLAN_FINGERPRINT_KEY,
	FoldMigrationProgress,
	type FoldMigrationReport,
	OutdatedRecordCursor,
	REFOLD_REQUIRED,
	type ServerFoldOptions,
	batchesByOperations,
	foldFieldVersions,
	foldedResult,
	foldedStoredRow,
	materializedFieldValue,
	mergeIntoFoldState,
	parseStoredFoldState,
	planStampOf,
	projectFoldState,
	refoldRecord,
	serializeServerFoldState,
	serverFoldOptions,
} from './record-fold'
import {
	RecordHistoryReplayer,
	SCOPE_SNAPSHOT_FINGERPRINTS_KEY,
	SCOPE_SNAPSHOT_FINGERPRINT_KEY,
	SCOPE_SNAPSHOT_PENDING_KEY,
	TombstoneStartCache,
	decideScopeSnapshotRefresh,
	parseScopeSnapshot,
	replayScopeSnapshots,
	resolveTombstoneStart,
	scopeFieldNames,
	scopeSnapshotFingerprint,
	scopeValuesOf,
} from './scope-snapshot'
import {
	type AuthorityHistory,
	type ConfiguredIdentity,
	SERVER_DEPLOYMENT_ID_KEY,
	SERVER_DERIVATION_SECRET_KEY,
	SERVER_EVER_AUTHORITY_KEY,
	SERVER_LEGACY_AUTHORITY_KEY,
	SERVER_LEGACY_SCAN_KEY,
	SERVER_NODE_PREFIX,
	SERVER_REVOKED_AUTHORITY_KEY,
	type ServerIdentityOptions,
	authoritativeStampOpIds,
	deriveKeyedServerOpId,
	generateDeploymentId,
	generateDerivationSecret,
	generateInstanceId,
	normalizeLegacyAuthorities,
	parseIdentityOptions,
	parseLegacyAuthorities,
	resolveAuthorityHistory,
	serverNodeIdFor,
} from './server-identity'
import type {
	AccessIndexState,
	ApplyRemoteOptions,
	CollectionPageOptions,
	CollectionQueryOptions,
	DeliveredOperation,
	DeliveryPartitionState,
	EncryptionKeyRecordRow,
	MaterializedRecord,
	OperationResolution,
	OperationResolutionOutcome,
	OperationScopeSnapshot,
	ResultingRecord,
	ServerSchemaOptions,
	ServerStore,
	StoreTransactionResult,
	StoreTransactionRun,
} from './server-store'
import {
	MAX_RESOLUTION_MESSAGE_LENGTH,
	NODE_SEQ_UNIQUE_INDEX,
	RELEASED_NODE_OWNER,
	SEQUENCE_ENFORCEMENT_EPOCH_KEY,
	SEQUENCE_PAIRS_BACKFILLED_KEY,
	SUPERSEDED_NODE_SEQ_UNIQUE_INDEXES,
	SequenceConflictError,
	type SequenceHolderVerdict,
	UnstorableValueError,
	judgeSequenceHolders,
	outsideDecision,
	reportLegacyPair,
} from './server-store'
import type { StoredOperationKey } from './server-store'
import {
	FULL_RESYNC_COUNTER_KEY,
	type FullResyncState,
	type FullResyncTarget,
	type WithheldRecord,
	authorThroughKey,
	fullResyncDoneKey,
	fullResyncNodeKey,
	fullResyncUserKey,
	newestFullResyncToken,
	parseWithheldDeliveryKey,
	withheldDeliveryKey,
	withheldDeliveryPrefix,
} from './server-store'
import {
	type DeviceActivity,
	type DeviceHealth,
	type StoreInsights,
	readStoreInsights,
} from './store-insights'
import {
	PG_TEXT_CODEC_MIGRATION_KEY,
	deserializeSqliteFieldValue,
	encodePgText,
	isPgRawTextKind,
	serializeSqliteFieldValue,
	sqliteTextCodecMigrationSql,
} from './text-codec'
import { type StagedBlobOwner, WriteGate, stagingBlobOwners } from './write-gate'

/** Index every (node, sequence) the log holds more than once (RT-48). */
const BACKFILL_SEQUENCE_PAIRS_SQL = `INSERT OR IGNORE INTO sequence_pairs (node_id, sequence_number)
	SELECT node_id, sequence_number FROM operations
	GROUP BY node_id, sequence_number HAVING COUNT(*) > 1`

/**
 * Drop resolutions above their node's restored log, and every `stored-elsewhere`
 * resolution whose operation the restored log does not hold (RT-51; see importBackup).
 */
const PRUNE_RESOLUTIONS_PAST_LOG_SQL = `DELETE FROM operation_resolutions
	WHERE sequence_number > COALESCE(
		(SELECT max_sequence_number FROM sync_state WHERE sync_state.node_id = operation_resolutions.node_id),
		0)
	OR (outcome = 'stored-elsewhere'
		AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.id = operation_resolutions.op_id))`

interface ResolutionRow {
	op_id: string
	node_id: string
	sequence_number: number | string
	outcome: string
	code: string | null
	message: string | null
}

function resolutionFromRow(row: ResolutionRow): OperationResolution {
	return {
		operationId: row.op_id,
		nodeId: row.node_id,
		sequenceNumber: Number(row.sequence_number),
		outcome: row.outcome as OperationResolutionOutcome,
		code: row.code,
		message: row.message,
	}
}

// better-sqlite3 is a native CJS addon that cannot be loaded via ESM import().
// createRequire provides a CJS require() that works in both ESM and CJS contexts.
// tsup's shims option ensures import.meta.url is available in CJS builds.
const esmRequire = createRequire(import.meta.url)

/**
 * Connections a store opened itself ({@link createSqliteServerStore}), closed by its
 * `close()`. Module-private, so no caller can hand a store a connection to close; a store
 * built on a caller's connection is absent and leaves it to the caller.
 */
const OWNED_CONNECTIONS = new WeakMap<SqliteServerStore, () => void>()

/**
 * One running public call of a store (see `track`). The async context keeps it after the
 * call returns (a timer or promise the call left behind inherits it), so `running`, not
 * its presence, says whether the call is still in flight.
 */
interface StoreCallFrame {
	readonly store: object
	readonly parent: StoreCallFrame | null
	running: boolean
}

/** The store call the current async context was started inside (see `track`). */
const IN_STORE_CALL = new AsyncLocalStorage<StoreCallFrame>()

/**
 * SQLite result codes of values the database refuses (RT-87): an enum CHECK, a NOT NULL,
 * a value larger than SQLite's limits. Such an operation is refused terminally and per
 * operation (UNSTORABLE_VALUE), like the Postgres store's class-22/23 errors, so it can
 * never block the session. (The server's value-domain check refuses every such value
 * before it reaches a store; this is the safety net.)
 */
const SQLITE_UNSTORABLE_VALUE_CODES = new Set([
	'SQLITE_CONSTRAINT_CHECK',
	'SQLITE_CONSTRAINT_NOTNULL',
	'SQLITE_TOOBIG',
	'SQLITE_MISMATCH',
])

function sqliteUnstorableValueOr(error: unknown, op: Operation): unknown {
	const codeOf = (value: unknown): unknown =>
		value && typeof value === 'object' && 'code' in value
			? (value as { code: unknown }).code
			: undefined
	const code = codeOf(error) ?? (error instanceof Error ? codeOf(error.cause) : undefined)
	if (typeof code === 'string' && SQLITE_UNSTORABLE_VALUE_CODES.has(code)) {
		return new UnstorableValueError(
			op,
			`${code}: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	return error
}

/**
 * SQLite-backed server store using Drizzle ORM.
 * Persists operations and version vectors to a real database file,
 * surviving process restarts.
 *
 * When a schema is set via setSchema(), also maintains materialized
 * collection tables for efficient indexed queries (dual-write).
 */
/** How often a transaction is decided again when another connection keeps committing. */
const MAX_TRANSACTION_ATTEMPTS = 5

/**
 * A SQLite rebuild runs synchronously: its lease is renewed between batches, but a long
 * single transaction (a scope snapshot backfill, the index reconcile) cannot renew it.
 * The lease is long enough to cover those, at the price of a slower recovery when a
 * process sharing the file stops in the middle of a rebuild.
 */
const SQLITE_MARKER_LEASE_MS = 600_000

/** Thrown when another connection to the database file kept committing during every attempt. */
export class TransactionConflictError extends KoraError {
	constructor(attempts: number) {
		super(
			`Another connection to the SQLite database kept writing; the transaction was decided ${attempts} times without committing. Retry it, or run one server process per database file.`,
			'TRANSACTION_CONFLICT',
			{ attempts },
		)
		this.name = 'TransactionConflictError'
	}
}

export class SqliteServerStore implements ServerStore {
	private readonly nodeId: string
	private readonly db: BetterSQLite3Database
	/** Serializes operation writes behind a transaction in progress (`transact`). */
	private readonly writeGate = new WriteGate()
	private schema: SchemaDefinition | null = null
	/** Extra partition fields declared by the server (`deliveryPartitions`). */
	private deliveryOverrides: DeliveryPartitionOverrides = {}
	/**
	 * Whether this process was told its overrides (`setSchema` option or `setDeliveryPartitions`).
	 * Until it is, the ones stored under DELIVERY_PARTITION_OVERRIDES_KEY stand in.
	 */
	private deliveryOverridesDeclared = false
	/** The delivery visibility index's partition plan under the current schema. */
	private deliveryPlan: DeliveryPartitionPlan | null = null
	/** `kora_delivery_partitions` did not exist when this instance opened the database. */
	private deliveryTableFresh = false
	/** Tests drive the backfill by hand with this set. */
	private deliveryBackfillPaused = false
	private deliveryBackfillAgain = false
	/** The running background index backfill. */
	private deliveryBackfill: Promise<void> | null = null
	private closed = false
	/** Ends the start delay of the queued live-view backfill (see cancellableDelay). */
	private cancelLiveViewDelay: (() => void) | null = null
	/** Public calls running now (see {@link track}); `close()` waits for them. */
	private inFlight = 0
	/**
	 * Marks the async context of this store's running calls. A token, not `this`: calls
	 * made through a transaction's view (a Proxy) see the view as `this`.
	 */
	private readonly callToken: object = {}
	/** Resolved by the last in-flight call to finish while `close()` waits. */
	private readonly drainWaiters: Array<() => void> = []
	/** See {@link SEQUENCE_ENFORCEMENT_EPOCH_KEY}; fixed per database at first start. */
	private sequenceEpoch = 0
	private logIntegrity: ServerLogIntegrityReport = {
		checkedRows: 0,
		quarantined: [],
		ran: false,
		totalQuarantined: 0,
	}
	/** Derivation secret of server-derived ids, shared by the deployment (RT-64). */
	private readonly derivationSecret: string
	/** Legacy and configured authorities (the `kora:server:` prefix needs no listing). */
	private readonly explicitAuthorities: string[]
	/** Where the sweep of outdated records goes on (see OutdatedRecordCursor). */
	private readonly outdatedCursor = new OutdatedRecordCursor()
	private planStampCache: {
		schema: SchemaDefinition
		transforms: readonly OperationTransform[]
		authorities: readonly string[]
		value: ServerPlanStamps
	} | null = null
	/** Explicit authority over time: revoked and ever-held ids (RT-81). */
	private readonly authorityHistory: AuthorityHistory
	/** Other `kora:server:` nodes with stored operations (advertised for older clients). */
	/** Records owning quarantined operations: folded onto their kept rows (RT-70). */
	private quarantine: QuarantineScope = emptyQuarantineScope()
	/** Registered live-view fields per collection (re-read from the meta table). */
	private liveViewFields = new Map<string, string[]>()
	private liveViewFieldsReadAt = 0
	/** Records a session asked to rebuild (bounded; see requestLiveViewRebuild). */
	private readonly liveViewRebuilds = new Set<string>()
	/** The running background backfill, and whether it must run another pass. */
	private liveViewBackfill: Promise<void> | null = null
	private liveViewBackfillAgain = false
	private foldOptions: ServerFoldOptions
	/** Schema transforms the fold applies (transforms at fold time, RT-84). */
	private operationTransforms: readonly OperationTransform[] = []
	private foldMigration: FoldMigrationReport = {
		ran: false,
		records: 0,
		skippedUnclean: 0,
		replanned: [],
		fullRefold: false,
	}

	/**
	 * @param db - The Drizzle database
	 * @param nodeId - Deprecated: a plain id is recorded as a legacy authoritative id; a
	 *   `kora:server:` id is used verbatim. Leave unset: the store authors under
	 *   `kora:server:<deployment>:<instance>`, both persisted in the database (RT-62).
	 * @param options - Extra authoritative ids and the instance id
	 */
	constructor(
		db: BetterSQLite3Database,
		nodeId?: string,
		options: Omit<ServerIdentityOptions, 'nodeId'> = {},
	) {
		this.db = db
		const configured = parseIdentityOptions({
			...(nodeId !== undefined ? { nodeId } : {}),
			...options,
		})
		this.ensureTables()
		const identity = this.loadIdentity(configured)
		this.nodeId = identity.nodeId
		this.derivationSecret = identity.secret
		this.explicitAuthorities = identity.history.explicitAuthorities
		this.authorityHistory = identity.history
		this.foldOptions = serverFoldOptions(this.explicitAuthorities, this.operationTransforms)
	}

	/**
	 * This store's node id and the legacy and configured ids (explicit authorities).
	 * Other `kora:server:` instances are not listed: the prefix rule makes every one of
	 * them authoritative, and a list that grew by one instance id per start would make
	 * every device re-fold after each deploy (RT-75). Handshakes advertise only the
	 * explicit (non-prefixed) ids.
	 */
	getAuthoritativeNodeIds(): string[] {
		return [this.nodeId, ...this.explicitAuthorities]
	}

	/** Legacy and configured authorities (beside the `kora:server:` namespace). */
	getLegacyAuthoritativeNodeIds(): string[] {
		return [...this.explicitAuthorities]
	}

	/** Explicit authoritative ids the deployment revoked (RT-81), advertised at handshake. */
	getRevokedAuthoritativeNodeIds(): string[] {
		return [...this.authorityHistory.revoked]
	}

	/**
	 * Every explicit id the deployment ever held authoritative, revoked ones included
	 * (RT-81): never accepted as a device node id.
	 */
	getEverAuthoritativeNodeIds(): string[] {
		return [...this.authorityHistory.everAuthoritative]
	}

	async deriveServerOperationId(
		parentOpId: string,
		ruleId: string,
		targetRecordId: string,
	): Promise<string> {
		return deriveKeyedServerOpId(this.derivationSecret, parentOpId, ruleId, targetRecordId)
	}

	/** Remember another `kora:server:` node that authored stored operations. */

	/**
	 * Load (creating on first start) the persisted server identity: the deployment id,
	 * the derivation secret, this database's instance id and the legacy authoritative
	 * ids. At the first start of this release, every node id whose operations hold an
	 * authority class in a stored fold state (a server decision folded under an earlier,
	 * per-process server node id) is recorded as a legacy authority, before any re-fold
	 * could drop that class.
	 */
	private loadIdentity(configured: ConfiguredIdentity): {
		nodeId: string
		secret: string
		history: AuthorityHistory
	} {
		const meta = (tx: BetterSQLite3Database, key: string): string | undefined =>
			tx.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
				?.value
		const setOnce = (tx: BetterSQLite3Database, key: string, value: string): string => {
			tx.run(sql`INSERT OR IGNORE INTO kora_server_meta (key, value) VALUES (${key}, ${value})`)
			return meta(tx, key) ?? value
		}
		return this.db.transaction((tx) => {
			const deploymentId = setOnce(tx, SERVER_DEPLOYMENT_ID_KEY, generateDeploymentId())
			const secret = setOnce(tx, SERVER_DERIVATION_SECRET_KEY, generateDerivationSecret())
			// A fresh id per start, never one kept in the database: a restored file would
			// otherwise hand back an id already used after the backup (server-identity.ts).
			const instanceId = configured.instanceId ?? generateInstanceId()
			const nodeId = configured.verbatimNodeId ?? serverNodeIdFor(deploymentId, instanceId)

			let legacy = parseLegacyAuthorities(meta(tx, SERVER_LEGACY_AUTHORITY_KEY))
			if (meta(tx, SERVER_LEGACY_SCAN_KEY) === undefined) {
				const stampOpIds = new Set<string>()
				for (const row of tx.all<{ state: string }>(sql`SELECT state FROM kora_fold_state`)) {
					for (const id of authoritativeStampOpIds(row.state)) stampOpIds.add(id)
				}
				const ids = [...stampOpIds]
				for (let i = 0; i < ids.length; i += 500) {
					const chunk = ids.slice(i, i + 500)
					const rows = tx.all<{ node_id: string }>(
						sql`SELECT DISTINCT node_id FROM operations WHERE id IN (${sql.join(
							chunk.map((id) => sql`${id}`),
							sql`, `,
						)})`,
					)
					legacy.push(...rows.map((row) => row.node_id))
				}
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SERVER_LEGACY_SCAN_KEY}, ${String(Date.now())})`,
				)
			}
			// A configured plain node id is the id this server authored under before (RT-62).
			if (configured.legacyNodeId !== null) legacy.push(configured.legacyNodeId)
			legacy = normalizeLegacyAuthorities(legacy.filter((id) => id !== nodeId))
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SERVER_LEGACY_AUTHORITY_KEY}, ${JSON.stringify(legacy)})`,
			)
			// Authority over time (RT-81): every explicit id ever held stays authoritative
			// until revoked, and reserved for good.
			const history = resolveAuthorityHistory({
				legacy,
				configured,
				persistedEver: parseLegacyAuthorities(meta(tx, SERVER_EVER_AUTHORITY_KEY)),
				persistedRevoked: parseLegacyAuthorities(meta(tx, SERVER_REVOKED_AUTHORITY_KEY)),
				ownNodeId: nodeId,
			})
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SERVER_EVER_AUTHORITY_KEY}, ${JSON.stringify(history.everAuthoritative)})`,
			)
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SERVER_REVOKED_AUTHORITY_KEY}, ${JSON.stringify(history.revoked)})`,
			)
			return { nodeId, secret, history }
		})
	}

	/** What the last startup re-materialization did (W7 step 7). */
	getFoldMigrationReport(): FoldMigrationReport {
		return { ...this.foldMigration }
	}

	getVersionVector(): VersionVector {
		this.assertOpen()
		const rows = this.db.select().from(syncState).all()
		const vv: VersionVector = new Map()
		for (const row of rows) {
			vv.set(row.nodeId, row.maxSequenceNumber)
		}
		return vv
	}

	getNodeId(): string {
		return this.nodeId
	}

	/** Capability grants are checked inside the write's transaction (`liveGroupsOf`). */
	readonly reportsLiveGroups = true
	/** Whether the membership index may judge access rules (see AccessIndexReadiness). */
	private readonly accessIndex = new AccessIndexReadiness(
		(keys) => this.renewMarkerLeases(keys),
		SQLITE_MARKER_LEASE_MS / 3,
	)

	/** See {@link ServerStore.isAccessIndexReady}. */
	isAccessIndexReady(): boolean {
		return this.accessIndex.isReady()
	}

	/** See {@link ServerStore.accessIndexGeneration}: refreshed by every index read. */
	accessIndexGeneration(): string | null {
		return this.accessIndex.generation()
	}

	getSchema(): SchemaDefinition | null {
		return this.schema
	}

	async setSchema(schema: SchemaDefinition, options: ServerSchemaOptions = {}): Promise<void> {
		// A new schema can decide a deletion differently: cleared again once it is installed,
		// so a lookup that ran against the old one meanwhile is not kept.
		this.tombstoneStarts.clear()
		return this.track(async () => {
			try {
				// Behind any transaction in progress, and with access rules out of force until the
				// index matches the new schema (for good if this fails after installing it).
				await this.writeGate.run(() =>
					this.accessIndex.hold((mutated) => this.installSchema(schema, options, mutated)),
				)
			} finally {
				this.tombstoneStarts.clear()
			}
		})
	}

	private async installSchema(
		schema: SchemaDefinition,
		options: ServerSchemaOptions,
		mutated: () => void,
	): Promise<void> {
		this.assertOpen()
		// Refuse transforms that cannot read the stored log BEFORE anything changes (RT-103).
		this.assertTransformCoverage(
			schema.version,
			options.operationTransforms ?? this.operationTransforms,
		)
		this.schema = schema
		mutated()
		// A rebuild marker left by an interrupted rebuild: this one completes it.
		this.adoptRebuildingMarker()
		if (options.operationTransforms !== undefined) {
			this.operationTransforms = [...options.operationTransforms]
			this.foldOptions = serverFoldOptions(this.explicitAuthorities, this.operationTransforms)
		}
		if (options.deliveryPartitions !== undefined) {
			this.deliveryOverrides = options.deliveryPartitions
			this.deliveryOverridesDeclared = true
		}

		// Generate and execute DDL for all collection tables
		const ddlStatements = generateAllCollectionDDL(schema, 'sqlite')
		for (const stmt of ddlStatements) {
			if (stmt.startsWith('--kora:safe-alter')) {
				const alterSql = stmt.replace('--kora:safe-alter\n', '')
				try {
					this.db.run(sql.raw(alterSql))
				} catch (e) {
					// Ignore "duplicate column" errors from safe ALTER TABLE.
					// Drizzle wraps SQLite errors, so check both outer message and cause.
					const msg = e instanceof Error ? e.message : ''
					const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
					if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
						throw e
					}
				}
			} else {
				this.db.run(sql.raw(stmt))
			}
		}

		// beta.12 tables carry enum CHECKs a schema upgrade cannot change: rebuild them
		// once without (RT-101); the value domain is enforced at ingest only.
		await this.relaxValueDomainConstraints(schema)
		this.migrateTextCodec(schema)

		// beta.12 clears stored by an earlier server, made explicit once (RT-85); their
		// records are re-folded by the re-materialization below.
		await this.canonicalizeLegacyBodies()
		// Re-materialize every record whose fold state is missing or stale (W7 step 7).
		this.foldMigration = this.rematerialize()
		// A change in the fields a collection's snapshots capture invalidates that collection's
		// snapshots: they are dropped and rebuilt from the log (RT-20). The fingerprints are
		// written last, so a crash mid-way only repeats the rebuild at the next start; the drop
		// is recorded (SCOPE_SNAPSHOT_PENDING_KEY) with it, so a restart resumes the rebuild
		// at the snapshots still missing instead of dropping them again.
		const snapshotMeta = (key: string): string | undefined =>
			this.db.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
				?.value
		const refresh = decideScopeSnapshotRefresh(schema, {
			fingerprints: snapshotMeta(SCOPE_SNAPSHOT_FINGERPRINTS_KEY),
			fingerprint: snapshotMeta(SCOPE_SNAPSHOT_FINGERPRINT_KEY),
		})
		if (refresh.changed.length > 0) {
			this.db.transaction(
				(tx) => {
					const pending = tx.all<{ value: string }>(
						sql`SELECT value FROM kora_server_meta WHERE key = ${SCOPE_SNAPSHOT_PENDING_KEY}`,
					)[0]?.value
					if (pending === refresh.pendingValue) return
					// Summaries hold values of the fields as captured: rebuilt with the snapshots.
					this.bumpLiveViewEpoch(tx)
					for (const collection of refresh.changed) {
						tx.run(
							sql`UPDATE operations SET scope_snapshot = NULL WHERE collection = ${collection}`,
						)
						tx.run(sql`DELETE FROM kora_record_live_views WHERE collection = ${collection}`)
						tx.run(
							sql`UPDATE kora_fold_state SET lv_through = NULL, lv_fields = NULL WHERE collection = ${collection}`,
						)
						// A finished backfill over the old summaries says nothing about the new ones.
						tx.run(
							sql`DELETE FROM kora_server_meta WHERE key = ${`${LIVE_VIEW_CURSOR_KEY_PREFIX}${collection}`}`,
						)
					}
					tx.run(
						sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SCOPE_SNAPSHOT_PENDING_KEY}, ${refresh.pendingValue})`,
					)
				},
				{ behavior: 'immediate' },
			)
		}
		this.backfillScopeSnapshots()
		if (refresh.write) {
			this.db.transaction((tx) => {
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SCOPE_SNAPSHOT_FINGERPRINT_KEY}, ${scopeSnapshotFingerprint(schema)})`,
				)
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SCOPE_SNAPSHOT_FINGERPRINTS_KEY}, ${refresh.pendingValue})`,
				)
				tx.run(
					sql`DELETE FROM kora_server_meta WHERE key = ${SCOPE_SNAPSHOT_PENDING_KEY} AND value = ${refresh.pendingValue}`,
				)
			})
		}
		this.reconcileMembershipIndex()
		this.refreshDeliveryPlan()
		this.refreshLiveViewFields(true)
		this.kickLiveViewBackfill()
	}

	/**
	 * Derive the delivery partition plan from the schema and the declared overrides. When
	 * its fingerprint differs from the one the index was built under (a schema or scope
	 * change, an access-rules deploy, other `deliveryPartitions`), or the index table is
	 * new, the index is reset in one transaction (contiguous frontier back to 0, rows
	 * dropped) and rebuilt in the background. Until then sessions read through the global
	 * scan, so the reset never loses an operation, it only makes reads slower.
	 */
	private refreshDeliveryPlan(): void {
		if (!this.schema) return
		if (!this.deliveryOverridesDeclared) {
			const stored = this.db.all<{ value: string }>(
				sql`SELECT value FROM kora_server_meta WHERE key = ${DELIVERY_PARTITION_OVERRIDES_KEY}`,
			)[0]?.value
			this.deliveryOverrides = parseDeliveryPartitionOverrides(stored) ?? {}
		}
		const plan = deriveDeliveryPartitionPlan(this.schema, this.deliveryOverrides)
		this.deliveryPlan = plan
		this.db.transaction(
			(tx) => {
				const meta = (key: string): string | undefined =>
					tx.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
						?.value
				// Remembered beside the fingerprint, so the next process to open the store derives
				// this plan even when it isn't told the overrides.
				if (this.deliveryOverridesDeclared) {
					tx.run(
						sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${DELIVERY_PARTITION_OVERRIDES_KEY}, ${serializeDeliveryPartitionOverrides(this.deliveryOverrides)})`,
					)
				}
				if (
					this.deliveryTableFresh ||
					meta(DELIVERY_PARTITION_FIELDS_KEY) !== plan.fingerprint ||
					meta(DELIVERY_PARTITIONS_THROUGH_KEY) === undefined
				) {
					this.resetDeliveryPartitions(tx, plan.fingerprint)
				}
			},
			{ behavior: 'immediate' },
		)
		this.deliveryTableFresh = false
		this.kickDeliveryBackfill()
	}

	/**
	 * Drop every index row and record that nothing is covered. Inside the caller's write
	 * transaction (SQLite has a single writer, so no append interleaves).
	 */
	private resetDeliveryPartitions(tx: BetterSQLite3Database, fingerprint: string | null): void {
		tx.run(sql`DELETE FROM kora_delivery_partitions`)
		if (fingerprint !== null) {
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${DELIVERY_PARTITION_FIELDS_KEY}, ${fingerprint})`,
			)
		}
		tx.run(
			sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${DELIVERY_PARTITIONS_THROUGH_KEY}, '0')`,
		)
		// A read that straddles this reset must notice it even after a rebuild restores `through`.
		tx.run(
			sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${DELIVERY_PARTITIONS_EPOCH_KEY}, ${randomUUID()})`,
		)
		const counter = tx.all<{ value: number }>(
			sql`SELECT value FROM delivery_counter WHERE id = 1`,
		)[0]
		tx.run(
			sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${DELIVERY_PARTITIONS_FROM_KEY}, ${String(counter?.value ?? 0)})`,
		)
	}

	async setDeliveryPartitions(overrides: DeliveryPartitionOverrides): Promise<void> {
		return this.track(async () => {
			this.deliveryOverrides = overrides
			this.deliveryOverridesDeclared = true
			this.refreshDeliveryPlan()
		})
	}

	/** Start the background index backfill, or have the running one make another pass. */
	private kickDeliveryBackfill(): void {
		if (this.closed || this.deliveryBackfillPaused) return
		if (this.deliveryBackfill) {
			// A pass is running: it makes another one (a restore or a plan change landed
			// after its last check).
			this.deliveryBackfillAgain = true
			return
		}
		this.deliveryBackfill = (async () => {
			// Off the startup path: a burst of handshakes and writes is not competing with it.
			await yieldToEventLoop()
			do {
				this.deliveryBackfillAgain = false
				for (;;) {
					if (this.closed) return
					const indexed = this.backfillDeliveryChunk(DELIVERY_PARTITION_BACKFILL_CHUNK)
					if (indexed <= 0) break
					await yieldToEventLoop()
				}
			} while (this.deliveryBackfillAgain)
		})()
			.catch((error: unknown) => {
				console.warn(
					`[kora] delivery index backfill stopped; it resumes at the next start: ${error instanceof Error ? error.message : String(error)}`,
				)
			})
			.finally(() => {
				this.deliveryBackfill = null
			})
	}

	/**
	 * Index the next chunk of operations above the contiguous frontier, in one write
	 * transaction, and advance the frontier. Idempotent (`INSERT OR IGNORE`) and resumable
	 * (the frontier is read from `kora_server_meta`). A chunk shorter than the limit reaches
	 * the end of the log, so the frontier moves to the delivery counter: sequences
	 * reserved without an operation (access-index reconciles) are covered too.
	 *
	 * @returns Operations indexed; 0 when complete; -1 when this instance's plan is not the
	 *   one the index was built under (another instance rebuilds it)
	 */
	private backfillDeliveryChunk(limit: number): number {
		const plan = this.deliveryPlan
		if (!plan || this.closed) return -1
		this.accessIndex.renewIfDue()
		return this.db.transaction(
			(tx) => {
				const meta = (key: string): string | undefined =>
					tx.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
						?.value
				if (meta(DELIVERY_PARTITION_FIELDS_KEY) !== plan.fingerprint) return -1
				const through = Number(meta(DELIVERY_PARTITIONS_THROUGH_KEY) ?? 0)
				const rows = tx.all<{
					delivery_seq: number
					collection: string
					record_id: string
					scope_snapshot: string | null
				}>(
					sql`SELECT delivery_seq, collection, record_id, scope_snapshot FROM operations
						WHERE delivery_seq > ${through} ORDER BY delivery_seq LIMIT ${limit}`,
				)
				for (const row of rows) {
					this.writeDeliveryRows(
						tx,
						row.collection,
						Number(row.delivery_seq),
						parseScopeSnapshot(row.scope_snapshot),
						{ recordId: row.record_id },
					)
				}
				const counter = Number(
					tx.all<{ value: number }>(sql`SELECT value FROM delivery_counter WHERE id = 1`)[0]
						?.value ?? 0,
				)
				const last = rows[rows.length - 1]
				const next = rows.length < limit ? Math.max(counter, through) : Number(last?.delivery_seq)
				if (next === through) return 0
				tx.run(
					sql`UPDATE kora_server_meta SET value = ${String(next)} WHERE key = ${DELIVERY_PARTITIONS_THROUGH_KEY}`,
				)
				// A chunk that ended at the log's end has nothing left; one that did not may.
				return Math.max(rows.length, 1)
			},
			{ behavior: 'immediate' },
		)
	}

	/**
	 * Move the contiguous frontier to `sequence` when it stands at `sequence - 1`, in the
	 * transaction that wrote the operation (or reserved the sequence without one). One
	 * compare-and-set statement: it also requires the stored fingerprint to be this
	 * instance's plan, so an instance on another plan (a rolling deploy) can never mark a
	 * sequence covered with rows filed under keys the reader does not look at. A gap
	 * (an instance without the index appended meanwhile) keeps the frontier where it is,
	 * and the backfill closes it.
	 */
	private advanceDeliveryThrough(tx: BetterSQLite3Database, sequence: number): void {
		const plan = this.deliveryPlan
		if (!plan) return
		tx.run(
			sql`UPDATE kora_server_meta SET value = ${String(sequence)}
				WHERE key = ${DELIVERY_PARTITIONS_THROUGH_KEY} AND value = ${String(sequence - 1)}
				AND EXISTS (SELECT 1 FROM kora_server_meta WHERE key = ${DELIVERY_PARTITION_FIELDS_KEY} AND value = ${plan.fingerprint})`,
		)
	}

	/**
	 * File an operation under the keys its scope snapshot gives (see `partitionKeysOf`).
	 * Idempotent: a repeated or concurrent index of the same operation adds nothing.
	 */
	private writeDeliveryRows(
		tx: BetterSQLite3Database,
		collection: string,
		deliverySeq: number,
		snapshot: OperationScopeSnapshot | null,
		record?: { recordId: string; prior?: ReadonlyArray<OperationScopeSnapshot | null> },
	): void {
		const plan = this.deliveryPlan
		if (!plan) return
		// An operation after which the record is deleted is also filed under every partition
		// the record was in (see tombstonePartitionKeysOf), read from the record's earlier
		// stored snapshots unless the caller replayed them.
		const prior =
			snapshot?.deleted === true && record
				? (record.prior ??
					tx
						.all<{ scope_snapshot: string | null }>(
							sql`SELECT scope_snapshot FROM operations
								WHERE collection = ${collection} AND record_id = ${record.recordId}
								AND delivery_seq < ${deliverySeq}`,
						)
						.map((row) => parseScopeSnapshot(row.scope_snapshot)))
				: []
		for (const key of tombstonePartitionKeysOf(plan, collection, snapshot, prior)) {
			tx.run(
				sql`INSERT OR IGNORE INTO kora_delivery_partitions (partition_key, delivery_seq) VALUES (${key}, ${deliverySeq})`,
			)
		}
	}

	async catchUpDeliveryIndex(upToSequence: number): Promise<void> {
		if (this.closed || this.deliveryPlan === null) return
		const through = Number(
			this.db.all<{ value: string }>(
				sql`SELECT value FROM kora_server_meta WHERE key = ${DELIVERY_PARTITIONS_THROUGH_KEY}`,
			)[0]?.value ?? 0,
		)
		// Nothing behind the poll's observation: no write transaction, no work.
		if (through >= upToSequence) return
		this.kickDeliveryBackfill()
	}

	async backfillDeliveryPartitions(
		maxChunks = Number.POSITIVE_INFINITY,
		chunkSize = DELIVERY_PARTITION_BACKFILL_CHUNK,
	): Promise<number> {
		return this.track(async () => {
			let total = 0
			for (let chunk = 0; chunk < maxChunks; chunk++) {
				const indexed = this.backfillDeliveryChunk(chunkSize)
				if (indexed <= 0) break
				total += indexed
				await yieldToEventLoop()
			}
			return total
		})
	}

	/**
	 * Stop (or resume) the background index backfill, so a test can drive it chunk by
	 * chunk. Not part of the `ServerStore` contract.
	 */
	pauseDeliveryBackfillForTests(paused: boolean): void {
		this.deliveryBackfillPaused = paused
		if (!paused) this.kickDeliveryBackfill()
	}

	async whenDeliveryIndexIdle(): Promise<void> {
		while (this.deliveryBackfill) await this.deliveryBackfill
	}

	async getDeliveryPartitionState(): Promise<DeliveryPartitionState> {
		return this.track(async () => {
			const meta = (key: string): string | undefined =>
				this.db.all<{ value: string }>(
					sql`SELECT value FROM kora_server_meta WHERE key = ${key}`,
				)[0]?.value
			const stored = meta(DELIVERY_PARTITION_FIELDS_KEY)
			const indexes = this.db.all<{ name: string }>(
				sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_collection_delivery', 'idx_node_delivery')`,
			)
			return {
				fingerprint: stored ?? null,
				planFingerprint: this.deliveryPlan?.fingerprint ?? null,
				through: Number(meta(DELIVERY_PARTITIONS_THROUGH_KEY) ?? 0),
				epoch: meta(DELIVERY_PARTITIONS_EPOCH_KEY) ?? null,
				usable:
					this.deliveryPlan !== null &&
					stored === this.deliveryPlan.fingerprint &&
					indexes.length === 2,
			}
		})
	}

	/**
	 * A record of an indexed collection as stored now (deleted ones included), with its
	 * full values (the scope snapshot form drops strings over 512 characters).
	 */
	private readIndexedRecord(
		tx: BetterSQLite3Database,
		collection: string,
		recordId: string,
	): IndexedRecord {
		const collectionDef = this.schema?.collections[collection]
		const row = collectionDef
			? tx.all<Record<string, unknown>>(
					sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${recordId} LIMIT 1`,
				)[0]
			: undefined
		if (!row || !collectionDef) return { collection, recordId, values: null, deleted: false }
		return {
			collection,
			recordId,
			values: { ...this.deserializeRow(row, collectionDef), id: recordId },
			deleted: Number(row._deleted) === 1,
		}
	}

	/** Open intervals, optionally only those of one record. */
	private readOpenIntervals(tx: BetterSQLite3Database): MembershipInterval[] {
		return this.readIntervals(
			tx,
			sql`SELECT user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq
				FROM _kora_access_memberships WHERE left_seq IS NULL ORDER BY id`,
		)
	}

	private readIntervals(tx: BetterSQLite3Database, query: SQL): MembershipInterval[] {
		const rows = tx.all<{
			user_id: string
			group_key: string
			source: string
			record_id: string
			role: string
			expires_at: number | null
			joined_seq: number
			role_seq: number | null
			left_seq: number | null
		}>(query)
		return rows.map((row) => ({
			userId: row.user_id,
			group: row.group_key,
			source: row.source === 'owner' ? 'owner' : 'membership',
			recordId: row.record_id,
			role: row.role,
			expiresAt: row.expires_at === null ? null : Number(row.expires_at),
			joinedSeq: Number(row.joined_seq),
			roleSeq: Number(row.role_seq ?? row.joined_seq),
			leftSeq: row.left_seq === null ? null : Number(row.left_seq),
		}))
	}

	/**
	 * Reconcile one record's intervals with what it holds now, inside the write's
	 * transaction, at the write's delivery sequence.
	 */
	private reconcileRecordMemberships(
		tx: BetterSQLite3Database,
		collection: string,
		recordId: string,
		deliverySeq: number,
		groupBefore: GroupRecordState | null = null,
	): void {
		const access = this.schema?.access
		// Only this record's open intervals (indexed lookups, not a scan of the index).
		const open = this.readIntervals(
			tx,
			sql`SELECT user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq
				FROM _kora_access_memberships
				WHERE left_seq IS NULL AND (
					(source = 'membership' AND record_id = ${recordId})
					OR (source = 'owner' AND group_key = ${groupKey(collection, recordId)})
				)
				ORDER BY id`,
		).filter((interval) => intervalBelongsTo(access, interval, collection, recordId))
		const record = this.readIndexedRecord(tx, collection, recordId)
		const desired = desiredMemberships(access, record, (group) =>
			this.groupRecordDeleted(tx, group),
		)
		this.applyMembershipChanges(tx, reconcileRecord(open, desired), deliverySeq)
		// A group record deleted or revived: its members' rows hold nothing or hold again.
		if (
			access?.memberships &&
			groupBefore !== null &&
			groupDeletionChanged(groupBefore, groupRecordState(record))
		) {
			const rows = tx.all<{ id: string }>(
				sql`SELECT id FROM ${sql.raw(quoteIdent(access.memberships))} WHERE ${sql.raw(quoteIdent('group'))} = ${groupKey(collection, recordId)}`,
			)
			for (const row of rows) {
				this.reconcileRecordMemberships(tx, access.memberships, row.id, deliverySeq)
			}
		}
	}

	/** True when `group` names a record of a group collection that is deleted. */
	private groupRecordDeleted(tx: BetterSQLite3Database, group: string): boolean {
		const access = this.schema?.access
		if (!access) return false
		const collection = groupCollectionOf(access, group)
		if (collection === null) return false
		const parsed = parseGroupKey(group)
		return parsed !== null && this.readIndexedRecord(tx, collection, parsed.id).deleted
	}

	/** Write index changes at `atSeq` (closes, in-place updates, opens). */
	private applyMembershipChanges(
		tx: BetterSQLite3Database,
		changes: MembershipIndexChanges,
		atSeq: number,
	): void {
		for (const key of changes.close) {
			tx.run(
				sql`UPDATE _kora_access_memberships SET left_seq = ${atSeq}
					WHERE user_id = ${key.userId} AND group_key = ${key.group} AND source = ${key.source}
					AND record_id = ${key.recordId} AND left_seq IS NULL`,
			)
		}
		for (const want of changes.update) {
			tx.run(
				sql`UPDATE _kora_access_memberships SET role = ${want.role}, expires_at = ${want.expiresAt}, role_seq = ${atSeq}
					WHERE user_id = ${want.userId} AND group_key = ${want.group} AND source = ${want.source}
					AND record_id = ${want.recordId} AND left_seq IS NULL`,
			)
		}
		for (const want of changes.open) {
			tx.run(
				sql`INSERT INTO _kora_access_memberships
					(user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq)
					VALUES (${want.userId}, ${want.group}, ${want.source}, ${want.recordId}, ${want.role},
					${want.expiresAt}, ${want.fromStart ? 0 : atSeq}, ${want.fromStart ? 0 : atSeq}, NULL)`,
			)
		}
	}

	/**
	 * Make the whole index match the records, in one transaction, after a schema change,
	 * a re-fold or a restore. Intervals of memberships that still hold keep their
	 * `joinedSeq`; one of a newly indexed collection opens from the start; anything else
	 * changes at the current delivery sequence. The configuration is stored with it.
	 */
	private reconcileMembershipIndex(): void {
		const access = this.schema?.access
		let generation: string | null = null
		let markerRemains = false
		const removable = this.accessIndex.removableMarkers()
		this.accessIndex.renewIfDue()
		this.db.transaction((tx) => {
			const meta = (key: string): string | undefined =>
				tx.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
					?.value
			const setMeta = (key: string, value: string): void => {
				tx.run(sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${key}, ${value})`)
			}
			const records: IndexedRecord[] = []
			for (const collection of Object.keys(this.schema?.collections ?? {})) {
				if (!feedsMembershipIndex(access, collection)) continue
				const ids = tx.all<{ id: string }>(sql`SELECT id FROM ${sql.raw(quoteIdent(collection))}`)
				for (const row of ids) records.push(this.readIndexedRecord(tx, collection, row.id))
			}
			const changes = reconcileIndex(
				access,
				records,
				this.readOpenIntervals(tx),
				parseMembershipIndexFingerprint(meta(MEMBERSHIP_INDEX_FINGERPRINT_KEY)),
			)
			const ever = mergeAccessCollectionsEver(meta(ACCESS_COLLECTIONS_EVER_KEY), access)
			if (ever.changed) setMeta(ACCESS_COLLECTIONS_EVER_KEY, ever.value)
			// Intervals indexed before role_seq existed may have changed role at any point.
			const unknownRoles =
				tx.all(sql`SELECT 1 AS one FROM _kora_access_memberships WHERE role_seq IS NULL LIMIT 1`)
					.length > 0
			if (hasMembershipChanges(changes) || unknownRoles) {
				// No operation carries a reconcile: it takes a delivery sequence of its own.
				const reserved = this.nextDeliverySeq(tx)
				this.advanceDeliveryThrough(tx, reserved)
				this.applyMembershipChanges(tx, changes, reserved)
				tx.run(
					sql`UPDATE _kora_access_memberships SET role_seq = ${reserved} WHERE role_seq IS NULL`,
				)
				setMeta(ACCESS_FRONTIER_KEY, String(reserved))
				// Intervals opened at sequence 0 reuse sequences: a new generation.
				if (opensFromStart(changes))
					setMeta(ACCESS_INDEX_GENERATION_KEY, newAccessIndexGeneration())
			}
			setMeta(MEMBERSHIP_INDEX_FINGERPRINT_KEY, membershipIndexFingerprint(access))
			generation = meta(ACCESS_INDEX_GENERATION_KEY) ?? null
			// Only this instance's own (or adopted) markers: another rebuild may be running.
			// Only markers whose lease this instance still holds (one taken over meanwhile is
			// the taker's to clear).
			for (const key of removable) {
				tx.run(
					sql`DELETE FROM kora_server_meta WHERE key = ${key} AND value LIKE ${`%|${this.accessIndex.leaseOwner}`}`,
				)
			}
			markerRemains = this.rebuildingMarkers(tx).length > 0
		})
		this.accessIndex.rebuilt(generation, markerRemains, removable)
	}

	/** The rebuild markers present (keys), from any instance. */
	private rebuildingMarkers(db: BetterSQLite3Database): string[] {
		return db
			.all<{ key: string }>(
				sql`SELECT key FROM kora_server_meta WHERE substr(key, 1, ${ACCESS_INDEX_REBUILDING_PREFIX.length}) = ${ACCESS_INDEX_REBUILDING_PREFIX}`,
			)
			.map((row) => row.key)
	}

	/**
	 * Claims markers left by an interrupted rebuild (the running hold finishes the work):
	 * those whose lease ran out, because their process stopped renewing them. Claiming
	 * renews the lease in one statement, so of several processes recovering at once only
	 * one takes each marker, and a rebuild still running elsewhere keeps its own.
	 */
	private adoptRebuildingMarker(): string[] {
		const claimed = this.db.transaction(
			(tx) => {
				const now = Date.now()
				const lease = this.markerLease(now)
				const expired = tx
					.all<{ key: string; value: string }>(
						sql`SELECT key, value FROM kora_server_meta WHERE substr(key, 1, ${ACCESS_INDEX_REBUILDING_PREFIX.length}) = ${ACCESS_INDEX_REBUILDING_PREFIX}`,
					)
					.filter((row) => markerLeaseExpired(row.value, now))
				for (const row of expired) {
					tx.run(sql`UPDATE kora_server_meta SET value = ${lease} WHERE key = ${row.key}`)
				}
				return expired.map((row) => row.key)
			},
			{ behavior: 'immediate' },
		)
		if (claimed.length > 0) this.accessIndex.adopt(claimed)
		return claimed
	}

	/** A lease held by this instance from `now`: `<expiry>|<lease token>`. */
	private markerLease(now: number): string {
		return `${now + SQLITE_MARKER_LEASE_MS}|${this.accessIndex.leaseOwner}`
	}

	/** The rebuild markers present, with their lease expiry (epoch ms). */
	private markerLeases(): { key: string; value: string }[] {
		return this.db.all<{ key: string; value: string }>(
			sql`SELECT key, value FROM kora_server_meta WHERE substr(key, 1, ${ACCESS_INDEX_REBUILDING_PREFIX.length}) = ${ACCESS_INDEX_REBUILDING_PREFIX}`,
		)
	}

	/**
	 * Renews this instance's marker leases. A SQLite rebuild blocks the event loop, so its
	 * long steps also call `accessIndex.renewIfDue()` between batches (the timer alone
	 * would never fire).
	 */
	private renewMarkerLeases(keys: readonly string[]): void {
		// Only those that still carry this instance's lease token.
		const renewed = this.db.all<{ key: string }>(
			sql`UPDATE kora_server_meta SET value = ${this.markerLease(Date.now())}
				WHERE key IN (${sql.join(
					keys.map((key) => sql`${key}`),
					sql`, `,
				)}) AND value LIKE ${`%|${this.accessIndex.leaseOwner}`}
				RETURNING key`,
		)
		reportLostLeases(keys, renewed.length)
	}

	/**
	 * Recovers a rebuild every process abandoned: claims the expired markers and, if it got
	 * any, installs the current schema again (a full rebuild), behind the write gate like
	 * `setSchema` and outside the transaction the triggering read may belong to.
	 */
	private recoverAbandonedRebuild(): void {
		this.accessIndex.recoverAbandoned(
			() =>
				outsideDecision(() =>
					this.writeGate.run(() =>
						this.accessIndex.hold(async (mutated) => {
							// Read when it runs: a schema install queued before it has finished.
							const schema = this.schema
							const claimed = this.adoptRebuildingMarker()
							// Nothing to finish: another process claimed the markers, unless this
							// one is stuck after its own failed rebuild (only its rebuild clears that).
							if (!schema || (claimed.length === 0 && !this.accessIndex.isStuck())) return
							await this.installSchema(schema, {}, mutated)
						}),
					),
				),
			(error) => {
				console.error(
					'[kora] Could not rebuild the membership index after an interrupted rebuild. Access rules stay out of force; the rebuild is retried with a backoff.',
					error,
				)
			},
		)
	}

	/** Writes this instance's rebuild marker (inside `tx`), so every instance waits for it. */
	private writeRebuildingMarker(tx: BetterSQLite3Database): void {
		if (!this.schema?.access) return
		tx.run(
			sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${this.accessIndex.ownMarker(ACCESS_INDEX_REBUILDING_PREFIX, this.nodeId)}, ${this.markerLease(Date.now())})`,
		)
	}

	async getAccessIndexState(): Promise<AccessIndexState> {
		return this.track(async () => {
			const meta = (key: string): string | undefined =>
				this.db.all<{ value: string }>(
					sql`SELECT value FROM kora_server_meta WHERE key = ${key}`,
				)[0]?.value
			const readToken = this.accessIndex.beginRead()
			const generation = meta(ACCESS_INDEX_GENERATION_KEY) ?? null
			const markers = this.markerLeases()
			const rebuilding = markers.length > 0
			this.accessIndex.seen(generation, rebuilding, readToken)
			// Every marker abandoned (its process stopped), or this instance stuck after a failed
			// rebuild with none running: nobody else will finish the rebuild it needs.
			const now = Date.now()
			const abandoned = markers.every((row) => markerLeaseExpired(row.value, now))
			if (this.schema && abandoned && (rebuilding || this.accessIndex.isStuck())) {
				this.recoverAbandonedRebuild()
			}
			return {
				frontier: Number(meta(ACCESS_FRONTIER_KEY) ?? 0) || 0,
				accessCollectionsEver: parseAccessCollectionsEver(meta(ACCESS_COLLECTIONS_EVER_KEY)),
				generation,
				rebuilding,
			}
		})
	}

	async getExpiredMembershipIntervals(now: number, limit: number): Promise<MembershipInterval[]> {
		return this.track(async () => {
			return this.readIntervals(
				this.db,
				sql`SELECT user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq
					FROM _kora_access_memberships
					WHERE left_seq IS NULL AND source = 'membership' AND expires_at IS NOT NULL AND expires_at <= ${now}
					ORDER BY expires_at LIMIT ${limit}`,
			)
		})
	}

	async getMembershipIntervals(userId: string): Promise<MembershipInterval[]> {
		return this.track(async () => {
			return this.readIntervals(
				this.db,
				sql`SELECT user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq
					FROM _kora_access_memberships WHERE user_id = ${userId} ORDER BY id`,
			)
		})
	}

	/**
	 * One-time migration (RT-101): rebuild collection tables that still carry an enum
	 * `CHECK` (or `NOT NULL` on a schema field), in one transaction, keeping rows, indexes
	 * and triggers. Idempotent (a relaxed table is left alone) and resumable (an
	 * interrupted rebuild rolls back and runs again at the next start).
	 */
	private async relaxValueDomainConstraints(schema: SchemaDefinition): Promise<void> {
		const query: SqliteQueryFn = async (text) => this.db.all<Record<string, unknown>>(sql.raw(text))
		// Only enum checks on the schema's enum fields are Kora's; a CHECK added by hand
		// is kept through the rebuild and never triggers one (RT-111).
		const enumColumnsByTable: Record<string, string[]> = {}
		for (const [name, collection] of Object.entries(schema.collections)) {
			enumColumnsByTable[name] = Object.entries(collection.fields)
				.filter(([, descriptor]) => descriptor.kind === 'enum')
				.map(([field]) => field)
		}
		const statements = await planSqliteConstraintRelaxation(
			query,
			Object.keys(schema.collections),
			enumColumnsByTable,
		)
		if (statements.length === 0) return
		this.db.transaction((tx) => {
			for (const statement of statements) tx.run(sql.raw(statement))
		})
	}

	/**
	 * Throws {@link OperationTransformCoverageError} when a schema version in the stored
	 * log has no transform path to `version` (RT-103): those operations would fold as
	 * absent, silently erasing them from their records.
	 */
	private assertTransformCoverage(
		version: number,
		transforms: readonly OperationTransform[],
	): void {
		if (transforms.length === 0) return
		const rows = this.db.all<{ v: number }>(
			sql`SELECT DISTINCT schema_version AS v FROM operations`,
		)
		assertOperationTransformCoverage(
			rows.map((row) => Number(row.v)),
			version,
			transforms,
			'SQLite server store',
		)
	}

	getOperationTransforms(): readonly OperationTransform[] {
		return this.operationTransforms
	}

	async setOperationTransforms(transforms: readonly OperationTransform[]): Promise<void> {
		return this.track(async () => {
			if (this.schema) this.assertTransformCoverage(this.schema.version, transforms)
			// Re-folded values may change who holds which membership: access rules are not
			// judged until the index matches them again (for good if this fails part-way).
			await this.writeGate.run(() =>
				this.accessIndex.hold(async (mutated) => {
					this.operationTransforms = [...transforms]
					this.foldOptions = serverFoldOptions(this.explicitAuthorities, this.operationTransforms)
					mutated()
					// The fold plan fingerprint includes the transforms: when they changed, every
					// record is re-folded from its log, once (RT-84).
					if (this.schema) {
						this.foldMigration = this.rematerialize()
						this.reconcileMembershipIndex()
					}
				}),
			)
		})
	}

	async applyRemoteOperation(op: Operation, options?: ApplyRemoteOptions): Promise<ApplyResult> {
		return this.track(async () => {
			// Behind any transaction in progress (`transact`), so its decision and writes see
			// no other write in between.
			return this.writeGate.run(() => this.applyRemoteOperationNow(op, options))
		})
	}

	async transact(run: StoreTransactionRun): Promise<StoreTransactionResult> {
		return this.track(async () => {
			return this.writeGate.run(async () => {
				// Writes of this store wait at the gate. Another connection to the same file
				// (another process) does not: if it commits while the decision runs, the
				// decision is made again on the new state (optimistic, by PRAGMA data_version).
				for (let attempt = 1; ; attempt++) {
					const version = this.dataVersion(this.db)
					// Blob owners the decision adds are staged and written with its operations.
					const staged: StagedBlobOwner[] = []
					const ops = await run(this.activePlanReads(stagingBlobOwners(this, staged)))
					if (ops === null) return { committed: false, applied: [] }
					const result = this.commitTransaction(ops, version, staged)
					if (result !== null) return result
					if (attempt >= MAX_TRANSACTION_ATTEMPTS) throw new TransactionConflictError(attempt)
					// Let the other process finish what it is writing before deciding again.
					await new Promise((resolve) => setTimeout(resolve, attempt * 10))
				}
			})
		})
	}

	/**
	 * `view` with its record reads (`findRecord`, `queryCollection`, `countCollection`)
	 * seeing records as this process's fold plan defines them, not rows a process still
	 * on another plan materialized (a rolling deploy): what a transaction decides on.
	 */
	private activePlanReads(view: ServerStore): ServerStore {
		return new Proxy(view, {
			get: (target, property) => {
				if (property === 'findRecord') {
					return async (collection: string, id: string) => this.findActivePlanRecord(collection, id)
				}
				if (property === 'queryCollection') {
					return async (collection: string, options?: CollectionQueryOptions) =>
						this.queryActivePlan(collection, options)
				}
				if (property === 'countCollection') {
					return async (collection: string, where?: Record<string, unknown>) =>
						this.countActivePlan(collection, where)
				}
				return Reflect.get(target, property, target)
			},
		})
	}

	/** `findRecord` as this process's fold plan defines the record. Nothing is written. */
	private findActivePlanRecord(collection: string, id: string): MaterializedRecord | null {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)
		const record = this.readAuthorizationRow(this.db, collection, id)
		return record && record._deleted !== 1 ? record : null
	}

	/**
	 * `queryCollection` on records as this process's fold plan defines them: the plain
	 * query when no record of the collection was folded with another plan (the rule),
	 * else the query over the collection with those records' rows replaced by their fold
	 * with this plan, so filters, order and paging are SQLite's own. Nothing in the
	 * database is written (the fold is staged in a temporary table of this connection,
	 * synchronously, and dropped).
	 */
	private queryActivePlan(
		collection: string,
		options?: CollectionQueryOptions,
	): MaterializedRecord[] {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)
		const schema = this.schema as SchemaDefinition
		const collectionDef = schema.collections[collection] as NonNullable<
			SchemaDefinition['collections'][string]
		>
		for (const key of Object.keys(options?.where ?? {})) {
			validateFieldName(collection, key, schema)
		}
		if (options?.orderBy) validateFieldName(collection, options.orderBy, schema)
		return this.withActivePlanSource(collection, options?.where, (source) =>
			this.db.all<Record<string, unknown>>(this.buildSelectQuery(collection, options, source)),
		).map((row) => this.deserializeRow(row, collectionDef))
	}

	/** `countCollection` as {@link queryActivePlan} counts. */
	private countActivePlan(collection: string, where?: Record<string, unknown>): number {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)
		const schema = this.schema as SchemaDefinition
		for (const key of Object.keys(where ?? {})) {
			validateFieldName(collection, key, schema)
		}
		const whereClause = this.buildWhereClause(where ?? {}, false, schema.collections[collection])
		const rows = this.withActivePlanSource(collection, where, (source) =>
			this.db.all<{ cnt: number }>(sql`SELECT COUNT(*) as cnt FROM ${source} WHERE ${whereClause}`),
		)
		return rows[0]?.cnt ?? 0
	}

	/**
	 * Run `read` over the collection as this process's fold plan defines it: the table
	 * itself when none of its records (of `where.id`, when the filter names one) was
	 * folded with another plan, else the table with those records' rows replaced by
	 * their fold with this plan, staged in a temporary table. Synchronous from staging to
	 * drop, so nothing else on this connection runs in between.
	 */
	private withActivePlanSource<T>(
		collection: string,
		where: Record<string, unknown> | undefined,
		read: (source: SQL) => T,
	): T {
		const table = sql.raw(quoteIdent(collection))
		const collectionDef = this.schema?.collections[collection]
		const active = activeStampsOf(this.planStamps(), collection)
		const onlyId = where && typeof where.id === 'string' ? where.id : null
		const outdated = this.db
			.all<{ record_id: string }>(
				sql`SELECT record_id FROM kora_fold_state
					WHERE collection = ${collection}
						AND ${outdatedPlanCondition(sql`plan`, active)}
						${onlyId === null ? sql.raw('') : sql`AND record_id = ${onlyId}`}`,
			)
			.map((row) => row.record_id)
		if (outdated.length === 0 || !collectionDef) return read(table)
		const stagedName = '_kora_active_plan'
		const staged = quoteIdent(stagedName)
		this.db.run(sql.raw(`DROP TABLE IF EXISTS temp.${staged}`))
		this.db.run(
			sql.raw(
				`CREATE TEMP TABLE ${staged} AS SELECT * FROM main.${quoteIdent(collection)} WHERE 0`,
			),
		)
		try {
			this.db.run(
				sql.raw(`CREATE UNIQUE INDEX temp.${quoteIdent(`${stagedName}_id`)} ON ${staged} (id)`),
			)
			const fieldNames = Object.keys(collectionDef.fields)
			for (const recordId of outdated) {
				const state = this.readFoldState(this.db, collection, recordId)
				const row = state ? projectFoldState(state, this.foldOptions) : null
				// A record this plan folds to nothing has no row (as readAuthorizationRow reads it).
				if (!row) continue
				this.upsertMaterializedRecord(
					this.db,
					stagedName,
					recordId,
					row.values,
					fieldNames,
					collectionDef,
					row.createdAt,
					row.updatedAt,
					row.deleted,
				)
			}
			// The rows on disk of exactly the records staged (or folded to nothing), whatever
			// another process re-folds meanwhile.
			return read(sql`(SELECT * FROM main.${table} c
				WHERE c.id NOT IN (SELECT value FROM json_each(${JSON.stringify(outdated)}))
				UNION ALL SELECT * FROM temp.${sql.raw(staged)}) AS ${table}`)
		} finally {
			this.db.run(sql.raw(`DROP TABLE IF EXISTS temp.${staged}`))
		}
	}

	/** Changes when another connection commits to the database file (not this one). */
	private dataVersion(db: BetterSQLite3Database): number {
		const row = db.all<{ data_version: number }>(sql`PRAGMA data_version`)[0]
		return Number(row?.data_version ?? 0)
	}

	/**
	 * Commit a transaction's operations in one SQLite write transaction: all or none.
	 * Null (nothing written) when another connection committed since `version`.
	 */
	private commitTransaction(
		ops: readonly Operation[],
		version: number,
		staged: readonly StagedBlobOwner[],
	): StoreTransactionResult | null {
		const now = Date.now()
		let attempted: Operation | null = null
		const applied: Operation[] = []
		try {
			// IMMEDIATE: the write lock is taken before the check, so no other connection
			// commits between the check and these writes.
			const fresh = this.db.transaction(
				(tx) => {
					if (this.dataVersion(tx) !== version) return false
					for (const change of staged) {
						tx.run(
							change.kind === 'claim'
								? sql`INSERT OR IGNORE INTO blob_owners (hash, owner, created_at)
									SELECT ${change.hash}, ${change.owner}, ${now}
									WHERE NOT EXISTS (SELECT 1 FROM blob_owners WHERE hash = ${change.hash})`
								: sql`INSERT OR IGNORE INTO blob_owners (hash, owner, created_at) VALUES (${change.hash}, ${change.owner}, ${now})`,
						)
					}
					for (const op of ops) {
						attempted = op
						if (this.applyOpInTx(tx, op, now, undefined, () => {}) === 'applied') applied.push(op)
					}
					return true
				},
				{ behavior: 'immediate' },
			)
			if (!fresh) return null
		} catch (error) {
			throw attempted ? sqliteUnstorableValueOr(error, attempted) : error
		}
		return { committed: true, applied }
	}

	private async applyRemoteOperationNow(
		op: Operation,
		options?: ApplyRemoteOptions,
	): Promise<ApplyResult> {
		const now = Date.now()

		let sequenceDecision: SequenceHolderVerdict = { verdict: 'free' }
		// Use a transaction for atomicity: insert op + update version vector + materialize
		let result: 'applied' | 'duplicate'
		try {
			result = this.applyInTransaction(op, now, options, (decision) => {
				sequenceDecision = decision
			})
		} catch (error) {
			throw sqliteUnstorableValueOr(error, op)
		}

		if (result === 'applied') {
			reportLegacyPair(op, sequenceDecision, options)
		}
		return result
	}

	private applyInTransaction(
		op: Operation,
		now: number,
		options: ApplyRemoteOptions | undefined,
		onSequenceDecision: (decision: SequenceHolderVerdict) => void,
	): 'applied' | 'duplicate' {
		// Immediate: the write lock is taken first, so the index state read before the write
		// is judged cannot change (another process's rebuild) before it commits.
		return this.db.transaction((tx) => this.applyOpInTx(tx, op, now, options, onSequenceDecision), {
			behavior: 'immediate',
		})
	}

	/** Store one operation inside the caller's transaction (see {@link applyInTransaction}). */
	private applyOpInTx(
		tx: BetterSQLite3Database,
		op: Operation,
		now: number,
		options: ApplyRemoteOptions | undefined,
		onSequenceDecision: (decision: SequenceHolderVerdict) => void,
	): 'applied' | 'duplicate' {
		{
			// Content-addressed dedup: check before assigning a delivery sequence so a
			// duplicate never burns one (keeps the sequence gap-free on this store).
			const existing = tx.all<{ id: string }>(
				sql`SELECT id FROM operations WHERE id = ${op.id} LIMIT 1`,
			)
			if (existing.length > 0) {
				return 'duplicate' as const
			}
			// A different operation under the same (node, sequence) is refused (W3 step 4)
			// when it was stored under enforcement and the writer reserves its sequences;
			// a legacy holder (stored before the epoch) or a legacy writer (RT-37) is
			// accepted, as beta.12 did. Inside the write transaction so no concurrent
			// writer can slip one in.
			const holders = tx.all<{ id: string; delivery_seq: number | null }>(
				sql`SELECT id, delivery_seq FROM operations WHERE node_id = ${op.nodeId} AND sequence_number = ${op.sequenceNumber}`,
			)
			const decision = judgeSequenceHolders(
				op,
				holders.map((row) => ({ id: row.id, deliverySequence: Number(row.delivery_seq ?? 0) })),
				this.sequenceEpoch,
				{ legacySequenceWriter: options?.legacySequenceWriter === true },
			)
			if (decision.verdict === 'conflict') {
				throw new SequenceConflictError(op, decision.holderId)
			}
			onSequenceDecision(decision)

			// Authorization re-check inside the write transaction: better-sqlite3 runs
			// it synchronously under SQLite's single writer lock, so the row it sees is
			// the row this write commits against. Throwing rolls the transaction back.
			if (options?.authorize) {
				// Another process sharing the file may have started (or finished) a rebuild:
				// what it committed is seen before this write is judged.
				this.refreshAccessIndexView(tx)
				const decision = options.authorize(
					this.readAuthorizationRow(tx, op.collection, op.recordId),
					{
						...(options.previewResult ? { resulting: this.foldPreview(tx, op) } : {}),
						...(options.liveGroupsOf
							? {
									liveGroups: this.readLiveGroups(
										tx,
										options.liveGroupsOf,
										options.liveGroupsSince,
									),
								}
							: {}),
						memberships: options.membershipsFor
							? this.readIntervals(
									tx,
									sql`SELECT user_id, group_key, source, record_id, role, expires_at, joined_seq, role_seq, left_seq
									FROM _kora_access_memberships WHERE user_id = ${options.membershipsFor} ORDER BY id`,
								)
							: [],
					},
				)
				if (!decision.allowed) {
					throw new UplinkAuthorizationError(decision.code, decision.message, {
						operationId: op.id,
						collection: op.collection,
						recordId: op.recordId,
					})
				}
			}

			const materialized = this.schema?.collections[op.collection] !== undefined
			const pre = materialized ? this.readScopeValues(tx, op.collection, op.recordId, false) : null
			// A group record's state before the write: its members change only on a deletion
			// or a revival.
			const groupBefore = writeAffectsGroupMembers(this.schema?.access, op.collection)
				? groupRecordState(this.readIndexedRecord(tx, op.collection, op.recordId))
				: null

			const deliverySeq = this.nextDeliverySeq(tx)
			const row = this.serializeOperation(op, now, deliverySeq, decision.verdict === 'free')
			tx.insert(operations).values(row).run()
			// A legacy pair: index its sequence so version-vector clients get both (RT-48).
			if (decision.verdict === 'legacy') {
				tx.run(
					sql`INSERT OR IGNORE INTO sequence_pairs (node_id, sequence_number) VALUES (${op.nodeId}, ${op.sequenceNumber})`,
				)
			}

			// Advance version vector: upsert with MAX to ensure monotonic progress
			tx.insert(syncState)
				.values({
					nodeId: op.nodeId,
					maxSequenceNumber: op.sequenceNumber,
					lastSeenAt: now,
				})
				.onConflictDoUpdate({
					target: syncState.nodeId,
					set: {
						maxSequenceNumber: sql`MAX(${syncState.maxSequenceNumber}, ${op.sequenceNumber})`,
						lastSeenAt: sql`${now}`,
					},
				})
				.run()

			// Dual-write: update materialized collection table if schema is set
			if (materialized) {
				const liveViews = this.mergeIntoRecord(tx, op, deliverySeq)
				// The record's scope values around this write, from the store's own rows.
				const snapshot = this.readScopeSnapshotAfter(tx, op.collection, op.recordId, pre)
				tx.run(
					sql`UPDATE operations SET scope_snapshot = ${JSON.stringify(snapshot)} WHERE id = ${op.id}`,
				)
				// The index rows commit with the operation and its snapshot, never apart.
				this.writeDeliveryRows(tx, op.collection, deliverySeq, snapshot, { recordId: op.recordId })
				this.maintainRecordLiveViews(tx, op, deliverySeq, snapshot, liveViews)
				// The membership index moves in the same transaction as the write.
				if (feedsMembershipIndex(this.schema?.access, op.collection)) {
					this.reconcileRecordMemberships(tx, op.collection, op.recordId, deliverySeq, groupBefore)
				}
			}

			// A collection outside the schema has no snapshot: filed under its unknown key.
			if (!materialized) this.writeDeliveryRows(tx, op.collection, deliverySeq, null)
			this.advanceDeliveryThrough(tx, deliverySeq)

			return 'applied' as const
		}
	}

	async getOperationRange(nodeId: string, fromSeq: number, toSeq: number): Promise<Operation[]> {
		return this.track(async () => {
			const rows = this.db
				.select()
				.from(operations)
				.where(
					and(eq(operations.nodeId, nodeId), between(operations.sequenceNumber, fromSeq, toSeq)),
				)
				.orderBy(asc(operations.sequenceNumber))
				.all()

			return rows.map((row) => this.deserializeOperation(row))
		})
	}

	async getOperationCount(): Promise<number> {
		return this.track(async () => {
			const result = this.db.select({ value: count() }).from(operations).all()
			return result[0]?.value ?? 0
		})
	}

	async recordDeviceActivity(activity: DeviceActivity): Promise<void> {
		return this.track(async () => {
			this.db.run(sql`
				INSERT INTO kora_device_activity (node_id, first_seen_at, last_seen_at, protocol_version, delivery_watermark)
				VALUES (${activity.nodeId}, ${activity.seenAt}, ${activity.seenAt}, ${activity.protocolVersion}, ${activity.deliveryWatermark})
				ON CONFLICT (node_id) DO UPDATE SET
					last_seen_at = MAX(kora_device_activity.last_seen_at, excluded.last_seen_at),
					protocol_version = COALESCE(excluded.protocol_version, kora_device_activity.protocol_version),
					delivery_watermark = COALESCE(excluded.delivery_watermark, kora_device_activity.delivery_watermark)
			`)
		})
	}

	async recordDeviceHealth(health: DeviceHealth): Promise<void> {
		await this.track(async () => {
			this.db.run(sql`
				INSERT INTO kora_device_activity (node_id, first_seen_at, last_seen_at, health_at, apply_blocked, blocked_code, quarantined, pending_operations, held_operations, storage_degraded)
				VALUES (${health.nodeId}, ${health.reportedAt}, ${health.reportedAt}, ${health.reportedAt}, ${health.applyBlocked ? 1 : 0}, ${health.blockedCode}, ${health.quarantined}, ${health.pendingOperations}, ${health.heldOperations}, ${health.storageDegraded ? 1 : 0})
				ON CONFLICT (node_id) DO UPDATE SET
					last_seen_at = MAX(kora_device_activity.last_seen_at, excluded.last_seen_at),
					health_at = excluded.health_at,
					apply_blocked = excluded.apply_blocked,
					blocked_code = excluded.blocked_code,
					quarantined = excluded.quarantined,
					pending_operations = excluded.pending_operations,
					held_operations = excluded.held_operations,
					storage_degraded = excluded.storage_degraded
			`)
		})
	}

	async getStoreInsights(now: number): Promise<StoreInsights> {
		const latest = await this.getMaxDeliverySequence()
		return this.track(async () =>
			readStoreInsights(
				async (text) => this.db.all<Record<string, unknown>>(sql.raw(text)),
				now,
				latest,
			),
		)
	}

	async getMaxDeliverySequence(): Promise<number> {
		return this.track(async () => {
			// A sequence an access-index reconcile reserved (no operation) is delivered too.
			const rows = this.db.all<{ m: number | null }>(
				sql`SELECT MAX(
					COALESCE((SELECT MAX(delivery_seq) FROM operations), 0),
					COALESCE((SELECT CAST(value AS INTEGER) FROM kora_server_meta WHERE key = ${ACCESS_FRONTIER_KEY}), 0)
				) AS m`,
			)
			return Number(rows[0]?.m ?? 0)
		})
	}

	async getDeliveryAnchor(throughDeliverySequence: number): Promise<string | null> {
		return this.track(async () => {
			const rows = this.db.all<{ id: string }>(
				sql`SELECT id FROM operations WHERE delivery_seq <= ${throughDeliverySequence} ORDER BY delivery_seq DESC LIMIT 1`,
			)
			return rows[0]?.id ?? null
		})
	}

	async getOperationsAfterDelivery(
		afterDeliverySequence: number,
		limit: number,
	): Promise<DeliveredOperation[]> {
		return this.track(async () => {
			const rows = this.db
				.select()
				.from(operations)
				.where(gt(operations.deliverySeq, afterDeliverySequence))
				.orderBy(asc(operations.deliverySeq))
				.limit(limit)
				.all()
			return rows.map((row) => ({
				operation: this.deserializeOperation(row),
				deliverySequence: row.deliverySeq ?? 0,
				scopeSnapshot: parseScopeSnapshot(row.scopeSnapshot),
			}))
		})
	}

	getDeliveryPartitionPlan(): DeliveryPartitionPlan | null {
		return this.deliveryPlan
	}

	async getOperationsAfterDeliveryIn(
		sources: DeliverySources,
		afterDeliverySequence: number,
		limit: number,
	): Promise<DeliveryIndexRead> {
		const state = await this.getDeliveryPartitionState()
		// Superset invariant: an index that is not the stored plan's, or too wide a read, is
		// never trusted; the caller falls back to the global scan.
		if (!state.usable || deliverySourceCount(sources) > MAX_DELIVERY_SOURCES) {
			return { operations: [], complete: false, coveredThrough: afterDeliverySequence }
		}
		// Read before the queries: everything at or below it was indexed when they run.
		const through = state.through
		const coveredThrough = Math.max(afterDeliverySequence, through)
		if (limit <= 0 || through <= afterDeliverySequence) {
			return { operations: [], complete: true, coveredThrough }
		}
		return this.track(async () => {
			// One bounded query per source, merged here: SQLite has no LATERAL, and each
			// query is a seek on the covering index (partition_key, delivery_seq).
			const lists: number[][] = []
			const seqs = (query: SQL): number[] =>
				this.db.all<{ seq: number }>(query).map((row) => Number(row.seq))
			for (const key of sources.partitionKeys) {
				lists.push(
					seqs(
						sql`SELECT delivery_seq AS seq FROM kora_delivery_partitions WHERE partition_key = ${key} AND delivery_seq > ${afterDeliverySequence} AND delivery_seq <= ${through} ORDER BY delivery_seq LIMIT ${limit}`,
					),
				)
			}
			for (const collection of sources.collections) {
				lists.push(
					seqs(
						sql`SELECT delivery_seq AS seq FROM operations WHERE collection = ${collection} AND delivery_seq > ${afterDeliverySequence} AND delivery_seq <= ${through} ORDER BY delivery_seq LIMIT ${limit}`,
					),
				)
			}
			for (const nodeId of sources.nodeIds) {
				lists.push(
					seqs(
						sql`SELECT delivery_seq AS seq FROM operations WHERE node_id = ${nodeId} AND delivery_seq > ${afterDeliverySequence} AND delivery_seq <= ${through} ORDER BY delivery_seq LIMIT ${limit}`,
					),
				)
			}
			// Another instance can reset the index (a plan change, a restore) between the state
			// read and the probes: the probes would then have read a table that was being
			// emptied while the result claims it covers `through`. Read the state again: a
			// changed plan or a frontier that moved back means the read cannot be trusted.
			const after = await this.getDeliveryPartitionState()
			if (
				!after.usable ||
				after.fingerprint !== state.fingerprint ||
				after.epoch !== state.epoch ||
				after.through < through
			) {
				return { operations: [], complete: false, coveredThrough: afterDeliverySequence }
			}
			const wanted = mergeSequences(lists, limit)
			const operationsOut: DeliveredOperation[] = []
			for (let i = 0; i < wanted.length; i += 500) {
				const rows = this.db
					.select()
					.from(operations)
					.where(inArray(operations.deliverySeq, wanted.slice(i, i + 500)))
					.orderBy(asc(operations.deliverySeq))
					.all()
				for (const row of rows) {
					operationsOut.push({
						operation: this.deserializeOperation(row),
						deliverySequence: row.deliverySeq ?? 0,
						scopeSnapshot: parseScopeSnapshot(row.scopeSnapshot),
					})
				}
			}
			return { operations: operationsOut, complete: true, coveredThrough }
		})
	}

	async getOperationScopeSnapshots(
		operationIds: string[],
	): Promise<Map<string, OperationScopeSnapshot>> {
		return this.track(async () => {
			const result = new Map<string, OperationScopeSnapshot>()
			for (let i = 0; i < operationIds.length; i += 500) {
				const ids = operationIds.slice(i, i + 500)
				if (ids.length === 0) continue
				const rows = this.db.all<{ id: string; scope_snapshot: string | null }>(
					sql`SELECT id, scope_snapshot FROM operations WHERE id IN (${sql.join(
						ids.map((id) => sql`${id}`),
						sql.raw(', '),
					)})`,
				)
				for (const row of rows) {
					const snapshot = parseScopeSnapshot(row.scope_snapshot)
					if (snapshot) result.set(row.id, snapshot)
				}
			}
			return result
		})
	}

	async getRecordLatestTimestamp(
		collection: string,
		recordId: string,
	): Promise<HLCTimestamp | null> {
		return this.track(async () => {
			const rows = this.db.all<{ wall_time: number; logical: number; timestamp_node_id: string }>(
				sql`SELECT wall_time, logical, timestamp_node_id FROM operations
					WHERE collection = ${collection} AND record_id = ${recordId}
					ORDER BY wall_time DESC, logical DESC, timestamp_node_id DESC LIMIT 1`,
			)
			const row = rows[0]
			return row
				? {
						wallTime: Number(row.wall_time),
						logical: Number(row.logical),
						nodeId: row.timestamp_node_id,
					}
				: null
		})
	}

	async getNewestTimestamp(receivedAfter: number): Promise<HLCTimestamp | null> {
		return this.track(async () => {
			const row = this.db.all<{ wall_time: number; logical: number; timestamp_node_id: string }>(
				sql`SELECT wall_time, logical, timestamp_node_id FROM operations
					WHERE received_at > ${receivedAfter} ORDER BY wall_time DESC, logical DESC, timestamp_node_id DESC LIMIT 1`,
			)[0]
			return row
				? {
						wallTime: Number(row.wall_time),
						logical: Number(row.logical),
						nodeId: row.timestamp_node_id,
					}
				: null
		})
	}

	async getRecordFieldVersions(
		collection: string,
		recordId: string,
	): Promise<RecordFieldVersions | null> {
		return this.track(async () => {
			return foldFieldVersions(this.readFoldState(this.db, collection, recordId))
		})
	}

	async getRecordFoldState(collection: string, recordId: string): Promise<FoldState | null> {
		return this.track(async () => {
			return this.readFoldState(this.db, collection, recordId)
		})
	}

	async getRecordFoldStates(
		collection: string,
		recordIds: readonly string[],
	): Promise<Map<string, FoldState>> {
		return this.track(async () => {
			// SQLite runs in this process: a read per record costs no round trip.
			const states = new Map<string, FoldState>()
			for (const recordId of recordIds) {
				const state = this.readFoldState(this.db, collection, recordId)
				if (state) states.set(recordId, state)
			}
			return states
		})
	}

	async registerLiveViewFields(collection: string, fields: readonly string[]): Promise<void> {
		return this.track(async () => {
			const schema = this.schema
			if (!schema?.collections[collection]) return
			// Only scalar fields of the schema can be tracked (the caller passes fields the
			// server's own scopes read; anything else is dropped, never stored).
			const scalar = scopeFieldNames(schema, collection)
			const valid = normalizeFields(fields.filter((field) => scalar.has(field)))
			if (valid.length === 0) return
			// Already registered (as this instance last read it): nothing to write.
			if (liveViewFieldsCover(this.liveViewFields.get(collection) ?? [], valid)) return
			let changed = false
			this.db.transaction(
				(tx) => {
					const key = `${LIVE_VIEW_FIELDS_KEY_PREFIX}${collection}`
					const current = parseLiveViewFields(
						tx.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
							?.value,
					).filter((field) => scalar.has(field))
					const merged = normalizeFields([...current, ...valid])
					if (merged.length > MAX_LIVE_VIEW_FIELDS) return
					if (liveViewFieldsKey(merged) === liveViewFieldsKey(current)) return
					tx.run(
						sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${key}, ${JSON.stringify(merged)})`,
					)
					changed = true
				},
				{ behavior: 'immediate' },
			)
			this.refreshLiveViewFields(true)
			if (changed) this.kickLiveViewBackfill()
		})
	}

	async getRecordLiveViews(
		collection: string,
		recordIds: readonly string[],
	): Promise<Map<string, RecordLiveViewsState>> {
		return this.track(async () => {
			const result = new Map<string, RecordLiveViewsState>()
			for (let i = 0; i < recordIds.length; i += 500) {
				const ids = recordIds.slice(i, i + 500)
				if (ids.length === 0) continue
				const list = sql.join(
					ids.map((id) => sql`${id}`),
					sql.raw(', '),
				)
				const rows = this.db.all<{
					record_id: string
					views: string
					lv_through: string | null
					covered_op_id: string | null
					covered_seq: number | null
					plan: string | null
				}>(
					sql`SELECT v.record_id, v.views, f.lv_through, f.covered_op_id, f.covered_seq, f.plan
						FROM kora_record_live_views v
						LEFT JOIN kora_fold_state f ON f.collection = v.collection AND f.record_id = v.record_id
						WHERE v.collection = ${collection} AND v.record_id IN (${list})`,
				)
				if (rows.length === 0) continue
				const stamps = this.planStamps()
				// Read only when an instance on another plan folded a record (a rolling deploy).
				const recorded = rows.every((row) => isActivePlanStamp(stamps, collection, row.plan))
					? undefined
					: this.readRecordedPlans()
				const latest = this.latestRecordOperations(this.db, collection, ids)
				for (const row of rows) {
					const views = parseLiveViews(row.views)
					if (!views) continue
					const newest = latest.get(row.record_id)
					result.set(row.record_id, {
						views,
						// A summary built by other rules counts only when those are the recorded ones
						// (a newer instance's): an older instance's would lose this one's deletes.
						current:
							(isActivePlanStamp(stamps, collection, row.plan) ||
								isRecordedPlanStamp(collection, row.plan ?? '', recorded)) &&
							liveViewsAccountFor(
								row.lv_through,
								row.covered_op_id,
								newest?.id,
								row.covered_seq,
								newest?.seq ?? null,
							),
						coveredSeq: newest?.seq ?? 0,
					})
				}
			}
			return result
		})
	}

	/** The fold plans the database records per collection, as stored. */
	private readRecordedPlans(): string | undefined {
		return this.db.all<{ value: string }>(
			sql`SELECT value FROM kora_server_meta WHERE key = ${FOLD_PLAN_FINGERPRINTS_KEY}`,
		)[0]?.value
	}

	requestLiveViewRebuild(collection: string, recordId: string): void {
		if (this.closed || this.liveViewRebuilds.size >= MAX_PENDING_LIVE_VIEW_REBUILDS) return
		this.liveViewRebuilds.add(JSON.stringify([collection, recordId]))
		this.kickLiveViewBackfill()
	}

	async whenLiveViewsIdle(): Promise<void> {
		while (this.liveViewBackfill) await this.liveViewBackfill
	}

	/** Decided deletion starts shared by every session (see TombstoneStartCache). */
	private readonly tombstoneStarts = new TombstoneStartCache()

	async getTombstoneStart(
		collection: string,
		recordId: string,
		operationId: string,
	): Promise<number | null> {
		return this.track(async () => {
			const schema = this.schema
			const at = this.db.all<{ delivery_seq: number | null }>(
				sql`SELECT delivery_seq FROM operations WHERE id = ${operationId}`,
			)[0]?.delivery_seq
			if (!schema || at === undefined || at === null) return null
			const before = Number(at)
			return this.tombstoneStarts.resolve(
				TombstoneStartCache.key(
					collection,
					recordId,
					operationId,
					before,
					this.readLiveViewEpoch(this.db),
				),
				() =>
					resolveTombstoneStart(
						schema,
						collection,
						recordId,
						this.foldOptions,
						async (limit) =>
							this.db
								.all<{ delivery_seq: number; scope_snapshot: string | null }>(
									sql`SELECT delivery_seq, scope_snapshot FROM operations
								WHERE collection = ${collection} AND record_id = ${recordId} AND delivery_seq < ${before}
								ORDER BY delivery_seq DESC LIMIT ${limit}`,
								)
								.map((row) => ({
									seq: Number(row.delivery_seq),
									deleted: parseScopeSnapshot(row.scope_snapshot)?.deleted,
								})),
						async (afterSeq, limit) =>
							this.db
								.select()
								.from(operations)
								.where(
									and(
										eq(operations.collection, collection),
										eq(operations.recordId, recordId),
										gt(operations.deliverySeq, afterSeq),
										lt(operations.deliverySeq, before),
									),
								)
								.orderBy(asc(operations.deliverySeq))
								.limit(limit)
								.all()
								.map((row) => ({
									operation: this.deserializeOperation(row),
									deliverySequence: row.deliverySeq ?? 0,
									scopeSnapshot: parseScopeSnapshot(row.scopeSnapshot),
								})),
					),
			)
		})
	}

	/** The live-view epoch (bumped by a replace-mode restore and a snapshot wipe). */
	private readLiveViewEpoch(txOrDb: BetterSQLite3Database): string {
		return (
			txOrDb.all<{ value: string }>(
				sql`SELECT value FROM kora_server_meta WHERE key = ${LIVE_VIEW_EPOCH_KEY}`,
			)[0]?.value ?? '0'
		)
	}

	/** Bump the live-view epoch: no rebuild that started before it may write a summary. */
	private bumpLiveViewEpoch(tx: BetterSQLite3Database): void {
		tx.run(
			sql`INSERT INTO kora_server_meta (key, value) VALUES (${LIVE_VIEW_EPOCH_KEY}, '1')
				ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
		)
	}

	/** The newest operation (delivery sequence and id) of each record. */
	private latestRecordOperations(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordIds: readonly string[],
	): Map<string, { seq: number; id: string }> {
		const latest = new Map<string, { seq: number; id: string }>()
		if (recordIds.length === 0) return latest
		const list = sql.join(
			recordIds.map((id) => sql`${id}`),
			sql.raw(', '),
		)
		const rows = txOrDb.all<{ record_id: string; id: string; delivery_seq: number }>(
			sql`SELECT o.record_id, o.id, o.delivery_seq FROM operations o
				WHERE o.collection = ${collection} AND o.record_id IN (${list})
				AND o.delivery_seq = (SELECT MAX(i.delivery_seq) FROM operations i
					WHERE i.collection = o.collection AND i.record_id = o.record_id)`,
		)
		for (const row of rows) latest.set(row.record_id, { seq: row.delivery_seq, id: row.id })
		return latest
	}

	/** Re-read the registered live-view fields (at most every few seconds unless forced). */
	private refreshLiveViewFields(force = false, txOrDb: BetterSQLite3Database = this.db): void {
		const now = Date.now()
		if (!force && now - this.liveViewFieldsReadAt < LIVE_VIEW_FIELDS_TTL_MS) return
		this.liveViewFieldsReadAt = now
		const rows = txOrDb.all<{ key: string; value: string }>(
			sql`SELECT key, value FROM kora_server_meta WHERE key LIKE ${`${LIVE_VIEW_FIELDS_KEY_PREFIX}%`}`,
		)
		const fields = new Map<string, string[]>()
		for (const row of rows) {
			const parsed = parseLiveViewFields(row.value)
			if (parsed.length > 0) fields.set(row.key.slice(LIVE_VIEW_FIELDS_KEY_PREFIX.length), parsed)
		}
		this.liveViewFields = fields
	}

	/**
	 * Maintain a record's live-view summary with a just-applied operation, in its
	 * transaction, as {@link liveViewTrackingFor} decided while folding it. Only a write
	 * that changes the summary (see {@link liveViewChangeNeeded}) reads and writes its row.
	 */
	private maintainRecordLiveViews(
		tx: BetterSQLite3Database,
		op: Operation,
		seq: number,
		snapshot: OperationScopeSnapshot,
		write: LiveViewWrite,
	): void {
		if (write.stale) this.requestLiveViewRebuild(op.collection, op.recordId)
		const tracking = write.tracking
		if (!tracking || !liveViewChangeNeeded(tracking, op, snapshot)) return
		let views: RecordLiveViews | null = tracking.created ? emptyLiveViews(tracking.fields) : null
		if (!views) {
			views = parseLiveViews(
				tx.all<{ views: string }>(
					sql`SELECT views FROM kora_record_live_views WHERE collection = ${op.collection} AND record_id = ${op.recordId}`,
				)[0]?.views,
			)
		}
		// An overflowed summary proves nothing any more; only its newest delete is kept.
		if (views?.overflow && op.type !== 'delete') return
		if (!views) {
			// Tracked, but its summary is gone (removed with a re-fold): unknown until rebuilt.
			tx.run(
				sql`UPDATE kora_fold_state SET lv_through = NULL WHERE collection = ${op.collection} AND record_id = ${op.recordId}`,
			)
			this.requestLiveViewRebuild(op.collection, op.recordId)
			return
		}
		const next = advanceLiveViews(views, {
			seq,
			op,
			live: snapshot.post !== null && snapshot.deleted === false,
			values: snapshot.post,
		})
		tx.run(
			sql`INSERT OR REPLACE INTO kora_record_live_views (collection, record_id, views) VALUES (${op.collection}, ${op.recordId}, ${serializeLiveViews(next)})`,
		)
	}

	/** Start the background backfill, or have the running one make another pass. */
	private kickLiveViewBackfill(): void {
		if (this.closed) return
		if (this.liveViewBackfill) {
			this.liveViewBackfillAgain = true
			return
		}
		// Started after a short delay, so a burst of handshakes and writes (a start, a
		// deploy) is not competing with it.
		let failed = false
		const wait = cancellableDelay(LIVE_VIEW_BACKFILL_DELAY_MS)
		this.cancelLiveViewDelay = wait.cancel
		this.liveViewBackfill = wait.promise
			// close() ends the wait early; a closed store starts no pass.
			.then(() => (this.closed ? undefined : this.runLiveViewBackfill()))
			.catch((error: unknown) => {
				failed = true
				console.warn(
					`[kora] live-view backfill stopped; it resumes at the next start: ${error instanceof Error ? error.message : String(error)}`,
				)
			})
			.finally(() => {
				this.liveViewBackfill = null
				this.cancelLiveViewDelay = null
				// A rebuild asked for after the pass's last check (its kick saw this pass
				// still running) is not left waiting for the next unrelated kick.
				if (!failed && this.liveViewRebuilds.size > 0) this.kickLiveViewBackfill()
			})
	}

	/**
	 * Build live-view summaries (and fill snapshots' tombstone state) in the background:
	 * requested records first, then each registered collection from a persisted cursor
	 * (resumable). Work is time-boxed: records are read and replayed in pages between
	 * yields to the event loop, and every write transaction is short (a guarded summary
	 * write, or a page of snapshot updates), so a write never waits long on it.
	 */
	private async runLiveViewBackfill(): Promise<void> {
		for (;;) {
			this.liveViewBackfillAgain = false
			let worked = false
			while (!this.closed && this.liveViewRebuilds.size > 0) {
				const batch = [...this.liveViewRebuilds].slice(0, LIVE_VIEW_BACKFILL_BATCH)
				for (const key of batch) {
					if (this.closed) return
					// Dropped as it is taken up, not before the batch: a failure here leaves
					// the rest of the batch requested for the next pass.
					this.liveViewRebuilds.delete(key)
					const [collection, recordId] = JSON.parse(key) as [string, string]
					await this.rebuildRecordLiveViews(collection, recordId, true)
					await yieldToEventLoop()
				}
				worked = true
			}
			this.refreshLiveViewFields(true)
			for (const [collection, fields] of this.liveViewFields) {
				if (this.closed) return
				if (!this.schema?.collections[collection]) continue
				const fieldsKey = liveViewFieldsKey(fields)
				const cursorKey = `${LIVE_VIEW_CURSOR_KEY_PREFIX}${collection}`
				for (;;) {
					if (this.closed) return
					// Taken before the cursor and the page are read: whatever invalidates the
					// summaries (restore, snapshot wipe, fold-plan change) bumps it, and the
					// cursor below is only written if it still matches.
					const epoch = this.readLiveViewEpoch(this.db)
					// A newer instance re-planned the collection: its summaries are that one's to
					// build, and finishing this pass would tell it they are built. (A plan recorded
					// after this read has bumped the epoch.)
					if (isPlannedByAnother(this.planStamps(), collection, this.readRecordedPlans())) break
					const cursor = parseLiveViewCursor(
						this.db.all<{ value: string }>(
							sql`SELECT value FROM kora_server_meta WHERE key = ${cursorKey}`,
						)[0]?.value,
					)
					if (cursor?.fields === fieldsKey && cursor.after === null) break
					const after = cursor?.fields === fieldsKey ? cursor.after : ''
					const ids = this.db
						.all<{ id: string }>(
							sql`SELECT id FROM ${sql.raw(quoteIdent(collection))} WHERE id > ${after ?? ''} ORDER BY id LIMIT ${LIVE_VIEW_BACKFILL_BATCH}`,
						)
						.map((row) => row.id)
					for (const id of ids) {
						if (this.closed) return
						await this.rebuildRecordLiveViews(collection, id, false)
						await yieldToEventLoop()
					}
					const next = ids.length < LIVE_VIEW_BACKFILL_BATCH ? null : (ids[ids.length - 1] ?? null)
					// The pass yielded between records, so an invalidation may have landed: its
					// deleted cursor must not be recreated, and the records it left without
					// summaries must be visited again (the loop restarts from the empty cursor).
					const stored = this.db.transaction((tx) => {
						if (this.readLiveViewEpoch(tx) !== epoch) return false
						tx.run(
							sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${cursorKey}, ${JSON.stringify({ fields: fieldsKey, after: next })})`,
						)
						return true
					})
					worked = true
					if (!stored) continue
					await yieldToEventLoop()
				}
			}
			if (this.closed) return
			// A record asked for meanwhile is always rebuilt; another pass over the
			// collections only when something was kicked and this pass did work.
			if (this.liveViewRebuilds.size > 0) continue
			if (!this.liveViewBackfillAgain || !worked) return
		}
	}

	/**
	 * Rebuild one record's live-view summary from its log and fill the tombstone state of
	 * its snapshots that lack it. The log is read and replayed in pages, outside any write
	 * transaction; the summary is then written, with the fold state's `lv_through`, only
	 * if the record's newest operation is still the last one replayed (else a write came
	 * in between: it stays unknown and is rebuilt again on request). Skipped (left
	 * unknown) for a record whose log the integrity scan quarantined. Unless `force`, a
	 * summary that already accounts for the record over the registered fields is kept.
	 */
	private async rebuildRecordLiveViews(
		collection: string,
		recordId: string,
		force: boolean,
	): Promise<void> {
		const schema = this.schema
		const fields = this.liveViewFields.get(collection)
		if (!schema?.collections[collection] || !fields) return
		if (isQuarantineAffected(this.quarantine, collection, recordId)) return
		const fieldsKey = liveViewFieldsKey(fields)
		if (!force) {
			const tracked = this.db.all<{
				lv_through: string | null
				lv_fields: string | null
				covered_op_id: string
			}>(
				sql`SELECT lv_through, lv_fields, covered_op_id FROM kora_fold_state WHERE collection = ${collection} AND record_id = ${recordId}`,
			)[0]
			const newest = this.latestRecordOperations(this.db, collection, [recordId]).get(recordId)
			if (
				tracked &&
				liveViewFieldsKey(parseLiveViewFields(tracked.lv_fields)) === fieldsKey &&
				liveViewsAccountFor(tracked.lv_through, tracked.covered_op_id, newest?.id) &&
				this.db.all<{ one: number }>(
					sql`SELECT 1 AS one FROM kora_record_live_views WHERE collection = ${collection} AND record_id = ${recordId}`,
				).length > 0
			) {
				return
			}
		}
		const epoch = this.readLiveViewEpoch(this.db)
		const replayer = new RecordHistoryReplayer(
			schema,
			collection,
			recordId,
			this.foldOptions,
			fields,
		)
		const missing: Array<{
			id: string
			stored: OperationScopeSnapshot | null
			raw: string | null
		}> = []
		let lastSeq = 0
		let lastId: string | null = null
		for (;;) {
			const page = this.db
				.select()
				.from(operations)
				.where(
					and(
						eq(operations.collection, collection),
						eq(operations.recordId, recordId),
						gt(operations.deliverySeq, lastSeq),
					),
				)
				.orderBy(asc(operations.deliverySeq))
				.limit(LIVE_VIEW_REPLAY_PAGE)
				.all()
			if (page.length === 0) break
			replayer.push(
				page.map((row) => ({
					operation: this.deserializeOperation(row),
					deliverySequence: row.deliverySeq ?? 0,
				})),
			)
			for (const row of page) {
				const stored = parseScopeSnapshot(row.scopeSnapshot)
				if (stored?.deleted === undefined)
					missing.push({ id: row.id, stored, raw: row.scopeSnapshot })
			}
			const tail = page[page.length - 1]
			lastSeq = tail?.deliverySeq ?? lastSeq
			lastId = tail?.id ?? lastId
			if (page.length < LIVE_VIEW_REPLAY_PAGE) break
			await yieldToEventLoop()
			if (this.closed) return
		}
		if (lastId === null) return
		// Snapshots: a historical fact per operation, filled in short transactions, each
		// only over the value it read.
		for (let i = 0; i < missing.length; i += LIVE_VIEW_REPLAY_PAGE) {
			const page = missing.slice(i, i + LIVE_VIEW_REPLAY_PAGE)
			let voided = false
			this.db.transaction(
				(tx) => {
					// A restore or a snapshot wipe since the log was read: this replay is void.
					if (this.readLiveViewEpoch(tx) !== epoch) {
						voided = true
						return
					}
					for (const entry of page) {
						const replayed = replayer.snapshots.get(entry.id)
						if (!replayed) continue
						const filled = entry.stored
							? {
									...entry.stored,
									...(entry.stored.post ? { deleted: replayed.deleted === true } : {}),
								}
							: replayed
						tx.run(
							sql`UPDATE operations SET scope_snapshot = ${JSON.stringify(filled)} WHERE id = ${entry.id} AND scope_snapshot IS ${entry.raw}`,
						)
					}
				},
				{ behavior: 'immediate' },
			)
			if (voided) return
			await yieldToEventLoop()
		}
		const views = replayer.views
		if (!views) return
		const through = lastId
		this.db.transaction(
			(tx) => {
				// A restore or a snapshot wipe since the log was read: this replay is void.
				if (this.readLiveViewEpoch(tx) !== epoch) return
				// The guard: the fold state still covers exactly the last operation replayed,
				// folded by this instance's rules (the replay is).
				const guarded = tx.run(
					sql`UPDATE kora_fold_state SET lv_through = ${through}, lv_fields = ${fieldsKey}
						WHERE collection = ${collection} AND record_id = ${recordId} AND covered_op_id = ${through}
						AND covered_seq = ${lastSeq} AND ${this.activePlanCondition(collection)}
						AND ${through} = (SELECT id FROM operations WHERE collection = ${collection} AND record_id = ${recordId} ORDER BY delivery_seq DESC LIMIT 1)`,
				)
				if (guarded.changes !== 1) return
				tx.run(
					sql`INSERT OR REPLACE INTO kora_record_live_views (collection, record_id, views) VALUES (${collection}, ${recordId}, ${serializeLiveViews(views)})`,
				)
			},
			{ behavior: 'immediate' },
		)
	}

	async getRecordOperations(collection: string, recordId: string): Promise<Operation[]> {
		return this.track(async () => {
			return this.readRecordOperations(this.db, collection, recordId, 0)
		})
	}

	async previewOperation(op: Operation): Promise<MaterializedRecord | null> {
		return this.track(async () => {
			const row = this.foldPreview(this.db, op)
			if (!row || row.deleted) return null
			return { ...row.values, id: op.recordId }
		})
	}

	/** The record `op` leaves, folded onto the stored state read through `txOrDb`. */
	private foldPreview(txOrDb: BetterSQLite3Database, op: Operation): ResultingRecord | null {
		const schema = this.schema ?? EMPTY_FOLD_SCHEMA
		const current = this.readFoldState(txOrDb, op.collection, op.recordId)
		const merged = mergeIntoFoldState(current, [op], schema, this.foldOptions)
		const state =
			merged === REFOLD_REQUIRED
				? refoldRecord(
						[...this.readRecordOperations(txOrDb, op.collection, op.recordId, 0), op],
						schema,
						this.foldOptions,
					)
				: merged
		// Materialized exactly as the row this write persists (schema defaults included).
		return foldedResult(
			state,
			this.schema?.collections[op.collection]?.fields,
			this.foldOptions,
			storedSqliteFieldValue,
			false,
		)
	}

	async recordBlobOwner(hash: string, owner: string): Promise<void> {
		return this.track(async () => {
			return this.writeGate.run(() => this.recordBlobOwnerNow(hash, owner))
		})
	}

	private async recordBlobOwnerNow(hash: string, owner: string): Promise<void> {
		this.db.run(
			sql`INSERT OR IGNORE INTO blob_owners (hash, owner, created_at) VALUES (${hash}, ${owner}, ${Date.now()})`,
		)
	}

	async getBlobOwners(hashes: string[]): Promise<Map<string, string[]>> {
		return this.track(async () => {
			const result = new Map<string, string[]>(hashes.map((hash) => [hash, []]))
			for (let i = 0; i < hashes.length; i += 500) {
				const slice = hashes.slice(i, i + 500)
				if (slice.length === 0) continue
				const rows = this.db.all<{ hash: string; owner: string }>(
					sql`SELECT hash, owner FROM blob_owners WHERE hash IN (${sql.join(
						slice.map((hash) => sql`${hash}`),
						sql.raw(', '),
					)})`,
				)
				for (const row of rows) result.get(row.hash)?.push(row.owner)
			}
			return result
		})
	}

	async claimBlobIfUnowned(hash: string, owner: string): Promise<boolean> {
		return this.track(async () => {
			// Behind any transaction in progress, which may have staged a claim of the hash.
			return this.writeGate.run(() => this.claimBlobIfUnownedNow(hash, owner))
		})
	}

	private async claimBlobIfUnownedNow(hash: string, owner: string): Promise<boolean> {
		// better-sqlite3 runs both statements synchronously under SQLite's writer lock,
		// so no other claim interleaves (and the file lock covers other processes).
		this.db.run(
			sql`INSERT OR IGNORE INTO blob_owners (hash, owner, created_at)
				SELECT ${hash}, ${owner}, ${Date.now()}
				WHERE NOT EXISTS (SELECT 1 FROM blob_owners WHERE hash = ${hash})`,
		)
		const rows = this.db.all<{ one: number }>(
			sql`SELECT 1 AS one FROM blob_owners WHERE hash = ${hash} AND owner = ${owner} LIMIT 1`,
		)
		return rows.length > 0
	}

	/**
	 * The scope snapshot of a just-applied operation: `pre` as read before it, and the
	 * record's values and tombstone state after it (RT-14; a delete keeps its last values).
	 */
	private readScopeSnapshotAfter(
		tx: BetterSQLite3Database,
		collection: string,
		recordId: string,
		pre: Record<string, unknown> | null,
	): OperationScopeSnapshot {
		const collectionDef = this.schema?.collections[collection]
		const row = collectionDef
			? tx.all<Record<string, unknown>>(
					sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${recordId} LIMIT 1`,
				)[0]
			: undefined
		if (!row || !collectionDef) return { pre, post: null }
		const post = scopeValuesOf(
			this.schema,
			collection,
			recordId,
			this.deserializeRow(row, collectionDef),
		)
		return { pre, post, ...(post ? { deleted: Number(row._deleted) === 1 } : {}) }
	}

	/**
	 * Scope values of a record as stored, for an operation's scope snapshot. With
	 * `includeDeleted` false a soft-deleted row counts as absent (the pre-image of a
	 * write to a deleted record); with true it keeps its last values (a delete's
	 * post-image).
	 */
	private readScopeValues(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
		includeDeleted: boolean,
	): Record<string, unknown> | null {
		const collectionDef = this.schema?.collections[collection]
		if (!collectionDef) return null
		const rows = txOrDb.all<Record<string, unknown>>(
			sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${recordId} LIMIT 1`,
		)
		const row = rows[0]
		if (!row) return null
		if (!includeDeleted && Number(row._deleted) === 1) return null
		return scopeValuesOf(this.schema, collection, recordId, this.deserializeRow(row, collectionDef))
	}

	/**
	 * Rebuild missing scope snapshots from the log (migration from a database written
	 * before snapshots existed), replaying each affected record in commit order.
	 */
	private backfillScopeSnapshots(): void {
		const schema = this.schema
		if (!schema) return
		const pending = this.db.all<{ collection: string; record_id: string }>(
			sql`SELECT DISTINCT collection, record_id FROM operations WHERE scope_snapshot IS NULL`,
		)
		const targets = pending.filter((row) => schema.collections[row.collection] !== undefined)
		if (targets.length === 0) return
		// In bounded transactions, each committing whole records: a long rebuild never
		// holds the write lock throughout, and a restart resumes at the records left.
		const progress = new FoldMigrationProgress('Scope snapshot rebuild')
		progress.setTotal(targets.length)
		for (let i = 0; i < targets.length; i += FOLD_MIGRATION_BATCH) {
			const chunk = targets.slice(i, i + FOLD_MIGRATION_BATCH)
			this.backfillScopeSnapshotChunk(schema, chunk)
			progress.advance(chunk.length, chunk.length)
			if (progress.due()) progress.report()
		}
		progress.finish()
	}

	private backfillScopeSnapshotChunk(
		schema: SchemaDefinition,
		targets: readonly { collection: string; record_id: string }[],
	): void {
		this.accessIndex.renewIfDue()
		this.db.transaction((tx) => {
			for (const target of targets) {
				const rows = tx
					.select()
					.from(operations)
					.where(
						and(
							eq(operations.collection, target.collection),
							eq(operations.recordId, target.record_id),
						),
					)
					.orderBy(asc(operations.deliverySeq))
					.all()
				const replayed = replayScopeSnapshots(
					schema,
					target.collection,
					target.record_id,
					rows.map((row) => this.deserializeOperation(row)),
					this.foldOptions,
				)
				for (const row of rows) {
					if (row.scopeSnapshot !== null) continue
					const snapshot = replayed.get(row.id)
					if (!snapshot) continue
					tx.run(
						sql`UPDATE operations SET scope_snapshot = ${JSON.stringify(snapshot)} WHERE id = ${row.id}`,
					)
				}
			}
		})
	}

	async materializeCollection(collection: string): Promise<MaterializedRecord[]> {
		return this.track(async () => {
			// Fast path: if schema is set, read directly from the materialized table
			if (this.schema?.collections[collection]) {
				return this.queryCollection(collection)
			}

			// Fallback: replay operations (legacy path when schema is not set)
			return this.materializeFromOpsLog(collection)
		})
	}

	async getNodeIdsAfterDelivery(afterDeliverySequence: number): Promise<string[]> {
		return this.track(async () => {
			const rows = this.db.all<{ node_id: string }>(
				sql`SELECT DISTINCT node_id FROM operations WHERE delivery_seq > ${afterDeliverySequence}`,
			)
			return rows.map((row) => row.node_id)
		})
	}

	async getSequencePairOperations(nodeId: string, throughSequence: number): Promise<Operation[]> {
		return this.track(async () => {
			const rows = this.db
				.select()
				.from(operations)
				.where(
					and(
						eq(operations.nodeId, nodeId),
						sql`${operations.sequenceNumber} IN (SELECT sequence_number FROM sequence_pairs WHERE node_id = ${nodeId} AND sequence_number <= ${throughSequence})`,
					),
				)
				.orderBy(asc(operations.sequenceNumber), asc(operations.deliverySeq))
				.all()
			return rows.map((row) => this.deserializeOperation(row))
		})
	}

	async recordOperationResolution(resolution: OperationResolution): Promise<void> {
		return this.track(async () => {
			this.db.run(
				sql`INSERT OR IGNORE INTO operation_resolutions
					(op_id, node_id, sequence_number, outcome, code, message, resolved_at)
					VALUES (${resolution.operationId}, ${resolution.nodeId}, ${resolution.sequenceNumber},
						${resolution.outcome}, ${resolution.code},
						${resolution.message?.slice(0, MAX_RESOLUTION_MESSAGE_LENGTH) ?? null}, ${Date.now()})`,
			)
		})
	}

	async findOperationResolutions(
		nodeId: string,
		ids: string[],
	): Promise<Map<string, OperationResolution>> {
		return this.track(async () => {
			const found = new Map<string, OperationResolution>()
			for (let i = 0; i < ids.length; i += 500) {
				const chunk = ids.slice(i, i + 500)
				if (chunk.length === 0) continue
				const rows = this.db.all<ResolutionRow>(
					sql`SELECT op_id, node_id, sequence_number, outcome, code, message FROM operation_resolutions
						WHERE node_id = ${nodeId} AND op_id IN (${sql.join(
							chunk.map((id) => sql`${id}`),
							sql.raw(', '),
						)})`,
				)
				for (const row of rows) found.set(row.op_id, resolutionFromRow(row))
			}
			return found
		})
	}

	async deleteOperationResolution(nodeId: string, operationId: string): Promise<void> {
		return this.track(async () => {
			this.db.run(
				sql`DELETE FROM operation_resolutions WHERE node_id = ${nodeId} AND op_id = ${operationId}`,
			)
		})
	}

	async getResolvedThrough(nodeId: string): Promise<number> {
		return this.track(async () => {
			const rows = this.db.all<{ m: number | string | null }>(
				sql`SELECT MAX(sequence_number) AS m FROM operation_resolutions WHERE node_id = ${nodeId}`,
			)
			return Number(rows[0]?.m ?? 0)
		})
	}

	async findStoredOperations(ids: string[]): Promise<Map<string, StoredOperationKey>> {
		return this.track(async () => {
			const found = new Map<string, StoredOperationKey>()
			// Chunked to stay far below SQLite's bound-parameter limit.
			for (let i = 0; i < ids.length; i += 500) {
				const chunk = ids.slice(i, i + 500)
				if (chunk.length === 0) continue
				const rows = this.db.all<{
					id: string
					node_id: string
					sequence_number: number | string
					delivery_seq: number | string | null
				}>(
					sql`SELECT id, node_id, sequence_number, delivery_seq FROM operations WHERE id IN (${sql.join(
						chunk.map((id) => sql`${id}`),
						sql.raw(', '),
					)})`,
				)
				for (const row of rows) {
					found.set(row.id, {
						nodeId: row.node_id,
						sequenceNumber: Number(row.sequence_number),
						...(row.delivery_seq === null || row.delivery_seq === undefined
							? {}
							: { deliverySequence: Number(row.delivery_seq) }),
					})
				}
			}
			return found
		})
	}

	async findRecordsByIds(
		collection: string,
		ids: string[],
	): Promise<Map<string, MaterializedRecord>> {
		return this.track(async () => {
			this.assertSchema()
			this.assertCollection(collection)
			const schema = this.schema as SchemaDefinition
			const collectionDef = schema.collections[collection] as NonNullable<
				SchemaDefinition['collections'][string]
			>
			const result = new Map<string, MaterializedRecord>()
			// Chunked to stay far below SQLite's bound-parameter limit.
			for (let i = 0; i < ids.length; i += 500) {
				const chunk = ids.slice(i, i + 500)
				if (chunk.length === 0) continue
				const rows = this.db.all<Record<string, unknown>>(
					sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id IN (${sql.join(
						chunk.map((id) => sql`${id}`),
						sql.raw(', '),
					)})`,
				)
				for (const row of rows) {
					const record = this.deserializeRow(row, collectionDef)
					result.set(record.id, record)
				}
			}
			return result
		})
	}

	async readCollectionPage(
		collection: string,
		options: CollectionPageOptions,
	): Promise<MaterializedRecord[]> {
		return this.track(async () => {
			this.assertSchema()
			this.assertCollection(collection)
			const schema = this.schema as SchemaDefinition
			const collectionDef = schema.collections[collection] as NonNullable<
				SchemaDefinition['collections'][string]
			>
			const { anyOf, after = null, limit } = options
			if (anyOf?.length === 0) return []
			const conditions: SQL[] = [sql.raw('_deleted = 0')]
			if (after !== null) conditions.push(sql`id > ${after}`)
			if (anyOf) {
				const branches = anyOf.map((filter) => {
					const fields = Object.entries(filter).map(([field, values]) => {
						validateFieldName(collection, field, schema)
						const descriptor = collectionDef.fields[field]
						// One parameter however many values: a member of many groups would otherwise
						// pass the limit on bound parameters.
						const stored = JSON.stringify(
							values.map((value) =>
								descriptor ? serializeSqliteFieldValue(value, descriptor) : value,
							),
						)
						return sql`${sql.raw(quoteIdent(field))} IN (SELECT value FROM json_each(${stored}))`
					})
					return fields.length > 0 ? sql`(${sql.join(fields, sql.raw(' AND '))})` : sql.raw('1 = 1')
				})
				conditions.push(sql`(${sql.join(branches, sql.raw(' OR '))})`)
			}
			const query = sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE ${sql.join(
				conditions,
				sql.raw(' AND '),
			)} ORDER BY id LIMIT ${limit}`
			return this.db
				.all<Record<string, unknown>>(query)
				.map((row) => this.deserializeRow(row, collectionDef))
		})
	}

	async recordsWithEncryptedOperations(
		collection: string,
		ids: readonly string[],
	): Promise<Set<string>> {
		return this.track(async () => {
			const sealed = new Set<string>()
			// Chunked to stay far below SQLite's bound-parameter limit.
			for (let i = 0; i < ids.length; i += 500) {
				const chunk = ids.slice(i, i + 500)
				if (chunk.length === 0) continue
				const rows = this.db.all<{ record_id: string }>(
					sql`SELECT DISTINCT record_id FROM operations WHERE collection = ${collection} AND encrypted IS NOT NULL AND record_id IN (${sql.join(
						chunk.map((id) => sql`${id}`),
						sql.raw(', '),
					)})`,
				)
				for (const row of rows) sealed.add(row.record_id)
			}
			return sealed
		})
	}

	async queryCollection(
		collection: string,
		options?: CollectionQueryOptions,
	): Promise<MaterializedRecord[]> {
		return this.track(async () => {
			this.assertSchema()
			this.assertCollection(collection)

			const schema = this.schema as SchemaDefinition
			const collectionDef = schema.collections[collection] as NonNullable<
				SchemaDefinition['collections'][string]
			>

			// Validate field names in options
			if (options?.where) {
				for (const key of Object.keys(options.where)) {
					validateFieldName(collection, key, schema)
				}
			}
			if (options?.orderBy) {
				validateFieldName(collection, options.orderBy, schema)
			}

			for (const column of options?.columns ?? []) validateFieldName(collection, column, schema)

			const query = this.buildSelectQuery(collection, options)
			const rows = this.db.all<Record<string, unknown>>(query)

			return rows.map((row) => this.deserializeRow(row, collectionDef))
		})
	}

	async findRecord(collection: string, id: string): Promise<MaterializedRecord | null> {
		return this.track(async () => {
			this.assertSchema()
			this.assertCollection(collection)

			const schema = this.schema as SchemaDefinition
			const collectionDef = schema.collections[collection] as NonNullable<
				SchemaDefinition['collections'][string]
			>
			const query = sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${id} AND _deleted = 0`
			const rows = this.db.all<Record<string, unknown>>(query)

			if (rows.length === 0) return null
			return this.deserializeRow(rows[0] as Record<string, unknown>, collectionDef)
		})
	}

	async countCollection(collection: string, where?: Record<string, unknown>): Promise<number> {
		return this.track(async () => {
			this.assertSchema()
			this.assertCollection(collection)

			const schema = this.schema as SchemaDefinition
			if (where) {
				for (const key of Object.keys(where)) {
					validateFieldName(collection, key, schema)
				}
			}

			const whereClause = this.buildWhereClause(where ?? {}, false, schema.collections[collection])
			const query = sql`SELECT COUNT(*) as cnt FROM ${sql.raw(quoteIdent(collection))} WHERE ${whereClause}`
			const rows = this.db.all<{ cnt: number }>(query)
			return rows[0]?.cnt ?? 0
		})
	}

	async close(): Promise<void> {
		// New calls are refused from here on (assertOpen); calls already running, and the
		// store calls they make, finish first: the connection never goes away under them.
		this.closed = true
		this.cancelLiveViewDelay?.()
		await this.liveViewBackfill
		await this.deliveryBackfill
		if (this.inFlight > 0) {
			await new Promise<void>((resolve) => this.drainWaiters.push(resolve))
		}
		// Work a call started in the background (an abandoned-rebuild recovery, queued at
		// the write gate) also finishes before the handle goes away.
		await this.accessIndex.pendingRecovery()
		await this.writeGate.run(() => undefined)
		const closeConnection = OWNED_CONNECTIONS.get(this)
		OWNED_CONNECTIONS.delete(this)
		closeConnection?.()
	}

	/**
	 * Runs a public call: refused once `close()` began (unless made from inside a call
	 * still running, such as a transaction's view or a backup's own reads), and counted
	 * so `close()` waits for it before closing the connection.
	 */
	private async track<T>(work: () => Promise<T>): Promise<T> {
		this.assertOpen()
		const parent = IN_STORE_CALL.getStore() ?? null
		const frame: StoreCallFrame = { store: this.callToken, parent, running: true }
		this.inFlight += 1
		try {
			return await IN_STORE_CALL.run(frame, work)
		} finally {
			frame.running = false
			this.inFlight -= 1
			if (this.inFlight === 0) {
				for (const resolve of this.drainWaiters.splice(0)) resolve()
			}
		}
	}

	async getEncryptionKeyRecord(owner: string, keyring: string): Promise<string | null> {
		return this.track(async () => {
			const rows = this.db.all<{ record: string }>(
				sql`SELECT record FROM kora_encryption_keys WHERE owner = ${owner} AND keyring = ${keyring} LIMIT 1`,
			)
			return rows[0]?.record ?? null
		})
	}

	async putEncryptionKeyRecord(
		owner: string,
		keyring: string,
		record: string,
		revision: number,
		expectedRevision: number,
	): Promise<boolean> {
		return this.track(async () => {
			const now = Date.now()
			// Compare-and-set on the revision; better-sqlite3 runs it synchronously, and the
			// primary key makes a concurrent first write from another process fail.
			if (expectedRevision === 0) {
				const rows = this.db.all<{ owner: string }>(
					sql`INSERT OR IGNORE INTO kora_encryption_keys (owner, keyring, revision, record, updated_at)
						VALUES (${owner}, ${keyring}, ${revision}, ${record}, ${now}) RETURNING owner`,
				)
				return rows.length > 0
			}
			const rows = this.db.all<{ owner: string }>(
				sql`UPDATE kora_encryption_keys SET revision = ${revision}, record = ${record}, updated_at = ${now}
					WHERE owner = ${owner} AND keyring = ${keyring} AND revision = ${expectedRevision}
					RETURNING owner`,
			)
			return rows.length > 0
		})
	}

	async listEncryptionKeyRecords(owner?: string): Promise<EncryptionKeyRecordRow[]> {
		return this.track(async () => {
			return owner === undefined
				? this.db.all<EncryptionKeyRecordRow>(
						sql`SELECT owner, keyring, revision, record FROM kora_encryption_keys ORDER BY owner, keyring`,
					)
				: this.db.all<EncryptionKeyRecordRow>(
						sql`SELECT owner, keyring, revision, record FROM kora_encryption_keys WHERE owner = ${owner} ORDER BY keyring`,
					)
		})
	}

	async getEncryptedKeyIds(nodeOwner: string | null, limit: number): Promise<string[]> {
		return this.track(async () => {
			const rows =
				nodeOwner === null
					? this.db.all<{ encrypted: string | null }>(
							sql`SELECT encrypted FROM operations WHERE encrypted IS NOT NULL LIMIT ${KEY_ID_SAMPLE_ROWS}`,
						)
					: this.db.all<{ encrypted: string | null }>(
							sql`SELECT o.encrypted AS encrypted FROM node_claims c
								JOIN operations o ON o.node_id = c.node_id
								WHERE c.user_id = ${nodeOwner} AND o.encrypted IS NOT NULL
								LIMIT ${KEY_ID_SAMPLE_ROWS}`,
						)
			return envelopeKeyIds(
				rows.map((row) => row.encrypted),
				limit,
			)
		})
	}

	async claimNode(nodeId: string, userId: string): Promise<boolean> {
		return this.track(async () => {
			if (userId === RELEASED_NODE_OWNER) return false
			const now = Date.now()
			// better-sqlite3 runs these synchronously, so no other claim interleaves.
			// A fresh claim is only created for a node without history: history with no
			// claim predates node claims, so its writer is unknown (RT-5).
			this.db.run(
				sql`INSERT OR IGNORE INTO node_claims (node_id, user_id, claimed_at)
					SELECT ${nodeId}, ${userId}, ${now}
					WHERE NOT EXISTS (SELECT 1 FROM operations WHERE node_id = ${nodeId})`,
			)
			// An admin-released node is taken over by its next claimant.
			this.db.run(
				sql`UPDATE node_claims SET user_id = ${userId}, claimed_at = ${now}
					WHERE node_id = ${nodeId} AND user_id = ${RELEASED_NODE_OWNER}`,
			)
			const rows = this.db.all<{ user_id: string }>(
				sql`SELECT user_id FROM node_claims WHERE node_id = ${nodeId} LIMIT 1`,
			)
			return rows[0]?.user_id === userId
		})
	}

	async reserveNodeForAuthor(nodeId: string): Promise<number> {
		return this.track(async () => {
			this.db.run(
				sql`INSERT OR IGNORE INTO node_claims (node_id, user_id, claimed_at)
					SELECT ${nodeId}, ${RELEASED_NODE_OWNER}, ${Date.now()}
					WHERE NOT EXISTS (SELECT 1 FROM operations WHERE node_id = ${nodeId})`,
			)
			this.db.run(
				sql`INSERT OR IGNORE INTO kora_server_meta (key, value)
					SELECT ${authorThroughKey(nodeId)}, CAST(COALESCE(
						(SELECT max_sequence_number FROM sync_state WHERE node_id = ${nodeId}), 0) AS TEXT)`,
			)
			return this.readAuthorThrough(nodeId) ?? 0
		})
	}

	async getAuthorThrough(nodeId: string): Promise<number | null> {
		return this.track(async () => this.readAuthorThrough(nodeId))
	}

	async advanceAuthorThrough(nodeId: string, sequence: number): Promise<void> {
		return this.track(async () => {
			const key = authorThroughKey(nodeId)
			this.db.run(
				sql`UPDATE kora_server_meta SET value = CAST(MAX(CAST(value AS INTEGER), ${sequence}) AS TEXT)
					WHERE key = ${key}`,
			)
			this.db.run(
				sql`DELETE FROM kora_server_meta WHERE key = ${key} AND CAST(value AS INTEGER) >= COALESCE(
					(SELECT max_sequence_number FROM sync_state WHERE node_id = ${nodeId}), 0)`,
			)
		})
	}

	private readAuthorThrough(nodeId: string): number | null {
		const rows = this.db.all<{ value: string }>(
			sql`SELECT value FROM kora_server_meta WHERE key = ${authorThroughKey(nodeId)}`,
		)
		return rows[0] === undefined ? null : Number(rows[0].value)
	}

	async claimUnownedNode(nodeId: string, userId: string): Promise<boolean> {
		return this.track(async () => {
			if (userId === RELEASED_NODE_OWNER) return false
			// One upsert: a missing claim row is created, a released one ('') is taken
			// over, and any other owner is left untouched (the WHERE of the update).
			this.db.run(
				sql`INSERT INTO node_claims (node_id, user_id, claimed_at)
					VALUES (${nodeId}, ${userId}, ${Date.now()})
					ON CONFLICT (node_id) DO UPDATE SET user_id = excluded.user_id, claimed_at = excluded.claimed_at
					WHERE node_claims.user_id = ${RELEASED_NODE_OWNER}`,
			)
			const rows = this.db.all<{ user_id: string }>(
				sql`SELECT user_id FROM node_claims WHERE node_id = ${nodeId} LIMIT 1`,
			)
			return rows[0]?.user_id === userId
		})
	}

	async getNodeClaimOwner(nodeId: string): Promise<string | null> {
		return this.track(async () => {
			const rows = this.db.all<{ user_id: string }>(
				sql`SELECT user_id FROM node_claims WHERE node_id = ${nodeId} LIMIT 1`,
			)
			return rows[0]?.user_id ?? null
		})
	}

	async replaceNodeClaim(
		nodeId: string,
		expectedOwner: string,
		newOwner: string,
	): Promise<boolean> {
		return this.track(async () => {
			const rows = this.db.all<{ node_id: string }>(
				sql`UPDATE node_claims SET user_id = ${newOwner}, claimed_at = ${Date.now()}
					WHERE node_id = ${nodeId} AND user_id = ${expectedOwner} RETURNING node_id`,
			)
			return rows.length > 0
		})
	}

	async markDeliveryWithheld(nodeId: string, collection: string, recordId: string): Promise<void> {
		this.assertOpen()
		this.db.run(
			sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${withheldDeliveryKey(nodeId, collection, recordId)}, '1')`,
		)
	}

	async getDeliveryWithheld(nodeId: string): Promise<WithheldRecord[]> {
		this.assertOpen()
		const prefix = withheldDeliveryPrefix(nodeId)
		const rows = this.db.all<{ key: string }>(
			sql`SELECT key FROM kora_server_meta WHERE substr(key, 1, ${prefix.length}) = ${prefix}`,
		)
		return rows.flatMap((row) => {
			const record = parseWithheldDeliveryKey(row.key)
			return record ? [record] : []
		})
	}

	async clearDeliveryWithheld(nodeId: string, collection: string, recordId: string): Promise<void> {
		this.assertOpen()
		this.db.run(
			sql`DELETE FROM kora_server_meta WHERE key = ${withheldDeliveryKey(nodeId, collection, recordId)}`,
		)
	}

	async requestFullResync(target: FullResyncTarget): Promise<number> {
		this.assertOpen()
		return this.db.transaction((tx) => {
			const row = tx.all<{ value: string }>(
				sql`INSERT INTO kora_server_meta (key, value) VALUES (${FULL_RESYNC_COUNTER_KEY}, '1')
					ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(kora_server_meta.value AS INTEGER) + 1 AS TEXT)
					RETURNING value`,
			)[0]
			const token = Number(row?.value ?? 1)
			const keys = [
				...(target.userId !== undefined ? [fullResyncUserKey(target.userId)] : []),
				...(target.nodeId !== undefined ? [fullResyncNodeKey(target.nodeId)] : []),
			]
			for (const key of keys) {
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${key}, ${String(token)})`,
				)
			}
			return token
		})
	}

	async getFullResyncState(
		userId: string | null,
		nodeId: string,
		view = '',
	): Promise<FullResyncState> {
		this.assertOpen()
		const read = (key: string): string | undefined =>
			this.db.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
				?.value
		return {
			requested: newestFullResyncToken([
				userId !== null ? read(fullResyncUserKey(userId)) : undefined,
				read(fullResyncNodeKey(nodeId)),
			]),
			done: newestFullResyncToken([read(fullResyncDoneKey(nodeId, view))]),
		}
	}

	async completeFullResync(nodeId: string, token: number, view = ''): Promise<void> {
		this.assertOpen()
		const key = fullResyncDoneKey(nodeId, view)
		this.db.run(
			sql`INSERT INTO kora_server_meta (key, value) VALUES (${key}, ${String(token)})
				ON CONFLICT (key) DO UPDATE SET value = excluded.value
				WHERE CAST(excluded.value AS INTEGER) > CAST(kora_server_meta.value AS INTEGER)`,
		)
	}

	async releaseNodeClaim(nodeId: string): Promise<boolean> {
		return this.track(async () => {
			const known = this.db.all<{ one: number }>(
				sql`SELECT 1 AS one WHERE EXISTS (SELECT 1 FROM node_claims WHERE node_id = ${nodeId})
					OR EXISTS (SELECT 1 FROM operations WHERE node_id = ${nodeId})`,
			)
			if (known.length === 0) return false
			this.db.run(
				sql`INSERT INTO node_claims (node_id, user_id, claimed_at)
					VALUES (${nodeId}, ${RELEASED_NODE_OWNER}, ${Date.now()})
					ON CONFLICT (node_id) DO UPDATE SET user_id = excluded.user_id, claimed_at = excluded.claimed_at`,
			)
			return true
		})
	}

	async getLiveGroups(groups: readonly string[], since?: number): Promise<ReadonlySet<string>> {
		return this.track(async () => {
			return this.readLiveGroups(this.db, groups, since)
		})
	}

	/** Of `groups` (group keys), those whose record is live in `tx`'s view. */
	private readLiveGroups(
		tx: BetterSQLite3Database,
		groups: readonly string[],
		since?: number,
	): ReadonlySet<string> {
		const live = new Set<string>()
		for (const key of groups) {
			const parsed = parseGroupKey(key)
			if (!parsed || !this.schema?.collections[parsed.collection]) continue
			const rows = tx.all<{ id: string }>(
				sql`SELECT c.id AS id FROM ${sql.raw(quoteIdent(parsed.collection))} c
					WHERE c.id = ${parsed.id} AND COALESCE(c._deleted, 0) = 0
					AND NOT EXISTS (
						SELECT 1 FROM operations o
						WHERE o.collection = ${parsed.collection} AND o.record_id = c.id AND o.type = 'delete'
							AND o.delivery_seq > ${since ?? Number.MAX_SAFE_INTEGER}
					)`,
			)
			if (rows.length > 0) live.add(key)
		}
		return live
	}

	/**
	 * The stored row a write is authorized against: the row on disk, unless the record's
	 * fold state was folded with another plan (a process still on the old plan during a
	 * rolling deploy). Then the row on disk is that plan's, and the write is judged
	 * against the record as this process's plan folds it, which is what `mergeIntoRecord`
	 * folds the write onto. Nothing is written. Call before the operation's own row exists.
	 */
	private readAuthorizationRow(
		tx: BetterSQLite3Database,
		collection: string,
		recordId: string,
	): MaterializedRecord | null {
		const collectionDef = this.schema?.collections[collection]
		if (collectionDef) {
			const plan = tx.all<{ plan: string | null }>(
				sql`SELECT plan FROM kora_fold_state WHERE collection = ${collection} AND record_id = ${recordId}`,
			)[0]?.plan
			if (!isActivePlanStamp(this.planStamps(), collection, plan)) {
				return foldedStoredRow(
					recordId,
					this.readFoldState(tx, collection, recordId),
					collectionDef.fields,
					this.foldOptions,
					storedSqliteFieldValue,
				)
			}
		}
		return this.readStoredRow(tx, collection, recordId)
	}

	private readStoredRow(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
	): MaterializedRecord | null {
		const collectionDef = this.schema?.collections[collection]
		if (collectionDef) {
			const rows = txOrDb.all<Record<string, unknown>>(
				sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${recordId} LIMIT 1`,
			)
			const row = rows[0]
			return row ? this.deserializeRow(row, collectionDef) : null
		}
		const ops = this.readRecordOperations(txOrDb, collection, recordId, 0)
		if (ops.length === 0) return null
		const state = refoldRecord(ops, this.schema ?? EMPTY_FOLD_SCHEMA, this.foldOptions)
		const lastKnown = state ? projectFoldState(state, this.foldOptions) : null
		return { ...(lastKnown?.values ?? {}), id: recordId }
	}

	/**
	 * The fold state of a record that owns quarantined operations (RT-70): its stored
	 * state, or its kept row as a snapshot base, with every remaining operation of the
	 * record merged on top (`rebuildFromSnapshot`). Nothing is written.
	 */
	private rebuildAffected(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
		stored: FoldState | null,
	): FoldState | null {
		const schema = this.schema ?? EMPTY_FOLD_SCHEMA
		const collectionDef = schema.collections[collection]
		const raw = collectionDef
			? txOrDb.all<Record<string, unknown>>(
					sql`SELECT * FROM ${sql.raw(quoteIdent(collection))} WHERE id = ${recordId} LIMIT 1`,
				)[0]
			: undefined
		let row: KeptRow | null = null
		if (raw && collectionDef) {
			const record = this.deserializeRow(raw, collectionDef)
			const values: Record<string, unknown> = {}
			for (const field of Object.keys(collectionDef.fields)) {
				if (record[field] !== undefined) values[field] = record[field]
			}
			row = {
				values,
				createdAt: Number(raw._created_at ?? 0),
				updatedAt: Number(raw._updated_at ?? 0),
				deleted: Number(raw._deleted) === 1,
			}
		}
		return rebuildFromSnapshot(
			{
				collection,
				recordId,
				stored,
				row,
				ops: this.readRecordOperations(txOrDb, collection, recordId, 0),
				quarantinedLatest: this.quarantine.latest.get(quarantineKey(collection, recordId)),
			},
			schema,
			this.foldOptions,
		)
	}

	async exportBackup(): Promise<Uint8Array> {
		return this.track(async () => {
			const { buildServerBackup } = await import('./server-backup')
			// Export in delivery-sequence (commit) order so a restore reassigns delivery
			// sequences causally; an implicit scan order must not be relied on.
			const rows = this.db.select().from(operations).orderBy(asc(operations.deliverySeq)).all()
			const deserialized = rows.map((row) => this.deserializeOperation(row))
			const vv = this.getVersionVector()

			return buildServerBackup(this.nodeId, deserialized, vv, await this.listEncryptionKeyRecords())
		})
	}

	async importBackup(
		data: Uint8Array,
		merge?: boolean,
	): Promise<{ operationsRestored: number; success: boolean }> {
		return this.track(async () => {
			const { mergeBackupOperations, parseServerBackup, restoreBackupKeyRecords } = await import(
				'./server-backup'
			)
			const { operations: ops, versionVector, keyRecords } = parseServerBackup(data)
			// Both modes reconcile the key table (not part of the log), record by record (RT-110).
			await restoreBackupKeyRecords(this, keyRecords, merge === true)

			if (merge) {
				const merged = await mergeBackupOperations(ops, (op) => this.applyRemoteOperation(op))
				return merged
			}
			// Behind any transaction in progress; access rules are out of force until the index
			// is rebuilt (for good, with the shared marker, if the restore fails after replacing).
			let restored: { operationsRestored: number; success: boolean }
			try {
				restored = await this.writeGate.run(() =>
					this.accessIndex.hold(async (mutated) =>
						this.replaceFromBackup(ops, versionVector, mutated),
					),
				)
			} finally {
				// A lookup that ran against the replaced log meanwhile is not kept.
				this.tombstoneStarts.clear()
			}
			// The summaries of the restored log are built in the background, from the start.
			if (this.liveViewFields.size > 0) this.kickLiveViewBackfill()
			return restored
		})
	}

	private replaceFromBackup(
		ops: Operation[],
		versionVector: Map<string, number>,
		mutated: () => void,
	): { operationsRestored: number; success: boolean } {
		// Delivery sequences are reassigned: nothing decided before still holds.
		this.tombstoneStarts.clear()
		// Replace mode: DROP and recreate
		this.db.transaction((tx) => {
			// Restored rows are inserted unflagged (`seq_unique = 0`): they may hold legacy
			// duplicate sequences, and they sit at or below the new epoch, so they stay
			// outside the partial unique index and are judged by the append check.
			tx.run(sql.raw('DELETE FROM operations'))
			tx.run(sql.raw('DELETE FROM sync_state'))
			// Live-view summaries describe the replaced log: none survives it.
			this.bumpLiveViewEpoch(tx)
			tx.run(sql.raw('DELETE FROM kora_record_live_views'))
			tx.run(sql.raw('UPDATE kora_fold_state SET lv_through = NULL, lv_fields = NULL'))
			// A finished backfill pass over the replaced log says nothing about the restored one.
			tx.run(sql`DELETE FROM kora_server_meta WHERE key LIKE ${`${LIVE_VIEW_CURSOR_KEY_PREFIX}%`}`)
			tx.update(deliveryCounter).set({ value: 0 }).where(eq(deliveryCounter.id, 1)).run()

			for (const [nid, seq] of versionVector) {
				tx.insert(syncState)
					.values({ nodeId: nid, maxSequenceNumber: seq, lastSeenAt: Date.now() })
					.run()
			}

			// Re-assign delivery sequence from scratch in backup order.
			let deliverySeq = 0
			for (const op of ops) {
				deliverySeq += 1
				const row = this.serializeOperation(op, Date.now(), deliverySeq)
				tx.insert(operations).values(row).run()
			}
			tx.update(deliveryCounter).set({ value: deliverySeq }).where(eq(deliveryCounter.id, 1)).run()
			// The restored log's legacy pairs (RT-48), and only the resolutions it covers:
			// one past a node's restored log was decided after the backup, and advertising
			// it would hide stored operations the restore lost (RT-45).
			tx.run(sql.raw('DELETE FROM sequence_pairs'))
			tx.run(sql.raw(BACKFILL_SEQUENCE_PAIRS_SQL))
			tx.run(sql.raw(PRUNE_RESOLUTIONS_PAST_LOG_SQL))
			// The restored log is a snapshot that may hold legacy duplicate sequences: it
			// all sits at or below the new epoch, and enforcement resumes above it.
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SEQUENCE_ENFORCEMENT_EPOCH_KEY}, ${String(deliverySeq)})`,
			)
			// The membership index belongs to the replaced log (its sequences no longer
			// exist): cleared with it, so even a crash before the rebuild below leaves no
			// stale interval, and the next start rebuilds it from the records.
			tx.run(sql`DELETE FROM _kora_access_memberships`)
			// The restored log has its own sequences: what was reserved before means nothing.
			tx.run(sql`DELETE FROM kora_server_meta WHERE key = ${ACCESS_FRONTIER_KEY}`)
			tx.run(sql`DELETE FROM kora_server_meta WHERE key = ${MEMBERSHIP_INDEX_FINGERPRINT_KEY}`)
			// The restored log has its own sequences: the index rows belong to the replaced
			// one. Dropped in the same transaction and rebuilt from the restored log below
			// (an export skips the index, it is derived data).
			this.resetDeliveryPartitions(tx, null)
			// A new generation re-scopes every device in full at its next handshake.
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${ACCESS_INDEX_GENERATION_KEY}, ${newAccessIndexGeneration()})`,
			)
			// The records and their fold state belong to the replaced log too: cleared in the
			// same transaction, so a crash before the re-materialization below leaves no
			// pre-restore record behind (the next start folds every record from the restored
			// log, and would otherwise keep and index rows the restore removed).
			tx.run(sql.raw('DELETE FROM kora_fold_state'))
			for (const collection of Object.keys(this.schema?.collections ?? {})) {
				tx.run(sql.raw(`DELETE FROM ${quoteIdent(collection)}`))
			}
			// Refuse to judge access rules until the rebuild commits (also after a crash).
			this.writeRebuildingMarker(tx)
		})
		mutated()
		this.sequenceEpoch = this.ensureSequenceEnforcement()
		// Every restored record is re-materialized through the fold from the restored log.
		if (this.schema) this.foldMigration = this.rematerialize()
		this.backfillScopeSnapshots()
		// Rebuilt from the restored records (the replace transaction cleared it).
		this.reconcileMembershipIndex()
		// After the snapshots, so the restored operations are filed under their values.
		this.kickDeliveryBackfill()

		return { operationsRestored: ops.length, success: true }
	}

	// ---------------------------------------------------------------------------
	// Materialization internals
	// ---------------------------------------------------------------------------

	/**
	 * Merge a just-appended operation (stored under `deliverySeq`) into its record's
	 * fold state and project the row, inside the append transaction. O(fields the
	 * operation touches): the stored state is read by primary key and the freshness
	 * check is one index probe, never a scan of the record's history (SRV-7).
	 *
	 * The stored state records the highest delivery sequence it covers. If another
	 * writer appended operations to this record without folding them (an older release
	 * during a rolling upgrade), the missing tail is merged first; if the stored state
	 * is unreadable, newer than the log, or built under an incompatible field kind,
	 * the record is re-folded from its log.
	 */
	private mergeIntoRecord(
		tx: BetterSQLite3Database,
		op: Operation,
		deliverySeq: number,
	): LiveViewWrite {
		const schema = this.schema
		if (!schema?.collections[op.collection]) return NO_LIVE_VIEW_WRITE
		const stored = tx.all<{
			state: string
			covered_seq: number
			covered_op_id: string
			plan: string
			lv_through: string | null
			lv_fields: string | null
		}>(
			sql`SELECT state, covered_seq, covered_op_id, plan, lv_through, lv_fields FROM kora_fold_state WHERE collection = ${op.collection} AND record_id = ${op.recordId}`,
		)[0]
		// The record's newest operation before this one: the stored state is current iff
		// it covers exactly that operation (sequence AND id, so a state left behind by a
		// dropped or restored log is never mistaken for current).
		const last = tx.all<{ id: string; d: number }>(
			sql`SELECT id, delivery_seq AS d FROM operations WHERE collection = ${op.collection} AND record_id = ${op.recordId} AND delivery_seq < ${deliverySeq} ORDER BY delivery_seq DESC LIMIT 1`,
		)[0]
		const prior = Number(last?.d ?? 0)
		// A state folded with another plan (another process during a rolling deploy) is
		// re-folded with this one; '' is a state from before plans were recorded.
		const samePlan = isActivePlanStamp(this.planStamps(), op.collection, stored?.plan)
		const parsed =
			stored && samePlan ? parseStoredFoldState(stored.state, op.collection, op.recordId) : null
		const covered = stored ? Number(stored.covered_seq) : 0
		let state: FoldState | null | typeof REFOLD_REQUIRED
		// The record's live-view summary moves only with a plain merge (or a new record);
		// any other path leaves it unknown (see liveViewTrackingFor).
		let liveViews: LiveViewWrite = NO_LIVE_VIEW_WRITE
		if (parsed && covered === prior && stored?.covered_op_id === (last?.id ?? '')) {
			state = mergeIntoFoldState(parsed, [op], schema, this.foldOptions)
			liveViews = liveViewTrackingFor(
				{ lvThrough: stored?.lv_through ?? null, lvFields: stored?.lv_fields ?? null },
				last?.id ?? null,
				op.id,
				null,
			)
		} else if (isQuarantineAffected(this.quarantine, op.collection, op.recordId)) {
			// Incomplete log (RT-70): fold onto the kept row, never from the log alone.
			state = this.rebuildAffected(tx, op.collection, op.recordId, parsed)
		} else if (!stored && !last) {
			state = mergeIntoFoldState(null, [op], schema, this.foldOptions)
			// A new record is tracked when fields are registered for its collection, as the
			// database says now (never this instance's cache, which may lag a registration).
			const registered = parseLiveViewFields(
				tx.all<{ value: string }>(
					sql`SELECT value FROM kora_server_meta WHERE key = ${`${LIVE_VIEW_FIELDS_KEY_PREFIX}${op.collection}`}`,
				)[0]?.value,
			)
			liveViews = liveViewTrackingFor(null, null, op.id, registered.length > 0 ? registered : null)
		} else if (
			parsed &&
			covered > 0 &&
			covered < prior &&
			this.coversStoredOperation(tx, op.collection, op.recordId, covered, stored?.covered_op_id)
		) {
			// Operations appended without folding (an older release during a rolling
			// upgrade): merge the missing tail.
			state = mergeIntoFoldState(
				parsed,
				this.readRecordOperations(tx, op.collection, op.recordId, covered),
				schema,
				this.foldOptions,
			)
		} else {
			state = REFOLD_REQUIRED
		}
		if (state === REFOLD_REQUIRED) {
			state = refoldRecord(
				this.readRecordOperations(tx, op.collection, op.recordId, 0),
				schema,
				this.foldOptions,
			)
		}
		if (stored?.lv_through != null && liveViews.columns === null) {
			// A tracked record folded another way: its summary is unknown until rebuilt.
			liveViews = { ...liveViews, stale: true }
		}
		this.writeFoldedRecord(
			tx,
			op.collection,
			op.recordId,
			state,
			deliverySeq,
			op.id,
			liveViews.columns,
		)
		return liveViews
	}

	/** True when the record's operation at delivery sequence `seq` has id `opId`. */
	private coversStoredOperation(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
		seq: number,
		opId: string | undefined,
	): boolean {
		if (!opId) return false
		return (
			txOrDb.all<{ one: number }>(
				sql`SELECT 1 AS one FROM operations WHERE id = ${opId} AND collection = ${collection} AND record_id = ${recordId} AND delivery_seq = ${seq}`,
			).length > 0
		)
	}

	/**
	 * The record's current fold state for a read: the stored one when it covers the
	 * record's whole log and was folded with this process's plan, else folded from the
	 * log (nothing is written). A state another plan folded (a process still on the old
	 * plan during a rolling deploy) is never used: `mergeIntoRecord` re-folds it, so a
	 * read, and above all the authorization preview, must see what that write stores.
	 */
	private readFoldState(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
	): FoldState | null {
		const schema = this.schema ?? EMPTY_FOLD_SCHEMA
		if (schema.collections[collection]) {
			const stored = txOrDb.all<{
				state: string
				covered_seq: number
				covered_op_id: string
				plan: string | null
			}>(
				sql`SELECT state, covered_seq, covered_op_id, plan FROM kora_fold_state WHERE collection = ${collection} AND record_id = ${recordId}`,
			)[0]
			const last = txOrDb.all<{ id: string; d: number }>(
				sql`SELECT id, delivery_seq AS d FROM operations WHERE collection = ${collection} AND record_id = ${recordId} ORDER BY delivery_seq DESC LIMIT 1`,
			)[0]
			// As in mergeIntoRecord: '' is a state from before plans were recorded.
			const samePlan = isActivePlanStamp(this.planStamps(), collection, stored?.plan)
			const parsed =
				stored && samePlan ? parseStoredFoldState(stored.state, collection, recordId) : null
			if (
				parsed &&
				Number(stored?.covered_seq) === Number(last?.d ?? 0) &&
				stored?.covered_op_id === (last?.id ?? '')
			) {
				return parsed
			}
			if (isQuarantineAffected(this.quarantine, collection, recordId)) {
				return this.rebuildAffected(txOrDb, collection, recordId, parsed)
			}
		}
		const ops = this.readRecordOperations(txOrDb, collection, recordId, 0)
		return ops.length > 0 ? refoldRecord(ops, schema, this.foldOptions) : null
	}

	/** A record's operations stored after `afterDeliverySeq`, in delivery order. */
	private readRecordOperations(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
		afterDeliverySeq: number,
	): Operation[] {
		return txOrDb
			.select()
			.from(operations)
			.where(
				and(
					eq(operations.collection, collection),
					eq(operations.recordId, recordId),
					gt(operations.deliverySeq, afterDeliverySeq),
				),
			)
			.orderBy(asc(operations.deliverySeq))
			.all()
			.map((row) => this.deserializeOperation(row))
	}

	/**
	 * Persist a record's fold state (covering the log up to `coveredSeq`) and project
	 * it onto the materialized row.
	 */
	private writeFoldedRecord(
		txOrDb: BetterSQLite3Database,
		collection: string,
		recordId: string,
		state: FoldState | null,
		coveredSeq: number,
		coveredOpId: string,
		liveViews: { through: string; fields: string } | null = null,
	): void {
		const collectionDef = this.schema?.collections[collection]
		if (!collectionDef) return
		// No state (nothing the plan makes of the log): a tombstone keeps the plan it was
		// folded with, so a process on another plan still finds and re-folds it. The
		// live-view columns are written only by a write that maintains the summary; any
		// other write leaves them, so they no longer match `covered_op_id` (unknown).
		const body = state ? serializeServerFoldState(state) : ''
		if (liveViews) {
			txOrDb.run(
				sql`INSERT INTO kora_fold_state (collection, record_id, state, covered_seq, covered_op_id, plan, lv_through, lv_fields)
					VALUES (${collection}, ${recordId}, ${body}, ${coveredSeq}, ${coveredOpId}, ${this.planStamp(collection)}, ${liveViews.through}, ${liveViews.fields})
					ON CONFLICT (collection, record_id) DO UPDATE SET state = excluded.state, covered_seq = excluded.covered_seq, covered_op_id = excluded.covered_op_id, plan = excluded.plan, lv_through = excluded.lv_through, lv_fields = excluded.lv_fields`,
			)
		} else {
			txOrDb.run(
				sql`INSERT INTO kora_fold_state (collection, record_id, state, covered_seq, covered_op_id, plan)
					VALUES (${collection}, ${recordId}, ${body}, ${coveredSeq}, ${coveredOpId}, ${this.planStamp(collection)})
					ON CONFLICT (collection, record_id) DO UPDATE SET state = excluded.state, covered_seq = excluded.covered_seq, covered_op_id = excluded.covered_op_id, plan = excluded.plan`,
			)
		}
		const row = state ? projectFoldState(state, this.foldOptions) : null
		if (!row) {
			// Never inserted (an update with no merged insert): no visible row. A row an
			// earlier (replay) materialization produced for it is hidden.
			txOrDb.run(
				sql`UPDATE ${sql.raw(quoteIdent(collection))} SET _deleted = 1 WHERE id = ${recordId}`,
			)
			return
		}
		this.upsertMaterializedRecord(
			txOrDb,
			collection,
			recordId,
			row.values,
			Object.keys(collectionDef.fields),
			collectionDef,
			row.createdAt,
			row.updatedAt,
			row.deleted,
		)
	}

	/**
	 * UPSERT a record into the materialized collection table.
	 * Uses INSERT ... ON CONFLICT (id) DO UPDATE SET for atomic upsert.
	 */
	private upsertMaterializedRecord(
		txOrDb: BetterSQLite3Database,
		tableName: string,
		recordId: string,
		recordData: Record<string, unknown>,
		fieldNames: string[],
		collectionDef: { fields: Record<string, import('@korajs/core').FieldDescriptor> },
		createdAt: number,
		updatedAt: number,
		deleted: boolean,
	): void {
		const allColumns = ['id', ...fieldNames, '_created_at', '_updated_at', '_deleted']
		const values: unknown[] = [
			recordId,
			...fieldNames.map((f) => {
				const descriptor = collectionDef.fields[f]
				return descriptor
					? serializeSqliteFieldValue(materializedFieldValue(recordData, f, descriptor), descriptor)
					: null
			}),
			createdAt,
			updatedAt,
			deleted ? 1 : 0,
		]

		const columnsSql = sql.raw(allColumns.map((c) => quoteIdent(c)).join(', '))
		const valuesSql = sql.join(
			values.map((v) => sql`${v}`),
			sql.raw(', '),
		)
		const updateSet = sql.raw(
			allColumns
				.slice(1)
				.map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`)
				.join(', '),
		)

		txOrDb.run(
			sql`INSERT INTO ${sql.raw(quoteIdent(tableName))} (${columnsSql}) VALUES (${valuesSql}) ON CONFLICT (id) DO UPDATE SET ${updateSet}`,
		)
	}

	/**
	 * Re-materialization migration (W7 step 7), run by setSchema and after a
	 * replace-mode restore. Every record whose fold state is missing, stale (it covers
	 * less, or more, of the log than is stored) or built under a different fold plan
	 * (field kind, merge strategy, resolver) is re-folded from its log and its row
	 * rewritten; nothing else is touched, so a restart on an up-to-date database does
	 * one aggregate read.
	 *
	 * - Runs only on a log the W8b integrity scan reports clean. With quarantined rows,
	 *   rows materialized before the fold existed are kept as they are (re-folding a
	 *   log that lost operations would bake the loss in) and the skip is logged loudly;
	 *   such a record is folded from its remaining log on its next write. Records with
	 *   no row yet, and fold states this release already wrote, are still processed.
	 * - Idempotent and resumable: each batch commits on its own, and staleness is
	 *   re-derived from the tables at every start, so a crash resumes where it stopped.
	 *   A plan change first marks every stored state stale (one statement), then
	 *   records the new fingerprint, so it is resumable too.
	 */
	/**
	 * One-time migration of each collection table to the lossless text encoding (RT-65):
	 * rows written before it whose raw-string columns contain U+FFFF (the escape
	 * introducer) are re-encoded, so the decoder returns them unchanged.
	 */
	private migrateTextCodec(schema: SchemaDefinition): void {
		for (const [name, collection] of Object.entries(schema.collections)) {
			const key = `${PG_TEXT_CODEC_MIGRATION_KEY}${name}`
			this.db.transaction((tx) => {
				if (tx.all(sql`SELECT 1 AS one FROM kora_server_meta WHERE key = ${key}`).length > 0) return
				const textColumns = Object.entries(collection.fields)
					.filter(([, descriptor]) => isPgRawTextKind(descriptor.kind))
					.map(([field]) => quoteIdent(field))
				for (const statement of sqliteTextCodecMigrationSql(quoteIdent(name), textColumns)) {
					tx.run(sql.raw(statement))
				}
				tx.run(
					sql`INSERT OR IGNORE INTO kora_server_meta (key, value) VALUES (${key}, ${String(Date.now())})`,
				)
			})
		}
	}

	/**
	 * Write the beta.12 clears the ids prove into the stored bodies, once per database
	 * (RT-85, see `provenLegacyClears`), and mark their records' fold states stale.
	 */
	private async canonicalizeLegacyBodies(): Promise<void> {
		const done = this.db.all(
			sql`SELECT 1 AS one FROM kora_server_meta WHERE key = ${LEGACY_BODIES_META_KEY}`,
		)
		if (done.length > 0) return
		const rows = this.db
			.select()
			.from(operations)
			.where(
				and(
					eq(operations.type, 'update'),
					sql`${operations.hashVersion} IS NULL`,
					sql`${operations.previousData} IS NOT NULL`,
				),
			)
			.all()
		const changed = await provenLegacyClears(rows.map((row) => this.deserializeOperation(row)))
		this.db.transaction((tx) => {
			if (changed.length > 0) this.writeRebuildingMarker(tx)
			for (const op of changed) {
				tx.update(operations)
					.set({ data: JSON.stringify(op.data) })
					.where(eq(operations.id, op.id))
					.run()
				tx.run(
					sql`UPDATE kora_fold_state SET covered_seq = -1, lv_through = NULL WHERE collection = ${op.collection} AND record_id = ${op.recordId}`,
				)
			}
			tx.run(
				sql`INSERT OR IGNORE INTO kora_server_meta (key, value) VALUES (${LEGACY_BODIES_META_KEY}, ${String(changed.length)})`,
			)
		})
	}

	/**
	 * Re-folds `recordIds` of `collection` from their logs with this instance's plan, in one
	 * transaction.
	 */
	private refoldRecords(
		collection: string,
		recordIds: readonly string[],
		clean: boolean,
		report: FoldMigrationReport,
		indexChanges = false,
		onlyOnRecordedPlan = false,
	): void {
		const schema = this.schema
		if (!schema) return
		this.db.transaction(
			(tx) => {
				if (onlyOnRecordedPlan) {
					// Under the write lock (immediate): if another process recorded another plan
					// since the sweep looked, this one is the outdated one.
					const recorded = tx.all<{ value: string }>(
						sql`SELECT value FROM kora_server_meta WHERE key = ${FOLD_PLAN_FINGERPRINT_KEY}`,
					)[0]?.value
					if (recorded === undefined || planStampOf(recorded) !== this.planStamps().global) return
				}
				// The membership index moves with the re-folded records, in this transaction, at
				// a delivery sequence of its own (like an index reconcile: no operation carries it).
				const indexAt = indexChanges ? this.nextDeliverySeq(tx) : null
				if (indexAt !== null) this.advanceDeliveryThrough(tx, indexAt)
				const groupsBefore = new Map<string, GroupRecordState>()
				if (indexAt !== null && writeAffectsGroupMembers(schema.access, collection)) {
					for (const recordId of recordIds) {
						groupsBefore.set(
							recordId,
							groupRecordState(this.readIndexedRecord(tx, collection, recordId)),
						)
					}
				}
				for (const recordId of recordIds) {
					// A re-folded record's live-view summary is rebuilt from its log on demand.
					tx.run(
						sql`DELETE FROM kora_record_live_views WHERE collection = ${collection} AND record_id = ${recordId}`,
					)
					tx.run(
						sql`UPDATE kora_fold_state SET lv_through = NULL WHERE collection = ${collection} AND record_id = ${recordId}`,
					)
					const affected = !clean && isQuarantineAffected(this.quarantine, collection, recordId)
					const rows = tx
						.select()
						.from(operations)
						.where(and(eq(operations.collection, collection), eq(operations.recordId, recordId)))
						.all()
					let covered = 0
					let coveredOpId = ''
					for (const row of rows) {
						if ((row.deliverySeq ?? 0) > covered) {
							covered = row.deliverySeq ?? 0
							coveredOpId = row.id
						}
					}
					const ordered = [...rows].sort((x, y) => (x.deliverySeq ?? 0) - (y.deliverySeq ?? 0))
					const ops = ordered.map((row) => this.deserializeOperation(row))
					if (affected) {
						// Incomplete log (RT-70): the kept row is the base, never the log alone.
						const stored = tx.all<{ state: string }>(
							sql`SELECT state FROM kora_fold_state WHERE collection = ${collection} AND record_id = ${recordId}`,
						)[0]
						this.writeFoldedRecord(
							tx,
							collection,
							recordId,
							this.rebuildAffected(
								tx,
								collection,
								recordId,
								parseStoredFoldState(stored?.state, collection, recordId),
							),
							covered,
							coveredOpId,
						)
						report.skippedUnclean++
					} else {
						this.writeFoldedRecord(
							tx,
							collection,
							recordId,
							refoldRecord(ops, schema, this.foldOptions),
							covered,
							coveredOpId,
						)
						// The operations' scope snapshots follow this plan too (download filtering
						// overlays them on the record): replayed from the log like the record.
						const replayed = replayScopeSnapshots(
							schema,
							collection,
							recordId,
							ops,
							this.foldOptions,
						)
						for (const row of ordered) {
							const snapshot = replayed.get(row.id)
							if (!snapshot) continue
							tx.run(
								sql`UPDATE operations SET scope_snapshot = ${JSON.stringify(snapshot)} WHERE id = ${row.id}`,
							)
							// The replayed snapshot can differ from the one the operation was filed
							// under: its keys are ADDED (rows of the old snapshot stay, so a read can
							// only return more, never less; they go with the next index rebuild).
							this.writeDeliveryRows(tx, row.collection, row.deliverySeq ?? 0, snapshot, {
								recordId,
							})
						}
					}
					report.records++
				}
				if (indexAt !== null) {
					for (const recordId of recordIds) {
						this.reconcileRecordMemberships(
							tx,
							collection,
							recordId,
							indexAt,
							groupsBefore.get(recordId) ?? null,
						)
					}
					tx.run(
						sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${ACCESS_FRONTIER_KEY}, ${String(indexAt)})`,
					)
				}
			},
			{ behavior: 'immediate' },
		)
	}

	/**
	 * Re-folds records another process folded with another plan (a rolling deploy that
	 * changed transforms or merge rules), when this process runs the plan the database
	 * records, so an old process never folds records back; the sync server calls it on
	 * every delivery poll.
	 *
	 * @returns How many records were re-folded
	 */
	async refoldOutdatedRecords(limit = FOLD_MIGRATION_BATCH): Promise<number> {
		return this.track(async () => {
			const schema = this.schema
			if (!schema) return 0
			const stamps = this.planStamps()
			const plan = stamps.global
			const collections = Object.keys(schema.collections)
			if (collections.length === 0) return 0
			// Only collections of this schema: a state of a dropped collection is never re-folded.
			// In key order from where the last batch ended, wrapping around at the end.
			const read = (
				position: { collection: string; recordId: string } | null,
			): { collection: string; record_id: string; recorded: string | null }[] => {
				const after =
					position === null
						? sql`1`
						: sql`(f.collection, f.record_id) > (${position.collection}, ${position.recordId})`
				return this.db.all<{ collection: string; record_id: string; recorded: string | null }>(
					sql`SELECT f.collection AS collection, f.record_id AS record_id,
						(SELECT value FROM kora_server_meta WHERE key = ${FOLD_PLAN_FINGERPRINT_KEY}) AS recorded
					FROM kora_fold_state f
					WHERE ${outdatedPlanCondition(sql`f.plan`, allActiveStamps(stamps))}
						AND f.collection IN (${sql.join(
							collections.map((collection) => sql`${collection}`),
							sql`, `,
						)})
						AND ${after}
					ORDER BY f.collection, f.record_id
					LIMIT ${limit}`,
				)
			}
			const position = this.outdatedCursor.position()
			let rows = read(position)
			if (rows.length === 0 && position !== null) rows = read(null)
			if (rows.length === 0) return 0
			const recorded = rows[0]?.recorded ?? null
			if (recorded === null || planStampOf(recorded) !== plan) return 0
			this.outdatedCursor.advance(rows, limit)
			const byCollection = new Map<string, string[]>()
			for (const row of rows) {
				const list = byCollection.get(row.collection)
				if (list) list.push(row.record_id)
				else byCollection.set(row.collection, [row.record_id])
			}
			const report: FoldMigrationReport = {
				ran: true,
				records: 0,
				skippedUnclean: 0,
				replanned: [],
				fullRefold: false,
			}
			const clean = this.logIntegrity.totalQuarantined === 0
			const failed: string[] = []
			await this.writeGate.run(async () => {
				for (const [collection, targets] of byCollection) {
					const indexChanges = feedsMembershipIndex(schema.access, collection)
					const counted = { records: report.records, skippedUnclean: report.skippedUnclean }
					try {
						this.refoldRecords(collection, targets, clean, report, indexChanges, true)
					} catch {
						// The batch rolled back: none of it counts. One record that cannot be folded
						// (a transform throwing on it) must not keep the others back: each is folded
						// on its own, and a failure is reported.
						report.records = counted.records
						report.skippedUnclean = counted.skippedUnclean
						for (const recordId of targets) {
							const before = { records: report.records, skippedUnclean: report.skippedUnclean }
							try {
								this.refoldRecords(collection, [recordId], clean, report, indexChanges, true)
							} catch (error) {
								report.records = before.records
								report.skippedUnclean = before.skippedUnclean
								failed.push(`${collection}/${recordId}`)
								console.error(
									`[kora] Could not re-fold ${collection}/${recordId} with this process's fold plan; it keeps the values another process folded.`,
									error,
								)
							}
						}
					}
				}
			})
			if (failed.length > 0) {
				// Reported to the caller, so the sync server keeps checking (a transient failure
				// must not leave the records with the previous plan's values for good).
				throw new KoraError(
					`${failed.length} record(s) written under another fold plan could not be re-folded (${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', ...' : ''}); ${report.records} other(s) were.`,
					'REFOLD_INCOMPLETE',
					{ failed: failed.slice(0, 20), refolded: report.records },
				)
			}
			if (report.skippedUnclean > 0) {
				console.error(
					`[kora] Re-fold of records written under another fold plan: ${report.skippedUnclean} record(s) own quarantined operations, so their kept rows stay the base their operations fold onto (see operations_quarantine).`,
				)
			}
			return report.records
		})
	}

	/** SQL: a fold-state row of `collection` was folded with this instance's plan. */
	private activePlanCondition(collection: string): SQL {
		const active = ['', ...activeStampsOf(this.planStamps(), collection)]
		return sql`COALESCE(plan, '') IN (${sql.join(
			active.map((stamp) => sql`${stamp}`),
			sql`, `,
		)})`
	}

	/** The stamp this instance folds `collection` with (see plan-stamps.ts). */
	private planStamp(collection: string): string {
		const stamps = this.planStamps()
		return stamps.byCollection[collection] ?? stamps.global
	}

	/** This instance's fold plan stamps (schema, transforms, authorities), per collection. */
	private planStamps(): ServerPlanStamps {
		const schema = this.schema
		if (!schema) return EMPTY_PLAN_STAMPS
		const cached = this.planStampCache
		if (
			cached &&
			cached.schema === schema &&
			cached.transforms === this.operationTransforms &&
			cached.authorities === this.explicitAuthorities
		) {
			return cached.value
		}
		const value = serverPlanStamps(schema, this.explicitAuthorities, this.operationTransforms)
		this.planStampCache = {
			schema,
			transforms: this.operationTransforms,
			authorities: this.explicitAuthorities,
			value,
		}
		return value
	}

	private rematerialize(): FoldMigrationReport {
		const schema = this.schema
		const report: FoldMigrationReport = {
			ran: true,
			records: 0,
			skippedUnclean: 0,
			replanned: [],
			fullRefold: false,
		}
		if (!schema) return { ...report, ran: false }
		const clean = this.logIntegrity.totalQuarantined === 0
		const stamps = this.planStamps()
		const meta = (key: string): string | undefined =>
			this.db.all<{ value: string }>(sql`SELECT value FROM kora_server_meta WHERE key = ${key}`)[0]
				?.value
		const decision = decideReplan(stamps, {
			fingerprints: meta(FOLD_PLAN_FINGERPRINTS_KEY),
			globalFingerprint: meta(FOLD_PLAN_FINGERPRINT_KEY),
		})
		report.replanned = decision.replanned
		report.fullRefold =
			meta(FOLD_PLAN_FINGERPRINT_KEY) !== undefined &&
			decision.replanned.length === Object.keys(schema.collections).length &&
			decision.replanned.length > 0
		if (decision.write) {
			this.db.transaction((tx) => {
				if (decision.restampLegacy) {
					// States stamped with the whole-schema stamp of this very plan: the same plan
					// per collection, so they take their collection's stamp without a re-fold.
					for (const [collection, stamp] of Object.entries(stamps.byCollection)) {
						tx.run(
							sql`UPDATE kora_fold_state SET plan = ${stamp} WHERE collection = ${collection} AND plan = ${stamps.global}`,
						)
					}
				}
				if (decision.replanned.length > 0) {
					// Only the membership index's own sources change it when re-folded: every
					// instance waits for its rebuild only then.
					if (
						decision.replanned.some((collection) => feedsMembershipIndex(schema.access, collection))
					) {
						this.writeRebuildingMarker(tx)
					}
					// A backfill pass in flight must not store a cursor over summaries gone unknown.
					this.bumpLiveViewEpoch(tx)
					for (const collection of decision.replanned) {
						tx.run(
							sql`UPDATE kora_fold_state SET covered_seq = -1, lv_through = NULL WHERE collection = ${collection}`,
						)
						// Those summaries are unknown now: their finished backfill pass no longer holds.
						tx.run(
							sql`DELETE FROM kora_server_meta WHERE key = ${`${LIVE_VIEW_CURSOR_KEY_PREFIX}${collection}`}`,
						)
					}
				}
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${FOLD_PLAN_FINGERPRINT_KEY}, ${stamps.globalFingerprint})`,
				)
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${FOLD_PLAN_FINGERPRINTS_KEY}, ${JSON.stringify(stamps.fingerprints)})`,
				)
			})
		}
		const progress = new FoldMigrationProgress('Fold re-materialization')
		for (const collection of Object.keys(schema.collections)) {
			let cursor = ''
			for (;;) {
				const page = this.db.all<{
					record_id: string
					max_seq: number
					op_count: number
					covered: number | null
					has_row: number
				}>(
					sql`SELECT o.record_id AS record_id, MAX(o.delivery_seq) AS max_seq, COUNT(*) AS op_count,
						(SELECT f.covered_seq FROM kora_fold_state f WHERE f.collection = o.collection AND f.record_id = o.record_id) AS covered,
						(SELECT f.covered_op_id FROM kora_fold_state f WHERE f.collection = o.collection AND f.record_id = o.record_id) AS covered_op_id,
						(SELECT f.plan FROM kora_fold_state f WHERE f.collection = o.collection AND f.record_id = o.record_id) AS fold_plan,
						EXISTS (SELECT 1 FROM ${sql.raw(quoteIdent(collection))} c WHERE c.id = o.record_id) AS has_row
					FROM operations o
					WHERE o.collection = ${collection} AND o.record_id > ${cursor}
					GROUP BY o.record_id
					HAVING covered IS NULL OR covered <> MAX(o.delivery_seq) OR NOT EXISTS (
						SELECT 1 FROM operations x WHERE x.id = covered_op_id AND x.delivery_seq = covered
					) OR ${outdatedPlanCondition(sql`fold_plan`, activeStampsOf(stamps, collection))}
					ORDER BY o.record_id
					LIMIT ${FOLD_MIGRATION_BATCH}`,
				)
				if (page.length === 0) break
				cursor = page[page.length - 1]?.record_id ?? cursor
				// Bounded transactions (FOLD_MIGRATION_BATCH_OPERATIONS), each committing its
				// records whole: a killed process resumes at the first record still stale.
				for (const batch of batchesByOperations(page, (row) => Number(row.op_count))) {
					this.accessIndex.renewIfDue()
					const before = report.records
					this.refoldRecords(
						collection,
						batch.map((candidate) => candidate.record_id),
						clean,
						report,
					)
					// The page holds stale records only (the query filters them), so the line
					// counts re-folded records without a total.
					progress.advance(batch.length, report.records - before)
					if (progress.due()) progress.report()
				}
				if (page.length < FOLD_MIGRATION_BATCH) break
			}
			// Affected records with no remaining operation at all (every one quarantined,
			// the insert included): the kept row is their whole history.
			if (!clean) {
				this.db.transaction((tx) => {
					const orphans = tx.all<{ id: string }>(
						sql`SELECT c.id AS id FROM ${sql.raw(quoteIdent(collection))} c
							WHERE NOT EXISTS (SELECT 1 FROM kora_fold_state f WHERE f.collection = ${collection} AND f.record_id = c.id)
							AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.collection = ${collection} AND o.record_id = c.id)`,
					)
					for (const { id } of orphans) {
						if (!isQuarantineAffected(this.quarantine, collection, id)) continue
						const state = this.rebuildAffected(tx, collection, id, null)
						if (!state) continue
						this.writeFoldedRecord(tx, collection, id, state, 0, '')
						report.skippedUnclean++
						report.records++
					}
				})
			}
		}
		progress.finish()
		if (report.skippedUnclean > 0) {
			console.error(
				`[kora] Fold re-materialization: ${report.skippedUnclean} record(s) own quarantined operations (${this.logIntegrity.totalQuarantined} quarantined row(s), see operations_quarantine). Their log is incomplete, so their pre-fold rows were kept as the base their remaining and later operations fold onto. Repair or release the quarantined rows to restore their exact history.`,
			)
		}
		return report
	}

	// ---------------------------------------------------------------------------
	// Query building
	// ---------------------------------------------------------------------------

	private buildSelectQuery(
		collection: string,
		options?: CollectionQueryOptions,
		source: SQL = sql.raw(quoteIdent(collection)),
	): SQL {
		const whereClause = this.buildWhereClause(
			options?.where ?? {},
			options?.includeDeleted ?? false,
			this.schema?.collections[collection],
		)

		// A caller that judges many rows may skip large columns (see CollectionQueryOptions).
		const selected = options?.columns
			? sql.raw(
					['id', ...options.columns, '_created_at', '_updated_at', '_deleted']
						.filter((column, index, all) => all.indexOf(column) === index)
						.map(quoteIdent)
						.join(', '),
				)
			: sql.raw('*')
		const parts: SQL[] = [sql`SELECT ${selected} FROM ${source} WHERE ${whereClause}`]

		// The query contract (query-contract.ts): nulls last, code point order, id breaks ties.
		parts.push(
			sql.raw(
				orderByClause(
					'sqlite',
					options?.orderBy,
					options?.orderDirection,
					options?.orderBy
						? this.schema?.collections[collection]?.fields[options.orderBy]
						: undefined,
				),
			),
		)

		if (options?.limit !== undefined) {
			parts.push(sql` LIMIT ${options.limit}`)
		} else if (options?.offset !== undefined) {
			// SQLite accepts OFFSET only after a LIMIT; -1 is no limit.
			parts.push(sql.raw(' LIMIT -1'))
		}

		if (options?.offset !== undefined) {
			parts.push(sql` OFFSET ${options.offset}`)
		}

		return sql.join(parts, sql.raw(''))
	}

	private buildWhereClause(
		where: Record<string, unknown>,
		includeDeleted: boolean,
		collectionDef?: { fields: Record<string, import('@korajs/core').FieldDescriptor> },
	): SQL {
		const conditions: SQL[] = []

		if (!includeDeleted) {
			conditions.push(sql.raw('_deleted = 0'))
		}

		for (const [key, value] of Object.entries(where)) {
			const column = sql.raw(quoteIdent(key))
			// The query contract (query-contract.ts): null matches a null field.
			if (value === null || value === undefined) {
				conditions.push(sql`${column} IS NULL`)
				continue
			}
			// Filter on the value as the column stores it: a boolean as 0/1, raw strings in
			// their lossless encoding (RT-65).
			const descriptor = collectionDef?.fields[key]
			const param =
				descriptor && !false
					? serializeSqliteFieldValue(value, descriptor)
					: descriptor && isPgRawTextKind(descriptor.kind) && typeof value === 'string'
						? encodePgText(value)
						: value
			conditions.push(sql`${column} = ${param}`)
		}

		if (conditions.length === 0) {
			return sql.raw('1 = 1')
		}

		return sql.join(conditions, sql.raw(' AND '))
	}

	// ---------------------------------------------------------------------------
	// Row deserialization
	// ---------------------------------------------------------------------------

	private deserializeRow(
		row: Record<string, unknown>,
		collectionDef: { fields: Record<string, import('@korajs/core').FieldDescriptor> },
	): MaterializedRecord {
		const record: MaterializedRecord = { id: row.id as string }

		for (const [fieldName, descriptor] of Object.entries(collectionDef.fields)) {
			if (fieldName in row) {
				record[fieldName] = deserializeSqliteFieldValue(row[fieldName], descriptor)
			}
		}

		// Include metadata fields
		if ('_created_at' in row) record._created_at = row._created_at
		if ('_updated_at' in row) record._updated_at = row._updated_at
		// A soft-deleted row (only returned when deleted rows are asked for) says so, so a
		// caller never mistakes the last values the fold keeps on it for a live record.
		if (Number(row._deleted) === 1) record._deleted = 1

		return record
	}

	// ---------------------------------------------------------------------------
	// Fallback materialization (operation replay, no schema)
	// ---------------------------------------------------------------------------

	private materializeFromOpsLog(collection: string): MaterializedRecord[] {
		const ids = this.db.all<{ record_id: string }>(
			sql`SELECT DISTINCT record_id FROM operations WHERE collection = ${collection} ORDER BY record_id`,
		)
		const records: MaterializedRecord[] = []
		for (const { record_id: recordId } of ids) {
			const ops = this.readRecordOperations(this.db, collection, recordId, 0)
			const state = refoldRecord(ops, this.schema ?? EMPTY_FOLD_SCHEMA, this.foldOptions)
			const row = state ? projectFoldState(state, this.foldOptions) : null
			if (row && !row.deleted) records.push({ id: recordId, ...row.values })
		}
		return records
	}

	// ---------------------------------------------------------------------------
	// Table setup
	// ---------------------------------------------------------------------------

	/**
	 * Create the operations and sync_state tables if they don't exist.
	 */
	private ensureTables(): void {
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS operations (
				id TEXT PRIMARY KEY,
				node_id TEXT NOT NULL,
				type TEXT NOT NULL,
				collection TEXT NOT NULL,
				record_id TEXT NOT NULL,
				data TEXT,
				previous_data TEXT,
				atomic_ops TEXT,
				wall_time INTEGER NOT NULL,
				logical INTEGER NOT NULL,
				timestamp_node_id TEXT NOT NULL,
				sequence_number INTEGER NOT NULL,
				causal_deps TEXT NOT NULL DEFAULT '[]',
				schema_version INTEGER NOT NULL,
				received_at INTEGER NOT NULL
			)
		`)

		// Backward-compatible migration: add atomic_ops to operation logs created
		// before atomic-op persistence. Nullable, so existing rows read as "no atomic
		// ops" and keep materializing by last-write-wins exactly as before. SQLite has
		// no ADD COLUMN IF NOT EXISTS, so tolerate the duplicate-column error on re-run.
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN atomic_ops TEXT`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		// Backward-compatible migration: add the delivery_seq column for the gap-free
		// delivery watermark. SQLite has no ADD COLUMN IF NOT EXISTS, so tolerate the
		// duplicate-column error on re-run.
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN delivery_seq INTEGER`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		// Backward-compatible migration: the per-operation scope snapshot (RT-14). Rows
		// written before it are backfilled from the log when the schema is set.
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN scope_snapshot TEXT`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		// Backward-compatible migration (RT-37): the sole-holder flag behind the partial
		// unique index. Existing rows read 0 (outside the index; the append check still
		// judges them as holders).
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN seq_unique INTEGER NOT NULL DEFAULT 0`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		// Content-hash version of the stored id (CORE-1, protocol v2). Null means 1.
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN hash_version INTEGER`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		// Encryption envelope of the operation (protocol v2), stored opaquely (JSON).
		try {
			this.db.run(sql`ALTER TABLE operations ADD COLUMN encrypted TEXT`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}

		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_node_seq ON operations (node_id, sequence_number)
		`)
		// Per-record fold state (W7): the materialized row is projected from it.
		// `covered_seq` / `covered_op_id`: the delivery sequence and id of the record's
		// newest operation merged into it (the state covers every operation up to it).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_fold_state (
				collection TEXT NOT NULL,
				record_id TEXT NOT NULL,
				state TEXT NOT NULL,
				covered_seq INTEGER NOT NULL,
				covered_op_id TEXT NOT NULL DEFAULT '',
				PRIMARY KEY (collection, record_id)
			)
		`)
		// The live-view columns (see live-views.ts): nullable, so an instance that does not
		// know them never writes them, which reads as unknown.
		for (const column of ['lv_through', 'lv_fields']) {
			try {
				this.db.run(sql.raw(`ALTER TABLE kora_fold_state ADD COLUMN ${column} TEXT`))
			} catch {
				// Already there.
			}
		}
		// A pre-release table may lack it; '' never matches an operation id, so such a
		// state is re-folded on its next use.
		try {
			this.db.run(
				sql`ALTER TABLE kora_fold_state ADD COLUMN covered_op_id TEXT NOT NULL DEFAULT ''`,
			)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}
		// The fold plan a state was folded with (a short stamp; '' before it was kept): a
		// state of another plan is re-folded (rolling deploys, see refoldOutdatedRecords).
		try {
			this.db.run(sql`ALTER TABLE kora_fold_state ADD COLUMN plan TEXT NOT NULL DEFAULT ''`)
		} catch (e) {
			const msg = e instanceof Error ? e.message : ''
			const causeMsg = e instanceof Error && e.cause instanceof Error ? e.cause.message : ''
			if (!msg.includes('duplicate column') && !causeMsg.includes('duplicate column')) {
				throw e
			}
		}
		this.db.run(sql`CREATE INDEX IF NOT EXISTS kora_fold_state_plan ON kora_fold_state (plan)`)
		// Blob content hash -> principals that pushed (or first claimed) it (RT-11).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS blob_owners (
				hash TEXT NOT NULL,
				owner TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (hash, owner)
			)
		`)

		// Live-view summaries per record (see live-views.ts). Additive: an instance that
		// does not know the table ignores it, and a summary it leaves behind reads as stale.
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_record_live_views (
				collection TEXT NOT NULL,
				record_id TEXT NOT NULL,
				views TEXT NOT NULL,
				PRIMARY KEY (collection, record_id)
			)
		`)

		// Small key/value store for server-side metadata (snapshot fingerprint, RT-20).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_server_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)
		`)

		// Wrapped end-to-end encryption key records (ENC-1, D4b): salt, KDF parameters and
		// wrapped keys per (owner, keyring). Never a usable key.
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_encryption_keys (
				owner TEXT NOT NULL,
				keyring TEXT NOT NULL,
				revision INTEGER NOT NULL,
				record TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (owner, keyring)
			)
		`)

		// Node id -> principal binding (see claimNode). One row per device node id.
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS node_claims (
				node_id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				claimed_at INTEGER NOT NULL
			)
		`)

		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_delivery_seq ON operations (delivery_seq)
		`)

		// The delivery visibility index (C2): the partition rows, and the two composite
		// indexes on `operations` that serve collection-wide and own-node reads. A table
		// that did not exist is empty whatever the meta rows say (it was dropped, or never
		// built), so the index is rebuilt (see refreshDeliveryPlan).
		this.deliveryTableFresh =
			this.db.all(
				sql`SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'kora_delivery_partitions'`,
			).length === 0
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_delivery_partitions (
				partition_key INTEGER NOT NULL,
				delivery_seq INTEGER NOT NULL,
				PRIMARY KEY (partition_key, delivery_seq)
			) WITHOUT ROWID
		`)
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_collection_delivery ON operations (collection, delivery_seq)
		`)
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_node_delivery ON operations (node_id, delivery_seq)
		`)

		this.db.run(sql`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_seq_unique
			ON operations (delivery_seq)
			WHERE delivery_seq IS NOT NULL
		`)

		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_collection ON operations (collection)
		`)

		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_received ON operations (received_at)
		`)

		// Index for efficient per-record operation lookups during materialization
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_collection_record ON operations (collection, record_id)
		`)
		// A record's newest delivery sequence in one probe (the fold freshness check).
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_collection_record_delivery ON operations (collection, record_id, delivery_seq)
		`)

		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS sync_state (
				node_id TEXT PRIMARY KEY,
				max_sequence_number INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL
			)
		`)

		// What devices last did, for operators. Writers known from before this table start from
		// their last write; a device that only reads appears once it next connects.
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS kora_device_activity (
				node_id TEXT PRIMARY KEY,
				first_seen_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL,
				protocol_version INTEGER,
				delivery_watermark INTEGER
			)
		`)
		// What each device last reported about its own sync (a device-status message). SQLite
		// has no ADD COLUMN IF NOT EXISTS, so the columns present are read first.
		const activityColumns = new Set(
			this.db
				.all<{ name: string }>(sql`PRAGMA table_info(kora_device_activity)`)
				.map((row) => row.name),
		)
		for (const [column, definition] of [
			['health_at', 'INTEGER'],
			['apply_blocked', 'INTEGER'],
			['blocked_code', 'TEXT'],
			['quarantined', 'INTEGER'],
			['pending_operations', 'INTEGER'],
			['held_operations', 'INTEGER'],
			['storage_degraded', 'INTEGER'],
		] as const) {
			if (!activityColumns.has(column))
				this.db.run(sql.raw(`ALTER TABLE kora_device_activity ADD COLUMN ${column} ${definition}`))
		}
		this.db.run(sql`
			INSERT OR IGNORE INTO kora_device_activity (node_id, first_seen_at, last_seen_at)
			SELECT node_id, last_seen_at, last_seen_at FROM sync_state WHERE node_id NOT LIKE ${`${SERVER_NODE_PREFIX}%`}
		`)

		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS delivery_counter (
				id INTEGER PRIMARY KEY,
				value INTEGER NOT NULL
			)
		`)

		// How uploaded operations were resolved without being stored under their sequence
		// (validator `ignore`, terminal refusal, renumbered duplicate; RT-43, RT-47).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS operation_resolutions (
				op_id TEXT PRIMARY KEY,
				node_id TEXT NOT NULL,
				sequence_number INTEGER NOT NULL,
				outcome TEXT NOT NULL,
				code TEXT,
				message TEXT,
				resolved_at INTEGER NOT NULL
			)
		`)
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS idx_resolutions_node_seq
			ON operation_resolutions (node_id, sequence_number)
		`)
		// The membership index (access rules): one row per membership interval. The
		// `_kora_` prefix cannot collide with a collection table (collection names start
		// with a letter).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS _kora_access_memberships (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id TEXT NOT NULL,
				group_key TEXT NOT NULL,
				source TEXT NOT NULL,
				record_id TEXT NOT NULL,
				role TEXT NOT NULL,
				expires_at INTEGER,
				joined_seq INTEGER NOT NULL,
				role_seq INTEGER,
				left_seq INTEGER
			)
		`)
		// role_seq arrived after the table first shipped (canaries): add it to older
		// databases.
		const membershipColumns = this.db.all<{ name: string }>(
			sql`PRAGMA table_info(_kora_access_memberships)`,
		)
		if (!membershipColumns.some((column) => column.name === 'role_seq')) {
			this.db.run(sql`ALTER TABLE _kora_access_memberships ADD COLUMN role_seq INTEGER`)
		}
		// NULL role_seq (rows indexed before the column) is resolved by the next reconcile.
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS _kora_access_memberships_user
			ON _kora_access_memberships (user_id, left_seq)
		`)
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS _kora_access_memberships_record
			ON _kora_access_memberships (record_id) WHERE left_seq IS NULL
		`)
		this.db.run(sql`
			CREATE INDEX IF NOT EXISTS _kora_access_memberships_group
			ON _kora_access_memberships (group_key) WHERE left_seq IS NULL
		`)
		this.db.run(sql`
			CREATE UNIQUE INDEX IF NOT EXISTS _kora_access_memberships_open
			ON _kora_access_memberships (user_id, group_key, source, record_id)
			WHERE left_seq IS NULL
		`)

		// (node, sequence) held by more than one operation: legacy pairs (RT-48).
		this.db.run(sql`
			CREATE TABLE IF NOT EXISTS sequence_pairs (
				node_id TEXT NOT NULL,
				sequence_number INTEGER NOT NULL,
				PRIMARY KEY (node_id, sequence_number)
			)
		`)

		this.backfillDeliverySequence()
		this.sequenceEpoch = this.ensureSequenceEnforcement()
		this.backfillSequencePairs()
		this.logIntegrity = this.scanLogIntegrityOnce()
		this.quarantine = buildQuarantineScope(
			this.db
				.all<{ row_json: string }>(sql`SELECT row_json FROM operations_quarantine`)
				.map((row) => row.row_json),
		)
	}

	/**
	 * The startup log-integrity scan's result (W8 step 0): rows that could not be read
	 * back into an operation are moved to `operations_quarantine` once per database,
	 * before any fold reads them.
	 */
	getLogIntegrityReport(): ServerLogIntegrityReport {
		return { ...this.logIntegrity, quarantined: [...this.logIntegrity.quarantined] }
	}

	private scanLogIntegrityOnce(): ServerLogIntegrityReport {
		this.db.run(sql.raw(SERVER_LOG_QUARANTINE_DDL))
		const report: ServerLogIntegrityReport = {
			checkedRows: 0,
			quarantined: [],
			ran: false,
			totalQuarantined: 0,
		}
		const done = this.db.all<{ value: string }>(
			sql`SELECT value FROM kora_server_meta WHERE key = ${SERVER_LOG_INTEGRITY_META_KEY}`,
		)
		if (done.length === 0) {
			report.ran = true
			const bad: Array<{
				rowid: number
				row: ServerOperationRow
				problem: string
				detail: string
			}> = []
			let after = 0
			for (;;) {
				const page = this.db.all<ServerOperationRow & { __rowid: number }>(
					sql`SELECT rowid AS __rowid, id, node_id, type, collection, record_id, data, previous_data, atomic_ops, wall_time, logical, timestamp_node_id, sequence_number, causal_deps, schema_version FROM operations WHERE rowid > ${after} ORDER BY rowid LIMIT 1000`,
				)
				for (const { __rowid, ...row } of page) {
					report.checkedRows++
					const verdict = checkServerOperationRow(row)
					if (verdict) bad.push({ rowid: __rowid, row, ...verdict })
				}
				if (page.length < 1000) break
				after = page[page.length - 1]?.__rowid ?? after
			}
			const now = Date.now()
			this.db.transaction((tx) => {
				for (const entry of bad) {
					const id = typeof entry.row.id === 'string' ? entry.row.id : `rowid:${entry.rowid}`
					tx.run(
						sql`INSERT OR REPLACE INTO operations_quarantine (id, problem, detail, row_json, quarantined_at) VALUES (${id}, ${entry.problem}, ${entry.detail}, ${quarantineRowJson(entry.row)}, ${now})`,
					)
					// Its index rows go with it, in the same transaction.
					tx.run(
						sql`DELETE FROM kora_delivery_partitions WHERE delivery_seq = (SELECT delivery_seq FROM operations WHERE rowid = ${entry.rowid})`,
					)
					tx.run(sql`DELETE FROM operations WHERE rowid = ${entry.rowid}`)
					report.quarantined.push({ operationId: id, problem: entry.problem, detail: entry.detail })
				}
				tx.run(
					sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SERVER_LOG_INTEGRITY_META_KEY}, ${String(now)})`,
				)
			})
			if (bad.length > 0) {
				console.warn(
					`[kora] Log integrity: ${bad.length} unreadable operation row(s) moved to operations_quarantine.`,
				)
			}
		}
		const total = this.db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM operations_quarantine`)
		report.totalQuarantined = Number(total[0]?.n ?? 0)
		return report
	}

	/**
	 * Index the legacy pairs already in the log once (history written before the
	 * `sequence_pairs` table existed); appends maintain it from then on.
	 */
	private backfillSequencePairs(): void {
		this.db.transaction((tx) => {
			const done = tx.all<{ value: string }>(
				sql`SELECT value FROM kora_server_meta WHERE key = ${SEQUENCE_PAIRS_BACKFILLED_KEY}`,
			)
			if (done.length > 0) return
			tx.run(sql.raw(BACKFILL_SEQUENCE_PAIRS_SQL))
			tx.run(
				sql`INSERT OR REPLACE INTO kora_server_meta (key, value) VALUES (${SEQUENCE_PAIRS_BACKFILLED_KEY}, '1')`,
			)
		})
	}

	/**
	 * Record the sequence-enforcement epoch on the first start of this release (the log's
	 * highest delivery sequence then; see {@link SEQUENCE_ENFORCEMENT_EPOCH_KEY}) and
	 * back the append check with the partial unique index over sole-holder rows
	 * ({@link NODE_SEQ_UNIQUE_INDEX}), which therefore always exists: a legacy duplicate
	 * pair is stored unflagged. Replaces the earlier indexes (a full one, created only
	 * when the log had no duplicates, and one over the rows past the epoch, which a
	 * legacy client's pair would violate). Runs in one write transaction, so stores
	 * sharing a file agree on the epoch.
	 */
	private ensureSequenceEnforcement(): number {
		return this.db.transaction((tx) => {
			tx.run(
				sql`INSERT OR IGNORE INTO kora_server_meta (key, value)
					SELECT ${SEQUENCE_ENFORCEMENT_EPOCH_KEY}, CAST(COALESCE(MAX(delivery_seq), 0) AS TEXT) FROM operations`,
			)
			const stored = tx.all<{ value: string }>(
				sql`SELECT value FROM kora_server_meta WHERE key = ${SEQUENCE_ENFORCEMENT_EPOCH_KEY}`,
			)[0]?.value
			// Absent only if the row could not be written: enforce everything (epoch 0).
			const epoch = stored === undefined ? 0 : Number(stored)
			if (!Number.isSafeInteger(epoch) || epoch < 0) {
				throw new Error(
					`kora_server_meta.${SEQUENCE_ENFORCEMENT_EPOCH_KEY} holds "${String(stored)}", not a delivery sequence. Restore it from a backup or delete the row to re-derive it.`,
				)
			}
			for (const superseded of SUPERSEDED_NODE_SEQ_UNIQUE_INDEXES) {
				tx.run(sql.raw(`DROP INDEX IF EXISTS ${superseded}`))
			}
			// A row is flagged only when nothing held its sequence at insert, so flagged
			// duplicates can come only from outside writes (a manual edit, an older release
			// writing into this file). Before (re)creating the index, unflag them: they stay
			// stored and judged by the append check, and the index creation cannot fail.
			const indexed = tx.all<{ name: string }>(
				sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${NODE_SEQ_UNIQUE_INDEX}`,
			)
			if (indexed.length === 0) {
				tx.run(sql`
					UPDATE operations SET seq_unique = 0
					WHERE seq_unique = 1 AND EXISTS (
						SELECT 1 FROM operations other
						WHERE other.node_id = operations.node_id
							AND other.sequence_number = operations.sequence_number
							AND other.id <> operations.id
					)
				`)
			}
			tx.run(
				sql.raw(
					`CREATE UNIQUE INDEX IF NOT EXISTS ${NODE_SEQ_UNIQUE_INDEX} ON operations (node_id, sequence_number) WHERE seq_unique = 1`,
				),
			)
			return epoch
		})
	}

	/**
	 * Assign delivery sequences to any operations written before the column existed,
	 * then seed the durable counter from the current max. Ordered by
	 * (received_at, sequence_number, id) so the backfill is deterministic and stable
	 * across restarts. A one-time migration: after it runs, all rows have a value.
	 */
	private backfillDeliverySequence(): void {
		this.db.transaction((tx) => {
			const maxRow = tx.all<{ m: number | null }>(
				sql`SELECT MAX(delivery_seq) AS m FROM operations`,
			)
			let next = maxRow[0]?.m ?? 0
			const nullRows = tx.all<{ id: string }>(
				sql`SELECT id FROM operations WHERE delivery_seq IS NULL ORDER BY received_at ASC, sequence_number ASC, id ASC`,
			)
			for (const row of nullRows) {
				next += 1
				tx.run(sql`UPDATE operations SET delivery_seq = ${next} WHERE id = ${row.id}`)
			}
			tx.insert(deliveryCounter)
				.values({ id: 1, value: next })
				.onConflictDoUpdate({
					target: deliveryCounter.id,
					set: {
						value: sql`MAX(${deliveryCounter.value}, ${next})`,
					},
				})
				.run()
		})
	}

	/**
	 * Reads the index generation and the rebuild markers inside `tx` (under the write
	 * lock) into this instance's view, so a write is judged, and what it triggers relayed,
	 * against the index state another process sharing the file committed.
	 */
	private refreshAccessIndexView(tx: BetterSQLite3Database): void {
		if (!this.schema?.access) return
		const readToken = this.accessIndex.beginRead()
		const meta = tx.all<{ key: string; value: string }>(
			sql`SELECT key, value FROM kora_server_meta WHERE key = ${ACCESS_INDEX_GENERATION_KEY}
				OR substr(key, 1, ${ACCESS_INDEX_REBUILDING_PREFIX.length}) = ${ACCESS_INDEX_REBUILDING_PREFIX}`,
		)
		this.accessIndex.seen(
			meta.find((row) => row.key === ACCESS_INDEX_GENERATION_KEY)?.value ?? null,
			meta.some((row) => row.key.startsWith(ACCESS_INDEX_REBUILDING_PREFIX)),
			readToken,
		)
	}

	/**
	 * Reserve the next delivery sequence inside the append transaction. SQLite locks
	 * the database for the write transaction, and this counter row keeps sequence
	 * allocation shared by every SqliteServerStore instance using the same file.
	 */
	private nextDeliverySeq(tx: BetterSQLite3Database): number {
		this.refreshAccessIndexView(tx)
		const rows = tx
			.update(deliveryCounter)
			.set({ value: sql`${deliveryCounter.value} + 1` })
			.where(eq(deliveryCounter.id, 1))
			.returning({ value: deliveryCounter.value })
			.all()
		const value = rows[0]?.value
		if (value === undefined || value === null) {
			throw new Error(
				'delivery_counter row (id=1) is missing; the operations log cannot assign delivery sequences',
			)
		}
		return value
	}

	// ---------------------------------------------------------------------------
	// Operation serialization
	// ---------------------------------------------------------------------------

	/**
	 * @param soleHolder - Nothing else held the (node, sequence) at insert: the row is
	 *   flagged `seq_unique` and covered by {@link NODE_SEQ_UNIQUE_INDEX}. False for a
	 *   legacy pair's second operation and for restored backup rows.
	 */
	private serializeOperation(
		op: Operation,
		receivedAt: number,
		deliverySeq: number,
		soleHolder = false,
	): typeof operations.$inferInsert {
		return {
			id: op.id,
			nodeId: op.nodeId,
			type: op.type,
			collection: op.collection,
			recordId: op.recordId,
			data: op.data !== null ? JSON.stringify(op.data) : null,
			previousData: op.previousData !== null ? JSON.stringify(op.previousData) : null,
			atomicOps:
				op.atomicOps && Object.keys(op.atomicOps).length > 0 ? JSON.stringify(op.atomicOps) : null,
			wallTime: op.timestamp.wallTime,
			logical: op.timestamp.logical,
			timestampNodeId: op.timestamp.nodeId,
			sequenceNumber: op.sequenceNumber,
			causalDeps: JSON.stringify(op.causalDeps),
			schemaVersion: op.schemaVersion,
			receivedAt,
			deliverySeq,
			seqUnique: soleHolder ? 1 : 0,
			hashVersion: op.hashVersion ?? null,
			encrypted: envelopeColumn(op),
		}
	}

	private deserializeOperation(row: typeof operations.$inferSelect): Operation {
		const atomicOps =
			row.atomicOps != null ? (JSON.parse(row.atomicOps) as Record<string, AtomicOp>) : undefined
		const encrypted = parseEnvelopeColumn(row.encrypted)
		return {
			id: row.id,
			nodeId: row.nodeId,
			type: row.type as Operation['type'],
			collection: row.collection,
			recordId: row.recordId,
			data: row.data !== null ? JSON.parse(row.data) : null,
			previousData: row.previousData !== null ? JSON.parse(row.previousData) : null,
			timestamp: {
				wallTime: row.wallTime,
				logical: row.logical,
				nodeId: row.timestampNodeId,
			},
			sequenceNumber: row.sequenceNumber,
			causalDeps: JSON.parse(row.causalDeps),
			schemaVersion: row.schemaVersion,
			...(atomicOps ? { atomicOps } : {}),
			...(row.hashVersion === 1 || row.hashVersion === 2 ? { hashVersion: row.hashVersion } : {}),
			...(encrypted !== undefined ? { encrypted } : {}),
		}
	}

	// ---------------------------------------------------------------------------
	// Assertions
	// ---------------------------------------------------------------------------

	private assertOpen(): void {
		// A call made from inside one still running (see track) completes: close() waits
		// for that outer call, so the connection is still open. Work a finished call left
		// behind (a detached timer or promise inherits its context) is refused like any
		// other call after close().
		if (this.closed && !this.insideRunningCall()) {
			throw new Error('SqliteServerStore is closed')
		}
	}

	/** Whether the current async context is inside a call of this store that is still running. */
	private insideRunningCall(): boolean {
		for (let frame = IN_STORE_CALL.getStore() ?? null; frame; frame = frame.parent) {
			if (frame.store === this.callToken && frame.running) return true
		}
		return false
	}

	private assertSchema(): void {
		if (!this.schema) {
			throw new Error(
				'Schema not set. Call setSchema() before using queryCollection/findRecord/countCollection.',
			)
		}
	}

	private assertCollection(collection: string): void {
		const schema = this.schema as SchemaDefinition
		if (!schema.collections[collection]) {
			throw new Error(
				`Unknown collection "${collection}". Available: ${Object.keys(schema.collections).join(', ')}`,
			)
		}
	}
}

/**
 * Creates a SqliteServerStore with a file-backed or in-memory database.
 * Handles database creation, Drizzle wrapping, and table setup.
 *
 * @param options - Configuration options
 * @param options.filename - Path to SQLite database file. Defaults to ':memory:' for testing.
 * @param options.nodeId - Deprecated (a plain id becomes a legacy authoritative id). Leave
 *   unset: the server authors under the persisted `kora:server:<deployment>:<instance>`.
 * @param options.instanceId - Optional stable instance id
 * @returns A ready-to-use SqliteServerStore
 *
 * @example
 * ```typescript
 * import { createSqliteServerStore } from '@korajs/server'
 *
 * const store = createSqliteServerStore({ filename: './kora-server.db' })
 *
 * // Optional: enable materialized collection tables for fast queries
 * await store.setSchema(mySchema)
 *
 * const server = createKoraServer({ store, port: 3001 })
 * ```
 */
export function createSqliteServerStore(
	options: {
		filename?: string
	} & ServerIdentityOptions,
): SqliteServerStore {
	// better-sqlite3 is a native CJS addon — use esmRequire (from createRequire)
	// so this works in both ESM and CJS contexts.
	const Database = esmRequire('better-sqlite3')
	const { drizzle } = esmRequire('drizzle-orm/better-sqlite3')

	const filename = options.filename ?? ':memory:'
	ensureDatabaseDirectory(filename)
	const sqlite = new Database(filename)

	// Enable WAL mode for better concurrent read/write performance
	sqlite.pragma('journal_mode = WAL')

	const db = drizzle(sqlite)
	let store: SqliteServerStore
	try {
		store = new SqliteServerStore(db, options.nodeId, {
			...(options.authoritativeNodeIds
				? { authoritativeNodeIds: options.authoritativeNodeIds }
				: {}),
			...(options.revokedAuthoritativeNodeIds
				? { revokedAuthoritativeNodeIds: options.revokedAuthoritativeNodeIds }
				: {}),
			...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
		})
	} catch (error) {
		// The store never existed to own the handle: do not leak it (or its file lock).
		sqlite.close()
		throw error
	}
	// This function opened the connection, so the store owns it and close() releases it
	// (file handle, WAL checkpoint). A store built on a caller's connection leaves it open.
	OWNED_CONNECTIONS.set(store, () => sqlite.close())
	return store
}

/**
 * Create the directory a SQLite database file lives in, so a default such as
 * `./.kora/kora-server.db` works on a fresh checkout. In-memory databases and `file:`
 * URIs are left alone.
 */
function ensureDatabaseDirectory(filename: string): void {
	if (filename === '' || filename === ':memory:' || filename.startsWith('file:')) return
	mkdirSync(dirname(filename), { recursive: true })
}

/**
 * True when a rebuild marker's lease (its value: `<expiry, epoch ms>|<lease token>`) has
 * run out at `now`.
 */
function markerLeaseExpired(value: string, now: number): boolean {
	const expiry = value.split('|')[0] ?? ''
	return !/^[0-9]+$/.test(expiry) || Number(expiry) < now
}

/** A renewal that matched fewer markers than it held: another process took some over. */
function reportLostLeases(keys: readonly string[], renewed: number): void {
	if (renewed >= keys.length) return
	console.warn(
		`[kora] ${keys.length - renewed} membership index rebuild marker(s) of this process were taken over by another process (its lease ran out). That process completes the rebuild; this one no longer clears them.`,
	)
}

/** A field value as a SQLite column round trip leaves it (what `readStoredRow` returns). */
function storedSqliteFieldValue(
	value: unknown,
	descriptor: import('@korajs/core').FieldDescriptor,
): unknown {
	return deserializeSqliteFieldValue(serializeSqliteFieldValue(value, descriptor), descriptor)
}
