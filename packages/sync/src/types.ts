import type {
	OfflineCompletion,
	OfflineMarksSnapshot,
	OfflineUnitKey,
	Operation,
	VersionVector,
} from '@korajs/core'
import { KoraError } from '@korajs/core'
import type { SyncEncryptionConfig } from './encryption/types'

// Re-export for convenience — consumers can import from '@korajs/sync' types
export type { SyncEncryptionConfig }

/**
 * Internal sync engine states. Used for state machine transitions.
 */
export const SYNC_STATES = [
	'disconnected',
	'connecting',
	'handshaking',
	'syncing',
	'streaming',
	'error',
] as const
export type SyncState = (typeof SYNC_STATES)[number]

/**
 * Developer-facing sync status. Simplified view of the internal state.
 */
export const SYNC_STATUSES = [
	'connected',
	'reconnecting',
	'syncing',
	'synced',
	'offline',
	'clock-error',
	'error',
	'schema-mismatch',
	'auth-required',
	// End-to-end encryption is on and this device's keyring is locked (ENC-1): sync is
	// paused until `app.encryption.unlock(passphrase)`. Local reads and writes go on.
	'encryption-locked',
] as const
export type SyncStatus = (typeof SYNC_STATUSES)[number]

export type SyncPhase =
	| 'suspended'
	| 'offline'
	| 'connecting'
	| 'authenticating'
	| 'handshaking'
	| 'uploading'
	| 'receiving'
	| 'applying'
	| 'streaming'
	| 'blocked'

export interface ActiveApplyFailure {
	operationId: string
	collection: string
	recordId: string
	code: string
	message: string
	retriable: boolean
	firstSeenAt: number
	retryCount: number
}

/** Why a local node's unsynced writes are held (RT-38, RT-50). */
export type HeldReason = 'other-user' | 'unassigned'

/** A local node whose unsynced writes are held (see {@link SyncStatusInfo.heldNodes}). */
export interface HeldNodeInfo {
	nodeId: string
	/** Unsynced writes the node holds. */
	operationCount: number
	reason: HeldReason
	/** The user the node is bound to, or null when nobody knows (unassigned). */
	principal: string | null
	/**
	 * `journal` for writes made before the store opened that wait in the write journal (not yet
	 * operations): the same `assignHeld` / `discardHeld` calls handle them. Absent for a sync node.
	 */
	source?: 'journal'
	/** For a journal node: what each held write is, enough to render a prompt. */
	writes?: HeldWriteInfo[]
	/**
	 * For a journal node: when the oldest held write was made (wall-clock milliseconds). The age
	 * is `Date.now() - oldestWrittenAt`; held writes never expire, so a prompt can show how long
	 * they have been waiting.
	 */
	oldestWrittenAt?: number
}

/** One write held in the write journal (see {@link HeldNodeInfo.writes}). */
export interface HeldWriteInfo {
	collection: string
	kind: 'insert' | 'insertMany' | 'update' | 'delete'
	/** Wall-clock milliseconds when the user made the write. */
	writtenAt: number
	/** The signed-in user it was made under, or null when that was never known. */
	owner: string | null
}

/**
 * Sync status information exposed to developers.
 */
export interface SyncStatusInfo {
	/** Current developer-facing status */
	status: SyncStatus
	phase?: SyncPhase
	/**
	 * Why sync waits, when `status` alone does not say. For `clock-error`: `'change-from-future'`
	 * (a change other devices may hold is stamped later than the server accepts yet, see
	 * `waitsUntil`), `'server-clock-behind'` or `'timestamps-refused'`.
	 */
	reason?: string
	/**
	 * With reason `'change-from-future'`: when the server will accept what waits, in milliseconds
	 * of real time. Sync goes on by itself then.
	 */
	waitsUntil?: number
	/** True when the engine is actively trying to re-establish a transport session. */
	reconnecting: boolean
	/** Number of operations waiting to be sent */
	pendingOperations: number
	/** Timestamp of last successful sync (null if never synced) */
	lastSyncedAt: number | null
	/** Timestamp of last successful push to the server (null if never pushed) */
	lastSuccessfulPush: number | null
	/** Timestamp of last successful pull from the server (null if never pulled) */
	lastSuccessfulPull: number | null
	/** Number of merge conflicts encountered during this session */
	conflicts: number
	/**
	 * Unsynced writes of another user who shared this local database (RT-38): the server
	 * refused their node for the signed-in principal, so they wait, not counted in
	 * `pendingOperations`, until that user signs in again on this device. Use
	 * `store.namespaceByAuthUser` to give each user their own database instead.
	 */
	heldOperations?: number
	/**
	 * The local nodes whose unsynced writes are held (RT-38, RT-50), with how many each
	 * holds and why: `other-user` (they belong to another user, or the server refused
	 * the node for the signed-in one: they upload when their user signs in) or
	 * `unassigned` (written before the app knew who was signed in, on a node that never
	 * synced: nobody can tell whose they are, so the app decides with
	 * `app.sync.assignHeld` or `app.sync.discardHeld`). As of the last session start.
	 */
	heldNodes?: HeldNodeInfo[]
	/**
	 * `degraded` when this device's local database could not be made durable several times
	 * in a row (storage quota exceeded, IndexedDB broken; RT-49). Uploads continue so the
	 * server keeps a durable copy, and a later reload recovers its writes from the server;
	 * writes made while offline in this state may be lost if the page closes. Show the user
	 * a warning (free up storage, stay online). `durable` otherwise.
	 */
	localDurability?: 'durable' | 'degraded'
	/**
	 * Sync protocol version the server answered with in the current (or last) session,
	 * or null before any server answered.
	 */
	serverProtocolVersion?: number | null
	/**
	 * True when the server speaks an older sync protocol than this client (a pre-beta.13
	 * server). It still syncs, but that protocol is deprecated and a later release
	 * refuses it: upgrade the sync server.
	 */
	protocolDeprecated?: boolean
	/** serverTime - localTime in ms measured at the last handshake, or null before first connect. Negative = this device's clock is fast. */
	clockSkewMs: number | null
	/**
	 * Set when this device's clock is so wrong that the person should be told: `fast` (more
	 * than 60 seconds ahead of the server) or `slow` (more than 10 minutes behind). By how
	 * much is `clockSkewMs`. Sync itself goes on, unless `status` is `clock-error`.
	 */
	clockWarning?: 'fast' | 'slow' | null
	inFlightUploadOperations?: number
	hasInFlightDeliveryBatch?: boolean
	activeViewId?: string
	activeViewComplete?: boolean
	initialSync?: {
		complete: boolean
		receivedBatches: number
		totalBatches: number | null
		progress: number | null
		/**
		 * This session's catch-up started with nothing from the server (delivery watermark 0): the
		 * device's first download. False for the catch-up after a reconnect or restart, when the
		 * device already holds its data.
		 */
		first?: boolean
	}
	deliveryWatermark?: number
	serverFrontier?: number | null
	blockedFailure?: ActiveApplyFailure | null
}

export interface SyncSettlementOptions {
	upload?: boolean
	download?: 'active-view' | false
	timeoutMs?: number
	signal?: AbortSignal
}

export type SyncSettlementResult =
	| { outcome: 'settled'; status: SyncStatusInfo }
	| { outcome: 'offline'; status: SyncStatusInfo }
	| { outcome: 'suspended'; reason: string; status: SyncStatusInfo }
	| { outcome: 'blocked'; failure: ActiveApplyFailure; status: SyncStatusInfo }
	| { outcome: 'timeout'; status: SyncStatusInfo }
	| { outcome: 'aborted'; status: SyncStatusInfo }

/**
 * Per-collection sync scope map. Maps collection names to field-value filters.
 * Empty filter `{}` means no restriction (all records visible).
 * Missing collection means hidden (no records visible for that collection).
 */
export type SyncScopeMap = Record<string, Record<string, unknown>>

/** Options passed to {@link SyncConfig.auth}. */
export interface SyncAuthRequest {
	/**
	 * True when the server ended the previous session because its credential
	 * expired or was revoked. A cached token must not be reused.
	 */
	forceRefresh?: boolean
}

/**
 * Sync configuration provided by the developer.
 */
/** Options of {@link SyncConfig.bulkReplication}. */
export interface BulkReplicationConfig {
	/** Smallest server frontier worth staging (default 2000). */
	minOperations?: number
	/** Largest server frontier staged; a larger scope is applied directly (default 150000). */
	maxOperations?: number
	/** Replica size at which the staged prefix is merged and the rest applied directly (default 256 MiB). */
	maxBytes?: number
}

export interface SyncConfig {
	/** WebSocket or HTTP URL for the sync server */
	url: string
	/** Transport type to use. Defaults to 'websocket'. */
	transport?: 'websocket' | 'http'
	/**
	 * Auth provider function. Called before each connection attempt. After the
	 * server ends a session with `AUTH_EXPIRED` or `AUTH_REVOKED` it is called
	 * with `{ forceRefresh: true }`: return a freshly refreshed token, never the
	 * cached one the server just refused.
	 */
	auth?: (options?: SyncAuthRequest) => Promise<{ token: string }>
	/**
	 * The signed-in user whose writes this device makes (RT-42): a user id, or null /
	 * undefined when nobody is known to be signed in. Called before each session. With
	 * it, the engine binds the store's node to that user (the store moves to the user's
	 * own node when another user's is in use) and never uploads, or adopts, a node that
	 * belongs to another user: those writes wait for their user (`heldOperations`).
	 * `createApp` derives it from `sync.authClient`.
	 */
	principal?: () => Promise<string | null | undefined>
	/** Auth readiness gate. A suspended result prevents transport creation and retries. */
	authState?: () => Promise<{
		state: 'loading' | 'signed-out' | 'anonymous' | 'authenticated'
		mayConnectAnonymously?: boolean
	}>
	querySubsets?: { mode?: 'reactive' | 'static' | 'disabled' }
	/** Client-local behavior for records leaving the accepted downlink scope. Defaults to `retain`. */
	scopeExit?: 'retain' | 'retract'
	/** Sync scopes per collection. Limits which records sync to this client. */
	scopes?: Record<string, (ctx: SyncScopeContext) => Record<string, unknown>>
	/**
	 * Pre-computed per-collection sync scope map. Sent to the server in the handshake.
	 * Built automatically by createApp from schema scope declarations + flat scope values.
	 */
	scopeMap?: SyncScopeMap
	/**
	 * Collections the app's schema syncs (all of them, or the sync-scoped ones when the
	 * schema declares partial sync rules). Set by createApp. When no `scopeMap` is
	 * configured, a write on one of these that the server's accepted upload scope omits
	 * is surfaced as `sync:operation-rejected` (`OUT_OF_UPLINK_SCOPE`) instead of being
	 * treated as local-only (RT-89). Omitted: such writes stay local without a rejection.
	 */
	syncedCollections?: readonly string[]
	/** Number of operations per batch. Defaults to 100. */
	batchSize?: number
	/**
	 * Maximum time to wait for the server to acknowledge an outbound batch before
	 * treating the connection as stalled. The batch is returned to the durable
	 * outbound queue before disconnecting so it can be retried on reconnect.
	 * Defaults to 30000ms. Set to 0 to disable the watchdog.
	 */
	outboundAckTimeoutMs?: number
	/** Initial delay before resending a transiently rejected outbound operation. Defaults to 250ms. */
	outboundRetryBaseDelayMs?: number
	/** Maximum transient-operation retry delay. Defaults to 30000ms. */
	outboundRetryMaxDelayMs?: number
	/** Initial reconnection delay in ms. Defaults to 1000. */
	reconnectInterval?: number
	/** Maximum reconnection delay in ms. Defaults to 30000. */
	maxReconnectInterval?: number
	/** Schema version of this client. */
	schemaVersion?: number
	/** Start sync automatically when the engine is created. Defaults to false. */
	autoConnect?: boolean
	/**
	 * When true, wait for server ACKs on all outbound handshake delta batches before
	 * entering streaming. Improves backpressure for large initial syncs.
	 */
	strictHandshake?: boolean
	/**
	 * First-visit parity S3. A large initial delivery stream is applied into a scratch
	 * in-memory replica and merged into the live database once, instead of one journaled
	 * transaction per batch. On by default when the store supports it
	 * (`SyncStore.beginBulkReplication`); `false` applies the stream directly, as before.
	 * `minOperations` is the smallest server frontier (delivery sequences) worth staging
	 * (default 2000); `0` stages every multi-batch initial stream. The replica is an in-memory
	 * database: `maxOperations` (default 150000) is the largest server frontier staged, and
	 * `maxBytes` (default 256 MiB) the size at which a replica in progress is merged as it is
	 * and the rest of the stream continues directly. Native SQLite has no journal cost to
	 * avoid, so it stages only when this option is set explicitly (`true` or an object).
	 */
	bulkReplication?: boolean | BulkReplicationConfig
	/**
	 * Optional schema transforms for cross-schema-version sync. They run at fold time
	 * (RT-84): delivered operations are stored exactly as received and the local store
	 * folds their transformed view, so the store must be given the same list (`createApp`
	 * does). An operation with no transform path to this schema version is kept aside
	 * and replayed after an upgrade.
	 */
	operationTransforms?: import('@korajs/core').OperationTransform[]
	/**
	 * Richtext snapshot size (bytes) at which the optional Yjs doc channel is used.
	 * Defaults to 4096.
	 */
	richtextDocChannelThreshold?: number
	/**
	 * End-to-end encryption configuration.
	 * When enabled, `data` and `previousData` fields are encrypted before sending
	 * over the wire. The server never sees plaintext user data.
	 */
	encryption?: SyncEncryptionConfig
}

/**
 * Context passed to sync scope functions.
 */
export interface SyncScopeContext {
	userId?: string
	[key: string]: unknown
}

/**
 * Persists last-acked server version vector and computes unsynced operations from the op log.
 */
export interface DeltaCursor {
	/** ID of the last fully applied operation in the previous delta stream */
	lastOperationId: string
	/** Zero-based batch index where the cursor was recorded */
	batchIndex: number
}

/** The newest server operation at or below a delivery watermark, kept with that watermark. */
export interface DeliveryAnchorRecord {
	readonly watermark: number
	readonly anchor: string
}

/** An operation a replaced server lost that this device holds but could not send back. */
export interface UnrecoveredOperation {
	readonly operationId: string
	/** The node that wrote it. */
	readonly nodeId: string
	readonly collection: string
	readonly recordId: string
	/**
	 * `server-authored`: the server wrote it, and a device can never upload one of those.
	 * `author-only`: another device wrote it, and the server takes it back only from there.
	 * `out-of-scope`: this device may read it but not write it.
	 * `encrypted`: another device's sealed operation, whose id the server can't check.
	 * `counts-twice`: this device wrote it under an earlier node. Only a copy could be sent, and
	 * a device that holds the first would apply an increment again.
	 */
	readonly reason: 'server-authored' | 'author-only' | 'out-of-scope' | 'encrypted' | 'counts-twice'
}

/** What a device sent back after the server's history was replaced. */
export interface HistoryRecoveryReport {
	/** The history epoch it was sent back to. */
	readonly epoch: string
	/** Operations the replacement had lost that the server took back from this device. */
	readonly resupplied: number
	/** Operations it refused. Each is in the rejected operations too, with its reason. */
	readonly refused: number
	/** What this device still shows and the server no longer has (the first 500). */
	readonly unrecovered: readonly UnrecoveredOperation[]
	readonly unrecoveredCount: number
	/**
	 * Nodes with operations the replacement lost that this device had already compacted away:
	 * their records are intact here, but can't be sent back.
	 */
	readonly compactedNodeIds: readonly string[]
}

/** Which server history a device is in step with, and how far it is with catching up. */
export interface HistoryEpochRecord {
	readonly epoch: string
	/**
	 * Set from the rebase until everything the replacement lost was offered back, across
	 * restarts. `ownThrough`: by node id this database wrote under, the sequence up to which an
	 * earlier history had stored its operations.
	 */
	readonly recovering: { readonly ownThrough: Readonly<Record<string, number>> } | null
	/** The last finished recovery, kept for the app to show. */
	readonly report: HistoryRecoveryReport | null
}

export interface SyncStatePersistence {
	loadLastAckedServerVector(): Promise<VersionVector>
	saveLastAckedServerVector(vector: VersionVector): Promise<void>
	mergeServerVectors(a: VersionVector, b: VersionVector): VersionVector
	countUnsyncedOperations(serverVector: VersionVector): Promise<number>
	getUnsyncedOperations(serverVector: VersionVector): Promise<Operation[]>
	/** Resume position for paginated initial sync (optional). */
	loadDeltaCursor?(): Promise<DeltaCursor | null>
	saveDeltaCursor?(cursor: DeltaCursor | null): Promise<void>
	/**
	 * The delivery watermark for a sync view, keyed by an opaque view signature (the auth
	 * scope plus active query subscriptions). Persisted per view so a restarted client
	 * resumes each view's gap-free stream from the right point, and switching views does not
	 * re-sync a view already synced. The empty-string signature is the default, unfiltered
	 * view. Optional: a persistence layer that omits these falls back to re-sync on restart.
	 */
	loadDeliveryWatermark?(signature: string): Promise<number>
	/**
	 * `completion` (a final delivery batch) sets the view's completion mark in the SAME
	 * transaction as the watermark, so a mark never exists without its watermark.
	 *
	 * `anchor` names the server's operation at that watermark, and belongs in the same
	 * transaction too: without it a device that stops in between cannot tell a server that was
	 * put back from a copy. A layer that ignores it is given `saveDeliveryAnchor` afterwards.
	 */
	saveDeliveryWatermark?(
		signature: string,
		watermark: number,
		completion?: OfflineCompletion,
		anchor?: string,
	): Promise<void>
	/** Record that a delivery unit is about to apply operations (offline readiness). */
	openOfflineUnit?(unit: OfflineUnitKey): Promise<void>
	/** Delete every completion mark (clear-before-apply, and every watermark reset). */
	clearOfflineMarks?(): Promise<void>
	/** Every completion mark and open unit key stored in the database. */
	loadOfflineMarks?(): Promise<OfflineMarksSnapshot>
	/** Resolves once everything committed so far is persisted, forcing nothing (null: already). */
	whenPersisted?(): Promise<void> | null
	/** Load every persisted view watermark, keyed by signature. */
	/**
	 * Delivery anchors (`OperationBatchMessage.deliveryAnchor`), each with the watermark it
	 * belongs to, by view signature. Optional: without them a device never reports an
	 * anchor, and a rewound server is recognized only when it is behind the device.
	 */
	loadDeliveryAnchors?(): Promise<Record<string, DeliveryAnchorRecord>>
	/** Persist a view's anchor. Best effort: one that no longer matches the view's watermark is never sent. */
	saveDeliveryAnchor?(signature: string, record: DeliveryAnchorRecord): Promise<void>
	loadAllDeliveryWatermarks?(): Promise<Record<string, number>>
	/**
	 * The server history this device last rebased onto (`HandshakeResponseMessage.historyEpoch`).
	 * Optional: without it the engine remembers it for its own lifetime, and rebases once after
	 * every start.
	 */
	loadHistoryEpoch?(): Promise<HistoryEpochRecord | null>
	saveHistoryEpoch?(record: HistoryEpochRecord): Promise<void>
	/**
	 * Delete a persisted view watermark. Used to bound the number of stored view watermarks
	 * (a cold view is evicted from the client's cache and its persisted row removed). Safe:
	 * an evicted view back-fills from 0 (deduplicated) when next visited.
	 */
	deleteDeliveryWatermark?(signature: string): Promise<void>
	/**
	 * The per-device node token the server issued at this node id's first anonymous
	 * claim (RT-12), stored next to the node id so the device can reconnect with it.
	 * Optional: without it the token lives only as long as the sync engine.
	 */
	loadNodeToken?(nodeId?: string): Promise<string | null>
	/**
	 * `nodeId` names the node the token was issued for: a database that authors under
	 * several node ids (a rotated identity, per-tab isolation) keeps one token per node.
	 */
	saveNodeToken?(token: string, nodeId?: string): Promise<void>
	/**
	 * The node ids the server named authoritative in its last accepted handshake response
	 * (`HandshakeResponseMessage.authoritativeNodeIds`, protocol v2): operations from
	 * these nodes are server-authored and may carry `fieldVersions` / `foldState`.
	 * Returns null when no protocol-2 server ever answered. Optional.
	 */
	loadAuthoritativeNodeIds?(): Promise<string[] | null>
	saveAuthoritativeNodeIds?(nodeIds: string[]): Promise<void>
	/**
	 * The contiguous acknowledged prefix of this device's own operations (W3): the highest
	 * sequence s such that every own operation with sequence <= s is stored on the server,
	 * terminally rejected and recorded, or was never upload-eligible. Keyed by node id, so
	 * a rotated node starts from 0. Returns null when nothing was ever recorded under this
	 * contract (a device upgrading from a release that persisted a max, not a prefix): the
	 * engine then re-uploads the device's own history once, from 0; the server dedups by id.
	 * Optional: without it the engine trusts the own entry of the last acked server vector.
	 */
	loadOwnAckedThrough?(nodeId: string): Promise<number | null>
	saveOwnAckedThrough?(nodeId: string, sequence: number): Promise<void>
	/**
	 * The highest prefix ever saved for a node id. It stays when the prefix is lowered because
	 * the server lost operations: other devices may hold them, so one that would count twice
	 * never gets another id.
	 */
	loadOwnSharedThrough?(nodeId: string): Promise<number>
	/**
	 * Optional: an object identifying the database this persistence writes to. When it
	 * equals the sync store's `storageIdentity()`, a delivery batch, its quarantine rows
	 * and its watermark advance commit in one storage transaction (C3).
	 */
	storageIdentity?(): object
	/**
	 * Durable inbound quarantine (W4): delivered operations the client deliberately did
	 * not apply (unknown collection, transform unavailable, deferred or rejected apply,
	 * far-future timestamp, undecryptable payload). When `watermark` is given, the rows and
	 * the delivery watermark advance MUST be written in one transaction, so the watermark
	 * never passes an operation that is neither applied nor recorded here. Optional: a
	 * persistence layer without it keeps the old behaviour (the watermark stalls instead).
	 */
	saveQuarantine?(
		entries: QuarantinedOperation[],
		watermark?: {
			signature: string
			watermark: number
			completion?: OfflineCompletion
			anchor?: string
		},
	): Promise<void>
	/** Every quarantined operation, oldest delivery first. */
	loadQuarantine?(): Promise<QuarantinedOperation[]>
	/** Remove quarantined operations once applied (replay) or reconciled. */
	removeQuarantine?(operationIds: string[]): Promise<void>
	/**
	 * The downlink scope the server last accepted for this device (SYNC-11). The next
	 * handshake reports its canonical key and that view's delivery watermark next to the
	 * requested view's, so a server that resolves the same scope again resumes the
	 * stream instead of restarting it from 0. Never sent as the requested scope.
	 * Optional; without it every handshake with a server-chosen scope rescans from 0.
	 */
	loadAcceptedDownlinkScope?(): Promise<SyncScopeMap | null>
	saveAcceptedDownlinkScope?(scope: SyncScopeMap | null): Promise<void>
	/** The access read rules' key the client was last fully re-scoped under (null: none). */
	loadAccessRulesKey?(): Promise<string | null>
	saveAccessRulesKey?(key: string): Promise<void>
	/**
	 * Durable terminal-rejection markers (RT-36): operations the server refused with a
	 * non-retriable rejection. Never cleared (unlike the app's rejected list), so a
	 * rescan of the device's own history never submits a refused operation again.
	 * Optional: without them the engine remembers refusals for its own lifetime only.
	 */
	recordTerminalRejections?(entries: TerminalRejectionRecord[]): Promise<void>
	/** Which of these operation ids carry a terminal-rejection marker. */
	findTerminalRejections?(operationIds: string[]): Promise<Set<string>>
	/**
	 * The node ids this database authored operations under (RT-38, RT-40), with what the
	 * sync server said about each. Optional: without it the engine tracks only the
	 * current node and keeps the pre-Phase-2 behaviour for refused nodes.
	 */
	listLocalNodes?(): Promise<LocalNodeInfo[]>
	/** Record an accepted handshake as `nodeId`; starts a new refusal cycle. */
	markLocalNodeAccepted?(nodeId: string): Promise<void>
	/** Record that the server refused `nodeId`; `held` holds its unsynced writes. */
	markLocalNodeRefused?(nodeId: string, held: boolean): Promise<void>
	/**
	 * Retire a local node whose writes belong to `principal` (see `LocalNodeInfo.retired`):
	 * never a session node again; its writes the server does not hold are re-authored
	 * under the store's own node after the server says which it holds.
	 */
	retireLocalNode?(
		nodeId: string,
		principal: string,
		binding: 'app' | 'fresh' | 'database',
	): Promise<void>
	/**
	 * Which of `operations` (all of local node `nodeId`) this database authored itself, as
	 * opposed to received under that node (a beta.12 shared browser gave several users'
	 * databases one node). A repair only ever re-authors this database's own writes.
	 */
	findAuthoredHere?(
		nodeId: string,
		operations: ReadonlyArray<{ id: string; sequenceNumber: number }>,
	): Promise<Set<string>>
	/**
	 * A handshake as `nodeId` was accepted for `principal` (RT-50): bind an unbound node
	 * (or replace a guessed binding) from the server's answer.
	 */
	confirmLocalNodePrincipal?(nodeId: string, principal: string): Promise<void>
	/**
	 * The server refused `nodeId` for `principal` (RT-50): clear a guessed binding, and
	 * remember that an unbound node is not theirs.
	 */
	recordLocalNodeRefusedFor?(nodeId: string, principal: string): Promise<void>
	/**
	 * Assign a held, unbound node's writes to `principal` (RT-50, the app's decision).
	 * @returns false when the node is not unbound, or was refused for `principal`
	 */
	assignLocalNodePrincipal?(nodeId: string, principal: string): Promise<boolean>
	/** Forget a non-current local node whatever it holds (its held writes were discarded). */
	dropLocalNode?(nodeId: string): Promise<void>
	/** The current refusal cycle (count of accepted handshakes). */
	loadAcceptedCycle?(): Promise<number>
	/** Forget a non-current local node with nothing left to upload (bounds the registry). */
	forgetLocalNode?(nodeId: string): Promise<void>
	/**
	 * Put the forgotten nodes back in the registry, with their users: the server's history was
	 * replaced, and what it lost of theirs is on this device.
	 */
	recallForgottenNodes?(): Promise<void>
	/**
	 * Which adoptions of other local nodes are parked (RT-46), and an upload-progress
	 * counter. Optional: without it the schedule lives for the engine's lifetime.
	 */
	loadAdoptionSchedule?(): Promise<AdoptionScheduleInfo>
	saveAdoptionSchedule?(schedule: AdoptionScheduleInfo): Promise<void>
}

/**
 * Upload scheduling across a database's local nodes (RT-46). A node whose adoption made
 * no progress is parked: it is retried once anything else uploaded (`progress` moved past
 * `progressMark`) or after its backoff (`untilMs`).
 */
export interface AdoptionScheduleInfo {
	progress: number
	parked: Record<
		string,
		{ progressMark: number; untilMs: number; count: number; parkedAtMs: number }
	>
}

/** A terminally rejected operation, as recorded in the durable markers (RT-36). */
export interface TerminalRejectionRecord {
	operationId: string
	nodeId: string | null
	sequenceNumber: number | null
	code: string
	rejectedAt: number
}

/** A node id this database authored operations under (RT-38, RT-40). */
export interface LocalNodeInfo {
	nodeId: string
	/** A handshake as this node was accepted at least once. */
	accepted: boolean
	/** Refused after acceptance: its unsynced writes belong to a principal not signed in. */
	held: boolean
	/** Refusal cycle in which the server last refused it, or null. */
	refusedCycle: number | null
	/**
	 * The user the node's writes belong to (RT-42), or null when unknown. A node bound to
	 * another user than the signed-in one is never uploaded or adopted.
	 */
	principal?: string | null
	/**
	 * How `principal` was learned (RT-50): `fresh` (bound before its first write),
	 * `server` (an accepted handshake), `app` (assigned by the app: a guess the server can
	 * overrule), or null (unbound, or a guess by an earlier release).
	 */
	binding?: 'fresh' | 'server' | 'app' | 'database' | null
	/** Users the server refused this unbound node for (RT-50): never tried for them again. */
	refusedPrincipals?: string[]
	/**
	 * The database's pinned node moved off this node (a browser shared between accounts
	 * gives each account a device id, and so a node, of its own). Possibly shared with
	 * another user's database: never a session node, adopted or handed over. Its writes the
	 * server does not hold (asked by id) are re-authored under the store's own node.
	 */
	retired?: boolean
	/**
	 * Registered only because outbound-queue entries named it as their author, never as
	 * the database's own node (beta.12 queued operations a tab received from the user's
	 * other device). Which of its operations the server stores is asked by id, and those
	 * are settled; the rest stay held.
	 */
	fromQueue?: boolean
}

/**
 * A delivered operation the client deliberately did not apply, kept durably so it is
 * never silently lost and can be replayed (on start, after a schema upgrade, or on demand).
 */
export interface QuarantinedOperation {
	/** The operation as delivered (still encrypted when decryption failed). */
	operation: Operation
	/** Delivery sequence of the batch that carried it, or null for a legacy batch. */
	deliverySequence: number | null
	/**
	 * Its own delivery position, when the server sent one: its replay shows a record a
	 * scope retraction hid only when this comes after the retraction.
	 */
	position?: number
	/** Machine-readable reason (for example `APPLY_SKIPPED`, `REMOTE_CLOCK_DRIFT`). */
	code: string
	/** Human-readable explanation. */
	message: string
	/** Wall-clock time (ms) it was quarantined. Display only. */
	quarantinedAt: number
}

/**
 * Interface for persisting the outbound operation queue.
 * Operations must survive page refreshes and be sent when connection is re-established.
 */
export interface QueueStorage {
	/** Load all queued operations from persistent storage */
	load(): Promise<Operation[]>
	/** Persist an operation to the queue */
	enqueue(op: Operation): Promise<void>
	/** Remove acknowledged operations by their IDs */
	dequeue(ids: string[]): Promise<void>
	/** Return number of operations in storage */
	count(): Promise<number>
	/**
	 * Record that these queued operations were put on the wire at least once. A sent
	 * operation may already be stored on the server (its ack can be lost), so it must
	 * never be re-stamped by a clock rebase (W3 step 4). Optional: without it the flag
	 * lives for the engine's lifetime only.
	 *
	 * @param epochs - By operation id, the server's history epoch when it was first sent, for
	 *   those where one was named. Keep it with the flag: after the server was put back from a
	 *   copy it tells what the old server may have stored from what only the new one was sent
	 */
	markSent?(ops: Operation[], epochs?: ReadonlyMap<string, string>): Promise<void>
	/** Ids of queued operations recorded by {@link markSent}. */
	loadSentIds?(): Promise<string[]>
	/**
	 * The epochs recorded by {@link markSent}, by operation id. Optional: without it, an operation
	 * sent before a restart counts as one the old server may have stored.
	 */
	loadSentEpochs?(): Promise<ReadonlyMap<string, string>>
}

/**
 * A record of one outbound operation the server permanently refused. Preserved so
 * a rejected op is explainable and reconcilable rather than silently lost.
 */
export interface RejectedOperation {
	/** Content-addressed id of the rejected operation. */
	operationId: string
	/** Collection the operation targeted. */
	collection: string
	/** Record the operation targeted. */
	recordId: string
	/** Stable, machine-readable reason code from the server. */
	code: string
	/** Human-readable explanation. */
	message: string
	/** Whether resubmitting the identical operation may later succeed. */
	retriable: boolean
	/** Wall-clock time (ms since epoch) the rejection was recorded. Display only. */
	rejectedAt: number
}

/**
 * Interface for durably persisting operations the server rejected, so the record
 * survives a page refresh. Keyed by operation id (idempotent on re-rejection).
 */
export interface RejectedOperationStorage {
	/** Record (or overwrite) a rejected operation. */
	record(rejected: RejectedOperation): Promise<void>
	/** List all recorded rejected operations. */
	list(): Promise<RejectedOperation[]>
	/** Remove rejected operations by their operation ids (after the app reconciles them). */
	remove(operationIds: string[]): Promise<void>
}

/**
 * In-memory {@link RejectedOperationStorage}. The default when no durable store is
 * provided; suitable for tests and ephemeral sessions.
 */
export class MemoryRejectedOperationStorage implements RejectedOperationStorage {
	private readonly rejected = new Map<string, RejectedOperation>()

	async record(rejected: RejectedOperation): Promise<void> {
		this.rejected.set(rejected.operationId, rejected)
	}

	async list(): Promise<RejectedOperation[]> {
		return [...this.rejected.values()]
	}

	async remove(operationIds: string[]): Promise<void> {
		for (const id of operationIds) {
			this.rejected.delete(id)
		}
	}
}

/**
 * Thrown when an operation violates sync scope constraints.
 * This can happen when:
 * - A client tries to push an operation outside its configured scope
 * - The server rejects an operation because it falls outside the client's scope
 */
export class ScopeViolationError extends KoraError {
	constructor(
		public readonly operationId: string,
		public readonly collection: string,
		public readonly scope: Record<string, unknown>,
		message?: string,
	) {
		super(
			message ?? `Operation "${operationId}" in collection "${collection}" violates sync scope`,
			'SCOPE_VIOLATION',
			{ operationId, collection, scope },
		)
		this.name = 'ScopeViolationError'
	}
}

/**
 * Thrown when a sync scope configuration is invalid.
 */
export class InvalidScopeError extends KoraError {
	constructor(message: string, context?: Record<string, unknown>) {
		super(message, 'INVALID_SCOPE', context)
		this.name = 'InvalidScopeError'
	}
}
