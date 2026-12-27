import type { KoraEventEmitter, Operation, VersionVector } from '@korajs/core'
import type { RebaseOptions, ResequenceResult, Store } from '@korajs/store'
import type { ApplyResult, BulkReplication, SyncStore, SyncStoreBatch } from '@korajs/sync'
import { ApplyPipeline } from './apply-pipeline'
import { StoreSyncStatePersistence } from './store-sync-state'

export interface MergeAwareSyncStoreOptions {
	/** Increments SyncEngine conflict counter when merge runs on a conflicting update. */
	onMergeConflict?: () => void
}

/**
 * Wraps a Store to route remote sync operations through {@link ApplyPipeline}.
 *
 * Ensures remote deletes honor referential integrity (cascade, set-null, restrict)
 * and remote updates use the full three-tier merge engine with constraint context.
 */
export class MergeAwareSyncStore implements SyncStore {
	private readonly pipeline: ApplyPipeline

	constructor(
		private readonly store: Store,
		private readonly emitter: KoraEventEmitter | null,
		options?: MergeAwareSyncStoreOptions,
	) {
		this.pipeline = new ApplyPipeline({
			store,
			emitter,
			onMergeConflict: options?.onMergeConflict,
		})
	}

	getVersionVector(): VersionVector {
		return this.store.getVersionVector()
	}

	getNodeId(): string {
		return this.store.getNodeId()
	}

	async getOperationRange(nodeId: string, fromSeq: number, toSeq: number): Promise<Operation[]> {
		return this.store.getOperationRange(nodeId, fromSeq, toSeq)
	}

	getOperationsAfter(
		nodeId: string,
		afterSeq: number,
		toSeq: number,
		limit: number,
	): Promise<Operation[]> {
		return this.store.getOperationsAfter(nodeId, afterSeq, toSeq, limit)
	}

	getCompactedThrough(): Promise<VersionVector> {
		return this.store.getCompactedThrough()
	}

	/**
	 * Read a record's current field values (including a soft-deleted row) so the sync
	 * engine can backfill scope / query-subset fields a partial update or delete does
	 * not restate, and thus never wrongly drop an in-scope edit from sync.
	 */
	async readRecordFields(
		collection: string,
		recordId: string,
	): Promise<Record<string, unknown> | null> {
		const snapshot = await this.store.findMaterializedRow(collection, recordId)
		return snapshot ? snapshot.record : null
	}

	/** Whether the local schema defines this collection (unknown ones are quarantined). */
	hasCollection(collection: string): boolean {
		return this.store.getSchema().collections[collection] !== undefined
	}

	async applyRemoteOperation(op: Operation): Promise<ApplyResult> {
		return this.pipeline.applyRemote(op)
	}

	/**
	 * C3: one delivery batch in one storage transaction (`Store.applyRemoteBatch`), every
	 * operation through the same pipeline decisions as {@link applyRemoteOperation}.
	 * Null when the store cannot batch (records kept by an
	 * access narrowing): the engine then applies operation by operation.
	 */
	async applyDeliveryBatch<T>(
		fn: (batch: SyncStoreBatch) => Promise<T>,
	): Promise<{ value: T } | null> {
		if (!this.store.isFoldMaterialized()) return null
		return this.store.applyRemoteBatch((batch) =>
			fn({
				prefetch: (operations) => batch.prefetch(operations),
				flush: () => batch.flush(),
				applyRemoteOperation: (op, position) =>
					this.pipeline.applyRemoteInBatch(op, batch, position),
				applyScopeRetraction: (collection, recordId, position) =>
					batch.applyScopeRetraction(collection, recordId, position),
				saveQuarantine: (entries, watermark) => batch.saveInboundQuarantine(entries, watermark),
				saveDeliveryWatermark: (signature, watermark, completion, anchor) =>
					batch.saveDeliveryWatermark(signature, watermark, completion, anchor),
				afterCommit: (effect) => batch.afterCommit(effect),
			}),
		)
	}

	/**
	 * First-visit parity S3: a scratch in-memory replica of this store for a large initial
	 * stream. The engine applies delivery batches into it through a second merge-aware
	 * store (the same pipeline decisions), then merges it here once. Null when the store
	 * cannot stage now (see `Store.beginStaging`).
	 */
	async beginBulkReplication(options?: { explicit: boolean }): Promise<BulkReplication | null> {
		const replica = await this.store.beginStaging({ explicit: options?.explicit === true })
		if (replica === null) return null
		// The replica's pipeline reports into the replica's event buffer: merge traces and
		// constraint reports are replayed to the live listeners after the merge committed, never
		// before (the contested records replay through the live pipeline, with the live emitter).
		const stagingStore = new MergeAwareSyncStore(replica.store, replica.emitter)
		return {
			store: stagingStore,
			syncState: new StoreSyncStatePersistence(replica.store),
			// Contested records replay through the live pipeline, so referential cascades
			// and constraint reports are the ordinary ones.
			merge: (progress) =>
				replica.merge(progress, {
					replay: async (operation) => {
						await this.pipeline.applyRemote(operation)
					},
				}),
			sizeBytes: () => replica.sizeBytes(),
			discard: () => replica.discard(),
			setClockReferenceOffset: (offsetMs, acceptsThroughMs) =>
				replica.store.setClockReferenceOffset(offsetMs, acceptsThroughMs),
		}
	}

	/** The database this store writes to (see `StoreSyncStatePersistence.storageIdentity`). */
	storageIdentity(): object {
		return this.store
	}

	/** W7: the server's authoritative node ids (handshake), persisted by the store. */
	async settleAfterCatchUp(options?: { provisionalOnly?: boolean }): Promise<number> {
		return this.store.settleAfterCatchUp(options)
	}

	async setAuthoritativeNodeIds(
		nodeIds: readonly string[],
		revokedNodeIds: readonly string[] = [],
	): Promise<void> {
		await this.store.setAuthoritativeNodeIds(nodeIds, revokedNodeIds)
	}

	async applyScopeRetraction(
		collection: string,
		recordId: string,
		position?: number,
		options?: { isCurrent?: () => boolean; pending?: () => ReadonlySet<string> },
	): Promise<boolean> {
		return this.store.applyScopeRetraction(collection, recordId, position, options)
	}

	noteDeliveryPosition(
		operationId: string,
		position: { position?: number; replay: boolean; isCurrent?: () => boolean } | null,
	): void {
		this.store.noteDeliveryPosition(operationId, position)
	}

	async rebaseDeliveryRun(watermark: number): Promise<void> {
		await this.store.rebaseDeliveryRun(watermark)
	}

	async applyCollectionNarrowing(
		collection: string,
		scope: Record<string, unknown> | null,
		keep: ReadonlySet<string> | (() => ReadonlySet<string>),
		position?: number,
		options?: { isCurrent?: () => boolean; view?: string },
	): Promise<string[]> {
		return this.store.applyCollectionNarrowing(collection, scope, keep, position, options)
	}

	async recheckAccessNarrowing(
		pending: (collection: string) => ReadonlySet<string>,
		options?: { retractedOnly?: boolean; position?: number; view?: string },
	): Promise<Array<{ collection: string; recordId: string }>> {
		return this.store.recheckAccessNarrowing(pending, options)
	}

	async deferScopeRetraction(
		collection: string,
		recordId: string,
		options?: { isCurrent?: () => boolean },
	): Promise<boolean> {
		return this.store.deferScopeRetraction(collection, recordId, options)
	}

	async applyScopeNarrowing(
		scopes: Record<string, Record<string, unknown>>,
		options?: { shouldContinue?: () => boolean; position?: number },
	): Promise<Array<{ collection: string; recordId: string }>> {
		return this.store.applyScopeNarrowing(scopes, options)
	}

	/**
	 * Delegates node-id rotation to the store (RT-21): the server refused this
	 * device's node id, so unsynced writes move to a fresh one.
	 */
	async rotateNodeId(ids: string[]): Promise<{
		nodeId: string
		operations: Operation[]
		idMapping: Record<string, string>
	}> {
		return this.store.rotateNodeId(ids)
	}

	/** Delegates the pinned-node write guard to the store (F9). */
	setPinnedNodeOwnedElsewhere(owned: boolean): void {
		this.store.setPinnedNodeOwnedElsewhere(owned)
	}

	/** Delegates re-authoring a refused adopted node's writes to the store. */
	async reauthorLocalNode(
		fromNodeId: string,
		ids: string[],
		principal: string,
	): Promise<{ nodeId: string; operations: Operation[]; idMapping: Record<string, string> }> {
		return this.store.reauthorLocalNode(fromNodeId, ids, principal)
	}

	/** Delegates re-authoring a retired node's writes under the store's own node to the store. */
	async reauthorIntoOwnNode(
		fromNodeId: string,
		ids: string[],
	): Promise<{ nodeId: string; operations: Operation[]; idMapping: Record<string, string> }> {
		return this.store.reauthorIntoOwnNode(fromNodeId, ids)
	}

	/** Delegates to the store: which writes must never be applied twice. */
	findCountedTwice(operations: readonly Operation[]): Set<string> {
		return this.store.findCountedTwice(operations)
	}

	/** Move back to a node id this database used before (RT-38). */
	clearSignedInUser(): void {
		this.store.clearSignedInUser()
	}

	bindPrincipal(principal: string): ReturnType<Store['bindPrincipal']> {
		return this.store.bindPrincipal(principal)
	}

	async switchNodeId(nodeId: string): Promise<void> {
		await this.store.switchNodeId(nodeId)
	}

	/** Durability barrier before an upload (RT-35). */
	async ensureDurable(): Promise<void> {
		await this.store.ensureDurable()
	}

	/** Raise a local node's sequence counter past numbers the server holds (RT-35). */
	raiseSequenceFloor(nodeId: string, floor: number): Promise<boolean> {
		return this.store.raiseSequenceFloor(nodeId, floor)
	}

	/** Renumber an operation refused with SEQUENCE_CONFLICT (RT-35); a version-2 op is re-hashed. */
	resequenceOperation(
		operationId: string,
		nodeId: string,
		floor: number,
		rewritableDependents?: readonly string[],
	): Promise<ResequenceResult | null> {
		return this.store.resequenceOperation(operationId, nodeId, floor, rewritableDependents)
	}

	/** Take over a closed tab's node id (RT-40). */
	claimLocalNode(nodeId: string): Promise<(() => void) | null> {
		return this.store.claimLocalNode(nodeId)
	}

	/** The server's offset, for stamping and validating by its time (see the store). */
	setClockReferenceOffset(offsetMs: number, acceptsThroughMs?: number): void {
		this.store.setClockReferenceOffset(offsetMs, acceptsThroughMs)
	}

	getClockReferenceOffset(): number | null {
		return this.store.getClockReferenceOffset()
	}

	getClockWallTime(): number {
		return this.store.getClockWallTime()
	}

	/** Proof that the server's clock stepped back (see the store). */
	async serverHoldsStampAfter(serverVector: VersionVector, wallTime: number): Promise<boolean> {
		return this.store.serverHoldsStampAfter(serverVector, wallTime)
	}

	/**
	 * Delegates timestamp rebase to the store so the sync engine can re-stamp
	 * never-acknowledged operations after a fast device clock is corrected.
	 */
	async rebaseUnsyncedOperations(
		ids: string[],
		correctedNowMs: number,
		options?: RebaseOptions,
	): ReturnType<Store['rebaseUnsyncedOperations']> {
		return this.store.rebaseUnsyncedOperations(ids, correctedNowMs, options)
	}
}
