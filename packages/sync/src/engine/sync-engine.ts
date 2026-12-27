import type {
	ApplyFailureReason,
	ApplyResult,
	KoraEvent,
	KoraEventEmitter,
	OfflineCompletion,
	OfflineCompletionMark,
	OfflineDataStatus,
	OfflineUnitKey,
	Operation,
	OperationTransform,
	VersionVector,
} from '@korajs/core'
import {
	APPLY_FAILURE_CODES,
	ClockDriftError,
	HybridLogicalClock,
	InvalidTimestampError,
	KoraError,
	RemoteClockDriftError,
	SyncError,
	canonicalizeProvenLegacyClear,
	defaultApplyFailureReason,
	isAuthoritativeNodeId,
	isServerNodeId,
	operationSchemaView,
	operationTransformsFingerprint,
} from '@korajs/core'
import { monotonicNow } from '@korajs/core/internal'
import { AwarenessManager } from '../awareness/awareness-manager'
import type { AwarenessMessage, AwarenessState } from '../awareness/types'
import { BlobChunkChannel } from '../blob/blob-chunk-channel'
import {
	createDeltaCursorFromBatch,
	decodeDeltaCursor,
	encodeDeltaCursor,
} from '../delta/delta-cursor'
import { SyncMetricsCollector } from '../diagnostics/metrics-collector'
import type { MetricsCollectorConfig } from '../diagnostics/metrics-collector'
import type {
	EncryptionKeyResponseMessage,
	EncryptionKeyResponseStatus,
} from '../encryption/key-messages'
import type { WrappedKeyRecord } from '../encryption/key-record'
import type { EncryptionKeyring, KeyServiceChannel, KeyServiceReply } from '../encryption/keyring'
import { EncryptionKeyError } from '../encryption/keyring'
import type { SyncEncryptor } from '../encryption/sync-encryptor'
import type {
	AcknowledgmentMessage,
	AwarenessStateWire,
	AwarenessUpdateMessage,
	BlobChunkPushMessage,
	BlobChunkRequestMessage,
	BlobChunkResponseMessage,
	HandshakeResponseMessage,
	HistoryAnswerMessage,
	OperationBatchMessage,
	OperationRejectedMessage,
	ScopeRetraction,
	SyncMessage,
	WireFormat,
	YjsDocUpdateMessage,
} from '../protocol/messages'
import { MAX_HISTORY_EPOCH_LENGTH, MAX_PROBE_OPERATION_IDS } from '../protocol/messages'
import { SYNC_PROTOCOL_VERSION, declaredProtocolVersion } from '../protocol/protocol-version'
import { RESTART_RULES_KEY, isProvisionalRulesKey } from '../protocol/rescope-key'
import { isSchemaMismatchReject } from '../protocol/schema-version'
import {
	JsonMessageSerializer,
	versionVectorToWire,
	wireToVersionVector,
} from '../protocol/serializer'
import type { MessageSerializer } from '../protocol/serializer'
import { RichtextDocChannel } from '../richtext/richtext-doc-channel'
import {
	type SyncQuerySubset,
	dedupeQuerySubsets,
	querySubsetContains,
} from '../scopes/query-subset'
import { operationMatchesScope } from '../scopes/scope-filter'
import { scopeViewKey } from '../scopes/scope-view-key'
import type { SyncTransport } from '../transport/transport'
import type {
	DeliveryAnchorRecord,
	DeltaCursor,
	HistoryEpochRecord,
	UnrecoveredOperation,
} from '../types'
import {
	type AdoptionScheduleInfo,
	type HeldNodeInfo,
	type HeldReason,
	type LocalNodeInfo,
	MemoryRejectedOperationStorage,
	type QuarantinedOperation,
	type QueueStorage,
	type RejectedOperation,
	type RejectedOperationStorage,
	type SyncConfig,
	type SyncScopeMap,
	type SyncState,
	type SyncStatePersistence,
	type SyncStatusInfo,
} from '../types'
import { DeliveryPosition } from './delivery-position'
import { recoverLostHistory } from './history-recovery'
import { HoldingEmitter } from './holding-emitter'
import { MemoryQueueStorage } from './memory-queue-storage'
import type { OutboundBatch } from './outbound-queue'
import { OutboundQueue } from './outbound-queue'
import type {
	BulkReplication,
	BulkReplicationMergeResult,
	SyncStore,
	SyncStoreBatch,
} from './sync-store'
import { type InboundVerification, verifyInboundOperation } from './verify-inbound'

const DEFAULT_BATCH_SIZE = 100

/** Longest wait before a throttled history offer is sent again. */
const MAX_OFFER_RETRY_MS = 60_000

/** Most operations a history recovery report names; the rest are only counted. */
const MAX_REPORTED_UNRECOVERED = 500

/**
 * Smallest server frontier (delivery sequences) whose initial stream is applied into a
 * scratch replica (S3). Below it the replica's setup costs more than the journal it avoids.
 */
const DEFAULT_BULK_REPLICATION_MIN_OPERATIONS = 2000
/**
 * The replica is an in-memory database, so a scope too large for memory is applied directly:
 * above this server frontier staging is not started, and a replica that grows past
 * {@link DEFAULT_BULK_REPLICATION_MAX_BYTES} is merged as it is and the rest continues directly.
 * 150,000 follows the browser measurement in docs/design/first-visit-parity.md: peak browser RSS
 * rose about 420 MiB at 20k operations and 920 MiB at 100k, so 300k would approach 2.7 GiB.
 */
const DEFAULT_BULK_REPLICATION_MAX_OPERATIONS = 150_000
/** Transient merge failures after which a stream stops being staged. */
const STAGING_FAILURE_LIMIT = 2
const DEFAULT_BULK_REPLICATION_MAX_BYTES = 256 * 1024 * 1024

/**
 * Most operations one storage transaction applies of a delivery batch (C3); a larger batch
 * is applied in chunks of this size. Live queries, local writes and other tabs' requests
 * wait behind an open transaction, each with a 30 s worker timeout: measured on native
 * SQLite a batch applies at about 0.75 ms per operation under heavy load (about 0.4 s for
 * 500); the browser's per-operation cost is several times that and still leaves a wide
 * margin. The server's default batch is 100.
 */
export const MAX_DELIVERY_TRANSACTION_OPERATIONS = 500

/**
 * Longest a staged delivery batch applies before giving the page back (milliseconds). The fold
 * of a staged batch runs on the main thread (about 350 us per operation), so a 100-operation
 * batch is one task of 35 ms at full speed and 140 ms on a phone-class CPU, which is what the
 * parity contract measures as a stall (K2) and as blocking time (P8). Yielding changes when
 * the work runs, never what it does: the batch is still one transaction in the same order.
 */
const STAGED_APPLY_SLICE_MS = 6

/**
 * Hand the main thread back so input and paint can run: a macrotask, not a microtask. A message
 * channel is used because browsers clamp nested `setTimeout` calls to 4 ms, which would double
 * the time a staged stream takes.
 */
function yieldToMainThread(): Promise<void> {
	if (typeof MessageChannel === 'undefined') {
		return new Promise<void>((resolve) => setTimeout(resolve, 0))
	}
	return new Promise<void>((resolve) => {
		const channel = new MessageChannel()
		channel.port1.onmessage = () => {
			channel.port1.close()
			resolve()
		}
		channel.port2.postMessage(null)
	})
}

/** Most digests in flight at once while a batch is verified before its transaction (C1.0(a)). */
const VERIFY_CONCURRENCY = 64
const DEFAULT_SCHEMA_VERSION = 1
/**
 * A device's status goes to the server this long after the last change, so a burst of writes
 * (each changing the pending count) is one message.
 */
const DEVICE_STATUS_DEBOUNCE_MS = 5000
const DEFAULT_OUTBOUND_ACK_TIMEOUT_MS = 30000
const DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS = 250
const DEFAULT_OUTBOUND_RETRY_MAX_DELAY_MS = 30000
/**
 * How many own sequence numbers the engine reads from the op log at a time when it
 * (re)builds the upload set. Bounds memory during the one-time upgrade re-upload of a
 * device's whole history: the next chunk is read only once the previous one is resolved.
 * Large on purpose: an engine without sync-state persistence re-reads its history on
 * every start, and against a legacy (version-vector) server a relay of a later chunk
 * that overtakes a dropped earlier one leaves a vector gap on peers.
 */
const OWN_LOG_SCAN_CHUNK = 2000
/**
 * A delivered operation stamped further than this ahead of the trusted reference time
 * is quarantined instead of applied (SYNC-7). Matches the HLC's own refusal threshold.
 */
const MAX_REMOTE_FUTURE_MS = 5 * 60_000
/**
 * Consecutive failed durability barriers before uploads stop waiting for local durability
 * (RT-49). A transient failure (a busy IndexedDB transaction) postpones the upload and
 * retries; a persistent one (quota exceeded, a broken store) would otherwise withhold every
 * write from the reachable server while the app keeps writing into memory. Once the device
 * may lose its local tail anyway, the server is the better place for it: RT-35 recovery
 * (handshake raise, full resync, renumber on SEQUENCE_CONFLICT) restores it after a reload.
 */
const DURABILITY_FAILURES_BEFORE_DEGRADED = 3
/**
 * Backoff of a parked adoption (RT-46): an adopted node whose uploads the server keeps
 * deferring is retried once anything else from this database uploaded, or after this
 * delay (doubling per consecutive park, capped).
 */
const ADOPTION_PARK_BASE_MS = 30_000
const ADOPTION_PARK_MAX_MS = 60 * 60_000
/** Terminal marker of held writes the app discarded from sync (RT-50). */
const HELD_DISCARDED_CODE = 'HELD_DISCARDED'
/** Marker code of a write the server was found to store already (see `settleQueuedNode`). */
const SETTLED_ON_SERVER_CODE = 'SETTLED_ON_SERVER'
/** `FoldStateError.code` (`@korajs/core`): a record state the fold cannot merge into. */
const FOLD_STATE_INVALID_CODE = 'FOLD_STATE_INVALID'
/** Times one start() begins again because the signed-in user changed while connecting (RT-52). */
const MAX_PRINCIPAL_RESTARTS = 2
/**
 * A live session of this tab's own node ends to retry a parked adoption (that other
 * uploads may have unblocked) at most this soon after it was parked, so a node the
 * server defers for good costs at most one reconnect per interval (RT-46).
 */
const ADOPTION_YIELD_MIN_MS = 30_000
/** Minimum time between two full resyncs triggered by SEQUENCE_CONFLICT recoveries (RT-44). */
const FULL_RESYNC_MIN_INTERVAL_MS = 60_000
/** Quarantine reason codes for inbound operations the client did not apply (W4). */
const QUARANTINE_CODES = {
	DECRYPT_FAILED: 'DECRYPT_FAILED',
	REMOTE_CLOCK_DRIFT: 'REMOTE_CLOCK_DRIFT',
	TRANSFORM_UNAVAILABLE: 'SCHEMA_TRANSFORM_UNAVAILABLE',
	TRANSFORM_INVALID: 'SCHEMA_TRANSFORM_INVALID',
} as const

/** A taken outbound batch, from the moment it leaves the queue until it is resolved. */
interface InFlightUpload {
	batch: OutboundBatch
	/** Wire message id once sent; acks are matched to batches by it (SYNC-4). */
	messageId: string | null
	/** Session the batch was taken in; a batch from an older session is never sent. */
	epoch: number
	/** A retriable rejection hit this batch: back off before flushing again. */
	retryBackoff: boolean
}

/** A local node's unsynced operations (see SyncEngine.countUnsyncedOfNode). */
interface UnsyncedOfNode {
	count: number
	notQueued: number
	ids: ReadonlySet<string>
	deps: ReadonlySet<string>
}

/**
 * Valid state transitions for the sync engine state machine.
 */
/** Server error codes that end a session because its credential expired or was revoked. */
function isCredentialEndingCode(code: string): boolean {
	return code === 'AUTH_EXPIRED' || code === 'AUTH_REVOKED'
}

/** Messages that act on the session they arrived in (see `enqueueMessage`). */
const SESSION_BOUND_MESSAGES: ReadonlySet<SyncMessage['type']> = new Set([
	'handshake-response',
	'operation-batch',
	'acknowledgment',
	'awareness-update',
	'history-answer',
])

/** How long the server may take to answer a handshake before the session is given up. */
const HANDSHAKE_TIMEOUT_MS = 60_000
/** The most the limit grows to while the server keeps missing it. */
const HANDSHAKE_TIMEOUT_MAX_MS = 8 * HANDSHAKE_TIMEOUT_MS

/** Delays between new measurements while a remote operation seems to be from the future. */
const REMEASURE_INITIAL_MS = 5000
const REMEASURE_MAX_MS = 10 * 60_000

/** How far ahead of its clock the server accepts an operation (its ingest check). */
const SERVER_FUTURE_TOLERANCE_MS = 60_000

/** A device clock ahead of the server by more than this is reported as fast. */
const FAST_CLOCK_MS = SERVER_FUTURE_TOLERANCE_MS

/** A device clock behind the server by more than this is reported as slow. */
const SLOW_CLOCK_MS = 10 * 60_000

/** This device's clocks at one moment. */
interface ClockReading {
	wall: number
	/** Never set by anyone, or null where the platform has none. */
	monotonic: number | null
}

function readClocks(): ClockReading {
	return {
		wall: Date.now(),
		monotonic: typeof performance === 'undefined' ? null : performance.now(),
	}
}

const VALID_TRANSITIONS: Record<SyncState, SyncState[]> = {
	disconnected: ['connecting'],
	connecting: ['handshaking', 'error', 'disconnected'],
	handshaking: ['syncing', 'error', 'disconnected'],
	syncing: ['streaming', 'error', 'disconnected'],
	streaming: ['disconnected', 'error'],
	error: ['disconnected'],
}

/**
 * Options for creating a SyncEngine.
 */
export interface SyncEngineOptions {
	/** Transport implementation (WebSocket, memory, etc.) */
	transport: SyncTransport
	/** Local store implementing SyncStore */
	store: SyncStore
	/** Sync configuration */
	config: SyncConfig
	/** Message serializer. Defaults to JSON. */
	serializer?: MessageSerializer
	/** Event emitter for DevTools integration */
	emitter?: KoraEventEmitter
	/** Queue storage for persistent outbound queue. Defaults to in-memory. */
	queueStorage?: QueueStorage
	/**
	 * Durable storage for operations the server rejected. Defaults to in-memory.
	 * Provide a store-backed implementation so rejections survive a page refresh.
	 */
	rejectedStorage?: RejectedOperationStorage
	/**
	 * Optional encryptor for end-to-end encryption.
	 * When provided, `data` and `previousData` fields of operations are encrypted
	 * before sending and decrypted after receiving. The server never sees plaintext data.
	 */
	encryptor?: SyncEncryptor
	/**
	 * End-to-end encryption keyring (ENC-1): the server-stored, passphrase-wrapped data
	 * keys, opened during each handshake before any operation is exchanged. Takes the
	 * place of `encryptor`. While it is locked, sync does not connect.
	 */
	keyring?: EncryptionKeyring
	/** How long a key-service request may take before the session is retried (ms). */
	keyServiceTimeoutMs?: number
	/** Optional configuration for the metrics collector. */
	metricsConfig?: MetricsCollectorConfig
	/** Op-log backed sync state (last acked server vector, unsynced counts). */
	syncState?: SyncStatePersistence
}

/**
 * Diagnostics snapshot for debugging and support.
 */
export interface SyncDiagnostics {
	state: SyncState
	status: SyncStatusInfo
	nodeId: string
	url: string
	schemaVersion: number
	lastSyncedAt: number | null
	lastSuccessfulPush: number | null
	lastSuccessfulPull: number | null
	conflicts: number
	pendingOperations: number
	hasInFlightBatch: boolean
	reconnecting: boolean
	deliveryWatermark: number
	deliveryGapRepeatCount: number
	timestamp: number
}

/** What a node rotation / re-authoring returns (see {@link SyncStore.rotateNodeId}). */
interface RotationResult {
	nodeId: string
	operations: Operation[]
	idMapping?: Record<string, string>
}

/** A retired node's operations asked about in the current handshake (see `prepareOperationProbe`). */
interface PendingOperationProbe {
	/**
	 * `retired`: a node this database moved off (its writes the server lacks are
	 * re-authored). `queued`: a node known only from outbound-queue entries (the stored
	 * operations are settled; the rest stay held as they are).
	 */
	kind: 'retired' | 'queued'
	nodeId: string
	operations: Operation[]
	/** Every sequence of the node up to this one is settled once the answer is handled. */
	throughSeq: number
	/** The node has more unsettled operations above `throughSeq` (asked at the next handshake). */
	more: boolean
	/** Its operations up to `throughSeq` the server refused for good (settled, never re-authored). */
	refused: string[]
	/**
	 * Releases the node's lock, held from the question to the repair: no live tab still
	 * writing (and uploading) under the retired node runs while its writes are re-authored.
	 */
	release: () => void
}

let nextMessageId = 0
let nextQuerySubsetId = 0

/** Rejection code for a local operation the uplink scope refuses (recorded client-side). */
const OUT_OF_UPLINK_SCOPE = 'OUT_OF_UPLINK_SCOPE'
/** The server holds another operation of this node under the sequence number (RT-35). */
const SEQUENCE_CONFLICT = 'SEQUENCE_CONFLICT'
/**
 * Non-retriable rejection codes that never become a durable terminal marker (RT-36): the
 * operation was not refused for its content, so uploading it later may succeed.
 */
const NON_TERMINAL_REJECTION_CODES: ReadonlySet<string> = new Set([
	SEQUENCE_CONFLICT,
	'NODE_ID_MISMATCH',
	OUT_OF_UPLINK_SCOPE,
])
/** Default deadline of one key-service request. */
const DEFAULT_KEY_SERVICE_TIMEOUT_MS = 15_000

function generateMessageId(): string {
	return `msg-${Date.now()}-${nextMessageId++}`
}

/**
 * Upper bound on the number of per-view delivery watermarks retained (in memory and in
 * persistence). A client that churns through many distinct views (for example a search that
 * registers a fresh query subscription per keystroke) would otherwise accumulate an
 * unbounded number of `_kora_meta` rows. Cold views are evicted least-recently-used; the
 * default view and the live view are never evicted. Eviction is a storage/performance
 * tradeoff only, never a correctness one: an evicted view back-fills from 0 (deduplicated)
 * when next visited.
 */
const MAX_DELIVERY_VIEW_WATERMARKS = 64

/**
 * Deterministic JSON stringify with sorted object keys, so two equal values always
 * produce the identical string. Used to build a stable sync-view signature for keying the
 * per-view delivery watermark.
 */
function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value) ?? 'null'
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(',')}]`
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
	return `{${entries.join(',')}}`
}

/**
 * Most query views a handshake carries. A server refuses more than its `maxSyncQueries`
 * (1,000 by default) without retrying, so the client stays well under it on its own.
 */
export const MAX_HANDSHAKE_QUERY_SUBSETS = 500

/**
 * Keep the query views under MAX_HANDSHAKE_QUERY_SUBSETS: past it, the collections with the
 * most views stop being restricted. A collection with no view is synced whole (the server and
 * `querySubsetContains` both read it that way), which covers every view it had, so its entries
 * are dropped: the device then receives more of the collection, never less. With more
 * collections than the cap, this can drop them all, which is a full sync.
 */
function capQuerySubsets(subsets: SyncQuerySubset[]): SyncQuerySubset[] {
	if (subsets.length <= MAX_HANDSHAKE_QUERY_SUBSETS) return subsets
	const counts = new Map<string, number>()
	for (const subset of subsets)
		counts.set(subset.collection, (counts.get(subset.collection) ?? 0) + 1)
	const unrestricted = new Set<string>()
	let total = subsets.length
	for (const [collection, count] of [...counts].sort(([, countA], [, countB]) => countB - countA)) {
		if (total <= MAX_HANDSHAKE_QUERY_SUBSETS) break
		unrestricted.add(collection)
		total -= count
	}
	return subsets.filter((subset) => !unrestricted.has(subset.collection))
}

/**
 * Core sync orchestrator. Manages the sync lifecycle:
 * disconnected → connecting → handshaking → syncing → streaming
 *
 * Coordinates handshake, delta exchange, and real-time streaming
 * between a local store and a remote sync server.
 */
export class SyncEngine {
	private state: SyncState = 'disconnected'
	/** Listeners registered through {@link onStateChange}. */
	private readonly stateListeners = new Set<(state: SyncState) => void>()
	private readonly transport: SyncTransport
	private readonly store: SyncStore
	private readonly config: SyncConfig
	private readonly serializer: MessageSerializer
	private readonly emitter: KoraEventEmitter | null
	private readonly holdingEmitter: HoldingEmitter | null
	private readonly activityListeners = new Set<() => void>()
	private readonly outboundQueue: OutboundQueue
	private readonly rejectedStorage: RejectedOperationStorage
	private readonly batchSize: number
	private readonly outboundAckTimeoutMs: number
	private readonly outboundRetryBaseDelayMs: number
	private readonly outboundRetryMaxDelayMs: number
	private readonly encryptor: SyncEncryptor | null
	private readonly keyring: EncryptionKeyring | null
	private readonly keyServiceTimeoutMs: number
	/** Key-service requests awaiting their response, by request id. */
	private readonly keyRequests = new Map<
		string,
		{
			resolve: (message: EncryptionKeyResponseMessage) => void
			reject: (error: Error) => void
			timer: ReturnType<typeof setTimeout>
		}
	>()
	/** Sync is paused because the encryption keyring is locked (ENC-1). */
	private encryptionLocked = false
	/** A key-record refresh for an unknown key version is running. */
	private keyRefreshInFlight = false
	private readonly awarenessManager: AwarenessManager
	private readonly richtextDocChannel: RichtextDocChannel
	private readonly blobChunkChannel: BlobChunkChannel
	private readonly metricsCollector: SyncMetricsCollector
	private readonly syncState: SyncStatePersistence | null

	private remoteVector: VersionVector = new Map()
	/** Runs before each outbound operation batch is sent (see setOutboundPreparer). */
	private outboundPreparer: ((operations: Operation[]) => Promise<void>) | null = null
	/**
	 * Per-device node token the server issued at this node id's first anonymous claim
	 * (RT-12). Presented in every handshake; persisted next to the node id when the
	 * sync-state persistence supports it, otherwise kept for this engine's lifetime.
	 */
	private nodeToken: string | null = null
	/**
	 * Node ids the server named authoritative in its last accepted handshake response
	 * (protocol v2). Null until a protocol-2 server answered in this engine's lifetime;
	 * loaded from persistence on start. See {@link SyncEngine.getAuthoritativeNodeIds}.
	 */
	private authoritativeNodeIds: string[] | null = null
	/** Protocol version of the server in the current session (1 for a beta.12-era server). */
	private serverProtocolVersion = 1
	/** Whether any server answered a handshake (serverProtocolVersion is then real). */
	private serverProtocolKnown = false
	private lastAckedServerVector: VersionVector = new Map()
	private cachedUnsyncedCount = 0
	private lastSyncedAt: number | null = null
	private lastSuccessfulPush: number | null = null
	private lastSuccessfulPull: number | null = null
	private conflictCount = 0
	/**
	 * Every outbound batch taken from the queue and not yet resolved, keyed by queue batch
	 * id: handshake-delta and streaming batches alike. An ack resolves only the batch it
	 * names (SYNC-4); a close returns all of them to the queue.
	 */
	private readonly inFlightUploads = new Map<string, InFlightUpload>()
	/** Wire message id -> queue batch id, for ack and rejection correlation. */
	private readonly uploadByMessageId = new Map<string, string>()
	/** Incremented on every connect and every disconnect; stale async sends check it. */
	private sessionEpoch = 0
	/**
	 * Counts stop() calls. A start() that is still preparing (credentials, node choice, state
	 * loads) when stop() runs must not carry on: the owner may close the store right after.
	 */
	private stopRequests = 0
	/**
	 * The stop count the latest start attempt began with: a stop() since then cancelled it
	 * (see start).
	 */
	private startAttemptStops = 0
	/** Set by destroy(): the engine never connects or arms a timer again. */
	private destroyed = false
	private readonly statusListeners = new Set<() => void>()
	private readonly settledListeners = new Set<() => void>()
	/**
	 * Contiguous acknowledged prefix of this device's own operations (W3 step 2): every
	 * own op with sequence <= this is stored on the server, terminally rejected and
	 * recorded, or not upload-eligible. Never advanced by a server-advertised vector.
	 */
	private ownAckedThrough = 0
	/** Node id the prefix belongs to (a rotation starts a new prefix at 0). */
	private ownTrackingNodeId: string | null = null
	/** Highest own sequence read from the op log this session (above the prefix). */
	private ownScannedThrough = 0
	/**
	 * Own sequences above the prefix that this session knows about, mapped to the ids of
	 * their operations that are still unresolved. An empty set marks a sequence resolved.
	 */
	private readonly ownUnresolved = new Map<number, Set<string>>()
	/** Ids resolved at sequences the log scan has not reached yet (skip on scan). */
	private readonly ownResolvedAhead = new Map<string, number>()
	private ownTrackingChain: Promise<void> = Promise.resolve()
	/** Inbound quarantine kept in memory when the engine has no sync-state persistence. */
	private readonly memoryQuarantine = new Map<string, QuarantinedOperation>()
	private outboundRetryAttempt = 0
	private outboundRetryTimer: ReturnType<typeof setTimeout> | null = null
	/** {@link pushOperation} calls not yet enqueued; the streaming flush waits for 0. */
	private pendingPushes = 0
	private reconnecting = false
	private schemaBlocked = false
	private clockBlocked = false
	private clockSkewMs: number | null = null
	/** This device's clock when the current handshake went out (see {@link measureClockSkew}). */
	private handshakeSentAt: ClockReading | null = null
	/** How often {@link remeasureClock} measured again without releasing every operation. */
	private remeasures = 0
	private remeasureTimer: ReturnType<typeof setTimeout> | null = null
	/** The server's clock, not this device's, is the wrong one (see {@link isServerClockBehind}). */
	private serverClockBehind = false
	/** The newest stamp the server holds, when its clock once ran ahead (else: no limit raised). */
	private serverAcceptsThrough = Number.NEGATIVE_INFINITY
	/** How often in a row the server did not answer the handshake in time. */
	private handshakeTimeouts = 0
	/** Uploads refused as future-stamped since the server last stored one. */
	private timestampRefusals = 0
	/** When the server accepts a change that must keep a stamp from the future; null: none. */
	private waitsUntil: number | null = null
	/** Operations the last clock rebase replaced, for a write that was still being queued. */
	private rebasedOperations = new Map<string, Operation>()
	private blobStorageEnabled = false
	private blobPossessionProof = false
	private suspensionReason: string | null = null
	private authRejected = false
	/**
	 * Set when the server ended the session with AUTH_EXPIRED or AUTH_REVOKED. The
	 * next connect asks the auth callback for a refreshed token (never the cached
	 * one the server just refused) and is cleared by an accepted handshake.
	 */
	private credentialRefreshRequired = false
	/** A refused credential was already answered with a forced refresh (see handleError). */
	private refusedCredentialRefreshed = false
	/** The credential the current session presented, and the one a server refused. */
	private presentedToken: string | undefined
	private refusedToken: string | undefined
	private serverFrontier: number | null = null
	private hasInFlightDeliveryBatch = false
	private blockedFailure: import('../types').ActiveApplyFailure | null = null
	/** Completion marks by view signature, as last read or written (offline readiness). */
	private offlineMarks = new Map<string, OfflineCompletionMark>()
	/** Open delivery unit keys of every engine and tab, as last read or written. */
	private offlineUnits: OfflineUnitKey[] = []
	/** Views whose mark is committed but not yet known to be in a persisted snapshot. */
	private volatileMarks = new Set<string>()
	/** Each view's durable watermark as stored (this tab's other engines may advance it). */
	private offlineWatermarks = new Map<string, number>()
	/**
	 * Each view's delivery anchor with the watermark it belongs to. Reported at handshake only
	 * while it matches the view's watermark, so a lost or stale one is never sent.
	 */
	private deliveryAnchors = new Map<string, DeliveryAnchorRecord>()
	/** The server history this device last rebased onto, and whether it still owes it operations. */
	private historyEpoch: HistoryEpochRecord | null = null
	/** Answers this session awaits from the server while it sends lost history back, by message id. */
	private readonly historyReplies = new Map<
		string,
		{
			resolve: (answer: HistoryAnswerMessage | null) => void
			reject: (error: Error) => void
			timer: ReturnType<typeof setTimeout> | null
		}
	>()
	/** The lost operations being sent back right now, by id, and those of them refused for good. */
	private historyResupply: { nodeIds: Map<string, string>; refused: Set<string> } | null = null
	/** True once the persisted per-view watermarks were read (the first start). */
	private deliveryViewsLoaded = false
	/** The completion last built for a final batch, so the cache mirrors what was stored. */
	private lastOfflineCompletion: OfflineCompletion | null = null
	/** This engine's open unit (one at a time), so units of two tabs never share a key. */
	private offlineUnit: OfflineUnitKey | null = null
	/** Random per engine, so two engines opening a unit from one base use different keys. */
	private readonly offlineSessionId =
		`${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`
	private outboundAckTimer: ReturnType<typeof setTimeout> | null = null
	private startPromise: Promise<void> | null = null
	private stopPromise: Promise<void> | null = null
	private reconnectPromise: Promise<void> | null = null
	/** {@link stopRequests} when the running reconnect began: a later stop() cancels it. */
	private reconnectStops = 0
	/** Starts waiting for a cancelled attempt to settle. */
	private queuedStarts = 0
	private handshakeTimer: ReturnType<typeof setTimeout> | null = null
	/** A node-id rotation started by NODE_ID_CLAIMED; the next connect waits for it (RT-21). */
	private nodeRotation: Promise<void> | null = null
	/** The retired node's operations this session's handshake asked the server about. */
	private pendingProbe: PendingOperationProbe | null = null
	/** A retired node has more operations to ask about: the next session continues. */
	private retiredRepairContinues = false
	/**
	 * Highest sequence of each queue-only node the server was already asked about in the
	 * current chain of probe handshakes. Probe progress is kept apart from the settled
	 * prefix: a node with a write the server lacks keeps its prefix at that write (the write
	 * stays held) but must not make every later handshake ask about the same node again.
	 */
	private probeCursor = new Map<string, number>()
	/** The next handshake continues a chain of probes (the cursor is kept); otherwise it restarts. */
	private probeChainContinues = false
	/** The retired-node repair of the current handshake, while it runs (stop() waits for it). */
	private repairInFlight: Promise<void> | null = null
	/**
	 * Node id of the current (or last) session. Usually the store's node id; while the
	 * engine adopts the unsynced writes of a node no live tab uses (RT-40) it is that
	 * node. A session uploads only operations authored under its node id.
	 */
	private sessionNodeId: string | null = null
	/** Node id the in-memory node token belongs to. */
	private nodeTokenNodeId: string | null = null
	/** Releases the lock held on an adopted node (RT-40); null when not adopting. */
	private releaseAdoption: (() => void) | null = null
	/**
	 * Ids of operations the server refused for good (RT-36). Cache of the durable markers,
	 * and the only record when the persistence layer has none (engine lifetime).
	 */
	private readonly terminalRejected = new Set<string>()
	/** Nodes accepted at a handshake, when the persistence layer keeps no registry. */
	private readonly memoryAcceptedNodes = new Set<string>()
	/** Every node id this database authored operations under (loaded at start). */
	private localNodeIds = new Set<string>()
	/** Local nodes whose unsynced writes are held for another principal (RT-38). */
	private heldNodeIds = new Set<string>()
	/** Unsynced, unqueued operations of other uploadable local nodes (RT-40), counted pending. */
	private otherNodesPending = 0
	/** Unsynced, unqueued operations of held nodes (RT-38), reported separately. */
	private heldPending = 0
	/** Held local nodes as of the last session start (RT-50), for status.heldNodes. */
	private heldNodeInfos: HeldNodeInfo[] = []
	/**
	 * The server holds operations of this node that the device lost (RT-35): the delivery
	 * watermark was reset so the next session resyncs from 0, which fetches them back.
	 * The session ends once its in-flight uploads are resolved.
	 */
	private ownRecoveryPending = false
	/**
	 * The signed-in user as resolved for the current session (RT-42): a user id, null
	 * (nobody signed in) or undefined (the app does not tell the engine).
	 */
	private principal: string | null | undefined = undefined
	/**
	 * The user whose credential the current session's handshake carried (RT-50, RT-52):
	 * re-read after the credential fetch, so an accepted handshake binds a node to the
	 * user the server accepted it for, never to a user who signed out meanwhile.
	 */
	private sessionPrincipal: string | null | undefined = undefined
	/** Serializes store bindings to the signed-in user (RT-52). */
	private principalChain: Promise<void> = Promise.resolve()
	/** Adoption schedule kept in memory when the persistence layer has none (RT-46). */
	private memorySchedule: AdoptionScheduleInfo = { progress: 0, parked: {} }
	/** The schedule had parked adoptions when last read or written (RT-46). */
	private scheduleHasParked = false
	/**
	 * Local nodes with unsynced writes this session did not adopt (RT-46): parked (no
	 * progress last time) or waiting for another local node's unsynced parent.
	 */
	private deferredAdoptions: Array<{
		nodeId: string
		reason: 'parked' | 'causal'
		parkedAtMs: number
		untilMs: number
		progressMark: number
	}> = []
	/** Operations acknowledged in this session (RT-46: a yield needs progress). */
	private sessionAcked = 0
	/** An upload of the adopted node came back unprocessed in this session (RT-46). */
	private adoptionStalled = false
	/**
	 * The session node's entry in this session's handshake vector (RT-44). The server held
	 * nothing of the node above it then; a SEQUENCE_CONFLICT above it was caused by an
	 * operation stored during this session by another live copy of this database.
	 */
	private handshakeOwnEntry = 0
	/** When this engine last reset delivery for a SEQUENCE_CONFLICT recovery (RT-44). */
	private lastFullResyncAt = Number.NEGATIVE_INFINITY
	/** A recovery full resync was rate-limited; the next session start after the interval runs it. */
	private fullResyncDeferred = false
	/** Consecutive failed durability barriers before an upload (RT-49). */
	private durabilityFailures = 0
	/** Uploads proceed without local durability: the barrier failed persistently (RT-49). */
	private durabilityDegraded = false

	// Track delta exchange state
	private deltaBatchesReceived = 0
	private deltaReceiveComplete = false
	private deltaSendComplete = false
	/** Outbound delta batch message IDs awaiting ACK when strictHandshake is enabled */
	private pendingDeltaBatchAcks = new Set<string>()

	/**
	 * The effective scope for this sync session.
	 * Starts as the configured scopeMap. After handshake, may be replaced
	 * with the server-accepted scope (server is authoritative).
	 */
	private activeScope: SyncScopeMap | undefined
	/** Server-authoritative upload authorization, separate from the downloaded view. */
	private activeUplinkScope: SyncScopeMap | undefined
	/**
	 * The downlink scope the server accepted at the last handshake that named one
	 * (SYNC-11), persisted. The next handshake reports its key and that view's watermark
	 * so the server can resume the stream of an unchanged grant. Never sent as the
	 * requested scope: a later-widened grant must not be narrowed to it.
	 */
	private lastAcceptedScope: SyncScopeMap | null = null
	/** Records whose committed writes are still on their way into the outbound queue. */
	private readonly pushingRecords = new Map<string, number>()
	/**
	 * The delivery position: the live watermark, the per-view cache and the access read rules'
	 * key this device was last fully re-scoped under. Private state of its own class (see
	 * delivery-position.ts): the engine changes it through methods only.
	 */
	private readonly position = new DeliveryPosition()

	/** Live query subsets registered from reactive subscriptions */
	private querySubsets = new Map<string, SyncQuerySubset>()
	/** Bumped whenever an input of {@link getActiveQuerySubsets} changes (its memo key). */
	private querySubsetsVersion = 0
	private activeSubsetsMemo: { version: number; value: SyncQuerySubset[] } | null = null
	private signatureMemo: {
		version: number
		scope: SyncScopeMap | undefined
		value: string
	} | null = null
	/**
	 * The view before a burst of live-query (un)registrations, switched from once on the next
	 * timer turn (or at the next view read) instead of once per call: a list mounting a query
	 * per row registers thousands across one render's microtasks.
	 */
	private pendingViewChange: { signature: string; effective: SyncQuerySubset[] } | null = null
	/** A burst of view changes made while the stored watermarks load, judged once (see changeQuerySubsets). */
	private pendingReconnectCheck: ReturnType<typeof setTimeout> | null = null
	private pendingViewTimer: ReturnType<typeof setTimeout> | null = null
	private staticQuerySubsets: SyncQuerySubset[] = []
	/** Subsets of `app.offline.keep()` pins (offline-readiness design 4.3). */
	private pinQuerySubsets: SyncQuerySubset[] = []
	private querySubsetReconnectTimer: ReturnType<typeof setTimeout> | null = null
	/**
	 * The query subsets the live session's handshake asked for (serialized). A query-subset
	 * change only needs a reconnect when the subsets now differ from it: one registered before
	 * the handshake went out (the app subscribed while the store was opening) is already in it.
	 * The delivery signature is not comparable here: the server's accepted scope changes it
	 * after the handshake without the subsets having changed.
	 */
	private handshakeSubsetsKey: string | null = null
	/**
	 * Fires when the earliest parked adoption's backoff runs out (RT-53): an idle session of
	 * this tab's own node then hands over to it, so a closed tab's deferred writes are
	 * retried even if this tab never writes or reconnects.
	 */
	private adoptionRetryTimer: ReturnType<typeof setTimeout> | null = null

	/** Resume cursor for paginated initial sync (persisted across reconnects) */
	private resumeDeltaCursor: DeltaCursor | null = null
	private initialSyncTotalBatches = 0
	/** Delivery watermark when this session's catch-up began: 0 means the device's first download. */
	private sessionStartWatermark: number | null = null

	/**
	 * First-visit parity S3: the scratch replica a large initial stream is applied into
	 * (null otherwise). While it is set, `deliveryWatermark` is the STAGED stream position
	 * and `staging.liveWatermark` is the durable one; nothing of the stream is in the live
	 * database until the final batch merges.
	 */
	private staging: ActiveStaging | null = null
	/**
	 * The stored rules key says "restart" while a batch without a key of its own narrows the view;
	 * the batch's commit puts back the one in `position`.
	 */
	private keyWithheld = false
	/**
	 * Set after a merge that cannot succeed (a structural reason) or that threw twice in a row,
	 * so the re-replication applies directly: repeating it would only waste work. One transient
	 * failure retries staging (see `stagingFailures`). It stays set for the engine's life, except
	 * that a different signed-in user, or a full resync requested by the app, clears it.
	 */
	private stagingDisabled = false
	/** Consecutive transient merge failures; staging is switched off at {@link STAGING_FAILURE_LIMIT}. */
	private stagingFailures = 0
	/** Staged batches being applied: their events are held even if the replica was dropped under them. */
	private stagedBatchesInFlight = 0
	/** Moves whenever something drops the delivery position (see `dropStaging`, full resync). */
	private deliveryGeneration = 0
	/** Schema transforms: the engine checks views, the store folds them (RT-84). */
	private readonly operationTransforms: readonly OperationTransform[]
	private deliveryGapRepeatCount = 0
	private lastDeliveryGapKey: string | null = null

	constructor(options: SyncEngineOptions) {
		this.transport = options.transport
		this.store = options.store
		this.config = options.config
		this.operationTransforms = resolveOperationTransforms(options.config, options.store)
		this.serializer = options.serializer ?? new JsonMessageSerializer()
		// Delivery events of a staged stream are held until its merge commits.
		this.holdingEmitter = options.emitter
			? new HoldingEmitter(
					options.emitter,
					() => this.staging !== null || this.stagedBatchesInFlight > 0,
					() => {
						for (const listener of this.activityListeners) listener()
					},
				)
			: null
		this.emitter = this.holdingEmitter
		this.batchSize = options.config.batchSize ?? DEFAULT_BATCH_SIZE
		this.outboundAckTimeoutMs =
			options.config.outboundAckTimeoutMs ?? DEFAULT_OUTBOUND_ACK_TIMEOUT_MS
		this.outboundRetryBaseDelayMs = Math.max(
			0,
			options.config.outboundRetryBaseDelayMs ?? DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS,
		)
		this.outboundRetryMaxDelayMs = Math.max(
			this.outboundRetryBaseDelayMs,
			options.config.outboundRetryMaxDelayMs ?? DEFAULT_OUTBOUND_RETRY_MAX_DELAY_MS,
		)
		this.encryptor = options.encryptor ?? null
		this.keyring = options.keyring ?? null
		this.keyServiceTimeoutMs = options.keyServiceTimeoutMs ?? DEFAULT_KEY_SERVICE_TIMEOUT_MS
		this.syncState = options.syncState ?? null
		this.activeScope = options.config.scopeMap
		this.activeUplinkScope = options.config.scopeMap

		const queueStorage = options.queueStorage ?? new MemoryQueueStorage()
		this.outboundQueue = new OutboundQueue(queueStorage)
		this.rejectedStorage = options.rejectedStorage ?? new MemoryRejectedOperationStorage()

		this.metricsCollector = new SyncMetricsCollector(options.metricsConfig)
		if (this.emitter) {
			this.metricsCollector.attachEmitter(this.emitter)
		}

		this.awarenessManager = new AwarenessManager({
			emitter: this.emitter ?? undefined,
		})

		this.richtextDocChannel = new RichtextDocChannel({
			largeDocThreshold: options.config.richtextDocChannelThreshold,
			onSend: (message: YjsDocUpdateMessage) => {
				if (this.state !== 'streaming') {
					return
				}
				this.transport.send(message)
			},
		})

		this.blobChunkChannel = new BlobChunkChannel({
			onSend: (
				message: BlobChunkRequestMessage | BlobChunkResponseMessage | BlobChunkPushMessage,
			) => {
				// Blob transfer needs an accepted handshake, and nothing more: the server
				// joins a session to the blob relay as it accepts the handshake, before it
				// handles any later message (messages are processed in order), so requests,
				// answers and pushes all go out while the initial delta is still arriving.
				// Rows applied during that delta are visible to the app, which may pull the
				// blob behind one at once. Pushes going out while syncing also lets the bytes
				// behind a handshake-delta operation reach the server first (RT-11).
				// Returns false when not sent: the remote chunk provider re-sends a pending
				// request when the channel reports ready (below) and on its own retry timer.
				if (this.state !== 'streaming' && this.state !== 'syncing') {
					return false
				}
				try {
					this.transport.send(message)
				} catch {
					// The socket closed under us: reported as "not sent" (the requester re-sends
					// on the next ready), never thrown into the blob caller.
					return false
				}
				return true
			},
			// A throwing blob handler never stops the others or this connection; it is
			// reported as an event (DevTools), or logged when nothing listens.
			onHandlerError: (failure) => {
				const error = failure.error
				const event: KoraEvent = {
					type: 'blob:handler-error',
					phase: failure.phase,
					...(failure.phase === 'message' ? { messageType: failure.messageType } : {}),
					...(error instanceof KoraError ? { code: error.code } : {}),
					message: error instanceof Error ? error.message : String(error),
				}
				if (this.emitter) {
					this.emitter.emit(event)
				} else {
					console.error(`[Kora] ${event.message}`, error)
				}
			},
		})

		// Wire awareness manager to send messages through the transport
		this.awarenessManager.onSend((message: AwarenessMessage) => {
			if (this.state !== 'streaming') return

			const wireMessage: SyncMessage = {
				type: 'awareness-update',
				messageId: generateMessageId(),
				clientId: message.clientId,
				states: awarenessStatesToWire(message.states),
			}
			this.transport.send(wireMessage)
		})
	}

	/**
	 * Start the sync engine: connect → handshake → delta exchange → streaming.
	 */
	async start(): Promise<void> {
		if (this.state === 'streaming' && !this.stopPromise) return
		if (this.startPromise) {
			if (!this.startCancelled()) return this.startPromise
			// That attempt was stopped and is only winding down: joining it would leave the
			// engine disconnected with nobody to retry. Start again once it has settled.
			return this.afterCancelled(this.startPromise, () => this.start())
		}

		this.startAttemptStops = this.stopRequests
		this.startPromise = this.startInternal()
			.catch((error: unknown) => {
				// stop() or destroy() ran during this attempt (app.close() destroys the engine and
				// then closes the store): a read the attempt still had in flight can fail on the
				// closed store. The attempt was cancelled on purpose, so it settles quietly (#150);
				// any other failure stays visible.
				if (this.destroyed || this.startCancelled()) return
				throw error
			})
			.finally(() => {
				this.startPromise = null
				this.notifySettled()
			})
		return this.startPromise
	}

	/** stop() ran since the current start attempt began. */
	private startCancelled(): boolean {
		return this.stopRequests !== this.startAttemptStops
	}

	/** Run `again` once a cancelled attempt has settled, unless another stop() came first. */
	private async afterCancelled(attempt: Promise<void>, again: () => Promise<void>): Promise<void> {
		const stops = this.stopRequests
		this.queuedStarts++
		try {
			await attempt.catch(() => undefined)
		} finally {
			this.queuedStarts--
		}
		if (this.destroyed || this.stopRequests !== stops) return
		return again()
	}

	/** A start, stop or reconnect is under way, so the state it will end in is still open. */
	isTransitioning(): boolean {
		return (
			this.queuedStarts > 0 ||
			this.startPromise !== null ||
			this.stopPromise !== null ||
			this.reconnectPromise !== null
		)
	}

	/**
	 * Subscribe to the end of every start, stop and reconnect, whether it succeeded or not.
	 * With {@link onStateChange} this is all a retry policy needs: an attempt can fail before
	 * the state ever changed, and no event says so.
	 */
	onAttemptSettled(listener: () => void): () => void {
		this.settledListeners.add(listener)
		return () => {
			this.settledListeners.delete(listener)
		}
	}

	private notifySettled(): void {
		if (this.isTransitioning()) return
		for (const listener of this.settledListeners) listener()
	}

	/** Sync waits for a person to sign in: the server refused the credentials. */
	isAuthRejected(): boolean {
		return this.authRejected
	}

	private async startInternal(principalRestarts = 0): Promise<void> {
		// A new connection attempt begins: an error still queued from an earlier session no
		// longer describes this one (see handleError), even while this attempt prepares.
		this.connectionGeneration++
		if (this.stopPromise) {
			await this.stopPromise
		}
		if (this.nodeRotation) {
			await this.nodeRotation
		}
		if (this.destroyed || this.startCancelled()) return
		if (this.state === 'streaming') return
		if (this.state !== 'disconnected') {
			await this.endSession()
		}
		// Let the ended session's queued messages settle first. Its session-bound messages
		// are dropped and its handlers stop at their next epoch check, but a store write
		// already under way (a scope narrowing's row retraction) finishes before this
		// session begins, so it can never land on top of what this session establishes.
		// No message handler awaits start(), so this cannot wait on itself. Key requests of
		// the ended session can no longer be answered: settle them so it does not wait.
		this.rejectKeyRequests('a new sync session is starting')
		this.rejectHistoryReplies('a new sync session is starting')
		await this.messageChain
		// Destroyed (app closed, or the tab retired for a newer build) while this start
		// awaited: nothing of it may touch persisted sync state or open a transport.
		if (this.destroyed || this.startCancelled()) return
		if (this.authRejected) {
			this.emitter?.emit({
				type: 'sync:suspended',
				reason: this.suspensionReason ?? 'auth-rejected',
			})
			return
		}

		if (this.config.authState) {
			const authState = await this.config.authState()
			if (this.destroyed) return
			if (authState.state === 'loading' || authState.state === 'signed-out') {
				this.suspensionReason = authState.state === 'loading' ? 'auth-loading' : 'auth-required'
				this.emitter?.emit({ type: 'sync:suspended', reason: this.suspensionReason })
				return
			}
		}
		this.suspensionReason = null
		if (this.keyring && !this.keyring.canConnect()) {
			// Nothing to open the keyring with: sync stays paused (local reads and writes go
			// on) until the app unlocks it. No connection, so no plaintext can leave.
			this.encryptionLocked = true
			this.emitter?.emit({ type: 'sync:suspended', reason: 'encryption-locked' })
			return
		}
		this.encryptionLocked = false
		// Each handshake reports the watermark of the REQUESTED view (SYNC-11). The server
		// resumes from it only when it serves exactly the requested scope; when it serves
		// another (it restarts that stream from 0), the response switches to that view.
		// Reporting the previously accepted view's watermark instead could make a server
		// that now serves the requested scope skip operations of it.
		{
			const previousSignature = this.deliverySignature()
			this.activeScope = this.config.scopeMap
			this.switchDeliveryView(previousSignature)
		}
		await this.outboundQueue.initialize()
		if (this.destroyed) return
		this.ownRecoveryPending = false
		this.sessionAcked = 0
		this.adoptionStalled = false
		if (
			this.fullResyncDeferred &&
			monotonicNow() - this.lastFullResyncAt >= FULL_RESYNC_MIN_INTERVAL_MS
		) {
			this.fullResyncDeferred = false
			this.lastFullResyncAt = monotonicNow()
			await this.resetDeliveryForFullResync()
		}
		if (this.destroyed) return
		if (!(await this.withPrincipalLock(() => this.applyPrincipal()))) return
		if (this.destroyed || this.startCancelled()) return
		// The user this session's node was chosen for (RT-52): re-checked after the
		// credential fetch, before the handshake.
		const boundPrincipal = this.principal
		await this.chooseSessionNode()
		// stop() ran while this start prepared: nothing below may touch the store or the transport.
		if (this.destroyed || this.startCancelled()) return
		{
			const sessionNode = this.currentNodeId()
			if (this.nodeTokenNodeId !== sessionNode) {
				// A token belongs to one node id: never present another node's (RT-38, RT-40).
				this.nodeToken = null
				this.nodeTokenNodeId = sessionNode
			}
		}
		if (this.syncState) {
			// Before the watermarks: another tab that rebases meanwhile stores its epoch last, so
			// a stale epoch read here with fresh watermarks only costs another rebase.
			if (this.syncState.loadHistoryEpoch) {
				const followed = await this.syncState.loadHistoryEpoch()
				const rebasedElsewhere =
					this.deliveryViewsLoaded && followed?.epoch !== this.historyEpoch?.epoch
				this.historyEpoch = followed
				if (rebasedElsewhere) {
					// Another tab followed this database onto a new history: the positions (and a
					// replica being staged) this tab still remembers belong to the old one.
					await this.resetDeliveryForFullResync(this.position.viewSignatures())
				}
			}
			this.lastAckedServerVector = await this.syncState.loadLastAckedServerVector()
			if (this.nodeToken === null && this.syncState.loadNodeToken) {
				this.nodeToken = await this.syncState.loadNodeToken(this.currentNodeId())
			}
			if (this.authoritativeNodeIds === null && this.syncState.loadAuthoritativeNodeIds) {
				this.authoritativeNodeIds = await this.syncState.loadAuthoritativeNodeIds()
			}
			if (this.syncState.loadDeltaCursor) {
				this.resumeDeltaCursor = await this.syncState.loadDeltaCursor()
			}
			// Preload every view's watermark so a view switch resolves synchronously.
			if (this.syncState.loadAllDeliveryWatermarks) {
				const all = await this.syncState.loadAllDeliveryWatermarks()
				for (const [signature, watermark] of Object.entries(all)) {
					this.position.preloadView(signature, watermark)
				}
			} else if (this.syncState.loadDeliveryWatermark) {
				// Fallback: load just the current (default) view's watermark.
				this.position.preloadView('', await this.syncState.loadDeliveryWatermark(''))
			}
			if (this.syncState.loadDeliveryAnchors) {
				try {
					this.deliveryAnchors = new Map(Object.entries(await this.syncState.loadDeliveryAnchors()))
				} catch {
					// Without anchors the handshake omits them: the old, frontier-only rewind check.
					this.deliveryAnchors = new Map()
				}
			}
			this.deliveryViewsLoaded = true
			const startSignature = this.deliverySignature()
			if (this.position.viewWatermark(startSignature) === undefined && this.querySubsets.size > 0) {
				// Subsets seeded before this start (seedQuerySubset) narrow a default view that was
				// already delivered: resume from its position, as registering after the start does.
				// In memory only: the next delivery commit persists it.
				// The un-narrowed view is the one under the same scope but no subsets: '' only when
				// there is no scope (a scoped device keeps its position under the scope's signature).
				const baseSignature = this.activeScope
					? stableStringify({ scope: this.activeScope, subsets: [] })
					: ''
				const inherited = this.position.viewWatermark(baseSignature) ?? 0
				if (inherited > 0 && querySubsetContains([], this.getActiveQuerySubsets())) {
					this.position.preloadView(startSignature, inherited)
				}
			}
			this.position.moveTo(this.position.viewWatermark(startSignature) ?? 0)
			// A scratch replica that survived a dropped connection resumes where it stopped.
			if (this.staging !== null) this.position.moveTo(this.staging.watermark)
			if (this.syncState.loadAcceptedDownlinkScope) {
				this.lastAcceptedScope = await this.syncState.loadAcceptedDownlinkScope()
			}
			if (this.syncState.loadAccessRulesKey) {
				this.position.adoptRulesKey(await this.syncState.loadAccessRulesKey())
				this.keyWithheld = false
			}
			await this.refreshOfflineMarks()
			// Bound a set that predates the retention cap (older clients persisted views
			// without a limit); this one-time trim removes cold rows down to the cap.
			this.evictColdViewWatermarks()
		}
		if (this.destroyed) return
		await this.loadOwnTracking()
		if (this.destroyed) return
		await this.reconcileOutboundFromOpLog()
		if (this.destroyed) return
		await this.replayQuarantine()
		if (this.destroyed) return
		await this.refreshPendingCount()
		// A deferred retraction whose writes resolved just before the app stopped is applied
		// now: nothing else would revisit it once those writes are no longer pending.
		await this.recheckAccessNarrowing(true)
		if (this.destroyed) return

		// Set up transport handlers
		this.transport.onMessage((msg) => this.enqueueMessage(msg))
		this.transport.onClose((reason) => this.handleTransportClose(reason))
		this.transport.onError((err) => this.handleTransportError(err))

		if (this.schemaBlocked) {
			throw new SyncError(
				'Sync is blocked due to schema version mismatch. Upgrade the app schema or align sync.schemaVersion with the server.',
				{ code: 'SCHEMA_MISMATCH_BLOCKED' },
			)
		}
		if (this.startCancelled()) return
		this.transitionTo('connecting')

		try {
			const forceRefresh = this.credentialRefreshRequired
			const authToken = this.config.auth
				? (await (forceRefresh ? this.config.auth({ forceRefresh: true }) : this.config.auth()))
						.token
				: undefined
			if (this.state !== 'connecting') return
			if (forceRefresh && !authToken) {
				// The refresh did not produce a token yet (offline, auth server down).
				// Handshaking with an empty or stale token would be refused as AUTH_FAILED
				// and suspend sync for good; fail this attempt so reconnection retries.
				throw new SyncError(
					'Waiting for refreshed credentials before reconnecting: the server ended the previous session because its credential expired or was revoked.',
					{
						code: 'AUTH_REFRESH_PENDING',
						fix: 'Sync reconnects automatically once the auth client can refresh its token. If the user was signed out, sign in again.',
					},
				)
			}

			if (forceRefresh && this.refusedToken !== undefined && authToken === this.refusedToken) {
				// The refresh had nothing newer than what the server refused: only a person
				// signing in again can help.
				this.credentialRefreshRequired = false
				this.ensureDisconnected()
				this.suspendForAuth('auth-rejected', 'The server refused the credentials')
				return
			}
			this.presentedToken = authToken

			await this.transport.connect(this.config.url, { authToken })
			if (this.state !== 'connecting' || this.destroyed) {
				await this.transport.disconnect()
				this.ensureDisconnected()
				return
			}
			// RT-52: the signed-in user may have changed while the credential was fetched
			// or the transport connected (up to the connect timeout). The node was chosen
			// for the previous user and the credential may be the next one's: never
			// handshake that pair. Start over (the store is rebound to the current user).
			const principalNow = await this.resolvePrincipal()
			// Stopped or destroyed while the principal was re-read: never handshake.
			if (this.state !== 'connecting' || this.destroyed) {
				await this.transport.disconnect()
				this.ensureDisconnected()
				return
			}
			if (this.config.principal && principalNow !== boundPrincipal) {
				await this.transport.disconnect()
				this.ensureDisconnected()
				if (principalRestarts >= MAX_PRINCIPAL_RESTARTS) {
					throw new SyncError(
						'The signed-in user kept changing while sync was connecting; this attempt was abandoned so no write is uploaded as the wrong user.',
						{
							code: 'PRINCIPAL_CHANGED',
							fix: 'Sync retries automatically once the signed-in user is stable.',
						},
					)
				}
				return this.startInternal(principalRestarts + 1)
			}
			this.sessionPrincipal = principalNow
			this.sessionEpoch++
			// The handshake has not gone out: it will carry whatever the view is by then.
			this.handshakeSubsetsKey = null
			this.transitionTo('handshaking')
			const handshakeEpoch = this.sessionEpoch
			const probeOperationIds = await this.prepareOperationProbe()
			// Stopped while the probe was read: the next start sends its own handshake.
			if (handshakeEpoch !== this.sessionEpoch || this.destroyed) return

			// Send handshake
			const localVector = this.store.getVersionVector()
			const activeQuerySubsets = this.getActiveQuerySubsets()
			this.handshakeSubsetsKey = JSON.stringify(activeQuerySubsets)
			const handshake: SyncMessage = {
				type: 'handshake',
				messageId: generateMessageId(),
				nodeId: this.currentNodeId(),
				versionVector: versionVectorToWire(localVector),
				schemaVersion: this.config.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
				authToken,
				// JSON only (SYNC-9): the transports frame with their own serializer, so a
				// negotiated protobuf switch would never reach the wire. Protobuf stays an
				// explicit, both-ends transport choice.
				supportedWireFormats: ['json'],
				...(this.config.scopeMap ? { syncScope: this.config.scopeMap } : {}),
				...(this.config.scopeExit ? { scopeExitPolicy: this.config.scopeExit } : {}),
				...(activeQuerySubsets.length > 0 ? { syncQueries: activeQuerySubsets } : {}),
				...(this.resumeDeltaCursor
					? { deltaCursor: encodeDeltaCursor(this.resumeDeltaCursor) }
					: {}),
				// Resume the server's gap-free delivery stream from our watermark. A server
				// that understands it drives server->client sync from delivery sequences; an
				// older server ignores it and falls back to the version-vector delta.
				lastDeliverySequence: this.position.watermark,
				...this.deliveryAnchorField(
					'lastDeliveryAnchor',
					this.deliverySignature(),
					this.position.watermark,
				),
				// The accepted view this client last streamed under, with its own watermark
				// (SYNC-11): a server that resolves the same scope again resumes from it.
				...this.acceptedViewHandshakeFields(),
				...(this.position.rulesKey
					? { accessRulesKey: this.keyWithheld ? RESTART_RULES_KEY : this.position.rulesKey }
					: {}),
				...(this.nodeToken ? { nodeToken: this.nodeToken } : {}),
				// Sequence numbers are reserved inside the writing transaction (W6), and a
				// SEQUENCE_CONFLICT is recovered from (RT-35), so the server may enforce
				// (node, sequence) uniqueness against this client (RT-37).
				sequenceReservation: true,
				// Protocol v2: hash-version-2 ids, the encryption envelope v2 (D2).
				protocolVersion: SYNC_PROTOCOL_VERSION,
				// Disjunctive (`$or`) grants are judged by the shared matcher, so the server
				// may hand this client one.
				supportsScopeDisjunction: true,
				// Retractions are applied at their stream position within a batch.
				orderedRetractions: true,
				// Pages of a full download are stored as they come (see beginStaging).
				pagedDownload: true,
				// The server history this device is in step with; a server on another one makes
				// it rebase before it uploads.
				supportsHistoryEpoch: true,
				...(this.historyEpoch ? { historyEpoch: this.historyEpoch.epoch } : {}),
				// Which writes of a retired local node the server stores (by id).
				...(probeOperationIds.length > 0 ? { probeOperationIds } : {}),
			}
			this.handshakeSentAt = readClocks()
			this.armHandshakeTimer(handshakeEpoch)
			this.transport.send(handshake)
		} catch (err) {
			// Transport error/close handlers may have already transitioned to disconnected.
			// Guard against invalid state transitions.
			this.ensureDisconnected()
			throw err
		}
	}

	/**
	 * Stop the sync engine. Disconnects the transport.
	 */
	async stop(): Promise<void> {
		// Counted also when it joins a stop under way: it cancels a start queued behind that.
		this.stopRequests++
		return this.endSession()
	}

	/** What stop() does, without cancelling the start attempt that is running. */
	private async endSession(): Promise<void> {
		if (this.stopPromise) return this.stopPromise

		this.stopPromise = this.stopInternal().finally(() => {
			this.stopPromise = null
			this.notifySettled()
		})
		return this.stopPromise
	}

	private async stopInternal(): Promise<void> {
		// A pending view switch (a burst of live-query changes) is settled, not dropped.
		this.flushViewChange()
		// A burst judged only for a reconnect (made while the watermarks loaded) has nothing left
		// to reconnect once stopped.
		if (this.pendingReconnectCheck !== null) {
			clearTimeout(this.pendingReconnectCheck)
			this.pendingReconnectCheck = null
		}
		// Every timer goes first, before any early return (SYNC-10): an engine that is
		// already disconnected (the server closed the session) still owns the awareness
		// cleanup interval and a pending query-subset reconnect.
		this.clearAllTimers()
		this.sessionEpoch++
		const stagingDropped = this.dropStaging('the sync engine stopped')
		this.returnAllInFlightUploads()
		// An intentional disconnect does not fire the transport's close callback: settle
		// key requests here, or a handshake awaiting the key service would hold the next
		// start (which waits for the message chain) until the key-service timeout.
		this.rejectKeyRequests('the sync engine stopped')
		this.rejectHistoryReplies('the sync engine stopped')
		// A retired-node repair commits its re-authoring and the queue entries it replaces
		// together with the settled prefix: let it finish (it never throws), so the next
		// session's engine sees all of it and never repairs the same operations beside it.
		if (this.repairInFlight) await this.repairInFlight
		// Nothing of a staged merge may commit once stop() has returned (sign-out, wipe).
		await stagingDropped

		if (this.state === 'disconnected') {
			// The session may have ended without the transport being closed (an error the
			// engine gave up on): close it now so no socket is left open (SYNC-5).
			await this.closeTransportQuietly()
			return
		}

		try {
			await this.transport.disconnect()
		} finally {
			// The transport.disconnect() callback may have already transitioned
			// to 'disconnected' via handleTransportClose. Re-read the mutable field.
			this.ensureDisconnected()
		}
	}

	/**
	 * Stop for good (`app.close()`): disconnect, clear every timer and listener, and refuse
	 * any later start. Unlike stop(), nothing the engine scheduled can run afterwards.
	 */
	async destroy(): Promise<void> {
		this.destroyed = true
		await this.stop()
		this.clearAllTimers()
		this.endAdoption()
		this.dropPendingProbe()
		this.statusListeners.clear()
		this.settledListeners.clear()
		this.metricsCollector.dispose()
	}

	/** Clear every timer the engine owns. */
	private clearAllTimers(): void {
		this.clearOutboundAckTimer()
		this.clearOutboundRetryTimer()
		this.awarenessManager.stopCleanupTimer()
		if (this.querySubsetReconnectTimer) {
			clearTimeout(this.querySubsetReconnectTimer)
			this.querySubsetReconnectTimer = null
		}
		this.clearAdoptionRetryTimer()
		this.clearHandshakeTimer()
		this.clearRemeasureTimer()
		this.clearDeviceStatusTimer()
	}

	/**
	 * A line that dies under the handshake may never report it, and the transport's own
	 * liveness check starts only with the answer: without this the engine would wait for ever.
	 */
	private armHandshakeTimer(epoch: number): void {
		this.clearHandshakeTimer()
		this.handshakeTimer = setTimeout(
			() => {
				this.handshakeTimer = null
				if (epoch !== this.sessionEpoch || this.state !== 'handshaking') return
				this.handshakeTimeouts++
				this.abandonSession('The server did not answer the handshake')
				// Longer after each time it ran out: a server that needs a little more than the first
				// limit would otherwise be cut off just before every answer, for good.
			},
			Math.min(HANDSHAKE_TIMEOUT_MS * 2 ** this.handshakeTimeouts, HANDSHAKE_TIMEOUT_MAX_MS),
		)
	}

	private clearHandshakeTimer(): void {
		if (!this.handshakeTimer) return
		clearTimeout(this.handshakeTimer)
		this.handshakeTimer = null
	}

	private clearAdoptionRetryTimer(): void {
		if (!this.adoptionRetryTimer) return
		clearTimeout(this.adoptionRetryTimer)
		this.adoptionRetryTimer = null
	}

	/** Close the transport, logging nothing: it may already be closed. */
	private async closeTransportQuietly(): Promise<void> {
		try {
			await this.transport.disconnect()
		} catch {
			// Already closed or never opened; the engine is disconnected either way.
		}
	}

	/**
	 * The engine gave up on this session (a message it could not process, a transport
	 * error, a server error): move to disconnected and close the transport (SYNC-5). The
	 * close starts synchronously in this same frame, so the socket is released before
	 * auto-reconnect (which is asynchronous) can open another one.
	 */
	private abandonSession(reason: string): void {
		this.handleTransportClose(reason)
		void this.closeTransportQuietly()
	}

	/**
	 * Subscribe to status changes that no event announces (an upload ack lowering the
	 * pending count, reaching streaming). Status bridges refresh on it, so a waiter such
	 * as `waitForSettled` sees the change immediately (RT-28).
	 */
	onStatusChange(listener: () => void): () => void {
		this.statusListeners.add(listener)
		return () => {
			this.statusListeners.delete(listener)
		}
	}

	/** The server said it records device health (`acceptsDeviceStatus`), for this session. */
	private serverAcceptsDeviceStatus = false
	/** The last status sent this session, so an unchanged one isn't sent again. */
	private lastDeviceStatusKey: string | null = null
	private deviceStatusTimer: ReturnType<typeof setTimeout> | null = null

	/**
	 * Sends this device's sync health to the server soon, if the server records it: counts and
	 * a failure code only. Called whenever something it reports may have changed; debounced, and
	 * nothing is sent when nothing changed. Never affects sync.
	 */
	private scheduleDeviceStatus(): void {
		if (!this.serverAcceptsDeviceStatus || this.deviceStatusTimer) return
		this.deviceStatusTimer = setTimeout(() => {
			this.deviceStatusTimer = null
			void this.sendDeviceStatus().catch(() => undefined)
		}, DEVICE_STATUS_DEBOUNCE_MS)
	}

	private async sendDeviceStatus(): Promise<void> {
		if (!this.serverAcceptsDeviceStatus || (this.state !== 'streaming' && this.state !== 'syncing'))
			return
		const status = this.getStatus()
		const quarantined = (await this.getQuarantinedOperations()).length
		if (!this.serverAcceptsDeviceStatus || (this.state !== 'streaming' && this.state !== 'syncing'))
			return
		const blocked = this.blockedFailure
		const body = {
			applyBlocked: blocked !== null,
			...(blocked && /^[A-Z0-9_]{1,64}$/.test(blocked.code) ? { blockedCode: blocked.code } : {}),
			quarantined,
			pendingOperations: status.pendingOperations,
			heldOperations: status.heldOperations ?? 0,
			localDurability: status.localDurability ?? ('durable' as const),
		}
		const key = JSON.stringify(body)
		if (key === this.lastDeviceStatusKey) return
		try {
			this.transport.send({ type: 'device-status', messageId: generateMessageId(), ...body })
			this.lastDeviceStatusKey = key
		} catch {
			// The socket closed under us: the next session sends its status afresh.
		}
	}

	private clearDeviceStatusTimer(): void {
		if (!this.deviceStatusTimer) return
		clearTimeout(this.deviceStatusTimer)
		this.deviceStatusTimer = null
	}

	private notifyStatusChange(): void {
		this.scheduleDeviceStatus()
		for (const listener of this.statusListeners) {
			try {
				listener()
			} catch {
				// A listener's failure must not affect sync.
			}
		}
	}

	/** Read through a call: the awaits before it may have ended the handshake. */
	private stillHandshaking(epoch: number): boolean {
		return this.stillInSession(epoch, 'handshaking')
	}

	/** The session of `epoch` is still the engine's, in `state`. */
	private stillInSession(epoch: number, state: SyncState): boolean {
		return this.state === state && this.sessionEpoch === epoch
	}

	private ensureDisconnected(): void {
		if (this.state !== 'disconnected') {
			this.transitionTo('disconnected')
		}
	}

	/**
	 * Push a local operation to the outbound queue.
	 * If streaming, flushes immediately.
	 *
	 * Uploads are judged against the UPLINK scope only. Query subsets narrow what
	 * this client downloads, never what it uploads: an edit that moves a record out
	 * of a reactive query's view must still reach the server (SYNC-1).
	 *
	 * Operations on collections that do not sync at all stay local-only by design.
	 * An operation on a synced collection that falls outside the uplink scope would
	 * be refused by the server, so it is recorded in the rejected store and
	 * surfaced as `sync:operation-rejected` (code `OUT_OF_UPLINK_SCOPE`) rather than
	 * kept as a silent local fork.
	 */
	async pushOperation(created: Operation): Promise<void> {
		// Committed just before a clock rebase re-stamped it: the log holds the new copy.
		const op = this.rebasedOperations.get(created.id) ?? created
		// A committed write publishes all of its operations synchronously (a delete and
		// its cascades, a transaction). The streaming flush waits until every push that
		// started is enqueued, so the commit block uploads in one batch: the server then
		// sees a delete's authored cascades with the delete and does not derive a second
		// copy of each (RT-69).
		this.pendingPushes += 1
		// Counted as pending from the start: a retraction processed while this push is
		// still on its way to the queue defers instead of hiding a committed write.
		const recordKey = `${op.collection}\u0000${op.recordId}`
		this.pushingRecords.set(recordKey, (this.pushingRecords.get(recordKey) ?? 0) + 1)
		let refusedLocally = false
		try {
			if (!(await this.operationAllowedForUpload(op))) {
				await this.recordOutOfUplinkScope(op)
				// Only once the refusal is recorded: a write whose refusal failed to persist is
				// not resolved, so nothing it kept is judged yet.
				refusedLocally = true
				// Not upload-eligible: resolved for the contiguous prefix (W3 step 2).
				await this.withOwnTracking(async () => {
					this.trackOwnOperation(op, false)
					await this.advanceOwnPrefixLocked()
				})
				return
			}

			await this.withOwnTracking(async () => {
				await this.outboundQueue.enqueue(op)
				this.trackOwnOperation(op, true)
			})
			await this.refreshPendingCount()
		} catch (error) {
			// The app closed its store while this write was being queued. It is in the
			// operation log, from which the next start fills the queue again.
			if (!this.destroyed) throw error
		} finally {
			const left = (this.pushingRecords.get(recordKey) ?? 1) - 1
			if (left > 0) this.pushingRecords.set(recordKey, left)
			else this.pushingRecords.delete(recordKey)
			this.pendingPushes -= 1
			if (this.pendingPushes === 0 && this.state === 'streaming') {
				this.flushQueue()
			}
			// Never uploaded: a narrowing that kept the record for this write judges it now.
			if (refusedLocally) await this.recheckAccessNarrowing(false)
		}
	}

	/**
	 * Mark the engine as being in a reconnection loop. When reconnecting,
	 * `getStatus()` returns 'offline' instead of 'syncing' for intermediate
	 * states (connecting, handshaking, syncing), since the user is effectively
	 * disconnected until reconnection succeeds.
	 */
	setReconnecting(value: boolean): void {
		this.reconnecting = value
	}

	/**
	 * Get the current developer-facing sync status.
	 */
	/**
	 * Node ids the sync server named authoritative (protocol v2): operations from these
	 * nodes are server-authored and are the only ones that may carry `fieldVersions` or
	 * `foldState`. Null until a protocol-2 server answered (or one answered in an earlier
	 * session and the list was persisted).
	 */
	getAuthoritativeNodeIds(): readonly string[] | null {
		return this.authoritativeNodeIds
	}

	/** Protocol version of the server in the current (or last) session; 1 before any. */
	getServerProtocolVersion(): number {
		return this.serverProtocolVersion
	}

	getStatus(): SyncStatusInfo {
		const pendingOperations = this.computePendingCount()
		const locked = this.isLockedSuspension()
		const base = {
			phase: this.resolvePhase(),
			...(this.suspensionReason
				? { reason: this.suspensionReason }
				: locked
					? { reason: 'encryption-locked' }
					: {}),
			reconnecting: this.reconnecting,
			pendingOperations,
			lastSyncedAt: this.lastSyncedAt,
			lastSuccessfulPush: this.lastSuccessfulPush,
			lastSuccessfulPull: this.lastSuccessfulPull,
			conflicts: this.conflictCount,
			heldOperations: this.computeHeldCount(),
			heldNodes: this.heldNodeInfos.map((node) => ({ ...node })),
			localDurability: this.durabilityDegraded ? ('degraded' as const) : ('durable' as const),
			serverProtocolVersion: this.serverProtocolKnown ? this.serverProtocolVersion : null,
			protocolDeprecated:
				this.serverProtocolKnown && this.serverProtocolVersion < SYNC_PROTOCOL_VERSION,
			clockSkewMs: this.currentClockSkew(),
			clockWarning: this.clockWarning(),
			inFlightUploadOperations: this.inFlightUploadCount(),
			hasInFlightDeliveryBatch: this.hasInFlightDeliveryBatch,
			activeViewId: this.deliverySignature(),
			activeViewComplete:
				this.state === 'streaming' &&
				!this.hasInFlightDeliveryBatch &&
				this.blockedFailure === null &&
				!isProvisionalRulesKey(this.position.rulesKey) &&
				(this.serverFrontier === null || this.position.watermark >= this.serverFrontier),
			initialSync: {
				complete:
					this.deltaReceiveComplete &&
					this.deltaSendComplete &&
					!isProvisionalRulesKey(this.position.rulesKey),
				receivedBatches: this.deltaBatchesReceived,
				totalBatches: this.initialSyncTotalBatches || null,
				progress:
					this.initialSyncTotalBatches > 0
						? Math.min(1, this.deltaBatchesReceived / this.initialSyncTotalBatches)
						: null,
				first: (this.sessionStartWatermark ?? this.position.watermark) === 0,
			},
			deliveryWatermark: this.position.watermark,
			serverFrontier: this.serverFrontier,
			blockedFailure: this.blockedFailure,
		}
		// 'auth-loading' is a wait, not a sign-out: the session is being restored, or the user is
		// signed in and only a fresh token is missing because the server can't be reached. Asking
		// them to sign in would be wrong, and impossible offline: it reads as the states below.
		if (this.suspensionReason && this.suspensionReason !== 'auth-loading') {
			return { ...base, status: 'auth-required' }
		}
		if (locked) return { ...base, status: 'encryption-locked' }
		switch (this.state) {
			case 'disconnected':
				// A block outranks plain offline: the user must act
				// (fix the clock / upgrade the schema) before sync can resume.
				if (this.clockBlocked) {
					return { ...base, ...this.clockWait(), status: 'clock-error' }
				}
				if (this.schemaBlocked) {
					return { ...base, status: 'schema-mismatch' }
				}
				return { ...base, status: 'offline' }
			case 'connecting':
			case 'handshaking':
				// Still blocked until a handshake measures the clock again: the attempts that
				// check it must not make the status flicker.
				if (this.clockBlocked) return { ...base, ...this.clockWait(), status: 'clock-error' }
				return { ...base, status: this.reconnecting ? 'reconnecting' : 'syncing' }
			case 'syncing':
				if (this.waitsUntil !== null && this.timestampRefusals > 0) {
					return { ...base, ...this.clockWait(), status: 'clock-error' }
				}
				return { ...base, status: this.reconnecting ? 'reconnecting' : 'syncing' }
			case 'streaming':
				// While the server has not confirmed the rules key, part of a full download is still
				// to come, and nothing arrives past an operation that could not be stored: neither
				// is ever `synced`.
				return {
					...base,
					status:
						pendingOperations > 0 ||
						this.blockedFailure !== null ||
						isProvisionalRulesKey(this.position.rulesKey)
							? 'syncing'
							: 'synced',
				}
			case 'error':
				if (this.clockBlocked) {
					return { ...base, ...this.clockWait(), status: 'clock-error' }
				}
				return { ...base, status: this.schemaBlocked ? 'schema-mismatch' : 'error' }
		}
	}

	/**
	 * Sync is paused on a locked keyring (ENC-1): no session runs until the app unlocks
	 * it. Reported as a suspension (`phase: 'suspended'`, `reason: 'encryption-locked'`,
	 * `status: 'encryption-locked'`) rather than as plain offline, so the UI can ask for
	 * the passphrase and `waitForSettled` reports why it cannot settle.
	 */
	private isLockedSuspension(): boolean {
		return this.encryptionLocked && (this.state === 'disconnected' || this.state === 'error')
	}

	private resolvePhase(): import('../types').SyncPhase {
		if (this.suspensionReason) return 'suspended'
		if (this.isLockedSuspension()) return 'suspended'
		if (this.blockedFailure || this.schemaBlocked || this.clockBlocked) return 'blocked'
		if (this.hasInFlightDeliveryBatch) return 'applying'
		if (this.inFlightUploads.size > 0) return 'uploading'
		switch (this.state) {
			case 'disconnected':
				return 'offline'
			case 'connecting':
				return 'connecting'
			case 'handshaking':
				return 'handshaking'
			case 'syncing':
				return 'receiving'
			case 'streaming':
				return 'streaming'
			case 'error':
				return 'blocked'
		}
	}

	/**
	 * True when the server rejected the client's schema version at handshake.
	 * Sync stays blocked until the app schema is upgraded or sync config changes.
	 */
	isSchemaBlocked(): boolean {
		return this.schemaBlocked
	}

	/**
	 * True when sync is blocked because this device's clock is too far ahead.
	 * Local writes continue to work and queue; only sync is paused.
	 */
	isClockBlocked(): boolean {
		return this.clockBlocked
	}

	/**
	 * True when sync is paused because the end-to-end encryption keyring is locked (no
	 * passphrase, a wrong one, or a key record that must not be used). Local writes go
	 * on and queue; `retryNow()` after an unlock resumes sync.
	 */
	isEncryptionLocked(): boolean {
		return this.encryptionLocked
	}

	/**
	 * The key service over the live sync session, for keyring management (rotation,
	 * passphrase change, recovery). Null while not connected: those calls need the
	 * server.
	 */
	getKeyServiceChannel(): KeyServiceChannel | null {
		if (this.state !== 'syncing' && this.state !== 'streaming') return null
		return this.liveKeyServiceChannel()
	}

	/** serverTime - localTime measured at the last handshake, or null before first connect. */
	getClockSkewMs(): number | null {
		return this.currentClockSkew()
	}

	/**
	 * The skew measured at the last handshake, or what it is now when the store noticed the
	 * device's clock being set back since.
	 */
	private currentClockSkew(): number | null {
		if (this.clockSkewMs === null) return null
		// The store was not told of a measurement that is not followed, and holds an older one.
		if (this.serverClockBehind) return this.clockSkewMs
		return this.store.getClockReferenceOffset?.() ?? this.clockSkewMs
	}

	/**
	 * The server passed on an operation that looks far in the future. It accepts none, so the
	 * likelier fault is this session's measurement: the server's clock, or this device's, has
	 * been set since. A new handshake measures again, and replays the quarantine if that
	 * changed anything. At once the first time, then ever more rarely until none is set aside
	 * any more: the clock at fault may be put right at any time, and an operation that really
	 * is from the future (an old server stored it) must not restart sync over and over. The
	 * measured value does not count: on a poor line it differs a little every time.
	 */
	private remeasureClock(): void {
		if (this.clockSkewMs === null || this.remeasureTimer !== null) return
		const delay =
			this.remeasures === 0
				? 0
				: Math.min(REMEASURE_INITIAL_MS * 2 ** (this.remeasures - 1), REMEASURE_MAX_MS)
		this.remeasures++
		this.remeasureTimer = setTimeout(() => {
			this.remeasureTimer = null
			if (this.state !== 'syncing' && this.state !== 'streaming') return
			if (this.staging !== null) {
				// A large first download is under way: a new session would start it again.
				this.remeasureClock()
				return
			}
			void this.reconnect().catch(() => {
				// The app's retry policy sees the failed attempt (onAttemptSettled).
			})
		}, delay)
	}

	private clearRemeasureTimer(): void {
		if (this.remeasureTimer === null) return
		clearTimeout(this.remeasureTimer)
		this.remeasureTimer = null
	}

	/** What a `clock-error` waits for. */
	private clockWait(): Pick<SyncStatusInfo, 'reason' | 'waitsUntil'> {
		if (this.serverClockBehind) return { reason: 'server-clock-behind' }
		if (this.waitsUntil === null) return { reason: 'timestamps-refused' }
		return { reason: 'change-from-future', waitsUntil: this.waitsUntil }
	}

	/** Whether the person should be told to set this device's clock, and which way it is off. */
	private clockWarning(): 'fast' | 'slow' | null {
		const skew = this.currentClockSkew()
		if (skew === null || this.serverClockBehind) return null
		if (skew < -FAST_CLOCK_MS) return 'fast'
		return skew > SLOW_CLOCK_MS ? 'slow' : null
	}

	/** Whether the store can stamp and re-stamp operations by the server's time. */
	private correctsClock(): boolean {
		return (
			this.store.setClockReferenceOffset !== undefined &&
			this.store.rebaseUnsyncedOperations !== undefined
		)
	}

	/**
	 * Clears the clock block after the user corrects the device clock.
	 * Moves the engine back to `disconnected` so `start()` can run again.
	 */
	clearClockBlock(): void {
		this.clockBlocked = false
		if (this.state === 'error') {
			this.transitionTo('disconnected')
		}
	}

	/**
	 * Clears schema-mismatch block after upgrading the local schema / sync config.
	 * Moves the engine back to `disconnected` so `start()` can run again.
	 */
	clearSchemaBlock(): void {
		this.schemaBlocked = false
		if (this.state === 'error') {
			this.transitionTo('disconnected')
		}
	}

	/**
	 * Record a merge conflict. Called by the merge-aware sync store
	 * to increment the conflict counter for status reporting.
	 */
	recordConflict(): void {
		this.conflictCount++
	}

	/**
	 * Count of this device's own operations not yet stored on the server (or terminally
	 * rejected and recorded): queued, in flight, or above the acknowledged prefix.
	 */
	async getUnsyncedOperationCount(): Promise<number> {
		await this.refreshPendingCount()
		return this.getStatus().pendingOperations
	}

	/**
	 * An access narrowing the store could not apply blocks the delivery stream (the watermark
	 * stays at the batch base until it applies): reported like a blocked operation, under the
	 * id `access-narrowing:<collection>`, so status, events and logs show why sync stalls.
	 */
	private noteNarrowingFailure(collection: string, error: unknown, unsupported: boolean): void {
		const id = `access-narrowing:${collection}`
		const prior = this.blockedFailure
		const message = unsupported
			? `The sync store cannot apply access narrowing for "${collection}": delivery is paused until it can.`
			: `Applying the access narrowing for "${collection}" failed: ${error instanceof Error ? error.message : String(error)}`
		this.blockedFailure = {
			operationId: id,
			collection,
			recordId: '',
			code: unsupported ? 'ACCESS_NARROWING_UNSUPPORTED' : 'ACCESS_NARROWING_FAILED',
			message,
			retriable: !unsupported,
			firstSeenAt: prior?.operationId === id ? prior.firstSeenAt : Date.now(),
			retryCount: prior?.operationId === id ? prior.retryCount + 1 : 0,
		}
		console.error(`[kora] ${message}`)
		this.emitEvent({
			type: prior?.operationId === id ? 'sync:apply-retrying' : 'sync:apply-blocked',
			failure: this.blockedFailure,
		})
		this.scheduleDeviceStatus()
	}

	/** A narrowing that applies clears the block it caused (see {@link noteNarrowingFailure}). */
	private noteNarrowingApplied(collection: string): void {
		const blocked = this.blockedFailure
		if (blocked?.operationId !== `access-narrowing:${collection}`) return
		this.blockedFailure = null
		this.emitter?.emit({ type: 'sync:apply-recovered', failure: blocked })
		this.scheduleDeviceStatus()
	}

	/**
	 * Surface an inbound apply failure. `blocking` marks the stream as stalled on this op
	 * (the watermark does not pass it); `quarantined` means the op is durably recorded and
	 * the stream moves on, so it never marks the stream blocked, whatever `retriable` says
	 * (retriable there means the quarantine replays it later).
	 */
	private emitApplyFailure(
		op: Operation,
		result: Exclude<ApplyResult, 'applied' | 'duplicate'>,
		overrides?: Partial<ApplyFailureReason>,
		mode: 'default' | 'blocking' | 'quarantined' = 'default',
	): void {
		const reason = defaultApplyFailureReason(result, overrides)
		if (mode === 'blocking' || (mode === 'default' && reason.retriable)) {
			const prior = this.blockedFailure
			this.blockedFailure = {
				operationId: op.id,
				collection: op.collection,
				recordId: op.recordId,
				code: reason.code,
				message: reason.message,
				retriable: reason.retriable,
				firstSeenAt: prior?.operationId === op.id ? prior.firstSeenAt : Date.now(),
				retryCount: prior?.operationId === op.id ? prior.retryCount + 1 : 0,
			}
			this.emitEvent({
				type: prior?.operationId === op.id ? 'sync:apply-retrying' : 'sync:apply-blocked',
				failure: this.blockedFailure,
			})
			this.scheduleDeviceStatus()
		}
		this.emitEvent({
			type: 'sync:apply-failed',
			operationId: op.id,
			collection: op.collection,
			recordId: op.recordId,
			code: reason.code,
			message: reason.message,
			retriable: reason.retriable,
		})
	}

	/**
	 * Emit an engine event; while a delivery batch is applied in one transaction (C3) it
	 * is held until that transaction commits, so no event describes uncommitted data and
	 * a rolled-back attempt emits nothing.
	 */
	private emitEvent(event: KoraEvent): void {
		const emitter = this.emitter
		if (!emitter) return
		const batch = this.activeBatch
		if (batch) batch.afterCommit(() => emitter.emit(event))
		else emitter.emit(event)
	}

	/** Set when the server ended the session with SCOPE_CHANGED (see {@link takeReconnectWithoutBackoff}). */
	private reconnectWithoutBackoff = false

	/**
	 * Whether the session just ended because the server's grant for it changed (SCOPE_CHANGED):
	 * the next reconnect is the server's own request and must not wait out, or grow, the
	 * failure backoff. Reading it clears it.
	 */
	takeReconnectWithoutBackoff(): boolean {
		const value = this.reconnectWithoutBackoff
		this.reconnectWithoutBackoff = false
		return value
	}

	/**
	 * Force an immediate reconnection attempt. If the engine is disconnected
	 * or in error state, restarts the sync. If already connected, no-op.
	 */
	async retryNow(): Promise<void> {
		if (this.schemaBlocked) return
		this.encryptionLocked = false
		this.authRejected = false
		this.refusedCredentialRefreshed = false
		this.suspensionReason = null
		if (this.state === 'disconnected' || this.state === 'error') {
			this.reconnecting = false
			await this.start()
		}
	}

	/** Wake a permanent auth suspension after the binding reports a new auth state. */
	notifyAuthChanged(): void {
		this.authRejected = false
		this.suspensionReason = null
	}

	/**
	 * The signed-in user may have changed (RT-42): end the live session (it belongs to the
	 * previous user), then bind the store to the user `config.principal` reports, so the
	 * next local write is authored under that user's own node. Call it before the next
	 * write after an auth change; `createApp` does so for `sync.authClient`. The next
	 * `start()` connects as that user's node.
	 */
	async refreshPrincipal(): Promise<void> {
		if (!this.config.principal || !this.store.bindPrincipal) return
		let next: string | null | undefined
		try {
			next = await this.config.principal()
		} catch {
			// The user cannot be told right now: stop stamping writes as the previous one.
			this.store.clearSignedInUser?.()
			return
		}
		// A token or scope refresh of the same user keeps the session.
		if (next === this.principal) return
		if (this.nodeRotation) await this.nodeRotation
		if (this.state !== 'disconnected') await this.stop()
		await this.withPrincipalLock(() => this.applyPrincipal())
	}

	/**
	 * Bind the store to the user the app reports NOW (RT-52), without ending or waiting
	 * for any session: call it on every auth event, before queueing the reconnect that
	 * follows. Writes made from then on are authored under that user's node, even while
	 * an earlier reconnect is still fetching a credential or connecting; that attempt
	 * notices the change before its handshake and starts over. A live session keeps
	 * running as the previous user's node and uploads only that node's writes, until the
	 * queued reconnect replaces it.
	 */
	async bindSignedInUser(): Promise<void> {
		if (!this.config.principal || !this.store.bindPrincipal) return
		await this.withPrincipalLock(async () => {
			const next = await this.resolvePrincipal()
			if (next === this.principal) return
			await this.applyPrincipal({ keepSession: this.state !== 'disconnected' })
		})
	}

	/** The signed-in user as `config.principal` reports it (undefined when it throws). */
	private async resolvePrincipal(): Promise<string | null | undefined> {
		if (!this.config.principal) return undefined
		try {
			return await this.config.principal()
		} catch {
			return undefined
		}
	}

	/** Run `fn` after every earlier principal binding (one store binding at a time). */
	private withPrincipalLock<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.principalChain.then(fn, fn)
		this.principalChain = run.then(
			() => undefined,
			() => undefined,
		)
		return run
	}

	/**
	 * Resolve the signed-in user and bind the store's node to them (RT-42).
	 *
	 * @returns false when sync must stay suspended: the store's node id is pinned and
	 *   belongs to another user, so nothing on this database may upload as this user.
	 */
	private async applyPrincipal(options: { keepSession?: boolean } = {}): Promise<boolean> {
		if (!this.config.principal) return true
		// Unknown (undefined, or the resolver threw): no binding is changed, and no bound
		// node is judged against it.
		const principal = await this.resolvePrincipal()
		const changed = principal !== this.principal
		// A replica staged for the previous user never merges for the next one.
		if (changed) {
			await this.dropStaging('the signed-in user changed')
			// A failed merge for the previous user says nothing about the next one's data.
			this.stagingDisabled = false
			this.stagingFailures = 0
		}
		this.principal = principal
		// A completion mark proves the view only for the user it was recorded for, so the
		// offline status depends on the principal. Offline there is no later event to
		// recompute it, and a status computed before the sign-in was restored would stay
		// "incomplete" for good.
		if (changed) this.notifyStatusChange()
		// Signed out, or not known right now (loading, a resolver that cannot tell): nothing
		// is stamped as the previous user. The node binding stays until a sign-in decides it.
		if (typeof principal !== 'string' || principal === '') this.store.clearSignedInUser?.()
		if (!principal || !this.store.bindPrincipal) return true
		const binding = await this.store.bindPrincipal(principal)
		if (binding.conflict) {
			this.suspensionReason = 'node-owned-by-another-user'
			this.emitter?.emit({ type: 'sync:suspended', reason: this.suspensionReason })
			return false
		}
		if (binding.switched) {
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: binding.nodeId,
				action: 'principal-switched',
			})
			// A live session stays the previous user's node until it is replaced: only
			// that node's writes upload on it (RT-52). The next session starts from the
			// store's new node.
			if (!options.keepSession) await this.afterIdentityChange()
		}
		return true
	}

	/**
	 * Atomically refresh the transport session. Overlapping callers share one
	 * reconnect, in-flight outbound batches are returned to the queue by stop(), and the
	 * next start handshakes with the latest auth token, sync scope, and query subsets.
	 */
	async reconnect(): Promise<void> {
		if (this.schemaBlocked) return
		if (this.reconnectPromise) {
			if (this.stopRequests === this.reconnectStops) return this.reconnectPromise
			// stop() cancelled that reconnect: see start().
			return this.afterCancelled(this.reconnectPromise, () => this.reconnect())
		}

		this.reconnecting = false
		this.reconnectPromise = this.reconnectInternal().finally(() => {
			this.reconnectPromise = null
			this.notifySettled()
		})
		return this.reconnectPromise
	}

	private async reconnectInternal(): Promise<void> {
		const stopped = this.stop()
		this.reconnectStops = this.stopRequests
		await stopped
		if (this.stopRequests !== this.reconnectStops) return
		await this.start()
	}

	/**
	 * Export a diagnostics snapshot for debugging and support tickets.
	 * Contains connection state, timing info, and queue metrics.
	 */
	exportDiagnostics(): SyncDiagnostics {
		return {
			state: this.state,
			status: this.getStatus(),
			nodeId: this.currentNodeId(),
			url: this.config.url,
			schemaVersion: this.config.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
			lastSyncedAt: this.lastSyncedAt,
			lastSuccessfulPush: this.lastSuccessfulPush,
			lastSuccessfulPull: this.lastSuccessfulPull,
			conflicts: this.conflictCount,
			pendingOperations: this.outboundQueue.totalPending,
			hasInFlightBatch: this.inFlightUploads.size > 0,
			reconnecting: this.reconnecting,
			deliveryWatermark: this.position.watermark,
			deliveryGapRepeatCount: this.deliveryGapRepeatCount,
			timestamp: Date.now(),
		}
	}

	/**
	 * Get the current internal state (for testing).
	 */
	getState(): SyncState {
		return this.state
	}

	/**
	 * Subscribe to internal state changes (SYNC-8). The reconnection loop uses it to
	 * count an attempt as successful only once the session reaches `streaming`, not
	 * when the handshake is merely sent.
	 *
	 * @param listener - Called with the new state after every transition
	 * @returns Unsubscribe function
	 */
	onStateChange(listener: (state: SyncState) => void): () => void {
		this.stateListeners.add(listener)
		return () => {
			this.stateListeners.delete(listener)
		}
	}

	/**
	 * Subscribe to transport activity that the delivery events do not show while they are held: a
	 * staged stream holds `sync:received` / `sync:acknowledged` until its merge commits, which can
	 * be minutes, and a connection monitor fed by those events alone would read the live
	 * connection as dead.
	 *
	 * @param listener - Called for each delivery event that was held instead of published
	 * @returns Unsubscribe function
	 */
	onActivity(listener: () => void): () => void {
		this.activityListeners.add(listener)
		return () => {
			this.activityListeners.delete(listener)
		}
	}

	/**
	 * Get the outbound queue (for testing).
	 */
	getOutboundQueue(): OutboundQueue {
		return this.outboundQueue
	}

	/**
	 * Update the sync scope map. Takes effect on the next connection attempt.
	 *
	 * When the scope changes (e.g., user switches organization), call this method
	 * then reconnect. The new scope will be sent in the handshake, and the server
	 * will send back data matching the new scope.
	 *
	 * Data that no longer matches the new scope is NOT deleted locally.
	 * It simply stops being synced.
	 *
	 * @param scopeMap - New per-collection scope filters, or undefined to remove scope
	 */
	updateScope(scopeMap: SyncScopeMap | undefined): void {
		const previousSignature = this.deliverySignature()
		this.activeScope = scopeMap
		// Until the server accepts distinct directional maps, preserve the legacy
		// shorthand semantics locally as well.
		this.activeUplinkScope = scopeMap
		// Also update the config so that the next handshake sends the new scope
		this.config.scopeMap = scopeMap
		this.switchDeliveryView(previousSignature)
	}

	/**
	 * A stable identifier for the current sync view: the auth/tenant scope plus the set of
	 * active query subscriptions, canonicalized so the same view always produces the same
	 * string. The delivery watermark is keyed by this, so each distinct view resumes from
	 * its own last position.
	 */
	private deliverySignature(): string {
		// A burst of registrations switches the view once; anything reading the view first
		// sees it switched.
		this.flushViewChange()
		return this.deliverySignatureFor(this.activeScope)
	}

	/** The view signature {@link deliverySignature} gives under `scope` and today's subsets. */
	private deliverySignatureFor(scope: SyncScopeMap | undefined): string {
		const memo = this.signatureMemo
		if (memo && memo.version === this.querySubsetsVersion && memo.scope === scope) return memo.value
		const subsets = this.getActiveQuerySubsets()
		let value: string
		if (!scope && subsets.length === 0) {
			value = '' // the default, unfiltered view (maps to the legacy watermark key)
		} else {
			const normalizedSubsets = subsets
				.map((s) => `${s.collection}:${stableStringify(s.where)}`)
				.sort()
			value = stableStringify({ scope: scope ?? null, subsets: normalizedSubsets })
		}
		this.signatureMemo = { version: this.querySubsetsVersion, scope, value }
		return value
	}

	/**
	 * Change the live query subsets: the view before the first change of a burst is kept, and
	 * the delivery view switches from it once (see {@link flushViewChange}).
	 */
	private changeQuerySubsets(change: () => void): void {
		if (this.watermarksPending() && !this.pendingViewChange) {
			// The start is still reading the stored watermarks and computes the view itself: no
			// switch now or later (it would save 0 over a stored watermark), only the reconnect.
			// A burst is judged once, on a timer turn, as a switch is: comparing the whole view
			// after every change cost O(n²) for n views mounted at start.
			if (this.pendingReconnectCheck === null) {
				const before = this.deliverySignatureFor(this.activeScope)
				this.pendingReconnectCheck = setTimeout(() => {
					this.pendingReconnectCheck = null
					if (this.deliverySignatureFor(this.activeScope) !== before) {
						this.scheduleQuerySubsetReconnect()
					}
				}, 0)
			}
			change()
			this.querySubsetsVersion++
			return
		}
		if (!this.pendingViewChange) {
			this.pendingViewChange = {
				signature: this.deliverySignatureFor(this.activeScope),
				effective: this.getActiveQuerySubsets(),
			}
			this.pendingViewTimer = setTimeout(() => this.flushViewChange(), 0)
		}
		change()
		this.querySubsetsVersion++
		// A staged first sync is dropped by any view change at once (its position is no basis
		// for the new view); it then ends, so the rest of a burst is still switched once.
		if (this.staging !== null) this.flushViewChange()
	}

	/** Switch the delivery view once for the registrations since the last switch. */
	private flushViewChange(): void {
		const pending = this.pendingViewChange
		if (!pending) return
		this.pendingViewChange = null
		if (this.pendingViewTimer) {
			clearTimeout(this.pendingViewTimer)
			this.pendingViewTimer = null
		}
		this.switchDeliveryViewWithInheritance(pending.signature, pending.effective)
		if (this.deliverySignature() !== pending.signature) this.scheduleQuerySubsetReconnect()
	}

	/**
	 * Handshake fields naming the accepted view this client last streamed under (SYNC-11):
	 * its canonical scope key and its delivery watermark. Omitted when no scope was ever
	 * accepted, or when it equals the requested scope (the requested watermark covers it).
	 */
	private acceptedViewHandshakeFields(): {
		acceptedScopeKey?: string
		acceptedScopeWatermark?: number
		acceptedScopeAnchor?: string
	} {
		const accepted = this.lastAcceptedScope
		if (accepted === null) return {}
		const key = scopeViewKey(accepted)
		if (key === scopeViewKey(this.activeScope)) return {}
		const signature = this.deliverySignatureFor(accepted)
		const watermark = this.position.viewWatermark(signature)
		if (watermark === undefined) return {}
		return {
			acceptedScopeKey: key,
			acceptedScopeWatermark: watermark,
			...this.deliveryAnchorField('acceptedScopeAnchor', signature, watermark),
		}
	}

	/**
	 * A view's delivery anchor for the handshake, under `field`, when it belongs to exactly
	 * the watermark being reported. The server compares it with its own log and resyncs this
	 * client from 0 when the log was rewound underneath it (a restore of any kind).
	 */
	private deliveryAnchorField<K extends 'lastDeliveryAnchor' | 'acceptedScopeAnchor'>(
		field: K,
		signature: string,
		watermark: number,
	): Partial<Record<K, string>> {
		const record = this.deliveryAnchors.get(signature)
		if (watermark <= 0 || record === undefined || record.watermark !== watermark) return {}
		return { [field]: record.anchor } as Partial<Record<K, string>>
	}

	/** Keep the anchor of a batch that took a view's watermark to its max, durably when possible. */
	private recordDeliveryAnchor(signature: string, watermark: number, anchor: string): void {
		const record = { watermark, anchor }
		this.deliveryAnchors.set(signature, record)
		this.syncState?.saveDeliveryAnchor?.(signature, record).catch(() => {
			// Losing it only means the next handshake reports no anchor for this view.
		})
	}

	/** Persist the downlink scope the server accepted at this handshake (null: none). */
	private rememberAcceptedScope(accepted: SyncScopeMap | null): void {
		if (scopeViewKey(accepted) === scopeViewKey(this.lastAcceptedScope)) return
		this.lastAcceptedScope = accepted
		if (this.syncState?.saveAcceptedDownlinkScope) {
			this.syncState.saveAcceptedDownlinkScope(accepted).catch((error: unknown) => {
				// Losing it only costs a rescan from 0 at the next handshake.
				this.emitter?.emit({
					type: 'store:persistence-error',
					dbName: 'kora-oplog',
					message: error instanceof Error ? error.message : 'Saving the accepted scope failed',
					code: 'ACCEPTED_SCOPE_SAVE_FAILED',
				})
			})
		}
	}

	/**
	 * Whether the persisted per-view watermarks have yet to be read. Until they are, any view
	 * switch would save this engine's initial 0 over a stored position (a query subscribing
	 * while a start is awaiting its preload), which makes a completion mark that was recorded
	 * at that position disagree with the view's watermark: the offline status stays incomplete.
	 */
	private watermarksPending(): boolean {
		return this.syncState !== null && !this.deliveryViewsLoaded
	}

	/**
	 * Switch the active delivery watermark to the current view after a scope or subscription
	 * change. The prior view's watermark is saved so returning to it resumes; the new view's
	 * watermark is restored from the in-memory cache (0 for a never-synced view, which then
	 * does a one-time resync under that view). No data is lost: a view's watermark is a lower
	 * bound for that specific view's filter.
	 */
	private switchDeliveryView(previousSignature: string): void {
		const nextSignature = this.deliverySignature()
		if (nextSignature === previousSignature) {
			return
		}
		// The staged stream belongs to the view it began under, and its position is not a
		// durable one: drop it so the live watermark is what gets saved.
		void this.dropStaging('the delivery view changed')
		// The persisted watermarks are not loaded yet (a start is awaiting them): this engine's 0
		// is not a position, and saving it for a view would overwrite the real one. The start
		// computes the view and its watermark itself once they are loaded.
		if (this.watermarksPending()) return
		this.setViewWatermark(previousSignature, this.position.watermark)
		void this.persistDeliveryWatermark(this.position.watermark, previousSignature)
		this.position.moveTo(this.position.viewWatermark(nextSignature) ?? 0)
	}

	/**
	 * Record a view's watermark in the in-memory cache as the most-recently-used entry (the
	 * Map preserves insertion order, so re-inserting moves it to the tail), then evict cold
	 * views past the retention cap. This is the single place the cache is written, so LRU
	 * order and the size bound are always maintained together.
	 */
	private setViewWatermark(signature: string, watermark: number): void {
		this.offlineWatermarks.set(signature, watermark)
		this.position.recordView(signature, watermark)
		this.evictColdViewWatermarks()
	}

	/**
	 * Trim the per-view watermark cache to `MAX_DELIVERY_VIEW_WATERMARKS`, evicting the
	 * least-recently-used views. The default view ('') and the live view are never evicted
	 * (evicting the live view would force an immediate re-scan of what we are actively
	 * syncing). Each eviction also removes the persisted row, bounding storage. Safe by
	 * construction: an evicted view simply back-fills from 0 (deduplicated) when next seen.
	 */
	private evictColdViewWatermarks(): void {
		if (this.position.viewCount <= MAX_DELIVERY_VIEW_WATERMARKS) {
			return
		}
		const liveSignature = this.deliverySignature()
		for (const signature of this.position.viewSignatures()) {
			if (this.position.viewCount <= MAX_DELIVERY_VIEW_WATERMARKS) {
				break
			}
			if (signature === '' || signature === liveSignature) {
				continue
			}
			this.position.forgetView(signature)
			if (this.offlineMarks.delete(signature)) this.emitOfflineChange('mark-evicted', signature)
			void this.deleteDeliveryWatermark(signature)
		}
	}

	/**
	 * Remove a view's persisted watermark row (best-effort; a persistence layer that omits
	 * the delete simply keeps the row, which is harmless).
	 */
	private async deleteDeliveryWatermark(signature: string): Promise<void> {
		if (!this.syncState?.deleteDeliveryWatermark) {
			return
		}
		await this.syncState.deleteDeliveryWatermark(signature)
	}

	/**
	 * Get the currently active scope map. Returns undefined if no scope is configured.
	 */
	getActiveScope(): SyncScopeMap | undefined {
		return this.activeScope
	}

	/** Get the server-accepted upload authorization scope. */
	getActiveUplinkScope(): SyncScopeMap | undefined {
		return this.activeUplinkScope
	}

	/**
	 * Register a live query subset that narrows synced data for a collection.
	 * Takes effect on the next connection; reconnects when already connected.
	 */
	registerQuerySubset(subset: SyncQuerySubset): () => void {
		if ((this.config.querySubsets?.mode ?? 'reactive') !== 'reactive') return () => {}
		const id = `query-${nextQuerySubsetId++}`
		// Registering or unregistering a subset changes the sync view. The watermark switches
		// to the new view (resuming it if seen before, or resyncing it once if new) once per
		// burst of changes; the debounce coalesces them into a single reconnect.
		this.changeQuerySubsets(() => this.querySubsets.set(id, subset))
		return () => {
			this.changeQuerySubsets(() => this.querySubsets.delete(id))
		}
	}

	/**
	 * Record a live query subset before the first start, without touching any delivery
	 * watermark. The persisted watermarks are not loaded yet, so `registerQuerySubset` would
	 * save 0 over them; here the subset only joins the view the start then computes (the
	 * handshake carries it, so no reconnect follows). After the watermarks are loaded this is
	 * `registerQuerySubset`.
	 */
	seedQuerySubset(subset: SyncQuerySubset): () => void {
		if (this.deliveryViewsLoaded || this.state !== 'disconnected') {
			return this.registerQuerySubset(subset)
		}
		if ((this.config.querySubsets?.mode ?? 'reactive') !== 'reactive') return () => {}
		const id = `query-${nextQuerySubsetId++}`
		this.querySubsets.set(id, subset)
		this.querySubsetsVersion++
		return () => {
			if (this.deliveryViewsLoaded || this.state !== 'disconnected') {
				this.changeQuerySubsets(() => this.querySubsets.delete(id))
				return
			}
			this.querySubsets.delete(id)
			this.querySubsetsVersion++
		}
	}

	private switchDeliveryViewWithInheritance(
		previousSignature: string,
		previousSubsets: SyncQuerySubset[],
	): void {
		if (this.watermarksPending()) return
		const nextSubsets = this.getActiveQuerySubsets()
		// A staged stream's position is no basis for inheriting a view's progress.
		if (this.staging !== null && this.deliverySignature() !== previousSignature) {
			void this.dropStaging('the query subsets changed')
		}
		const previousWatermark = this.position.watermark
		this.switchDeliveryView(previousSignature)
		if (this.position.watermark === 0 && querySubsetContains(previousSubsets, nextSubsets)) {
			this.position.moveTo(previousWatermark)
			this.setViewWatermark(this.deliverySignature(), previousWatermark)
			void this.persistDeliveryWatermark(previousWatermark)
		}
	}

	/** Atomically replace the manifest used by static query-subset mode. */
	setQuerySubsets(subsets: SyncQuerySubset[]): void {
		if ((this.config.querySubsets?.mode ?? 'reactive') !== 'static')
			throw new SyncError('setQuerySubsets() requires sync.querySubsets.mode = "static"', {
				mode: this.config.querySubsets?.mode ?? 'reactive',
			})
		const previousSignature = this.deliverySignature()
		const previousEffective = this.getActiveQuerySubsets()
		this.staticQuerySubsets = dedupeQuerySubsets(subsets)
		this.querySubsetsVersion++
		this.switchDeliveryViewWithInheritance(previousSignature, previousEffective)
		if (this.deliverySignature() !== previousSignature) this.scheduleQuerySubsetReconnect()
	}

	/**
	 * Replace the subsets of kept pins (`app.offline.keep()`): the records they match are
	 * delivered whatever the live queries ask for, and the completion mark has to cover them.
	 *
	 * A pin never narrows a collection no query restricts: with no live subset on a
	 * collection the whole collection is delivered already, and adding the pin would shrink
	 * it to the pinned records. Pins therefore widen a restricted collection (reactive or
	 * static mode) and do nothing for an unrestricted one or in `disabled` mode.
	 */
	setPinQuerySubsets(subsets: SyncQuerySubset[]): void {
		const previousSignature = this.deliverySignature()
		const previousEffective = this.getActiveQuerySubsets()
		this.pinQuerySubsets = dedupeQuerySubsets(subsets)
		this.querySubsetsVersion++
		this.switchDeliveryViewWithInheritance(previousSignature, previousEffective)
		if (this.deliverySignature() !== previousSignature) this.scheduleQuerySubsetReconnect()
		this.notifyStatusChange()
	}

	/**
	 * Returns deduplicated active query subsets from registered subscriptions, widened by the
	 * pins of collections those subscriptions restrict.
	 */
	getActiveQuerySubsets(): SyncQuerySubset[] {
		const memo = this.activeSubsetsMemo
		if (memo && memo.version === this.querySubsetsVersion) return [...memo.value]
		const value = this.computeActiveQuerySubsets()
		this.activeSubsetsMemo = { version: this.querySubsetsVersion, value }
		return [...value]
	}

	private computeActiveQuerySubsets(): SyncQuerySubset[] {
		const mode = this.config.querySubsets?.mode ?? 'reactive'
		if (mode === 'disabled') return []
		const base =
			mode === 'static'
				? this.staticQuerySubsets
				: dedupeQuerySubsets([...this.querySubsets.values()])
		if (this.pinQuerySubsets.length === 0) return capQuerySubsets(base)
		const restricted = new Set(base.map((subset) => subset.collection))
		const pins = this.pinQuerySubsets.filter((subset) => restricted.has(subset.collection))
		return capQuerySubsets(pins.length === 0 ? base : dedupeQuerySubsets([...base, ...pins]))
	}

	/**
	 * Get the awareness manager for collaborative presence.
	 * Use this to set local presence, observe remote collaborators,
	 * and track cursor positions in richtext fields.
	 */
	getAwarenessManager(): AwarenessManager {
		return this.awarenessManager
	}

	/**
	 * Optional side channel for incremental Yjs updates on large richtext fields.
	 */
	getRichtextDocChannel(): RichtextDocChannel {
		return this.richtextDocChannel
	}

	/**
	 * Side channel for out-of-band blob chunk transfer over the sync connection.
	 * The app layer bridges this to a `ChunkMessagePort` to pull/serve blob bytes.
	 */
	getBlobChunkChannel(): BlobChunkChannel {
		return this.blobChunkChannel
	}

	/**
	 * Whether the connected server persists blob bytes centrally (learned from the
	 * handshake response). When true, the app uploads the bytes behind `blob`
	 * fields so they stay available after the authoring device goes offline.
	 */
	isBlobStorageEnabled(): boolean {
		return this.blobStorageEnabled
	}

	/**
	 * Whether the connected server (peer-relay mode, no central storage) asks for the
	 * bytes behind blob references as proof of possession (RT-23). The server verifies
	 * and drops them; the app uploads exactly as for central storage.
	 */
	isBlobPossessionProofRequested(): boolean {
		return this.blobPossessionProof
	}

	/**
	 * Upload a blob chunk (or manifest) to the server, for central persistence or as
	 * proof of possession. A no-op unless the handshake was accepted (syncing or
	 * streaming) and the server advertised blob storage or asked for proofs.
	 */
	uploadBlobChunk(hash: string, bytes: Uint8Array): void {
		if (
			(this.state !== 'streaming' && this.state !== 'syncing') ||
			!(this.blobStorageEnabled || this.blobPossessionProof)
		) {
			return
		}
		this.blobChunkChannel.send({ type: 'blob-chunk-push', hash, bytes })
	}

	/**
	 * Register work that must reach the server before each outbound operation batch,
	 * on the same connection (messages are processed in order). Used to upload the
	 * bytes behind blob references first: the server only accepts a reference to
	 * content the writer can read or has uploaded (RT-11). Errors are ignored; the
	 * batch is sent regardless.
	 *
	 * @param preparer - Called with the operations about to be sent; null to remove
	 * @returns A function that removes this preparer
	 */
	setOutboundPreparer(preparer: ((operations: Operation[]) => Promise<void>) | null): () => void {
		this.outboundPreparer = preparer
		return () => {
			if (this.outboundPreparer === preparer) this.outboundPreparer = null
		}
	}

	// --- Private methods ---

	private messageChain: Promise<void> = Promise.resolve()
	/**
	 * The delivery batch being applied in one storage transaction (C3), if any. Read only
	 * by `applyInbound`, `applyDeliveredRetraction`, `applyAtPosition` (not for replays)
	 * and `emitApplyFailure`, which run only inside `handleOperationBatch`: the message
	 * chain serializes those, so no other work is routed into the batch. A quarantine
	 * replay (`retryQuarantinedOperations` may run at any time) passes `replay: true` and
	 * emits nothing through it.
	 */
	private activeBatch: SyncStoreBatch | null = null
	/**
	 * `base:max` of the last delivery batch whose one-transaction attempt fell back: its
	 * re-send goes straight to the per-operation path instead of paying twice.
	 */
	private fellBackBatchKey: string | null = null
	/** Decrypted, verified operations of the batch being applied, by delivered object (C1.0(a)). */
	private readonly preparedInbound = new WeakMap<
		Operation,
		{ operation: Operation; integrity: InboundVerification }
	>()
	/**
	 * Counts connection attempts. Unlike `sessionEpoch` (which also moves when a session
	 * merely ends, for example on the socket close that follows a server error), it moves
	 * only when a new attempt begins, so an error can tell "my session ended" (still record
	 * what the server decided) from "another session replaced mine" (act on nothing).
	 */
	private connectionGeneration = 0

	private enqueueMessage(message: SyncMessage): void {
		if (message.type === 'handshake-response') this.clearHandshakeTimer()
		// The server sends a credential-ending error and closes the socket right away.
		// The close is handled synchronously (and may start a reconnect) before this
		// queued message is processed, so record the need to refresh now (AUTH-11).
		if (message.type === 'error' && isCredentialEndingCode(message.code)) {
			this.credentialRefreshRequired = true
		}
		// A key-service answer resolves its request directly, outside the message chain:
		// the handshake response awaits it inside the chain (ENC-1).
		if (message.type === 'encryption-key-response' && message.requestId !== undefined) {
			const pending = this.keyRequests.get(message.requestId)
			if (pending) {
				this.keyRequests.delete(message.requestId)
				clearTimeout(pending.timer)
				pending.resolve(message)
				return
			}
		}
		// A message belongs to the session it arrived in. One still queued when that session
		// ended (a stop, a close, a new start) must not act on the next session: a stale
		// batch would apply another session's (or user's) operations and acknowledge them on
		// the new transport. Dropping it is safe: the delivery watermark did not move, so the
		// next session is sent it again, and unacknowledged uploads are re-sent. Refusals are
		// still handled: they describe what the server decided. An error is recorded once its
		// own session closed, but acts on nothing once a new attempt began (handleError).
		const epoch = this.sessionEpoch
		const generation = this.connectionGeneration
		this.messageChain = this.messageChain
			.then(() => {
				if (this.sessionEpoch !== epoch && SESSION_BOUND_MESSAGES.has(message.type)) return
				return this.handleMessageAsync(message, generation)
			})
			.catch((error) => this.handleMessageFailure(error))
	}

	private async handleMessageAsync(message: SyncMessage, arrivalGeneration: number): Promise<void> {
		// A message never sees a view a burst of live-query changes has not switched to yet.
		this.flushViewChange()
		switch (message.type) {
			case 'handshake-response':
				await this.handleHandshakeResponse(message)
				break
			case 'operation-batch':
				await this.handleOperationBatch(message)
				break
			case 'acknowledgment':
				await this.handleAcknowledgment(message)
				break
			case 'error':
				this.handleError(message, arrivalGeneration)
				break
			case 'history-answer':
				this.settleHistoryReply(message.offerId)?.resolve(message)
				break
			case 'operation-rejected':
				await this.handleOperationRejected(message)
				break
			case 'awareness-update':
				this.handleAwarenessUpdate(message)
				break
			case 'yjs-doc-update':
				this.richtextDocChannel.deliver(message)
				break
			case 'blob-chunk-request':
			case 'blob-chunk-response':
			case 'blob-chunk-push':
				this.blobChunkChannel.deliver(message)
				break
			case 'encryption-key-response':
				// Unsolicited: another device of this user rotated keys or changed the
				// passphrase. In the chain, so operations after it decrypt with the new key.
				await this.handlePushedKeyRecord(message)
				break
		}
	}

	/** Adopt a key record the server pushed; stop the session if it locks the keyring. */
	private async handlePushedKeyRecord(message: EncryptionKeyResponseMessage): Promise<void> {
		if (!this.keyring || message.status !== 'ok' || message.record === null) return
		if (message.keyring !== this.keyring.name) return
		const before = this.keyring.getStatus().availableVersions.length
		const outcome = await this.keyring.adoptPushed(message.record)
		if (outcome === 'ready') {
			// Operations that arrived under a key this device did not hold yet decrypt now.
			if (this.keyring.getStatus().availableVersions.length > before) {
				await this.replayQuarantine()
			}
			return
		}
		this.pauseForLockedKeyring()
	}

	/**
	 * An operation sealed under a key version newer than any this device holds: another
	 * device rotated keys and the server's push did not reach this session (another
	 * server instance). Fetch the record once, then replay the quarantine in the chain.
	 */
	private maybeRefreshKeyring(op: Operation): void {
		const keyring = this.keyring
		const keyId = op.encrypted?.keyId
		if (!keyring || keyId === undefined || this.keyRefreshInFlight) return
		// By key id, not version: after a forked ring is merged (RT-104), an operation can
		// name a key under a version number this device already uses for another key.
		if (keyring.getEncryptor() === null || keyring.holdsKeyId(keyId)) return
		const channel = this.getKeyServiceChannel()
		if (!channel) return
		this.keyRefreshInFlight = true
		void keyring
			.synchronize(channel, this.sessionPrincipal ?? null)
			.then((outcome) => {
				if (outcome !== 'ready') {
					this.pauseForLockedKeyring()
					return
				}
				this.messageChain = this.messageChain
					.then(async () => {
						await this.replayQuarantine()
					})
					.catch((error) => this.handleMessageFailure(error))
			})
			.catch(() => {
				// The next handshake opens the record again.
			})
			.finally(() => {
				this.keyRefreshInFlight = false
			})
	}

	/**
	 * End the session because the keyring is locked; no reconnect until unlocked. A lock
	 * caused by the server's record (rolled back, lost, malformed, forked: RT-96, RT-104)
	 * needs no user action, so the session ends without pausing and the reconnection
	 * loop retries with backoff; the next handshake re-uploads, merges or opens it.
	 */
	private pauseForLockedKeyring(): void {
		if (this.keyring?.isRetryableLock()) {
			const status = this.keyring.getStatus()
			this.abandonSession(
				`End-to-end encryption: ${status.code ?? 'key record'} (${status.message ?? 'retrying'})`,
			)
			return
		}
		this.encryptionLocked = true
		this.emitter?.emit({ type: 'sync:suspended', reason: 'encryption-locked' })
		this.abandonSession('End-to-end encryption is locked')
	}

	/** One key-service round trip over the live session. */
	private keyServiceRequest(
		request:
			| { kind: 'fetch'; keyring: string }
			| { kind: 'put'; keyring: string; record: WrappedKeyRecord; expectedRevision: number },
	): Promise<KeyServiceReply> {
		if (this.serverProtocolVersion < SYNC_PROTOCOL_VERSION) {
			return Promise.reject(
				new EncryptionKeyError(
					'The sync server does not provide end-to-end encryption keys. Upgrade @korajs/server to 1.0.0-beta.13 or later.',
					{ code: 'KEY_SERVICE_UNSUPPORTED' },
				),
			)
		}
		const requestId = generateMessageId()
		const response = new Promise<EncryptionKeyResponseMessage>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.keyRequests.delete(requestId)
				reject(
					new EncryptionKeyError(
						`The sync server did not answer a key request within ${this.keyServiceTimeoutMs}ms.`,
						{ code: 'KEY_SERVICE_TIMEOUT' },
					),
				)
			}, this.keyServiceTimeoutMs)
			this.keyRequests.set(requestId, { resolve, reject, timer })
		})
		try {
			this.transport.send(
				request.kind === 'fetch'
					? {
							type: 'encryption-key-request',
							messageId: generateMessageId(),
							requestId,
							keyring: request.keyring,
						}
					: {
							type: 'encryption-key-put',
							messageId: generateMessageId(),
							requestId,
							keyring: request.keyring,
							record: request.record,
							expectedRevision: request.expectedRevision,
						},
			)
		} catch (error) {
			const pending = this.keyRequests.get(requestId)
			if (pending) {
				clearTimeout(pending.timer)
				this.keyRequests.delete(requestId)
			}
			return Promise.reject(error)
		}
		return response.then((message) => keyServiceReply(message))
	}

	/** Fail every pending key-service request (the session ended). */
	private rejectKeyRequests(reason: string): void {
		for (const [requestId, pending] of this.keyRequests) {
			clearTimeout(pending.timer)
			pending.reject(
				new EncryptionKeyError(
					`The sync session ended before the key service answered (${reason}).`,
					{
						code: 'KEY_SERVICE_DISCONNECTED',
					},
				),
			)
			this.keyRequests.delete(requestId)
		}
	}

	private handleMessageFailure(error: unknown): void {
		this.hasInFlightDeliveryBatch = false
		const reason = error instanceof Error ? error.message : 'Message handling failed'
		this.abandonSession(reason)
	}

	/**
	 * Compares server wall-clock time from the handshake with local time.
	 * Negative skew = this device's clock is fast (dangerous for LWW and rejected
	 * by server ingest beyond 60s). Positive skew = slow (accepted but surfaced).
	 * Zero developer work required: the result flows into sync status and events.
	 *
	 * A fast clock is corrected, not waited out: the store stamps new operations by the
	 * server's time and the queued ones are re-stamped before they upload, so nothing leaves
	 * this device stamped in the future and nothing waits for a person to set the clock. Only
	 * a store that can do neither pauses sync, until a later handshake measures a right clock.
	 */
	private evaluateClockSkew(
		serverTime: number,
		receivedAt: ClockReading,
		acceptsThrough: number | undefined,
	): KoraEvent & { type: 'sync:clock-skew' } {
		const skewMs = this.measureClockSkew(serverTime, receivedAt)
		this.clockSkewMs = skewMs
		if (!this.serverClockBehind) {
			this.store.setClockReferenceOffset?.(skewMs, acceptsThrough)
			// The replica's clock validates the staged stream: it needs the live clock's offset.
			this.staging?.replica.setClockReferenceOffset?.(skewMs, acceptsThrough)
		}
		let severity: 'info' | 'slow-warning' | 'fast-corrected' | 'fast-blocked' = 'info'
		if (skewMs < -FAST_CLOCK_MS) {
			severity = this.correctsClock() && !this.serverClockBehind ? 'fast-corrected' : 'fast-blocked'
		} else if (skewMs > SLOW_CLOCK_MS) {
			severity = 'slow-warning'
		}
		// Returned, not emitted: the caller announces it once the engine is in the state it
		// reports (a block moves the engine to 'error' first, so a status read on the event
		// sees 'clock-error', not the handshake still in progress).
		const event = {
			type: 'sync:clock-skew' as const,
			skewMs,
			severity,
			source: 'handshake' as const,
		}
		if (severity === 'fast-blocked') {
			this.clockBlocked = true
		} else {
			// Auto-heal: an acceptable measured skew is authoritative proof the
			// device clock has been corrected, so a block engaged earlier (at a
			// previous handshake or via a server INVALID_TIMESTAMP reject) no
			// longer applies and must not require a manual clearClockBlock().
			this.clockBlocked = false
		}
		return event
	}

	/**
	 * Whether the server's clock is behind, rather than right again after it had run ahead. In
	 * both cases it holds operations its clock would refuse today.
	 *
	 * Behind: following it would stamp this device's work before the values it replaces, and
	 * last-write-wins would drop it, so sync waits until the server's clock is right. Right
	 * again: the device goes on, and only a write to a record that holds such a stamp gets one
	 * beyond it, which the server accepts (`acceptsTimestampsThrough`). This device's own clock
	 * tells the two apart: a server that is right agrees with it, or holds stamps that lie in
	 * the future by this clock too.
	 */
	private async isServerClockBehind(
		msg: HandshakeResponseMessage & { serverTime: number },
		receivedAt: ClockReading,
	): Promise<boolean> {
		const limit = msg.serverTime + SERVER_FUTURE_TOLERANCE_MS
		const held = wireToVersionVector(msg.versionVector)
		const newest = msg.acceptsTimestampsThrough
		if (newest !== undefined && newest > limit) {
			const agrees =
				Math.abs(this.measureClockSkew(msg.serverTime, receivedAt)) <= SERVER_FUTURE_TOLERANCE_MS
			return !agrees && newest <= receivedAt.wall + SERVER_FUTURE_TOLERANCE_MS
		}
		// Nothing in the database is stamped later than its clock stands.
		if ((this.store.getClockWallTime?.() ?? 0) <= limit) return false
		return (await this.store.serverHoldsStampAfter?.(held, limit)) ?? false
	}

	/**
	 * Whether an operation is stamped so late that adopting its time would do harm. Not when the
	 * server's clock once ran ahead and left such stamps for everybody to replace.
	 */
	private isFarFuture(op: Operation): boolean {
		const reference = Date.now() + (this.currentClockSkew() ?? 0)
		return (
			op.timestamp.wallTime > Math.max(reference + MAX_REMOTE_FUTURE_MS, this.serverAcceptsThrough)
		)
	}

	/**
	 * serverTime - localTime, without counting the network's delay as skew: the server read
	 * its clock some time between this device sending the handshake and receiving the answer.
	 * A clock that agrees with some moment in between is right (0); outside it, the distance
	 * to the nearer end is how wrong it certainly is.
	 */
	private measureClockSkew(serverTime: number, received: ClockReading): number {
		const sent = this.handshakeSentAt ?? received
		// By the monotonic clock where there is one: the wall clock may have been set in
		// between, and its distance would then be taken for the network's delay.
		const delay =
			sent.monotonic !== null && received.monotonic !== null
				? received.monotonic - sent.monotonic
				: received.wall - sent.wall
		const sentAt = received.wall - Math.max(0, delay)
		if (serverTime < sentAt) return Math.round(serverTime - sentAt)
		if (serverTime > received.wall) return serverTime - received.wall
		return 0
	}

	private async handleHandshakeResponse(msg: HandshakeResponseMessage): Promise<void> {
		// The session this response belongs to: a stop (and a new start) while it is
		// processed ends it, and nothing of it may run after that.
		const responseEpoch = this.sessionEpoch
		if (this.state !== 'handshaking') return
		const receivedAt = readClocks()
		this.handshakeTimeouts = 0
		this.serverAcceptsThrough = msg.acceptsTimestampsThrough ?? Number.NEGATIVE_INFINITY

		this.blobStorageEnabled = msg.blobStorageEnabled === true
		this.blobPossessionProof = msg.blobPossessionProof === true
		// A new session: the server learns this device's status afresh, if it records it.
		this.serverAcceptsDeviceStatus = msg.acceptsDeviceStatus === true
		this.lastDeviceStatusKey = null
		this.clearDeviceStatusTimer()

		if (typeof msg.serverTime === 'number') {
			this.serverClockBehind = await this.isServerClockBehind(
				{ ...msg, serverTime: msg.serverTime },
				receivedAt,
			)
			if (!this.stillHandshaking(responseEpoch)) return
			const skew = this.evaluateClockSkew(msg.serverTime, receivedAt, msg.acceptsTimestampsThrough)
			if (this.clockBlocked) {
				this.metricsCollector.updateStatus('error')
				this.transitionTo('error')
				this.emitter?.emit(skew)
				void this.transport.disconnect()
				return
			}
			this.emitter?.emit(skew)
			const held = (await this.getQuarantinedOperations()).some(
				(entry) => entry.code === QUARANTINE_CODES.REMOTE_CLOCK_DRIFT,
			)
			if (!this.stillHandshaking(responseEpoch)) return
			if (held) {
				// They were judged by an earlier measurement, which a clock set since made wrong.
				await this.replayQuarantine()
				if (!this.stillHandshaking(responseEpoch)) return
				const still = await this.getQuarantinedOperations()
				if (!this.stillHandshaking(responseEpoch)) return
				if (still.some((entry) => entry.code === QUARANTINE_CODES.REMOTE_CLOCK_DRIFT)) {
					// Measured a moment ago: doing it again at once would tell nothing new.
					this.remeasures = Math.max(this.remeasures, 1)
					this.remeasureClock()
				} else {
					this.remeasures = 0
				}
			} else {
				this.remeasures = 0
			}
		}

		if (msg.accepted) {
			this.credentialRefreshRequired = false
			this.refusedCredentialRefreshed = false
			this.refusedToken = undefined
			// W7: server node ids authoritative for merge('server-authoritative') fields.
			// Read structurally: the protocol field lands with protocol v2.
			const authoritative = (msg as { authoritativeNodeIds?: unknown }).authoritativeNodeIds
			if (Array.isArray(authoritative) && this.store.setAuthoritativeNodeIds) {
				await this.store.setAuthoritativeNodeIds(
					authoritative.filter((id): id is string => typeof id === 'string'),
					revokedAuthoritativeIds(msg),
				)
				if (!this.stillHandshaking(responseEpoch)) return
			}
		}

		if (!msg.accepted) {
			const reason = msg.rejectReason ?? 'Handshake rejected'
			if (isSchemaMismatchReject(msg.rejectReason)) {
				this.schemaBlocked = true
				const supportedMin = msg.supportedSchemaMin ?? msg.schemaVersion
				const supportedMax = msg.supportedSchemaMax ?? msg.schemaVersion
				// Blocked first, then announced: a status read on the event (useSyncStatus re-reads
				// on sync events) must see 'schema-mismatch', not the handshake still in progress.
				this.metricsCollector.updateStatus('error')
				this.transitionTo('error')
				this.emitter?.emit({
					type: 'sync:schema-mismatch',
					clientSchemaVersion: this.config.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
					serverSchemaVersion: msg.schemaVersion,
					supportedMin,
					supportedMax,
					reason,
				})
				void this.transport.disconnect()
				return
			}
			this.transitionTo('error')
			this.emitter?.emit({
				type: 'sync:disconnected',
				reason,
			})
			this.transitionTo('disconnected')
			void this.closeTransportQuietly()
			return
		}

		const sessionNode = this.currentNodeId()
		// Accepted as this node: from now on a refusal of it means another principal owns
		// it (RT-38). Recorded before anything is uploaded in this session.
		await this.recordNodeAccepted(sessionNode)
		if (!this.stillHandshaking(responseEpoch)) return

		if (typeof msg.nodeToken === 'string' && msg.nodeToken.length > 0) {
			this.nodeToken = msg.nodeToken
			this.nodeTokenNodeId = sessionNode
			await this.syncState?.saveNodeToken?.(msg.nodeToken, sessionNode)
			if (!this.stillHandshaking(responseEpoch)) return
			// The claim stays provisional until the server knows the token is saved:
			// confirm it now, so a lost response never locks this device out (RT-21).
			// Without persistence the token lives for this engine only; confirming would
			// tie the node to a secret the next process does not have, so don't.
			if (this.syncState?.saveNodeToken) {
				this.transport.send({
					type: 'acknowledgment',
					messageId: generateMessageId(),
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
					nodeToken: msg.nodeToken,
				})
			}
		}

		this.serverProtocolVersion = declaredProtocolVersion(msg.protocolVersion)
		this.serverProtocolKnown = true

		// Open the encryption keyring against the server's record BEFORE any operation is
		// exchanged (ENC-1): inbound batches wait behind this in the message chain, and
		// nothing is uploaded until it is unlocked with the user's shared keys.
		if (this.keyring) {
			const outcome = await this.keyring.synchronize(
				this.liveKeyServiceChannel(),
				this.sessionPrincipal ?? null,
			)
			if (!this.stillHandshaking(responseEpoch)) return
			if (outcome !== 'ready') {
				this.pauseForLockedKeyring()
				return
			}
			// Operations quarantined while the keyring could not open them decrypt now.
			await this.replayQuarantine()
			if (!this.stillHandshaking(responseEpoch)) return
		}
		if (Array.isArray(msg.authoritativeNodeIds)) {
			// The union of every explicit id learned, never a replacement (RT-75): each
			// server instance lists what it knows, and `kora:server:` ids are
			// authoritative by prefix, so they are not kept.
			// Ids the server revoked (RT-81) leave the union and are never learned again (the
			// store persists them, and its union, which this list mirrors, filters them).
			const revoked = new Set(revokedAuthoritativeIds(msg))
			const previous = (this.authoritativeNodeIds ?? []).filter((id) => !isServerNodeId(id))
			const known = new Set(previous.filter((id) => !revoked.has(id)))
			const learned = msg.authoritativeNodeIds.filter(
				(id): id is string =>
					typeof id === 'string' && !isServerNodeId(id) && !known.has(id) && !revoked.has(id),
			)
			if (
				learned.length > 0 ||
				known.size < previous.length ||
				this.authoritativeNodeIds === null
			) {
				this.authoritativeNodeIds = [...known, ...learned].sort()
				await this.syncState?.saveAuthoritativeNodeIds?.(this.authoritativeNodeIds)
				if (!this.stillHandshaking(responseEpoch)) return
			}
		}

		if (isHistoryEpoch(msg.historyEpoch)) {
			await this.followHistoryEpoch(msg.historyEpoch, msg.messageId)
			if (!this.stillHandshaking(responseEpoch)) return
		}

		this.remoteVector = wireToVersionVector(msg.versionVector)
		void this.persistLastAckedServerVector(this.remoteVector)

		// The server's accepted downlink scope is authoritative for what it delivers, so
		// the delivery watermark belongs to that view. When it differs from the requested
		// view (the one the handshake watermark was read under), switch views (SYNC-11):
		// the server restarts such a stream from 0, and only that view's own watermark
		// can tell the duplicates in it from operations this client never saw.
		const previousSignature = this.deliverySignature()
		const acceptedDownlink = msg.acceptedDownlinkScopes ?? msg.acceptedScope
		// A grant equal to the request (by canonical key) keeps the requested view: the
		// server resumed from the requested view's watermark, and a re-ordered copy of the
		// same scope must not switch to a differently keyed watermark.
		if (acceptedDownlink && scopeViewKey(acceptedDownlink) !== scopeViewKey(this.activeScope)) {
			this.activeScope = acceptedDownlink
		}
		this.activeUplinkScope = msg.acceptedUplinkScopes ?? msg.acceptedScope ?? this.activeScope
		this.switchDeliveryView(previousSignature)
		this.rememberAcceptedScope(acceptedDownlink ?? null)

		// If our watermark is ahead of the server's frontier, the server's log was rolled
		// back (for example a backup restore reset the delivery sequence). Reset to a full
		// resync so we do not sit above operations the server will re-send from the start.
		// The server independently resyncs such a client from 0, so the stream that follows
		// this response chains from 0 and this reset lets us apply it.
		if (
			typeof msg.serverMaxDeliverySequence === 'number' &&
			this.position.watermark > msg.serverMaxDeliverySequence
		) {
			void this.dropStaging("the server's delivery log was rolled back")
			await this.clearOfflineMarks('reset')
			this.position.moveTo(0)
			this.setViewWatermark(this.deliverySignature(), 0)
			await this.persistDeliveryWatermark(0)
			if (!this.stillHandshaking(responseEpoch)) return
		}
		this.serverFrontier = msg.serverMaxDeliverySequence ?? null
		// The delivery run of this session starts at the watermark: what a run that went
		// further positioned (it restarted lower) moves before it (RT-19).
		if (this.store.rebaseDeliveryRun && msg.serverMaxDeliverySequence !== undefined) {
			await this.store.rebaseDeliveryRun(this.position.watermark)
			if (!this.stillHandshaking(responseEpoch)) return
		}

		if (msg.selectedWireFormat) {
			this.setSerializerWireFormat(msg.selectedWireFormat)
		}

		if (this.config.scopeExit === 'retract' && this.activeScope && this.store.applyScopeNarrowing) {
			// The store stops between rows once this session ends: a replacement session (or
			// another user's) must never find rows hidden under a scope it did not accept.
			const narrowed = await this.store.applyScopeNarrowing(this.activeScope, {
				shouldContinue: () => this.stillHandshaking(responseEpoch),
				...(msg.serverMaxDeliverySequence !== undefined
					? { position: this.position.watermark + 0.25 }
					: {}),
			})
			for (const retraction of narrowed) {
				// Each retraction quarantines queued writes: never on behalf of a later session.
				if (!this.stillHandshaking(responseEpoch)) return
				await this.applyScopeRetraction(retraction, false)
			}
			if (!this.stillHandshaking(responseEpoch)) return
		}

		// A server that holds MORE of this node's operations than the device's log (the
		// device lost the tail of its log, RT-35) is never trusted as an acknowledgment,
		// but the numbers it holds are taken: the counter moves past them before the next
		// write, and a full resync fetches the operations back.
		const advertisedOwn = this.remoteVector.get(sessionNode)
		this.handshakeOwnEntry = advertisedOwn ?? 0
		const localOwn = this.store.getVersionVector().get(sessionNode) ?? 0
		// The persisted counter decides (raiseSequenceFloor reads it in a transaction): the
		// in-memory vector of a tab sharing the node may simply lag another tab's writes.
		const historyBehind =
			advertisedOwn !== undefined &&
			advertisedOwn > localOwn &&
			this.store.raiseSequenceFloor !== undefined &&
			(await this.store.raiseSequenceFloor(sessionNode, advertisedOwn))
		if (!this.stillHandshaking(responseEpoch)) return
		if (historyBehind) {
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: sessionNode,
				action: 'history-behind',
				localSequence: localOwn,
				serverSequence: advertisedOwn,
			})
			await this.resetDeliveryForFullResync()
			if (!this.stillHandshaking(responseEpoch)) return
			this.abandonSession(
				'The server holds operations of this device that its local database lost; resyncing them',
			)
			return
		}

		// A server that holds FEWER of this device's operations than the device believes
		// (a restored backup) lowers the acknowledged prefix, so the device re-uploads
		// them; the server dedups by id. A higher value is never trusted (RT-12, W3).
		// An ABSENT own entry means the server holds none of them (RT-45): every server
		// names the session's own node whenever it holds an operation of it (the entry is
		// never scope-filtered), so absence is the strongest "behind", never "unknown".
		const serverHoldsOwn = advertisedOwn ?? 0
		if (serverHoldsOwn < this.ownAckedThrough && this.ownTrackingNodeId === sessionNode) {
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: sessionNode,
				action: 'server-behind',
				localSequence: this.ownAckedThrough,
				serverSequence: serverHoldsOwn,
			})
			await this.withOwnTracking(async () => {
				await this.lowerOwnPrefixLocked(serverHoldsOwn)
				await this.advanceOwnPrefixLocked()
			})
		}
		if (!this.stillHandshaking(responseEpoch)) return
		// A retired node's writes the server does not hold become this node's, so they
		// upload in this very session (shared-browser repair). stop() waits for it: a
		// stopped engine never re-authors beside the next session's engine.
		const repair = this.repairRetiredNode(msg)
		this.repairInFlight = repair
		try {
			await repair
		} finally {
			if (this.repairInFlight === repair) this.repairInFlight = null
		}
		if (!this.stillHandshaking(responseEpoch)) return
		await this.refreshPendingCount()
		// Stopped while this response was being processed: the session is gone, and nothing
		// of it (diagnostics included) may start.
		if (!this.stillHandshaking(responseEpoch)) return

		this.emitter?.emit({ type: 'sync:connected', nodeId: sessionNode })
		this.transitionTo('syncing')
		this.metricsCollector.updateStatus('syncing')
		this.metricsCollector.recordSyncStarted()
		this.deltaBatchesReceived = 0
		this.deltaReceiveComplete = false
		this.deltaSendComplete = false
		this.pendingDeltaBatchAcks.clear()
		this.initialSyncTotalBatches = 0
		this.sessionStartWatermark = this.position.watermark

		// Rebase must finish BEFORE the delta exchange starts so only the
		// re-stamped operation ids ever reach the wire.
		if (typeof msg.serverTime === 'number') {
			await this.rebaseQueuedOperations(
				msg.serverTime,
				Math.max(
					msg.serverTime + SERVER_FUTURE_TOLERANCE_MS,
					msg.acceptsTimestampsThrough ?? Number.NEGATIVE_INFINITY,
				),
				wireToVersionVector(msg.versionVector),
			)
			if (!this.stillInSession(responseEpoch, 'syncing')) return
		}

		// Send our delta to the server. Not awaited: the outbound preparer (blob bytes)
		// may need server messages that this message chain has yet to process.
		// What a replaced server lost goes first: this device's writes may build on it.
		const upload =
			isHistoryEpoch(msg.historyEpoch) && this.historyEpoch?.recovering
				? this.sendLostHistory(
						responseEpoch,
						this.historyEpoch.recovering.ownThrough,
						msg.acceptsResuppliedHistory === true,
					)
				: this.sendDelta()
		void upload.catch((error) => {
			// Recovery can fail after its session ended: that says nothing about the next one.
			if (isHistoryEpoch(msg.historyEpoch) && this.sessionEpoch !== responseEpoch) return
			this.abandonSession(error instanceof Error ? error.message : 'Delta upload failed')
		})
		this.notifyStatusChange()
	}

	/**
	 * The server holds another history than the one this device was in step with: its database
	 * was replaced, by an older backup for example. Forget every position in the old one, so
	 * this session receives the whole new one from its start, and note what the old one had
	 * stored, so {@link sendLostHistory} can send back what the new one lacks. Local data and
	 * unsent writes are untouched.
	 *
	 * The epoch is stored last: a crash before that repeats the rebase.
	 */
	private async followHistoryEpoch(epoch: string, responseId: string): Promise<void> {
		const previous = this.historyEpoch
		if (previous?.epoch === epoch) return
		const ownNodeIds = new Set([...this.localNodeIds, this.store.getNodeId(), this.currentNodeId()])
		// A device that never synced has nothing the server could have lost.
		const synced =
			previous !== null ||
			this.position.watermark > 0 ||
			this.ownAckedThrough > 0 ||
			[...this.lastAckedServerVector.values()].some((sequence) => sequence > 0) ||
			[...this.store.getVersionVector().keys()].some((nodeId) => !ownNodeIds.has(nodeId))
		let record: HistoryEpochRecord = { epoch, recovering: null, report: null }
		if (synced) {
			const ownThrough: Record<string, number> = {}
			// Nodes that had sent everything were forgotten: what the replacement lost of theirs is
			// this device's to send all the same.
			for (const nodeId of await this.recallForgottenNodes()) ownNodeIds.add(nodeId)
			for (const nodeId of ownNodeIds) {
				// Of another node of this database, also what an earlier replacement lost and nobody
				// sent back: this server may take it.
				const acknowledged =
					nodeId === this.ownTrackingNodeId
						? this.ownAckedThrough
						: ((await this.syncState?.loadOwnSharedThrough?.(nodeId)) ??
							(await this.syncState?.loadOwnAckedThrough?.(nodeId)) ??
							0)
				// Replaced again before the last recovery finished: it still counts.
				ownThrough[nodeId] = Math.max(acknowledged, previous?.recovering?.ownThrough[nodeId] ?? 0)
			}
			record = { epoch, recovering: { ownThrough }, report: null }
			this.emitter?.emit({
				type: 'sync:history-rebase',
				phase: 'started',
				epoch,
				previousEpoch: previous?.epoch ?? null,
			})
			await this.resetDeliveryForFullResync(this.position.viewSignatures())
			this.resumeDeltaCursor = null
			await this.persistDeltaCursor(null)
			// Compaction reads it: what the old history stored is no longer safe to drop.
			this.lastAckedServerVector = new Map()
			await this.syncState?.saveLastAckedServerVector(this.lastAckedServerVector)
		}
		await this.syncState?.saveHistoryEpoch?.(record)
		this.historyEpoch = record
		this.transport.send({
			type: 'acknowledgment',
			messageId: generateMessageId(),
			acknowledgedMessageId: responseId,
			lastSequenceNumber: 0,
			historyEpoch: epoch,
		})
	}

	/**
	 * Send the server the operations its replaced database lost, then this device's own unsent
	 * writes. Interrupted, the next session starts over; what was stored is not sent again.
	 */
	private async sendLostHistory(
		session: number,
		ownThrough: Readonly<Record<string, number>>,
		acceptsOthers: boolean,
	): Promise<void> {
		const epoch = this.historyEpoch?.epoch ?? ''
		const compacted = await this.compactedAndLost()
		const outcome = await recoverLostHistory({
			vector: this.store.getVersionVector(),
			ownThrough: this.ownThroughOfLocalNodes(ownThrough),
			sessionNodeId: this.currentNodeId(),
			authoritativeNodeIds: new Set(this.authoritativeNodeIds ?? []),
			acceptsOthers,
			encrypted: this.encryptionConfigured(),
			batchSize: this.batchSize,
			readAfter: (nodeId, after, through, limit) =>
				this.store.getOperationsAfter
					? this.store.getOperationsAfter(nodeId, after, through, limit)
					: this.store.getOperationRange(nodeId, after + 1, through),
			findRefused: (ids) => this.findTerminalRejections(ids),
			mayUpload: (op) => this.operationAllowedForUpload(op),
			askMissing: (operations) => this.askMissingHistory(session, operations),
			send: (operations) => this.resupply(session, operations),
		})
		if (!this.stillInSession(session, 'syncing')) return

		if (outcome.ownMissingFrom.size > 0) {
			// Forgotten again, had an earlier session been cut before it got here.
			await this.recallForgottenNodes()
			await this.withOwnTracking(async () => {
				for (const [nodeId, from] of outcome.ownMissingFrom) {
					if (nodeId === this.ownTrackingNodeId) {
						await this.lowerOwnPrefixLocked(from - 1)
						await this.advanceOwnPrefixLocked()
						continue
					}
					// Another node of this database: its own next session (its user's) uploads it.
					const stored = (await this.syncState?.loadOwnAckedThrough?.(nodeId)) ?? 0
					if (from <= stored) await this.syncState?.saveOwnAckedThrough?.(nodeId, from - 1)
				}
			})
			await this.refreshPendingCount()
		}
		if (outcome.postponed === 0) {
			const report = {
				epoch,
				resupplied: outcome.resupplied,
				refused: outcome.refused,
				unrecovered: outcome.unrecovered.slice(0, MAX_REPORTED_UNRECOVERED),
				unrecoveredCount: outcome.unrecovered.length,
				compactedNodeIds: compacted,
			}
			const record: HistoryEpochRecord = { epoch, recovering: null, report }
			await this.syncState?.saveHistoryEpoch?.(record)
			this.historyEpoch = record
			this.emitter?.emit({ type: 'sync:history-rebase', phase: 'completed', ...report })
			// Other nodes of this database have writes to send again, or waited for this
			// (repairRetiredNode): the next session sees to them.
			this.retiredRepairContinues ||=
				[...outcome.ownMissingFrom.keys()].some((nodeId) => nodeId !== this.currentNodeId()) ||
				(await this.moreNodesToProbe(null))
		} else {
			this.emitter?.emit({
				type: 'sync:history-rebase',
				phase: 'postponed',
				epoch,
				resupplied: outcome.resupplied,
				postponed: outcome.postponed,
			})
		}
		if (!this.stillInSession(session, 'syncing')) return
		await this.sendDelta()
	}

	/** Track the forgotten nodes of this database again. Returns all its registered nodes. */
	private async recallForgottenNodes(): Promise<string[]> {
		await this.syncState?.recallForgottenNodes?.()
		const nodeIds = ((await this.syncState?.listLocalNodes?.()) ?? []).map((node) => node.nodeId)
		for (const nodeId of nodeIds) this.localNodeIds.add(nodeId)
		return nodeIds
	}

	/** Every node this database wrote under, a new one (nothing stored yet) with 0. */
	private ownThroughOfLocalNodes(
		recorded: Readonly<Record<string, number>>,
	): ReadonlyMap<string, number> {
		const through = new Map<string, number>()
		for (const nodeId of [...this.localNodeIds, this.store.getNodeId(), this.currentNodeId()]) {
			through.set(nodeId, recorded[nodeId] ?? 0)
		}
		for (const [nodeId, sequence] of Object.entries(recorded)) through.set(nodeId, sequence)
		return through
	}

	/**
	 * Nodes with operations the server now lacks that this device compacted away. A scoped
	 * server names only the nodes this device may see, so there only its own node is certain.
	 */
	private async compactedAndLost(): Promise<string[]> {
		const compacted = await this.store.getCompactedThrough?.()
		if (!compacted) return []
		return [...compacted]
			.filter(([nodeId]) => this.activeScope === undefined || nodeId === this.currentNodeId())
			.filter(([nodeId, through]) => through > (this.remoteVector.get(nodeId) ?? 0))
			.map(([nodeId]) => nodeId)
	}

	private async askMissingHistory(session: number, operations: Operation[]): Promise<string[]> {
		const offered: Record<string, string[]> = {}
		for (const op of operations) {
			const ids = offered[op.nodeId] ?? []
			ids.push(op.id)
			offered[op.nodeId] = ids
		}
		for (;;) {
			const messageId = generateMessageId()
			const answer = await this.sendAndAwaitReply(session, {
				type: 'history-offer',
				messageId,
				offered,
			})
			if (answer?.retryAfterMs === undefined) return answer?.missing ?? []
			const wait = Math.min(Math.max(0, answer.retryAfterMs), MAX_OFFER_RETRY_MS)
			await new Promise<void>((resolve) => setTimeout(resolve, wait))
		}
	}

	/** Send lost operations back and wait until the server is done with them. */
	private async resupply(session: number, operations: Operation[]): Promise<ReadonlySet<string>> {
		await this.outboundPreparer?.(operations).catch(() => {
			// Best effort, as for any upload: the server decides on the operations themselves.
		})
		const wire = this.encryptionConfigured()
			? await this.requireEncryptor().encryptBatch(operations)
			: operations
		const refused = new Set<string>()
		this.historyResupply = {
			nodeIds: new Map(operations.map((op) => [op.id, op.nodeId])),
			refused,
		}
		try {
			await this.sendAndAwaitReply(session, {
				type: 'operation-batch',
				messageId: generateMessageId(),
				operations: wire.map((op) => this.serializer.encodeOperation(op)),
				isFinal: false,
				batchIndex: 0,
				resupply: true,
			})
		} finally {
			this.historyResupply = null
		}
		return refused
	}

	/** Resolves with the server's answer to `message`: null for a plain acknowledgment. */
	private sendAndAwaitReply(
		session: number,
		message: SyncMessage,
	): Promise<HistoryAnswerMessage | null> {
		if (!this.stillInSession(session, 'syncing')) {
			return Promise.reject(new SyncError('The sync session ended', { code: 'SESSION_ENDED' }))
		}
		return new Promise((resolve, reject) => {
			const timer =
				this.outboundAckTimeoutMs > 0
					? setTimeout(() => {
							this.historyReplies.delete(message.messageId)
							reject(
								new SyncError('The server did not answer while lost history was sent back', {
									code: 'HISTORY_RECOVERY_TIMEOUT',
								}),
							)
						}, this.outboundAckTimeoutMs)
					: null
			this.historyReplies.set(message.messageId, { resolve, reject, timer })
			try {
				this.transport.send(message)
			} catch (error) {
				this.settleHistoryReply(message.messageId)
				reject(error instanceof Error ? error : new Error(String(error)))
			}
		})
	}

	/** Take the waiter for a reply, if there is one. */
	private settleHistoryReply(messageId: string) {
		const waiter = this.historyReplies.get(messageId)
		if (!waiter) return undefined
		this.historyReplies.delete(messageId)
		if (waiter.timer) clearTimeout(waiter.timer)
		return waiter
	}

	/** The session ended: nothing it asked is answered any more. */
	private rejectHistoryReplies(reason: string): void {
		for (const messageId of [...this.historyReplies.keys()]) {
			this.settleHistoryReply(messageId)?.reject(new SyncError(reason, { code: 'SESSION_ENDED' }))
		}
	}

	/**
	 * The server history this device follows, and what it sent back when that was last
	 * replaced. Null when the server declares no history epoch.
	 */
	getHistoryEpoch(): HistoryEpochRecord | null {
		return this.historyEpoch
	}

	/**
	 * The server refused this session's node id (`NODE_ID_CLAIMED`). What happens to the
	 * node's unsynced writes depends on whether this database was ever accepted as it:
	 *
	 * - Never accepted (RT-21: the claim's token was lost before the device saw it, or
	 *   another device took the id first): no principal ever received these writes under
	 *   this node, so the never-sent ones are re-authored under a fresh node id and
	 *   uploaded. An operation flagged sent is never re-authored (RT-38): it may already
	 *   be stored, and a copy under a new id would store the change twice.
	 * - Accepted before (RT-38: another user signed in on a database shared between
	 *   users): the node belongs to the principal that used it, so its unsynced writes
	 *   are held for that principal, never re-authored or uploaded under another one. The
	 *   device moves to a node the signed-in principal may own (a held node not yet tried
	 *   in this refusal cycle, typically that user's own earlier node) or to a fresh one.
	 * - An adopted node (RT-40) is held; the store's own node is left as it is.
	 */
	private async rotateNodeIdentity(): Promise<void> {
		const refused = this.currentNodeId()
		const storeNode = this.store.getNodeId()
		this.returnAllInFlightUploads()
		try {
			// The server says the node is not the signed-in user's (RT-50): a guessed
			// binding was wrong, and an unbound node is never tried for them again.
			const principal = this.sessionPrincipal
			// The binding as it was when the session started: the refusal clears an
			// app-assigned one below.
			const before =
				refused !== storeNode
					? (await this.syncState?.listLocalNodes?.())?.find((entry) => entry.nodeId === refused)
					: undefined
			if (typeof principal === 'string') {
				await this.syncState?.recordLocalNodeRefusedFor?.(refused, principal)
			}
			if (refused !== storeNode) {
				if (before && (await this.reauthorRefusedAdoption(refused, before))) return
				const node = (await this.syncState?.listLocalNodes?.())?.find(
					(entry) => entry.nodeId === refused,
				)
				// An unbound node (learning its owner) is not held for good: another user's
				// session may still be accepted for it.
				const unbound = node !== undefined && (node.principal ?? null) === null
				await this.syncState?.markLocalNodeRefused?.(refused, !unbound)
				this.heldNodeIds.add(refused)
				this.endAdoption()
				this.emitter?.emit({ type: 'sync:local-node', nodeId: refused, action: 'adoption-refused' })
				return
			}
			const rotate = this.store.rotateNodeId?.bind(this.store)
			if (!rotate) {
				this.emitter?.emit({ type: 'sync:suspended', reason: 'node-id-claimed' })
				return
			}
			if (await this.wasNodeAccepted(refused)) {
				await this.holdNodeAndSwitch(refused, rotate)
			} else {
				await this.reauthorUnsentAndRotate(refused, rotate)
			}
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Node id rotation failed',
				code: 'NODE_ROTATION_FAILED',
			})
		}
	}

	/**
	 * The server refused an adopted node that belongs to the signed-in user (the app
	 * assigned its held writes, or it was created for them) but that no claims-aware
	 * server ever accepted: typically a beta.12 node whose history the server recorded no
	 * owner for, and whose id is not this device's verified id, so no handover applies.
	 * Holding it would hold the user's own writes forever. Like the store's own node
	 * (RT-21), its never-sent writes are re-authored under a fresh node of the user's,
	 * which a later session adopts and uploads; what a beta.12 server acknowledged under
	 * the node is not re-authored (it is stored there already).
	 *
	 * @returns Whether the node's writes were re-authored (false: the caller holds it)
	 */
	private async reauthorRefusedAdoption(refused: string, node: LocalNodeInfo): Promise<boolean> {
		const reauthor = this.store.reauthorLocalNode?.bind(this.store)
		const principal = this.sessionPrincipal
		if (!reauthor || typeof principal !== 'string') return false
		if ((node.principal ?? null) !== principal || node.held) return false
		// Only the user's own writes by an explicit decision: the app assigned them, or the
		// node was created for this user. A binding confirmed by a server is an accepted
		// node, which is held instead (RT-38).
		if (node.binding !== 'app' && node.binding !== 'fresh') return false
		if (node.accepted || (await this.wasNodeAccepted(refused))) return false
		await this.syncState?.markLocalNodeRefused?.(refused, false)
		this.endAdoption()
		if (this.store.reauthorIntoOwnNode && this.syncState?.retireLocalNode) {
			// Which of its writes the server holds is asked by id at the next handshake of the
			// store's own node (repairRetiredNode): its server version-vector entry cannot say,
			// since the node may be shared with another user's database (a beta.12 shared
			// browser), and trusting it would count writes the server never got as stored.
			await this.syncState.retireLocalNode(refused, principal, node.binding)
		} else {
			await this.rotateUnsent(refused, (ids) => reauthor(refused, ids, principal))
		}
		this.emitter?.emit({ type: 'sync:local-node', nodeId: refused, action: 'adoption-refused' })
		return true
	}

	/** RT-38: hold a refused, previously accepted node's writes and move to another node. */
	private async holdNodeAndSwitch(
		refused: string,
		rotate: (ids: string[]) => Promise<RotationResult>,
	): Promise<void> {
		await this.syncState?.markLocalNodeRefused?.(refused, true)
		const held = await this.countUnsyncedOfNode(refused)
		this.emitter?.emit({
			type: 'sync:local-node',
			nodeId: refused,
			action: 'held',
			operationCount: held.count,
		})
		let target: string | null = null
		const switchTo = this.store.switchNodeId?.bind(this.store)
		if (switchTo && this.syncState?.listLocalNodes) {
			// A held node refused before the last accepted handshake was not tried in this
			// refusal cycle: it may be the signed-in principal's own node.
			const cycle = (await this.syncState.loadAcceptedCycle?.()) ?? 0
			const nodes = await this.syncState.listLocalNodes()
			const candidate = nodes.find(
				(node) =>
					node.nodeId !== refused &&
					node.held &&
					!this.belongsToAnotherPrincipal(node) &&
					// An unbound node is never handed to the signed-in user (RT-50).
					!(typeof this.principal === 'string' && (node.principal ?? null) === null) &&
					(node.refusedCycle === null || node.refusedCycle < cycle),
			)
			if (candidate) {
				await switchTo(candidate.nodeId)
				target = candidate.nodeId
			}
		}
		if (target === null) target = (await rotate([])).nodeId
		await this.afterIdentityChange()
		await this.bindFreshNode()
		this.emitter?.emit({
			type: 'sync:node-id-rotated',
			previousNodeId: refused,
			nodeId: target,
			reenqueuedCount: 0,
			heldCount: held.count,
		})
	}

	/** RT-21: re-author a never-accepted node's never-sent writes under a fresh node. */
	private async reauthorUnsentAndRotate(
		refused: string,
		rotate: (ids: string[]) => Promise<RotationResult>,
	): Promise<void> {
		await this.syncState?.markLocalNodeRefused?.(refused, false)
		await this.rotateUnsent(refused, rotate)
	}

	/**
	 * Move `nodeId`'s never-sent unsynced operations to a fresh node id (re-authored, so
	 * they upload under it) and start using it. An operation flagged sent stays: it may
	 * already be stored under `nodeId` (RT-38).
	 *
	 * @returns How many unsynced operations stayed under `nodeId` (sent, unacknowledged)
	 */
	private async rotateUnsent(
		nodeId: string,
		rotate: (ids: string[]) => Promise<RotationResult>,
	): Promise<number> {
		// A database a beta.12 (or older) client synced has no acknowledged prefix yet (its
		// one-time re-upload restarts at 0 and queues its whole history), but that server
		// acknowledged the node through the persisted vector entry: operations at or below
		// it are on the server under this node, and a copy under the new node would apply
		// them twice (an increment counted twice; RT-92). They are not re-authored, and the
		// refused node's prefix moves up to that entry so they no longer count as unsynced.
		const ackedFloor = Math.max(this.ownAckedThrough, this.lastAckedServerVector.get(nodeId) ?? 0)
		// Acknowledged once, by a server that has since lost them: other devices may hold them.
		// They stay pending under `nodeId`: a later session as that node sends them as they are,
		// or, refused again, retires it (reauthorRefusedAdoption, then repairRetiredNode).
		const shared = (await this.syncState?.loadOwnSharedThrough?.(nodeId)) ?? 0
		const mayBeStored = (op: Operation): boolean =>
			this.outboundQueue.wasSent(op.id) ||
			(op.sequenceNumber > ackedFloor && op.sequenceNumber <= shared)
		const unsent = this.outboundQueue
			.getAll()
			.filter((op) => op.nodeId === nodeId && !mayBeStored(op))
		const queuedIds = unsent.filter((op) => op.sequenceNumber > ackedFloor).map((op) => op.id)
		const acknowledgedIds = unsent
			.filter((op) => op.sequenceNumber <= ackedFloor)
			.map((op) => op.id)
		const ids = new Set(queuedIds)
		let staying = this.outboundQueue.countMatching((op) => op.nodeId === nodeId && mayBeStored(op))
		// Own operations above the acknowledged prefix that were never read into the
		// queue (the unscanned tail) are unsynced too.
		const localSeq = this.store.getVersionVector().get(nodeId) ?? 0
		if (localSeq > ackedFloor) {
			const above = await this.store.getOperationRange(nodeId, ackedFloor + 1, localSeq)
			const candidates = above.filter(
				(op) =>
					op.nodeId === nodeId &&
					op.sequenceNumber > ackedFloor &&
					!this.isOwnOperationResolved(op) &&
					!this.outboundQueue.has(op.id),
			)
			const terminal = await this.findTerminalRejections(candidates.map((op) => op.id))
			for (const op of candidates) {
				if (terminal.has(op.id)) continue
				if (mayBeStored(op)) staying++
				else ids.add(op.id)
			}
		}
		const result = await rotate([...ids])
		await this.outboundQueue.replace([...queuedIds, ...acknowledgedIds], result.operations)
		if (result.idMapping) this.emitRewritten('node-rotation', result.idMapping)
		if (ackedFloor > this.ownAckedThrough) {
			await this.syncState?.saveOwnAckedThrough?.(nodeId, ackedFloor)
		}
		await this.afterIdentityChange()
		await this.bindFreshNode()
		this.emitter?.emit({
			type: 'sync:node-id-rotated',
			previousNodeId: nodeId,
			nodeId: result.nodeId,
			reenqueuedCount: result.operations.length,
		})
		return staying
	}

	/** A fresh node id belongs to the signed-in user, when the app says who that is (RT-42). */
	private async bindFreshNode(): Promise<void> {
		if (typeof this.principal !== 'string' || !this.store.bindPrincipal) return
		try {
			await this.store.bindPrincipal(this.principal)
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Binding the node to the user failed',
				code: 'NODE_REGISTRY_FAILED',
			})
		}
	}

	/** The store moved to another node id: the next session starts from it. */
	private async afterIdentityChange(): Promise<void> {
		this.nodeToken = null
		this.nodeTokenNodeId = null
		this.sessionNodeId = this.store.getNodeId()
		// The new node id has its own acknowledged prefix.
		await this.withOwnTracking(async () => {
			this.ownTrackingNodeId = null
			await this.loadOwnTrackingLocked()
		})
		await this.refreshPendingCount()
	}

	/** Whether a handshake as `nodeId` was ever accepted on this database. */
	private async wasNodeAccepted(nodeId: string): Promise<boolean> {
		if (this.memoryAcceptedNodes.has(nodeId)) return true
		if (!this.syncState?.listLocalNodes) return false
		const nodes = await this.syncState.listLocalNodes()
		return nodes.some((node) => node.nodeId === nodeId && node.accepted)
	}

	/**
	 * Brings what the server has not seen to the time it was really made at, now that the
	 * handshake told how wrong this device's clock was. Before anything is uploaded: an
	 * operation the server stores keeps its stamp for good.
	 *
	 * @param serverTime - The server's time in the handshake response
	 * @param acceptsThrough - The latest stamp the server accepts
	 * @param held - What the server holds, by node
	 * @throws {SyncError} `CLOCK_REBASE_FAILED` when the store could not do it. The session ends
	 *   and is tried again: going on would send changes under the wrong time.
	 */
	private async rebaseQueuedOperations(
		serverTime: number,
		acceptsThrough: number,
		held: VersionVector,
	): Promise<void> {
		this.waitsUntil = null
		// Optional store capability — hand-rolled SyncStore implementations
		// without it silently keep the old (blocked-until-time-catches-up) behavior.
		const rebase = this.store.rebaseUnsyncedOperations?.bind(this.store)
		if (!rebase || this.serverClockBehind) return

		// An operation that reached the wire may already be stored on the server with its ack
		// lost, and re-stamping it would upload the same change twice under two ids (W3 step
		// 4), unless it is stamped beyond what the server accepts even now: then it was refused.
		const queued = this.outboundQueue.getAll()
		const sent = new Set(
			queued.filter((op) => this.outboundQueue.wasSent(op.id)).map((op) => op.id),
		)
		const ownNode = this.currentNodeId()
		const unsent = queued.filter(
			(op) => op.nodeId === ownNode && (!sent.has(op.id) || op.timestamp.wallTime > acceptsThrough),
		)
		const newest = unsent.reduce(
			(latest, op) => Math.max(latest, op.timestamp.wallTime),
			this.store.getClockWallTime?.() ?? Number.NEGATIVE_INFINITY,
		)

		try {
			const result = await rebase(
				unsent.map((op) => op.id),
				// The server's time now, not when it wrote its answer.
				Date.now() + (this.currentClockSkew() ?? 0),
				{ serverVector: held, sentOpIds: sent, acceptsThroughMs: acceptsThrough },
			)
			if (typeof result.waitsForStamp === 'number') {
				this.waitsUntil = result.waitsForStamp - SERVER_FUTURE_TOLERANCE_MS
			}
			if (result.rebasedCount === 0) return
			// The store re-stamps more than is queued here (operations not read from the log yet,
			// or of another person on this device): only what was queued is queued again.
			const byNewId = new Map(result.operations.map((op) => [op.id, op]))
			const replacements = new Map<string, Operation>()
			for (const [oldId, newId] of Object.entries(result.idMapping)) {
				const op = byNewId.get(newId)
				if (op) replacements.set(oldId, op)
			}
			this.rebasedOperations = replacements
			await this.withOwnTracking(async () => {
				const stale = this.outboundQueue.getAll().filter((op) => replacements.has(op.id))
				await this.outboundQueue.replace(
					stale.map((op) => op.id),
					stale.flatMap((op) => replacements.get(op.id) ?? []),
				)
				// The rewritten ops keep their sequence numbers but get new ids.
				for (const ids of this.ownUnresolved.values()) {
					for (const id of [...ids]) {
						const next = replacements.get(id)
						if (next && ids.delete(id)) ids.add(next.id)
					}
				}
			})
			this.emitRewritten('clock-rebase', result.idMapping)
			this.emitter?.emit({
				type: 'sync:clock-rebase',
				rebasedCount: result.rebasedCount,
				maxSkewMs: newest - serverTime,
			})
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'Timestamp rebase failed'
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: reason,
				code: 'CLOCK_REBASE_FAILED',
			})
			throw new SyncError(`The time of unsent changes could not be corrected: ${reason}`, {
				code: 'CLOCK_REBASE_FAILED',
				fix: 'Sync tries again by itself and nothing was sent. If it goes on, the local database refuses writes: check the free space of the device.',
			})
		}
	}

	/**
	 * Upload this device's unsynced operations as the handshake delta. The delta is the
	 * outbound queue itself (rebuilt from the op log above the acknowledged prefix), sent
	 * as tracked batches: nothing leaves the queue until the server acknowledges the batch
	 * that carried it (SYNC-4).
	 */
	private async sendDelta(): Promise<void> {
		const epoch = this.sessionEpoch
		const strict = this.config.strictHandshake === true
		const entries: InFlightUpload[] = []
		for (let entry = this.takeUpload(); entry; entry = this.takeUpload()) {
			entries.push(entry)
		}

		if (entries.length === 0) {
			const messageId = generateMessageId()
			if (strict) {
				this.pendingDeltaBatchAcks.add(messageId)
			}
			const emptyBatch: SyncMessage = {
				type: 'operation-batch',
				messageId,
				operations: [],
				isFinal: true,
				batchIndex: 0,
				totalBatches: 1,
			}
			this.transport.send(emptyBatch)
			if (!strict) {
				this.deltaSendComplete = true
				void this.checkDeltaComplete()
			}
			return
		}

		const totalBatches = entries.length
		this.initialSyncTotalBatches = Math.max(this.initialSyncTotalBatches, totalBatches)
		// One durability barrier for the whole delta (RT-35), not one per batch: flag every
		// batch sent first (flagging writes, which would dirty the store again between
		// batches), then make it all durable. sendUpload re-checks both, as no-ops; a
		// failure here surfaces there, per batch, and postpones that batch.
		try {
			for (const entry of entries) await this.markSent(entry)
			await this.awaitUploadDurability()
		} catch {
			// Reported by sendUpload, which retries the barrier before each batch.
		}
		for (const [i, entry] of entries.entries()) {
			if (this.sessionEpoch !== epoch) {
				// The session ended mid-delta: the rest goes back to the queue.
				if (this.inFlightUploads.get(entry.batch.batchId) === entry) this.returnUpload(entry)
				continue
			}
			const cursor = createDeltaCursorFromBatch(entry.batch.operations, i)
			await this.sendUpload(entry, {
				isFinal: i === totalBatches - 1,
				batchIndex: i,
				totalBatches,
				...(cursor ? { cursor: encodeDeltaCursor(cursor) } : {}),
				beforeSend: (messageId) => {
					if (strict) this.pendingDeltaBatchAcks.add(messageId)
				},
			})
		}

		if (!strict && this.sessionEpoch === epoch) {
			this.deltaSendComplete = true
			void this.checkDeltaComplete()
		}
	}

	private markDeltaSendCompleteIfReady(): void {
		if (this.config.strictHandshake && this.pendingDeltaBatchAcks.size > 0) {
			return
		}
		this.deltaSendComplete = true
		void this.checkDeltaComplete()
	}

	/** Take the next batch from the queue and track it until it is resolved. */
	private takeUpload(): InFlightUpload | null {
		const batch = this.outboundQueue.takeBatch(this.batchSize, this.isSessionOperation)
		if (!batch) return null
		const entry: InFlightUpload = {
			batch,
			messageId: null,
			epoch: this.sessionEpoch,
			retryBackoff: false,
		}
		this.inFlightUploads.set(batch.batchId, entry)
		return entry
	}

	/** Whether a taken batch still belongs to the live session (SYNC-10). */
	private isUploadCurrent(entry: InFlightUpload): boolean {
		return (
			this.inFlightUploads.get(entry.batch.batchId) === entry &&
			entry.epoch === this.sessionEpoch &&
			(this.state === 'syncing' || this.state === 'streaming')
		)
	}

	/** Flag a taken batch as sent to the server whose history this device follows now. */
	private markSent(entry: InFlightUpload): Promise<void> {
		return this.outboundQueue.markSent(entry.batch.batchId, this.historyEpoch?.epoch)
	}

	/** Return one taken batch to the queue and forget its tracking. */
	private returnUpload(entry: InFlightUpload): void {
		this.outboundQueue.returnBatch(entry.batch.batchId)
		this.inFlightUploads.delete(entry.batch.batchId)
		if (entry.messageId) this.uploadByMessageId.delete(entry.messageId)
		if (this.inFlightUploads.size === 0) this.clearOutboundAckTimer()
	}

	/** Return every taken batch to the queue (the session ended; nothing was resolved). */
	private returnAllInFlightUploads(): void {
		for (const entry of [...this.inFlightUploads.values()]) {
			this.outboundQueue.returnBatch(entry.batch.batchId)
		}
		this.inFlightUploads.clear()
		this.uploadByMessageId.clear()
		this.clearOutboundAckTimer()
	}

	/**
	 * The oldest batch taken from the queue and not yet resolved; null when nothing is in
	 * flight. Unused by the engine itself: tests read it through a cast
	 * (`kora/tests/repro/SYNC-10.test.ts`).
	 */
	private get currentBatch(): OutboundBatch | null {
		const first = this.inFlightUploads.values().next()
		return first.done ? null : first.value.batch
	}

	private inFlightUploadCount(): number {
		let count = 0
		for (const entry of this.inFlightUploads.values()) count += entry.batch.operations.length
		return count
	}

	/**
	 * Prepare, encrypt and send one taken batch, then register its message id so the ack
	 * that names it resolves exactly this batch. Every await is followed by a check that
	 * the batch still belongs to the live session; a send that throws returns the batch
	 * to the queue instead of rejecting unhandled (SYNC-10).
	 *
	 * @returns The wire message id, or null when the batch was not sent.
	 */
	private async sendUpload(
		entry: InFlightUpload,
		frame: {
			isFinal: boolean
			batchIndex: number
			totalBatches?: number
			cursor?: string
			beforeSend?: (messageId: string) => void
		},
	): Promise<string | null> {
		// The server acknowledges a batch as "processed through sequence n", in the order
		// it processes them; sending own operations in sequence order keeps that a prefix.
		const operations = [...entry.batch.operations].sort(compareForUpload)
		const preparer = this.outboundPreparer
		if (preparer) {
			// Let the app send what the server needs BEFORE these operations (blob bytes,
			// so the server sees proof of possession before the reference, RT-11).
			try {
				await preparer(operations)
			} catch {
				// Best effort: the server decides on the operations themselves.
			}
			if (!this.isUploadCurrent(entry)) return null
		}

		let wireOperations = operations
		if (this.encryptionConfigured()) {
			try {
				wireOperations = await this.requireEncryptor().encryptBatch(operations)
			} catch (err) {
				// Nothing was sent: return the batch so no data is lost.
				if (this.inFlightUploads.get(entry.batch.batchId) === entry) this.returnUpload(entry)
				this.emitter?.emit({
					type: 'sync:disconnected',
					reason: err instanceof Error ? err.message : 'Encryption failed',
				})
				return null
			}
			if (!this.isUploadCurrent(entry)) return null
		}

		if (!this.isUploadCurrent(entry)) return null
		// Flag the operations as sent BEFORE they reach the wire: from then on they may be
		// stored on the server even if no ack ever arrives, so a rebase or a node rotation
		// must leave them (RT-38). Then make every local write durable (RT-35): the server
		// must never hold an operation, or the device lack a sent flag, that a reload could
		// lose. The in-memory flag is set synchronously, before the first await.
		try {
			await this.markSent(entry)
			await this.awaitUploadDurability()
		} catch (error) {
			if (this.inFlightUploads.get(entry.batch.batchId) === entry) this.returnUpload(entry)
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message:
					error instanceof Error
						? `Upload postponed: local writes are not durable yet (${error.message})`
						: 'Upload postponed: local writes are not durable yet',
				code: 'UPLOAD_NOT_DURABLE',
			})
			this.scheduleOutboundRetry()
			return null
		}
		if (!this.isUploadCurrent(entry)) return null

		const messageId = generateMessageId()
		const message: SyncMessage = {
			type: 'operation-batch',
			messageId,
			operations: wireOperations.map((op) => this.serializer.encodeOperation(op)),
			isFinal: frame.isFinal,
			batchIndex: frame.batchIndex,
			...(frame.totalBatches !== undefined ? { totalBatches: frame.totalBatches } : {}),
			...(frame.cursor !== undefined ? { cursor: frame.cursor } : {}),
		}
		entry.messageId = messageId
		this.uploadByMessageId.set(messageId, entry.batch.batchId)
		frame.beforeSend?.(messageId)
		try {
			this.transport.send(message)
		} catch (error) {
			this.returnUpload(entry)
			this.pendingDeltaBatchAcks.delete(messageId)
			this.emitter?.emit({
				type: 'sync:disconnected',
				reason: error instanceof Error ? error.message : 'Send failed',
			})
			return null
		}
		this.startOutboundAckTimer()
		this.emitter?.emit({
			type: 'sync:sent',
			operations,
			batchSize: operations.length,
		})
		this.notifyStatusChange()
		return messageId
	}

	/**
	 * The durability barrier before an upload (RT-35), with a bounded number of failures
	 * (RT-49). Throws while the failures may be transient; after
	 * {@link DURABILITY_FAILURES_BEFORE_DEGRADED} consecutive failures it returns anyway
	 * (degraded mode, `localDurability: 'degraded'`, `sync:durability-degraded`) so the
	 * server keeps a durable copy. The barrier is still attempted every time: the first
	 * success leaves degraded mode (`sync:durability-restored`).
	 */
	private async awaitUploadDurability(): Promise<void> {
		if (!this.store.ensureDurable) return
		try {
			await this.store.ensureDurable()
		} catch (error) {
			this.durabilityFailures++
			if (this.durabilityDegraded) return
			if (this.durabilityFailures < DURABILITY_FAILURES_BEFORE_DEGRADED) throw error
			this.durabilityDegraded = true
			const message = error instanceof Error ? error.message : 'The local database is not durable'
			this.emitter?.emit({
				type: 'sync:durability-degraded',
				message,
				failedAttempts: this.durabilityFailures,
			})
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: `Uploading without local durability after ${this.durabilityFailures} failed attempts; the server holds the only durable copy of new writes (${message})`,
				code: 'DURABILITY_DEGRADED',
			})
			this.notifyStatusChange()
			return
		}
		this.durabilityFailures = 0
		if (this.durabilityDegraded) {
			this.durabilityDegraded = false
			this.emitter?.emit({ type: 'sync:durability-restored' })
			this.notifyStatusChange()
		}
	}

	private async handleOperationBatch(msg: OperationBatchMessage): Promise<void> {
		const isDeliveryBatch = msg.maxDeliverySequence !== undefined
		// Where this batch was received: a stop, reconnect, view change, user change or full
		// resync while it awaits (verification, decryption, the replica) makes it a stale
		// batch of a position that no longer exists. Re-checked after each await.
		const context = isDeliveryBatch ? this.deliveryContext() : null

		// Delivery-stream chain control. The server sends in-scope operations in delivery
		// order, each batch chaining base -> max. The watermark stays a sound, gap-free
		// lower bound, and a dropped batch recovers without a lost operation:
		if (isDeliveryBatch) {
			const base = msg.baseDeliverySequence ?? 0
			const max = msg.maxDeliverySequence ?? base
			if (base > this.position.watermark) {
				// A gap: an earlier batch has not arrived. Do not apply out of order and do
				// not acknowledge, so the server's reliable retransmit (or the next handshake
				// resend from the watermark) redelivers the missing batch first.
				const gapKey = `${this.position.watermark}:${base}`
				this.deliveryGapRepeatCount =
					this.lastDeliveryGapKey === gapKey ? this.deliveryGapRepeatCount + 1 : 1
				this.lastDeliveryGapKey = gapKey
				this.emitter?.emit({
					type: 'sync:delivery-gap',
					expectedBase: this.position.watermark,
					receivedBase: base,
					currentWatermark: this.position.watermark,
					messageId: msg.messageId,
					repeatCount: this.deliveryGapRepeatCount,
				})
				return
			}
			if (base < this.position.watermark && max <= this.position.watermark) {
				// Entirely below the watermark: a retransmit that crossed an ack, or a server
				// restarting the stream from 0 (it does so whenever the resolved scope differs
				// from the handshake scope). Re-acknowledge without re-applying, but still run
				// the initial-sync bookkeeping: a final batch must complete the handshake, or
				// the engine would sit in 'syncing' forever (NEW-SYNC-1).
				if (context !== null) {
					await this.commitDeliveryProgress(context, { kind: 'reack', messageId: msg.messageId })
				}
				await this.recordReceivedBatch(msg, true, true, [], [])
				return
			}
			// base === watermark continues the chain. base < watermark < max straddles it:
			// the batch is applied whole (re-applying the part below the watermark is an
			// idempotent no-op) and the watermark advances to its max, so the next chained
			// batch (base == max) is not mistaken for a gap.
			this.hasInFlightDeliveryBatch = true
			// A batch that narrows the view or removes records: the view is no longer what any
			// mark proved. Committed before anything is applied, so a crash mid-batch reads
			// as incomplete, never complete (offline-readiness design 4.1).
			if (
				Object.keys(msg.accessNarrowing ?? {}).length > 0 ||
				(msg.retractions && msg.retractions.length > 0)
			) {
				try {
					await this.clearOfflineMarks('mark-cleared')
				} catch (error) {
					this.hasInFlightDeliveryBatch = false
					throw error
				}
			}
		}

		const operations = msg.operations.map((s) => this.serializer.decodeOperation(s))

		// C3: the whole batch, its quarantine rows and its watermark in ONE storage
		// transaction when the store supports it; otherwise (or when anything in the batch
		// would stall) operation by operation, exactly as before.
		// C1.0(a): decrypt and verify the whole batch before any transaction opens.
		await this.prepareInboundBatch(operations)
		if (
			context !== null &&
			(await this.commitDeliveryProgress(context, { kind: 'check' })).status === 'stale'
		) {
			// Verification took long enough for the position to move: applying this batch now
			// would advance a watermark it does not belong to. Nothing is applied or
			// acknowledged; the server delivers it again from the new position.
			this.hasInFlightDeliveryBatch = false
			return
		}
		// A provisional key names how far a full download got. It is saved after its batch, so the
		// key from before must stop vouching for this device before the batch is applied: a crash
		// in between would leave part of the download under a key that says it is complete.
		// The same goes for any batch that narrows under another key. Should the server be back
		// at the old one by then (a deploy undone, a backup restored), it would take the device
		// to hold all of the old view, and what was hidden here would stay hidden.
		const oldKey = this.position.rulesKey ?? null
		if (
			context !== null &&
			msg.accessRulesKey &&
			msg.accessRulesKey !== oldKey &&
			((isProvisionalRulesKey(msg.accessRulesKey) && !isProvisionalRulesKey(oldKey)) ||
				(msg.accessNarrowing && oldKey !== null && oldKey !== RESTART_RULES_KEY)) &&
			(await this.commitDeliveryProgress(context, { kind: 'distrust' })).status === 'stale'
		) {
			this.hasInFlightDeliveryBatch = false
			return
		}
		// A narrowing in the middle of the stream leaves the rules as they are, and the batch has
		// no key. A server put back to before it would not know of it either.
		if (
			context !== null &&
			msg.accessNarrowing &&
			!msg.accessRulesKey &&
			oldKey !== null &&
			oldKey !== RESTART_RULES_KEY &&
			(await this.commitDeliveryProgress(context, { kind: 'withhold' })).status === 'stale'
		) {
			this.hasInFlightDeliveryBatch = false
			return
		}
		// Kept, because the context follows what is committed.
		const startedAt = context?.watermark ?? null
		const outcome =
			isDeliveryBatch && context !== null
				? await this.applyBatchIntoStaging(msg, operations, context)
				: null
		if (outcome === 'restart') {
			// The replica could not take or merge the stream: nothing was kept, the live
			// watermark is untouched, and the next session replicates directly.
			this.hasInFlightDeliveryBatch = false
			return
		}
		if (outcome !== null && !outcome.merged && this.staging !== outcome.staging) {
			// The replica was dropped in the hop between its commit and here: the batch is in
			// no database, so it counts for nothing (no watermark, no view cache, no ack).
			this.holdingEmitter?.discard()
			this.hasInFlightDeliveryBatch = false
			return
		}
		const staged = outcome?.application ?? null
		const batched = staged ?? (await this.applyBatchInOneTransaction(msg, operations, context))
		if (batched === 'stale') {
			this.hasInFlightDeliveryBatch = false
			return
		}
		const application = batched ?? (await this.applyBatchPerOperation(msg, operations, context))
		if (application.stale) {
			this.hasInFlightDeliveryBatch = false
			return
		}
		const { received, quarantined, fullyApplied, progressCommitted } = application
		if (msg.retractions && msg.retractions.length > 0) {
			await this.refreshPendingCount()
		}

		if (received.length > 0) {
			this.lastSuccessfulPull = Date.now()
			this.emitter?.emit({
				type: 'sync:received',
				operations: received,
				batchSize: received.length,
			})
		}

		// Make the outcome durable BEFORE acknowledging. For a chained delivery batch the
		// quarantine rows and the watermark advance commit in one transaction, so the
		// watermark never passes an operation that is neither applied nor quarantined.
		// Every write of the position below goes through `commitDeliveryProgress`, which
		// re-validates where the batch was received immediately before it writes.
		const advance = isDeliveryBatch && fullyApplied && msg.maxDeliverySequence !== undefined
		const lastOp = operations[operations.length - 1]
		const ack = { messageId: msg.messageId, lastSequenceNumber: lastOp ? lastOp.sequenceNumber : 0 }
		if (advance && msg.maxDeliverySequence !== undefined && context !== null) {
			this.deliveryGapRepeatCount = 0
			this.lastDeliveryGapKey = null
			const watermark = Math.max(context.watermark, msg.maxDeliverySequence)
			const movesOn = startedAt !== null && watermark > startedAt
			if (!progressCommitted) {
				const written = await this.commitDeliveryProgress(context, {
					kind: 'write',
					watermark,
					quarantined,
					...(msg.isFinal ? { completion: this.buildOfflineCompletion(msg, watermark) } : {}),
					...anchorOf(msg, watermark),
				})
				if (written.status === 'stale') {
					this.lastOfflineCompletion = null
					this.hasInFlightDeliveryBatch = false
					return
				}
			}
			const published = await this.commitDeliveryProgress(context, {
				kind: 'publish',
				watermark,
				isFinal: msg.isFinal,
				accessRulesKey: msg.accessRulesKey ?? null,
				ack,
				...anchorOf(msg, watermark),
				...(outcome?.merged ? { mergedFrom: outcome.staging } : {}),
				...(outcome && !outcome.merged ? { stagedInto: outcome.staging } : {}),
				...(msg.accessNarrowing
					? { ownSequence: this.store.getVersionVector().get(this.store.getNodeId()) ?? 0 }
					: {}),
			})
			if (published.status === 'stale') {
				// The position moved after the batch was durable: the cache records what is
				// durable, and the new position is established by whatever moved it.
				this.lastOfflineCompletion = null
				this.hasInFlightDeliveryBatch = false
				return
			}
			// The stream has no gaps, so past the watermark it stood at nothing blocks it any more.
			// The operation itself may never come again: an entry gets another id when the server
			// builds it anew.
			if (
				this.blockedFailure &&
				(movesOn || received.some((op) => op.id === this.blockedFailure?.operationId))
			) {
				const recovered = this.blockedFailure
				this.blockedFailure = null
				this.emitter?.emit({ type: 'sync:apply-recovered', failure: recovered })
				this.scheduleDeviceStatus()
			}
		} else if (!isDeliveryBatch) {
			// A legacy (version-vector) or relay batch has no watermark to move, but its
			// quarantined operations must still be recorded before the ack releases them.
			if (quarantined.length > 0) {
				await this.commitDeliveryProgress(null, { kind: 'write', watermark: null, quarantined })
			}
			// A legacy batch is always acknowledged.
			await this.commitDeliveryProgress(null, {
				kind: 'publish',
				watermark: null,
				isFinal: msg.isFinal,
				ack,
			})
		}
		this.hasInFlightDeliveryBatch = false

		const streaming = this.state === 'streaming'
		await this.recordReceivedBatch(msg, isDeliveryBatch, fullyApplied, received, operations)
		// A streaming device is caught up again at the end of every fully applied final
		// batch, so it settles the provisional effects of remote deletes (RT-69) there too,
		// exactly as at a catch-up. A server copy that confirms an effect is stored with
		// its delete and arrives with it; an effect no copy confirms (a protocol-1 server,
		// beta.12 and older, derives no cascades, RT-93; a delete this server derived
		// nothing for, RT-94) was otherwise kept until the next reconnect, while every
		// device that received the same delete during a catch-up dropped it.
		if (streaming && msg.isFinal && (!isDeliveryBatch || fullyApplied)) {
			await this.settleAfterCatchUp({ provisionalOnly: true })
		}
		this.notifyStatusChange()
	}

	/**
	 * First-visit parity S3: apply a delivery batch of a large initial stream into the
	 * scratch replica, and on the final batch merge the replica into the live database in
	 * one controlled pass (`docs/design/first-visit-parity.md` 6).
	 *
	 * The batch goes through `applyBatchInOneTransaction` unchanged, aimed at the replica's
	 * store and sync state, so decryption, verification, transforms, quarantine and the
	 * chained watermark behave exactly as on the live database. Nothing of the stream is
	 * in the live database, and its durable watermark has not moved, until the merge: a
	 * crash, a reload or a failed merge leaves the live database where it was and the next
	 * session replicates again from its watermark (decision D10). Acknowledging staged
	 * batches is safe for the same reason: the server's acknowledgment is flow control for
	 * the session, and a resume always starts from the watermark the handshake carries.
	 *
	 * @returns The application (progress committed in the replica or, after the final
	 * batch, in the live database); null when this batch is not staged (apply it directly);
	 * `'restart'` when the replica was dropped and the stream is replicated again.
	 */
	private async applyBatchIntoStaging(
		msg: OperationBatchMessage,
		operations: Operation[],
		context: DeliveryContext,
	): Promise<StagedBatchOutcome | null | 'restart'> {
		const max = msg.maxDeliverySequence
		if (max === undefined) return null
		const narrows =
			Object.keys(msg.accessNarrowing ?? {}).length > 0 ||
			(msg.retractions !== undefined && msg.retractions.length > 0)
		if (this.staging === null) {
			if (!(await this.beginStaging(msg, narrows))) {
				// The engine stopped, moved to another session or changed the view while the
				// replica opened: this batch belongs to a position that is over, so it is not
				// applied at all.
				return this.deliveryContextChanged(context) ? 'restart' : null
			}
			// This batch opened the replica: the position it was received at now includes it.
			context.staging = this.staging
		}
		const staging = this.staging
		if (staging === null) return null
		// Every await below can run while the replica is dropped (stop, reconnect, a query
		// subset registration, an expired credential, a server rollback). A dropped replica's
		// batch is never counted: the watermark, the view cache and the acknowledgment would
		// vouch for data that is in no database, and the next handshake would not ask for it.
		const current = (): boolean => !this.deliveryContextChanged(context)
		if (narrows) {
			// A scratch replica carries plain operations only. What is staged so far is a clean
			// prefix of the stream (it equals applying those batches directly), so it is merged
			// and this batch, which narrows the view or retracts records, is applied directly on
			// top of it, exactly as before staging existed.
			const merged = await this.mergeStagedPrefix(context)
			if (!merged) return 'restart'
			context.staging = null
			return null
		}
		let result: DeliveryBatchApplication | 'stale' | null
		// Held even if the replica is dropped under it: those events describe the replica.
		this.stagedBatchesInFlight++
		try {
			if (operations.length === 0) {
				try {
					const written = await this.commitDeliveryProgress(context, {
						kind: 'write',
						watermark: Math.max(context.watermark, max),
						quarantined: [],
						syncState: staging.replica.syncState,
						signature: staging.signature,
					})
					result =
						written.status === 'stale'
							? 'stale'
							: {
									received: [],
									quarantined: [],
									fullyApplied: true,
									progressCommitted: true,
								}
				} catch {
					result = null
				}
			} else {
				result = await this.applyBatchInOneTransaction(msg, operations, context, staging.replica)
			}
		} finally {
			this.stagedBatchesInFlight--
		}
		// (A position that moved after the batch was applied is caught by the size check below,
		// by the merge, or by the handler's publish, each of which re-validates the context.)
		if (result === 'stale') return this.abandonDroppedBatch(staging)
		if (result === null) {
			// The replica rolled this batch back (a retriable failure, or the replica itself is
			// unwell): its watermark is still the batch's base. Merge that prefix, then apply the
			// batch directly, where a stall is reported and retried as it always was.
			const merged = await this.mergeStagedPrefix(context)
			if (!merged) return 'restart'
			context.staging = null
			return null
		}
		staging.watermark = Math.max(staging.watermark, max)
		staging.operations += operations.length
		if (!msg.isFinal) {
			const tooLarge = await this.replicaTooLarge(staging)
			if (!current()) return this.abandonDroppedBatch(staging)
			if (tooLarge) {
				// Memory is the replica's cost: merge what is staged (this batch included) and
				// continue directly. The batch is applied and its progress written by the merge.
				const merged = await this.mergeStagedPrefix(context)
				return merged ? { application: result, staging, merged: true } : 'restart'
			}
			return { application: result, staging, merged: false }
		}
		const mergedResult = await this.mergeStaging(msg, result, staging, context)
		return mergedResult === 'restart'
			? 'restart'
			: { application: mergedResult, staging, merged: true }
	}

	/** The position a delivery batch is received at. */
	private deliveryContext(): DeliveryContext {
		return {
			epoch: this.sessionEpoch,
			connection: this.connectionGeneration,
			signature: this.deliverySignature(),
			principal: this.principal,
			staging: this.staging,
			watermark: this.position.watermark,
			generation: this.deliveryGeneration,
			accessRulesKey: this.position.rulesKey ?? null,
		}
	}

	/**
	 * Synchronous form of the `check` change, for the places that mutate the live database
	 * (narrowing, a retraction, an operation) and must not await between the check and the call.
	 */
	private positionMoved(context: DeliveryContext | null): boolean {
		return context !== null && this.deliveryContextChanged(context)
	}

	/**
	 * Whether the position a batch was received at is gone: the session ended (stop,
	 * reconnect), the view changed (query subset, scope), the signed-in user changed, the
	 * replica it belonged to was dropped, the access rules were re-keyed, or the watermark was
	 * reset (full resync, rollback). `mergedFrom` names the replica whose merge this call
	 * follows: the engine has then legitimately left staging.
	 */
	private deliveryContextChanged(context: DeliveryContext, mergedFrom?: ActiveStaging): boolean {
		return (
			this.sessionEpoch !== context.epoch ||
			this.connectionGeneration !== context.connection ||
			this.deliverySignature() !== context.signature ||
			this.principal !== context.principal ||
			(mergedFrom !== undefined
				? this.staging !== null || context.staging !== mergedFrom
				: this.staging !== context.staging) ||
			this.position.watermark !== context.watermark ||
			this.deliveryGeneration !== context.generation ||
			(this.position.rulesKey ?? null) !== context.accessRulesKey
		)
	}

	/**
	 * The batch was applied into a replica whose position moved before the batch was counted:
	 * it counts for nothing. What it announced is discarded with the replica when the replica
	 * itself is gone (the stream is delivered again); a replica that is still alive (only the
	 * session moved) keeps the held events of its earlier batches.
	 */
	private abandonDroppedBatch(staging: ActiveStaging): 'restart' {
		if (this.staging !== staging) this.holdingEmitter?.discard()
		return 'restart'
	}

	/** Open the scratch replica for a fresh, large, plain initial stream; false when it is not worth it. */
	private async beginStaging(msg: OperationBatchMessage, narrows: boolean): Promise<boolean> {
		const option = this.config.bulkReplication
		if (option === false || this.stagingDisabled || narrows || msg.isFinal) return false
		if (this.state !== 'syncing') return false
		// A full download that comes in pages is already kept page by page, and the stream after it
		// goes on top of what the pages stored. A replica would hold it all until the end instead.
		if (
			isProvisionalRulesKey(msg.accessRulesKey) ||
			isProvisionalRulesKey(this.position.rulesKey)
		) {
			return false
		}
		// Only the whole of a view's stream, from its start: a resumed stream is applied
		// directly, as its earlier part already is.
		if ((msg.baseDeliverySequence ?? 0) !== 0 || this.position.watermark !== 0) return false
		const minOperations =
			typeof option === 'object' && option.minOperations !== undefined
				? option.minOperations
				: DEFAULT_BULK_REPLICATION_MIN_OPERATIONS
		const maxOperations =
			typeof option === 'object' && option.maxOperations !== undefined
				? option.maxOperations
				: DEFAULT_BULK_REPLICATION_MAX_OPERATIONS
		const frontier = this.serverFrontier ?? 0
		if (frontier < minOperations) return false
		if (frontier > maxOperations) return false
		if (
			!this.store.beginBulkReplication ||
			!this.syncState?.saveQuarantine ||
			!this.syncState.saveDeliveryWatermark ||
			this.blockedFailure !== null
		) {
			return false
		}
		let replica: BulkReplication | null
		const epoch = this.sessionEpoch
		const generation = this.connectionGeneration
		const openedFor = this.deliverySignature()
		const openedAt = this.position.watermark
		const openedGeneration = this.deliveryGeneration
		try {
			replica = await this.store.beginBulkReplication({ explicit: option !== undefined })
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: '',
				message: `Opening the staging replica failed; applying the stream directly: ${
					error instanceof Error ? error.message : String(error)
				}`,
				code: 'STAGING_UNAVAILABLE',
			})
			return false
		}
		if (replica === null) return false
		if (
			this.sessionEpoch !== epoch ||
			this.connectionGeneration !== generation ||
			this.destroyed ||
			this.state !== 'syncing' ||
			this.staging !== null ||
			this.deliverySignature() !== openedFor ||
			this.position.watermark !== openedAt ||
			this.deliveryGeneration !== openedGeneration
		) {
			// stop() (or a reconnect) ran while the replica opened: dropStaging found nothing to
			// drop then, so this replica would run on with no owner. Close it here.
			await replica.discard().catch(() => {
				// A scratch database that will not close goes away with its worker or page.
			})
			return false
		}
		const signature = this.deliverySignature()
		this.staging = {
			replica,
			signature,
			liveWatermark: this.position.watermark,
			watermark: this.position.watermark,
			operations: 0,
			rulesKey: null,
			principal: this.sessionPrincipal,
		}
		this.emitter?.emit({
			type: 'sync:staging-started',
			signature,
			serverFrontier: this.serverFrontier,
		})
		return true
	}

	/**
	 * The final batch is staged: merge the replica into the live database. The merge writes
	 * the view's watermark and completion mark in its last transaction, so the live
	 * database either shows the whole stream with its mark or nothing the mark vouches for.
	 * The access-rules key and the acknowledgment follow through `commitDeliveryProgress`
	 * (publish), which re-validates the position after everything awaited here.
	 */
	private async mergeStaging(
		msg: OperationBatchMessage,
		result: DeliveryBatchApplication,
		staging: ActiveStaging,
		context: DeliveryContext,
	): Promise<DeliveryBatchApplication | 'restart'> {
		const completion = this.buildOfflineCompletion(msg, staging.watermark)
		const merged = await this.mergeAndSettle(context, staging, completion)
		if (merged === null) return 'restart'
		await this.replayQuarantineAfterMerge(merged)
		return result
	}

	/**
	 * Merge the replica through the single writer and settle what the merge decided: a
	 * superseded or unmergeable replica restarts the stream (null); a merged one releases the
	 * events its stream held. Nothing here moves the in-memory position or the view cache of
	 * the current view: the cache entry of the replica's own signature is recorded by the
	 * writer, and the position is published (and the batch acknowledged) by the caller's
	 * `publish`, which re-validates the context after the awaits below.
	 */
	private async mergeAndSettle(
		context: DeliveryContext,
		staging: ActiveStaging,
		completion: OfflineCompletion | undefined,
		prefix = false,
	): Promise<Extract<BulkReplicationMergeResult, { kind: 'merged' }> | null> {
		const written = await this.commitDeliveryProgress(context, {
			kind: 'merge',
			staging,
			prefix,
			...(completion ? { completion } : {}),
		})
		// A stale change returns no merge outcome, so this also covers it.
		if (written.merge === undefined) {
			// The position moved before the merge started: nothing was merged. Events the batch
			// announced after a dropped replica discarded its held ones (the transaction's effects
			// run after its commit) describe data that never reached the live database.
			this.lastOfflineCompletion = null
			this.abandonDroppedBatch(staging)
			return null
		}
		const outcome = written.merge
		if (written.superseded) {
			// The view changed (or the engine stopped) while the merge ran: the replica was
			// dropped under it, and the stream's position is not this session's any more.
			this.lastOfflineCompletion = null
			this.holdingEmitter?.discard()
			if (outcome.kind === 'merged') this.emitMerged(outcome)
			return null
		}
		if (outcome.kind === 'unmergeable') {
			this.lastOfflineCompletion = null
			this.restoreLivePosition(staging)
			this.holdingEmitter?.discard()
			this.emitter?.emit({ type: 'sync:staging-discarded', reason: outcome.reason })
			// A store that is closing is not a stream that cannot be merged: no reconnect, and
			// staging stays available for the next session.
			if (!outcome.cancelled) this.restartWithoutStaging(written.thrown === true)
			return null
		}
		// Committed: the stream's delivery events are the listeners' to see now.
		this.stagingFailures = 0
		this.emitMerged(outcome, await this.holdingEmitter?.release())
		return outcome
	}

	/** After an unmergeable replica the in-memory position goes back to the durable one. */
	private restoreLivePosition(staging: ActiveStaging): void {
		this.position.moveTo(staging.liveWatermark)
	}

	/**
	 * Operations the replica quarantined (an encrypted operation sealed under a key this
	 * device did not hold, an unknown collection) are live now. What the direct path would
	 * have recovered in this session, for example after a key refresh during the stream,
	 * must recover here too, so the quarantine is replayed once after the merge.
	 */
	private async replayQuarantineAfterMerge(
		outcome: Extract<BulkReplicationMergeResult, { kind: 'merged' }>,
	): Promise<void> {
		if (outcome.quarantined <= 0) return
		try {
			await this.replayQuarantine()
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: '',
				message: `Replaying the quarantine after the staging merge failed; it is retried at the next trigger: ${
					error instanceof Error ? error.message : String(error)
				}`,
				code: 'STAGING_QUARANTINE_REPLAY_FAILED',
			})
		}
	}

	/** Whether the in-memory replica has grown past `bulkReplication.maxBytes`. */
	private async replicaTooLarge(staging: ActiveStaging): Promise<boolean> {
		const option = this.config.bulkReplication
		// A server that does not announce its frontier cannot be checked up front, so the
		// operation cap also applies to what the replica actually holds.
		const maxOperations =
			typeof option === 'object' && option.maxOperations !== undefined
				? option.maxOperations
				: DEFAULT_BULK_REPLICATION_MAX_OPERATIONS
		if (staging.operations > maxOperations) return true
		if (!staging.replica.sizeBytes) return false
		const limit =
			typeof option === 'object' && option.maxBytes !== undefined
				? option.maxBytes
				: DEFAULT_BULK_REPLICATION_MAX_BYTES
		try {
			return (await staging.replica.sizeBytes()) > limit
		} catch {
			return false
		}
	}

	/** Report a merged replica (events carry the counts of the merge). */
	private emitMerged(
		outcome: Extract<BulkReplicationMergeResult, { kind: 'merged' }>,
		held?: { summarized: number; dropped: number },
	): void {
		this.emitter?.emit({
			type: 'sync:staging-merged',
			operations: outcome.operations,
			records: outcome.records,
			contestedRecords: outcome.contestedRecords,
			replayedOperations: outcome.replayedOperations,
			quarantined: outcome.quarantined,
			durationMs: outcome.durationMs,
			...(outcome.sequenceConflicts ? { sequenceConflicts: outcome.sequenceConflicts } : {}),
			...(outcome.eventsDropped
				? {
						eventsDropped: outcome.eventsDropped,
						...(outcome.eventCounts ? { eventCounts: outcome.eventCounts } : {}),
					}
				: {}),
			...(outcome.listenerErrors ? { listenerErrors: outcome.listenerErrors } : {}),
			...(held && (held.summarized > 0 || held.dropped > 0)
				? { heldEvents: { summarized: held.summarized, dropped: held.dropped } }
				: {}),
		})
	}

	/**
	 * Merge the staged prefix of the stream (everything up to the replica's watermark) into
	 * the live database, writing that watermark with it, and leave staging: the next batch
	 * chains from it and is applied directly. False when the prefix cannot be merged; the
	 * replica is then dropped and the stream restarts from the live watermark.
	 */
	private async mergeStagedPrefix(context: DeliveryContext): Promise<boolean> {
		const staging = this.staging
		if (staging === null) return false
		const merged = await this.mergeAndSettle(context, staging, undefined, true)
		if (merged === null) return false
		// The batch that follows is applied directly: the position it was received at no longer
		// includes a replica, and the in-memory watermark already is the merged prefix.
		await this.replayQuarantineAfterMerge(merged)
		return true
	}

	/**
	 * Drop the scratch replica, if any, and put the in-memory delivery position back on the
	 * durable one. The state change is synchronous, so the places that read or persist the
	 * watermark can call it first; the returned promise settles when a merge in flight has
	 * stopped (await it where nothing may commit afterwards).
	 */
	private dropStaging(reason: string): Promise<void> {
		// Even with no replica to drop: a replica or batch still opening must notice that the
		// position it began at was dropped.
		this.deliveryGeneration++
		const staging = this.staging
		if (staging === null) return Promise.resolve()
		this.staging = null
		this.position.moveTo(staging.liveWatermark)
		this.holdingEmitter?.discard()
		this.emitter?.emit({ type: 'sync:staging-discarded', reason })
		// A merge in flight is cancelled and awaited by the replica; callers that must not
		// return while a chunk could still commit (stop, sign-out) await this.
		return staging.replica.discard().catch(() => {
			// A scratch database that will not close goes away with its worker or page.
		})
	}

	/**
	 * After a dropped replica the stream restarts from the live watermark. A replica that was
	 * unmergeable for a structural reason (the stream retracts a record this device wrote, an
	 * authority changed) would be unmergeable again, so the restart applies directly. A merge
	 * that merely threw (a busy database, a full disk) may be transient: the first such
	 * failure retries staging, the second applies directly. A merge that succeeds forgets
	 * the failures.
	 */
	private restartWithoutStaging(transient = false): void {
		this.stagingFailures = transient ? this.stagingFailures + 1 : STAGING_FAILURE_LIMIT
		this.stagingDisabled = this.stagingFailures >= STAGING_FAILURE_LIMIT
		queueMicrotask(() => {
			void this.reconnect().catch(() => {
				// A failed reconnect is reported and retried by the engine's own reconnect policy.
			})
		})
	}

	/**
	 * Apply a batch operation by operation (one storage transaction each): narrowing at
	 * the batch start, then retractions and operations in stream order (#54). The
	 * quarantine rows and the watermark are committed afterwards by the caller.
	 */
	private async applyBatchPerOperation(
		msg: OperationBatchMessage,
		operations: Operation[],
		context: DeliveryContext | null,
	): Promise<DeliveryBatchApplication> {
		const isDeliveryBatch = msg.maxDeliverySequence !== undefined
		// Every mutation of the live database below (the unit key, narrowing, a retraction, an
		// operation) is preceded by this synchronous check, with nothing awaited between the
		// check and the call that mutates: a stale batch must not hide or apply anything.
		const moved = (): boolean => this.positionMoved(context)
		const stale = (): DeliveryBatchApplication => ({
			received: [],
			quarantined: [],
			fullyApplied: false,
			progressCommitted: false,
			stale: true,
		})
		const deliverySequence = isDeliveryBatch ? (msg.maxDeliverySequence ?? null) : null
		// Applied one transaction at a time: a crash leaves it partly applied, with the
		// watermark still at its base (offline-readiness design 4.1, delivery unit).
		if (isDeliveryBatch) {
			if (moved()) return stale()
			await this.ensureOfflineUnit(msg)
		}

		// Whether every operation in this batch was durably applied, was a harmless
		// duplicate, or was durably quarantined. A retriable failure clears this so the
		// delivery watermark does not advance past the failed operation.
		let fullyApplied = true

		// Access rules: narrow to the grant now in force before anything else. Records
		// with unsent local operations stay (their operations upload, and the server
		// judges them).
		for (const [collection, scope] of Object.entries(msg.accessNarrowing ?? {})) {
			let unsupported = false
			if (moved()) return stale()
			try {
				if (!this.store.applyCollectionNarrowing) {
					unsupported = true
					throw new SyncError('The configured sync store does not support access narrowing', {
						collection,
					})
				}
				const hidden = await this.store.applyCollectionNarrowing(
					collection,
					scope,
					() => this.pendingRecordIds(collection),
					isDeliveryBatch ? (msg.baseDeliverySequence ?? 0) + 0.25 : undefined,
					{ isCurrent: () => !moved(), view: context?.signature ?? this.deliverySignature() },
				)
				for (const recordId of hidden) {
					this.emitter?.emit({
						type: 'sync:scope-retracted',
						collection,
						recordId,
						quarantinedOperationIds: [],
					})
				}
				this.noteNarrowingApplied(collection)
			} catch (error) {
				// Not applied: the watermark stays put and the batch is re-sent. Never silently:
				// the stream is blocked on it until it applies.
				fullyApplied = false
				this.noteNarrowingFailure(collection, error, unsupported)
			}
		}
		// Apply what the server delivered, in stream order (SYNC-2, NEW-SYNC-3): the server
		// already enforced the downlink scope and query view, and judging delivered
		// operations against the client's uplink scope dropped read-only data. Anything the
		// client deliberately does not apply is quarantined, never silently skipped.
		// Retractions are interleaved at their stream position: applied all before the
		// operations, a record inserted and moved out of scope in one batch was retracted
		// before it existed and then materialized live (and a resent batch revived a
		// retracted record through its duplicate operations).
		const retractions = orderRetractions(msg.retractions ?? [], operations.length)
		let nextRetraction = 0
		const applyRetractionsBefore = async (position: number): Promise<boolean> => {
			for (
				let current = retractions[nextRetraction];
				current !== undefined && current.position <= position;
				current = retractions[++nextRetraction]
			) {
				// A retraction hides a record: a stale one would hide the old view's records for good.
				if (moved()) return false
				const at = isDeliveryBatch ? retractionPosition(current.retraction) : undefined
				if (!(await this.applyDeliveredRetraction(current.retraction, at, context))) {
					fullyApplied = false
				}
			}
			return true
		}
		const received: Operation[] = []
		const quarantined: QuarantinedOperation[] = []
		const positions = deliveryPositions(msg)
		for (const [index, delivered] of operations.entries()) {
			if (!(await applyRetractionsBefore(index))) return stale()
			// Stopped at the first operation after the position moved (operations already applied
			// are idempotent duplicates when the stream is delivered again).
			if (moved()) return stale()
			const outcome = await this.applyInbound(
				delivered,
				deliverySequence,
				positions?.[index],
				context,
			)
			if (outcome.operation) received.push(outcome.operation)
			if (outcome.kind === 'quarantine') quarantined.push(outcome.entry)
			else if (outcome.kind === 'stall') fullyApplied = false
		}
		if (!(await applyRetractionsBefore(operations.length))) return stale()
		return { received, quarantined, fullyApplied, progressCommitted: false }
	}

	/**
	 * C3: apply a delivery batch in ONE storage transaction, with its quarantine rows and
	 * its watermark advance, so a crash leaves either the whole batch applied with its
	 * watermark or none of it (the server then re-sends it).
	 *
	 * Each operation and retraction runs in its own savepoint: one that fails is undone
	 * alone, then quarantined exactly as on the per-operation path. Anything that would
	 * leave the batch not fully applied (a stall: a retriable failure, no durable
	 * quarantine, a failed retraction) rolls the transaction back and returns null, and the
	 * caller applies the batch operation by operation, which stalls the watermark at the
	 * batch's base as before. A prefix commit with an intermediate watermark is never
	 * written: a watermark is only sound at a batch boundary the server chains on.
	 *
	 * A batch of more than {@link MAX_DELIVERY_TRANSACTION_OPERATIONS} operations is applied
	 * in chunks of at most that many, one transaction each, so one transaction never holds
	 * the database long (live queries, local writes and other tabs wait behind it, with a
	 * 30 s timeout per worker request). Only the last chunk writes the watermark: a crash
	 * between chunks leaves applied operations under the old watermark, the server re-sends
	 * the batch and they are duplicates (exactly the per-operation path's guarantee). A
	 * chunk that cannot be fully applied rolls back alone and the whole batch is then
	 * applied operation by operation (earlier chunks are duplicates there).
	 *
	 * Retractions of records with unsent writes and access narrowing also return null:
	 * their outbound-queue and narrowing bookkeeping is written outside the store's
	 * transaction, so they keep the per-operation path. So does a batch re-sent after it
	 * fell back, or one holding the operation that blocks the stream: the attempt would
	 * only be rolled back again.
	 *
	 * Events and store notifications are published after each commit, in stream order; a
	 * rolled-back attempt publishes nothing and leaves `blockedFailure` as it was.
	 *
	 * @returns The outcome, or null when the batch must be applied operation by operation
	 */
	private async applyBatchInOneTransaction(
		msg: OperationBatchMessage,
		operations: Operation[],
		context: DeliveryContext | null,
		replica?: { store: SyncStore; syncState: SyncStatePersistence },
	): Promise<DeliveryBatchApplication | 'stale' | null> {
		const max = msg.maxDeliverySequence
		// Staged (S3): the same batch application, into the scratch replica's store and
		// sync state. The replica's watermark is its own; the completion mark and the
		// unit key belong to the live view and are written by the merge.
		const store = replica?.store ?? this.store
		const syncState = replica?.syncState ?? this.syncState
		if (
			max === undefined ||
			operations.length === 0 ||
			!store.applyDeliveryBatch ||
			Object.keys(msg.accessNarrowing ?? {}).length > 0 ||
			!syncState?.saveQuarantine ||
			!syncState.saveDeliveryWatermark ||
			syncState.storageIdentity === undefined ||
			store.storageIdentity === undefined ||
			syncState.storageIdentity() !== store.storageIdentity()
		) {
			return null
		}
		const batchKey = `${msg.baseDeliverySequence ?? 0}:${max}`
		const blocked = this.blockedFailure
		if (
			this.fellBackBatchKey === batchKey ||
			(blocked !== null && operations.some((op) => op.id === blocked.operationId))
		) {
			return null
		}
		// A batch in one transaction cannot be partly applied, so only a batch that spans
		// several transactions needs a unit key (a single one is covered by rule 7: the
		// durable watermark would differ from the mark's).
		if (replica === undefined && operations.length > MAX_DELIVERY_TRANSACTION_OPERATIONS) {
			if (this.positionMoved(context)) return 'stale'
			await this.ensureOfflineUnit(msg)
		}
		const deliverySequence = max
		const priorBlocked = this.blockedFailure
		const retractions = orderRetractions(msg.retractions ?? [], operations.length)
		const positions = deliveryPositions(msg)
		const received: Operation[] = []
		const quarantined: QuarantinedOperation[] = []
		let nextRetraction = 0
		const retractBefore = async (position: number): Promise<void> => {
			for (
				let current = retractions[nextRetraction];
				current !== undefined && current.position <= position;
				current = retractions[++nextRetraction]
			) {
				if (
					!(await this.applyDeliveredRetraction(
						current.retraction,
						retractionPosition(current.retraction),
						context,
					))
				) {
					throw new DeliveryBatchFallback()
				}
			}
		}
		for (let start = 0; start < operations.length; start += MAX_DELIVERY_TRANSACTION_OPERATIONS) {
			const end = Math.min(start + MAX_DELIVERY_TRANSACTION_OPERATIONS, operations.length)
			const last = end === operations.length
			let outcome: { value: true } | null
			try {
				outcome = await store.applyDeliveryBatch<true>(async (batch) => {
					this.activeBatch = batch
					try {
						const chunkQuarantined: QuarantinedOperation[] = []
						// C3b: the store reads what the chunk needs once, not once per operation.
						// The operations it will apply are the decrypted ones when we have them.
						await batch.prefetch?.(
							operations
								.slice(start, end)
								.map((delivered) => this.preparedInbound.get(delivered)?.operation ?? delivered),
						)
						let sliceStart = performance.now()
						for (let index = start; index < end; index++) {
							const delivered = operations[index] as Operation
							// Only the scratch replica yields: the live database's transaction is
							// not held open across a macrotask.
							if (
								replica !== undefined &&
								performance.now() - sliceStart >= STAGED_APPLY_SLICE_MS
							) {
								// Sending the buffered writes now splits the one large worker message of a
								// chunk (its structured clone is itself a long task) along the same slices.
								await batch.flush?.()
								await yieldToMainThread()
								sliceStart = performance.now()
							}
							await retractBefore(index)
							const result = await this.applyInbound(
								delivered,
								deliverySequence,
								positions?.[index],
							)
							if (result.kind === 'stall') throw new DeliveryBatchFallback()
							if (result.operation) received.push(result.operation)
							if (result.kind === 'quarantine') chunkQuarantined.push(result.entry)
						}
						// The store may hold the chunk's writes back to send them together: they run
						// before the currency checks below, which then cover them (I12).
						await batch.flush?.()
						if (!last) {
							// No watermark before the last chunk: the batch is not applied yet.
							if (chunkQuarantined.length > 0) await batch.saveQuarantine(chunkQuarantined)
							// The position may have moved while this chunk applied: roll it back.
							if (
								context !== null &&
								(await this.commitDeliveryProgress(context, { kind: 'check' })).status === 'stale'
							) {
								throw new StaleDeliveryBatch()
							}
						} else {
							await retractBefore(operations.length)
							// The watermark moves in the same transaction as the batch's (last)
							// operations and the quarantine rows of the ones not applied (W4),
							// bound to the position the batch was received at (a stale one writes
							// nothing and rolls the transaction back).
							const watermark = Math.max(context?.watermark ?? this.position.watermark, max)
							const completion =
								msg.isFinal && replica === undefined
									? this.buildOfflineCompletion(msg, watermark)
									: undefined
							const written = await this.commitDeliveryProgress(context, {
								kind: 'write-in-transaction',
								batch,
								watermark,
								quarantined: chunkQuarantined,
								...(completion ? { completion } : {}),
								// A staged stream's position is not the view's durable one.
								...(replica === undefined ? anchorOf(msg, watermark) : {}),
							})
							if (written.status === 'stale') throw new StaleDeliveryBatch()
						}
						quarantined.push(...chunkQuarantined)
						return true
					} finally {
						this.activeBatch = null
					}
				})
			} catch (error) {
				if (error instanceof StaleDeliveryBatch || this.positionMoved(context)) {
					// The position moved: the chunk rolled back, nothing is written or published. A
					// replica that was closed or discarded under the transaction is the same case,
					// not a storage failure, and must not make the redelivered batch fall back.
					this.blockedFailure = priorBlocked
					return 'stale'
				}
				// This chunk rolled back: nothing of it was written or published.
				this.blockedFailure = priorBlocked
				this.fellBackBatchKey = batchKey
				if (!(error instanceof DeliveryBatchFallback) && !isBuildSuperseded(error)) {
					// A retired tab (version gate) refuses the batch before writing anything; the
					// per-operation path refuses too and stalls, so that is no storage failure.
					// A storage failure of the transaction itself (for example a leader change
					// refused the span, #59): the per-operation path retries and reports per
					// operation, as it always did.
					this.emitter?.emit({
						type: 'store:persistence-error',
						dbName: '',
						message: `Applying a delivery batch in one transaction failed; applying it operation by operation: ${
							error instanceof Error ? error.message : String(error)
						}`,
						code: 'DELIVERY_BATCH_TRANSACTION_FAILED',
					})
				}
				return null
			}
			if (outcome === null) {
				// The store cannot batch now (decided before any write of this chunk).
				this.blockedFailure = priorBlocked
				if (start > 0) this.fellBackBatchKey = batchKey
				return null
			}
		}
		this.fellBackBatchKey = null
		return { received, quarantined, fullyApplied: true, progressCommitted: true }
	}

	/**
	 * Initial-sync bookkeeping for a received batch: progress, the legacy resume cursor,
	 * and completion on the final batch. Runs for duplicate batches too (NEW-SYNC-1).
	 */
	private async recordReceivedBatch(
		msg: OperationBatchMessage,
		isDeliveryBatch: boolean,
		fullyApplied: boolean,
		received: Operation[],
		operations: Operation[],
	): Promise<void> {
		if (this.state !== 'syncing') {
			return
		}
		this.deltaBatchesReceived++
		const totalBatches = msg.totalBatches ?? this.initialSyncTotalBatches
		if (msg.totalBatches !== undefined) {
			this.initialSyncTotalBatches = msg.totalBatches
		}
		this.metricsCollector.updateInitialSyncProgress(this.deltaBatchesReceived, totalBatches)

		// The version-vector resume cursor is only used for the legacy (non-delivery)
		// delta path. A delivery stream resumes from the watermark instead.
		if (!isDeliveryBatch) {
			const cursorFromBatch =
				msg.cursor !== undefined
					? decodeDeltaCursor(msg.cursor)
					: createDeltaCursorFromBatch(received.length > 0 ? received : operations, msg.batchIndex)
			if (cursorFromBatch) {
				this.resumeDeltaCursor = cursorFromBatch
				await this.persistDeltaCursor(cursorFromBatch)
			}
		}

		// A delivery batch with a retriable failure must not complete initial sync (its
		// operations still need to arrive), so completion is gated on fullyApplied.
		if (msg.isFinal && (!isDeliveryBatch || fullyApplied)) {
			this.deltaReceiveComplete = true
			this.resumeDeltaCursor = null
			await this.persistDeltaCursor(null)
			await this.settleAfterCatchUp()
			this.metricsCollector.recordSyncCompleted()
			await this.checkDeltaComplete()
		}
	}

	/**
	 * C1.0(a): decrypt and verify the content id of every operation of a delivery batch
	 * before its storage transaction opens, in bounded concurrent groups, so the digests
	 * overlap (WebCrypto digests run off the main thread) instead of each one costing an
	 * event-loop hop inside the apply path. EVERY operation is still verified, exactly
	 * once: `applyInbound` consumes the result (also on the per-operation fallback) and
	 * does not decrypt or verify again.
	 *
	 * Only successes are recorded. An operation that fails to decrypt, or whose
	 * verification throws, is left to `applyInbound`, which handles it as it always did
	 * (quarantine, events, key refresh). A forged id is a normal `ok: false` result and
	 * is recorded here and quarantined by `applyInbound` with the same code and message.
	 * Results depend only on the operation's content, so keeping them for the batch's
	 * lifetime is safe; the map is weak and is collected with the batch.
	 */
	private async prepareInboundBatch(operations: readonly Operation[]): Promise<void> {
		const encrypting = this.encryptionConfigured()
		const prepare = async (delivered: Operation): Promise<void> => {
			if (this.preparedInbound.has(delivered)) return
			try {
				let op = delivered
				if (encrypting && !this.isServerAuthoredCleartext(delivered)) {
					op = await this.requireEncryptor().decryptOperation(delivered)
				}
				const integrity = await verifyInboundOperation(op, {
					encrypted: delivered.encrypted !== undefined,
				})
				this.preparedInbound.set(delivered, { operation: op, integrity })
			} catch {
				// Left to applyInbound, which reports it exactly as before.
			}
		}
		for (let start = 0; start < operations.length; start += VERIFY_CONCURRENCY) {
			await Promise.all(operations.slice(start, start + VERIFY_CONCURRENCY).map(prepare))
		}
	}

	/**
	 * Apply one delivered operation. Outcomes:
	 * - `applied`: applied, a duplicate, or a merge-decided skip (the record is settled);
	 * - `quarantine`: deliberately not applied and to be recorded durably (unknown
	 *   collection, transform unavailable, rejected or deferred apply, far-future
	 *   timestamp, undecryptable payload, referential failure), with `sync:apply-failed`;
	 * - `stall`: a retriable failure; the watermark must not pass it (or the engine
	 *   cannot record a quarantine durably), so the server re-sends it.
	 */
	private async applyInbound(
		delivered: Operation,
		deliverySequence: number | null,
		position?: number,
		context: DeliveryContext | null = null,
	): Promise<
		| { kind: 'applied'; operation: Operation }
		| { kind: 'quarantine'; entry: QuarantinedOperation; operation: Operation | null }
		| { kind: 'stall'; operation: Operation | null }
	> {
		const quarantine = (
			op: Operation,
			code: string,
			message: string,
			result: Exclude<ApplyResult, 'applied' | 'duplicate'>,
			retriable: boolean,
			decrypted: Operation | null,
		):
			| { kind: 'quarantine'; entry: QuarantinedOperation; operation: Operation | null }
			| { kind: 'stall'; operation: Operation | null } => {
			if (!this.canQuarantine()) {
				// No durable quarantine next to a durable watermark: stall rather than lose.
				this.emitApplyFailure(op, result, { code, message, retriable }, 'blocking')
				return { kind: 'stall', operation: decrypted }
			}
			this.emitApplyFailure(op, result, { code, message, retriable }, 'quarantined')
			return {
				kind: 'quarantine',
				operation: decrypted,
				entry: {
					operation: op,
					deliverySequence,
					...(position !== undefined ? { position } : {}),
					code,
					message,
					quarantinedAt: Date.now(),
				},
			}
		}

		// Decrypt per operation (ENC-2): one undecryptable operation (another key, a
		// corrupted payload) is quarantined; the session and every other operation go on.
		// A batch is decrypted and verified up front (C1.0(a), `prepareInboundBatch`): an
		// operation found there is not decrypted or verified again.
		let op = delivered
		let integrity: InboundVerification
		const prepared = this.preparedInbound.get(delivered)
		if (prepared !== undefined) {
			op = prepared.operation
			integrity = prepared.integrity
		} else {
			if (this.encryptionConfigured() && !this.isServerAuthoredCleartext(delivered)) {
				try {
					op = await this.requireEncryptor().decryptOperation(delivered)
				} catch (error) {
					this.maybeRefreshKeyring(delivered)
					return quarantine(
						delivered,
						QUARANTINE_CODES.DECRYPT_FAILED,
						error instanceof Error ? error.message : 'Failed to decrypt operation',
						'rejected',
						true,
						null,
					)
				}
			}
			// Content-addressed id check (CORE-1, protocol v2), on the plaintext and before
			// any transform. A forged or altered operation is kept in quarantine, never
			// applied; it never verifies later, so the replay leaves it there.
			integrity = await verifyInboundOperation(op, {
				encrypted: delivered.encrypted !== undefined,
			})
		}
		if (!integrity.ok) {
			return quarantine(delivered, integrity.code, integrity.message, 'rejected', false, null)
		}

		// A far-future timestamp is never applied: adopting it would make every later
		// local edit lose to it until real time caught up (SYNC-7). The HLC also refuses
		// it once warm; this check covers a cold clock and does not depend on the store.
		if (this.isFarFuture(op)) {
			this.remeasureClock()
			return quarantine(
				op,
				QUARANTINE_CODES.REMOTE_CLOCK_DRIFT,
				`Operation timestamp ${op.timestamp.wallTime} is more than ${MAX_REMOTE_FUTURE_MS}ms ahead of the server's time; it is kept and retried once time catches up.`,
				'rejected',
				true,
				op,
			)
		}

		// A beta.12 clear the id proves (delivered by a beta.12 server, which stored the
		// body without it) is made explicit before the body is stored (RT-85): the fold
		// folds bodies as written.
		op = await canonicalizeProvenLegacyClear(op)

		// Transforms at fold time (RT-84): the operation is stored exactly as delivered and
		// the store folds its view. Here the view is only checked: an operation with no
		// view (authored under a newer schema than this device's) is kept aside and
		// replayed after an upgrade, as before.
		const targetSchemaVersion = this.config.schemaVersion ?? DEFAULT_SCHEMA_VERSION
		let transformed: Operation | null
		try {
			transformed = operationSchemaView(op, targetSchemaVersion, this.operationTransforms)
		} catch (error) {
			return quarantine(
				op,
				QUARANTINE_CODES.TRANSFORM_INVALID,
				error instanceof Error ? error.message : String(error),
				'rejected',
				false,
				op,
			)
		}
		if (transformed === null) {
			return quarantine(
				op,
				QUARANTINE_CODES.TRANSFORM_UNAVAILABLE,
				`No transform from schema v${op.schemaVersion} to v${targetSchemaVersion} for this operation; it is kept and replayed after an upgrade.`,
				'skipped',
				false,
				op,
			)
		}

		try {
			const result = await this.applyAtPosition(op, { position, replay: false }, context)
			if (result === 'applied' || result === 'duplicate') {
				return { kind: 'applied', operation: op }
			}
			if (result === 'skipped' && this.store.hasCollection?.(transformed.collection) === true) {
				// A merge decision (for example a local update outranking a remote delete):
				// the record is settled; nothing to keep.
				this.emitApplyFailure(transformed, result, undefined, 'quarantined')
				return { kind: 'applied', operation: op }
			}
			const reason = defaultApplyFailureReason(result)
			return quarantine(transformed, reason.code, reason.message, result, reason.retriable, op)
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Apply failed'
			// The position moved while the write waited for the database: the store wrote nothing.
			// Not a failure of the operation; the batch is dropped as stale by its caller.
			if (error instanceof KoraError && error.code === 'STALE_STORE_WRITE') {
				return { kind: 'stall', operation: op }
			}
			const code =
				error instanceof SyncError
					? error.code
					: error instanceof KoraError
						? error.code
						: error instanceof Error && 'code' in error && typeof error.code === 'string'
							? error.code
							: APPLY_FAILURE_CODES.APPLY_FAILED
			if (error instanceof ClockDriftError) {
				// This device's own clock is broken: a local condition, not the operation's
				// fault. Stall (blocking) so it is retried once the clock is fixed.
				this.emitApplyFailure(
					transformed,
					'rejected',
					{ code: APPLY_FAILURE_CODES.CLOCK_DRIFT, message: error.message, retriable: false },
					'blocking',
				)
				return { kind: 'stall', operation: op }
			}
			if (error instanceof RemoteClockDriftError || error instanceof InvalidTimestampError) {
				return quarantine(transformed, code, message, 'rejected', true, op)
			}
			if (code === FOLD_STATE_INVALID_CODE) {
				// The record's fold state cannot take this operation even after the store
				// re-folded it once (RT-63; for example a carried state of an unknown plan).
				// Not transient: quarantined (and replayed on start, after an upgrade)
				// rather than stalling every later operation of the delivery stream.
				return quarantine(transformed, code, message, 'rejected', false, op)
			}
			if (code === APPLY_FAILURE_CODES.REFERENTIAL_INTEGRITY) {
				// Not appliable now (for example a child whose parent is outside this view);
				// kept and replayed rather than stalling every later operation.
				return quarantine(transformed, code, message, 'rejected', false, op)
			}
			if (code === 'BUILD_SUPERSEDED') {
				// This tab retires for a newer build (version gate): it already shows the reload
				// prompt and stops syncing next. Stall without an apply-blocked report (no sync
				// error flashes in a tab that is going away); the newer build receives the
				// operation from its own delivery watermark.
				return { kind: 'stall', operation: op }
			}
			// Anything else may be transient (a busy database): the store did not take
			// custody, so stall; the server re-sends it.
			this.emitApplyFailure(transformed, 'rejected', { code, message, retriable: true }, 'blocking')
			return { kind: 'stall', operation: op }
		}
	}

	/**
	 * The delivery stream caught up: let the store retire provisional cascades of
	 * remote deletes (RT-69) and settle row-snapshot records after a full resync
	 * (RT-68). A failure is reported, never fatal: both are retried on the next
	 * catch-up.
	 */
	private async settleAfterCatchUp(options?: { provisionalOnly?: boolean }): Promise<void> {
		if (!this.store.settleAfterCatchUp) return
		try {
			await this.store.settleAfterCatchUp(options)
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: '',
				message: `Settling provisional effects and row snapshots after catch-up failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
				code: 'SETTLE_AFTER_CATCH_UP_FAILED',
			})
		}
	}

	/**
	 * Whether a not-applied operation can be recorded so the watermark may pass it: with
	 * a durable quarantine, or when nothing is durable (no persisted watermark either, so
	 * a restart re-delivers everything anyway).
	 */
	private canQuarantine(): boolean {
		if (!this.syncState) return true
		if (this.syncState.saveQuarantine) return true
		return !this.syncState.saveDeliveryWatermark
	}

	/** Tell the app (and other tabs, via the event) that readiness metadata changed. */
	private emitOfflineChange(
		kind:
			| 'unit-open'
			| 'unit-closed'
			| 'mark-set'
			| 'mark-cleared'
			| 'mark-durable'
			| 'reset'
			| 'mark-evicted',
		signature?: string,
	): void {
		this.emitter?.emit({
			type: 'offline:meta-changed',
			kind,
			...(signature === undefined ? {} : { signature }),
		})
		this.notifyStatusChange()
	}

	/** The user the session's data belongs to, as the marks record it. */
	private offlinePrincipal(): string | null {
		return this.sessionPrincipal ?? this.principal ?? null
	}

	/** The synced collection set a mark covers (an app update that syncs more is not complete). */
	private offlineCollectionsKey(): string {
		return [...(this.config.syncedCollections ?? [])].sort().join(',')
	}

	/**
	 * Re-read the marks, unit keys and watermarks from the database: at start, and when
	 * another tab (or engine) changed them. Never touches this engine's own delivery state.
	 */
	async refreshOfflineMarks(): Promise<void> {
		if (!this.syncState?.loadOfflineMarks) return
		const snapshot = await this.syncState.loadOfflineMarks()
		this.offlineMarks = new Map(snapshot.marks.map((mark) => [mark.signature, mark]))
		this.offlineUnits = snapshot.units
		for (const signature of [...this.volatileMarks]) {
			if (!this.offlineMarks.has(signature)) this.volatileMarks.delete(signature)
		}
		if (this.syncState.loadAllDeliveryWatermarks) {
			const all = await this.syncState.loadAllDeliveryWatermarks()
			this.offlineWatermarks = new Map(Object.entries(all))
		}
		this.notifyStatusChange()
	}

	/** Delete every mark before anything is applied (clear-before-apply, and resets). */
	private async clearOfflineMarks(kind: 'mark-cleared' | 'reset'): Promise<void> {
		if (!this.syncState?.clearOfflineMarks) return
		await this.syncState.clearOfflineMarks()
		this.offlineMarks.clear()
		this.volatileMarks.clear()
		this.emitOfflineChange(kind)
	}

	/**
	 * Write this engine's delivery-unit key before a batch that cannot commit atomically
	 * applies its first operation, widening it when a later batch goes beyond its frontier.
	 */
	private async ensureOfflineUnit(msg: OperationBatchMessage): Promise<void> {
		if (!this.syncState?.openOfflineUnit || msg.maxDeliverySequence === undefined) return
		const signature = this.deliverySignature()
		// A handshake stream can reach the announced frontier; a streaming unit only its batch.
		const frontier = this.state === 'syncing' ? (this.serverFrontier ?? 0) : 0
		const upTo = Math.max(msg.maxDeliverySequence, frontier)
		const current = this.offlineUnit?.signature === signature ? this.offlineUnit : null
		if (current !== null && current.upTo >= upTo) return
		const unit: OfflineUnitKey = {
			signature,
			unitId: current?.unitId ?? `${this.offlineSessionId}.${this.position.watermark}`,
			base: current?.base ?? this.position.watermark,
			upTo,
		}
		await this.syncState.openOfflineUnit(unit)
		this.offlineUnit = unit
		this.offlineUnits = [
			...this.offlineUnits.filter((u) => !(u.signature === signature && u.unitId === unit.unitId)),
			unit,
		]
		this.emitOfflineChange('unit-open', signature)
	}

	/** The completion a final, fully applied delivery batch commits with its watermark. */
	private buildOfflineCompletion(
		msg: OperationBatchMessage,
		watermark: number,
	): OfflineCompletion | undefined {
		if (!this.syncState?.saveDeliveryWatermark) return undefined
		const signature = this.deliverySignature()
		const unit = this.offlineUnit?.signature === signature ? this.offlineUnit : null
		const completion: OfflineCompletion = {
			unitId: unit?.unitId ?? null,
			mark: {
				signature,
				watermark,
				scopeKey: scopeViewKey(this.activeScope),
				subsets: this.getActiveQuerySubsets().map((subset) => ({
					collection: subset.collection,
					where: subset.where,
				})),
				// The key the batch announces is saved right after this commit; the mark
				// belongs to it, not to the one it replaces.
				rulesKey: msg.accessRulesKey ?? this.position.rulesKey,
				principal: this.offlinePrincipal(),
				collectionsKey: this.offlineCollectionsKey(),
				at: Date.now(),
			},
		}
		this.lastOfflineCompletion = completion
		return completion
	}

	/** Mirror a committed completion in the cache, and watch for its snapshot to persist. */
	private afterOfflineCompletion(watermark: number): void {
		const completion = this.lastOfflineCompletion
		this.lastOfflineCompletion = null
		if (!completion || completion.mark.watermark !== watermark) return
		const { mark } = completion
		const existing = this.offlineMarks.get(mark.signature)
		const supersededByNewer =
			existing !== undefined &&
			existing.watermark > mark.watermark &&
			existing.scopeKey === mark.scopeKey &&
			existing.rulesKey === mark.rulesKey &&
			existing.principal === mark.principal &&
			existing.collectionsKey === mark.collectionsKey
		this.offlineUnits = this.offlineUnits.filter(
			(unit) =>
				!(
					unit.signature === mark.signature &&
					(unit.unitId === completion.unitId || unit.upTo <= mark.watermark)
				),
		)
		if (this.offlineUnit?.signature === mark.signature) this.offlineUnit = null
		if (!supersededByNewer) {
			this.offlineMarks.set(mark.signature, mark)
			// The IndexedDB fallback persists in debounced snapshots: until one holds the mark,
			// a reload could find the earlier state, so the view is not yet `complete`.
			const persisted = this.syncState?.whenPersisted?.() ?? null
			if (persisted !== null) {
				this.volatileMarks.add(mark.signature)
				persisted
					.then(() => {
						if (this.offlineMarks.get(mark.signature) !== mark) return
						this.volatileMarks.delete(mark.signature)
						this.emitOfflineChange('mark-durable', mark.signature)
					})
					.catch(() => {
						// A failed snapshot leaves the view not complete, which is the safe answer.
					})
			}
		}
		this.emitOfflineChange('mark-set', mark.signature)
	}

	/** The mark that proves the view this device would sync is delivered, or null. */
	private findCompleteOfflineMark(): OfflineCompletionMark | null {
		// Rule 5: no stalled delivery and no batch half-applied in this tab.
		if (this.blockedFailure !== null || this.hasInFlightDeliveryBatch) return null
		// Part of a full download is still to come, whatever an earlier mark says.
		if (isProvisionalRulesKey(this.position.rulesKey)) return null
		// Offline, the scope the server last accepted is the view this device holds.
		const scope = this.lastAcceptedScope ?? this.activeScope
		const scopeKey = scopeViewKey(scope)
		const activeSignature = this.deliverySignatureFor(scope)
		const current = this.getActiveQuerySubsets()
		for (const mark of this.offlineMarks.values()) {
			if (mark.scopeKey !== scopeKey) continue
			if (mark.rulesKey !== this.position.rulesKey) continue
			if (mark.principal !== this.offlinePrincipal()) continue
			if (mark.collectionsKey !== this.offlineCollectionsKey()) continue
			if (!querySubsetContains(mark.subsets, current)) continue
			if (this.volatileMarks.has(mark.signature)) continue
			// Rule 7: no unit of the view (the mark's or the active one) left open, and the
			// mark is at the view's durable watermark (a later unit that did not finish moved it).
			if (
				this.offlineUnits.some(
					(unit) =>
						unit.upTo === Number.POSITIVE_INFINITY ||
						unit.signature === mark.signature ||
						unit.signature === activeSignature,
				)
			) {
				continue
			}
			if ((this.offlineWatermarks.get(mark.signature) ?? 0) !== mark.watermark) continue
			return mark
		}
		return null
	}

	/**
	 * The synced-data part of the offline status (design 4.1): `complete` only when a
	 * durable mark proves it, `syncing` while a session can still deliver it, else
	 * `incomplete`. `blocked` is a stalled delivery the app must act on.
	 */
	getOfflineData(): Omit<OfflineDataStatus, 'quarantined'> & {
		blocked: boolean
		sessionLive: boolean
	} {
		const blocked = this.blockedFailure !== null
		const sessionLive = this.state !== 'disconnected' && this.state !== 'error'
		const mark = this.findCompleteOfflineMark()
		if (mark !== null) {
			return { state: 'complete', progress: 1, completedAt: mark.at, blocked, sessionLive }
		}
		const frontier = this.serverFrontier
		const delivering =
			this.state !== 'streaming' ||
			this.hasInFlightDeliveryBatch ||
			this.volatileMarks.size > 0 ||
			(frontier !== null && this.position.watermark < frontier)
		const progress =
			frontier !== null && frontier > 0 ? Math.min(1, this.position.watermark / frontier) : null
		return {
			state: sessionLive && delivering ? 'syncing' : 'incomplete',
			progress,
			completedAt: null,
			blocked,
			sessionLive,
		}
	}

	/**
	 * THE ONLY WRITER of the delivery position of a batch: the durable watermark, the
	 * per-view cache, the in-memory position, the access-rules key and the acknowledgment.
	 * Every one of them goes through here, so every one is validated the same way:
	 * `context` (where the batch was received: session, connection, view, user, replica,
	 * drop counter, access-rules key) is re-checked synchronously immediately before the
	 * write, with no await in between. A stale context writes nothing, acknowledges nothing and
	 * returns `stale`; an apply transaction that is told so rolls back.
	 *
	 * What a stale context may still do is record what is already durable: after the apply
	 * transaction or the merge committed under `context.signature` (or the replica's), the cache
	 * entry of that signature is the truth about the database, whichever view is current now.
	 * Nothing else is published, never the current view's position.
	 *
	 * A test (`delivery-progress-writers.test.ts`) fails when any other method assigns the
	 * position, saves the access-rules key, acknowledges a delivery batch or writes the watermark.
	 *
	 * @param context Where the batch was received; null only for legacy (version-vector) batches
	 * and relays, which carry no position.
	 */
	private async commitDeliveryProgress(
		context: DeliveryContext | null,
		change: ProgressChange,
	): Promise<ProgressResult> {
		const stale = (mergedFrom?: ActiveStaging): boolean =>
			context !== null && this.deliveryContextChanged(context, mergedFrom)
		const STALE: ProgressResult = { status: 'stale' }
		const COMMITTED: ProgressResult = { status: 'committed' }
		const positionContext = (): DeliveryContext => {
			if (context === null) {
				throw new SyncError('A delivery position was written without a context.', {
					code: 'DELIVERY_CONTEXT_MISSING',
				})
			}
			return context
		}
		switch (change.kind) {
			case 'check':
				return stale() ? STALE : COMMITTED
			case 'distrust': {
				if (stale()) return STALE
				await this.syncState?.saveAccessRulesKey?.(RESTART_RULES_KEY)
				// (the save awaited: the position may have moved)
				if (stale()) return STALE
				this.position.writer.adoptKey(RESTART_RULES_KEY)
				this.keyWithheld = false
				if (context !== null) context.accessRulesKey = RESTART_RULES_KEY
				return COMMITTED
			}
			case 'withhold': {
				if (stale()) return STALE
				this.keyWithheld = true
				await this.syncState?.saveAccessRulesKey?.(RESTART_RULES_KEY)
				return stale() ? STALE : COMMITTED
			}
			case 'reack': {
				if (stale()) return STALE
				this.sendDeliveryAck(change.messageId, this.position.watermark)
				return COMMITTED
			}
			case 'write-in-transaction': {
				const at = positionContext()
				if (stale()) return STALE
				// Nothing awaits between the check above and the write below.
				if (change.quarantined.length > 0) {
					await change.batch.saveQuarantine(change.quarantined, {
						signature: at.signature,
						watermark: change.watermark,
						...(change.completion ? { completion: change.completion } : {}),
						...(change.anchor !== undefined ? { anchor: change.anchor } : {}),
					})
					// Debounced: it reads the quarantine after this transaction has committed.
					this.scheduleDeviceStatus()
				} else {
					await change.batch.saveDeliveryWatermark(
						at.signature,
						change.watermark,
						change.completion,
						change.anchor,
					)
				}
				return COMMITTED
			}
			case 'write': {
				if (stale()) return STALE
				const syncState = change.syncState ?? this.syncState
				const signature = change.signature ?? context?.signature ?? this.deliverySignature()
				if (change.quarantined.length > 0 && syncState?.saveQuarantine) {
					await syncState.saveQuarantine(
						change.quarantined,
						change.watermark === null
							? undefined
							: {
									signature,
									watermark: change.watermark,
									...(change.completion ? { completion: change.completion } : {}),
									...(change.anchor !== undefined ? { anchor: change.anchor } : {}),
								},
					)
				} else {
					for (const entry of change.quarantined) {
						this.memoryQuarantine.set(entry.operation.id, entry)
					}
					if (change.watermark !== null && syncState?.saveDeliveryWatermark) {
						await syncState.saveDeliveryWatermark(
							signature,
							change.watermark,
							change.completion,
							change.anchor,
						)
					}
				}
				if (change.quarantined.length > 0) this.scheduleDeviceStatus()
				// Nothing re-checks the position after the durable write: a full resync cannot overlap
				// a batch in flight (see resetDeliveryForFullResync), and every other mover is
				// answered by the callers' next check, which stops the stream.
				return COMMITTED
			}
			case 'merge': {
				const { staging } = change
				if (stale()) return STALE
				let outcome: BulkReplicationMergeResult
				let thrown = false
				try {
					if (staging.principal !== this.sessionPrincipal) {
						throw new SyncError('The staged replica belongs to another user.', {
							code: 'STAGING_PRINCIPAL_CHANGED',
						})
					}
					outcome = await staging.replica.merge({
						signature: staging.signature,
						watermark: staging.watermark,
						...(change.completion ? { completion: change.completion } : {}),
						isCurrent: () => !stale(),
					})
				} catch (error) {
					if (isStoreNotOpen(error)) {
						// The replica (or the store) was closed under the merge: a drop or a shutdown, not a
						// merge that failed. Nothing to report, nothing to retry on this session.
						outcome = { kind: 'unmergeable', reason: 'the store was closed', cancelled: true }
					} else {
						this.emitter?.emit({
							type: 'store:persistence-error',
							dbName: '',
							message: `Merging the staging replica failed; replicating the stream again: ${
								error instanceof Error ? error.message : String(error)
							}`,
							code: 'STAGING_MERGE_FAILED',
						})
						outcome = { kind: 'unmergeable', reason: 'the merge failed' }
						thrown = true
					}
				}
				// The view changed (or the engine stopped) while the merge ran: the replica was
				// dropped under it, and the stream's position is not this session's any more.
				const superseded = this.staging !== staging
				if (!superseded) {
					this.staging = null
					if (outcome.kind === 'merged') {
						// The live database holds the staged position now, so the in-memory one moves
						// with it: a view change that persists it while the merge's events are
						// released would otherwise write the older staged position over the merge's.
						this.position.writer.advance(staging.watermark)
						if (context !== null) context.watermark = staging.watermark
					}
				}
				// Committed under the replica's own signature: that cache entry is true whatever
				// the current view is; nothing of the current view moves.
				if (outcome.kind === 'merged') this.setViewWatermark(staging.signature, staging.watermark)
				return { status: 'committed', merge: outcome, thrown, superseded }
			}
			case 'publish': {
				const durableSignature = change.mergedFrom?.signature ?? context?.signature
				// The durable value is already committed (apply transaction or merge): record it
				// in the cache even if the position has moved on since.
				if (
					change.watermark !== null &&
					change.stagedInto === undefined &&
					durableSignature !== undefined
				) {
					this.setViewWatermark(durableSignature, change.watermark)
					// With the watermark it belongs to, also when the line was cut meanwhile: the next
					// handshake reports this watermark, and must be able to say in which log.
					if (change.anchor !== undefined) {
						this.recordDeliveryAnchor(durableSignature, change.watermark, change.anchor)
					}
				}
				if (stale(change.mergedFrom)) return STALE
				if (change.watermark !== null) {
					this.position.writer.advance(change.watermark)
					// The position this batch advanced is the one the re-check below compares with.
					if (context !== null) context.watermark = change.watermark
					if (change.stagedInto) {
						// Staged: the live view has not moved. Its key and watermark are written by
						// the merge with the final batch.
						if (change.accessRulesKey) change.stagedInto.rulesKey = change.accessRulesKey
					} else {
						if (change.isFinal) this.afterOfflineCompletion(change.watermark)
						// Kept only once the narrowing it names is applied: a device that stops
						// before sends its old key and is re-scoped again.
						const withheld = this.keyWithheld
						const key =
							change.accessRulesKey ??
							change.mergedFrom?.rulesKey ??
							(withheld ? (this.position.rulesKey ?? null) : null)
						if (key && (withheld || key !== this.position.rulesKey)) {
							await this.syncState?.saveAccessRulesKey?.(key)
							this.keyWithheld = false
							this.position.writer.adoptKey(key)
							if (context !== null) context.accessRulesKey = key
						}
					}
					// (the key save awaited: the position may have moved again)
					if (stale(change.mergedFrom)) return STALE
				}
				this.transport.send({
					type: 'acknowledgment',
					messageId: generateMessageId(),
					acknowledgedMessageId: change.ack.messageId,
					lastSequenceNumber: change.ack.lastSequenceNumber,
					...(change.watermark !== null ? { deliverySequence: change.watermark } : {}),
					...(change.ownSequence !== undefined ? { ownSequence: change.ownSequence } : {}),
				})
				this.emitter?.emit({
					type: 'sync:acknowledged',
					sequenceNumber: change.ack.lastSequenceNumber,
				})
				return COMMITTED
			}
		}
	}

	/** Every inbound operation held in quarantine (durable when persistence supports it). */
	async getQuarantinedOperations(): Promise<QuarantinedOperation[]> {
		if (this.syncState?.loadQuarantine) {
			return this.syncState.loadQuarantine()
		}
		return [...this.memoryQuarantine.values()]
	}

	/**
	 * Try to apply every quarantined operation again, oldest delivery first and in HLC
	 * order within a delivery. Runs on start (after a schema upgrade the unknown
	 * collection now exists; after time catches up a far-future op is acceptable) and on
	 * demand. Applied operations leave the quarantine; the rest stay.
	 *
	 * @returns How many operations left the quarantine.
	 */
	async retryQuarantinedOperations(): Promise<number> {
		return this.replayQuarantine()
	}

	private async replayQuarantine(): Promise<number> {
		const entries = await this.getQuarantinedOperations()
		if (entries.length === 0) return 0
		entries.sort(
			(a, b) =>
				(a.deliverySequence ?? 0) - (b.deliverySequence ?? 0) ||
				HybridLogicalClock.compare(a.operation.timestamp, b.operation.timestamp),
		)
		const released: string[] = []
		// A replay belongs to the user who was signed in when it started: the rest of the
		// quarantine is left for the next user's own replay (it stays durable), never written
		// into the database after the user changed. The store asks again inside its write
		// transaction, after the wait for the database, where this loop cannot look.
		const principalAtStart = this.principal
		const stillSameUser = (): boolean => this.principal === principalAtStart
		for (const entry of entries) {
			if (!stillSameUser()) break
			let outcome: Awaited<ReturnType<SyncEngine['applyInboundQuietly']>>
			try {
				outcome = await this.applyInboundQuietly(entry.operation, entry.position, stillSameUser)
			} catch {
				outcome = false
			}
			if (outcome) {
				released.push(entry.operation.id)
				this.emitter?.emit({
					type: 'sync:apply-recovered',
					failure: {
						operationId: entry.operation.id,
						collection: entry.operation.collection,
						recordId: entry.operation.recordId,
						code: entry.code,
						message: entry.message,
						retriable: true,
						firstSeenAt: entry.quarantinedAt,
						retryCount: 0,
					},
				})
			}
		}
		if (released.length === 0) return 0
		if (this.syncState?.removeQuarantine) {
			await this.syncState.removeQuarantine(released)
			this.scheduleDeviceStatus()
		}
		for (const id of released) this.memoryQuarantine.delete(id)
		return released.length
	}

	/**
	 * Under end-to-end encryption, a plaintext operation authored by the server (a node
	 * the handshake named authoritative: cascades, set-nulls, constraint corrections,
	 * route writes) that touches only the collection's cleartext fields is accepted
	 * without an envelope: the server holds no key, so it cannot seal its own writes, and
	 * such an operation carries nothing the server cannot already read. Any sealed field
	 * (or an operation from any other node) still has to arrive sealed.
	 */
	private isServerAuthoredCleartext(op: Operation): boolean {
		const encryptor = this.activeEncryptor()
		if (!encryptor || op.encrypted !== undefined) return false
		// A server node: `kora:server:<id>` by prefix, or a legacy id the handshake listed.
		if (!isAuthoritativeNodeId(op.nodeId, new Set(this.authoritativeNodeIds ?? []))) return false
		return encryptor.isCleartextOnly(op)
	}

	/** Whether end-to-end encryption is configured (a keyring or a fixed encryptor). */
	private encryptionConfigured(): boolean {
		return this.keyring !== null || this.encryptor !== null
	}

	/** The encryptor in force: the unlocked keyring's, or the fixed one; null when locked. */
	private activeEncryptor(): SyncEncryptor | null {
		return this.keyring ? this.keyring.getEncryptor() : this.encryptor
	}

	/**
	 * The encryptor in force. With encryption configured and the keyring locked this
	 * throws: an operation is never sent or applied unencrypted because a key is missing.
	 */
	private requireEncryptor(): SyncEncryptor {
		const encryptor = this.activeEncryptor()
		if (!encryptor) {
			throw new EncryptionKeyError(
				'End-to-end encryption is locked: unlock it with the passphrase before syncing.',
				{ code: 'ENCRYPTION_LOCKED' },
			)
		}
		return encryptor
	}

	/** The key service over this session (the handshake has been accepted). */
	private liveKeyServiceChannel(): KeyServiceChannel {
		return {
			fetch: (keyring) => this.keyServiceRequest({ kind: 'fetch', keyring }),
			put: (keyring, record, expectedRevision) =>
				this.keyServiceRequest({ kind: 'put', keyring, record, expectedRevision }),
		}
	}

	/** Re-apply a quarantined operation; true when it no longer needs to be kept. */
	private async applyInboundQuietly(
		stored: Operation,
		position?: number,
		isCurrent?: () => boolean,
	): Promise<boolean> {
		let op = stored
		if (this.encryptionConfigured() && !this.isServerAuthoredCleartext(stored)) {
			try {
				op = await this.requireEncryptor().decryptOperation(stored)
			} catch {
				return false
			}
		}
		if (!(await verifyInboundOperation(op, { encrypted: stored.encrypted !== undefined })).ok) {
			return false
		}
		if (this.isFarFuture(op)) return false
		op = await canonicalizeProvenLegacyClear(op)
		const targetSchemaVersion = this.config.schemaVersion ?? DEFAULT_SCHEMA_VERSION
		try {
			if (operationSchemaView(op, targetSchemaVersion, this.operationTransforms) === null) {
				return false
			}
		} catch {
			return false
		}
		const result = await this.applyAtPosition(op, {
			position,
			replay: true,
			...(isCurrent !== undefined ? { isCurrent } : {}),
		})
		if (result === 'applied' || result === 'duplicate') return true
		return result === 'skipped' && this.store.hasCollection?.(op.collection) === true
	}

	/**
	 * Apply a delivered operation with its delivery position noted for the store: a
	 * record a scope retraction hid is shown again only by an operation delivered after
	 * the retraction (`replay`: a quarantine replay, delivered earlier).
	 */
	private async applyAtPosition(
		op: Operation,
		position: { position: number | undefined; replay: boolean; isCurrent?: () => boolean },
		context: DeliveryContext | null = null,
	): Promise<ApplyResult> {
		// Inside a one-transaction delivery batch (C3) the position travels with the call.
		if (this.activeBatch && !position.replay) {
			return this.activeBatch.applyRemoteOperation(op, position.position)
		}
		this.store.noteDeliveryPosition?.(op.id, {
			...(position.position !== undefined ? { position: position.position } : {}),
			replay: position.replay,
			// Asked inside the store's write transaction, after the wait for the database: an
			// operation of a delivery whose position moved is not written.
			...(context !== null
				? { isCurrent: () => !this.positionMoved(context) }
				: position.isCurrent !== undefined
					? { isCurrent: position.isCurrent }
					: {}),
		})
		try {
			return await this.store.applyRemoteOperation(op)
		} finally {
			this.store.noteDeliveryPosition?.(op.id, null)
		}
	}

	/** Acknowledge a delivery batch (used for duplicates) without re-applying it. */
	private sendDeliveryAck(acknowledgedMessageId: string, deliverySequence: number): void {
		const ack: SyncMessage = {
			type: 'acknowledgment',
			messageId: generateMessageId(),
			acknowledgedMessageId,
			lastSequenceNumber: 0,
			deliverySequence,
		}
		this.transport.send(ack)
	}

	/**
	 * An acknowledgment resolves exactly the upload batch it names (SYNC-4): operations
	 * the server processed (sequence <= `lastSequenceNumber`) leave the queue and count
	 * toward the acknowledged prefix; the rest return to the queue for retry. An ack that
	 * names no tracked batch (a node-token confirmation echo, a batch from an older
	 * session) resolves nothing.
	 */
	private async handleAcknowledgment(msg: AcknowledgmentMessage): Promise<void> {
		const reply = this.settleHistoryReply(msg.acknowledgedMessageId)
		if (reply) {
			reply.resolve(null)
			return
		}
		if (this.state === 'syncing' && this.config.strictHandshake) {
			this.pendingDeltaBatchAcks.delete(msg.acknowledgedMessageId)
			this.markDeltaSendCompleteIfReady()
		}

		const batchId = this.uploadByMessageId.get(msg.acknowledgedMessageId)
		const entry = batchId === undefined ? undefined : this.inFlightUploads.get(batchId)
		if (!entry || batchId === undefined) {
			return
		}
		this.uploadByMessageId.delete(msg.acknowledgedMessageId)
		this.inFlightUploads.delete(batchId)
		if (this.inFlightUploads.size === 0) {
			this.clearOutboundAckTimer()
		} else {
			this.startOutboundAckTimer()
		}

		const { acknowledged, returned } = await this.outboundQueue.acknowledgeThrough(
			batchId,
			msg.lastSequenceNumber,
		)
		if (acknowledged.length > 0) {
			const now = Date.now()
			this.lastSyncedAt = now
			this.lastSuccessfulPush = now
			this.timestampRefusals = 0
		}
		await this.withOwnTracking(async () => {
			for (const op of acknowledged) this.markOwnResolved(op)
			await this.advanceOwnPrefixLocked()
		})
		if (acknowledged.length > 0) {
			this.emitter?.emit({
				type: 'sync:operations-acknowledged',
				operationIds: acknowledged.map((op) => op.id),
			})
			this.sessionAcked += acknowledged.length
			await this.recordUploadProgress(this.currentNodeId())
			await this.recheckAccessNarrowing(true)
		}
		if (returned.length > 0 && this.currentNodeId() !== this.store.getNodeId()) {
			// The server did not process part of an adopted node's batch (a retriable
			// rejection): retrying it in this session would hold every other node's
			// uploads behind it (RT-46). The session ends and the node is parked.
			this.adoptionStalled = true
		}
		await this.refreshPendingCount()
		if (await this.maybeEndSessionForNodeWork()) return

		// Continue flushing if more ops in queue
		const backoff = entry.retryBackoff || returned.length > 0
		if (this.state === 'streaming' && this.hasUploadable()) {
			if (backoff) {
				this.scheduleOutboundRetry()
			} else {
				this.outboundRetryAttempt = 0
				this.flushQueue()
			}
		} else if (!backoff) {
			this.outboundRetryAttempt = 0
		}
		this.notifyStatusChange()
	}

	private handleError(
		msg: {
			code: string
			message: string
			retriable: boolean
			nodeOwnership?: 'other-principal' | 'unowned'
		},
		arrivalGeneration: number,
	): void {
		if (arrivalGeneration !== this.connectionGeneration) {
			// A new connection attempt began after this error arrived. Its credential
			// bookkeeping was recorded on arrival (enqueueMessage); every other effect (ending
			// the session, returning uploads, auth or clock blocks, a node rotation) would act
			// on a replacement session the server never judged. That session is refused again
			// if the cause persists. An error whose own session merely closed (the usual
			// order: the server sends the error, then closes) is still recorded below.
			return
		}
		if (msg.code === 'INVALID_TIMESTAMP') {
			// The server refused the batch at its first future-stamped operation and stored
			// none of the future-stamped ones, so a clock rebase may re-stamp them.
			const limit = Date.now() + (this.currentClockSkew() ?? 0) + SERVER_FUTURE_TOLERANCE_MS
			const refused = this.outboundQueue
				.getInFlight()
				.filter((op) => op.timestamp.wallTime > limit)
				.map((op) => op.id)
			this.outboundQueue.clearSent(refused)
		}
		// In-flight outbound batches will never be acknowledged now. Return them to the
		// queue so they are retried, instead of wedging every future flush behind a batch
		// that can never clear.
		this.sessionEpoch++
		this.returnAllInFlightUploads()
		this.rejectHistoryReplies(msg.message)
		// SCOPE_CHANGED is the server's instruction to reconnect for a new scope, not a failure:
		// the lifecycle reconnects without growing the backoff (the batch that was applying
		// when this arrived counts for nothing now, so waiting out a backoff would delay it).
		if (msg.code === 'SCOPE_CHANGED') this.reconnectWithoutBackoff = true
		// The server usually closes the socket right after an error, so the close may
		// already have moved the engine to disconnected. The error still carries
		// meaning (auth rejection, clock block, credential refresh): record it either way.
		const live = this.state !== 'disconnected'
		if (live) {
			this.transitionTo('error')
		}
		if (isCredentialEndingCode(msg.code)) {
			// The server ended this session because its credential expired or was
			// revoked (AUTH-11). Not fatal and not a sign-out: refresh, then reconnect.
			// A truly revoked device is refused at the next handshake (AUTH_FAILED), or
			// its refresh is rejected and the auth client signs it out.
			this.credentialRefreshRequired = true
			// What was staged under the ended credential is not merged under the next one.
			void this.dropStaging('the credential expired or was revoked')
		}
		if (
			msg.code === 'NODE_ID_CLAIMED' &&
			msg.nodeOwnership === 'other-principal' &&
			this.currentNodeId() === this.store.getNodeId()
		) {
			// Another user owns this device's node: a pinned store cannot move away from it,
			// so its local writes are refused rather than authored as theirs (F9).
			this.store.setPinnedNodeOwnedElsewhere?.(true)
		}
		if (msg.code === 'NODE_ID_CLAIMED' && !this.nodeRotation) {
			// Another device holds this node id (for example the node token issued at the
			// first claim was lost). Move to a fresh node id with every unsynced write;
			// the next connect uses it (RT-21).
			this.nodeRotation = this.rotateNodeIdentity().finally(() => {
				this.nodeRotation = null
			})
		}
		if (
			msg.code === 'AUTH_FAILED' &&
			this.config.authState !== undefined &&
			this.config.auth !== undefined &&
			!this.refusedCredentialRefreshed
		) {
			// A device whose clock is slow presents a token that expired without it noticing.
			// The auth client's refresh is judged by the server: ask it once before sync waits
			// for a person to sign in. A session that really ended is refused there and signs
			// out; a new token refused as well suspends sync below.
			this.refusedCredentialRefreshed = true
			this.refusedToken = this.presentedToken
			this.credentialRefreshRequired = true
			void this.dropStaging('the server rejected the credentials')
		} else if (msg.code === 'AUTH_FAILED' || msg.code === 'DEVICE_REVOKED') {
			// A replica staged for a session the server no longer accepts is never merged.
			void this.dropStaging('the server rejected the credentials')
			this.suspendForAuth(
				msg.code === 'DEVICE_REVOKED' ? 'device-revoked' : 'auth-rejected',
				msg.message,
			)
		}
		if (msg.code === 'INVALID_TIMESTAMP') {
			// The server refused an operation stamped too far in the future: this device's clock
			// ran ahead since the handshake measured it. End the session like any other failure:
			// the next handshake measures the clock again and re-stamps what was refused. Refused
			// again, or with a store that cannot re-stamp, the app is told to have the clock set.
			this.timestampRefusals++
			if (this.timestampRefusals > 1 || this.waitsUntil !== null || !this.correctsClock()) {
				this.clockBlocked = true
				this.emitter?.emit({
					type: 'sync:clock-skew',
					skewMs: this.currentClockSkew() ?? Number.NaN,
					severity: 'fast-blocked',
					source: 'server-reject',
				})
			}
		}
		if (live) {
			this.emitter?.emit({ type: 'sync:disconnected', reason: msg.message })
			this.transitionTo('disconnected')
			// The engine ended this session: release the socket too (SYNC-5).
			void this.closeTransportQuietly()
		}
	}

	/** Pause sync until the credentials change: the server does not accept these. */
	private suspendForAuth(reason: 'auth-rejected' | 'device-revoked', message: string): void {
		this.authRejected = true
		this.suspensionReason = reason
		this.emitter?.emit({ type: 'sync:auth-failed', reason: message })
		this.emitter?.emit({ type: 'sync:suspended', reason })
	}

	/**
	 * Hide records access rules kept for unsent writes once those resolved. After an
	 * acknowledgement only records the server retracted are hidden: one a narrowing kept
	 * may be the device's own new group, which the server's next re-scope admits.
	 */
	private async recheckAccessNarrowing(retractedOnly: boolean): Promise<void> {
		if (!this.store.recheckAccessNarrowing) return
		const hidden = await this.store.recheckAccessNarrowing(
			(collection) => this.pendingRecordIds(collection),
			// Hidden as of the watermark: an operation delivered later shows it again.
			{
				retractedOnly,
				position: this.position.watermark + 0.25,
				// A list a narrowing kept belongs to the view it narrowed for.
				view: this.deliverySignature(),
			},
		)
		for (const { collection, recordId } of hidden) {
			this.emitter?.emit({
				type: 'sync:scope-retracted',
				collection,
				recordId,
				quarantinedOperationIds: [],
			})
		}
	}

	/** Records of `collection` with operations not yet acknowledged (queued or in flight). */
	private pendingRecordIds(collection: string): Set<string> {
		const ids = new Set(
			[...this.outboundQueue.getAll(), ...this.outboundQueue.getInFlight()]
				.filter((op) => op.collection === collection)
				.map((op) => op.recordId),
		)
		const prefix = `${collection}\u0000`
		for (const key of this.pushingRecords.keys()) {
			if (key.startsWith(prefix)) ids.add(key.slice(prefix.length))
		}
		return ids
	}

	/**
	 * Apply one retraction of a delivery batch. Returns false on a failure the batch must
	 * not be acknowledged past (the server re-sends it).
	 */
	private async applyDeliveredRetraction(
		retraction: ScopeRetraction,
		position: number | undefined,
		context: DeliveryContext | null,
	): Promise<boolean> {
		try {
			const batch = this.activeBatch
			if (batch) {
				// One-transaction batch (C3): a record with unsent writes needs the outbound
				// queue (rejections) or a deferral, both written outside the store's
				// transaction: the batch falls back to the per-operation path for it.
				if (this.pendingRecordIds(retraction.collection).has(retraction.recordId)) return false
				// Nothing of this record is queued, so the per-operation path would reject no
				// write either (rejectRecord finds none): hide it, announce it after commit.
				await batch.applyScopeRetraction(retraction.collection, retraction.recordId, position)
				this.emitEvent({
					type: 'sync:scope-retracted',
					collection: retraction.collection,
					recordId: retraction.recordId,
					quarantinedOperationIds: [],
				})
				return true
			}
			// Access rules: a record with unsent writes keeps them; it is hidden once they
			// resolve (acknowledged or refused), so offline work is judged, not dropped.
			if (
				this.pendingRecordIds(retraction.collection).has(retraction.recordId) &&
				(await this.store.deferScopeRetraction?.(retraction.collection, retraction.recordId, {
					isCurrent: () => !this.positionMoved(context),
				}))
			) {
				return true
			}
			// The deferral awaited: a position that moved meanwhile must not hide the record or
			// reject its unsent writes (they are judged by the server, and survive the new view).
			if (this.positionMoved(context)) return false
			await this.applyScopeRetraction(retraction, true, position, context)
			return true
		} catch {
			return false
		}
	}

	/**
	 * Hide a record that left this device's view (a server retraction, or the handshake
	 * narrowing when `applyToStore` is false: the store already hid it), and quarantine
	 * the record's queued writes as `SCOPE_RETRACTED`: they can no longer be uploaded.
	 */
	private async applyScopeRetraction(
		retraction: { collection: string; recordId: string },
		applyToStore: boolean,
		position?: number,
		context: DeliveryContext | null = null,
	): Promise<void> {
		if (applyToStore) {
			if (!this.store.applyScopeRetraction) {
				throw new SyncError('The configured sync store does not support scope retractions')
			}
			// The hide waits for the database (an unbounded wait while a transaction is open): the
			// store asks, inside its own transaction and before it writes, whether the delivery
			// still stands. A record that was not hidden keeps its unsent writes.
			const hidden = await this.store.applyScopeRetraction(
				retraction.collection,
				retraction.recordId,
				position,
				{
					isCurrent: () => !this.positionMoved(context),
					pending: () => this.pendingRecordIds(retraction.collection),
				},
			)
			if (hidden === false) return
			// Hidden under a position that has since moved: the writes stay queued (the server
			// judges them) and the redelivered retraction rejects them if it still holds.
			if (this.positionMoved(context)) return
		}
		const quarantined = await this.outboundQueue.rejectRecord(
			retraction.collection,
			retraction.recordId,
		)
		await this.recordTerminalRejections(quarantined, 'SCOPE_RETRACTED')
		for (const operation of quarantined) {
			await this.rejectedStorage.record({
				operationId: operation.id,
				collection: operation.collection,
				recordId: operation.recordId,
				code: 'SCOPE_RETRACTED',
				message: 'Authorization changed before this operation could be uploaded.',
				retriable: false,
				rejectedAt: Date.now(),
			})
		}
		if (quarantined.length > 0) {
			await this.withOwnTracking(async () => {
				for (const operation of quarantined) this.markOwnResolved(operation)
				await this.advanceOwnPrefixLocked()
			})
		}
		this.emitter?.emit({
			type: 'sync:scope-retracted',
			collection: retraction.collection,
			recordId: retraction.recordId,
			quarantinedOperationIds: quarantined.map((operation) => operation.id),
		})
	}

	/**
	 * The local nodes whose unsynced writes are held now (RT-38, RT-50), for the user the
	 * app reports as signed in. See {@link SyncStatusInfo.heldNodes}.
	 */
	async getHeldNodes(): Promise<HeldNodeInfo[]> {
		const nodes = (await this.syncState?.listLocalNodes?.()) ?? []
		const principal = this.config.principal ? await this.resolvePrincipal() : this.principal
		const storeNode = this.store.getNodeId()
		const held: HeldNodeInfo[] = []
		for (const node of nodes) {
			if (node.nodeId === storeNode) continue
			const reason = this.holdReason(node, principal)
			if (!reason) continue
			const unsynced = await this.countUnsyncedOfNode(node.nodeId)
			if (unsynced.count === 0) continue
			held.push({
				nodeId: node.nodeId,
				operationCount: unsynced.count,
				reason,
				principal: node.principal ?? null,
			})
		}
		return held
	}

	/**
	 * Assign the `unassigned` held writes of `nodeId` to the signed-in user (RT-50): writes
	 * made on this device before the app knew who was signed in, on a node that never
	 * synced. Only the app can know whose they are (for example, a single-user device).
	 * They upload on the user's next session (the server then binds the node to them).
	 *
	 * @throws {SyncError} `HELD_ASSIGN_NO_USER` when nobody is signed in;
	 *   `HELD_NODE_NOT_ASSIGNABLE` when `nodeId` is not an unassigned held node (it belongs
	 *   to a user, or the server refused it for this one)
	 */
	async assignHeld(nodeId: string): Promise<void> {
		const principal = await this.resolvePrincipal()
		if (typeof principal !== 'string') {
			throw new SyncError('Held writes can only be assigned to a signed-in user.', {
				code: 'HELD_ASSIGN_NO_USER',
				nodeId,
				fix: 'Call assignHeld after the user signed in.',
			})
		}
		const node = (await this.syncState?.listLocalNodes?.())?.find(
			(entry) => entry.nodeId === nodeId,
		)
		const assigned =
			node !== undefined &&
			nodeId !== this.store.getNodeId() &&
			this.holdReason(node, principal) === 'unassigned' &&
			((await this.syncState?.assignLocalNodePrincipal?.(nodeId, principal)) ?? false)
		if (!assigned) {
			throw new SyncError(
				`Node "${nodeId}" holds no unassigned writes: only writes nobody can attribute can be assigned.`,
				{
					code: 'HELD_NODE_NOT_ASSIGNABLE',
					nodeId,
					fix: 'Pick a node from status.heldNodes whose reason is "unassigned".',
				},
			)
		}
		this.emitter?.emit({ type: 'sync:local-node', nodeId, action: 'held-assigned' })
		this.heldNodeInfos = this.heldNodeInfos.filter((entry) => entry.nodeId !== nodeId)
		this.notifyStatusChange()
	}

	/**
	 * Discard the `unassigned` held writes of `nodeId` from sync (RT-50): they are never
	 * uploaded. They are NOT rolled back: they stay in this device's local database, and
	 * count as synced from now on (`deleteDatabase` no longer protects them). Writes held
	 * for another user (`other-user`) cannot be discarded by this user.
	 *
	 * @returns How many writes were discarded
	 * @throws {SyncError} `HELD_NODE_NOT_DISCARDABLE` when `nodeId` is not an unassigned
	 *   held node
	 */
	async discardHeld(nodeId: string): Promise<number> {
		const principal = this.config.principal ? await this.resolvePrincipal() : this.principal
		const node = (await this.syncState?.listLocalNodes?.())?.find(
			(entry) => entry.nodeId === nodeId,
		)
		if (
			!node ||
			nodeId === this.store.getNodeId() ||
			this.holdReason(node, principal) !== 'unassigned'
		) {
			throw new SyncError(
				`Node "${nodeId}" holds no unassigned writes: only writes nobody can attribute can be discarded.`,
				{
					code: 'HELD_NODE_NOT_DISCARDABLE',
					nodeId,
					fix: 'Pick a node from status.heldNodes whose reason is "unassigned".',
				},
			)
		}
		const unsynced = await this.countUnsyncedOfNode(nodeId)
		const localSeq = this.store.getVersionVector().get(nodeId) ?? 0
		const ops = (await this.store.getOperationRange(nodeId, 1, localSeq)).filter((op) =>
			unsynced.ids.has(op.id),
		)
		await this.recordTerminalRejections(ops, HELD_DISCARDED_CODE)
		await this.outboundQueue.removeByIds(ops.map((op) => op.id))
		await this.syncState?.dropLocalNode?.(nodeId)
		this.heldNodeInfos = this.heldNodeInfos.filter((entry) => entry.nodeId !== nodeId)
		this.emitter?.emit({
			type: 'sync:local-node',
			nodeId,
			action: 'held-discarded',
			operationCount: ops.length,
		})
		await this.refreshPendingCount()
		this.notifyStatusChange()
		return ops.length
	}

	/** Report re-authored unsent operations (old id -> new id), when any id changed. */
	private emitRewritten(
		reason: 'clock-rebase' | 'node-rotation' | 'resequence',
		idMapping: Record<string, string>,
	): void {
		const changed: Record<string, string> = {}
		for (const [oldId, newId] of Object.entries(idMapping)) {
			if (oldId !== newId) changed[oldId] = newId
		}
		if (Object.keys(changed).length === 0) return
		this.emitter?.emit({ type: 'sync:operations-rewritten', reason, idMapping: changed })
	}

	/**
	 * Handle a per-operation rejection: divert the op out of the pending outbound
	 * queue (so it is never retried or resurrected on reconnect), record it in the
	 * durable rejected store (so it is kept and explainable), and emit an event so
	 * the app can reconcile. Unlike {@link handleError}, this is a normal per-op
	 * signal, so the connection stays up.
	 */
	private async handleOperationRejected(msg: OperationRejectedMessage): Promise<void> {
		const resuppliedNode = this.historyResupply?.nodeIds.get(msg.operationId)
		if (resuppliedNode !== undefined) {
			if (!msg.retriable) this.historyResupply?.refused.add(msg.operationId)
			// This node's own operation goes through the ordinary upload next, which gets the
			// same answer and does the bookkeeping. Another device's is recorded below.
			if (resuppliedNode === this.currentNodeId()) return
		}
		if (msg.retriable) {
			// The op stays in its batch; the batch's ack stops short of it and returns it
			// to the queue. Back off before retrying that batch's leftovers.
			for (const entry of this.inFlightUploads.values()) {
				if (entry.batch.operations.some((op) => op.id === msg.operationId)) {
					entry.retryBackoff = true
				}
			}
			await this.refreshPendingCount()
			this.emitter?.emit({
				type: 'sync:operation-rejected',
				operationId: msg.operationId,
				collection: msg.collection,
				recordId: msg.recordId,
				code: msg.code,
				message: msg.message,
				retriable: true,
			})
			return
		}

		if (msg.code === SEQUENCE_CONFLICT && (await this.recoverSequenceConflict(msg.operationId))) {
			return
		}

		// The durable marker comes first (RT-36): once the prefix passes this op, only the
		// marker stops a later rescan of the device's history from submitting it again.
		const refusedOp = this.findQueuedOperation(msg.operationId)
		if (refusedOp && !NON_TERMINAL_REJECTION_CODES.has(msg.code)) {
			await this.recordTerminalRejections([refusedOp], msg.code)
		}
		const removed = await this.outboundQueue.reject(msg.operationId)

		await this.rejectedStorage.record({
			operationId: msg.operationId,
			collection: msg.collection,
			recordId: msg.recordId,
			code: msg.code,
			message: msg.message,
			retriable: msg.retriable,
			rejectedAt: Date.now(),
		})
		// Terminally rejected AND recorded: resolved for the acknowledged prefix.
		if (removed) {
			await this.withOwnTracking(async () => {
				this.markOwnResolved(removed)
				await this.advanceOwnPrefixLocked()
			})
		}

		// The rejected op left the pending set, so the app-visible pending count
		// must be refreshed or it would over-count forever.
		await this.refreshPendingCount()

		// A record an access narrowing kept only for this op's sake is hidden now.
		await this.recheckAccessNarrowing(false)

		this.emitter?.emit({
			type: 'sync:operation-rejected',
			operationId: msg.operationId,
			collection: msg.collection,
			recordId: msg.recordId,
			code: msg.code,
			message: msg.message,
			retriable: msg.retriable,
		})
	}

	/**
	 * Every operation the server rejected that has not yet been reconciled. The app
	 * uses this (alongside the `sync:operation-rejected` event) to surface failed
	 * submissions and decide whether to roll back or resubmit.
	 */
	getRejectedOperations(): Promise<RejectedOperation[]> {
		return this.rejectedStorage.list()
	}

	/**
	 * Forget rejected operations by id once the app has reconciled them (rolled the
	 * optimistic write back or resubmitted a corrected op).
	 */
	clearRejectedOperations(operationIds: string[]): Promise<void> {
		return this.rejectedStorage.remove(operationIds)
	}

	private async checkDeltaComplete(): Promise<void> {
		if (!this.deltaSendComplete || !this.deltaReceiveComplete) {
			return
		}

		// Idempotent: multiple final delta batches can race during handshake.
		if (this.state !== 'syncing') {
			return
		}

		this.lastSyncedAt = Date.now()
		this.transitionTo('streaming')

		// Start awareness cleanup timer now that we're streaming
		this.awarenessManager.startCleanupTimer()

		// Re-broadcast local awareness state to the new connection
		const localState = this.awarenessManager.getLocalState()
		if (localState) {
			this.awarenessManager.setLocalState(localState)
		}

		// Flush any queued operations accumulated during delta exchange. Delta batches
		// still awaiting their acks stay in flight: only their acks resolve them. A
		// stalled adoption is not retried in this session (RT-46).
		if (this.hasUploadable() && !this.adoptionStalled) {
			this.flushQueue()
		}

		await this.refreshPendingCount()
		this.notifyStatusChange()
		if (await this.maybeEndSessionForNodeWork()) return
		this.armAdoptionRetryTimer()
	}

	/**
	 * In a session of this tab's own node, arm a timer for the earliest parked adoption's
	 * backoff expiry (RT-53). Without it a parked node is retried only at a session start
	 * or after this tab's own uploads made progress, so an idle tab (a dashboard, a kiosk)
	 * would never retry a closed tab's deferred writes while its connection holds.
	 */
	private armAdoptionRetryTimer(): void {
		this.clearAdoptionRetryTimer()
		if (this.destroyed || this.state !== 'streaming') return
		if (this.currentNodeId() !== this.store.getNodeId()) return
		const now = Date.now()
		let earliest = Number.POSITIVE_INFINITY
		for (const deferred of this.deferredAdoptions) {
			if (deferred.reason !== 'parked') continue
			// Parked in the future: the clock was set back since (see loadSchedule).
			earliest = Math.min(earliest, deferred.parkedAtMs > now ? now : deferred.untilMs)
		}
		if (!Number.isFinite(earliest)) return
		const epoch = this.sessionEpoch
		this.adoptionRetryTimer = setTimeout(
			() => {
				this.adoptionRetryTimer = null
				void this.onAdoptionRetryTimer(epoch)
			},
			Math.max(0, earliest - now),
		)
	}

	/**
	 * A parked adoption's backoff ran out during this session (RT-53). An idle own-node
	 * session hands over now: it reconnects, and the next session adopts the node (one
	 * retry per backoff; a node deferred again is parked again for longer). A busy session
	 * hands over when its uploads drain (maybeYieldToDeferredNode sees the expiry).
	 */
	private async onAdoptionRetryTimer(epoch: number): Promise<void> {
		if (epoch !== this.sessionEpoch || this.destroyed) return
		if (this.state !== 'streaming' || this.currentNodeId() !== this.store.getNodeId()) return
		if (this.inFlightUploads.size > 0 || this.hasUploadable()) return
		this.deferredAdoptions = []
		try {
			await this.reconnect()
		} catch {
			// The new session failed to start: the engine is disconnected, and the app's
			// reconnection loop (or the next sync) takes over, adopting the node then.
		}
	}

	// --- Own-operation upload tracking (W3: contiguous acknowledged prefix) ---

	/** Serialize every read-modify-write of the own-operation tracking. */
	private withOwnTracking<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.ownTrackingChain.then(fn)
		this.ownTrackingChain = run.then(
			() => undefined,
			() => undefined,
		)
		return run
	}

	private async loadOwnTracking(): Promise<void> {
		await this.withOwnTracking(() => this.loadOwnTrackingLocked())
	}

	/**
	 * Load the acknowledged prefix for the current node id, once per node id (an engine
	 * restart keeps its in-memory progress). A persistence layer that has never stored a
	 * prefix under this contract means an upgrade from a release that persisted a MAX:
	 * that value can hide a lost op below it, so the prefix restarts at 0 and the device
	 * re-uploads its own history once, chunk by chunk (the server dedups by id). The
	 * prefix is persisted as it advances, so the re-upload resumes where it stopped.
	 */
	private async loadOwnTrackingLocked(): Promise<void> {
		const nodeId = this.currentNodeId()
		if (this.ownTrackingNodeId === nodeId) return
		let prefix = 0
		if (this.syncState?.loadOwnAckedThrough) {
			const stored = await this.syncState.loadOwnAckedThrough(nodeId)
			if (stored === null) {
				await this.syncState.saveOwnAckedThrough?.(nodeId, 0)
			} else {
				prefix = stored
			}
		} else if (this.syncState) {
			prefix = this.lastAckedServerVector.get(nodeId) ?? 0
		}
		this.ownTrackingNodeId = nodeId
		this.ownAckedThrough = prefix
		this.ownScannedThrough = prefix
		this.ownUnresolved.clear()
		this.ownResolvedAhead.clear()
	}

	/**
	 * Register an own operation. `unresolved` ops are queued for upload; the others are
	 * already resolved (not upload-eligible). An op at or below the prefix (a sequence
	 * that was a gap when the prefix passed it) lowers the prefix: re-uploading is safe,
	 * skipping is not.
	 */
	private trackOwnOperation(op: Operation, unresolved: boolean): void {
		if (op.nodeId !== this.ownTrackingNodeId) return
		const seq = op.sequenceNumber
		if (seq <= this.ownAckedThrough) {
			if (!unresolved) return
			this.ownAckedThrough = seq - 1
			this.ownScannedThrough = Math.min(this.ownScannedThrough, seq - 1)
			void this.persistOwnPrefix()
		}
		const ids = this.ownUnresolved.get(seq) ?? new Set<string>()
		if (unresolved) ids.add(op.id)
		this.ownUnresolved.set(seq, ids)
	}

	/** Mark an own operation resolved (stored, terminally rejected, or not eligible). */
	private markOwnResolved(op: Operation): void {
		if (op.nodeId !== this.ownTrackingNodeId || op.sequenceNumber <= this.ownAckedThrough) return
		const ids = this.ownUnresolved.get(op.sequenceNumber)
		if (ids) {
			ids.delete(op.id)
		} else if (op.sequenceNumber <= this.ownScannedThrough) {
			this.ownUnresolved.set(op.sequenceNumber, new Set())
		}
		if (op.sequenceNumber > this.ownScannedThrough) {
			// The scan has not reached this sequence: remember the id so the scan does not
			// take the op for an unsent one and upload it again.
			this.ownResolvedAhead.set(op.id, op.sequenceNumber)
		}
	}

	private isOwnOperationResolved(op: Operation): boolean {
		if (op.sequenceNumber <= this.ownAckedThrough) return true
		const ids = this.ownUnresolved.get(op.sequenceNumber)
		return ids !== undefined && !ids.has(op.id) && !this.outboundQueue.has(op.id)
	}

	/**
	 * Lower the prefix (the server holds fewer of this device's operations than it
	 * believed) and forget what this session knew above it: the next advance rescans the
	 * log from there and re-enqueues what is missing.
	 */
	private async lowerOwnPrefixLocked(sequence: number): Promise<void> {
		const target = Math.max(0, sequence)
		if (target >= this.ownAckedThrough) return
		this.ownAckedThrough = target
		this.ownScannedThrough = target
		this.ownUnresolved.clear()
		this.ownResolvedAhead.clear()
		await this.persistOwnPrefix()
	}

	/**
	 * Advance the prefix over every resolved own sequence, reading the next chunk of the
	 * op log whenever it reaches a sequence this session has not examined yet. Reading a
	 * chunk enqueues its upload-eligible operations (and flushes when streaming), so the
	 * one-time upgrade re-upload proceeds chunk by chunk as acks arrive.
	 */
	private async advanceOwnPrefixLocked(): Promise<void> {
		if (this.ownTrackingNodeId !== this.currentNodeId()) return
		const localSeq = this.store.getVersionVector().get(this.ownTrackingNodeId) ?? 0
		const start = this.ownAckedThrough
		let scanned = false
		for (;;) {
			const next = this.ownAckedThrough + 1
			if (next > localSeq && !this.ownUnresolved.has(next)) break
			const ids = this.ownUnresolved.get(next)
			if (ids === undefined) {
				if (next > this.ownScannedThrough) {
					await this.scanOwnLog(next, Math.min(localSeq, next + OWN_LOG_SCAN_CHUNK - 1))
					scanned = true
					continue
				}
				// Examined, yet nothing registered: a hole in the log (a compacted or never
				// written sequence). Nothing there can be uploaded.
				this.ownUnresolved.set(next, new Set())
				continue
			}
			if (ids.size > 0) break
			this.ownUnresolved.delete(next)
			this.ownAckedThrough = next
			// Everything at or below the prefix is settled, so it counts as examined.
			if (next > this.ownScannedThrough) this.ownScannedThrough = next
		}
		if (this.ownAckedThrough !== start) {
			for (const [id, seq] of this.ownResolvedAhead) {
				if (seq <= this.ownScannedThrough) this.ownResolvedAhead.delete(id)
			}
			await this.persistOwnPrefix()
		}
		if (scanned && this.state === 'streaming' && this.hasUploadable()) {
			this.flushQueue()
		}
	}

	/**
	 * Read own operations [from, to] from the op log and register each sequence: an
	 * upload-eligible op not yet queued is enqueued; an ineligible one is recorded and
	 * resolved; a sequence with no op is resolved. Every sequence in the range ends up
	 * registered, which guarantees the advance loop makes progress.
	 */
	private async scanOwnLog(from: number, to: number): Promise<void> {
		const nodeId = this.ownTrackingNodeId
		if (nodeId === null || to < from) {
			this.ownScannedThrough = Math.max(this.ownScannedThrough, to)
			return
		}
		const ops = await this.store.getOperationRange(nodeId, from, to)
		const bySeq = new Map<number, Operation[]>()
		for (const op of ops) {
			if (op.nodeId !== nodeId || op.sequenceNumber < from || op.sequenceNumber > to) continue
			const list = bySeq.get(op.sequenceNumber) ?? []
			list.push(op)
			bySeq.set(op.sequenceNumber, list)
		}
		// Operations the server refused for good stay refused (RT-36): they are resolved,
		// never enqueued again, whatever today's state would make of them.
		const terminal = await this.findTerminalRejections(
			ops.filter((op) => !this.outboundQueue.has(op.id)).map((op) => op.id),
		)
		const eligible: Operation[] = []
		for (let seq = from; seq <= to; seq++) {
			const ids = this.ownUnresolved.get(seq) ?? new Set<string>()
			this.ownUnresolved.set(seq, ids)
			for (const op of bySeq.get(seq) ?? []) {
				if (this.ownResolvedAhead.delete(op.id)) continue
				if (ids.has(op.id)) continue
				if (terminal.has(op.id)) continue
				if (this.outboundQueue.has(op.id)) {
					ids.add(op.id)
					continue
				}
				if (await this.operationAllowedForUpload(op)) {
					eligible.push(op)
					ids.add(op.id)
				} else {
					await this.recordOutOfUplinkScope(op)
				}
			}
		}
		// One causal re-sort for the whole chunk, not one per operation.
		await this.outboundQueue.enqueueMany(eligible)
		this.ownScannedThrough = Math.max(this.ownScannedThrough, to)
	}

	private async persistOwnPrefix(): Promise<void> {
		const nodeId = this.ownTrackingNodeId
		if (!this.syncState || nodeId === null) return
		const prefix = this.ownAckedThrough
		await this.syncState.saveOwnAckedThrough?.(nodeId, prefix)
		// Mirror the prefix (exactly, never a max) into the acked server vector, which
		// compaction reads to decide which own operations the server already holds.
		const vector = new Map(this.lastAckedServerVector)
		vector.set(nodeId, prefix)
		this.lastAckedServerVector = vector
		await this.syncState.saveLastAckedServerVector(vector)
	}

	private async persistLastAckedServerVector(vector: VersionVector): Promise<void> {
		if (!this.syncState) {
			return
		}
		// Other nodes' entries record what the server advertised; a local node's entry is
		// only ever its acknowledged prefix (persistOwnPrefix), never an advertised value:
		// compaction reads it, and an advertised max can hide an unsynced op below it.
		const nodeId = this.currentNodeId()
		const others = new Map(vector)
		others.delete(nodeId)
		for (const local of this.localNodeIds) others.delete(local)
		const merged = this.syncState.mergeServerVectors(this.lastAckedServerVector, others)
		if (this.ownTrackingNodeId === nodeId) merged.set(nodeId, this.ownAckedThrough)
		this.lastAckedServerVector = merged
		await this.syncState.saveLastAckedServerVector(merged)
	}

	/**
	 * Refresh the pending count: own operations not yet stored on the server (queued or
	 * in flight), plus the own operations above the prefix not read from the log yet.
	 * Computed from the client's own acknowledgments only, so it drops the moment the
	 * server acknowledges, without waiting for a later handshake (RT-28).
	 */
	async refreshPendingCount(): Promise<void> {
		const previous = this.cachedUnsyncedCount
		this.cachedUnsyncedCount = this.computePendingCount()
		if (this.cachedUnsyncedCount !== previous) this.notifyStatusChange()
	}

	/** Synchronous pending count (see {@link refreshPendingCount}). */
	private computePendingCount(): number {
		let unscanned = 0
		const nodeId = this.ownTrackingNodeId
		if (nodeId !== null) {
			const localSeq = this.store.getVersionVector().get(nodeId) ?? 0
			unscanned = Math.max(0, localSeq - this.ownScannedThrough)
			for (const seq of this.ownUnresolved.keys()) {
				if (seq > this.ownScannedThrough && seq <= localSeq) unscanned--
			}
			unscanned = Math.max(0, unscanned)
		}
		// Queued operations of held nodes are reported separately (heldOperations, RT-38).
		const heldQueued =
			this.heldNodeIds.size === 0
				? 0
				: this.outboundQueue.countMatching((op) => this.heldNodeIds.has(op.nodeId))
		return this.outboundQueue.totalPending - heldQueued + unscanned + this.otherNodesPending
	}

	/** Unsynced operations held for a principal that is not signed in (RT-38). */
	private computeHeldCount(): number {
		if (this.heldNodeIds.size === 0) return 0
		return (
			this.heldPending + this.outboundQueue.countMatching((op) => this.heldNodeIds.has(op.nodeId))
		)
	}

	/**
	 * This device's operations not yet stored on the server (queued or in flight).
	 */
	async getPendingSyncOperations(): Promise<Operation[]> {
		return [
			...this.outboundQueue.getInFlight(),
			...this.outboundQueue.peek(Number.MAX_SAFE_INTEGER),
		]
	}

	/**
	 * Rebuild the upload set from the op log: every own operation above the acknowledged
	 * prefix that is upload-eligible is queued (first chunk now, the rest as acks move
	 * the prefix). Persisted queue entries that are already resolved are dropped.
	 */
	private async reconcileOutboundFromOpLog(): Promise<void> {
		await this.withOwnTracking(async () => {
			const nodeId = this.ownTrackingNodeId
			const stale = this.outboundQueue
				.getAll()
				.filter((op) => op.nodeId === nodeId && op.sequenceNumber <= this.ownAckedThrough)
				.map((op) => op.id)
			if (stale.length > 0) {
				await this.outboundQueue.removeByIds(stale)
			}
			for (const op of this.outboundQueue.getAll()) {
				this.trackOwnOperation(op, true)
			}
			await this.advanceOwnPrefixLocked()
		})
	}

	// --- Local nodes, terminal rejections and own-history recovery (Phase 2) ---

	/** Node id of the current session: the store's own, or an adopted node's (RT-40). */
	private currentNodeId(): string {
		return this.sessionNodeId ?? this.store.getNodeId()
	}

	/** A session uploads only operations authored under its own node id (RT-38, RT-40). */
	private readonly isSessionOperation = (op: Operation): boolean =>
		op.nodeId === this.currentNodeId()

	/** Whether the queue holds an operation this session may upload. */
	private hasUploadable(): boolean {
		return this.outboundQueue.hasOperationsMatching(this.isSessionOperation)
	}

	/** A queued or in-flight operation by id. */
	private findQueuedOperation(operationId: string): Operation | undefined {
		return (
			this.outboundQueue.getInFlight().find((op) => op.id === operationId) ??
			this.outboundQueue.getAll().find((op) => op.id === operationId)
		)
	}

	/**
	 * Pick the node this session runs as (RT-40, RT-46). A session uploads under one node
	 * id (the server confines uploads to the session's node), so the database's local
	 * nodes take turns, each for one session:
	 *
	 * - A local node other than the store's own that still has unsynced writes, is not
	 *   held for another principal (RT-38) or bound to another user (RT-42), was not
	 *   refused in this refusal cycle, and is used by no live tab (its lock is free) may
	 *   be adopted: the session runs as that node and uploads its writes with their
	 *   original identity, then ends; the next session picks again.
	 * - Never one whose writes depend causally on another local node's unsynced writes:
	 *   the parent's node goes first (a child is never uploaded before its parent).
	 * - Never a parked one (its last adoption made no progress, for example the server
	 *   kept deferring a write) until something else uploaded or its backoff ran out, so
	 *   one stuck node never blocks the others or this tab's own writes.
	 * - Otherwise the session runs as the store's own node; it yields to a deferred node
	 *   once its own uploads made that node worth retrying (see maybeEndSessionForNodeWork).
	 *
	 * Also counts the other local nodes' unsynced writes, so they are reported (pending,
	 * or held).
	 */
	private async chooseSessionNode(): Promise<void> {
		this.endAdoption()
		const storeNode = this.store.getNodeId()
		this.sessionNodeId = storeNode
		this.otherNodesPending = 0
		this.heldPending = 0
		this.heldNodeIds = new Set()
		this.heldNodeInfos = []
		this.localNodeIds = new Set([storeNode])
		this.deferredAdoptions = []
		const syncState = this.syncState
		if (!syncState?.listLocalNodes) return
		let nodes: LocalNodeInfo[]
		let cycle = 0
		try {
			nodes = await syncState.listLocalNodes()
			cycle = (await syncState.loadAcceptedCycle?.()) ?? 0
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Reading the local node registry failed',
				code: 'NODE_REGISTRY_FAILED',
			})
			return
		}
		const schedule = await this.loadSchedule()
		const now = Date.now()
		for (const node of nodes) this.localNodeIds.add(node.nodeId)

		interface Candidate {
			nodeId: string
			unsynced: UnsyncedOfNode
		}
		const candidates: Candidate[] = []
		for (const node of nodes) {
			if (node.nodeId === storeNode) continue
			// Held for its principal (RT-38), bound to another user (RT-42), refused for
			// this one or never attributed (RT-50): it is never uploaded on this session.
			const heldReason = this.holdReason(node)
			if (heldReason) this.heldNodeIds.add(node.nodeId)
			const unsynced = await this.countUnsyncedOfNode(node.nodeId)
			if (unsynced.count === 0) {
				if (!node.held) await this.forgetDrainedNode(node.nodeId)
				continue
			}
			if (heldReason) {
				this.heldPending += unsynced.notQueued
				this.heldNodeInfos.push({
					nodeId: node.nodeId,
					operationCount: unsynced.count,
					reason: heldReason,
					principal: node.principal ?? null,
				})
				continue
			}
			if (node.retired === true) {
				// A node this database moved off (it may be another user's database's node
				// too): never a session node, adopted or handed over. Its writes the server
				// does not hold are re-authored under the store's own node at a handshake of
				// it (repairRetiredNode); until then they count as pending.
				this.otherNodesPending += unsynced.notQueued
				continue
			}
			const refusedThisCycle = node.refusedCycle !== null && node.refusedCycle >= cycle
			if (refusedThisCycle || !this.store.claimLocalNode) {
				this.otherNodesPending += unsynced.notQueued
				continue
			}
			candidates.push({ nodeId: node.nodeId, unsynced })
		}
		if (candidates.length === 0) return

		// Unsynced operation ids per uploadable node, to order adoptions by causality.
		const own = await this.countUnsyncedOfNode(storeNode)
		const pendingIds = new Map<string, ReadonlySet<string>>([[storeNode, own.ids]])
		for (const candidate of candidates) pendingIds.set(candidate.nodeId, candidate.unsynced.ids)
		const dependsOnAnotherNode = (candidate: Candidate): boolean => {
			for (const dep of candidate.unsynced.deps) {
				for (const [nodeId, ids] of pendingIds) {
					if (nodeId !== candidate.nodeId && ids.has(dep)) return true
				}
			}
			return false
		}

		const eligible: Candidate[] = []
		const causallyDeferred: Candidate[] = []
		for (const candidate of candidates) {
			const parked = schedule.parked[candidate.nodeId]
			if (parked && schedule.progress <= parked.progressMark && now < parked.untilMs) {
				this.deferredAdoptions.push({ nodeId: candidate.nodeId, reason: 'parked', ...parked })
				continue
			}
			if (dependsOnAnotherNode(candidate)) {
				causallyDeferred.push(candidate)
				continue
			}
			eligible.push(candidate)
		}
		if (eligible.length === 0 && causallyDeferred.length > 0) {
			// Every candidate waits for another one: a cycle among them (or the parent is
			// parked). Break it in registry order unless one waits for this tab's own
			// writes, which this session uploads first.
			const breaker = causallyDeferred.find(
				(candidate) => ![...candidate.unsynced.deps].some((dep) => own.ids.has(dep)),
			)
			if (breaker) {
				causallyDeferred.splice(causallyDeferred.indexOf(breaker), 1)
				eligible.push(breaker)
			}
		}
		for (const candidate of causallyDeferred) {
			this.deferredAdoptions.push({
				nodeId: candidate.nodeId,
				reason: 'causal',
				parkedAtMs: now,
				untilMs: now,
				progressMark: schedule.progress,
			})
		}

		let adopted: Candidate | null = null
		for (const candidate of eligible) {
			const release = await this.store.claimLocalNode?.(candidate.nodeId)
			if (!release) continue
			adopted = candidate
			this.releaseAdoption = release
			this.sessionNodeId = candidate.nodeId
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: candidate.nodeId,
				action: 'adoption-started',
				operationCount: candidate.unsynced.count,
			})
			break
		}
		for (const candidate of candidates) {
			if (candidate !== adopted) this.otherNodesPending += candidate.unsynced.notQueued
		}
		if (adopted) {
			// While adopting, the store's own unsynced tail is not tracked by this session.
			this.otherNodesPending += own.notQueued
		}
	}

	/**
	 * Why a local node other than the store's own must not upload on this session, or
	 * null when it may (RT-38, RT-42, RT-50):
	 *
	 * - Bound to another user than the signed-in one (or refused after acceptance,
	 *   RT-38): `other-user`.
	 * - Unbound (its owner was never recorded, RT-50) while a user is signed in: its
	 *   owner is learned from the server, never guessed. If it was accepted before, the
	 *   server holds a claim on it: it is tried (adopted) on this user's session unless
	 *   the server already refused it for them, and an accepted handshake binds it to
	 *   them. If it never synced nobody can tell whose its writes are: `unassigned`,
	 *   held until the app assigns or discards them.
	 */
	private holdReason(
		node: LocalNodeInfo,
		principal: string | null | undefined = this.principal,
	): HeldReason | null {
		const owner = node.principal ?? null
		if (this.config.principal && typeof principal === 'string') {
			if (owner !== null) return owner !== principal || node.held ? 'other-user' : null
			if (!node.accepted) return 'unassigned'
			if ((node.refusedPrincipals ?? []).includes(principal)) return 'other-user'
			return null
		}
		if (node.held) return 'other-user'
		if (this.config.principal && principal === null && owner !== null) return 'other-user'
		return null
	}

	/** A node bound to another user than the signed-in one (RT-42). */
	private belongsToAnotherPrincipal(node: LocalNodeInfo): boolean {
		if (!this.config.principal || this.principal === undefined) return false
		const owner = node.principal ?? null
		return owner !== null && owner !== this.principal
	}

	/**
	 * A local node's own operations above its acknowledged prefix that are not
	 * terminally rejected: `count` all of them, `notQueued` those not in the queue, their
	 * `ids`, and the causal parents they name outside this set (`deps`).
	 */
	private async countUnsyncedOfNode(nodeId: string): Promise<UnsyncedOfNode> {
		const localSeq = this.store.getVersionVector().get(nodeId) ?? 0
		let prefix = 0
		if (this.syncState?.loadOwnAckedThrough) {
			prefix = (await this.syncState.loadOwnAckedThrough(nodeId)) ?? 0
		} else {
			prefix = this.lastAckedServerVector.get(nodeId) ?? 0
		}
		const empty: UnsyncedOfNode = { count: 0, notQueued: 0, ids: new Set(), deps: new Set() }
		if (localSeq <= prefix) return empty
		const ops = (await this.store.getOperationRange(nodeId, prefix + 1, localSeq)).filter(
			(op) => op.nodeId === nodeId && op.sequenceNumber > prefix,
		)
		const terminal = await this.findTerminalRejections(ops.map((op) => op.id))
		const unsynced = ops.filter((op) => !terminal.has(op.id))
		const ids = new Set(unsynced.map((op) => op.id))
		const deps = new Set<string>()
		for (const op of unsynced) {
			for (const dep of op.causalDeps ?? []) if (!ids.has(dep)) deps.add(dep)
		}
		return {
			count: unsynced.length,
			notQueued: unsynced.filter((op) => !this.outboundQueue.has(op.id)).length,
			ids,
			deps,
		}
	}

	/** The adoption schedule (RT-46), from persistence when it keeps one. */
	private async loadSchedule(): Promise<AdoptionScheduleInfo> {
		let schedule = this.memorySchedule
		if (this.syncState?.loadAdoptionSchedule) {
			try {
				schedule = await this.syncState.loadAdoptionSchedule()
			} catch {
				// Unreadable: the in-memory copy decides (at worst an early retry).
			}
		}
		this.scheduleHasParked = Object.keys(schedule.parked).length > 0
		const now = Date.now()
		// Parked in the future: the clock was set back since, and nobody can tell how long ago
		// that was. One early retry is better than waiting for the clock to catch up.
		const parked = Object.fromEntries(
			Object.entries(schedule.parked).map(([nodeId, entry]) => [
				nodeId,
				entry.parkedAtMs > now ? { ...entry, untilMs: now } : entry,
			]),
		)
		return { progress: schedule.progress, parked }
	}

	private async saveSchedule(schedule: AdoptionScheduleInfo): Promise<void> {
		this.memorySchedule = schedule
		this.scheduleHasParked = Object.keys(schedule.parked).length > 0
		try {
			await this.syncState?.saveAdoptionSchedule?.(schedule)
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Saving the adoption schedule failed',
				code: 'ADOPTION_SCHEDULE_FAILED',
			})
		}
	}

	/**
	 * Operations of `nodeId` were stored (RT-46): a parked adoption may have waited for
	 * them, so the progress counter moves; the node itself is no longer parked.
	 */
	private async recordUploadProgress(nodeId: string): Promise<void> {
		if (!this.scheduleHasParked) return
		const schedule = await this.loadSchedule()
		schedule.progress += 1
		delete schedule.parked[nodeId]
		await this.saveSchedule(schedule)
	}

	/** Park the adopted node: it made no progress in this session (RT-46). */
	private async parkAdoption(nodeId: string): Promise<void> {
		const schedule = await this.loadSchedule()
		const now = Date.now()
		const count = (schedule.parked[nodeId]?.count ?? 0) + 1
		const backoff = Math.min(ADOPTION_PARK_MAX_MS, ADOPTION_PARK_BASE_MS * 2 ** (count - 1))
		schedule.parked[nodeId] = {
			progressMark: schedule.progress,
			untilMs: now + backoff,
			count,
			parkedAtMs: now,
		}
		await this.saveSchedule(schedule)
		this.emitter?.emit({
			type: 'sync:local-node',
			nodeId,
			action: 'adoption-parked',
			operationCount: (await this.countUnsyncedOfNode(nodeId)).count,
		})
	}

	/** Forget a drained, non-held local node no live tab uses (bounds the registry). */
	private async forgetDrainedNode(nodeId: string): Promise<void> {
		if (!this.syncState?.forgetLocalNode || !this.store.claimLocalNode) return
		const release = await this.store.claimLocalNode(nodeId)
		if (!release) return
		try {
			await this.syncState.forgetLocalNode(nodeId)
			this.localNodeIds.delete(nodeId)
		} finally {
			release()
		}
	}

	/** Release the lock on an adopted node (RT-40). */
	private endAdoption(): void {
		const release = this.releaseAdoption
		this.releaseAdoption = null
		release?.()
	}

	/**
	 * The operations of a retired local node to ask the server about in this handshake
	 * (shared-browser repair). A retired node is one this database's pinned node moved off:
	 * on a browser shared between accounts, every account's database used to author under
	 * the browser's one device id, so the server's version-vector entry for that node says
	 * nothing about which of THIS database's writes it holds (another database's writes
	 * raised it). Only an id says that: the handshake asks about the node's operations
	 * above its settled prefix (at most {@link MAX_PROBE_OPERATION_IDS}, oldest first, never
	 * a terminally refused one), and {@link repairRetiredNode} handles the answer.
	 *
	 * Only in a session of the store's own node with a signed-in user, for a retired node
	 * bound to that user, and only when the store can re-author into its own node.
	 */
	private async prepareOperationProbe(): Promise<string[]> {
		this.dropPendingProbe()
		this.retiredRepairContinues = false
		if (!this.probeChainContinues) this.probeCursor.clear()
		this.probeChainContinues = false
		const storeNode = this.store.getNodeId()
		const principal = this.sessionPrincipal
		if (this.currentNodeId() !== storeNode) return []
		if (!this.syncState?.listLocalNodes) return []
		const canRepairRetired =
			Boolean(this.config.principal) &&
			typeof principal === 'string' &&
			Boolean(this.store.reauthorIntoOwnNode)
		let claimed: (() => void) | null = null
		try {
			const nodes = await this.syncState.listLocalNodes()
			for (const node of canRepairRetired ? nodes : []) {
				if (node.retired !== true || node.nodeId === storeNode) continue
				if ((node.principal ?? null) !== principal || node.held) continue
				// A tab still open under the retired node (it holds the node's lock) may upload
				// these writes itself: never re-author them under it. Asked again once it is gone.
				claimed = this.store.claimLocalNode
					? await this.store.claimLocalNode(node.nodeId)
					: () => {}
				if (!claimed) continue
				const prefix = (await this.syncState.loadOwnAckedThrough?.(node.nodeId)) ?? 0
				const localSeq = this.store.getVersionVector().get(node.nodeId) ?? 0
				if (localSeq <= prefix) continue
				const range = (await this.store.getOperationRange(node.nodeId, prefix + 1, localSeq))
					.filter((op) => op.nodeId === node.nodeId && op.sequenceNumber > prefix)
					.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
				const terminal = await this.findTerminalRejections(range.map((op) => op.id))
				// Only this database's own writes: an operation it received under the shared
				// node is another database's (it is on the server already; it is settled here).
				const authored = this.syncState.findAuthoredHere
					? await this.syncState.findAuthoredHere(node.nodeId, range)
					: null
				const candidates = range.filter(
					(op) => !terminal.has(op.id) && (authored === null || authored.has(op.id)),
				)
				if (candidates.length === 0) {
					// Nothing there can upload (holes, refused for good, received): settled.
					await this.outboundQueue.replace([...terminal], [])
					await this.syncState.saveOwnAckedThrough?.(node.nodeId, localSeq)
					claimed()
					claimed = null
					continue
				}
				const asked = candidates.slice(0, MAX_PROBE_OPERATION_IDS)
				const more = candidates.length > asked.length
				const last = asked[asked.length - 1]
				const throughSeq = more && last ? last.sequenceNumber : localSeq
				this.pendingProbe = {
					kind: 'retired',
					nodeId: node.nodeId,
					operations: asked,
					throughSeq,
					more,
					refused: range
						.filter((op) => terminal.has(op.id) && op.sequenceNumber <= throughSeq)
						.map((op) => op.id),
					release: claimed,
				}
				claimed = null
				return asked.map((op) => op.id)
			}
			// No retired node to ask about: a node known only from outbound-queue entries.
			// beta.12 queued operations a tab received from the user's other device when it
			// reloaded; registered from those entries, that device's node reads as this
			// database's unassigned writes. The server says by id which it stores: those are
			// settled. Settling needs the server's word that it holds the operation, so an
			// unsent write of this database (the server lacks it) is never settled.
			for (const node of nodes) {
				if (node.fromQueue !== true || node.retired === true || node.accepted) continue
				if (node.nodeId === storeNode) continue
				claimed = this.store.claimLocalNode
					? await this.store.claimLocalNode(node.nodeId)
					: () => {}
				if (!claimed) continue
				const prefix = (await this.syncState.loadOwnAckedThrough?.(node.nodeId)) ?? 0
				const from = Math.max(prefix, this.probeCursor.get(node.nodeId) ?? 0)
				const localSeq = this.store.getVersionVector().get(node.nodeId) ?? 0
				const range =
					localSeq > from
						? (await this.store.getOperationRange(node.nodeId, from + 1, localSeq))
								.filter((op) => op.nodeId === node.nodeId && op.sequenceNumber > from)
								.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
						: []
				// A write the server refused for good is not asked about (it is not held either).
				const terminal = await this.findTerminalRejections(range.map((op) => op.id))
				const candidates = range.filter((op) => !terminal.has(op.id))
				if (candidates.length === 0) {
					claimed()
					claimed = null
					continue
				}
				const asked = candidates.slice(0, MAX_PROBE_OPERATION_IDS)
				const more = candidates.length > asked.length
				const last = asked[asked.length - 1]
				const throughSeq = more && last ? last.sequenceNumber : localSeq
				this.pendingProbe = {
					kind: 'queued',
					nodeId: node.nodeId,
					operations: asked,
					throughSeq,
					more,
					refused: range
						.filter((op) => terminal.has(op.id) && op.sequenceNumber <= throughSeq)
						.map((op) => op.id),
					release: claimed,
				}
				claimed = null
				return asked.map((op) => op.id)
			}
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Reading a retired local node failed',
				code: 'RETIRED_NODE_REPAIR_FAILED',
			})
		}
		claimed?.()
		return []
	}

	/**
	 * The server answered which operations of a node known only from queue entries it
	 * stores (see `prepareOperationProbe`). Those are settled: dropped from the queue, and
	 * the node's settled prefix moves over the stored run from its start (an operation the
	 * server lacks stops it: that one, and what follows, stays held as before). A node with
	 * nothing left is no longer reported as held (the next session forgets it).
	 */
	private async settleQueuedNode(probe: PendingOperationProbe, storedIds: string[]): Promise<void> {
		const syncState = this.syncState
		if (!syncState) return
		try {
			const stored = new Set(storedIds)
			const settled = probe.operations.filter((op) => stored.has(op.id))
			const prefix = (await syncState.loadOwnAckedThrough?.(probe.nodeId)) ?? 0
			// The settled prefix moves over the run that is stored on the server (or refused for
			// good, which is not held either) from its start; a write the server lacks stops it.
			const span = (await this.store.getOperationRange(probe.nodeId, prefix + 1, probe.throughSeq))
				.filter((op) => op.nodeId === probe.nodeId && op.sequenceNumber > prefix)
				.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
			const refused = await this.findTerminalRejections(span.map((op) => op.id))
			let through = prefix
			let complete = true
			for (const op of span) {
				if (!stored.has(op.id) && !refused.has(op.id)) {
					complete = false
					break
				}
				through = op.sequenceNumber
			}
			if (complete) through = Math.max(through, probe.throughSeq)
			// Stored writes after the first one the server lacks cannot move the prefix, so they
			// would still read as held: a durable marker settles each (the fold keeps them).
			await this.recordTerminalRejections(
				settled.filter((op) => op.sequenceNumber > through),
				SETTLED_ON_SERVER_CODE,
			)
			this.probeCursor.set(
				probe.nodeId,
				Math.max(this.probeCursor.get(probe.nodeId) ?? 0, probe.throughSeq),
			)
			const before = await this.countUnsyncedOfNode(probe.nodeId)
			await this.outboundQueue.replace(
				settled.map((op) => op.id),
				[],
			)
			await syncState.saveOwnAckedThrough?.(probe.nodeId, through)
			const after = await this.countUnsyncedOfNode(probe.nodeId)
			const index = this.heldNodeInfos.findIndex((info) => info.nodeId === probe.nodeId)
			if (index >= 0) {
				this.heldPending = Math.max(0, this.heldPending - before.notQueued + after.notQueued)
				if (after.count === 0) {
					this.heldNodeInfos.splice(index, 1)
					this.heldNodeIds.delete(probe.nodeId)
				} else {
					const info = this.heldNodeInfos[index]
					if (info) this.heldNodeInfos[index] = { ...info, operationCount: after.count }
				}
			} else {
				this.otherNodesPending = Math.max(
					0,
					this.otherNodesPending - before.notQueued + after.notQueued,
				)
			}
			this.retiredRepairContinues = probe.more || (await this.moreNodesToProbe(probe.nodeId))
			this.probeChainContinues = this.retiredRepairContinues
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: probe.nodeId,
				action: 'queue-settled',
				operationCount: probe.operations.length,
				storedCount: settled.length,
			})
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Settling a queued local node failed',
				code: 'RETIRED_NODE_REPAIR_FAILED',
			})
		}
	}

	/**
	 * Whether a node other than `justProbed` still has writes `prepareOperationProbe` would ask
	 * about: another retired node of this user, or a queue-only node not yet probed in this
	 * chain. The probe handles one node per handshake, so the chain must go on.
	 */
	private async moreNodesToProbe(justProbed: string | null): Promise<boolean> {
		const syncState = this.syncState
		if (!syncState?.listLocalNodes) return false
		const storeNode = this.store.getNodeId()
		try {
			for (const node of await syncState.listLocalNodes()) {
				if (node.nodeId === storeNode || node.nodeId === justProbed) continue
				const retired = node.retired === true
				if (retired) {
					if ((node.principal ?? null) !== this.sessionPrincipal || node.held) continue
				} else if (node.fromQueue !== true || node.accepted) {
					continue
				}
				const prefix = (await syncState.loadOwnAckedThrough?.(node.nodeId)) ?? 0
				const from = retired ? prefix : Math.max(prefix, this.probeCursor.get(node.nodeId) ?? 0)
				if ((this.store.getVersionVector().get(node.nodeId) ?? 0) > from) return true
			}
		} catch {
			// Unreadable registry: the next ordinary handshake asks again.
		}
		return false
	}

	/** Forget the current handshake's operation probe and release its node's lock. */
	private dropPendingProbe(): void {
		const probe = this.pendingProbe
		this.pendingProbe = null
		probe?.release()
	}

	/**
	 * The server answered which of the retired node's asked operations it stores. Those
	 * are settled: never sent again (they are on the server, under the retired node). The
	 * others never reached the server, or it has lost them (`findLostByServer`: of those, the
	 * ones that would count twice are reported): they are re-authored under the store's own node
	 * (the node-rotation path: new content ids, causal deps rewritten,
	 * `sync:operations-rewritten` with reason `node-rotation`) and upload in this session
	 * as the signed-in user's. The retired node's settled prefix then moves past the asked
	 * range. A server that did not answer (an older one) leaves everything pending:
	 * nothing is re-authored without its word, so nothing reaches it twice.
	 */
	private async repairRetiredNode(msg: HandshakeResponseMessage): Promise<void> {
		const probe = this.pendingProbe
		this.pendingProbe = null
		if (!probe) return
		const answer = msg.operationProbe
		if (probe.kind === 'queued') {
			try {
				if (answer && Array.isArray(answer.stored))
					await this.settleQueuedNode(probe, answer.stored)
			} finally {
				probe.release()
			}
			return
		}
		const reauthor = this.store.reauthorIntoOwnNode?.bind(this.store)
		// What a replaced server lost is offered back first, later in this session: what it takes
		// back as it is needs no copy. The next session asks again (sendLostHistory).
		const recovering =
			isHistoryEpoch(msg.historyEpoch) && (this.historyEpoch?.recovering ?? null) !== null
		if (!answer || !Array.isArray(answer.stored) || !reauthor || recovering) {
			probe.release()
			return
		}
		try {
			const before = await this.countUnsyncedOfNode(probe.nodeId)
			const stored = new Set(answer.stored)
			const absent = probe.operations.filter((op) => !stored.has(op.id))
			const lost = await this.findLostByServer(probe.nodeId, absent)
			const unrecovered = this.store.findCountedTwice?.(lost) ?? new Set(lost.map((op) => op.id))
			const missing = absent.filter((op) => !unrecovered.has(op.id))
			const result =
				missing.length > 0
					? await reauthor(
							probe.nodeId,
							missing.map((op) => op.id),
						)
					: null
			// Stored, refused for good and re-authored alike leave the queue: only the
			// re-authored copies upload.
			await this.outboundQueue.replace(
				[...probe.operations.map((op) => op.id), ...probe.refused],
				result?.operations ?? [],
			)
			if (result) {
				if (result.nodeId === this.store.getNodeId()) {
					await this.withOwnTracking(async () => {
						for (const op of result.operations) this.trackOwnOperation(op, true)
					})
				} else {
					this.localNodeIds.add(result.nodeId)
				}
				if (result.idMapping) this.emitRewritten('node-rotation', result.idMapping)
			}
			const unsent = absent
				.filter((op) => unrecovered.has(op.id))
				.map((op) => ({
					operationId: op.id,
					nodeId: op.nodeId,
					collection: op.collection,
					recordId: op.recordId,
					reason: 'counts-twice' as const,
				}))
			// Noted before the prefix moves over them: from then on nothing else says it.
			await this.noteRepairedHistory(lost, unsent)
			await this.syncState?.saveOwnAckedThrough?.(probe.nodeId, probe.throughSeq)
			const after = await this.countUnsyncedOfNode(probe.nodeId)
			this.otherNodesPending = Math.max(
				0,
				this.otherNodesPending - before.notQueued + after.notQueued,
			)
			// More to ask: this node's next batch, another node's, or the writes re-authored under
			// a fresh node (the node-rotation fallback), which only the next session adopts.
			this.retiredRepairContinues =
				probe.more ||
				Boolean(result && result.nodeId !== this.store.getNodeId()) ||
				(await this.moreNodesToProbe(probe.nodeId))
			this.probeChainContinues = this.retiredRepairContinues
			this.emitter?.emit({
				type: 'sync:local-node',
				nodeId: probe.nodeId,
				action: 'retired-repaired',
				operationCount: probe.operations.length,
				storedCount: probe.operations.length - absent.length,
				reauthoredCount: missing.length,
				...(result ? { reauthoredUnder: result.nodeId } : {}),
				...(unsent.length > 0 ? { unrecovered: unsent } : {}),
			})
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Repairing a retired local node failed',
				code: 'RETIRED_NODE_REPAIR_FAILED',
			})
		} finally {
			probe.release()
		}
	}

	/**
	 * Of a retired node's operations the server lacks, those a server once stored, as far as this
	 * device can tell, and has lost since: it was put back from an older copy. Another device may
	 * hold them. A copy that sets a value, inserts or deletes changes nothing there, so those are
	 * re-authored like the rest; one that counts (`findCountedTwice`) would count again, so it is
	 * not sent, and reported instead.
	 *
	 * Nor can the originals go back. After the restore nothing at the server says whose the
	 * retired node was, so it refuses them as another device's, unless the operator lets devices
	 * return those (`acceptResuppliedHistory`): then the history recovery did, before this.
	 */
	private async findLostByServer(nodeId: string, absent: Operation[]): Promise<Operation[]> {
		const shared = (await this.syncState?.loadOwnSharedThrough?.(nodeId)) ?? 0
		// Sent without an answer to a server that was put back since: it may have passed it on. What
		// was only sent since then never reached a server, or this one would have it.
		const record = this.historyEpoch
		return absent.filter(
			(op) =>
				op.sequenceNumber <= shared ||
				(record?.report && this.outboundQueue.wasSentBefore(op.id, record.epoch)),
		)
	}

	/**
	 * Bring the kept report of the last history recovery up to date once a retired node was
	 * repaired. It names the node's lost operations as `author-only`: they are settled now,
	 * except those in `unsent`.
	 */
	private async noteRepairedHistory(
		lost: readonly Operation[],
		unsent: readonly UnrecoveredOperation[],
	): Promise<void> {
		const record = this.historyEpoch
		if (!record?.report || lost.length === 0) return
		const { unrecovered, unrecoveredCount } = record.report
		const ids = new Set(lost.map((op) => op.id))
		const others = unrecovered.filter((one) => !ids.has(one.operationId))
		// The list may be cut short, the count is not.
		const cut = unrecoveredCount > unrecovered.length
		const settled = cut ? lost.length : unrecovered.length - others.length
		const listed = [...others, ...unsent].slice(0, MAX_REPORTED_UNRECOVERED)
		const report = {
			...record.report,
			unrecovered: listed,
			unrecoveredCount: Math.max(listed.length, unrecoveredCount - settled + unsent.length),
		}
		this.historyEpoch = { ...record, report }
		await this.syncState?.saveHistoryEpoch?.(this.historyEpoch)
	}

	/**
	 * Record an accepted handshake as `nodeId` (RT-38), durably when supported. The server
	 * accepted it for the session's user, so an unbound node is now theirs (RT-50).
	 */
	private async recordNodeAccepted(nodeId: string): Promise<void> {
		this.memoryAcceptedNodes.add(nodeId)
		this.heldNodeIds.delete(nodeId)
		// The node is this user's after all (released and claimed, handed over): writes on.
		if (nodeId === this.store.getNodeId()) this.store.setPinnedNodeOwnedElsewhere?.(false)
		try {
			await this.syncState?.markLocalNodeAccepted?.(nodeId)
			const principal = this.sessionPrincipal
			if (this.config.principal && typeof principal === 'string') {
				await this.syncState?.confirmLocalNodePrincipal?.(nodeId, principal)
			}
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Recording the accepted node failed',
				code: 'NODE_REGISTRY_FAILED',
			})
		}
	}

	/** Which of these operation ids the server refused for good (RT-36). */
	private async findTerminalRejections(operationIds: string[]): Promise<Set<string>> {
		const found = new Set<string>()
		const unknown: string[] = []
		for (const id of operationIds) {
			if (this.terminalRejected.has(id)) found.add(id)
			else unknown.push(id)
		}
		if (unknown.length > 0 && this.syncState?.findTerminalRejections) {
			for (const id of await this.syncState.findTerminalRejections(unknown)) {
				found.add(id)
				this.terminalRejected.add(id)
			}
		}
		return found
	}

	/** Record durable terminal-rejection markers (RT-36). */
	private async recordTerminalRejections(operations: Operation[], code: string): Promise<void> {
		if (operations.length === 0 || NON_TERMINAL_REJECTION_CODES.has(code)) return
		for (const op of operations) this.terminalRejected.add(op.id)
		const rejectedAt = Date.now()
		await this.syncState?.recordTerminalRejections?.(
			operations.map((op) => ({
				operationId: op.id,
				nodeId: op.nodeId,
				sequenceNumber: op.sequenceNumber,
				code,
				rejectedAt,
			})),
		)
	}

	/**
	 * Restart server->client delivery from 0 at the next session, for the requested and the
	 * accepted views. A full resync includes this client's own operations (a resumed one
	 * does not), which is how operations the device lost come back (RT-35).
	 *
	 * INVARIANT: this is serialized with batch handling. Every caller runs inside the message
	 * chain (the handshake response, a rejection) or in `startInternal` after
	 * `await this.messageChain`, so it never overlaps a delivery batch's durable write; the
	 * writer therefore does not re-check after its awaited write (a put-back would add a failure
	 * mode, a restore that itself fails, for a window that does not exist). The callers are
	 * pinned by delivery-progress-writers.test.ts: a new caller fails it until reviewed.
	 */
	private async resetDeliveryForFullResync(otherViews: readonly string[] = []): Promise<void> {
		this.deliveryGeneration++
		const signatures = new Set([
			...otherViews,
			this.deliverySignature(),
			this.deliverySignatureFor(this.config.scopeMap),
		])
		if (this.lastAcceptedScope) signatures.add(this.deliverySignatureFor(this.lastAcceptedScope))
		void this.dropStaging('a full resync was requested')
		this.stagingDisabled = false
		this.stagingFailures = 0
		await this.clearOfflineMarks('reset')
		this.position.moveTo(0)
		for (const signature of signatures) {
			this.setViewWatermark(signature, 0)
			await this.persistDeliveryWatermark(0, signature)
		}
	}

	/**
	 * The server refused an upload with `SEQUENCE_CONFLICT`: it holds another operation of
	 * this node under that number, one this device lost (RT-35: a reload inside the
	 * IndexedDB snapshot window, a restored older copy). Not a refusal of the write: it
	 * gets a fresh number above everything the server holds (same id and content) and is
	 * uploaded again, and the session ends once its uploads are resolved so the next one
	 * resyncs from 0 and fetches the lost operation back.
	 *
	 * @returns Whether the conflict was recovered (false: treat as a plain rejection)
	 */
	private async recoverSequenceConflict(operationId: string): Promise<boolean> {
		const node = this.currentNodeId()
		const op = this.findQueuedOperation(operationId)
		if (
			op &&
			op.nodeId === node &&
			node === this.store.getNodeId() &&
			op.sequenceNumber > this.handshakeOwnEntry &&
			this.store.rotateNodeId
		) {
			return this.recoverFromClone(op)
		}
		const resequence = this.store.resequenceOperation?.bind(this.store)
		if (!op || op.nodeId !== node || !resequence) return false
		const floor = Math.max(this.remoteVector.get(node) ?? 0, op.sequenceNumber)
		// A version-2 op is re-hashed under a new id; queued operations of this node that
		// were never put on the wire (the server cannot hold them) and name it in their
		// causalDeps are rewritten with it (seam 4).
		const unsentDependents = this.outboundQueue
			.getAll()
			.filter(
				(queued) =>
					queued.nodeId === node && queued.id !== op.id && !this.outboundQueue.wasSent(queued.id),
			)
			.map((queued) => queued.id)
		const resequenced = await resequence(op.id, node, floor, unsentDependents)
		const renumbered = resequenced?.operation ?? null
		await this.withOwnTracking(async () => {
			// Out of its batch, so the batch's ack cannot resolve it under the old number.
			await this.outboundQueue.reject(op.id)
			// The old number belongs to the server's operation.
			this.markOwnResolved(op)
			if (renumbered) {
				await this.outboundQueue.enqueue(renumbered)
				this.trackOwnOperation(renumbered, true)
			}
			if (resequenced && resequenced.dependents.length > 0) {
				const previousId = new Map<string, string>()
				for (const [oldId, newId] of Object.entries(resequenced.idMapping)) {
					previousId.set(newId, oldId)
				}
				const oldIds = resequenced.dependents.map((dep) => previousId.get(dep.id) ?? dep.id)
				await this.outboundQueue.replace(oldIds, resequenced.dependents)
				// Same sequence, new id: the tracked id moves with it, or the prefix would
				// wait forever for the old one.
				for (const dependent of resequenced.dependents) {
					const oldId = previousId.get(dependent.id)
					if (oldId) this.ownUnresolved.get(dependent.sequenceNumber)?.delete(oldId)
					this.trackOwnOperation(dependent, true)
				}
			}
			await this.advanceOwnPrefixLocked()
		})
		if (resequenced) {
			const idMapping = { ...resequenced.idMapping }
			if (resequenced.operation.id !== op.id) idMapping[op.id] = resequenced.operation.id
			this.emitRewritten('resequence', idMapping)
		}
		this.emitter?.emit({
			type: 'sync:local-node',
			nodeId: node,
			action: 'history-behind',
			localSequence: op.sequenceNumber,
			serverSequence: floor,
		})
		// A full resync downloads the whole dataset again: at most one per interval
		// (RT-44, a clone this store cannot move away from keeps colliding). A later
		// one is deferred to the first session start after the interval.
		if (monotonicNow() - this.lastFullResyncAt >= FULL_RESYNC_MIN_INTERVAL_MS) {
			this.lastFullResyncAt = monotonicNow()
			await this.resetDeliveryForFullResync()
			this.ownRecoveryPending = true
		} else {
			this.fullResyncDeferred = true
		}
		await this.refreshPendingCount()
		await this.maybeEndSessionForNodeWork()
		return true
	}

	/**
	 * A SEQUENCE_CONFLICT above this session's handshake entry (RT-44): the server held
	 * nothing of this node above that entry when the session began, so the operation now
	 * holding the number was stored during this session, and not by this session. Another
	 * live copy of this database uses the same node id (app data copied to a new machine,
	 * a restored image used alongside the original). Renumbering would only collide again,
	 * and each copy's writes count as the other's own operations (never delivered on a
	 * resumed stream), so this copy moves to a fresh node id: the refused write (refused,
	 * so certainly not stored) and every never-sent one are re-authored under it, the
	 * session ends, and the next one resyncs from 0 to fetch what the other copy wrote.
	 */
	private async recoverFromClone(op: Operation): Promise<boolean> {
		const rotate = this.store.rotateNodeId?.bind(this.store)
		if (!rotate) return false
		const cloned = op.nodeId
		this.emitter?.emit({
			type: 'sync:local-node',
			nodeId: cloned,
			action: 'clone-detected',
			localSequence: op.sequenceNumber,
			serverSequence: this.handshakeOwnEntry,
		})
		// The session belongs to the cloned node: end it before the identity moves, so
		// nothing of the new node is ever uploaded on it.
		this.abandonSession(
			'Another live copy of this database uses the same node id; moving this copy to a new one',
		)
		this.outboundQueue.clearSent([op.id])
		try {
			const staying = await this.rotateUnsent(cloned, rotate)
			await this.resetDeliveryForFullResync()
			if (staying === 0) {
				// Nothing of this copy waits under the cloned node: stop tracking it, so
				// the other copy's writes under it are never taken for unsynced ones.
				await this.syncState?.dropLocalNode?.(cloned)
				this.localNodeIds.delete(cloned)
			}
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: 'kora-oplog',
				message: error instanceof Error ? error.message : 'Moving to a new node id failed',
				code: 'NODE_ROTATION_FAILED',
			})
		}
		await this.refreshPendingCount()
		return true
	}

	/**
	 * End the session when it has done its node work and nothing is in flight:
	 * - an own-history recovery is pending (RT-35: reconnect to resync from 0);
	 * - an adopted node's writes are all stored (RT-40: reconnect as the next node, or
	 *   this tab's own);
	 * - an adopted node stalled (RT-46: the server deferred part of it): it is parked and
	 *   the next session serves another node;
	 * - this tab's own uploads are drained, made progress, and a deferred node is now
	 *   worth retrying (RT-46: its parent was among them, or its park has expired).
	 *
	 * @returns Whether the session was ended
	 */
	private async maybeEndSessionForNodeWork(): Promise<boolean> {
		if (this.state !== 'streaming' && this.state !== 'syncing') return false
		if (this.inFlightUploads.size > 0) return false
		if (this.ownRecoveryPending) {
			this.ownRecoveryPending = false
			this.abandonSession('Resyncing operations of this device that its local database lost')
			return true
		}
		const node = this.currentNodeId()
		if (
			node === this.store.getNodeId() &&
			this.retiredRepairContinues &&
			this.state === 'streaming' &&
			!this.hasUploadable()
		) {
			// The next handshake asks the server about the retired node's next operations.
			this.retiredRepairContinues = false
			this.probeChainContinues = true
			this.abandonSession('Checking more writes of a retired local node with the server')
			return true
		}
		if (node === this.store.getNodeId()) return this.maybeYieldToDeferredNode()
		if (this.state !== 'streaming') return false
		if (this.adoptionStalled) {
			this.adoptionStalled = false
			const epoch = this.sessionEpoch
			await this.parkAdoption(node)
			if (epoch !== this.sessionEpoch || this.currentNodeId() !== node) return true
			this.endAdoption()
			this.abandonSession('An adopted node made no upload progress; serving the other nodes first')
			return true
		}
		if (this.hasUploadable()) return false
		const localSeq = this.store.getVersionVector().get(node) ?? 0
		if (this.ownTrackingNodeId !== node || this.ownAckedThrough < localSeq) return false
		this.emitter?.emit({ type: 'sync:local-node', nodeId: node, action: 'adoption-completed' })
		this.endAdoption()
		this.abandonSession('Uploaded the unsynced writes of a closed tab; reconnecting')
		return true
	}

	/**
	 * This tab's own session: once its uploads are drained and it stored something, end
	 * it when a node deferred at session start is worth retrying now (RT-46), so other
	 * nodes' writes do not wait for an unrelated reconnect. Bounded: each yield needs new
	 * own progress, and a parked node at most once per {@link ADOPTION_YIELD_MIN_MS}.
	 */
	private async maybeYieldToDeferredNode(): Promise<boolean> {
		if (this.state !== 'streaming' || this.deferredAdoptions.length === 0) return false
		if (this.hasUploadable()) return false
		const now = Date.now()
		const schedule = await this.loadSchedule()
		// A park whose backoff ran out is due whatever this session did (RT-53: one retry
		// per backoff). Anything else waits for this tab's own progress (RT-46).
		const progressed = this.sessionAcked > 0
		const ready = this.deferredAdoptions.some((deferred) =>
			deferred.reason === 'causal'
				? progressed
				: now >= deferred.untilMs ||
					now < deferred.parkedAtMs ||
					(progressed &&
						schedule.progress > deferred.progressMark &&
						now - deferred.parkedAtMs >= ADOPTION_YIELD_MIN_MS),
		)
		if (!ready || this.state !== 'streaming' || this.inFlightUploads.size > 0) return false
		this.deferredAdoptions = []
		this.abandonSession(
			"Uploaded this tab's writes; serving another local node that waited for them",
		)
		return true
	}

	private flushQueue(): void {
		if (this.state !== 'streaming') return
		if (this.inFlightUploads.size > 0) return // one streaming batch in flight at a time
		if (this.outboundRetryTimer) return // Transient rejection backoff is active
		if (!this.hasUploadable()) return

		const entry = this.takeUpload()
		if (!entry) return
		void this.sendUpload(entry, { isFinal: true, batchIndex: 0 }).catch(() => {
			if (this.inFlightUploads.get(entry.batch.batchId) === entry) this.returnUpload(entry)
		})
	}

	private startOutboundAckTimer(): void {
		this.clearOutboundAckTimer()
		if (this.outboundAckTimeoutMs <= 0 || this.destroyed) return
		const epoch = this.sessionEpoch
		this.outboundAckTimer = setTimeout(() => {
			void this.handleOutboundAckTimeout(epoch)
		}, this.outboundAckTimeoutMs)
	}

	private clearOutboundAckTimer(): void {
		if (!this.outboundAckTimer) return
		clearTimeout(this.outboundAckTimer)
		this.outboundAckTimer = null
	}

	private scheduleOutboundRetry(): void {
		if (this.outboundRetryTimer || !this.hasUploadable() || this.destroyed) return
		const delay = Math.min(
			this.outboundRetryMaxDelayMs,
			this.outboundRetryBaseDelayMs * 2 ** this.outboundRetryAttempt,
		)
		this.outboundRetryAttempt += 1
		this.outboundRetryTimer = setTimeout(() => {
			this.outboundRetryTimer = null
			if (this.state === 'streaming') this.flushQueue()
		}, delay)
	}

	private clearOutboundRetryTimer(): void {
		if (!this.outboundRetryTimer) return
		clearTimeout(this.outboundRetryTimer)
		this.outboundRetryTimer = null
	}

	/** No ack arrived in time: return every batch in flight and reconnect. */
	private async handleOutboundAckTimeout(epoch: number): Promise<void> {
		this.outboundAckTimer = null
		if (epoch !== this.sessionEpoch || this.inFlightUploads.size === 0) return

		const batchIds = [...this.inFlightUploads.keys()].join(', ')
		this.sessionEpoch++
		this.returnAllInFlightUploads()
		await this.refreshPendingCount()

		if (this.state === 'disconnected') return

		const reason = `Timed out waiting for acknowledgment of outbound batch ${batchIds}`
		try {
			await this.transport.disconnect()
		} finally {
			this.ensureDisconnected()
			this.emitter?.emit({ type: 'sync:disconnected', reason })
		}
	}

	private handleAwarenessUpdate(msg: AwarenessUpdateMessage): void {
		const awarenessMessage: AwarenessMessage = {
			type: 'awareness',
			clientId: msg.clientId,
			states: wireToAwarenessStates(msg.states),
		}
		this.awarenessManager.handleRemoteMessage(awarenessMessage)
	}

	private handleTransportClose(reason: string): void {
		this.rejectKeyRequests(reason)
		this.rejectHistoryReplies(reason)
		this.clearHandshakeTimer()
		this.dropPendingProbe()
		this.clearOutboundRetryTimer()
		this.awarenessManager.stopCleanupTimer()
		// Presence lasts only while connected: the others are no longer known.
		this.awarenessManager.clearRemoteStates()
		// Return in-flight batches to the queue: nothing unacknowledged is resolved.
		this.sessionEpoch++
		this.returnAllInFlightUploads()

		if (this.schemaBlocked) {
			return
		}

		if (this.state !== 'disconnected') {
			this.emitter?.emit({ type: 'sync:disconnected', reason })
			this.transitionTo('disconnected')
			this.notifyStatusChange()
		}
	}

	private handleTransportError(err: Error): void {
		// A transport error ends the session; close the transport so the socket is
		// released before any reconnect opens another (SYNC-5).
		if (this.state !== 'disconnected') {
			this.awarenessManager.stopCleanupTimer()
			this.awarenessManager.clearRemoteStates()
			this.transitionTo('error')
			this.emitter?.emit({ type: 'sync:disconnected', reason: err.message })
			this.transitionTo('disconnected')
			this.sessionEpoch++
			this.returnAllInFlightUploads()
			this.rejectHistoryReplies(err.message)
			void this.closeTransportQuietly()
			this.notifyStatusChange()
		}
	}

	private transitionTo(newState: SyncState): void {
		const validTargets = VALID_TRANSITIONS[this.state]
		if (!validTargets.includes(newState)) {
			throw new SyncError(`Invalid sync state transition: ${this.state} → ${newState}`, {
				from: this.state,
				to: newState,
			})
		}
		const previous = this.state
		this.state = newState
		// A write made while the session was being closed can still have been taken for upload,
		// after the others went back to the queue. Nothing resolves it any more, and it would
		// hold up every upload of the next session.
		if (newState === 'disconnected') this.returnAllInFlightUploads()
		// Diagnostics are emitted while connected only: a disconnected engine owns no
		// interval (a stopped Node client must be able to exit). Started here, before the
		// listeners run, so a listener that ends the session stops them again.
		if (newState === 'disconnected') this.metricsCollector.recordDisconnected()
		else if (newState === 'syncing' && previous === 'handshaking') {
			this.metricsCollector.recordConnected()
		}
		for (const listener of [...this.stateListeners]) {
			try {
				listener(newState)
			} catch {
				// A listener must never break a state transition.
			}
		}
		if (newState === 'syncing' && previous === 'handshaking') {
			// A handshake was accepted (a connect or a reconnect): the blob channel can carry
			// requests again, so pending pulls are re-sent. In a microtask, so no re-send
			// runs inside this transition, and only if the session is still live then.
			queueMicrotask(() => {
				if (this.state === 'syncing' || this.state === 'streaming') {
					this.blobChunkChannel.notifyReady()
				}
			})
		}
	}

	private setSerializerWireFormat(format: WireFormat): void {
		if (typeof this.serializer.setWireFormat === 'function') {
			this.serializer.setWireFormat(format)
		}
	}

	/**
	 * Upload predicate: the UPLINK scope only, never query subsets (SYNC-1). Query
	 * subsets describe what this client wants to download; the server authorizes
	 * uploads independently of the client's downloaded view.
	 */
	private async operationAllowedForUpload(op: Operation): Promise<boolean> {
		// Fast path: the bare operation already carries the scope fields.
		if (this.matchesUplinkScope(op)) {
			return true
		}
		// A partial update or delete may not restate the scope fields. Backfill the
		// record's current fields before deciding, so an in-scope edit to an
		// unrelated field is never dropped.
		const fullRecord = await this.readRecordForBackfill(op)
		if (!fullRecord) {
			return false
		}
		return this.matchesUplinkScope(op, fullRecord)
	}

	/**
	 * Record a local operation that the uplink scope refuses, so it is visible to
	 * the app instead of silently diverging from the server. Operations on
	 * collections that are not synced in either direction are local-only by design
	 * and are not recorded.
	 *
	 * Such an operation counts as resolved for the contiguous acknowledged prefix: it is
	 * recorded here and never uploaded (W3 step 2).
	 */
	private async recordOutOfUplinkScope(op: Operation): Promise<void> {
		const uplink = this.activeUplinkScope
		if (!uplink) return
		// Local-only means the CLIENT leaves the collection out: its own scope map, or, with
		// none, the schema's synced collections. A synced collection the server's grant
		// omits is a refusal to surface, never a silent local fork (RT-89: a token-auth
		// grant that named no collection dropped every write with status "synced").
		const requested = this.config.scopeMap
		const syncsCollection =
			uplink[op.collection] !== undefined ||
			this.activeScope?.[op.collection] !== undefined ||
			(requested !== undefined
				? requested[op.collection] !== undefined
				: (this.config.syncedCollections?.includes(op.collection) ?? false))
		if (!syncsCollection) return

		const message = `Operation on "${op.collection}" record "${op.recordId}" is outside this client's upload scope and was not sent to the server. The local change is not synced; roll it back or move the record back into scope.`
		await this.rejectedStorage.record({
			operationId: op.id,
			collection: op.collection,
			recordId: op.recordId,
			code: OUT_OF_UPLINK_SCOPE,
			message,
			retriable: false,
			rejectedAt: Date.now(),
		})
		this.emitter?.emit({
			type: 'sync:operation-rejected',
			operationId: op.id,
			collection: op.collection,
			recordId: op.recordId,
			code: OUT_OF_UPLINK_SCOPE,
			message,
			retriable: false,
		})
	}

	/**
	 * Whether an operation falls inside the uplink scope. Query subsets never apply to
	 * uploads (SYNC-1), and nothing applies to inbound operations: the client applies
	 * what the server delivered (SYNC-2).
	 */
	private matchesUplinkScope(op: Operation, fullRecord?: Record<string, unknown> | null): boolean {
		// A client judging its own local view may trust previousData: this is not a
		// cross-tenant visibility decision (the server judges those on its own rows).
		return operationMatchesScope(op, this.activeUplinkScope, fullRecord, {
			includePreviousData: true,
		})
	}

	private async readRecordForBackfill(op: Operation): Promise<Record<string, unknown> | null> {
		if (!this.store.readRecordFields) {
			return null
		}
		try {
			return await this.store.readRecordFields(op.collection, op.recordId)
		} catch {
			return null
		}
	}

	private async persistDeltaCursor(cursor: DeltaCursor | null): Promise<void> {
		if (!this.syncState?.saveDeltaCursor) {
			return
		}
		await this.syncState.saveDeltaCursor(cursor)
	}

	private async persistDeliveryWatermark(
		watermark: number,
		signature = this.deliverySignature(),
		completion?: OfflineCompletion,
	): Promise<void> {
		if (!this.syncState?.saveDeliveryWatermark) {
			return
		}
		await this.syncState.saveDeliveryWatermark(signature, watermark, completion)
	}

	private scheduleQuerySubsetReconnect(): void {
		if (this.querySubsetReconnectTimer) {
			clearTimeout(this.querySubsetReconnectTimer)
		}

		this.querySubsetReconnectTimer = setTimeout(() => {
			this.querySubsetReconnectTimer = null
			// The change was armed while disconnected, or before the handshake went out: the
			// session already asked for this view, and tearing it down would repeat the handshake.
			if (
				this.handshakeSubsetsKey === null ||
				JSON.stringify(this.getActiveQuerySubsets()) === this.handshakeSubsetsKey
			) {
				return
			}
			if (this.state === 'streaming' || this.state === 'syncing' || this.state === 'handshaking') {
				void this.reconnectForQuerySubsets().catch(() => {
					// The app's retry policy sees the failed attempt (onAttemptSettled).
				})
			}
		}, 500)
	}

	private async reconnectForQuerySubsets(): Promise<void> {
		await this.reconnect()
	}
}

/** A usable history epoch in a handshake response. */
function isHistoryEpoch(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= MAX_HISTORY_EPOCH_LENGTH
}

/**
 * Upload order inside a batch: by node, then sequence. For this device's own operations
 * sequence order is a causal order (each local op follows the ones before it), and it
 * makes the server's "processed through sequence n" ack an exact prefix of the batch.
 */
function compareForUpload(a: Operation, b: Operation): number {
	if (a.nodeId !== b.nodeId) return a.nodeId < b.nodeId ? -1 : 1
	return a.sequenceNumber - b.sequenceNumber
}

// --- Awareness wire format conversion helpers ---

/**
 * Convert internal awareness states to wire format for transport.
 */
function awarenessStatesToWire(
	states: Record<number, AwarenessState | null>,
): Record<string, AwarenessStateWire | null> {
	const wire: Record<string, AwarenessStateWire | null> = {}
	for (const [clientId, state] of Object.entries(states)) {
		if (state === null) {
			wire[clientId] = null
		} else {
			const wireState: AwarenessStateWire = {
				user: { ...state.user },
			}
			if (state.cursor) {
				wireState.cursor = { ...state.cursor }
			}
			wire[clientId] = wireState
		}
	}
	return wire
}

/**
 * Convert wire format awareness states to internal representation.
 */
function wireToAwarenessStates(
	wire: Record<string, AwarenessStateWire | null>,
): Record<number, AwarenessState | null> {
	const states: Record<number, AwarenessState | null> = {}
	for (const [clientId, wireState] of Object.entries(wire)) {
		if (wireState === null) {
			states[Number(clientId)] = null
		} else {
			const state: AwarenessState = {
				user: { ...wireState.user },
			}
			if (wireState.cursor) {
				state.cursor = { ...wireState.cursor }
			}
			states[Number(clientId)] = state
		}
	}
	return states
}

/**
 * The explicit authoritative ids a handshake response revokes (RT-81), read structurally
 * (the field is optional, protocol v2).
 */
function revokedAuthoritativeIds(msg: unknown): string[] {
	const revoked = (msg as { revokedAuthoritativeNodeIds?: unknown }).revokedAuthoritativeNodeIds
	return Array.isArray(revoked)
		? revoked.filter((id): id is string => typeof id === 'string' && !isServerNodeId(id))
		: []
}

/**
 * The schema transforms of an engine: its own `operationTransforms`, or the store's.
 * Both sides must use the same list, because the store folds what the engine judges
 * (transforms at fold time, RT-84): a mismatch is refused at construction.
 */
function resolveOperationTransforms(
	config: SyncConfig,
	store: SyncStore,
): readonly OperationTransform[] {
	const own = config.operationTransforms
	const stores = store.getOperationTransforms?.()
	if (own === undefined) return stores ?? []
	if (stores !== undefined) {
		const version = config.schemaVersion ?? DEFAULT_SCHEMA_VERSION
		if (
			operationTransformsFingerprint(version, own) !==
			operationTransformsFingerprint(version, stores)
		) {
			throw new SyncError(
				'The sync engine and the local store were given different operationTransforms. The store folds every operation through its transforms (transforms at fold time); pass the same list to both (createApp does).',
				{ engineTransforms: own.length, storeTransforms: stores.length },
			)
		}
	}
	return own
}

/** Map a key-service response to the keyring's reply, or the error it stands for. */
function keyServiceReply(message: EncryptionKeyResponseMessage): KeyServiceReply {
	if (message.status === 'ok' || message.status === 'conflict') {
		return {
			status: message.status,
			record: message.record,
			...(Array.isArray(message.knownKeyIds)
				? {
						knownKeyIds: message.knownKeyIds.filter(
							(keyId): keyId is string => typeof keyId === 'string',
						),
					}
				: {}),
		}
	}
	const codes: Record<Exclude<EncryptionKeyResponseStatus, 'ok' | 'conflict'>, string> = {
		forbidden: 'KEY_SERVICE_FORBIDDEN',
		invalid: 'KEY_RECORD_REFUSED',
		unsupported: 'KEY_SERVICE_UNSUPPORTED',
		throttled: 'KEY_SERVICE_THROTTLED',
	}
	throw new EncryptionKeyError(
		message.message ?? `The sync server refused the key request (${message.status}).`,
		{ code: codes[message.status] },
	)
}

/**
 * A batch's retractions with the stream position each applies at (the number of the
 * batch's operations before it), in stream order. A position from an older server
 * (absent) is 0; one that is not a whole number in range is clamped to the batch, so
 * a malformed value never skips a retraction.
 */
/** The scratch replica of a staged initial stream (see `applyBatchIntoStaging`). */
interface ActiveStaging {
	replica: BulkReplication
	/** The delivery view the stream belongs to. */
	signature: string
	/** The durable (live) watermark the stream began from. */
	liveWatermark: number
	/** The position the staged stream has reached. */
	watermark: number
	/** Operations applied into the replica so far. */
	operations: number
	/** The last access-rules key a staged batch announced. */
	rulesKey: string | null
	/** The signed-in user the stream was requested for: a replica never merges for another. */
	principal: string | null | undefined
}

/**
 * What a staged delivery batch produced: its application, the replica it was applied into
 * (re-checked by the handler before it counts the batch) and whether that replica has been
 * merged into the live database (then the live database holds it, whatever happens next).
 */
interface StagedBatchOutcome {
	application: DeliveryBatchApplication
	staging: ActiveStaging
	merged: boolean
}

/** Where a delivery batch was received (see `handleOperationBatch`). */
interface DeliveryContext {
	epoch: number
	connection: number
	signature: string
	principal: string | null | undefined
	staging: ActiveStaging | null
	watermark: number
	generation: number
	accessRulesKey: string | null
}

/** What `commitDeliveryProgress` is asked to do (the only writer of the delivery position). */
type ProgressChange =
	/** Only validate the context (nothing is written). */
	| { kind: 'check' }
	/** The rules key no longer vouches for what the device holds: a full download begins. */
	| { kind: 'distrust' }
	| { kind: 'withhold' }
	/** Re-acknowledge a retransmitted batch that lies below the watermark. */
	| { kind: 'reack'; messageId: string }
	/** The durable advance, inside the apply transaction that carries the batch (live or replica). */
	| {
			kind: 'write-in-transaction'
			batch: ProgressBatch
			watermark: number
			quarantined: QuarantinedOperation[]
			completion?: OfflineCompletion
			anchor?: string
	  }
	/** The durable advance outside an apply transaction (per-operation path, legacy batches). */
	| {
			kind: 'write'
			watermark: number | null
			quarantined: QuarantinedOperation[]
			completion?: OfflineCompletion
			anchor?: string
			/** The sync state to write into (the replica's, for an empty staged batch). */
			syncState?: SyncStatePersistence
			signature?: string
	  }
	/** The replica merge: the durable write of a staged stream, keyed to the replica's signature. */
	| { kind: 'merge'; staging: ActiveStaging; completion?: OfflineCompletion; prefix: boolean }
	/** In-memory position, view cache, access-rules key and acknowledgment after a durable advance. */
	| {
			kind: 'publish'
			watermark: number | null
			/** Staged (not merged) batch: only the replica's in-memory position moves. */
			stagedInto?: ActiveStaging
			/** The batch was merged into the live database from this replica. */
			mergedFrom?: ActiveStaging
			accessRulesKey?: string | null
			anchor?: string
			isFinal: boolean
			/** The device's newest own write, once the batch narrowed its view. */
			ownSequence?: number
			ack: { messageId: string; lastSequenceNumber: number }
	  }

/** The part of an open apply transaction the delivery position is written through. */
interface ProgressBatch {
	saveQuarantine(
		entries: QuarantinedOperation[],
		progress?: {
			signature: string
			watermark: number
			completion?: OfflineCompletion
			anchor?: string
		},
	): Promise<void>
	saveDeliveryWatermark(
		signature: string,
		watermark: number,
		completion?: OfflineCompletion,
		anchor?: string,
	): Promise<void>
}

/**
 * The anchor that goes with `watermark`: it names the server's newest operation at or below the
 * batch's `max`, so it belongs to a watermark of exactly that.
 */
function anchorOf(msg: OperationBatchMessage, watermark: number): { anchor?: string } {
	return typeof msg.deliveryAnchor === 'string' && watermark === msg.maxDeliverySequence
		? { anchor: msg.deliveryAnchor }
		: {}
}

/** The outcome of `commitDeliveryProgress`. */
interface ProgressResult {
	/** `stale`: the position the change belongs to is gone; nothing was written, acknowledged or published. */
	status: 'committed' | 'stale'
	/** For a `merge` change: the replica merge outcome. */
	merge?: BulkReplicationMergeResult
	/** For a `merge` change: the merge threw (reported, and converted to unmergeable). */
	thrown?: boolean
	/** For a `merge` change: the replica was dropped while it merged. */
	superseded?: boolean
}

/** Thrown inside an apply transaction whose context went stale: the transaction rolls back. */
class StaleDeliveryBatch extends Error {
	constructor() {
		super('The delivery position moved while the batch was applied')
		this.name = 'StaleDeliveryBatch'
	}
}

/** What applying a batch did (see `handleOperationBatch`). */
interface DeliveryBatchApplication {
	/** Operations applied (or harmless duplicates), as applied (decrypted). */
	received: Operation[]
	/** Operations not applied, to be (or already) recorded in the quarantine. */
	quarantined: QuarantinedOperation[]
	/** Every operation and retraction was applied, a duplicate, or quarantined. */
	fullyApplied: boolean
	/** The quarantine rows and the watermark advance are already committed (C3). */
	progressCommitted: boolean
	/** The position the batch was received at moved while it was applied: it counts for nothing. */
	stale?: true
}

/**
 * Thrown inside a one-transaction delivery batch (C3) to roll it back: something in it
 * would not be fully applied, so the batch is applied operation by operation instead.
 */
class DeliveryBatchFallback extends Error {
	constructor() {
		super('The delivery batch is applied operation by operation')
		this.name = 'DeliveryBatchFallback'
	}
}

/** Whether `error` is the store's "closed" error: a closed store is a shutdown or a drop, not a failure. */
function isStoreNotOpen(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'STORE_NOT_OPEN'
}

function orderRetractions(
	retractions: readonly ScopeRetraction[],
	operationCount: number,
): Array<{ retraction: ScopeRetraction; position: number }> {
	return retractions
		.map((retraction, index) => {
			const raw = retraction.afterOperations
			const position =
				typeof raw === 'number' && Number.isFinite(raw)
					? Math.min(Math.max(Math.floor(raw), 0), operationCount)
					: 0
			return { retraction, position, index }
		})
		.sort((a, b) => a.position - b.position || a.index - b.index)
		.map(({ retraction, position }) => ({ retraction, position }))
}

/**
 * The delivery positions of a delivery batch's operations, or undefined when the server
 * sent none or they do not match the operations (an older server, a relay).
 */
function deliveryPositions(msg: OperationBatchMessage): number[] | undefined {
	const positions = msg.operationSequences
	if (msg.maxDeliverySequence === undefined || !Array.isArray(positions)) return undefined
	if (positions.length !== msg.operations.length) return undefined
	return positions.every((position) => typeof position === 'number' && Number.isFinite(position))
		? positions
		: undefined
}

/** A retraction's delivery position, when the server sent a usable one. */
function retractionPosition(retraction: ScopeRetraction): number | undefined {
	const position = retraction.deliverySequence
	return typeof position === 'number' && Number.isFinite(position) ? position : undefined
}

/** A write refused because a newer build of the app took over this database (version gate). */
function isBuildSuperseded(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { code?: unknown }).code === 'BUILD_SUPERSEDED'
	)
}
