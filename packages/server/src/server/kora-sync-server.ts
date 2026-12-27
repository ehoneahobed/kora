import { finalizeSchema, registerAccessCompiler } from '@korajs/core'
import type { BlobRef, KoraEventEmitter, Operation, OperationTransform } from '@korajs/core'
import { KoraError, SyncError, generateUUIDv7, isBlobRef } from '@korajs/core'
import { SimpleEventEmitter } from '@korajs/core/internal'
import type { AwarenessUpdateMessage, MessageSerializer, YjsDocUpdateMessage } from '@korajs/sync'
import { MAX_HISTORY_EPOCH_LENGTH } from '@korajs/sync'
import {
	HTTP_SYNC_SESSION_HEADER,
	JsonMessageSerializer,
	SYNC_PROTOCOL_VERSION,
} from '@korajs/sync'
import { version as SERVER_PACKAGE_VERSION } from '../../package.json'
import { type AccessApi, createAccessApi } from '../access/access-api'
import { assertAccessRulesSupported } from '../access/access-guard'
import {
	type ApplyServerOperationOptions,
	type ApplyServerOperationResult,
	applyServerOperation,
} from '../apply/apply-server-operation'
import type { OperationValidator } from '../apply/operation-validator'
import { NoAuthProvider } from '../auth/no-auth'
import { type AwarenessAudience, AwarenessRelay } from '../awareness/awareness-relay'
import { PresenceRecords, presenceRecordKey } from '../awareness/presence-records'
import { ServerMetricsCollector } from '../diagnostics/server-metrics-collector'
import { EncryptionKeyService } from '../encryption/key-record-service'
import type { Logger } from '../logging/structured-logger'
import { createDefaultLogger } from '../logging/structured-logger'
import {
	type ReadHttpRequest,
	type ReadHttpResponse,
	ReadThroughService,
} from '../read/read-through'
import { BlobAccessIndex } from '../richtext/blob-access-index'
import { BlobChunkRelay, type BlobChunkRelayStats } from '../richtext/blob-chunk-relay'
import { YjsDocRelay } from '../richtext/yjs-doc-relay'
import {
	type AwarenessCursorTarget,
	ClientSession,
	DEFAULT_DELIVERY_BATCH_BYTES,
} from '../session/client-session'
import { DownloadTurns, type StoreDownloadTurns } from '../session/download-turns'
import { LinePaces, linePaceTargetMs } from '../session/receiver-pace'
import {
	CombinedRateLimiter,
	DEFAULT_MAX_OPS_PER_MINUTE,
	DEFAULT_USER_BUDGET_MULTIPLIER,
	type IngestRateLimiter,
	SessionRateLimiter,
} from '../session/session-operation-limits'
import type { FullResyncTarget, MaterializedRecord, ServerStore } from '../store/server-store'
import type { StoreInsights } from '../store/store-insights'
import { HttpServerTransport } from '../transport/http-server-transport'
import { CLOSE_CODE_SERVICE_RESTART, type ServerTransport } from '../transport/server-transport'
import {
	DEFAULT_MAX_HANDSHAKE_BYTES,
	DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
	DEFAULT_WS_MAX_BUFFERED_BYTES,
	WsServerTransport,
	type WsWebSocket,
} from '../transport/ws-server-transport'
import type {
	AuthContext,
	AuthProvider,
	HttpSyncRequest,
	HttpSyncResponse,
	KoraSyncServerConfig,
	ServerStatus,
	TerminateSessionsFilter,
} from '../types'
import { Deadline } from './deadline'
import {
	type CommitHookFailure,
	type OperationsCommittedContext,
	type OperationsCommittedHandler,
	OperationsCommittedHooks,
	describeError,
} from './operations-committed'
import { type ProductionHttpRouteContext, createRouteContext } from './route-context'

/**
 * Default connection ceiling (SRV-6). Unlimited before beta.13; a bound keeps a flood
 * of idle or half-open sockets from exhausting memory and file descriptors. 0 means
 * unlimited.
 */
export const DEFAULT_MAX_CONNECTIONS = 10_000
/** Default interval of the application-level heartbeat message (LMS #12). */
export const DEFAULT_APP_HEARTBEAT_INTERVAL_MS = 25_000
/**
 * Upper bound on remembered per-node rate limiters. A flood of fresh node ids cannot
 * grow the map past it; the least recently used entries go first.
 */
const MAX_TRACKED_RATE_LIMITERS = 100_000
/** Window of the per-node ingest rate limiter. */
const RATE_LIMIT_WINDOW_MS = 60_000

/**
 * The limiter tracked under `key` in `map`, created on first use. Re-inserted on every
 * use so the map's insertion order is least-recently-used order, and bounded by
 * {@link MAX_TRACKED_RATE_LIMITERS}.
 */
function trackedLimiter(
	map: Map<string, { limiter: SessionRateLimiter; lastUsedAtMs: number }>,
	key: string,
	perMinute: number,
): SessionRateLimiter {
	const now = Date.now()
	const existing = map.get(key)
	if (existing) {
		existing.lastUsedAtMs = now
		map.delete(key)
		map.set(key, existing)
		return existing.limiter
	}
	const limiter = new SessionRateLimiter(perMinute, RATE_LIMIT_WINDOW_MS)
	map.set(key, { limiter, lastUsedAtMs: now })
	while (map.size > MAX_TRACKED_RATE_LIMITERS) {
		const oldest = map.keys().next().value
		if (oldest === undefined) break
		map.delete(oldest)
	}
	return limiter
}
const DEFAULT_BATCH_SIZE = 100
const DEFAULT_SCHEMA_VERSION = 1
const DEFAULT_HOST = '0.0.0.0'
const DEFAULT_PATH = '/'
const DEFAULT_RELAY_RETRANSMIT_INTERVAL_MS = 2000
const DEFAULT_DELIVERY_POLL_INTERVAL_MS = 2000
/** How often expired memberships are ended with a server write (access rules). */
const DEFAULT_ACCESS_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_HTTP_SESSION_IDLE_TIMEOUT_MS = 2 * 60_000
/** Default interval between re-validations of live sessions' credentials (RT-18). */
export const DEFAULT_SESSION_REVALIDATION_INTERVAL_MS = 30_000
/** Bytes of randomness in a server-issued HTTP session id (256 bits). */
const HTTP_SESSION_ID_BYTES = 32
/** Default largest WebSocket message accepted (the ws library default is 100 MiB). */
export const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024

/**
 * The `ws` permessage-deflate setting for a `perMessageDeflate` config value (LMS #11).
 * `true`/omitted: compress messages of 1 KiB or more with no compression context kept
 * between messages (bounded memory per connection); `false`: off; an object: as is.
 *
 * @internal Shared by the standalone server and `createProductionServer`.
 */
export function resolvePerMessageDeflate(
	option: boolean | Record<string, unknown> | undefined,
): false | Record<string, unknown> {
	if (option === false) return false
	if (option === undefined || option === true) {
		return {
			threshold: 1024,
			serverNoContextTakeover: true,
			clientNoContextTakeover: true,
			zlibDeflateOptions: { level: 6, memLevel: 8 },
			concurrencyLimit: 10,
		}
	}
	return option
}

/**
 * Minimal interface for a ws.WebSocketServer instance.
 * Allows dependency injection for testing without importing ws directly.
 */
export interface WsServerLike {
	on(event: string, listener: (...args: unknown[]) => void): void
	close(callback?: (err?: Error) => void): void
	address(): { port: number } | string | null
}

/**
 * Constructor type for creating a WebSocket server.
 */
export type WsServerConstructor = new (options: {
	port?: number
	host?: string
	path?: string
	maxPayload?: number
	perMessageDeflate?: false | Record<string, unknown>
}) => WsServerLike

function validateIntervalOption(name: string, value: number): number {
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
		throw new SyncError(`${name} must be a non-negative integer number of milliseconds`, {
			[name]: value,
		})
	}
	return value
}

/** How often a connected device's activity is saved, so a crash loses at most this much of it. */
const DEVICE_ACTIVITY_INTERVAL_MS = 60_000

/** The store methods a forced full resync needs, all three (`KoraSyncServer.forceFullResync`). */
const FULL_RESYNC_STORE_METHODS = [
	'requestFullResync',
	'getFullResyncState',
	'completeFullResync',
] as const satisfies ReadonlyArray<keyof ServerStore>

/**
 * Self-hosted sync server. Accepts WebSocket connections from clients,
 * handles the sync protocol, stores operations, and relays changes
 * between connected clients.
 *
 * Two modes of operation:
 * 1. **Standalone**: Call `start()` with a port — creates its own WebSocket server.
 * 2. **Attach**: Call `handleConnection(transport)` — attach to an existing HTTP server.
 */
export class KoraSyncServer {
	private readonly store: ServerStore
	private readonly auth: AuthProvider | null
	private readonly serializer: MessageSerializer
	private readonly emitter: KoraEventEmitter | null
	private readonly maxConnections: number
	private readonly batchSize: number
	private readonly relayRetransmitIntervalMs: number
	private readonly deliveryPollIntervalMs: number
	private readonly schemaVersion: number
	private readonly supportedSchemaVersions: { min: number; max: number }
	private readonly operationTransforms: OperationTransform[]
	/** The store's re-fold for the configured transforms (RT-84), awaited by start(). */
	private storeTransformsReady: Promise<void> | undefined
	private readonly port: number | undefined
	private readonly host: string
	private readonly path: string
	private readonly logger: Logger
	private readonly metrics: ServerMetricsCollector

	private readonly awarenessRelay = new AwarenessRelay()
	/** Reads the records presence cursors name, for every session (F16). */
	private readonly presenceRecords: PresenceRecords
	/** The record each session's current presence cursor names (F16). */
	private readonly presenceTargets = new Map<
		string,
		{ collection: string; recordId: string; key: string }
	>()
	/** The sessions whose presence cursor names each record, by record key. */
	private readonly presenceTargetsByKey = new Map<string, Set<string>>()
	/**
	 * Audience re-decisions running, one per record: a write while one runs marks it
	 * dirty, so it reads again and the last decision applied is always from a read that
	 * began after the last write (never an older read finishing late).
	 */
	private readonly presenceRefreshes = new Map<string, { dirty: boolean }>()
	private readonly yjsDocRelay = new YjsDocRelay()
	private readonly blobChunkRelay: BlobChunkRelay
	/** Wrapped encryption key records (ENC-1, D4b), persisted in the server store. */
	private readonly encryptionKeys: EncryptionKeyService
	/** Which blob hashes each download scope may obtain (RT-1). */
	private readonly blobAccess: BlobAccessIndex
	private readonly persistBlobChunk:
		| ((hash: string, bytes: Uint8Array) => Promise<void> | void)
		| null
	private readonly maxOperationBytes: number | undefined
	private readonly maxOpsPerMinute: number | undefined
	/** Per-principal ingest budget per minute; 0 when disabled. */
	private readonly maxOpsPerMinutePerUser: number
	private readonly allowLegacyAnonymousClaims: boolean | undefined
	private readonly deviceNodeHandover: boolean | undefined
	private readonly unscopedSharing: 'warn' | 'allow' | 'refuse' | undefined
	private readonly accessSweepIntervalMs: number
	private accessSweepTimer: ReturnType<typeof setInterval> | null = null
	/**
	 * Change who belongs to which group (access rules): `grant`, `revoke`, `transfer`
	 * and `sweepExpired`. Each is a server write to the memberships collection or a
	 * group record, so it is logged, synced and moves the membership index atomically.
	 */
	readonly access: AccessApi
	/** `onOperationsCommitted` handlers, called after every committed batch. */
	private readonly committedHooks: OperationsCommittedHooks
	private readonly anonymousClaimTtlMs: number | undefined
	private readonly maxOpsPerBatch: number | undefined
	private readonly historyEpoch: string | undefined
	private readonly acceptResuppliedUntil: number | undefined
	private readonly maxScopePredicateValues: number | undefined
	private readonly maxSyncQueries: number | undefined
	private readonly maxQueuedMessages: number | undefined
	private readonly maxQueuedBytes: number | undefined
	private readonly maxYjsUpdatesPerMinute: number | undefined
	private readonly maxYjsUpdateBytes: number | undefined
	private readonly maxMessageBytes: number
	private readonly maxHandshakeBytes: number
	private readonly heartbeatIntervalMs: number
	private readonly appHeartbeatIntervalMs: number
	private readonly encryptionPolicy:
		| { required: boolean; allowPlaintextMigration?: boolean }
		| undefined
	private readonly handshakeTimeoutMs: number | undefined
	private readonly maxBufferedBytes: number
	private readonly deliveryHighWaterBytes: number | undefined
	private readonly deliveryMaxUnackedBytes: number | undefined
	private readonly deliveryBatchBytes: number | undefined
	private downloadTurns: StoreDownloadTurns
	private readonly linePaces: LinePaces
	private readonly perMessageDeflate: false | Record<string, unknown>
	/**
	 * Ingest rate limiters by device node id, shared by that node's sessions so a
	 * reconnect does not reset the budget (SRV-6). Entries idle past the window are
	 * dropped by the background tick; insertion order doubles as LRU order.
	 */
	private readonly rateLimiters = new Map<
		string,
		{ limiter: SessionRateLimiter; lastUsedAtMs: number }
	>()
	/**
	 * Ingest budgets by authenticated principal, shared by every node of that user, so
	 * minting node ids does not multiply the per-node budget. Expired like the node map.
	 */
	private readonly userRateLimiters = new Map<
		string,
		{ limiter: SessionRateLimiter; lastUsedAtMs: number }
	>()
	private readonly blobLimits: NonNullable<KoraSyncServerConfig['blobLimits']>
	private readonly validateOperation: OperationValidator | undefined
	private readonly koraContext: ProductionHttpRouteContext
	/** The read-through endpoint (`POST <syncPath>/read`). */
	private readonly readThrough: ReadThroughService
	private lastAccessStateKey: string | undefined
	private readonly sessions = new Map<string, ClientSession>()
	/**
	 * HTTP long-poll sessions by their server-issued, high-entropy id (RT-2). Each is
	 * bound to the principal that opened it; every request must re-authenticate as it.
	 */
	private readonly httpSessions = new Map<string, HttpSessionEntry>()
	/** Internal ClientSession id -> HTTP session id, for cleanup on close. */
	private readonly httpSessionIdBySession = new Map<string, string>()
	private readonly httpSessionIdleTimeoutMs: number
	// The @korajs/server package version, reported by getStatus() and /health so
	// operators can tell which release is deployed. Read from package.json (inlined by
	// the build), never hand-maintained. Not used for protocol negotiation.
	private readonly serverVersion: string = SERVER_PACKAGE_VERSION
	private wsServer: WsServerLike | null = null
	private running = false
	/**
	 * Periodic tick that retransmits relay batches connected clients have not
	 * acknowledged, so a relay dropped by a lossy transport is redelivered instead of
	 * leaving that client with a permanent version-vector gap (a lost operation).
	 */
	private relayRetransmitTimer: ReturnType<typeof setInterval> | null = null
	private deliveryPollTimer: ReturnType<typeof setInterval> | null = null
	private lastObservedDeliverySequence = 0
	private deliveryPollInFlight = false
	/** The last check for records folded with another plan found some (check again). */
	private refoldPending = true
	private refoldFailures = 0
	private refoldRetryAt = 0
	/**
	 * Re-validates every live session's credential against the auth provider, so a
	 * revocation persisted by ANOTHER server instance (whose in-process revocation
	 * listeners never reach this one) still ends the session here (RT-18).
	 */
	private deviceActivityTimer: ReturnType<typeof setInterval> | null = null
	/** Set once {@link drain} was called: what new work is refused with. */
	private refusal: { readonly code: string; readonly message: string } | null = null
	private readonly sessionRevalidationIntervalMs: number
	private sessionRevalidationTimer: ReturnType<typeof setInterval> | null = null
	private lastSessionRevalidationAtMs = 0
	private sessionRevalidationInFlight: Promise<number> | null = null
	/** Unsubscribes from the auth provider's revocation feed (AUTH-11). */
	private revocationUnsubscribe: (() => void) | null = null
	/**
	 * Relay operations a client never acknowledged before it disconnected, buffered by
	 * client node id so they can be redelivered on its next connection. Bounded per
	 * node and expired by age so a client that never returns cannot grow this forever.
	 */
	private readonly orphanedRelaysByNode = new Map<
		string,
		{ ops: Operation[]; bufferedAtMs: number }
	>()
	private static readonly MAX_ORPHANED_RELAY_OPS_PER_NODE = 5000
	private static readonly ORPHANED_RELAY_TTL_MS = 5 * 60_000

	constructor(config: KoraSyncServerConfig) {
		this.store = config.store
		this.presenceRecords = new PresenceRecords(config.store)
		// A schema defined by a lite `defineSchema` is completed here, explicitly: a bundle that
		// tree-shakes the module-level registration must not leave the server without access rules.
		registerAccessCompiler()
		const configured = this.store.getSchema()
		if (configured) finalizeSchema(configured)
		const storeSchemaVersion = this.store.getSchema()?.version
		// Access rules are judged against the store's membership index (custom stores
		// may not keep one).
		assertAccessRulesSupported(this.store.getSchema(), this.store)
		if (
			config.schemaVersion !== undefined &&
			storeSchemaVersion !== undefined &&
			config.schemaVersion !== storeSchemaVersion
		) {
			throw new SyncError('Sync schema version does not match the configured store schema.', {
				syncSchemaVersion: config.schemaVersion,
				storeSchemaVersion,
			})
		}
		this.auth = config.auth ?? null
		this.serializer = config.serializer ?? new JsonMessageSerializer()
		this.emitter = config.emitter ?? null
		this.maxConnections = config.maxConnections ?? DEFAULT_MAX_CONNECTIONS
		this.batchSize = config.batchSize ?? DEFAULT_BATCH_SIZE
		this.relayRetransmitIntervalMs = validateIntervalOption(
			'relayRetransmitIntervalMs',
			config.relayRetransmitIntervalMs ?? DEFAULT_RELAY_RETRANSMIT_INTERVAL_MS,
		)
		this.deliveryPollIntervalMs = validateIntervalOption(
			'deliveryPollIntervalMs',
			config.deliveryPollIntervalMs ?? DEFAULT_DELIVERY_POLL_INTERVAL_MS,
		)
		this.schemaVersion = config.schemaVersion ?? storeSchemaVersion ?? DEFAULT_SCHEMA_VERSION
		this.supportedSchemaVersions = config.supportedSchemaVersions ?? {
			min: this.schemaVersion,
			max: this.schemaVersion,
		}
		this.operationTransforms = config.operationTransforms ?? [
			...(this.store.getOperationTransforms?.() ?? []),
		]
		// Transforms run at fold time (RT-84): the store folds every operation as the
		// server schema reads it, with exactly the transforms sessions judge with.
		if (config.operationTransforms !== undefined && this.store.setOperationTransforms) {
			const ready = this.store.setOperationTransforms(this.operationTransforms)
			this.storeTransformsReady = ready
			// Surfaced by start(); logged here for attach mode (handleConnection only).
			ready.catch((error: unknown) => {
				this.logger.log({
					timestamp: Date.now(),
					level: 'error',
					event: 'server.operation_transforms_failed',
					details: { message: error instanceof Error ? error.message : String(error) },
				})
			})
		}
		this.port = config.port
		this.host = config.host ?? DEFAULT_HOST
		this.path = config.path ?? DEFAULT_PATH
		this.logger = config.logger ?? createDefaultLogger()
		// Extra partition fields for the delivery visibility index: the store folds them into
		// its plan and rebuilds the index when they change.
		if (config.deliveryPartitions !== undefined && this.store.setDeliveryPartitions) {
			this.store.setDeliveryPartitions(config.deliveryPartitions).catch((error: unknown) => {
				this.logger.log({
					timestamp: Date.now(),
					level: 'error',
					event: 'server.delivery_partitions_failed',
					details: { message: error instanceof Error ? error.message : String(error) },
				})
			})
		}
		this.metrics = config.metricsCollector ?? new ServerMetricsCollector()
		this.committedHooks = new OperationsCommittedHooks((failure) =>
			this.reportCommitHookFailure(failure),
		)
		if (config.onOperationsCommitted) {
			this.committedHooks.add(config.onOperationsCommitted)
		}
		this.metrics.setSchemaVersion(this.schemaVersion)
		this.blobLimits = config.blobLimits ?? {}
		this.blobAccess = new BlobAccessIndex(
			this.store,
			config.resolveBlobChunk ?? null,
			undefined,
			undefined,
			(manifestHash, error) =>
				this.logger.log({
					timestamp: Date.now(),
					level: 'error',
					event: 'blob.manifest_unreadable',
					error: error instanceof Error ? error.message : String(error),
					details: { manifestHash },
				}),
		)
		this.encryptionKeys = new EncryptionKeyService(this.store)
		this.blobChunkRelay = new BlobChunkRelay(
			config.resolveBlobChunk,
			{
				canReadFromStore: (requesterId, hash) => this.sessionMayReadStoredBlob(requesterId, hash),
				canForward: (requesterId, targetId, hash) =>
					this.mayForwardBlobRequest(requesterId, targetId, hash),
				observeVerifiedBytes: (hash, bytes) => this.blobAccess.observeVerifiedBytes(hash, bytes),
				// Access rules that went out of force during the read or the peer round trip.
				mayReceive: (sessionId) => this.sessions.get(sessionId)?.isStreaming() === true,
			},
			{
				...(this.blobLimits.maxPendingRequestsPerSession !== undefined
					? { maxPendingPerSession: this.blobLimits.maxPendingRequestsPerSession }
					: {}),
				...(this.blobLimits.pendingRequestTtlMs !== undefined
					? { pendingTtlMs: this.blobLimits.pendingRequestTtlMs }
					: {}),
			},
			this.logger,
		)
		this.sessionRevalidationIntervalMs = validateIntervalOption(
			'sessionRevalidationIntervalMs',
			config.sessionRevalidationIntervalMs ?? DEFAULT_SESSION_REVALIDATION_INTERVAL_MS,
		)
		this.httpSessionIdleTimeoutMs = validateIntervalOption(
			'httpSessionIdleTimeoutMs',
			config.httpSessionIdleTimeoutMs ?? DEFAULT_HTTP_SESSION_IDLE_TIMEOUT_MS,
		)
		this.maxMessageBytes = config.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
		if (
			config.maxHandshakeBytes !== undefined &&
			(!Number.isSafeInteger(config.maxHandshakeBytes) || config.maxHandshakeBytes < 1)
		) {
			throw new SyncError('maxHandshakeBytes must be a positive integer', {
				maxHandshakeBytes: config.maxHandshakeBytes,
			})
		}
		this.maxHandshakeBytes = Math.min(
			config.maxHandshakeBytes ?? DEFAULT_MAX_HANDSHAKE_BYTES,
			// 0 is no limit to ws.
			this.maxMessageBytes > 0 ? this.maxMessageBytes : Number.POSITIVE_INFINITY,
		)
		this.heartbeatIntervalMs = validateIntervalOption(
			'heartbeatIntervalMs',
			config.heartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
		)
		this.appHeartbeatIntervalMs = validateIntervalOption(
			'appHeartbeatIntervalMs',
			config.appHeartbeatIntervalMs ?? DEFAULT_APP_HEARTBEAT_INTERVAL_MS,
		)
		this.encryptionPolicy = config.encryption ? { ...config.encryption } : undefined
		this.handshakeTimeoutMs =
			config.handshakeTimeoutMs === undefined
				? undefined
				: validateIntervalOption('handshakeTimeoutMs', config.handshakeTimeoutMs)
		this.maxBufferedBytes = config.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES
		this.deliveryHighWaterBytes = config.deliveryHighWaterBytes
		this.deliveryMaxUnackedBytes = config.deliveryMaxUnackedBytes
		if (
			config.deliveryBatchBytes !== undefined &&
			(!Number.isSafeInteger(config.deliveryBatchBytes) || config.deliveryBatchBytes < 1)
		) {
			throw new SyncError('deliveryBatchBytes must be a positive integer', {
				deliveryBatchBytes: config.deliveryBatchBytes,
			})
		}
		this.deliveryBatchBytes = config.deliveryBatchBytes
		this.linePaces = new LinePaces(
			config.deliveryBatchBytes ?? DEFAULT_DELIVERY_BATCH_BYTES,
			linePaceTargetMs(this.appHeartbeatIntervalMs),
		)
		this.downloadTurns = new DownloadTurns(config.fullDownloads).forStore('')
		this.perMessageDeflate = resolvePerMessageDeflate(config.perMessageDeflate)
		this.persistBlobChunk = config.persistBlobChunk ?? null
		this.maxOperationBytes = config.maxOperationBytes
		this.maxOpsPerMinute = config.maxOpsPerMinute
		if (
			config.maxOpsPerMinutePerUser !== undefined &&
			(!Number.isSafeInteger(config.maxOpsPerMinutePerUser) || config.maxOpsPerMinutePerUser < 0)
		) {
			throw new Error(
				`maxOpsPerMinutePerUser must be a non-negative integer (0 disables the per-user budget), got ${String(config.maxOpsPerMinutePerUser)}.`,
			)
		}
		this.maxOpsPerMinutePerUser =
			config.maxOpsPerMinutePerUser ??
			(config.maxOpsPerMinute ?? DEFAULT_MAX_OPS_PER_MINUTE) * DEFAULT_USER_BUDGET_MULTIPLIER
		this.allowLegacyAnonymousClaims = config.allowLegacyAnonymousClaims
		this.deviceNodeHandover = config.deviceNodeHandover
		this.unscopedSharing = config.unscopedSharing
		if (config.experimentalAccessRules !== undefined) {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'server.option_deprecated',
				details: {
					option: 'experimentalAccessRules',
					message:
						'experimentalAccessRules is no longer needed: a schema that declares access rules is always enforced. Remove the option.',
				},
			})
		}
		this.accessSweepIntervalMs = validateIntervalOption(
			'accessSweepIntervalMs',
			config.accessSweepIntervalMs ?? DEFAULT_ACCESS_SWEEP_INTERVAL_MS,
		)
		this.anonymousClaimTtlMs = config.anonymousClaimTtlMs
		if (
			config.maxOpsPerBatch !== undefined &&
			(!Number.isInteger(config.maxOpsPerBatch) || config.maxOpsPerBatch < 1)
		) {
			throw new SyncError('maxOpsPerBatch must be a positive integer', {
				maxOpsPerBatch: config.maxOpsPerBatch,
			})
		}
		this.maxOpsPerBatch = config.maxOpsPerBatch
		if (
			config.historyEpoch !== undefined &&
			(typeof config.historyEpoch !== 'string' ||
				config.historyEpoch.length === 0 ||
				config.historyEpoch.length > MAX_HISTORY_EPOCH_LENGTH)
		) {
			throw new SyncError(
				`historyEpoch must be a string of 1 to ${String(MAX_HISTORY_EPOCH_LENGTH)} characters`,
				{ historyEpoch: config.historyEpoch },
			)
		}
		this.historyEpoch = config.historyEpoch
		this.acceptResuppliedUntil = resupplyDeadline(config)
		if (
			config.maxScopePredicateValues !== undefined &&
			(!Number.isInteger(config.maxScopePredicateValues) || config.maxScopePredicateValues < 1)
		) {
			throw new SyncError('maxScopePredicateValues must be a positive integer', {
				maxScopePredicateValues: config.maxScopePredicateValues,
			})
		}
		this.maxScopePredicateValues = config.maxScopePredicateValues
		if (
			config.maxSyncQueries !== undefined &&
			(!Number.isInteger(config.maxSyncQueries) || config.maxSyncQueries < 1)
		) {
			throw new SyncError('maxSyncQueries must be a positive integer', {
				maxSyncQueries: config.maxSyncQueries,
			})
		}
		this.maxSyncQueries = config.maxSyncQueries
		for (const [name, value] of [
			['maxQueuedMessages', config.maxQueuedMessages],
			['maxQueuedBytes', config.maxQueuedBytes],
		] as const) {
			if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
				throw new SyncError(`${name} must be a positive integer`, { [name]: value })
			}
		}
		this.maxQueuedMessages = config.maxQueuedMessages
		this.maxQueuedBytes = config.maxQueuedBytes
		for (const [name, value] of [
			['maxYjsUpdatesPerMinute', config.maxYjsUpdatesPerMinute],
			['maxYjsUpdateBytes', config.maxYjsUpdateBytes],
		] as const) {
			if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
				throw new SyncError(`${name} must be a positive integer`, { [name]: value })
			}
		}
		this.maxYjsUpdatesPerMinute = config.maxYjsUpdatesPerMinute
		this.maxYjsUpdateBytes = config.maxYjsUpdateBytes
		this.validateOperation = config.validateOperation
		// One trusted data-plane context, shared by custom HTTP routes (via
		// production-server) and by the operation validator. It holds no per-request
		// state; the closures only reach back into `this` when actually invoked.
		this.koraContext = createRouteContext(this, this.store)
		this.access = createAccessApi(this.koraContext, this.store, () => this.store.getSchema())

		// If no external emitter was provided, create an internal one for
		// subscribing to session events for metrics and logging.
		if (!this.emitter) {
			this.emitter = new SimpleEventEmitter()
		}

		this.readThrough = new ReadThroughService({
			store: this.store,
			auth: this.auth,
			logger: this.logger,
			schemaVersion: this.schemaVersion,
			encryptionRequired: this.encryptionPolicy?.required === true,
			maxScopePredicateValues: this.maxScopePredicateValues,
			options: config.readThrough,
		})

		this.ensureRevocationSubscribed()
	}

	/**
	 * Answer one read-through request (`POST <syncPath>/read`): a query answered from the
	 * server's current rows, under exactly the grant a sync session would stream to the same
	 * credential (first-visit parity, `docs/api/server.md`).
	 *
	 * The request is authenticated like a handshake and never trusted for its scope: the
	 * grant comes from the credential and the access rules, and a query's own `where` can
	 * only narrow it. `createProductionServer` mounts this at `<syncPath>/read`; a server
	 * built on `KoraSyncServer` directly mounts it itself, on any HTTP framework.
	 *
	 * @param request - The request as the HTTP host read it
	 * @returns The status, JSON body and headers to send (never throws)
	 */
	handleReadRequest(request: ReadHttpRequest): Promise<ReadHttpResponse> {
		return this.readThrough.handle(request)
	}

	/**
	 * The principal a request's bearer token is cached as, or null (the HTTP host gives cached
	 * principals their own body slots).
	 * @internal Used by the production server.
	 */
	cachedReadPrincipal(authorization: string | undefined): { userId: string } | null {
		return this.readThrough.cachedPrincipal(authorization)
	}

	/**
	 * Follow the auth provider's revocation feed, when it has one, so revoking a
	 * device or user ends its live sessions without any wiring by the app.
	 */
	private ensureRevocationSubscribed(): void {
		if (this.revocationUnsubscribe || !this.auth?.onRevoke) return
		this.revocationUnsubscribe = this.auth.onRevoke((event) => {
			this.terminateSessions({
				...(event.userId !== undefined ? { userId: event.userId } : {}),
				...(event.deviceId !== undefined ? { deviceId: event.deviceId } : {}),
			})
		})
	}

	/**
	 * End live sync sessions whose credential was revoked (AUTH-11).
	 *
	 * Each matching session receives a retriable `AUTH_REVOKED` (or `AUTH_EXPIRED`)
	 * error and is closed. The client refreshes its credentials and re-handshakes,
	 * so the server authenticates it again: a still-valid device reconnects, a
	 * revoked one is refused. Sessions still in their handshake are refused as soon
	 * as their principal is known.
	 *
	 * `createKoraAuthServer().bindSyncServer(server)` calls this on device revoke,
	 * sign-out, password reset or change, and admin revoke. A provider exposing
	 * `onRevoke` (the built-in one does) is followed automatically.
	 *
	 * @param filter - `userId` ends every session of that user; with `deviceId`,
	 *   only that device's sessions. At least one of the two is required.
	 * @returns The number of established sessions that were closed
	 *
	 * @example
	 * ```typescript
	 * server.terminateSessions({ userId: 'u1', deviceId: 'laptop' })
	 * ```
	 */
	terminateSessions(filter: TerminateSessionsFilter): number {
		if (filter.userId === undefined && filter.deviceId === undefined) {
			throw new KoraError(
				'terminateSessions needs a userId or a deviceId; refusing to end every session.',
				'INVALID_TERMINATE_FILTER',
				{ fix: 'Pass { userId } to end a user, or { userId, deviceId } to end one device.' },
			)
		}
		// Reads authenticate per request, so a revoked credential must also leave the read
		// endpoint's auth cache (a device-only filter cannot be mapped to a token: drop all).
		this.readThrough.evictAuth(filter.userId)
		const code = filter.code ?? 'AUTH_REVOKED'
		let terminated = 0
		for (const session of [...this.sessions.values()]) {
			if (session.terminateIfMatches(filter, code)) terminated++
		}
		if (terminated > 0) {
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'sessions.terminated',
				count: terminated,
				details: {
					code,
					...(filter.userId !== undefined ? { userId: filter.userId } : {}),
					...(filter.deviceId !== undefined ? { deviceId: filter.deviceId } : {}),
				},
			})
		}
		return terminated
	}

	/**
	 * Admin release of a device node id (RT-5). The next principal to handshake with
	 * this node id claims it, even when the node already has operation history.
	 *
	 * Use it to hand over operation history written before node claims existed (an
	 * upgrade from beta.12, where nobody may adopt such a node until it is released),
	 * or to reassign a lost device's node id. Live sessions on that node id are ended
	 * with a retriable `NODE_RELEASED` error so the handover starts clean.
	 *
	 * @param nodeId - The device node id to release
	 * @returns True when the node had a claim or history to release; false when it
	 *   was unknown or the store does not support node claims
	 *
	 * @example
	 * ```typescript
	 * await server.releaseNodeClaim('0190a1b2-...')
	 * ```
	 */
	async releaseNodeClaim(nodeId: string): Promise<boolean> {
		if (!this.store.releaseNodeClaim) return false
		const released = await this.store.releaseNodeClaim(nodeId)
		if (released) {
			for (const session of [...this.sessions.values()]) {
				if (session.getClientNodeId() === nodeId && session.getState() !== 'connected') {
					session.endForNodeRelease()
				}
			}
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'node_claim.released',
				nodeId,
			})
		}
		return released
	}

	/**
	 * Make a user's devices, or one device, download everything again: each one's next
	 * handshake restarts server-to-client delivery from 0 (the path a server restored
	 * from an older backup already uses), and this instance's live sessions are ended
	 * with a retriable `RESYNC_REQUIRED` so they reconnect now. The request is stored, so
	 * a device that is offline, or connected to another instance, resyncs when it next
	 * connects. A device keeps a separate watermark for each delivery view (scope and
	 * query subsets) and streams under one at a time, so the request is done per view:
	 * once the device acknowledges a view's restarted stream, that view is done, and any
	 * other view restarts when the device next streams under it. A later request applies
	 * to every view again.
	 *
	 * Use it to repair devices that kept records a fixed bug should have removed: a full
	 * replay against the fixed server re-applies the stream in order (for example, a
	 * record that left the device's view is retracted again). Re-scoping does not repair
	 * them, because it judges records by the values the device holds.
	 *
	 * Applies to clients that track a delivery watermark (1.0.0-beta.5 and later). Older
	 * clients use the version-vector delta, which never re-sends what they hold.
	 *
	 * @param target - `userId`: every device of that user; `nodeId`: one device node.
	 *   At least one is required.
	 * @returns The number of live sessions this instance ended (each reconnects and resyncs)
	 * @throws {KoraError} `INVALID_RESYNC_TARGET` without a user or node id;
	 *   `FULL_RESYNC_UNSUPPORTED` when the store does not implement all of
	 *   `requestFullResync`, `getFullResyncState` and `completeFullResync`
	 *
	 * @example
	 * ```typescript
	 * await server.forceFullResync({ userId: 'u1' })
	 * await server.forceFullResync({ nodeId: '0190a1b2-...' })
	 * ```
	 */
	async forceFullResync(target: FullResyncTarget): Promise<number> {
		if (target.userId === undefined && target.nodeId === undefined) {
			throw new KoraError(
				'forceFullResync needs a userId or a nodeId; refusing to resync every device.',
				'INVALID_RESYNC_TARGET',
				{ fix: 'Pass { userId } for every device of a user, or { nodeId } for one device.' },
			)
		}
		// Recording a request is useless unless the handshake can read it and record its
		// completion: without the read, sessions would end and never restart; without the
		// completion, the device would restart at every connection.
		const store = this.store
		const missing = FULL_RESYNC_STORE_METHODS.filter(
			(method) => typeof store[method] !== 'function',
		)
		if (missing.length > 0 || !store.requestFullResync) {
			throw new KoraError(
				`This server store cannot run a full resync: it does not implement ${missing.join(', ')}.`,
				'FULL_RESYNC_UNSUPPORTED',
				{
					missing,
					fix: 'Implement requestFullResync, getFullResyncState and completeFullResync together, or use the built-in Memory, SQLite or Postgres server store.',
				},
			)
		}
		// The store assigns the token from one counter every instance shares: a later
		// request always has a larger one, so a device that completed an earlier request
		// resyncs again.
		await store.requestFullResync(target)
		let ended = 0
		for (const session of [...this.sessions.values()]) {
			if (session.getState() === 'closed') continue
			const userId = session.getPrincipal()?.userId
			const matches =
				(target.userId !== undefined && userId === target.userId) ||
				(target.nodeId !== undefined && session.getClientNodeId() === target.nodeId)
			if (!matches) continue
			session.endForFullResync()
			ended++
		}
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'sessions.full_resync_requested',
			count: ended,
			details: {
				...(target.userId !== undefined ? { userId: target.userId } : {}),
				...(target.nodeId !== undefined ? { nodeId: target.nodeId } : {}),
			},
		})
		return ended
	}

	/**
	 * The handshake's check for a stored full-resync request that this device has not
	 * completed (see {@link forceFullResync}).
	 */
	private async fullResyncFor(
		userId: string | null,
		nodeId: string,
		view: string,
	): Promise<(() => void) | null> {
		if (!this.store.getFullResyncState || !this.store.completeFullResync) return null
		const state = await this.store.getFullResyncState(userId, nodeId, view)
		const requested = state.requested
		if (requested === null || (state.done !== null && state.done >= requested)) return null
		return () => {
			this.store.completeFullResync?.(nodeId, requested, view).catch((error: unknown) => {
				// Not recorded: the device resyncs once more at its next handshake.
				this.logger.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'sessions.full_resync_record_failed',
					nodeId,
					details: { error: error instanceof Error ? error.message : String(error) },
				})
			})
		}
	}

	/**
	 * Take turns for full downloads together with other servers of this process.
	 *
	 * @internal For `createSharedServer`, before the server takes a connection.
	 */
	shareDownloadTurns(turns: StoreDownloadTurns): void {
		this.downloadTurns = turns
	}

	/**
	 * Start the background work (delivery poll, relay retransmit, session revalidation,
	 * expired-membership sweep) without waiting for the first connection. Attach-mode
	 * hosts such as `createProductionServer` call it when they start; it is idempotent.
	 */
	startBackgroundWork(): void {
		this.ensureBackgroundTimersStarted()
	}

	private ensureBackgroundTimersStarted(): void {
		if (this.refusal) return
		if (this.relayRetransmitIntervalMs > 0 && !this.relayRetransmitTimer) {
			this.relayRetransmitTimer = setInterval(() => {
				this.retransmitPendingRelays(this.relayRetransmitIntervalMs)
			}, this.relayRetransmitIntervalMs)
			this.relayRetransmitTimer.unref?.()
		}

		if (this.deliveryPollIntervalMs > 0 && !this.deliveryPollTimer) {
			this.deliveryPollTimer = setInterval(() => {
				void this.pollDeliveryLog()
			}, this.deliveryPollIntervalMs)
			this.deliveryPollTimer.unref?.()
		}

		if (
			this.accessSweepIntervalMs > 0 &&
			!this.accessSweepTimer &&
			this.store.getSchema()?.access
		) {
			this.accessSweepTimer = setInterval(() => {
				this.access.sweepExpired().catch((error: unknown) => {
					this.logger.log({
						timestamp: Date.now(),
						level: 'warn',
						event: 'access.sweep_failed',
						details: { error: error instanceof Error ? error.message : String(error) },
					})
				})
			}, this.accessSweepIntervalMs)
			this.accessSweepTimer.unref?.()
		}

		if (!this.deviceActivityTimer) {
			this.deviceActivityTimer = setInterval(() => {
				for (const session of this.sessions.values()) void this.recordDeviceActivity(session)
			}, DEVICE_ACTIVITY_INTERVAL_MS)
			this.deviceActivityTimer.unref?.()
		}
		if (
			this.sessionRevalidationIntervalMs > 0 &&
			!this.sessionRevalidationTimer &&
			this.auth !== null &&
			!(this.auth instanceof NoAuthProvider)
		) {
			this.sessionRevalidationTimer = setInterval(() => {
				this.revalidateSessionsInBackground()
			}, this.sessionRevalidationIntervalMs)
			this.sessionRevalidationTimer.unref?.()
		}
	}

	/** Operator statistics only: a failure here is logged and can never affect a sync. */
	private async recordDeviceActivity(session: ClientSession): Promise<void> {
		const nodeId = session.getClientNodeId()
		if (!nodeId || !this.store.recordDeviceActivity) return
		try {
			await this.store.recordDeviceActivity({
				nodeId,
				seenAt: Date.now(),
				protocolVersion: session.getClientProtocolVersion() ?? null,
				deliveryWatermark: session.getConfirmedDeliveryPosition(),
			})
		} catch (error) {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'device_activity.failed',
				details: { message: error instanceof Error ? error.message : String(error) },
			})
		}
	}

	/**
	 * How file chunk requests were answered since this server started: served (from the central
	 * store or a peer), not held by anyone, throttled, and errors. Counts only.
	 */
	getFileDeliveryStats(): BlobChunkRelayStats {
		return this.blobChunkRelay.getStats()
	}

	/** Statistics for operators, with no record values. Null when the store can't produce them. */
	async getInsights(): Promise<StoreInsights | null> {
		return (await this.store.getStoreInsights?.(Date.now())) ?? null
	}

	/**
	 * Re-validate the credential of every live session with the auth provider and end
	 * the sessions whose credential is no longer accepted (RT-18).
	 *
	 * Revocations are persisted by the auth stores (token, device and per-user
	 * cut-offs), but `onRevoke` listeners only run in the process that handled the
	 * revocation. Every instance therefore re-checks its own live sessions
	 * periodically (`sessionRevalidationIntervalMs`, default 30 seconds, also driven by
	 * the delivery poll tick) by authenticating the session's credential again. A
	 * session whose credential is refused, or now resolves to another principal, gets
	 * a retriable `AUTH_REVOKED` (or `AUTH_EXPIRED`) and is closed. A provider error
	 * (for example the auth database is unreachable) ends nothing: it is logged and the
	 * next pass retries, so an outage does not disconnect every client.
	 *
	 * @returns The number of sessions ended by this pass
	 *
	 * @example
	 * ```typescript
	 * // After revoking through another instance's admin API:
	 * await server.revalidateSessions()
	 * ```
	 */
	revalidateSessions(): Promise<number> {
		if (this.sessionRevalidationInFlight) return this.sessionRevalidationInFlight
		const run = (async (): Promise<number> => {
			this.lastSessionRevalidationAtMs = Date.now()
			// Sessions re-resolve their grants against the provider now; so must reads.
			this.readThrough.evictAuth()
			let terminated = 0
			for (const session of [...this.sessions.values()]) {
				const outcome = await session.revalidateCredential()
				if (outcome === 'terminated') terminated++
				if (outcome === 'error') {
					this.logger.log({
						timestamp: Date.now(),
						level: 'warn',
						event: 'session.revalidation_failed',
						sessionId: session.getSessionId(),
					})
				}
			}
			if (terminated > 0) {
				this.logger.log({
					timestamp: Date.now(),
					level: 'info',
					event: 'sessions.terminated',
					count: terminated,
					details: { code: 'AUTH_REVOKED', reason: 'revalidation' },
				})
			}
			return terminated
		})()
		this.sessionRevalidationInFlight = run
		const settled = (): void => {
			if (this.sessionRevalidationInFlight === run) this.sessionRevalidationInFlight = null
		}
		run.then(settled, settled)
		return run
	}

	/** A pass nobody awaits (a timer): a failure is logged, never an unhandled rejection. */
	private revalidateSessionsInBackground(): void {
		this.revalidateSessions().catch((error: unknown) => {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.revalidation_failed',
				details: { error: error instanceof Error ? error.message : String(error) },
			})
		})
	}

	/**
	 * Re-resolve one user's grant on every live session of that user now, instead of
	 * waiting for the next revalidation pass (`sessionRevalidationIntervalMs`). Call it
	 * after a membership change the auth provider's grant depends on: an invitation
	 * accepted, a collaborator removed, a role changed.
	 *
	 * Each of the user's sessions re-authenticates its credential with the provider. A
	 * session whose resolved download or upload scope changed ends with a retriable
	 * `SCOPE_CHANGED`; its client reconnects at once and receives the new grant. A
	 * narrowed grant applies the client's `scopeExit` policy at that handshake
	 * (`'retract'` hides the rows that left the scope), and the device's unsynced writes
	 * outside the new upload scope are refused. A session still in its handshake
	 * re-checks as soon as it is established, so a grant read before the change never
	 * outlives this call. Sessions whose grant did not change are kept.
	 *
	 * Only this process's sessions are refreshed. Other instances apply the change at
	 * their next revalidation pass, or call this too (for example from a pub/sub
	 * message).
	 *
	 * @param userId - The user whose grant changed (the auth provider's `userId`)
	 * @returns The number of sessions this call ended
	 *
	 * @example
	 * ```typescript
	 * await removeCollaborator(documentId, bobId)
	 * await server.refreshScopes(bobId)
	 * ```
	 */
	async refreshScopes(userId: string): Promise<number> {
		if (typeof userId !== 'string' || userId.length === 0) {
			throw new KoraError(
				'refreshScopes needs the user id whose grant changed.',
				'INVALID_REFRESH_SCOPES_USER',
				{ fix: 'Pass the userId your auth provider returns for that user.' },
			)
		}
		// The read endpoint builds its grant from the cached authentication, so a changed grant
		// must not be served from it: forget the user's entries before anything re-resolves.
		this.readThrough.evictAuth(userId)
		let terminated = 0
		for (const session of [...this.sessions.values()]) {
			const outcome = await session.refreshScopes(userId)
			if (outcome === 'terminated') terminated++
			if (outcome === 'error') {
				this.logger.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'session.revalidation_failed',
					sessionId: session.getSessionId(),
					details: { reason: 'refreshScopes', userId },
				})
			}
		}
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'sessions.scopes_refreshed',
			count: terminated,
			details: { userId },
		})
		return terminated
	}

	/** Run {@link revalidateSessions} from the delivery poll tick once the interval elapsed. */
	private maybeRevalidateSessions(now = Date.now()): void {
		if (this.sessionRevalidationIntervalMs <= 0) return
		if (this.auth === null || this.auth instanceof NoAuthProvider) return
		if (now - this.lastSessionRevalidationAtMs < this.sessionRevalidationIntervalMs) return
		this.revalidateSessionsInBackground()
	}

	/**
	 * Retransmit relay batches that connected clients have not acknowledged within
	 * `staleMs`. Called on a periodic tick and directly by tests. Redelivering an
	 * already-applied operation is harmless (clients dedup by content-addressed id).
	 */
	retransmitPendingRelays(staleMs = 0): void {
		for (const session of this.sessions.values()) {
			session.retransmitPendingRelays(staleMs)
		}
		this.expireOrphanedRelays()
		this.expireIdleHttpSessions()
		this.expireIdleRateLimiters()
	}

	/**
	 * The ingest rate limiter of a device node, created on first use and shared by
	 * every session of that node, so reconnecting does not buy a fresh budget (SRV-6).
	 */
	private rateLimiterFor(nodeId: string, principal: string | null): IngestRateLimiter {
		const node = trackedLimiter(
			this.rateLimiters,
			nodeId,
			this.maxOpsPerMinute ?? DEFAULT_MAX_OPS_PER_MINUTE,
		)
		if (principal === null || this.maxOpsPerMinutePerUser === 0) return node
		const user = trackedLimiter(this.userRateLimiters, principal, this.maxOpsPerMinutePerUser)
		return new CombinedRateLimiter(node, user)
	}

	/**
	 * Forget rate limiters of nodes with no live session whose window has long
	 * passed: their budget would be full again anyway.
	 */
	private expireIdleRateLimiters(now = Date.now()): void {
		if (this.rateLimiters.size === 0) return
		const live = new Set<string>()
		for (const session of this.sessions.values()) {
			const nodeId = session.getClientNodeId()
			if (nodeId !== null) live.add(nodeId)
		}
		const cutoff = now - 2 * RATE_LIMIT_WINDOW_MS
		for (const [nodeId, entry] of this.rateLimiters) {
			if (entry.lastUsedAtMs <= cutoff && !live.has(nodeId)) this.rateLimiters.delete(nodeId)
		}
		// A user budget is touched at every handshake of its nodes; one idle past two
		// windows would be full again anyway. A live session keeps its own reference.
		for (const [principal, entry] of this.userRateLimiters) {
			if (entry.lastUsedAtMs <= cutoff) this.userRateLimiters.delete(principal)
		}
	}

	/** Close HTTP long-poll sessions that sent no request within the idle timeout. */
	private expireIdleHttpSessions(now = Date.now()): void {
		if (this.httpSessionIdleTimeoutMs <= 0 || this.httpSessions.size === 0) return
		const cutoff = now - this.httpSessionIdleTimeoutMs
		for (const entry of [...this.httpSessions.values()]) {
			if (entry.lastSeenAtMs <= cutoff) {
				entry.transport.close(4008, 'http session idle')
				// A closed session left only for its final messages is dropped too.
				this.httpSessions.delete(entry.id)
			}
		}
	}

	/**
	 * Check whether the authoritative delivery log advanced without passing through
	 * this server instance, then wake delivery-watermark sessions to scan from their
	 * own acknowledged cursors. Session-level filtering remains the only fan-out path.
	 */
	async pollDeliveryLog(): Promise<void> {
		if (this.deliveryPollInFlight) return
		this.deliveryPollInFlight = true
		this.maybeRevalidateSessions()
		try {
			let maxDeliverySequence = await this.store.getMaxDeliverySequence()
			let refoldedRecords = false
			// Records an instance on an older fold plan wrote during a rolling deploy are
			// folded again with the recorded plan. Such a write advances the log, so the check
			// runs only then, and again while the last one found records or failed.
			if (
				this.store.refoldOutdatedRecords &&
				Date.now() >= this.refoldRetryAt &&
				(maxDeliverySequence > this.lastObservedDeliverySequence || this.refoldPending)
			) {
				const refolded = await this.store.refoldOutdatedRecords().catch((error: unknown) => {
					this.logger.log({
						timestamp: Date.now(),
						level: 'warn',
						event: 'store.refold_outdated_failed',
						details: { error: error instanceof Error ? error.message : String(error) },
					})
					return -1
				})
				this.refoldPending = refolded !== 0
				// A failure is retried with a backoff (doubling, up to five minutes).
				this.refoldFailures = refolded < 0 ? this.refoldFailures + 1 : 0
				this.refoldRetryAt =
					refolded < 0 ? Date.now() + Math.min(300_000, 1_000 * 2 ** this.refoldFailures) : 0
				if (refolded !== 0) {
					// (A failed check may still have re-folded some records.) Re-folded rows may change who may see a blob or a presence cursor, and a
					// re-folded membership moved the access frontier: both are read after it.
					this.blobAccess.invalidate()
					refoldedRecords = true
					maxDeliverySequence = await this.store.getMaxDeliverySequence()
				}
			}
			// An instance of an older release appends without delivery-index rows during a
			// rolling deploy: the index frontier stops at its first write. Sessions read what is
			// above it through the global scan (slower, not wrong); this fills the gap in the
			// background, and costs one read when there is none.
			await this.store.catchUpDeliveryIndex?.(maxDeliverySequence).catch((error: unknown) => {
				this.logger.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'delivery_index.catch_up_failed',
					details: { error: error instanceof Error ? error.message : String(error) },
				})
			})
			if (maxDeliverySequence > this.lastObservedDeliverySequence) {
				const previous = this.lastObservedDeliverySequence
				this.lastObservedDeliverySequence = maxDeliverySequence
				// Records may have changed through another instance: drop the blob access
				// sets of the collections written since the last poll (RT-17).
				await this.invalidateBlobAccessSince(previous, maxDeliverySequence)
			}
			// Each session sends what is above its send cursor (operations committed
			// through another instance), and re-sends an unacknowledged delivery only once
			// it made no progress for the poll interval, backed off while it stays stuck
			// (SRV-3, LMS #12: a stuck or ghost client is not re-sent its backlog forever).
			// Access rules: live channels follow membership changes within one poll, even
			// for a session whose download stream is not progressing.
			// An index rebuilt here or on another instance (a restore, a newly indexed
			// collection), or read rules changed (or removed) since a session's handshake,
			// ends the sessions compiled before it, idle ones included. A failed read must
			// not stall deliveries.
			await this.revalidateAccessSessions().catch((error: unknown) => {
				this.logger.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'access.revalidate_failed',
					details: { error: error instanceof Error ? error.message : String(error) },
				})
			})
			if (this.store.getSchema()?.access) {
				await Promise.all(
					[...this.sessions.values()].map((session) =>
						session.refreshAccessIfStale(maxDeliverySequence).catch((error: unknown) => {
							this.logger.log({
								timestamp: Date.now(),
								level: 'warn',
								event: 'access.refresh_failed',
								details: { error: error instanceof Error ? error.message : String(error) },
							})
						}),
					),
				)
			}
			// Presence audiences of re-folded records are judged after the sessions' grants
			// follow the re-folded memberships (above), never before.
			if (refoldedRecords) this.refreshPresence(null)
			for (const session of this.sessions.values()) {
				session.pushDeliveryStreamIfSupported(this.deliveryPollIntervalMs, {
					trackStall: true,
					serverFrontier: maxDeliverySequence,
				})
			}
		} catch (error) {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'delivery_poll.failed',
				details: { error: error instanceof Error ? error.message : String(error) },
			})
		} finally {
			this.deliveryPollInFlight = false
		}
	}

	/**
	 * Close every session whose access rules are no longer in force: the store is
	 * rebuilding its membership index, or rebuilt it (on this or another instance) since
	 * the session compiled its grant. Each reconnects and is re-scoped under the current
	 * index. Runs on every delivery poll; call it after restoring a backup.
	 */
	async revalidateAccessSessions(): Promise<void> {
		// Without access rules there is no index to read, but sessions compiled under rules
		// that were since removed must still be ended (they follow the old rules).
		// Otherwise this refreshes the store's view of the index generation (another
		// instance's restore), and gives it to sessions whose store keeps none of its own.
		const state = this.store.getSchema()?.access
			? await this.store.getAccessIndexState?.()
			: undefined
		// A rebuilt index (or changed rules) re-scopes sessions; reads drop their cached
		// grants at the same moments so they cannot outlive it.
		const stateKey = JSON.stringify([
			state?.generation ?? null,
			state?.rebuilding === true,
			this.store.getSchema()?.access !== undefined,
		])
		if (this.lastAccessStateKey !== undefined && this.lastAccessStateKey !== stateKey) {
			this.readThrough.evictAuth()
		}
		this.lastAccessStateKey = stateKey
		for (const session of this.sessions.values()) session.checkAccessInForce(state)
	}

	/**
	 * Invalidate cached blob access sets for the collections written between two
	 * delivery frontiers. Falls back to dropping every set when the gap is large.
	 */
	private async invalidateBlobAccessSince(from: number, to: number): Promise<void> {
		const MAX_SCANNED = 1000
		if (to - from > MAX_SCANNED) {
			this.blobAccess.invalidate()
			this.refreshPresence(null)
			return
		}
		try {
			const delivered = await this.store.getOperationsAfterDelivery(from, MAX_SCANNED)
			const operations = delivered.map((d) => d.operation)
			this.blobAccess.invalidate(collectionsOf(operations))
			this.refreshPresence(operations)
		} catch {
			this.blobAccess.invalidate()
			this.refreshPresence(null)
		}
	}

	/**
	 * The blob reference authority shared by every session and route (RT-11).
	 * @internal Used by the route context; not part of the public API.
	 */
	getBlobAccessIndex(): BlobAccessIndex {
		return this.blobAccess
	}

	/**
	 * Buffer relay operations a disconnected client never acknowledged, keyed by its
	 * node id, deduped by operation id and bounded by count. Redelivered when the
	 * client reconnects (see {@link takeOrphanedRelays}).
	 */
	private bufferOrphanedRelays(nodeId: string, ops: Operation[]): void {
		if (ops.length === 0) return
		const existing = this.orphanedRelaysByNode.get(nodeId)
		const merged = existing ? existing.ops : []
		const seen = new Set(merged.map((op) => op.id))
		for (const op of ops) {
			if (!seen.has(op.id)) {
				merged.push(op)
				seen.add(op.id)
			}
		}
		// Keep only the most recent ops if the buffer is oversized.
		const bounded =
			merged.length > KoraSyncServer.MAX_ORPHANED_RELAY_OPS_PER_NODE
				? merged.slice(merged.length - KoraSyncServer.MAX_ORPHANED_RELAY_OPS_PER_NODE)
				: merged
		this.orphanedRelaysByNode.set(nodeId, { ops: bounded, bufferedAtMs: Date.now() })
	}

	/** Remove and return a node's buffered orphaned relay operations, if any. */
	private takeOrphanedRelays(nodeId: string): Operation[] {
		const entry = this.orphanedRelaysByNode.get(nodeId)
		if (!entry) return []
		this.orphanedRelaysByNode.delete(nodeId)
		return entry.ops
	}

	/** Drop buffered orphaned relays older than the TTL (client never returned). */
	private expireOrphanedRelays(): void {
		if (this.orphanedRelaysByNode.size === 0) return
		const cutoff = Date.now() - KoraSyncServer.ORPHANED_RELAY_TTL_MS
		for (const [nodeId, entry] of this.orphanedRelaysByNode) {
			if (entry.bufferedAtMs <= cutoff) {
				this.orphanedRelaysByNode.delete(nodeId)
			}
		}
	}

	/**
	 * The trusted, scoped data-plane context (`apply` / `query` / `findById`).
	 * Shared with the production server so HTTP routes, the operation validator,
	 * and `server.kora` are all the same object over the same pipeline.
	 */
	getKoraContext(): ProductionHttpRouteContext {
		return this.koraContext
	}

	/**
	 * Run `handler` once per batch of operations committed on this instance, after the
	 * commit (see `KoraSyncServerConfig.onOperationsCommitted`, which registers one at
	 * construction). Device uploads arrive with `source: 'sync'` and the session's auth
	 * context; server-authored writes with `source: 'server'`. The handler is not awaited,
	 * and a throw or rejection is logged and emitted (`server:commit-hook-failed`), never
	 * propagated to the write.
	 *
	 * @param handler - Called with the committed operations (a copy, in commit order) and
	 *   where they came from
	 * @returns A function that removes the handler
	 *
	 * @example
	 * ```typescript
	 * server.onOperationsCommitted((operations, { source, auth }) => {
	 *   if (operations.some((op) => op.collection === 'shares' && op.type === 'delete')) {
	 *     void server.revalidateSessions()
	 *   }
	 * })
	 * ```
	 */
	onOperationsCommitted(handler: OperationsCommittedHandler): () => void {
		return this.committedHooks.add(handler)
	}

	/** Hand a committed batch to the `onOperationsCommitted` handlers. */
	private notifyCommitted(operations: Operation[], context: OperationsCommittedContext): void {
		this.committedHooks.dispatch(operations, context)
	}

	private reportCommitHookFailure(failure: CommitHookFailure): void {
		const message = describeError(failure.error)
		const operationIds = failure.operations.map((op) => op.id)
		this.metrics.recordError()
		this.logger.log({
			timestamp: Date.now(),
			level: 'error',
			event: 'operations.commit_hook_failed',
			...(failure.context.sessionId !== null ? { sessionId: failure.context.sessionId } : {}),
			count: operationIds.length,
			error: message,
			details: { source: failure.context.source, operationIds },
		})
		this.emitter?.emit({
			type: 'server:commit-hook-failed',
			source: failure.context.source,
			sessionId: failure.context.sessionId,
			operationIds,
			message,
		})
	}

	/**
	 * Get the metrics collector for external access (e.g., HTTP endpoints).
	 */
	getMetricsCollector(): ServerMetricsCollector {
		return this.metrics
	}

	/**
	 * Get the logger for external access (e.g., event streaming).
	 */
	getLogger(): Logger {
		return this.logger
	}

	/**
	 * Start the WebSocket server in standalone mode.
	 *
	 * @param wsServerImpl - Optional WebSocket server constructor for testing
	 */
	async start(wsServerImpl?: WsServerConstructor): Promise<void> {
		if (this.running) {
			throw new SyncError('Server is already running', { port: this.port })
		}
		await this.storeTransformsReady

		if (!wsServerImpl && this.port === undefined) {
			throw new SyncError(
				'Port is required for standalone mode. Provide port in config or use handleConnection() for attach mode.',
				{},
			)
		}

		if (wsServerImpl) {
			this.wsServer = new wsServerImpl({
				port: this.port,
				host: this.host,
				path: this.path,
				maxPayload: this.maxMessageBytes,
				perMessageDeflate: this.perMessageDeflate,
			})
		} else {
			// Dynamic import of ws — only needed in standalone mode
			const { WebSocketServer } = await import('ws')
			const server = new WebSocketServer({
				port: this.port,
				host: this.host,
				path: this.path,
				maxPayload: this.maxMessageBytes,
				perMessageDeflate: this.perMessageDeflate,
			})
			// Started only once bound: a port in use rejects start() and leaves nothing
			// running (no background work for a server that never listened).
			await new Promise<void>((resolve, reject) => {
				const onError = (error: Error): void => {
					server.off('listening', onListening)
					server.close()
					reject(error)
				}
				const onListening = (): void => {
					// Startup only: a later error is not a failed start.
					server.off('error', onError)
					resolve()
				}
				server.once('listening', onListening)
				server.once('error', onError)
			})
			this.wsServer = server
		}

		this.wsServer.on('connection', (ws: unknown) => {
			try {
				this.handleWebSocket(ws as WsWebSocket)
			} catch {
				// Refused (for example the connection limit): handleConnection already
				// told the client and closed the socket.
			}
		})

		this.running = true
		this.ensureBackgroundTimersStarted()
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'server.started',
			details: { port: this.port, host: this.host, path: this.path },
		})
	}

	private clearBackgroundTimers(): void {
		if (this.relayRetransmitTimer) {
			clearInterval(this.relayRetransmitTimer)
			this.relayRetransmitTimer = null
		}
		if (this.deliveryPollTimer) {
			clearInterval(this.deliveryPollTimer)
			this.deliveryPollTimer = null
		}
		if (this.accessSweepTimer) {
			clearInterval(this.accessSweepTimer)
			this.accessSweepTimer = null
		}
		if (this.sessionRevalidationTimer) {
			clearInterval(this.sessionRevalidationTimer)
			this.sessionRevalidationTimer = null
		}
		if (this.deviceActivityTimer) {
			clearInterval(this.deviceActivityTimer)
			this.deviceActivityTimer = null
		}
	}

	/**
	 * Stop taking work and let the work under way finish, before {@link stop}.
	 *
	 * From this call on, new connections and further messages on open ones are refused. Each
	 * session finishes the messages it had already received (their acknowledgments are sent),
	 * then gets a retriable error and is closed with 1012 ("service restart"), so its client
	 * keeps its unsent changes and reconnects with backoff. A session still busy when the time
	 * is up is closed all the same: what it had not acknowledged, its client sends again.
	 *
	 * @param options - How long to wait, and the error code and message clients are given
	 * @returns How many received messages were still not handled when the time was up
	 *
	 * @example
	 * ```typescript
	 * const { remaining } = await server.drain({ timeoutMs: 15_000 })
	 * await server.stop()
	 * ```
	 */
	async drain(options: SyncDrainOptions): Promise<{ readonly remaining: number }> {
		this.refusal ??= {
			code: options.code ?? 'SERVER_DRAINING',
			message: options.message ?? 'The server is stopping. Your changes are kept; reconnecting.',
		}
		const { code, message } = this.refusal
		this.clearBackgroundTimers()
		const deadline = new Deadline(options.timeoutMs)
		const cutShort = (): void => deadline.bringForward(0)
		if (options.signal?.aborted) cutShort()
		options.signal?.addEventListener('abort', cutShort, { once: true })
		const unhandled = await Promise.all(
			[...this.sessions.values()].map(async (session) => {
				await Promise.race([session.finishReceived(), deadline.elapsed])
				const left = session.getQueuedMessageCount()
				session.endForDrain(code, message)
				return left
			}),
		)
		options.signal?.removeEventListener('abort', cutShort)
		deadline.cancel()
		const remaining = unhandled.reduce((sum, count) => sum + count, 0)
		this.logger.log({
			timestamp: Date.now(),
			level: remaining > 0 ? 'warn' : 'info',
			event: 'server.drained',
			details: { sessions: unhandled.length, remaining },
		})
		return { remaining }
	}

	/**
	 * Stop the server. Closes all sessions and the WebSocket server.
	 */
	async stop(): Promise<void> {
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'server.stopping',
			details: { connectedClients: this.sessions.size },
		})

		this.clearBackgroundTimers()
		await Promise.all(
			[...this.sessions.values()].map((session) => this.recordDeviceActivity(session)),
		)
		this.orphanedRelaysByNode.clear()
		this.rateLimiters.clear()
		this.userRateLimiters.clear()
		this.revocationUnsubscribe?.()
		this.revocationUnsubscribe = null

		// Clean up awareness relay
		this.awarenessRelay.clear()
		this.presenceTargets.clear()
		this.presenceTargetsByKey.clear()
		this.presenceRefreshes.clear()
		this.presenceRecords.clear()
		this.yjsDocRelay.clear()
		this.blobChunkRelay.clear()

		// Close all active sessions (works in both standalone and attach mode)
		for (const session of this.sessions.values()) {
			session.close('server shutting down')
		}
		this.sessions.clear()
		this.httpSessions.clear()
		this.httpSessionIdBySession.clear()

		// Close WebSocket server (standalone mode only)
		if (this.wsServer) {
			await new Promise<void>((resolve) => {
				this.wsServer?.close(() => resolve())
			})
			this.wsServer = null
		}

		this.running = false
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'server.stopped',
		})
	}

	/**
	 * Handle one HTTP sync request for a long-polling client.
	 *
	 * The POST that opens a session (the handshake, sent without `sessionId`) creates
	 * it and answers with a server-issued, high-entropy session id in the
	 * `x-kora-session` response header. Every later request must name that id.
	 *
	 * With an auth provider, EVERY request is authenticated from its `authorization`
	 * header and must resolve to the same principal (user, device and anonymity) as
	 * the request that opened the session and as the session's handshake, so knowing
	 * a session id alone grants nothing (RT-2). Sessions with no request for
	 * `httpSessionIdleTimeoutMs` are closed.
	 *
	 * Responses: 202 (POST accepted), 200/204/304 (GET), 400 (malformed), 401
	 * (credential missing or invalid), 403 (credential of another principal), 404
	 * (unknown or expired session), 405 (method), 410 (session closed), 503 (draining).
	 */
	async handleHttpRequest(request: HttpSyncRequest): Promise<HttpSyncResponse> {
		if (request.method !== 'GET' && request.method !== 'POST') {
			return { status: 405, headers: { allow: 'GET, POST' } }
		}
		if (this.refusal) {
			return {
				status: 503,
				body: JSON.stringify({ error: this.refusal.message, code: this.refusal.code }),
				headers: { 'content-type': 'application/json', 'retry-after': '5' },
			}
		}
		this.expireIdleHttpSessions()

		const authenticated = await this.authenticateHttpRequest(request.authorization)
		if (authenticated === 'unauthorized') {
			return { status: 401, headers: { 'www-authenticate': 'Bearer' } }
		}

		if (request.sessionId === undefined || request.sessionId.length === 0) {
			// Only the POST carrying the handshake may open a session.
			if (request.method !== 'POST' || request.body === undefined) {
				return { status: 400 }
			}
			const entry = this.openHttpSession(authenticated)
			entry.transport.receive(normalizeHttpBody(request.body, request.contentType))
			return {
				status: 202,
				headers: { [HTTP_SYNC_SESSION_HEADER]: entry.id },
			}
		}

		const entry = this.httpSessions.get(request.sessionId)
		if (!entry) {
			return { status: 404 }
		}
		if (!this.httpPrincipalMatches(entry, authenticated)) {
			return { status: 403 }
		}
		entry.lastSeenAtMs = Date.now()

		if (request.method === 'POST') {
			if (request.body === undefined) {
				return { status: 400 }
			}
			if (!entry.transport.isConnected()) {
				return { status: 410 }
			}
			entry.transport.receive(normalizeHttpBody(request.body, request.contentType))
			return { status: 202 }
		}

		const polled = entry.transport.poll(request.ifNoneMatch)
		if (!entry.transport.isConnected() && !entry.transport.hasPending()) {
			this.httpSessions.delete(entry.id)
		}
		return {
			status: polled.status,
			body: polled.body,
			headers: polled.headers,
		}
	}

	/**
	 * Authenticate one HTTP request. Returns the principal identity, null when the
	 * server has no real auth provider, or 'unauthorized'.
	 */
	private async authenticateHttpRequest(
		authorization: string | undefined,
	): Promise<HttpPrincipal | null | 'unauthorized'> {
		if (!this.auth || this.auth instanceof NoAuthProvider) return null
		const token = parseBearer(authorization)
		if (token === null) return 'unauthorized'
		let context: AuthContext | null
		try {
			context = await this.auth.authenticate(token)
		} catch {
			return 'unauthorized'
		}
		return context ? principalOf(context) : 'unauthorized'
	}

	/**
	 * True when a request's principal is the one that opened the session and, once
	 * the handshake authenticated, the session's own principal.
	 */
	private httpPrincipalMatches(entry: HttpSessionEntry, principal: HttpPrincipal | null): boolean {
		if (!samePrincipal(entry.principal, principal)) return false
		const session = this.sessions.get(entry.sessionId)
		const handshakePrincipal = session?.getPrincipal()
		if (handshakePrincipal && !samePrincipal(principalOf(handshakePrincipal), principal)) {
			// The handshake authenticated someone other than the HTTP credential: the
			// session cannot be trusted by either; end it.
			entry.transport.close(4003, 'http principal mismatch')
			return false
		}
		return true
	}

	/**
	 * Handle an accepted WebSocket (attach mode with `ws`): wraps it in a
	 * {@link WsServerTransport} configured like the standalone server's (serializer,
	 * ping/pong liveness probing, send-buffer ceiling) and starts a session.
	 *
	 * @param ws - A `ws` WebSocket from `WebSocketServer.handleUpgrade` or `connection`
	 * @returns The session ID
	 */
	handleWebSocket(ws: WsWebSocket): string {
		return this.handleConnection(
			new WsServerTransport(ws, {
				serializer: this.serializer,
				heartbeatIntervalMs: this.heartbeatIntervalMs,
				maxBufferedBytes: this.maxBufferedBytes,
				maxHandshakeBytes: this.maxHandshakeBytes,
				onHandshakeTooLarge: () => this.reportHandshakeTooLarge(),
			}),
		)
	}

	/** The client only sees its connection close: say why where an operator can read it. */
	private reportHandshakeTooLarge(): void {
		this.metrics.recordError()
		this.logger.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.handshake_too_large',
			details: {
				maxHandshakeBytes: this.maxHandshakeBytes,
				message:
					'A connection sent a message larger than maxHandshakeBytes before its handshake was accepted, and was closed. If it was one of your devices, raise maxHandshakeBytes.',
			},
		})
	}

	/**
	 * Handle an incoming client connection (attach mode).
	 * Creates a new ClientSession for the transport.
	 *
	 * @param transport - The server transport for the new connection
	 * @returns The session ID
	 */
	handleConnection(transport: ServerTransport): string {
		if (this.refusal) {
			const { code, message } = this.refusal
			transport.send({
				type: 'error',
				messageId: generateUUIDv7(),
				code,
				message,
				retriable: true,
			})
			transport.close(CLOSE_CODE_SERVICE_RESTART, message)
			throw new SyncError('The server is draining and takes no new connections', { code })
		}
		this.ensureRevocationSubscribed()
		// Check max connections
		if (this.maxConnections > 0 && this.sessions.size >= this.maxConnections) {
			transport.send({
				type: 'error',
				messageId: generateUUIDv7(),
				code: 'MAX_CONNECTIONS',
				message: `Server has reached maximum connections (${this.maxConnections})`,
				retriable: true,
			})
			transport.close(4029, 'max connections reached')
			this.metrics.recordError()
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'connection.rejected',
				details: { reason: 'max_connections', max: this.maxConnections },
			})
			throw new SyncError('Maximum connections reached', {
				current: this.sessions.size,
				max: this.maxConnections,
			})
		}

		this.ensureBackgroundTimersStarted()

		const sessionId = generateUUIDv7()
		this.metrics.recordConnection(sessionId)

		// Create a per-session emitter so we can track events with session context.
		// The session emits events on this emitter, and we listen here for metrics + logging.
		const sessionEmitter = new SimpleEventEmitter()

		sessionEmitter.on('sync:connected', (event) => {
			this.metrics.recordHandshake(sessionId, event.nodeId, session.getClientProtocolVersion())
			void this.recordDeviceActivity(session)
			this.metrics.updateSessionState(sessionId, 'authenticated')
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'session.handshake',
				sessionId,
				nodeId: event.nodeId,
			})
		})

		sessionEmitter.on('sync:received', (event) => {
			const byteSize = estimateOperationByteSize(event.operations)
			this.metrics.recordReceived(sessionId, event.batchSize, byteSize, {
				unique: event.uniqueOperations ?? event.batchSize,
				duplicates: event.duplicateOperations ?? 0,
				rejected: event.rejectedOperations ?? 0,
			})
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'operations.received',
				sessionId,
				count: event.batchSize,
				bytes: byteSize,
			})
		})

		sessionEmitter.on('sync:forged-duplicate', () => {
			this.metrics.recordForgedDuplicate()
		})

		// Logged by the session; surfaced on the server's emitter, and counted as an error
		// unless the stream was only held. A withheld write is also counted on its own.
		sessionEmitter.on('server:tombstone-delivery-undetermined', (event) => {
			if (event.action === 'withheld') this.metrics.recordWithheldDelivery()
			if (event.action === 'withheld' || event.reason === 'lookup-failed') {
				this.metrics.recordError()
			}
			this.emitter?.emit(event)
		})

		sessionEmitter.on('sync:sent', (event) => {
			const byteSize = estimateOperationByteSize(event.operations)
			this.metrics.recordSent(sessionId, event.batchSize, byteSize)
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'operations.sent',
				sessionId,
				count: event.batchSize,
				bytes: byteSize,
			})
		})

		sessionEmitter.on('sync:disconnected', () => {
			this.logger.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'session.disconnected',
				sessionId,
			})
		})

		sessionEmitter.on('sync:schema-mismatch', (event) => {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.schema_mismatch',
				sessionId,
				details: {
					clientSchemaVersion: event.clientSchemaVersion,
					serverSchemaVersion: event.serverSchemaVersion,
					supportedMin: event.supportedMin,
					supportedMax: event.supportedMax,
					reason: event.reason,
				},
			})
		})

		sessionEmitter.on('sync:delivery-stalled', (event) => {
			this.logger.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.delivery_stalled',
				sessionId,
				details: {
					watermark: event.watermark,
					outstandingMaxDeliverySequence: event.outstandingMaxDeliverySequence,
					repeatCount: event.repeatCount,
					reason: event.reason,
				},
			})
		})

		const session = new ClientSession({
			sessionId,
			transport,
			store: this.store,
			auth: this.auth ?? undefined,
			serializer: this.serializer,
			emitter: sessionEmitter,
			logger: this.logger,
			batchSize: this.batchSize,
			schemaVersion: this.schemaVersion,
			supportedSchemaVersions: this.supportedSchemaVersions,
			operationTransforms: this.operationTransforms,
			onRelay: (sourceSessionId, operations) => {
				this.handleRelay(sourceSessionId, operations, session.getAuthContext())
			},
			onAwarenessUpdate: (sourceSessionId, message, cursorTarget) => {
				this.handleAwarenessRelay(sourceSessionId, message, cursorTarget)
			},
			presenceRecords: this.presenceRecords,
			onYjsDocUpdate: (sourceSessionId, message, storedRecord) => {
				this.handleYjsDocRelay(sourceSessionId, message, storedRecord)
			},
			onBlobChunkRequest: (sourceSessionId, message) => {
				void this.blobChunkRelay.handleRequest(sourceSessionId, message)
			},
			onBlobChunkResponse: (sourceSessionId, message) => {
				void this.blobChunkRelay.handleResponse(sourceSessionId, message)
			},
			...(this.persistBlobChunk ? { persistBlobChunk: this.persistBlobChunk } : {}),
			...(this.blobLimits.maxChunkBytes !== undefined
				? { maxBlobChunkBytes: this.blobLimits.maxChunkBytes }
				: {}),
			...(this.blobLimits.maxBytesPerSession !== undefined
				? { maxBlobBytesPerSession: this.blobLimits.maxBytesPerSession }
				: {}),
			encryptionKeys: this.encryptionKeys,
			onEncryptionKeyWritten: (sourceSessionId, owner, keyring, record) => {
				// Every other live device of the same owner learns the new record at once
				// (rotation, passphrase change), before the operations sealed under it.
				for (const [sid, other] of this.sessions) {
					if (sid === sourceSessionId) continue
					if (other.getEncryptionKeyOwner() === owner) {
						other.pushEncryptionKeyRecord(keyring, record)
					}
				}
			},
			// Side channels are joined only after an accepted handshake, never at connect.
			onReady: (sid) => {
				this.yjsDocRelay.addClient(sid, transport)
				this.blobChunkRelay.addClient(sid, transport)
			},
			// Only forward when configured, so an unset server value leaves the
			// session on its own documented default rather than `undefined`.
			...(this.maxOperationBytes !== undefined
				? { maxOperationBytes: this.maxOperationBytes }
				: {}),
			...(this.maxOpsPerMinute !== undefined ? { maxOpsPerMinute: this.maxOpsPerMinute } : {}),
			...(this.blobLimits.maxRequestsPerMinute !== undefined
				? { maxBlobRequestsPerMinute: this.blobLimits.maxRequestsPerMinute }
				: {}),
			...(this.maxOpsPerBatch !== undefined ? { maxOpsPerBatch: this.maxOpsPerBatch } : {}),
			...(this.historyEpoch !== undefined ? { historyEpoch: this.historyEpoch } : {}),
			...(this.acceptResuppliedUntil !== undefined
				? { acceptResuppliedUntil: this.acceptResuppliedUntil }
				: {}),
			...(this.maxScopePredicateValues !== undefined
				? { maxScopePredicateValues: this.maxScopePredicateValues }
				: {}),
			...(this.maxSyncQueries !== undefined ? { maxSyncQueries: this.maxSyncQueries } : {}),
			...(this.maxQueuedMessages !== undefined
				? { maxQueuedMessages: this.maxQueuedMessages }
				: {}),
			...(this.maxQueuedBytes !== undefined ? { maxQueuedBytes: this.maxQueuedBytes } : {}),
			...(this.maxYjsUpdatesPerMinute !== undefined
				? { maxYjsUpdatesPerMinute: this.maxYjsUpdatesPerMinute }
				: {}),
			...(this.maxYjsUpdateBytes !== undefined
				? { maxYjsUpdateBytes: this.maxYjsUpdateBytes }
				: {}),
			...(this.validateOperation
				? { validateOperation: this.validateOperation, koraContext: this.koraContext }
				: {}),
			blobAccess: this.blobAccess,
			...(this.deviceNodeHandover !== undefined
				? { deviceNodeHandover: this.deviceNodeHandover }
				: {}),
			...(this.unscopedSharing !== undefined ? { unscopedSharing: this.unscopedSharing } : {}),
			...(this.allowLegacyAnonymousClaims !== undefined
				? { allowLegacyAnonymousClaims: this.allowLegacyAnonymousClaims }
				: {}),
			...(this.anonymousClaimTtlMs !== undefined
				? { anonymousClaimTtlMs: this.anonymousClaimTtlMs }
				: {}),
			isNodeLive: (nodeId, exceptSessionId) => this.isNodeLive(nodeId, exceptSessionId),
			rateLimiterFor: (nodeId, principal) => this.rateLimiterFor(nodeId, principal),
			appHeartbeatIntervalMs: this.appHeartbeatIntervalMs,
			authoritativeNodeIds: this.authoritativeNodeIds,
			...(this.encryptionPolicy ? { encryption: this.encryptionPolicy } : {}),
			...(this.handshakeTimeoutMs !== undefined
				? { handshakeTimeoutMs: this.handshakeTimeoutMs }
				: {}),
			...(this.deliveryHighWaterBytes !== undefined
				? { deliveryHighWaterBytes: this.deliveryHighWaterBytes }
				: {}),
			...(this.deliveryMaxUnackedBytes !== undefined
				? { deliveryMaxUnackedBytes: this.deliveryMaxUnackedBytes }
				: {}),
			...(this.deliveryBatchBytes !== undefined
				? { deliveryBatchBytes: this.deliveryBatchBytes }
				: {}),
			downloadTurns: this.downloadTurns,
			linePaces: this.linePaces,
			onClose: (sid) => {
				this.handleSessionClose(sid)
			},
			onOrphanedRelays: (nodeId, ops) => {
				this.bufferOrphanedRelays(nodeId, ops)
			},
			takeOrphanedRelays: (nodeId) => this.takeOrphanedRelays(nodeId),
			fullResyncFor: (userId, nodeId, view) => this.fullResyncFor(userId, nodeId, view),
		})

		this.sessions.set(sessionId, session)
		session.start()

		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'session.connected',
			sessionId,
			details: { totalSessions: this.sessions.size },
		})

		return sessionId
	}

	/**
	 * Get the current server status.
	 */
	async getStatus(): Promise<ServerStatus> {
		const totalOps = await this.store.getOperationCount()
		const snapshot = this.metrics.getSnapshot(totalOps)
		return {
			running: this.running,
			connectedClients: snapshot.connectedClients,
			port: this.port ?? null,
			totalOperations: snapshot.totalOperations,
			uptime: snapshot.uptime,
			version: this.serverVersion,
			schemaVersion: this.schemaVersion,
			connectedNodeIds: snapshot.connectedNodeIds,
			peakConnections: snapshot.peakConnections,
			connectionsTotal: snapshot.connectionsTotal,
			operationsReceived: snapshot.operationsReceived,
			operationsSent: snapshot.operationsSent,
			errorCount: snapshot.errorCount,
			authRequired: this.auth !== null && !(this.auth instanceof NoAuthProvider),
			protocolVersion: SYNC_PROTOCOL_VERSION,
		}
	}

	/**
	 * Apply a server-originated operation (for example one created by a custom
	 * HTTP route) through the same validated pipeline that incoming client
	 * operations use — Tier 2 constraints, referential integrity, and cascade
	 * side effects — then relay every applied operation to connected clients.
	 *
	 * Because the operation did not come from a client session, it is relayed to
	 * ALL sessions (there is no source session to exclude). Each session still
	 * applies its own per-scope visibility filter in `relayOperations`, so a
	 * client only receives the operation if it falls within that client's scope.
	 * The applied operations (with their side effects) reach the
	 * `onOperationsCommitted` handlers as one batch (`source: 'server'`).
	 *
	 * @param op - A fully-formed, server-originated operation to apply
	 * @param options - Optional in-store authorization (used by scoped routes)
	 * @returns The apply result, including any server-generated side-effect ops
	 */
	async applyLocalOperation(
		op: Operation,
		options: ApplyServerOperationOptions = {},
	): Promise<ApplyServerOperationResult> {
		// What the apply commits lands in `committed` as it commits, so a follow-up that
		// throws (a cascade write, a correction) still leaves the committed operations
		// relayed and reported before the error reaches the caller.
		const committed: Operation[] = []
		let result: ApplyServerOperationResult
		try {
			result = await applyServerOperation(this.store, op, undefined, {
				...options,
				committed,
			})
		} catch (error) {
			this.relayServerOperations(committed)
			options.committed?.push(...committed)
			throw error
		}
		options.committed?.push(...committed)
		this.relayServerOperations(committed)
		return result
	}

	/**
	 * Relay already-applied, server-originated operations to every connected client.
	 * Used by the conditional route apply, which commits its operations atomically
	 * through the store (bypassing {@link applyLocalOperation}) and then fans them
	 * out. Each session still enforces its own per-scope visibility filter.
	 *
	 * Also hands the operations to the `onOperationsCommitted` handlers as one batch
	 * (`source: 'server'`): call it once per set of operations you committed together.
	 *
	 * @param operations - Operations that have already been committed to the store
	 */
	relayServerOperations(operations: Operation[]): void {
		if (operations.length === 0) {
			return
		}
		try {
			this.blobAccess.invalidate(collectionsOf(operations))
			this.refreshPresence(operations)
			for (const session of this.sessions.values()) {
				session.relayOperations(operations)
			}
		} finally {
			// The operations are committed whatever the fan-out did.
			this.notifyCommitted(operations, { source: 'server', auth: null, sessionId: null })
		}
	}

	/**
	 * Collect every blob reference still reachable from live records on the server.
	 *
	 * This is the live set for garbage-collecting the server's central blob store:
	 * pass the result to `collectBlobGarbage(blobStore, liveRefs)` from
	 * `@korajs/store` to reclaim bytes no record references any more. Only
	 * collections that declare a `blob` field are scanned.
	 *
	 * @returns Every live blob reference across all collections
	 */
	async getLiveBlobRefs(): Promise<BlobRef[]> {
		const schema = this.store.getSchema()
		if (!schema) {
			return []
		}
		const refs: BlobRef[] = []
		for (const [name, collection] of Object.entries(schema.collections)) {
			const hasBlobField = Object.values(collection.fields).some((field) => field.kind === 'blob')
			if (!hasBlobField) {
				continue
			}
			const records = await this.store.materializeCollection(name)
			for (const record of records) {
				for (const value of Object.values(record)) {
					if (isBlobRef(value)) {
						refs.push(value)
					}
				}
			}
		}
		return refs
	}

	/**
	 * Resolve once every connected session has finished the work queued so far
	 * (received messages, relays, delivery pushes) and none of it queued more: what the
	 * server will send for everything that happened before the call has been sent.
	 * Timers (the delivery poll, retransmits) are not waited for.
	 *
	 * @internal A deterministic barrier for tests, in place of waiting a fixed time; not
	 * a public API.
	 */
	async whenIdle(): Promise<void> {
		for (;;) {
			// Let callbacks already scheduled (a client acknowledging from a microtask or an
			// immediate) send what they will before the sessions are inspected.
			await new Promise<void>((resolve) => setImmediate(resolve))
			const sessions = [...this.sessions.values()]
			const queued = sessions.map((session) => session.queuedWork())
			await Promise.all(queued.flat())
			// Idle only if, now that every queue drained, no session queued anything more
			// (one session's work queues work on another: an upload wakes every stream) and
			// no session came or went.
			const unchanged =
				sessions.length === this.sessions.size &&
				sessions.every(
					(session, index) =>
						this.sessions.get(session.getSessionId()) === session &&
						session.queuedWork().every((tail, queue) => tail === queued[index]?.[queue]),
				)
			if (unchanged) return
		}
	}

	/**
	 * Get the number of currently connected clients.
	 */
	getConnectionCount(): number {
		return this.sessions.size
	}

	/**
	 * Node ids whose operations win `merge('server-authoritative')` fields in the fold
	 * (W7): the store's own node id, which authors every server-originated operation
	 * (side effects, constraint corrections, route writes), plus any extras the store
	 * was configured with (`authoritativeNodeIds` store option). This is the one source
	 * of truth: every session advertises exactly this list in the handshake, so clients
	 * fold with the same authority as the server's stores.
	 */
	get authoritativeNodeIds(): string[] {
		return this.store.getAuthoritativeNodeIds?.() ?? [this.store.getNodeId()]
	}

	// --- Private ---

	/**
	 * Blob access policy (RT-1): true when the session is streaming and a live record
	 * inside its download scope references the hash. Gates the central store.
	 */
	private async sessionReferencesBlob(sessionId: string, hash: string): Promise<boolean> {
		const session = this.sessions.get(sessionId)
		if (!session || !session.isStreaming()) return false
		return this.blobAccess.isReferenced(session.getDownlinkScopes(), hash)
	}

	/** True when a session other than `exceptSessionId` is connected as `nodeId`. */
	private isNodeLive(nodeId: string, exceptSessionId: string): boolean {
		for (const [sessionId, session] of this.sessions) {
			if (sessionId === exceptSessionId) continue
			if (session.getState() !== 'closed' && session.getClientNodeId() === nodeId) return true
		}
		return false
	}

	/**
	 * Central-store read policy (RT-1, RT-25): the session owns the hash (it pushed
	 * the bytes) or a live record inside its download scope references it.
	 */
	private async sessionMayReadStoredBlob(sessionId: string, hash: string): Promise<boolean> {
		const session = this.sessions.get(sessionId)
		if (!session || !session.isStreaming()) return false
		if (await this.blobAccess.isOwnedBy(hash, session.getBlobOwnerKey())) return true
		return this.blobAccess.isReferenced(session.getDownlinkScopes(), hash)
	}

	/**
	 * Blob access policy (RT-1): a request may be forwarded to a peer that shares the
	 * requester's exact download scope (the same tenant view, as for presence), which
	 * keeps manifests handed over out of band working; across scopes, only when both
	 * scopes reference the hash, so neither the hash nor the bytes cross a tenant.
	 */
	private async mayForwardBlobRequest(
		requesterId: string,
		targetId: string,
		hash: string,
	): Promise<boolean> {
		const requester = this.sessions.get(requesterId)
		const target = this.sessions.get(targetId)
		if (!requester?.isStreaming() || !target?.isStreaming()) return false
		// Same tenant view (anonymous devices are each their own partition, RT-11).
		if (requester.getBlobPartitionKey() === target.getBlobPartitionKey()) return true
		return (
			(await this.sessionReferencesBlob(requesterId, hash)) &&
			(await this.sessionReferencesBlob(targetId, hash))
		)
	}

	private handleRelay(
		sourceSessionId: string,
		operations: Operation[],
		auth: AuthContext | null,
	): void {
		try {
			this.fanOutRelay(sourceSessionId, operations)
		} finally {
			// The operations are committed whatever the fan-out did.
			this.notifyCommitted(operations, { source: 'sync', auth, sessionId: sourceSessionId })
		}
	}

	private fanOutRelay(sourceSessionId: string, operations: Operation[]): void {
		this.blobAccess.invalidate(collectionsOf(operations))
		this.refreshPresence(operations)
		const targetCount = this.sessions.size - 1
		const byteSize = estimateOperationByteSize(operations)
		this.metrics.recordSent(
			sourceSessionId,
			operations.length * targetCount,
			byteSize * targetCount,
		)
		this.logger.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'operations.relayed',
			sessionId: sourceSessionId,
			count: operations.length,
			bytes: byteSize * targetCount,
			details: { targetSessions: targetCount },
		})

		for (const [sessionId, session] of this.sessions) {
			if (sessionId === sourceSessionId) continue
			session.relayOperations(operations)
		}
	}

	private handleSessionClose(sessionId: string): void {
		const closing = this.sessions.get(sessionId)
		if (closing) void this.recordDeviceActivity(closing)
		this.metrics.recordDisconnection(sessionId)
		this.awarenessRelay.removeClient(sessionId)
		this.setPresenceTarget(sessionId, null)
		this.yjsDocRelay.removeClient(sessionId)
		this.blobChunkRelay.removeClient(sessionId)

		this.sessions.delete(sessionId)

		const httpSessionId = this.httpSessionIdBySession.get(sessionId)
		if (httpSessionId) {
			this.httpSessionIdBySession.delete(sessionId)
			// Keep a closed HTTP session until the client polls what was queued before the
			// close (the error that explains it); the idle sweep drops it otherwise.
			if (!this.httpSessions.get(httpSessionId)?.transport.hasPending()) {
				this.httpSessions.delete(httpSessionId)
			}
		}
	}

	private handleAwarenessRelay(
		sourceSessionId: string,
		message: AwarenessUpdateMessage,
		cursorTarget: AwarenessCursorTarget | undefined,
	): void {
		// Only sessions that completed an accepted handshake take part in presence. The
		// first update binds the session's awareness clientId (later updates must use
		// it) and its presence partition.
		const session = this.sessions.get(sourceSessionId)
		if (!session || !session.isStreaming()) return

		if (!this.awarenessRelay.hasClient(sourceSessionId)) {
			this.awarenessRelay.addClient(
				sourceSessionId,
				message.clientId,
				session.getTransport(),
				session.getPresencePartitionKey(),
			)
		}
		// An update the relay will drop (another client's id, or no entry of its own)
		// changes nothing, not even which record the session's presence names.
		if (!this.awarenessRelay.accepts(sourceSessionId, message)) return
		let audience = this.awarenessAudience(session, cursorTarget)
		if (cursorTarget !== undefined && cursorTarget.invalid !== true) {
			const key = presenceRecordKey(cursorTarget.collection, cursorTarget.recordId)
			this.setPresenceTarget(sourceSessionId, {
				collection: cursorTarget.collection,
				recordId: cursorTarget.recordId,
				key,
			})
			if (
				cursorTarget.asOf !== undefined &&
				this.presenceRecords.touchedSince(key, cursorTarget.asOf)
			) {
				// Writes kept landing on the record while the session read it, so the row may
				// predate one of them: the state is shown to nobody (never on the stale row)
				// until the re-decision below reads the record after those writes.
				audience = () => false
				this.schedulePresenceRefresh(key)
			}
		} else {
			this.setPresenceTarget(sourceSessionId, null)
		}
		this.awarenessRelay.handleUpdate(sourceSessionId, message, audience)
	}

	/** Point a session's presence at a record (or at none), keeping the index in step. */
	private setPresenceTarget(
		sessionId: string,
		target: { collection: string; recordId: string; key: string } | null,
	): void {
		const previous = this.presenceTargets.get(sessionId)
		if (previous) {
			const sessions = this.presenceTargetsByKey.get(previous.key)
			sessions?.delete(sessionId)
			if (sessions?.size === 0) this.presenceTargetsByKey.delete(previous.key)
		}
		if (target === null) {
			this.presenceTargets.delete(sessionId)
			return
		}
		this.presenceTargets.set(sessionId, target)
		let sessions = this.presenceTargetsByKey.get(target.key)
		if (!sessions) {
			sessions = new Set()
			this.presenceTargetsByKey.set(target.key, sessions)
		}
		sessions.add(sessionId)
	}

	/**
	 * Records changed (`operations`, or anything when null): re-decide the audience of
	 * every presence cursor on one of them (F16). A record that moved out of a session's
	 * grant takes the presence on it out of that session, and one that moved in brings
	 * it, without waiting for the sender's next update; catch-ups use the new audience.
	 * Every write is noted first, so a presence read that began before it is never
	 * taken as current.
	 */
	private refreshPresence(operations: readonly Operation[] | null): void {
		if (operations === null) {
			this.presenceRecords.touch(null)
			for (const key of this.presenceTargetsByKey.keys()) this.schedulePresenceRefresh(key)
			return
		}
		const keys = new Set(operations.map((op) => presenceRecordKey(op.collection, op.recordId)))
		this.presenceRecords.touch(keys)
		for (const key of keys) {
			if (this.presenceTargetsByKey.has(key)) this.schedulePresenceRefresh(key)
		}
	}

	/** Re-decide the presence on one record, coalesced with a re-decision already running. */
	private schedulePresenceRefresh(key: string): void {
		const running = this.presenceRefreshes.get(key)
		if (running) {
			running.dirty = true
			return
		}
		const state = { dirty: true }
		this.presenceRefreshes.set(key, state)
		void this.runPresenceRefresh(key, state)
	}

	private async runPresenceRefresh(key: string, state: { dirty: boolean }): Promise<void> {
		let staleReads = 0
		try {
			while (state.dirty) {
				state.dirty = false
				const sessions = this.presenceTargetsByKey.get(key)
				const first = sessions?.values().next()
				const target = first && !first.done ? this.presenceTargets.get(first.value) : undefined
				if (!target) return
				let stored: MaterializedRecord | null | undefined
				try {
					const read = await this.presenceRecords.read(target.collection, target.recordId)
					if (this.presenceRecords.touchedSince(key, read.asOf)) {
						// A write landed during the read, so the row may predate it: read again.
						// A record still overtaken after that is shown to nobody (never on the
						// stale row) until a read no write overtook decides it.
						state.dirty = true
						if (staleReads < 2) {
							staleReads += 1
							continue
						}
						stored = undefined
					} else {
						stored = read.stored
					}
				} catch {
					// Unreadable now: nobody may see it until it can be decided again.
					stored = undefined
				}
				staleReads = 0
				// Applied to the sessions on the record NOW (a cursor that moved away is no
				// longer here; one that just arrived made its own decision on a current read).
				for (const sessionId of this.presenceTargetsByKey.get(key) ?? []) {
					const session = this.sessions.get(sessionId)
					if (!session) continue
					this.awarenessRelay.updateAudience(
						sessionId,
						stored === undefined
							? () => false
							: this.awarenessAudience(session, {
									collection: target.collection,
									recordId: target.recordId,
									stored,
								}),
					)
				}
			}
		} finally {
			if (this.presenceRefreshes.get(key) === state) this.presenceRefreshes.delete(key)
		}
	}

	/**
	 * Who may see a presence state (F16). A state whose cursor names a record reaches
	 * exactly the sessions whose download scope contains that record, the rule of the
	 * Yjs doc channel, and only when the sender may read the record too: collaborators
	 * with different grants see each other on the documents they share, and nobody
	 * sees presence on a record outside their grant. A malformed cursor reaches
	 * nobody. A state without a cursor names no record: it reaches only sessions of
	 * the same presence partition (identical download scope; anonymous sessions are
	 * each their own partition).
	 */
	private awarenessAudience(
		source: ClientSession,
		cursorTarget: AwarenessCursorTarget | undefined,
	): AwarenessAudience {
		if (cursorTarget === undefined) {
			const partition = source.getPresencePartitionKey()
			return (targetSessionId) => {
				const target = this.sessions.get(targetSessionId)
				return target?.isStreaming() === true && target.getPresencePartitionKey() === partition
			}
		}
		if (cursorTarget.invalid === true) return () => false
		const { collection, recordId, stored } = cursorTarget
		if (!source.canReceiveRecord(collection, recordId, stored)) return () => false
		return (targetSessionId) =>
			this.sessions.get(targetSessionId)?.canReceiveRecord(collection, recordId, stored) ?? false
	}

	private handleYjsDocRelay(
		sourceSessionId: string,
		message: YjsDocUpdateMessage,
		storedRecord: MaterializedRecord | null,
	): void {
		if (!this.sessions.has(sourceSessionId)) {
			return
		}
		// The session already authorized the sender's write. Deliver only to sessions
		// whose download scope contains the stored record.
		this.yjsDocRelay.handleUpdate(sourceSessionId, message, (targetSessionId) => {
			const target = this.sessions.get(targetSessionId)
			return target
				? target.canReceiveRecord(message.collection, message.recordId, storedRecord)
				: false
		})
	}

	/** Open a new HTTP long-poll session bound to `principal`, under a fresh random id. */
	private openHttpSession(principal: HttpPrincipal | null): HttpSessionEntry {
		const transport = new HttpServerTransport(this.serializer, {
			maxQueuedBytes: this.maxBufferedBytes,
		})
		const sessionId = this.handleConnection(transport)
		const entry: HttpSessionEntry = {
			id: generateHttpSessionId(),
			sessionId,
			transport,
			principal,
			lastSeenAtMs: Date.now(),
		}
		this.httpSessions.set(entry.id, entry)
		this.httpSessionIdBySession.set(sessionId, entry.id)
		return entry
	}
}

/** Options for {@link KoraSyncServer.drain}. */
export interface SyncDrainOptions {
	/** The longest to wait for messages already received, in milliseconds. */
	readonly timeoutMs: number
	/** Ends the wait early when it aborts, for example because the process is told to stop. */
	readonly signal?: AbortSignal
	/** The error code refused clients are given. Defaults to `SERVER_DRAINING`. */
	readonly code?: string
	/** The message beside the code. */
	readonly message?: string
}

/** The identity an HTTP session is bound to (RT-2). */
interface HttpPrincipal {
	userId: string
	deviceId: string | null
	anonymous: boolean
}

interface HttpSessionEntry {
	/** Server-issued, high-entropy id the client presents on every request. */
	id: string
	/** The ClientSession behind it. */
	sessionId: string
	transport: HttpServerTransport
	/** Principal of the request that opened it; null without a real auth provider. */
	principal: HttpPrincipal | null
	lastSeenAtMs: number
}

function principalOf(context: AuthContext): HttpPrincipal {
	const deviceId = context.metadata?.deviceId
	return {
		userId: context.userId,
		deviceId: typeof deviceId === 'string' ? deviceId : null,
		anonymous: context.anonymous === true,
	}
}

/**
 * Same principal. Anonymous principals get a fresh userId per authentication, so two
 * anonymous principals match on anonymity alone; their session id is their only
 * credential.
 */
function samePrincipal(a: HttpPrincipal | null, b: HttpPrincipal | null): boolean {
	if (a === null || b === null) return a === b
	if (a.anonymous || b.anonymous) return a.anonymous && b.anonymous
	return a.userId === b.userId && a.deviceId === b.deviceId
}

/** The token of a `Bearer <token>` header; '' when absent (anonymous); null when malformed. */
function parseBearer(authorization: string | undefined): string | null {
	if (authorization === undefined || authorization.trim() === '') return ''
	const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim())
	return match?.[1] ?? null
}

/** 256 random bits, base64url: an unguessable HTTP session id. */
function generateHttpSessionId(): string {
	const bytes = new Uint8Array(HTTP_SESSION_ID_BYTES)
	globalThis.crypto.getRandomValues(bytes)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The distinct collections a set of operations writes. */
function collectionsOf(operations: Operation[]): Set<string> {
	return new Set(operations.map((op) => op.collection))
}

/**
 * Estimate the total byte size of serialized operations.
 * Used for bandwidth tracking.
 */
function estimateOperationByteSize(operations: Operation[]): number {
	let total = 0
	for (const op of operations) {
		total += JSON.stringify(op).length
	}
	return total
}

function normalizeHttpBody(body: string | Uint8Array, contentType?: string): string | Uint8Array {
	if (body instanceof Uint8Array) {
		return body
	}

	if (contentType?.includes('application/x-protobuf')) {
		return new TextEncoder().encode(body)
	}

	return body
}

/** When `acceptResuppliedHistory` ends, in ms. An endless or unsupported one is refused. */
function resupplyDeadline(config: KoraSyncServerConfig): number | undefined {
	const accept: unknown = config.acceptResuppliedHistory
	if (accept === undefined) return undefined
	const until =
		typeof accept === 'object' && accept !== null && 'until' in accept ? accept.until : undefined
	if (!(until instanceof Date) || Number.isNaN(until.getTime())) {
		throw new SyncError(
			'acceptResuppliedHistory must be { until: Date }: a time by which your devices have reconnected after the restore. Leave it out to take back only what each device wrote itself.',
			{ acceptResuppliedHistory: accept },
		)
	}
	const { store } = config
	if (!store.reserveNodeForAuthor || !store.getAuthorThrough || !store.advanceAuthorThrough) {
		throw new SyncError(
			'acceptResuppliedHistory needs a store with reserveNodeForAuthor, getAuthorThrough and advanceAuthorThrough.',
		)
	}
	return until.getTime()
}
