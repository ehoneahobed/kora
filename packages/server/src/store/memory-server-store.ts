import type {
	FoldState,
	HLCTimestamp,
	Operation,
	OperationTransform,
	RecordFieldVersions,
	SchemaDefinition,
	VersionVector,
} from '@korajs/core'
import { HybridLogicalClock, assertOperationTransformCoverage } from '@korajs/core'
import { groupKey, parseGroupKey } from '@korajs/core/internal'
import type { ApplyResult } from '@korajs/sync'
import { AccessIndexReadiness } from '../access/access-index-readiness'
import {
	type GroupRecordState,
	type IndexedRecord,
	type MembershipInterval,
	applyMembershipChanges,
	desiredMemberships,
	feedsMembershipIndex,
	groupDeletionChanged,
	hasMembershipChanges,
	intervalBelongsTo,
	membershipIndexFingerprint,
	mergeAccessCollectionsEver,
	newAccessIndexGeneration,
	opensFromStart,
	parseMembershipIndexFingerprint,
	reconcileIndex,
	reconcileRecord,
	writeAffectsGroupMembers,
} from '../access/membership-index'
import { UplinkAuthorizationError } from '../scopes/server-scope-filter'
import {
	DELIVERY_PARTITION_BACKFILL_CHUNK,
	type DeliveryIndexRead,
	type DeliveryPartitionOverrides,
	type DeliveryPartitionPlan,
	type DeliverySources,
	MAX_DELIVERY_SOURCES,
	deliverySourceCount,
	deriveDeliveryPartitionPlan,
	mergeSequences,
	tombstonePartitionKeysOf,
} from './delivery-partitions'
import {
	MAX_LIVE_VIEW_FIELDS,
	type RecordLiveViews,
	type RecordLiveViewsState,
	advanceLiveViews,
	emptyLiveViews,
	liveViewChangeNeeded,
	liveViewFieldsKey,
	liveViewTrackingFor,
	liveViewsAccountFor,
	normalizeFields,
} from './live-views'
import { validateFieldName } from './materialization'
import { compareRecordsForQuery } from './query-contract'
import {
	EMPTY_FOLD_SCHEMA,
	REFOLD_REQUIRED,
	type ServerFoldOptions,
	foldFieldVersions,
	foldedResult,
	materializedValues,
	mergeIntoFoldState,
	projectFoldState,
	refoldRecord,
	serverFoldOptions,
	serverFoldPlanFingerprint,
} from './record-fold'
import {
	TombstoneStartCache,
	replayRecordHistory,
	replayScopeSnapshots,
	resolveTombstoneStart,
	scopeFieldNames,
	scopeSnapshotFingerprint,
	scopeSnapshotOf,
	scopeValuesOf,
} from './scope-snapshot'
import {
	type AuthorityHistory,
	deriveKeyedServerOpId,
	generateDeploymentId,
	generateDerivationSecret,
	parseIdentityOptions,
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
	OperationScopeSnapshot,
	ResultingRecord,
	ServerSchemaOptions,
	ServerStore,
	StoreTransactionResult,
	StoreTransactionRun,
} from './server-store'
import {
	MAX_RESOLUTION_MESSAGE_LENGTH,
	RELEASED_NODE_OWNER,
	SequenceConflictError,
	judgeSequenceHolders,
	reportLegacyPair,
} from './server-store'
import type { StoredOperationKey } from './server-store'
import {
	FULL_RESYNC_COUNTER_KEY,
	type FullResyncState,
	type FullResyncTarget,
	type WithheldRecord,
	fullResyncDoneKey,
	fullResyncNodeKey,
	fullResyncUserKey,
	newestFullResyncToken,
	parseWithheldDeliveryKey,
	withheldDeliveryKey,
	withheldDeliveryPrefix,
} from './server-store'
import { type StagedBlobOwner, WriteGate, stagingBlobOwners } from './write-gate'

/**
 * Drop resolutions above their node's entry in `vector` (absent: every one), and every
 * `stored-elsewhere` resolution whose operation is not in the restored log (RT-51).
 */
function pruneResolutionsPastLog(
	resolutions: Map<string, OperationResolution>,
	vector: ReadonlyMap<string, number>,
	storedIds: ReadonlyMap<string, unknown>,
): void {
	for (const [id, resolution] of resolutions) {
		if (resolution.sequenceNumber > (vector.get(resolution.nodeId) ?? 0)) {
			resolutions.delete(id)
		} else if (resolution.outcome === 'stored-elsewhere' && !storedIds.has(id)) {
			resolutions.delete(id)
		}
	}
}

/** Key of a node's sequence number in {@link MemoryServerStore}'s sequence index. */
function sequenceKey(nodeId: string, sequenceNumber: number): string {
	return `${nodeId}\u0000${String(sequenceNumber)}`
}

/** Key of a record in {@link MemoryServerStore}'s per-record indexes. */
function recordKey(collection: string, recordId: string): string {
	return `${collection}\u0000${recordId}`
}

/** Options for {@link MemoryServerStore}. */
export interface MemoryServerStoreOptions {
	/**
	 * Node ids, besides this store's own, whose operations win
	 * `merge('server-authoritative')` fields (legacy server node ids). Every
	 * `kora:server:` node id is authoritative without being listed.
	 */
	authoritativeNodeIds?: string[]
	/** Revoked explicit authorities (see `ServerIdentityOptions.revokedAuthoritativeNodeIds`). */
	revokedAuthoritativeNodeIds?: string[]
	/** Instance id within the deployment (see `ServerIdentityOptions.instanceId`). */
	instanceId?: string
}

/**
 * In-memory server store for testing and quick prototyping.
 * Not suitable for production — data does not survive process restart.
 *
 * When a schema is set via setSchema(), maintains materialized records
 * in-memory for efficient queries.
 */
export class MemoryServerStore implements ServerStore {
	private readonly nodeId: string
	/** Serializes operation writes behind a transaction in progress (`transact`). */
	private readonly writeGate = new WriteGate()
	private readonly operations: Operation[] = []
	private readonly operationIndex = new Map<string, Operation>()
	/** (nodeId, sequenceNumber) -> the id of the operation holding it (W3 step 4). */
	/** (node, sequence) -> ids holding it, in store order (several only for a legacy pair). */
	private readonly operationIdsBySequence = new Map<string, string[]>()
	/** Node -> sequences held by more than one operation (legacy pairs, RT-48). */
	private readonly pairSequencesByNode = new Map<string, Set<number>>()
	/** Operation id -> how it was resolved without being stored (RT-43, RT-47). */
	private readonly resolutions = new Map<string, OperationResolution>()
	private readonly versionVector: Map<string, number> = new Map()
	/**
	 * Server-assigned delivery sequence per operation id. Single-process, so a plain
	 * counter incremented at insert time gives commit-order delivery sequence with no
	 * gaps. `operations` is kept in insertion (== delivery) order, so a delivery scan
	 * is a forward walk.
	 */
	private readonly deliverySeqByOpId = new Map<string, number>()
	private deliverySeqCounter = 0
	private schema: SchemaDefinition | null = null

	/** Node id -> the authenticated principal that claimed it (see claimNode). */
	private readonly nodeOwners = new Map<string, string>()
	/** Node id -> through where its author itself had sent its operations (reserveNodeForAuthor). */
	private readonly authorThrough = new Map<string, number>()
	/** Full-resync requests and completions (forceFullResync), by meta key. */
	private readonly fullResyncMeta = new Map<string, string>()
	/** Withheld deliveries (RT-115), keyed by withheldDeliveryKey. */
	private readonly withheldDeliveries = new Set<string>()
	/** Operation id -> scope snapshot captured at apply time (RT-14). */
	private readonly scopeSnapshots = new Map<string, OperationScopeSnapshot>()
	/** Live-view summaries by record (see live-views.ts), and each collection's fields. */
	private readonly liveViews = new Map<string, RecordLiveViews>()
	private readonly liveViewFields = new Map<string, string[]>()
	/** Per record: the newest operation its summary accounts for, and the summary's fields. */
	private readonly liveViewThrough = new Map<string, string>()
	private readonly liveViewTracked = new Map<string, string>()
	/** Fields the current snapshots were captured with (RT-20). */
	private snapshotFingerprint: string | null = null
	/** Extra partition fields declared by the server (`deliveryPartitions`). */
	private deliveryOverrides: DeliveryPartitionOverrides = {}
	/** The delivery visibility index's partition plan under the current schema. */
	private deliveryPlan: DeliveryPartitionPlan | null = null
	/** Fingerprint recorded with the index (the memory store's `kora_server_meta`). */
	private deliveryFingerprint: string | null = null
	/**
	 * The delivery visibility index: per partition key an append-only ascending list of
	 * delivery sequences (read by binary search, like `getOperationsAfterDelivery`).
	 */
	private readonly partitionRows = new Map<bigint, number[]>()
	/** Every sequence at or below this has its rows (the contiguous frontier). */
	private partitionThrough = 0
	/** Blob content hash -> owners that pushed or first claimed it (RT-11). */
	private readonly blobOwners = new Map<string, Set<string>>()
	/** Wrapped encryption key records (ENC-1): owner + keyring -> record JSON and revision. */
	private readonly encryptionKeyRecords = new Map<string, EncryptionKeyRecordRow>()

	/** Materialized records: collection -> recordId -> record data */
	private readonly materializedRecords = new Map<string, Map<string, MaterializedRecord>>()
	/** The membership index (access rules), kept in step with every apply. */
	private membershipIntervals: MembershipInterval[] = []
	/** Every collection that has ever had access rules here. */
	private accessCollectionsEver: string[] = []
	/** See ACCESS_INDEX_GENERATION_KEY: null until the first restore. */
	private accessIndexGeneration_: string | null = null
	/** The highest delivery sequence an index reconcile reserved. */
	private accessFrontier = 0
	/** What the index was built from; a change rebuilds it from the records. */
	private membershipFingerprint = ''
	/** Fold state per materialized record (W7): rows are projected from it. */
	private readonly foldStates = new Map<string, FoldState>()
	/** Every operation of a record, in store (delivery) order. */
	private readonly recordOps = new Map<string, Operation[]>()
	private readonly authoritativeNodeIds: string[]
	/** Legacy and configured authorities (the `kora:server:` prefix needs no listing). */
	private readonly explicitAuthorities: string[]
	/** Explicit authority over time: revoked and ever-held ids (RT-81). */
	private readonly authorityHistory: AuthorityHistory
	private foldOptions: ServerFoldOptions
	/** Schema transforms the fold applies (transforms at fold time, RT-84). */
	private operationTransforms: readonly OperationTransform[] = []

	private closed = false
	/**
	 * Sequence-enforcement epoch (see SEQUENCE_ENFORCEMENT_EPOCH_KEY). A memory store
	 * starts empty under this release, so 0: every holder was stored under enforcement.
	 * A replace-mode backup import moves it to the restored log's end.
	 */
	private sequenceEpoch = 0

	/** Derivation secret of server-derived ids (RT-64). Per process: nothing persists. */
	private readonly derivationSecret = generateDerivationSecret()

	/**
	 * @param nodeId - Deprecated: a plain id is recorded as a legacy authoritative id; a
	 *   `kora:server:` id is used verbatim. Leave unset: the store authors under
	 *   `kora:server:<deployment>:<instance>` (a fresh deployment per process, since a
	 *   memory store persists nothing).
	 * @param options - Extra authoritative ids and the instance id
	 */
	constructor(nodeId?: string, options: MemoryServerStoreOptions = {}) {
		const configured = parseIdentityOptions({
			...(nodeId !== undefined ? { nodeId } : {}),
			...options,
		})
		this.nodeId =
			configured.verbatimNodeId ??
			serverNodeIdFor(generateDeploymentId(), configured.instanceId ?? '1')
		// A memory store persists nothing: its history is this configuration (RT-81).
		this.authorityHistory = resolveAuthorityHistory({
			legacy: [],
			configured,
			persistedEver: [],
			persistedRevoked: [],
			ownNodeId: this.nodeId,
		})
		this.explicitAuthorities = this.authorityHistory.explicitAuthorities
		this.authoritativeNodeIds = [this.nodeId, ...this.explicitAuthorities]
		this.foldOptions = serverFoldOptions(this.explicitAuthorities)
	}

	async deriveServerOperationId(
		parentOpId: string,
		ruleId: string,
		targetRecordId: string,
	): Promise<string> {
		return deriveKeyedServerOpId(this.derivationSecret, parentOpId, ruleId, targetRecordId)
	}

	getAuthoritativeNodeIds(): string[] {
		return [...this.authoritativeNodeIds]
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

	getVersionVector(): VersionVector {
		return new Map(this.versionVector)
	}

	getNodeId(): string {
		return this.nodeId
	}

	/** Whether the membership index may judge access rules (see AccessIndexReadiness). */
	/** Capability grants are checked inside the write's transaction (`liveGroupsOf`). */
	readonly reportsLiveGroups = true
	private readonly accessIndex = new AccessIndexReadiness()

	/**
	 * See {@link ServerStore.isAccessIndexReady}: the memory store rebuilds synchronously,
	 * so it is not ready only after a rebuild failed part-way.
	 */
	isAccessIndexReady(): boolean {
		return this.accessIndex.isReady()
	}

	/** See {@link ServerStore.accessIndexGeneration}. */
	accessIndexGeneration(): string | null {
		return this.accessIndexGeneration_
	}

	getSchema(): SchemaDefinition | null {
		return this.schema
	}

	async setSchema(schema: SchemaDefinition, options: ServerSchemaOptions = {}): Promise<void> {
		// A new schema can decide a deletion differently.
		this.tombstoneStarts.clear()
		// Behind any transaction in progress; a failure after installing the schema leaves
		// access rules out of force until a rebuild succeeds.
		try {
			await this.writeGate.run(() =>
				this.accessIndex.holdSync((mutated) => this.installSchema(schema, options, mutated)),
			)
		} finally {
			this.tombstoneStarts.clear()
		}
	}

	private installSchema(
		schema: SchemaDefinition,
		options: ServerSchemaOptions,
		mutated: () => void,
	): void {
		this.assertOpen()
		// Refuse transforms that cannot read the stored log BEFORE anything changes (RT-103).
		assertOperationTransformCoverage(
			this.operations.map((op) => op.schemaVersion),
			schema.version,
			options.operationTransforms ?? this.operationTransforms,
			'memory server store',
		)
		this.schema = schema
		mutated()
		if (options.operationTransforms !== undefined) {
			this.operationTransforms = [...options.operationTransforms]
			this.foldOptions = serverFoldOptions(this.explicitAuthorities, this.operationTransforms)
		}

		// Initialize collection maps
		for (const collectionName of Object.keys(schema.collections)) {
			if (!this.materializedRecords.has(collectionName)) {
				this.materializedRecords.set(collectionName, new Map())
			}
		}

		// Backfill from existing operations
		this.backfillAllCollections()
		// A change in the fields snapshots capture invalidates every snapshot (RT-20).
		const fingerprint = scopeSnapshotFingerprint(schema)
		if (fingerprint !== this.snapshotFingerprint) {
			this.scopeSnapshots.clear()
			this.liveViews.clear()
			this.liveViewThrough.clear()
			this.liveViewTracked.clear()
			this.snapshotFingerprint = fingerprint
			this.backfillScopeSnapshots()
			this.rebuildAllLiveViews()
		}
		this.backfillScopeSnapshots()
		this.reconcileMembershipIndex()
		if (options.deliveryPartitions !== undefined)
			this.deliveryOverrides = options.deliveryPartitions
		this.refreshDeliveryPlan()
	}

	/**
	 * Derive the delivery partition plan from the schema and the declared overrides. A
	 * plan whose fingerprint differs from the one the index was built under resets it
	 * (frontier back to 0, rows dropped) and the log is indexed again.
	 */
	private refreshDeliveryPlan(): void {
		if (!this.schema) return
		const plan = deriveDeliveryPartitionPlan(this.schema, this.deliveryOverrides)
		const changed = this.deliveryFingerprint !== plan.fingerprint
		this.deliveryPlan = plan
		this.deliveryFingerprint = plan.fingerprint
		if (changed) this.resetDeliveryPartitions()
		this.backfillDeliveryChunk(Number.POSITIVE_INFINITY)
	}

	/**
	 * Move the contiguous frontier to `sequence` when it stands at `sequence - 1` (the
	 * write that took the sequence, or a reconcile that reserved it, is synchronous, so no
	 * other write interleaves).
	 */
	private advanceDeliveryThrough(sequence: number): void {
		if (this.deliveryPlan !== null && this.partitionThrough === sequence - 1) {
			this.partitionThrough = sequence
		}
	}

	/** Drop every index row and record that nothing is covered. */
	private resetDeliveryPartitions(): void {
		this.partitionRows.clear()
		this.partitionThrough = 0
	}

	/**
	 * Index the next chunk of operations above the frontier and advance it. A chunk
	 * shorter than the limit reaches the end of the log, so the frontier moves to the
	 * delivery counter (sequences reserved without an operation are covered too).
	 *
	 * @returns Operations indexed
	 */
	private backfillDeliveryChunk(limit: number): number {
		if (!this.deliveryPlan) return 0
		let indexed = 0
		let last = this.partitionThrough
		for (const op of this.operations) {
			const sequence = this.deliverySeqByOpId.get(op.id) ?? 0
			if (sequence <= this.partitionThrough) continue
			if (indexed >= limit) break
			this.writeDeliveryRows(
				op.collection,
				sequence,
				this.scopeSnapshots.get(op.id) ?? null,
				op.recordId,
			)
			indexed += 1
			last = sequence
		}
		this.partitionThrough = indexed < limit ? Math.max(this.deliverySeqCounter, last) : last
		return indexed
	}

	/** File an operation under the keys its scope snapshot gives (see `partitionKeysOf`). */
	private writeDeliveryRows(
		collection: string,
		deliverySequence: number,
		snapshot: OperationScopeSnapshot | null,
		recordId?: string,
	): void {
		const plan = this.deliveryPlan
		if (!plan) return
		// A tombstoning operation is also filed under the record's earlier partitions
		// (see tombstonePartitionKeysOf).
		const prior: Array<OperationScopeSnapshot | null> = []
		if (snapshot?.deleted === true && recordId !== undefined) {
			for (const earlier of this.operations) {
				if (earlier.collection !== collection || earlier.recordId !== recordId) continue
				if ((this.deliverySeqByOpId.get(earlier.id) ?? 0) >= deliverySequence) continue
				prior.push(this.scopeSnapshots.get(earlier.id) ?? null)
			}
		}
		for (const key of tombstonePartitionKeysOf(plan, collection, snapshot, prior)) {
			const rows = this.partitionRows.get(key)
			if (!rows) this.partitionRows.set(key, [deliverySequence])
			else if ((rows[rows.length - 1] ?? 0) < deliverySequence) rows.push(deliverySequence)
			else if (!rows.includes(deliverySequence)) {
				rows.push(deliverySequence)
				rows.sort((a, b) => a - b)
			}
		}
	}

	async setDeliveryPartitions(overrides: DeliveryPartitionOverrides): Promise<void> {
		this.assertOpen()
		this.deliveryOverrides = overrides
		this.refreshDeliveryPlan()
	}

	async backfillDeliveryPartitions(
		maxChunks = Number.POSITIVE_INFINITY,
		chunkSize = DELIVERY_PARTITION_BACKFILL_CHUNK,
	): Promise<number> {
		this.assertOpen()
		let total = 0
		for (let chunk = 0; chunk < maxChunks; chunk++) {
			const indexed = this.backfillDeliveryChunk(chunkSize)
			if (indexed === 0) break
			total += indexed
		}
		return total
	}

	async whenDeliveryIndexIdle(): Promise<void> {}

	async getDeliveryPartitionState(): Promise<DeliveryPartitionState> {
		this.assertOpen()
		return {
			fingerprint: this.deliveryFingerprint,
			planFingerprint: this.deliveryPlan?.fingerprint ?? null,
			through: this.partitionThrough,
			epoch: null,
			usable:
				this.deliveryPlan !== null && this.deliveryFingerprint === this.deliveryPlan.fingerprint,
		}
	}

	/**
	 * Make the membership index match the records (after a schema change, a re-fold or a
	 * restore). Intervals of memberships that still hold keep their `joinedSeq`; one of a
	 * newly indexed collection opens from the start; anything else changes at the current
	 * delivery sequence.
	 */
	private reconcileMembershipIndex(): void {
		const access = this.schema?.access
		const records: IndexedRecord[] = []
		for (const [collection, rows] of this.materializedRecords) {
			if (!feedsMembershipIndex(access, collection)) continue
			for (const [recordId, row] of rows)
				records.push(this.indexedRecord(collection, recordId, row))
		}
		const open = this.membershipIntervals.filter((interval) => interval.leftSeq === null)
		const changes = reconcileIndex(
			access,
			records,
			open,
			parseMembershipIndexFingerprint(this.membershipFingerprint),
		)
		this.accessCollectionsEver = mergeAccessCollectionsEver(
			JSON.stringify(this.accessCollectionsEver),
			access,
		).collections
		if (hasMembershipChanges(changes)) {
			// No operation carries a reconcile: it takes a delivery sequence of its own.
			this.deliverySeqCounter += 1
			const reserved = this.deliverySeqCounter
			this.advanceDeliveryThrough(reserved)
			this.membershipIntervals = applyMembershipChanges(this.membershipIntervals, changes, reserved)
			this.accessFrontier = reserved
			if (opensFromStart(changes)) this.accessIndexGeneration_ = newAccessIndexGeneration()
		}
		this.membershipFingerprint = membershipIndexFingerprint(access)
		this.accessIndex.rebuilt(this.accessIndexGeneration_, false, [])
	}

	async getAccessIndexState(): Promise<AccessIndexState> {
		this.assertOpen()
		return {
			frontier: this.accessFrontier,
			accessCollectionsEver: [...this.accessCollectionsEver],
			generation: this.accessIndexGeneration_,
		}
	}

	/** Whether a record exists and is live or deleted. */
	private groupState(collection: string, recordId: string): GroupRecordState {
		const row = this.materializedRecords.get(collection)?.get(recordId)
		if (!row) return 'absent'
		return row._deleted === 1 ? 'deleted' : 'live'
	}

	/** Reconcile one record's open intervals with what it holds now, at the current sequence. */
	private reconcileRecordMemberships(collection: string, recordId: string): void {
		const access = this.schema?.access
		const open = this.membershipIntervals.filter(
			(interval) =>
				interval.leftSeq === null && intervalBelongsTo(access, interval, collection, recordId),
		)
		const row = this.materializedRecords.get(collection)?.get(recordId) ?? null
		this.membershipIntervals = applyMembershipChanges(
			this.membershipIntervals,
			reconcileRecord(
				open,
				desiredMemberships(access, this.indexedRecord(collection, recordId, row), (group) => {
					const parsed = parseGroupKey(group)
					return (
						parsed !== null &&
						this.materializedRecords.get(parsed.collection)?.get(parsed.id)?._deleted === 1
					)
				}),
			),
			this.deliverySeqCounter,
		)
	}

	private indexedRecord(
		collection: string,
		recordId: string,
		row: MaterializedRecord | null | undefined,
	): IndexedRecord {
		return {
			collection,
			recordId,
			// Full values: the scope snapshot drops strings over 512 characters.
			values: row ? { ...row, id: recordId } : null,
			deleted: row?._deleted === 1,
		}
	}

	async getExpiredMembershipIntervals(now: number, limit: number): Promise<MembershipInterval[]> {
		this.assertOpen()
		return this.membershipIntervals
			.filter(
				(i) =>
					i.leftSeq === null &&
					i.source === 'membership' &&
					i.expiresAt !== null &&
					i.expiresAt <= now,
			)
			.sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0))
			.slice(0, limit)
			.map((interval) => ({ ...interval }))
	}

	async getMembershipIntervals(userId: string): Promise<MembershipInterval[]> {
		this.assertOpen()
		return this.membershipIntervals
			.filter((interval) => interval.userId === userId)
			.map((interval) => ({ ...interval }))
	}

	getOperationTransforms(): readonly OperationTransform[] {
		return this.operationTransforms
	}

	async setOperationTransforms(transforms: readonly OperationTransform[]): Promise<void> {
		this.assertOpen()
		if (this.schema) {
			assertOperationTransformCoverage(
				this.operations.map((op) => op.schemaVersion),
				this.schema.version,
				transforms,
				'memory server store',
			)
		}
		await this.writeGate.run(() =>
			this.accessIndex.holdSync((mutated) => {
				const retry = this.accessIndex.isStuck()
				const before = this.schema
					? serverFoldPlanFingerprint(
							this.schema,
							this.explicitAuthorities,
							this.operationTransforms,
						)
					: null
				this.operationTransforms = [...transforms]
				this.foldOptions = serverFoldOptions(this.explicitAuthorities, this.operationTransforms)
				mutated()
				// The views changed: every record is re-folded from its log (RT-84). After a
				// re-fold that failed part-way, a retry with the same transforms re-folds too.
				if (
					this.schema &&
					(retry ||
						before !==
							serverFoldPlanFingerprint(
								this.schema,
								this.explicitAuthorities,
								this.operationTransforms,
							))
				) {
					this.backfillAllCollections()
					// Re-folded values may change who holds which membership.
					this.reconcileMembershipIndex()
				}
			}),
		)
	}

	async applyRemoteOperation(op: Operation, options?: ApplyRemoteOptions): Promise<ApplyResult> {
		this.assertOpen()
		// Behind any transaction in progress (`transact`).
		return this.writeGate.run(() => this.applyRemoteOperationNow(op, options))
	}

	async transact(run: StoreTransactionRun): Promise<StoreTransactionResult> {
		this.assertOpen()
		return this.writeGate.run(async () => {
			// Single process: everything else waits at the gate, so the decision reads the
			// store directly. Blob owners it adds are staged and written with its operations.
			const staged: StagedBlobOwner[] = []
			const ops = await run(stagingBlobOwners(this, staged))
			if (ops === null) return { committed: false, applied: [] }
			const result = this.commitTransaction(ops)
			for (const change of staged) {
				const owners = this.blobOwners.get(change.hash)
				if (change.kind === 'claim' && owners && owners.size > 0) continue
				if (owners) owners.add(change.owner)
				else this.blobOwners.set(change.hash, new Set([change.owner]))
			}
			return result
		})
	}

	/** Commit a transaction's operations: every one checked before any is written. */
	private commitTransaction(ops: readonly Operation[]): StoreTransactionResult {
		{
			// Check every operation before writing any, so the set is all or nothing: a
			// built operation is new (fresh id, reserved sequence), so a clash means none
			// of it may be written.
			const batchIds = new Set<string>()
			const batchSequences = new Map<string, string>()
			for (const op of ops) {
				// Against the store and against the earlier operations of this batch.
				if (this.operationIndex.has(op.id) || batchIds.has(op.id)) {
					throw new SequenceConflictError(op, op.id)
				}
				const key = sequenceKey(op.nodeId, op.sequenceNumber)
				const batchHolder = batchSequences.get(key)
				if (batchHolder !== undefined) throw new SequenceConflictError(op, batchHolder)
				batchIds.add(op.id)
				batchSequences.set(key, op.id)
				const holders =
					this.operationIdsBySequence.get(sequenceKey(op.nodeId, op.sequenceNumber)) ?? []
				const verdict = judgeSequenceHolders(
					op,
					holders.map((id) => ({ id, deliverySequence: this.deliverySeqByOpId.get(id) ?? 1 })),
					this.sequenceEpoch,
					{},
				)
				if (verdict.verdict === 'conflict') throw new SequenceConflictError(op, verdict.holderId)
			}
			for (const op of ops) this.applyRemoteOperationNow(op, undefined)
			return { committed: true, applied: [...ops] }
		}
	}

	private applyRemoteOperationNow(op: Operation, options?: ApplyRemoteOptions): ApplyResult {
		// Content-addressed dedup: same id = same content
		if (this.operationIndex.has(op.id)) {
			return 'duplicate'
		}
		// A different operation under the same (node, sequence) is refused (W3 step 4),
		// unless the writer is a legacy client or every holder predates the epoch (RT-37).
		const holders = this.operationIdsBySequence.get(sequenceKey(op.nodeId, op.sequenceNumber)) ?? []
		const decision = judgeSequenceHolders(
			op,
			holders.map((id) => ({ id, deliverySequence: this.deliverySeqByOpId.get(id) ?? 1 })),
			this.sequenceEpoch,
			{ legacySequenceWriter: options?.legacySequenceWriter === true },
		)
		if (decision.verdict === 'conflict') throw new SequenceConflictError(op, decision.holderId)

		// Authorization re-check against the row as stored right now. Everything from
		// here to the write is synchronous, so no other writer can interleave.
		if (options?.authorize) {
			const decision = options.authorize(this.readStoredRow(op.collection, op.recordId), {
				...(options.previewResult ? { resulting: this.foldPreview(op) } : {}),
				...(options.liveGroupsOf
					? {
							liveGroups: this.liveGroupsOf(options.liveGroupsOf, options.liveGroupsSince),
						}
					: {}),
				memberships: options.membershipsFor
					? this.membershipIntervals.filter((i) => i.userId === options.membershipsFor)
					: [],
			})
			if (!decision.allowed) {
				throw new UplinkAuthorizationError(decision.code, decision.message, {
					operationId: op.id,
					collection: op.collection,
					recordId: op.recordId,
				})
			}
		}

		const materialized = this.schema?.collections[op.collection] !== undefined
		const pre = materialized ? this.scopeValuesBefore(op.collection, op.recordId) : null
		// A group record's state before the write: its members change only on a deletion
		// or a revival.
		const groupBefore = writeAffectsGroupMembers(this.schema?.access, op.collection)
			? this.groupState(op.collection, op.recordId)
			: null

		this.operations.push(op)
		this.operationIndex.set(op.id, op)
		this.addSequenceHolder(op)
		this.addRecordOp(op)

		// Assign the next delivery sequence in commit order (single-process: no race).
		this.deliverySeqCounter += 1
		this.deliverySeqByOpId.set(op.id, this.deliverySeqCounter)

		// Advance version vector
		const currentSeq = this.versionVector.get(op.nodeId) ?? 0
		if (op.sequenceNumber > currentSeq) {
			this.versionVector.set(op.nodeId, op.sequenceNumber)
		}

		// Dual-write: update materialized records if schema is set
		if (materialized) {
			this.mergeIntoRecord(op)
			// The record's scope values around this write, from the store's own rows.
			const row = this.materializedRecords.get(op.collection)?.get(op.recordId) ?? null
			const post = scopeValuesOf(this.schema, op.collection, op.recordId, row)
			const snapshot = scopeSnapshotOf(pre, post, row?._deleted === 1)
			this.scopeSnapshots.set(op.id, snapshot)
			this.advanceRecordLiveViews(op, this.deliverySeqCounter, snapshot)
			// The membership index moves with the write (same synchronous step): the
			// record's open intervals are reconciled with what it holds now.
			const access = this.schema?.access
			if (feedsMembershipIndex(access, op.collection)) {
				this.reconcileRecordMemberships(op.collection, op.recordId)
				// A group record deleted or revived: its members' rows hold nothing or hold again.
				if (
					access?.memberships &&
					groupBefore !== null &&
					groupDeletionChanged(groupBefore, this.groupState(op.collection, op.recordId))
				) {
					const group = groupKey(op.collection, op.recordId)
					for (const [recordId, member] of this.materializedRecords.get(access.memberships) ?? []) {
						if (member.group === group)
							this.reconcileRecordMemberships(access.memberships, recordId)
					}
				}
			}
		}

		// The index rows are written with the operation and its snapshot, in the same
		// synchronous step: a reader never sees one without the other.
		this.writeDeliveryRows(
			op.collection,
			this.deliverySeqCounter,
			materialized ? (this.scopeSnapshots.get(op.id) ?? null) : null,
			op.recordId,
		)
		this.advanceDeliveryThrough(this.deliverySeqCounter)

		reportLegacyPair(op, decision, options)
		return 'applied'
	}

	private addSequenceHolder(op: Operation): void {
		const key = sequenceKey(op.nodeId, op.sequenceNumber)
		const ids = this.operationIdsBySequence.get(key)
		if (ids) {
			ids.push(op.id)
			let pairs = this.pairSequencesByNode.get(op.nodeId)
			if (!pairs) {
				pairs = new Set()
				this.pairSequencesByNode.set(op.nodeId, pairs)
			}
			pairs.add(op.sequenceNumber)
		} else this.operationIdsBySequence.set(key, [op.id])
	}

	async getSequencePairOperations(nodeId: string, throughSequence: number): Promise<Operation[]> {
		this.assertOpen()
		const sequences = [...(this.pairSequencesByNode.get(nodeId) ?? [])]
			.filter((seq) => seq <= throughSequence)
			.sort((a, b) => a - b)
		const result: Operation[] = []
		for (const seq of sequences) {
			for (const id of this.operationIdsBySequence.get(sequenceKey(nodeId, seq)) ?? []) {
				const op = this.operationIndex.get(id)
				if (op) result.push(op)
			}
		}
		return result
	}

	async recordOperationResolution(resolution: OperationResolution): Promise<void> {
		this.assertOpen()
		if (this.resolutions.has(resolution.operationId)) return
		this.resolutions.set(resolution.operationId, {
			...resolution,
			message: resolution.message?.slice(0, MAX_RESOLUTION_MESSAGE_LENGTH) ?? null,
		})
	}

	async findOperationResolutions(
		nodeId: string,
		ids: string[],
	): Promise<Map<string, OperationResolution>> {
		this.assertOpen()
		const found = new Map<string, OperationResolution>()
		for (const id of ids) {
			const resolution = this.resolutions.get(id)
			if (resolution && resolution.nodeId === nodeId) found.set(id, { ...resolution })
		}
		return found
	}

	async deleteOperationResolution(nodeId: string, operationId: string): Promise<void> {
		this.assertOpen()
		if (this.resolutions.get(operationId)?.nodeId === nodeId) this.resolutions.delete(operationId)
	}

	async getResolvedThrough(nodeId: string): Promise<number> {
		this.assertOpen()
		let max = 0
		for (const resolution of this.resolutions.values()) {
			if (resolution.nodeId === nodeId && resolution.sequenceNumber > max) {
				max = resolution.sequenceNumber
			}
		}
		return max
	}

	async findStoredOperations(ids: string[]): Promise<Map<string, StoredOperationKey>> {
		this.assertOpen()
		const found = new Map<string, StoredOperationKey>()
		for (const id of ids) {
			const op = this.operationIndex.get(id)
			if (!op) continue
			const deliverySequence = this.deliverySeqByOpId.get(id)
			found.set(id, {
				nodeId: op.nodeId,
				sequenceNumber: op.sequenceNumber,
				...(deliverySequence === undefined ? {} : { deliverySequence }),
			})
		}
		return found
	}

	async getOperationScopeSnapshots(
		operationIds: string[],
	): Promise<Map<string, OperationScopeSnapshot>> {
		this.assertOpen()
		const result = new Map<string, OperationScopeSnapshot>()
		for (const id of operationIds) {
			const snapshot = this.scopeSnapshots.get(id)
			if (snapshot) result.set(id, snapshot)
		}
		return result
	}

	async getRecordLatestTimestamp(
		collection: string,
		recordId: string,
	): Promise<HLCTimestamp | null> {
		this.assertOpen()
		let latest: HLCTimestamp | null = null
		for (const op of this.recordOps.get(recordKey(collection, recordId)) ?? []) {
			if (latest === null || HybridLogicalClock.compare(op.timestamp, latest) > 0) {
				latest = op.timestamp
			}
		}
		return latest
	}

	async getNewestTimestamp(): Promise<HLCTimestamp | null> {
		this.assertOpen()
		let newest: HLCTimestamp | null = null
		for (const ops of this.recordOps.values()) {
			for (const op of ops) {
				if (newest === null || HybridLogicalClock.compare(op.timestamp, newest) > 0) {
					newest = op.timestamp
				}
			}
		}
		return newest
	}

	async getRecordFieldVersions(
		collection: string,
		recordId: string,
	): Promise<RecordFieldVersions | null> {
		this.assertOpen()
		return foldFieldVersions(this.readFoldState(collection, recordId))
	}

	async getRecordFoldState(collection: string, recordId: string): Promise<FoldState | null> {
		this.assertOpen()
		return this.readFoldState(collection, recordId)
	}

	async getRecordFoldStates(
		collection: string,
		recordIds: readonly string[],
	): Promise<Map<string, FoldState>> {
		this.assertOpen()
		const states = new Map<string, FoldState>()
		for (const recordId of recordIds) {
			const state = this.readFoldState(collection, recordId)
			if (state) states.set(recordId, state)
		}
		return states
	}

	async getRecordOperations(collection: string, recordId: string): Promise<Operation[]> {
		this.assertOpen()
		return [...(this.recordOps.get(recordKey(collection, recordId)) ?? [])]
	}

	async registerLiveViewFields(collection: string, fields: readonly string[]): Promise<void> {
		this.assertOpen()
		const schema = this.schema
		if (!schema?.collections[collection]) return
		// Only scalar fields of the schema can be tracked.
		const scalar = scopeFieldNames(schema, collection)
		const current = this.liveViewFields.get(collection) ?? []
		const merged = normalizeFields([...current, ...fields.filter((field) => scalar.has(field))])
		if (
			merged.length === 0 ||
			merged.length > MAX_LIVE_VIEW_FIELDS ||
			liveViewFieldsKey(merged) === liveViewFieldsKey(current)
		) {
			return
		}
		this.liveViewFields.set(collection, merged)
		// Single process: every record of the collection is rebuilt at once.
		for (const ops of this.recordOps.values()) {
			const first = ops[0]
			if (first?.collection === collection) this.rebuildLiveViews(collection, first.recordId)
		}
	}

	async getRecordLiveViews(
		collection: string,
		recordIds: readonly string[],
	): Promise<Map<string, RecordLiveViewsState>> {
		this.assertOpen()
		const result = new Map<string, RecordLiveViewsState>()
		for (const recordId of recordIds) {
			const key = recordKey(collection, recordId)
			const views = this.liveViews.get(key)
			if (!views) continue
			const ops = this.recordOps.get(key) ?? []
			const last = ops[ops.length - 1]
			result.set(recordId, {
				views,
				current: liveViewsAccountFor(this.liveViewThrough.get(key), last?.id, last?.id),
				coveredSeq: last ? (this.deliverySeqByOpId.get(last.id) ?? 0) : 0,
			})
		}
		return result
	}

	requestLiveViewRebuild(collection: string, recordId: string): void {
		if (this.closed || !this.liveViewFields.has(collection)) return
		this.rebuildLiveViews(collection, recordId)
	}

	async whenLiveViewsIdle(): Promise<void> {}

	/** Decided deletion starts shared by every session (see TombstoneStartCache). */
	private readonly tombstoneStarts = new TombstoneStartCache()

	async getTombstoneStart(
		collection: string,
		recordId: string,
		operationId: string,
	): Promise<number | null> {
		this.assertOpen()
		const schema = this.schema
		const before = this.deliverySeqByOpId.get(operationId)
		if (!schema || before === undefined) return null
		const history = (this.recordOps.get(recordKey(collection, recordId)) ?? [])
			.map((operation) => ({
				operation,
				deliverySequence: this.deliverySeqByOpId.get(operation.id) ?? 0,
				scopeSnapshot: this.scopeSnapshots.get(operation.id) ?? null,
			}))
			.filter((entry) => entry.deliverySequence < before)
			.sort((a, b) => a.deliverySequence - b.deliverySequence)
		return this.tombstoneStarts.resolve(
			TombstoneStartCache.key(collection, recordId, operationId, before),
			() =>
				resolveTombstoneStart(
					schema,
					collection,
					recordId,
					this.foldOptions,
					async (limit) =>
						history
							.slice(-limit)
							.reverse()
							.map((entry) => ({
								seq: entry.deliverySequence,
								deleted: entry.scopeSnapshot?.deleted,
							})),
					async (afterSeq, limit) =>
						history.filter((entry) => entry.deliverySequence > afterSeq).slice(0, limit),
				),
		)
	}

	/**
	 * Maintain the record's live-view summary with a just-applied operation (the same
	 * rules as the SQL stores: see liveViewTrackingFor and liveViewChangeNeeded).
	 */
	private advanceRecordLiveViews(
		op: Operation,
		seq: number,
		snapshot: OperationScopeSnapshot,
	): void {
		const key = recordKey(op.collection, op.recordId)
		const ops = this.recordOps.get(key) ?? []
		const previous = ops.length >= 2 ? (ops[ops.length - 2] ?? null) : null
		const through = this.liveViewThrough.get(key)
		const write = liveViewTrackingFor(
			through === undefined && ops.length <= 1
				? null
				: { lvThrough: through ?? null, lvFields: this.liveViewTracked.get(key) ?? null },
			previous?.id ?? null,
			op.id,
			this.liveViewFields.get(op.collection) ?? null,
		)
		if (write.columns) {
			this.liveViewThrough.set(key, write.columns.through)
			this.liveViewTracked.set(key, write.columns.fields)
		}
		if (write.stale) this.requestLiveViewRebuild(op.collection, op.recordId)
		const tracking = write.tracking
		if (!tracking || !liveViewChangeNeeded(tracking, op, snapshot)) return
		const views = tracking.created ? emptyLiveViews(tracking.fields) : this.liveViews.get(key)
		if (!views) {
			this.liveViewThrough.delete(key)
			return
		}
		this.liveViews.set(
			key,
			advanceLiveViews(views, {
				seq,
				op,
				live: snapshot.post !== null && snapshot.deleted === false,
				values: snapshot.post,
			}),
		)
	}

	/** Rebuild every record's summary for the collections that have tracked fields. */
	private rebuildAllLiveViews(): void {
		for (const ops of this.recordOps.values()) {
			const first = ops[0]
			if (first && this.liveViewFields.has(first.collection)) {
				this.rebuildLiveViews(first.collection, first.recordId)
			}
		}
	}

	/** Rebuild one record's summary (and fill its snapshots' tombstone state) from its log. */
	private rebuildLiveViews(collection: string, recordId: string): void {
		const schema = this.schema
		const fields = this.liveViewFields.get(collection)
		if (!schema || !fields || !schema.collections[collection]) return
		const key = recordKey(collection, recordId)
		const ops = this.recordOps.get(key) ?? []
		const last = ops[ops.length - 1]
		if (!last) return
		const replayed = replayRecordHistory(
			schema,
			collection,
			recordId,
			ops.map((operation) => ({
				operation,
				deliverySequence: this.deliverySeqByOpId.get(operation.id) ?? 0,
			})),
			this.foldOptions,
			fields,
		)
		for (const [id, snapshot] of replayed.snapshots) {
			if (this.scopeSnapshots.get(id)?.deleted === undefined) this.scopeSnapshots.set(id, snapshot)
		}
		if (!replayed.views) return
		this.liveViews.set(key, replayed.views)
		this.liveViewThrough.set(key, last.id)
		this.liveViewTracked.set(key, liveViewFieldsKey(fields))
	}

	async previewOperation(op: Operation): Promise<MaterializedRecord | null> {
		this.assertOpen()
		const row = this.foldPreview(op)
		if (!row || row.deleted) return null
		return { ...row.values, id: op.recordId }
	}

	/** The record `op` leaves, folded onto the stored state (nothing is written). */
	private foldPreview(op: Operation): ResultingRecord | null {
		const schema = this.schema ?? EMPTY_FOLD_SCHEMA
		const current = this.readFoldState(op.collection, op.recordId)
		const merged = mergeIntoFoldState(current, [op], schema, this.foldOptions)
		const state =
			merged === REFOLD_REQUIRED
				? refoldRecord(
						[...(this.recordOps.get(recordKey(op.collection, op.recordId)) ?? []), op],
						schema,
						this.foldOptions,
					)
				: merged
		// Materialized exactly as writeRecord persists it (schema defaults included).
		return foldedResult(
			state,
			this.schema?.collections[op.collection]?.fields,
			this.foldOptions,
			(value) => value,
			true,
		)
	}

	/**
	 * The record's fold state: the stored one for a materialized collection, else
	 * folded from the record's operations (a collection outside the schema).
	 */
	private readFoldState(collection: string, recordId: string): FoldState | null {
		const key = recordKey(collection, recordId)
		const stored = this.foldStates.get(key)
		if (stored) return stored
		const ops = this.recordOps.get(key)
		if (!ops || ops.length === 0) return null
		return refoldRecord(ops, this.schema ?? EMPTY_FOLD_SCHEMA, this.foldOptions)
	}

	private addRecordOp(op: Operation): void {
		const key = recordKey(op.collection, op.recordId)
		const list = this.recordOps.get(key)
		if (list) list.push(op)
		else this.recordOps.set(key, [op])
	}

	async recordBlobOwner(hash: string, owner: string): Promise<void> {
		this.assertOpen()
		return this.writeGate.run(() => this.recordBlobOwnerNow(hash, owner))
	}

	private async recordBlobOwnerNow(hash: string, owner: string): Promise<void> {
		let owners = this.blobOwners.get(hash)
		if (!owners) {
			owners = new Set()
			this.blobOwners.set(hash, owners)
		}
		owners.add(owner)
	}

	async getBlobOwners(hashes: string[]): Promise<Map<string, string[]>> {
		this.assertOpen()
		return new Map(hashes.map((hash) => [hash, [...(this.blobOwners.get(hash) ?? [])]]))
	}

	async claimBlobIfUnowned(hash: string, owner: string): Promise<boolean> {
		this.assertOpen()
		// Behind any transaction in progress, which may have staged a claim of the hash.
		return this.writeGate.run(() => this.claimBlobIfUnownedNow(hash, owner))
	}

	private async claimBlobIfUnownedNow(hash: string, owner: string): Promise<boolean> {
		const owners = this.blobOwners.get(hash)
		if (owners && owners.size > 0) return owners.has(owner)
		this.blobOwners.set(hash, new Set([owner]))
		return true
	}

	/** Scope values of a live record before a write; null when absent or deleted. */
	private scopeValuesBefore(collection: string, recordId: string): Record<string, unknown> | null {
		const row = this.materializedRecords.get(collection)?.get(recordId)
		if (!row || row._deleted === 1) return null
		return scopeValuesOf(this.schema, collection, recordId, row)
	}

	/**
	 * Rebuild missing scope snapshots from the log (migration from a store without
	 * them, or a replace-mode backup import), replaying each record in commit order.
	 */
	private backfillScopeSnapshots(): void {
		const schema = this.schema
		if (!schema) return
		for (const ops of this.recordOps.values()) {
			const first = ops[0]
			if (!first || !schema.collections[first.collection]) continue
			if (ops.every((op) => this.scopeSnapshots.has(op.id))) continue
			const replayed = replayScopeSnapshots(
				schema,
				first.collection,
				first.recordId,
				ops,
				this.foldOptions,
			)
			for (const [id, snapshot] of replayed) {
				if (!this.scopeSnapshots.has(id)) this.scopeSnapshots.set(id, snapshot)
			}
		}
	}

	async getOperationRange(nodeId: string, fromSeq: number, toSeq: number): Promise<Operation[]> {
		this.assertOpen()

		return this.operations
			.filter(
				(op) => op.nodeId === nodeId && op.sequenceNumber >= fromSeq && op.sequenceNumber <= toSeq,
			)
			.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
	}

	async getOperationCount(): Promise<number> {
		this.assertOpen()
		return this.operations.length
	}

	async getMaxDeliverySequence(): Promise<number> {
		this.assertOpen()
		return this.deliverySeqCounter
	}

	async getDeliveryAnchor(throughDeliverySequence: number): Promise<string | null> {
		this.assertOpen()
		// `operations` is in delivery order, so the newest one at or below is found from the end.
		for (let index = this.operations.length - 1; index >= 0; index--) {
			const operation = this.operations[index]
			if (operation && (this.deliverySeqByOpId.get(operation.id) ?? 0) <= throughDeliverySequence) {
				return operation.id
			}
		}
		return null
	}

	async getOperationsAfterDelivery(
		afterDeliverySequence: number,
		limit: number,
	): Promise<DeliveredOperation[]> {
		this.assertOpen()
		const result: DeliveredOperation[] = []
		if (limit <= 0) return result
		// `operations` is in delivery order (sequences increase along the array), so seek
		// the first entry past the cursor by binary search instead of walking from the
		// head on every chunk (SRV-5: a full scan was quadratic in the log size).
		let low = 0
		let high = this.operations.length
		while (low < high) {
			const mid = (low + high) >>> 1
			const candidate = this.operations[mid]
			const sequence = candidate ? (this.deliverySeqByOpId.get(candidate.id) ?? 0) : 0
			if (sequence > afterDeliverySequence) high = mid
			else low = mid + 1
		}
		for (let index = low; index < this.operations.length; index++) {
			const op = this.operations[index] as Operation
			const deliverySequence = this.deliverySeqByOpId.get(op.id) ?? 0
			// The guard keeps this correct even if the ordering invariant ever weakens.
			if (deliverySequence <= afterDeliverySequence) continue
			result.push({
				operation: op,
				deliverySequence,
				scopeSnapshot: this.scopeSnapshots.get(op.id) ?? null,
			})
			if (result.length >= limit) break
		}
		return result
	}

	getDeliveryPartitionPlan(): DeliveryPartitionPlan | null {
		return this.deliveryPlan
	}

	async getOperationsAfterDeliveryIn(
		sources: DeliverySources,
		afterDeliverySequence: number,
		limit: number,
	): Promise<DeliveryIndexRead> {
		this.assertOpen()
		const unusable: DeliveryIndexRead = {
			operations: [],
			complete: false,
			coveredThrough: afterDeliverySequence,
		}
		const state = await this.getDeliveryPartitionState()
		// Superset invariant: an index that is not the stored plan's, or too wide a read, is
		// never trusted; the caller falls back to the global scan.
		if (!state.usable || deliverySourceCount(sources) > MAX_DELIVERY_SOURCES) return unusable
		// Read before the lists, so everything at or below it was indexed when it is read.
		const through = this.partitionThrough
		const coveredThrough = Math.max(afterDeliverySequence, through)
		if (limit <= 0 || through <= afterDeliverySequence) {
			return { operations: [], complete: true, coveredThrough }
		}
		const lists: number[][] = []
		for (const key of sources.partitionKeys) {
			const rows = this.partitionRows.get(key) ?? []
			let low = 0
			let high = rows.length
			while (low < high) {
				const mid = (low + high) >>> 1
				if ((rows[mid] ?? 0) > afterDeliverySequence) high = mid
				else low = mid + 1
			}
			const picked: number[] = []
			for (let i = low; i < rows.length && picked.length < limit; i++) {
				const value = rows[i] ?? 0
				if (value > through) break
				picked.push(value)
			}
			lists.push(picked)
		}
		if (sources.collections.length > 0 || sources.nodeIds.length > 0) {
			const collections = new Set(sources.collections)
			const nodes = new Set(sources.nodeIds)
			const picked: number[] = []
			for (
				let i = this.firstIndexAfterDelivery(afterDeliverySequence);
				i < this.operations.length;
				i++
			) {
				const op = this.operations[i] as Operation
				const sequence = this.deliverySeqByOpId.get(op.id) ?? 0
				if (sequence > through || picked.length >= limit) break
				if (
					sequence > afterDeliverySequence &&
					(collections.has(op.collection) || nodes.has(op.nodeId))
				) {
					picked.push(sequence)
				}
			}
			lists.push(picked)
		}
		const result: DeliveredOperation[] = []
		for (const sequence of mergeSequences(lists, limit)) {
			const op = this.operations[this.firstIndexAfterDelivery(sequence - 1)]
			if (!op || this.deliverySeqByOpId.get(op.id) !== sequence) continue
			result.push({
				operation: op,
				deliverySequence: sequence,
				scopeSnapshot: this.scopeSnapshots.get(op.id) ?? null,
			})
		}
		return { operations: result, complete: true, coveredThrough }
	}

	/** Index of the first operation with a delivery sequence above `sequence` (binary search). */
	private firstIndexAfterDelivery(sequence: number): number {
		let low = 0
		let high = this.operations.length
		while (low < high) {
			const mid = (low + high) >>> 1
			const candidate = this.operations[mid]
			const value = candidate ? (this.deliverySeqByOpId.get(candidate.id) ?? 0) : 0
			if (value > sequence) high = mid
			else low = mid + 1
		}
		return low
	}

	async materializeCollection(collection: string): Promise<MaterializedRecord[]> {
		this.assertOpen()

		// Fast path: if schema is set, read from materialized records
		if (this.schema?.collections[collection]) {
			return this.queryCollection(collection)
		}

		// Fallback: replay operations
		return this.materializeFromOps(collection)
	}

	async getNodeIdsAfterDelivery(afterDeliverySequence: number): Promise<string[]> {
		this.assertOpen()
		const nodes = new Set<string>()
		for (const op of this.operations) {
			if ((this.deliverySeqByOpId.get(op.id) ?? 0) > afterDeliverySequence) nodes.add(op.nodeId)
		}
		return [...nodes]
	}

	async findRecordsByIds(
		collection: string,
		ids: string[],
	): Promise<Map<string, MaterializedRecord>> {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)
		const records = this.materializedRecords.get(collection)
		const result = new Map<string, MaterializedRecord>()
		for (const id of ids) {
			const record = records?.get(id)
			if (record) result.set(id, { ...record })
		}
		return result
	}

	async readCollectionPage(
		collection: string,
		options: CollectionPageOptions,
	): Promise<MaterializedRecord[]> {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)
		const { anyOf, after = null, limit } = options
		const filters = anyOf?.map((filter) =>
			Object.entries(filter).map(([field, values]) => {
				validateFieldName(collection, field, this.schema as SchemaDefinition)
				return { field, values: new Set<unknown>(values) }
			}),
		)
		const found: MaterializedRecord[] = []
		for (const record of this.materializedRecords.get(collection)?.values() ?? []) {
			if (record._deleted === 1 || (after !== null && record.id <= after)) continue
			if (
				filters &&
				!filters.some((filter) => filter.every((f) => f.values.has(record[f.field])))
			) {
				continue
			}
			found.push(record)
		}
		return found
			.sort((a, b) => (a.id < b.id ? -1 : 1))
			.slice(0, limit)
			.map(({ _deleted: _, ...record }) => record as MaterializedRecord)
	}

	async recordsWithEncryptedOperations(
		collection: string,
		ids: readonly string[],
	): Promise<Set<string>> {
		this.assertOpen()
		const sealed = new Set<string>()
		for (const id of ids) {
			const ops = this.recordOps.get(recordKey(collection, id))
			if (ops?.some((op) => op.encrypted !== undefined)) sealed.add(id)
		}
		return sealed
	}

	async queryCollection(
		collection: string,
		options?: CollectionQueryOptions,
	): Promise<MaterializedRecord[]> {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)

		// Validate field names
		const schema = this.schema as SchemaDefinition
		if (options?.where) {
			for (const key of Object.keys(options.where)) {
				validateFieldName(collection, key, schema)
			}
		}
		if (options?.orderBy) {
			validateFieldName(collection, options.orderBy, schema)
		}
		for (const column of options?.columns ?? []) validateFieldName(collection, column, schema)

		const collectionMap = this.materializedRecords.get(collection)
		if (!collectionMap) return []

		// Get all non-deleted records
		let records = Array.from(collectionMap.values()).filter((r) => {
			if (!options?.includeDeleted && r._deleted === 1) return false
			return true
		})

		// The query contract (query-contract.ts): null matches a null or absent field.
		if (options?.where) {
			for (const [key, value] of Object.entries(options.where)) {
				const wanted = value ?? null
				records = records.filter((r) => (r[key] ?? null) === wanted)
			}
		}

		// Nulls last, code point order, id breaks ties (and is the order when none is given).
		records.sort((a, b) => compareRecordsForQuery(a, b, options?.orderBy, options?.orderDirection))

		// Apply OFFSET
		if (options?.offset !== undefined) {
			records = records.slice(options.offset)
		}

		// Apply LIMIT
		if (options?.limit !== undefined) {
			records = records.slice(0, options.limit)
		}

		// Return clean copies without internal fields
		return records.map((r) => {
			const clean: MaterializedRecord = { id: r.id }
			const collectionDef = (this.schema as SchemaDefinition).collections[
				collection
			] as NonNullable<SchemaDefinition['collections'][string]>
			const wanted = options?.columns ? new Set(options.columns) : null
			for (const fieldName of Object.keys(collectionDef.fields)) {
				if (wanted && !wanted.has(fieldName)) continue
				if (fieldName in r) {
					clean[fieldName] = r[fieldName]
				}
			}
			if ('_created_at' in r) clean._created_at = r._created_at
			if ('_updated_at' in r) clean._updated_at = r._updated_at
			// A soft-deleted row (returned only with includeDeleted) says so.
			if (r._deleted === 1) clean._deleted = 1
			return clean
		})
	}

	async findRecord(collection: string, id: string): Promise<MaterializedRecord | null> {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)

		const collectionMap = this.materializedRecords.get(collection)
		if (!collectionMap) return null

		const record = collectionMap.get(id)
		if (!record || record._deleted === 1) return null

		// Return clean copy
		const clean: MaterializedRecord = { id: record.id }
		const collectionDef = (this.schema as SchemaDefinition).collections[collection] as NonNullable<
			SchemaDefinition['collections'][string]
		>
		for (const fieldName of Object.keys(collectionDef.fields)) {
			if (fieldName in record) {
				clean[fieldName] = record[fieldName]
			}
		}
		if ('_created_at' in record) clean._created_at = record._created_at
		if ('_updated_at' in record) clean._updated_at = record._updated_at
		return clean
	}

	async countCollection(collection: string, where?: Record<string, unknown>): Promise<number> {
		this.assertOpen()
		this.assertSchema()
		this.assertCollection(collection)

		const schema = this.schema as SchemaDefinition
		if (where) {
			for (const key of Object.keys(where)) {
				validateFieldName(collection, key, schema)
			}
		}

		const collectionMap = this.materializedRecords.get(collection)
		if (!collectionMap) return 0

		let count = 0
		for (const record of collectionMap.values()) {
			if (record._deleted === 1) continue
			if (where) {
				let matches = true
				for (const [key, value] of Object.entries(where)) {
					if ((record[key] ?? null) !== (value ?? null)) {
						matches = false
						break
					}
				}
				if (!matches) continue
			}
			count++
		}
		return count
	}

	async close(): Promise<void> {
		this.closed = true
	}

	async getEncryptionKeyRecord(owner: string, keyring: string): Promise<string | null> {
		this.assertOpen()
		return this.encryptionKeyRecords.get(keyRecordKey(owner, keyring))?.record ?? null
	}

	async putEncryptionKeyRecord(
		owner: string,
		keyring: string,
		record: string,
		revision: number,
		expectedRevision: number,
	): Promise<boolean> {
		this.assertOpen()
		const key = keyRecordKey(owner, keyring)
		if ((this.encryptionKeyRecords.get(key)?.revision ?? 0) !== expectedRevision) return false
		this.encryptionKeyRecords.set(key, { owner, keyring, record, revision })
		return true
	}

	async listEncryptionKeyRecords(owner?: string): Promise<EncryptionKeyRecordRow[]> {
		this.assertOpen()
		return [...this.encryptionKeyRecords.values()]
			.filter((row) => owner === undefined || row.owner === owner)
			.map((row) => ({ ...row }))
	}

	async getEncryptedKeyIds(nodeOwner: string | null, limit: number): Promise<string[]> {
		this.assertOpen()
		const ids = new Set<string>()
		for (const op of this.operations) {
			if (ids.size >= limit) break
			const keyId = op.encrypted?.keyId
			if (typeof keyId !== 'string') continue
			if (nodeOwner !== null && this.nodeOwners.get(op.nodeId) !== nodeOwner) continue
			ids.add(keyId)
		}
		return [...ids]
	}

	async claimNode(nodeId: string, userId: string): Promise<boolean> {
		this.assertOpen()
		if (userId === RELEASED_NODE_OWNER) return false
		const owner = this.nodeOwners.get(nodeId)
		if (owner === undefined) {
			// History without a claim predates node claims: its writer is unknown, so
			// nobody adopts it until an admin releases it (RT-5).
			if ((this.versionVector.get(nodeId) ?? 0) > 0) return false
			this.nodeOwners.set(nodeId, userId)
			return true
		}
		if (owner === RELEASED_NODE_OWNER) {
			this.nodeOwners.set(nodeId, userId)
			return true
		}
		return owner === userId
	}

	async reserveNodeForAuthor(nodeId: string): Promise<number> {
		this.assertOpen()
		const stored = this.versionVector.get(nodeId) ?? 0
		if (!this.nodeOwners.has(nodeId) && stored === 0) {
			this.nodeOwners.set(nodeId, RELEASED_NODE_OWNER)
		}
		const through = this.authorThrough.get(nodeId) ?? stored
		this.authorThrough.set(nodeId, through)
		return through
	}

	async getAuthorThrough(nodeId: string): Promise<number | null> {
		this.assertOpen()
		return this.authorThrough.get(nodeId) ?? null
	}

	async advanceAuthorThrough(nodeId: string, sequence: number): Promise<void> {
		this.assertOpen()
		const through = this.authorThrough.get(nodeId)
		if (through === undefined) return
		if (sequence >= (this.versionVector.get(nodeId) ?? 0)) this.authorThrough.delete(nodeId)
		else this.authorThrough.set(nodeId, Math.max(through, sequence))
	}

	async claimUnownedNode(nodeId: string, userId: string): Promise<boolean> {
		this.assertOpen()
		if (userId === RELEASED_NODE_OWNER) return false
		const owner = this.nodeOwners.get(nodeId)
		if (owner === undefined || owner === RELEASED_NODE_OWNER) {
			this.nodeOwners.set(nodeId, userId)
			return true
		}
		return owner === userId
	}

	async getNodeClaimOwner(nodeId: string): Promise<string | null> {
		this.assertOpen()
		return this.nodeOwners.get(nodeId) ?? null
	}

	async replaceNodeClaim(
		nodeId: string,
		expectedOwner: string,
		newOwner: string,
	): Promise<boolean> {
		this.assertOpen()
		if (this.nodeOwners.get(nodeId) !== expectedOwner) return false
		this.nodeOwners.set(nodeId, newOwner)
		return true
	}

	async markDeliveryWithheld(nodeId: string, collection: string, recordId: string): Promise<void> {
		this.withheldDeliveries.add(withheldDeliveryKey(nodeId, collection, recordId))
	}

	async getDeliveryWithheld(nodeId: string): Promise<WithheldRecord[]> {
		const prefix = withheldDeliveryPrefix(nodeId)
		const records: WithheldRecord[] = []
		for (const key of this.withheldDeliveries) {
			if (!key.startsWith(prefix)) continue
			const record = parseWithheldDeliveryKey(key)
			if (record) records.push(record)
		}
		return records
	}

	async clearDeliveryWithheld(nodeId: string, collection: string, recordId: string): Promise<void> {
		this.withheldDeliveries.delete(withheldDeliveryKey(nodeId, collection, recordId))
	}

	async requestFullResync(target: FullResyncTarget): Promise<number> {
		this.assertOpen()
		const token =
			(newestFullResyncToken([this.fullResyncMeta.get(FULL_RESYNC_COUNTER_KEY)]) ?? 0) + 1
		this.fullResyncMeta.set(FULL_RESYNC_COUNTER_KEY, String(token))
		if (target.userId !== undefined) {
			this.fullResyncMeta.set(fullResyncUserKey(target.userId), String(token))
		}
		if (target.nodeId !== undefined) {
			this.fullResyncMeta.set(fullResyncNodeKey(target.nodeId), String(token))
		}
		return token
	}

	async getFullResyncState(
		userId: string | null,
		nodeId: string,
		view = '',
	): Promise<FullResyncState> {
		this.assertOpen()
		return {
			requested: newestFullResyncToken([
				userId !== null ? this.fullResyncMeta.get(fullResyncUserKey(userId)) : undefined,
				this.fullResyncMeta.get(fullResyncNodeKey(nodeId)),
			]),
			done: newestFullResyncToken([this.fullResyncMeta.get(fullResyncDoneKey(nodeId, view))]),
		}
	}

	async completeFullResync(nodeId: string, token: number, view = ''): Promise<void> {
		this.assertOpen()
		const key = fullResyncDoneKey(nodeId, view)
		const done = newestFullResyncToken([this.fullResyncMeta.get(key)])
		if (done === null || token > done) this.fullResyncMeta.set(key, String(token))
	}

	async releaseNodeClaim(nodeId: string): Promise<boolean> {
		this.assertOpen()
		const known = this.nodeOwners.has(nodeId) || (this.versionVector.get(nodeId) ?? 0) > 0
		if (!known) return false
		this.nodeOwners.set(nodeId, RELEASED_NODE_OWNER)
		return true
	}

	/** {@inheritDoc ServerStore.getLiveGroups} */
	async getLiveGroups(groups: readonly string[], since?: number): Promise<ReadonlySet<string>> {
		return this.liveGroupsOf(groups, since)
	}

	/** Of `groups` (group keys), those whose record is live and not deleted after `since`. */
	private liveGroupsOf(groups: readonly string[], since?: number): ReadonlySet<string> {
		const after = since ?? Number.MAX_SAFE_INTEGER
		return new Set(
			groups.filter((key) => {
				const parsed = parseGroupKey(key)
				if (!parsed) return false
				const row = this.materializedRecords.get(parsed.collection)?.get(parsed.id)
				if (row === undefined || row._deleted === 1) return false
				// Deleted after the writer read its grants (even if restored since).
				return !(this.recordOps.get(recordKey(parsed.collection, parsed.id)) ?? []).some(
					(stored) =>
						stored.type === 'delete' && (this.deliverySeqByOpId.get(stored.id) ?? 0) > after,
				)
			}),
		)
	}

	private readStoredRow(collection: string, recordId: string): MaterializedRecord | null {
		if (this.schema?.collections[collection]) {
			const record = this.materializedRecords.get(collection)?.get(recordId)
			if (!record) return null
			const stored: MaterializedRecord = { ...record, id: recordId }
			stored._deleted = undefined
			return stored
		}
		const recordOps = this.recordOps.get(recordKey(collection, recordId)) ?? []
		if (recordOps.length === 0) return null
		const state = refoldRecord(recordOps, this.schema ?? EMPTY_FOLD_SCHEMA, this.foldOptions)
		const lastKnown = state ? projectFoldState(state, this.foldOptions) : null
		return { ...(lastKnown?.values ?? {}), id: recordId }
	}

	/**
	 * Wipes all in-memory state. For tests and E2E isolation only.
	 */
	resetForTests(): void {
		this.assertOpen()
		this.operations.length = 0
		this.operationIndex.clear()
		this.operationIdsBySequence.clear()
		this.pairSequencesByNode.clear()
		this.resolutions.clear()
		this.versionVector.clear()
		this.materializedRecords.clear()
		this.foldStates.clear()
		this.recordOps.clear()
		this.nodeOwners.clear()
		this.authorThrough.clear()
		this.scopeSnapshots.clear()
		this.liveViews.clear()
		this.liveViewThrough.clear()
		this.liveViewTracked.clear()
		this.blobOwners.clear()
		this.membershipIntervals = []
		this.membershipFingerprint = ''
		this.accessCollectionsEver = []
		this.accessFrontier = 0
		this.accessIndexGeneration_ = null
		this.schema = null
		this.deliveryPlan = null
		this.deliveryFingerprint = null
		this.resetDeliveryPartitions()
	}

	async exportBackup(): Promise<Uint8Array> {
		this.assertOpen()
		const { buildServerBackup } = await import('./server-backup')
		return buildServerBackup(
			this.nodeId,
			this.operations,
			this.versionVector,
			await this.listEncryptionKeyRecords(),
		)
	}

	async importBackup(
		data: Uint8Array,
		merge?: boolean,
	): Promise<{ operationsRestored: number; success: boolean }> {
		this.assertOpen()
		const { mergeBackupOperations, parseServerBackup, restoreBackupKeyRecords } = await import(
			'./server-backup'
		)
		const { operations, versionVector, keyRecords } = parseServerBackup(data)
		// Both modes reconcile the key table (not part of the log), record by record (RT-110).
		await restoreBackupKeyRecords(this, keyRecords, merge === true)

		if (merge) {
			const merged = await mergeBackupOperations(operations, (op) => this.applyRemoteOperation(op))
			return merged
		}
		// Behind any transaction in progress; a failure part-way leaves access rules out of
		// force until a rebuild succeeds.
		try {
			return await this.writeGate.run(() =>
				this.accessIndex.holdSync((mutated) => {
					mutated()
					return this.replaceFromBackup(operations, versionVector)
				}),
			)
		} finally {
			this.tombstoneStarts.clear()
		}
	}

	private replaceFromBackup(
		operations: Operation[],
		versionVector: Map<string, number>,
	): { operationsRestored: number; success: boolean } {
		// Delivery sequences are reassigned: nothing decided before still holds.
		this.tombstoneStarts.clear()
		// Replace mode: clear and reload
		this.operations.length = 0
		this.operationIndex.clear()
		this.operationIdsBySequence.clear()
		this.pairSequencesByNode.clear()
		this.versionVector.clear()
		this.deliverySeqByOpId.clear()
		this.deliverySeqCounter = 0
		this.scopeSnapshots.clear()
		this.liveViews.clear()
		this.liveViewThrough.clear()
		this.liveViewTracked.clear()
		this.foldStates.clear()
		this.recordOps.clear()
		for (const collectionMap of this.materializedRecords.values()) collectionMap.clear()

		for (const [nid, seq] of versionVector) {
			this.versionVector.set(nid, seq)
		}

		for (const op of operations) {
			this.operations.push(op)
			this.operationIndex.set(op.id, op)
			this.addSequenceHolder(op)
			this.addRecordOp(op)
			// Re-assign delivery sequence in backup order (the order ops were shipped).
			this.deliverySeqCounter += 1
			this.deliverySeqByOpId.set(op.id, this.deliverySeqCounter)
		}
		// Re-materialize every restored record through the fold, once per record.
		this.backfillAllCollections()
		// Resolutions past a node's restored log describe operations decided after the
		// backup: advertising them would hide stored operations the restore lost (RT-45),
		// so they go and the devices re-upload that tail.
		pruneResolutionsPastLog(this.resolutions, this.versionVector, this.operationIndex)
		// The restored snapshot may hold legacy duplicate sequences; enforcement resumes
		// above it.
		this.sequenceEpoch = this.deliverySeqCounter
		this.backfillScopeSnapshots()
		// The restored log has its own sequences: the index rows belong to the replaced one.
		// Rebuilt from the restored log (an export skips the index, it is derived data).
		this.resetDeliveryPartitions()
		this.backfillDeliveryChunk(Number.POSITIVE_INFINITY)
		// Summaries of the restored log, for every collection already registered.
		this.rebuildAllLiveViews()
		// The index is not part of a backup, and its sequences belong to the replaced log:
		// rebuilt from the restored records, every membership held from the start. A new
		// generation re-scopes every device in full at its next handshake.
		this.accessIndexGeneration_ = newAccessIndexGeneration()
		this.membershipIntervals = []
		this.membershipFingerprint = ''
		this.accessFrontier = 0
		this.reconcileMembershipIndex()

		return { operationsRestored: operations.length, success: true }
	}

	// --- Testing helpers (not on interface) ---

	/**
	 * Get all stored operations (for test assertions).
	 */
	getAllOperations(): Operation[] {
		return [...this.operations]
	}

	// ---------------------------------------------------------------------------
	// Materialization internals
	// ---------------------------------------------------------------------------

	/**
	 * Merge one just-appended operation into its record's fold state and project the
	 * row: O(fields the operation touches), independent of the record's history
	 * (SRV-7). Falls back to a full re-fold only when the stored state cannot take the
	 * operation (a field's fold kind changed with the schema).
	 */
	private mergeIntoRecord(op: Operation): void {
		const schema = this.schema
		if (!schema?.collections[op.collection]) return
		const key = recordKey(op.collection, op.recordId)
		const merged = mergeIntoFoldState(
			this.foldStates.get(key) ?? null,
			[op],
			schema,
			this.foldOptions,
		)
		const state =
			merged === REFOLD_REQUIRED
				? refoldRecord(this.recordOps.get(key) ?? [op], schema, this.foldOptions)
				: merged
		this.writeRecord(op.collection, op.recordId, state)
	}

	/** Persist a record's fold state and project it onto its materialized row. */
	private writeRecord(collection: string, recordId: string, state: FoldState | null): void {
		const key = recordKey(collection, recordId)
		let collectionMap = this.materializedRecords.get(collection)
		if (!collectionMap) {
			collectionMap = new Map()
			this.materializedRecords.set(collection, collectionMap)
		}
		if (state) this.foldStates.set(key, state)
		else this.foldStates.delete(key)
		const row = state ? projectFoldState(state, this.foldOptions) : null
		if (!row) {
			// Never inserted (an update with no merged insert): no visible row. A row an
			// earlier materialization produced for it is hidden, never resurrected.
			const existing = collectionMap.get(recordId)
			if (existing) existing._deleted = 1
			return
		}
		const values = materializedValues(
			row.values,
			this.schema?.collections[collection]?.fields ?? {},
			(value) => value,
			true,
		)
		collectionMap.set(recordId, {
			id: recordId,
			...values,
			_created_at: row.createdAt,
			_updated_at: row.updatedAt,
			_deleted: row.deleted ? 1 : 0,
		})
	}

	/** Re-fold every record of every materialized collection (schema set, backup restore). */
	private backfillAllCollections(): void {
		const schema = this.schema
		if (!schema) return
		for (const ops of this.recordOps.values()) {
			const first = ops[0]
			if (!first || !schema.collections[first.collection]) continue
			this.writeRecord(
				first.collection,
				first.recordId,
				refoldRecord(ops, schema, this.foldOptions),
			)
		}
	}

	// ---------------------------------------------------------------------------
	// Fallback materialization (no schema)
	// ---------------------------------------------------------------------------

	private materializeFromOps(collection: string): MaterializedRecord[] {
		const records: MaterializedRecord[] = []
		for (const ops of this.recordOps.values()) {
			const first = ops[0]
			if (!first || first.collection !== collection) continue
			const state = refoldRecord(ops, this.schema ?? EMPTY_FOLD_SCHEMA, this.foldOptions)
			const row = state ? projectFoldState(state, this.foldOptions) : null
			if (row && !row.deleted) records.push({ id: first.recordId, ...row.values })
		}
		return records
	}

	// ---------------------------------------------------------------------------
	// Assertions
	// ---------------------------------------------------------------------------

	private assertOpen(): void {
		if (this.closed) {
			throw new Error('MemoryServerStore is closed')
		}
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

/** Map key of one owner's keyring (NUL never occurs in either part's meaning). */
function keyRecordKey(owner: string, keyring: string): string {
	return `${owner}\u0000${keyring}`
}
