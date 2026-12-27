import type { KoraEventEmitter, OperationTransform } from '@korajs/core'
import type { MessageSerializer } from '@korajs/sync'
import type { OperationValidator } from './apply/operation-validator'
import type { ServerMetricsCollector } from './diagnostics/server-metrics-collector'
import type { Logger } from './logging/structured-logger'
import type { ReadThroughOptions } from './read/read-limits'
import type { OperationsCommittedHandler } from './server/operations-committed'
import type { FullDownloadLimits } from './session/download-turns'
import type { ServerStore } from './store/server-store'

/**
 * Authenticated client context. Returned by an AuthProvider after validation.
 */
export interface AuthContext {
	/** Unique user identifier */
	userId: string
	/** Per-collection sync scopes (optional) */
	scopes?: Record<string, Record<string, unknown>>
	/** Server-authoritative records this session may receive. Overrides `scopes`. */
	downlinkScopes?: Record<string, Record<string, unknown>>
	/** Server-authoritative records this session may upload. Overrides `scopes`. */
	uplinkScopes?: Record<string, Record<string, unknown>>
	/** Arbitrary metadata about the authenticated user */
	metadata?: Record<string, unknown>
	/**
	 * True for an unauthenticated (anonymous) principal, such as the fallback of
	 * `MixedAuthProvider`. Its `userId` is not stable across connections, so node-id
	 * claims are keyed by the shared anonymous owner instead: an anonymous device can
	 * reconnect with its node id, but can never take a signed-in user's node id.
	 */
	anonymous?: boolean
	/**
	 * When the credential that authenticated this session expires (ms since
	 * epoch). A session must not outlive its credential: the sync server can
	 * close it with a retriable AUTH_EXPIRED so the client refreshes (AUTH-11).
	 */
	expiresAt?: number
	/**
	 * Capability grants: roles in groups this session holds because of its credential (a
	 * share link, a signed invitation URL), not because of a membership row. Under access
	 * rules each acts as a membership of the session's principal, held from the start of
	 * the group's history, so every rule that admits members of the group admits the
	 * session (reads, writes, rich text, presence, blobs). An anonymous session holds them
	 * too, though `owner()` rules never match it. Only the auth provider sets them (the
	 * client cannot); a grant naming a collection that is not a group collection, a role
	 * the schema does not order, a group record that does not exist, or an expired grant
	 * gives nothing. They are not memberships of the store: `roleOf` and `server.access`
	 * never see them. Ignored when the schema declares no access rules.
	 */
	accessGrants?: readonly AccessGrant[]
}

/** A capability grant (see {@link AuthContext.accessGrants}). */
export interface AccessGrant {
	/** The group: its key (`documents:<id>`) or `[collection, id]`. */
	group: string | readonly [string, string]
	/** A role of the schema's `access.roles`. */
	role: string
	/** When the grant ends (ms since epoch); unset: with the session. */
	expiresAt?: number
}

/**
 * Interface for authenticating incoming client connections.
 * Implementations validate tokens and return an AuthContext on success.
 */
export interface AuthProvider {
	/**
	 * Validate an authentication token.
	 * @param token - The token to validate
	 * @param options - `signal` is aborted when the read endpoint stops waiting for the call
	 *   (its deadline passed); a provider that can cancel its work (a fetch, a query) should
	 *   pass it on. Ignoring it is allowed.
	 * @returns AuthContext if valid, null if rejected
	 */
	authenticate(token: string, options?: { signal?: AbortSignal }): Promise<AuthContext | null>
	/**
	 * Optional revocation feed. When present, `KoraSyncServer` subscribes on
	 * construction and calls {@link KoraSyncServer.terminateSessions} for every
	 * event, so a revoked device or user loses its live sync sessions immediately
	 * (AUTH-11). The built-in `createKoraAuthServer().auth` provides it.
	 *
	 * @returns An unsubscribe function
	 */
	onRevoke?(listener: (event: SessionRevocation) => void | Promise<void>): () => void
}

/**
 * Which live sync sessions a credential revocation ends. `userId` alone ends
 * every session of that user; with `deviceId` only that device's sessions
 * (matched against `AuthContext.metadata.deviceId`).
 */
export interface SessionRevocation {
	userId?: string
	deviceId?: string
}

/** Options for {@link KoraSyncServer.terminateSessions}. */
export interface TerminateSessionsFilter extends SessionRevocation {
	/**
	 * Error code sent to the client before the session closes. Both are retriable:
	 * the client refreshes its credentials and re-handshakes, and the server then
	 * decides again. Defaults to `'AUTH_REVOKED'`.
	 */
	code?: 'AUTH_REVOKED' | 'AUTH_EXPIRED'
}

/**
 * Configuration for creating a KoraSyncServer.
 */
export interface KoraSyncServerConfig {
	/** Server-side operation store */
	store: ServerStore
	/** WebSocket server port (standalone mode) */
	port?: number
	/** Host to bind to (standalone mode). Defaults to '0.0.0.0'. */
	host?: string
	/** Authentication provider. If omitted, all connections are accepted. */
	auth?: AuthProvider
	/** Message serializer. Defaults to JsonMessageSerializer. */
	serializer?: MessageSerializer
	/** Event emitter for DevTools integration */
	emitter?: KoraEventEmitter
	/**
	 * Maximum concurrent client connections (sessions, including ones still
	 * handshaking). A connection over the limit gets a retriable `MAX_CONNECTIONS` error
	 * and is closed. 0 = unlimited. Defaults to 10,000.
	 */
	maxConnections?: number
	/**
	 * Interval between WebSocket pings, in ms (SRV-6, LMS #12). A connection that
	 * leaves two pings in a row unanswered is terminated, which ends its session.
	 * Applies to the standalone server and `createProductionServer`. Defaults to 25
	 * seconds; 0 disables probing.
	 */
	heartbeatIntervalMs?: number
	/**
	 * Interval of the application-level `heartbeat` message sent to clients that
	 * advertise support for it (browsers cannot see WebSocket pings), in ms. A client
	 * that hears nothing for about 2.5 intervals reconnects. Defaults to 25 seconds; 0
	 * disables it.
	 */
	appHeartbeatIntervalMs?: number
	/**
	 * End-to-end encryption policy (protocol v2, ENC-3). With `required: true` an
	 * uploaded plaintext operation that carries data is refused non-retriably
	 * (`PLAINTEXT_REJECTED`), unless `allowPlaintextMigration` opens a migration window.
	 * Encrypted operations (envelope v2) are always stored opaquely, never transformed.
	 */
	encryption?: { required: boolean; allowPlaintextMigration?: boolean }
	/**
	 * Time a new connection has to send its handshake, in ms. Defaults to 10 seconds;
	 * 0 disables the deadline.
	 */
	handshakeTimeoutMs?: number
	/**
	 * Bytes that may wait unsent for one client (WebSocket send buffer, or the queue of
	 * an HTTP long-poll client that stopped polling) before it is disconnected as a slow
	 * consumer. Defaults to 32 MiB; 0 disables the ceiling. The delivery stream pauses
	 * well before this (`deliveryHighWaterBytes`).
	 */
	maxBufferedBytes?: number
	/**
	 * Queued outbound bytes above which a client's delivery stream pauses until the
	 * client drains them (backpressure). Defaults to 1 MiB.
	 */
	deliveryHighWaterBytes?: number
	/**
	 * Delivery bytes a client may have sent but not acknowledged before its stream pauses
	 * for acknowledgments, which also bounds what one retransmission repeats. Defaults to
	 * 2 MiB; 0 disables the bound.
	 */
	deliveryMaxUnackedBytes?: number
	/**
	 * Most bytes of operations in one delivery batch, and in one page of a full download (what a
	 * new device gets under access rules). `batchSize` bounds a batch by count as well. A single
	 * larger operation is sent on its own. A device on a slow line gets smaller ones, down to one
	 * operation. Defaults to 1 MiB. Keep it well below `maxBufferedBytes`.
	 */
	deliveryBatchBytes?: number
	/**
	 * How many full downloads this server sends at once; the rest wait in turn. Defaults to 4. A
	 * server made by `createSharedServer` uses its own `fullDownloads` for all its runtimes.
	 */
	fullDownloads?: FullDownloadLimits
	/**
	 * WebSocket permessage-deflate compression. `true` (the default) compresses messages
	 * of 1 KiB or more without keeping a compression context between messages, which
	 * cuts sync payloads several-fold on 2G/3G links at a bounded memory cost per
	 * connection. `false` disables it; an object is passed to `ws` as is.
	 */
	perMessageDeflate?: boolean | Record<string, unknown>
	/** Maximum operations per sync batch. Defaults to 100. */
	batchSize?: number
	/**
	 * How often to retransmit unacknowledged non-watermark relay batches, in
	 * milliseconds. Defaults to 2000. Set to 0 to disable periodic retransmit.
	 */
	relayRetransmitIntervalMs?: number
	/**
	 * How often the server checks the authoritative delivery log for writes that did
	 * not pass through this KoraSyncServer instance, in milliseconds. Defaults to
	 * 2000. Set to 0 to disable polling.
	 */
	deliveryPollIntervalMs?: number
	/**
	 * Schema version the server expects. Defaults to `store.getSchema()?.version`
	 * when the store has been configured with a schema, otherwise `1`.
	 */
	schemaVersion?: number
	/**
	 * Inclusive range of client schema versions accepted at handshake.
	 * Defaults to `{ min: schemaVersion, max: schemaVersion }`.
	 */
	supportedSchemaVersions?: { min: number; max: number }
	/**
	 * Schema transforms from older client schema versions to the server schema version.
	 * Required when `supportedSchemaVersions.min` is lower than `schemaVersion` and
	 * operation shapes changed across versions. They run at fold time (RT-84): every
	 * operation is stored and delivered exactly as uploaded; authorization, validators
	 * and the store's fold use its transformed view. The server hands this list to its
	 * store (`setOperationTransforms`); pass it to `store.setSchema` too to fold with it
	 * from the first start. Transforms must be pure and deterministic.
	 */
	operationTransforms?: OperationTransform[]
	/**
	 * Extra partition fields per collection for the delivery visibility index (C2), for
	 * providers whose scopes name fields the schema does not declare: a `TokenAuthProvider`
	 * scope is an arbitrary map, so the server cannot infer it. Fields from the schema's
	 * `scope` / `sync` declarations and from access read rules are included automatically.
	 * A scope on a field that is in neither is still correct, only read collection by
	 * collection (and reported as `delivery.partition_miss`). Changing this list rebuilds the
	 * index in the background; sessions use the global scan until it is rebuilt.
	 *
	 * @example
	 * ```typescript
	 * new KoraSyncServer({ store, auth, deliveryPartitions: { lessons: ['schoolId'] } })
	 * ```
	 */
	deliveryPartitions?: Record<string, string[]>
	/** WebSocket path (standalone mode). Defaults to '/'. */
	path?: string
	/** Structured logger. Defaults to pretty-print in dev, JSON lines in production. */
	logger?: Logger
	/** Server metrics collector. Created automatically if omitted. */
	metricsCollector?: ServerMetricsCollector
	/** Enable built-in dashboard and metrics endpoints. Defaults to true. */
	enableDashboard?: boolean
	/**
	 * Resolve a blob chunk by content hash from server-side storage. Optional.
	 * When provided, the server answers blob chunk requests directly from its own
	 * store; when absent, the server relays chunk requests among connected peers
	 * without storing any blob bytes itself.
	 */
	resolveBlobChunk?: (hash: string) => Promise<Uint8Array | null>
	/**
	 * Persist a client-uploaded blob chunk (or manifest) centrally, keyed by its
	 * content hash. Optional. When provided, the server advertises central blob
	 * storage at handshake, clients upload the bytes behind their `blob` fields,
	 * and those bytes remain available to other devices after the authoring device
	 * goes offline. Pair with `resolveBlobChunk` (both backed by the same store)
	 * so uploaded blobs can then be served. `toServerBlobCallbacks` in
	 * `@korajs/store` derives both from a `ContentAddressedBlobStore`.
	 */
	persistBlobChunk?: (hash: string, bytes: Uint8Array) => Promise<void> | void
	/**
	 * Limits on the blob side channel. `maxChunkBytes` (default 1 MiB) caps one
	 * pushed chunk or manifest, `maxBytesPerSession` (default 256 MiB) caps the total
	 * a session may push for central persistence, `maxPendingRequestsPerSession`
	 * (default 256) and `pendingRequestTtlMs` (default 60s) bound the chunk requests
	 * the relay remembers per session.
	 */
	blobLimits?: {
		maxChunkBytes?: number
		maxBytesPerSession?: number
		maxPendingRequestsPerSession?: number
		pendingRequestTtlMs?: number
		/**
		 * Blob chunk requests one session may make per minute, a budget separate from
		 * `maxOpsPerMinute` (one request per chunk, so a large blob makes many). Over
		 * it, a request is answered with a retriable `throttled` response the client
		 * backs off on (RT-24). Defaults to 6000.
		 */
		maxRequestsPerMinute?: number
	}
	/**
	 * Largest WebSocket message the standalone server (and `createProductionServer`)
	 * accepts, in bytes. Larger frames are refused by the socket layer before they are
	 * buffered. Defaults to 32 MiB (the `ws` library default is 100 MiB).
	 */
	maxMessageBytes?: number
	/**
	 * Largest WebSocket message, in bytes, taken before a client's handshake is accepted. A
	 * larger one closes the connection (1009) before it is held whole or parsed, and logs
	 * `session.handshake_too_large`. Defaults to 1 MiB, never above `maxMessageBytes`. A
	 * handshake grows with the devices that ever wrote to the data (about 46 bytes each), the
	 * scope and the live query views; raise this for an app with more than about 15,000 devices.
	 */
	maxHandshakeBytes?: number
	/**
	 * Maximum serialized byte size of a single client operation accepted at sync
	 * ingest. Operations larger than this are rejected before materialization.
	 * Defaults to 256 KiB. Set once here to enforce one payload cap across every
	 * connected client instead of configuring each session.
	 */
	maxOperationBytes?: number
	/**
	 * Maximum operations accepted per device node per minute (fixed window). The budget
	 * belongs to the node id (bound to its principal when auth is configured), not to
	 * the connection, so reconnecting does not reset it (SRV-6). Operations beyond the
	 * limit get a retriable `RATE_LIMIT` until the window resets. Defaults to 600.
	 */
	maxOpsPerMinute?: number
	/**
	 * Maximum operations accepted per authenticated principal per minute, across all of
	 * its device nodes, on top of the per-node `maxOpsPerMinute`. Without it a user could
	 * multiply the per-node budget by minting node ids. Keyed by the provider's user id;
	 * anonymous and unauthenticated sessions (no stable principal) have only the per-node
	 * budget. Defaults to 4 x `maxOpsPerMinute` (2400), so one busy device never meets it
	 * and a user's devices share it. `0` disables the per-user budget.
	 */
	maxOpsPerMinutePerUser?: number
	/**
	 * Largest operation batch accepted from a client in one message. A larger batch is
	 * refused whole with `BATCH_TOO_LARGE` before the server decodes it or reads the
	 * store, so one message cannot buy unbounded work. Defaults to 1000 (the client
	 * sends batches of 100 by default).
	 */
	maxOpsPerBatch?: number
	/**
	 * Names the history this server's database holds, as an opaque string of at most 256
	 * characters. Give it a new value whenever the database is replaced by another copy of
	 * itself, such as an older backup, and keep it otherwise: it must be the same on every
	 * instance and across restarts. Store it outside the database it names.
	 *
	 * A device that last synced under another value receives everything again from the start and
	 * sends back the operations the replacement lost, its own and those it had received from
	 * other devices, before it uploads anything else. Until it confirmed the new value its
	 * uploads are refused (`REBASE_REQUIRED`). Clients older than this option sync as they do
	 * without it. Unset, nothing changes.
	 */
	historyEpoch?: string
	/**
	 * With a `historyEpoch`: until when a device may send back operations another device wrote.
	 * Set it together with the new epoch after a restore, to a time by which your devices have
	 * reconnected. Unset, the default, each device sends back only its own.
	 *
	 * Each operation is judged by the sending session's scopes, access rules and
	 * `validateOperation`, and its content must match its id, but nothing proves who wrote it:
	 * until then a signed-in user could store a write of their own under another device's node
	 * id. That is why it always ends. Needs a store with `reserveNodeForAuthor`,
	 * `getAuthorThrough` and `advanceAuthorThrough`, as the built-in ones have.
	 */
	acceptResuppliedHistory?: { until: Date }
	/**
	 * Most values one `$in` scope predicate may hold, in either direction. A grant
	 * with more is refused at handshake with `SCOPE_PREDICATE_LIMIT`, so an auth
	 * provider bug cannot hand one session an unbounded predicate that every delivery
	 * and revalidation then evaluates. Defaults to 100. See the production server
	 * guide for the measured cost of larger values before raising it.
	 */
	maxScopePredicateValues?: number
	/**
	 * Most entries a client's handshake `syncQueries` (its reactive query views) may hold. A
	 * longer list is refused with `SYNC_QUERIES_LIMIT`, and a malformed one with
	 * `INVALID_SYNC_QUERIES`, before the server deduplicates it. Defaults to 1000.
	 */
	maxSyncQueries?: number
	/**
	 * Most messages a session holds received but not yet handled (it handles them one at a
	 * time, so they queue behind a slow sign-in or a large batch). Past it the session is
	 * closed with the retriable `INBOUND_QUEUE_FULL`. Until a handshake is accepted only 16
	 * may queue. Defaults to 10000 (bytes are bounded by `maxQueuedBytes`).
	 */
	maxQueuedMessages?: number
	/** Most bytes of received frames a session holds not yet handled. Defaults to 64 MiB. */
	maxQueuedBytes?: number
	/**
	 * Live rich-text updates (`yjs-doc-update`) a session may relay per minute. Each costs a
	 * store read and fans out to every peer in scope; past the budget an update is dropped with
	 * the retriable `YJS_UPDATE_THROTTLED` (rich text also syncs as operations, so nothing
	 * durable is lost). Defaults to 1200.
	 */
	maxYjsUpdatesPerMinute?: number
	/** Largest live rich-text update relayed, in bytes (`YJS_UPDATE_TOO_LARGE` above). Defaults to 1 MiB. */
	maxYjsUpdateBytes?: number
	/**
	 * Accept anonymous devices whose node claim predates confirmed claims (RT-21):
	 * nodes whose operation history predates node claims (a database written by a
	 * beta.12 or older server, which recorded no claims; RT-91), nodes held by the
	 * pre-release shared anonymous owner, and provisional claims that expired without
	 * the device ever confirming its node token (beta.12 and older clients have no
	 * token support). Accepted with a deprecation warning and re-issued a token.
	 * Defaults to `true` (deprecated; the flip to `false` is not scheduled yet). With
	 * `false`, such devices rotate to a fresh node id instead (beta.12 clients cannot
	 * rotate and stay refused).
	 *
	 * With `MixedAuthProvider`, a node with pre-claims history may also be a signed-in
	 * user's beta.12 device: an anonymous device can take such a node, as it could on
	 * beta.12. Set this to `false` if that matters more than keeping anonymous beta.12
	 * devices syncing.
	 */
	allowLegacyAnonymousClaims?: boolean
	/**
	 * Automatic device handover after an upgrade from beta.12 (F1). When a signed-in
	 * device presents a node id that has operation history but no owner (beta.12
	 * recorded no node claims) or that an administrator released, and the node id
	 * equals the device id the auth provider verified for that user
	 * (`AuthContext.metadata.deviceId`, set by the built-in `KoraAuthProvider` from the
	 * token), the node is claimed for that user in one atomic step instead of being
	 * refused `NODE_ID_CLAIMED`. A node another principal owns is never taken.
	 * Defaults to `true`. A custom auth provider must set `metadata.deviceId` only to
	 * a device id it verified as registered to the user; set this to `false` if yours
	 * cannot guarantee that.
	 */
	deviceNodeHandover?: boolean
	/**
	 * What to do when a signed-in session's grant restricts no collection, so every user
	 * syncs every other user's data (F4). That happens when the auth provider returns
	 * a claims grant (the built-in provider's default) and the schema declares no sync
	 * rule binding it, or when a provider returns no scopes. `'warn'` (default) logs it
	 * once per provider; `'allow'` silences it for apps whose users all share one data
	 * set; `'refuse'` refuses such handshakes with `UNSCOPED_SHARING_REFUSED`.
	 * Anonymous sessions are not judged: their grant is the app's own choice.
	 */
	unscopedSharing?: 'warn' | 'allow' | 'refuse'
	/**
	 * @deprecated No effect. A schema that declares access rules is always enforced:
	 * uploads are authorized against the writer's memberships at decision time, and every
	 * live session's download stream follows membership changes at their sequence. Setting
	 * it logs a warning. See the Access Rules guide.
	 */
	experimentalAccessRules?: boolean
	/**
	 * How often (ms) memberships whose `expiresAt` passed are ended with a server write,
	 * when the schema declares access rules. Default 60 000; 0 disables the timer (call
	 * `server.access.sweepExpired()` yourself). Authorization treats an expired
	 * membership as ended either way.
	 */
	accessSweepIntervalMs?: number
	/**
	 * How long an anonymous device's provisional node claim may stay unconfirmed and
	 * still be re-issued to a device that presents no token (a handshake response lost
	 * in transit), in milliseconds (RT-21). Defaults to 24 hours.
	 */
	anonymousClaimTtlMs?: number
	/**
	 * How often every live session's credential is re-validated with the auth
	 * provider, in milliseconds (RT-18). A revocation persisted by another server
	 * instance ends the session here within this interval. Defaults to 30 seconds; 0
	 * disables it (sessions then end only through this process's `onRevoke` feed,
	 * `terminateSessions`, or credential expiry).
	 */
	sessionRevalidationIntervalMs?: number
	/**
	 * How long an HTTP long-poll session may go without any request before the server
	 * closes it, in milliseconds. Defaults to 2 minutes; 0 disables expiry.
	 */
	httpSessionIdleTimeoutMs?: number
	/**
	 * The read-through endpoint, `POST <syncPath>/read` (first-visit parity): answers a
	 * query from the server's current rows under the grant the sync stream would give the
	 * same credential, so a first visit can show data before its replica exists. On by
	 * default; `{ enabled: false }` makes it answer 404. See `docs/api/server.md`.
	 */
	readThrough?: ReadThroughOptions
	/**
	 * Adjudicate untrusted client operations before they become authoritative.
	 *
	 * Runs at sync ingestion for every incoming client operation, after HLC
	 * ordering and the built-in guards, and before materialization. Return
	 * `accept` to let it through, `reject` to refuse it (a structured rejection
	 * travels back to the submitter and the op never enters the authoritative
	 * log), or `ignore` when the server has handled it out of band. This is what
	 * lets Kora serve public / multi-tenant apps where the client is not trusted.
	 * Omit it and every operation is accepted, as before.
	 */
	validateOperation?: OperationValidator
	/**
	 * Called once per batch of operations after they are durably committed, for every
	 * write path: device uploads over WebSocket and HTTP (`source: 'sync'`, with the
	 * session's `auth`) and server-authored writes through `server.kora`,
	 * `server.access`, the spaces routes, `applyLocalOperation` and
	 * `relayServerOperations` (`source: 'server'`). Referential side effects and
	 * cross-record corrections are part of the batch that caused them. Refused,
	 * ignored and duplicate operations never appear, and a backup restore does not call
	 * it. Use it to react to a write that must have happened (a share revoked: call
	 * `revalidateSessions()`, clean up app rows), where `validateOperation`, which runs
	 * before the commit, cannot.
	 *
	 * It fires on the instance that committed the batch only. It is not awaited: a
	 * handler that throws or rejects is logged (`operations.commit_hook_failed`),
	 * counted as an error and emitted (`server:commit-hook-failed`), and never affects
	 * the commit. More handlers can be added with `server.onOperationsCommitted(...)`.
	 */
	onOperationsCommitted?: OperationsCommittedHandler
}

/**
 * Request envelope for the server-side HTTP sync endpoint.
 *
 * Map it from your HTTP framework: `sessionId` from the `x-kora-session` header and
 * `authorization` from the `Authorization` header, on every request.
 */
export interface HttpSyncRequest {
	/** HTTP method */
	method: 'GET' | 'POST'
	/**
	 * The server-issued session id (`x-kora-session` request header). Absent only on
	 * the POST that opens a session (the handshake); the response to that POST
	 * carries the new id in its `x-kora-session` header. Never chosen by the client.
	 */
	sessionId?: string
	/**
	 * The raw `Authorization` header (`Bearer <token>`). With an auth provider
	 * configured, EVERY request is authenticated and must resolve to the same
	 * principal and device as the session it names (RT-2).
	 */
	authorization?: string
	/** Optional raw request payload for POST */
	body?: string | Uint8Array
	/** Value of the Content-Type header for POST payloads */
	contentType?: string
	/** Value of the If-None-Match header for GET polling */
	ifNoneMatch?: string
}

/**
 * Response envelope for the server-side HTTP sync endpoint.
 */
export interface HttpSyncResponse {
	/** HTTP status code */
	status: 200 | 202 | 204 | 304 | 400 | 401 | 403 | 404 | 405 | 410 | 503
	/** Optional raw response payload */
	body?: string | Uint8Array
	/** Optional response headers */
	headers?: Record<string, string>
}

/**
 * Session state machine states.
 * - connected: initial state after transport connects
 * - authenticated: auth check passed (or skipped)
 * - syncing: exchanging delta operations during handshake
 * - streaming: steady state, real-time operation relay
 * - closed: session terminated
 */
export type SessionState = 'connected' | 'authenticated' | 'syncing' | 'streaming' | 'closed'

/**
 * Runtime status of a KoraSyncServer.
 */
export interface ServerStatus {
	/** Whether the server is running */
	running: boolean
	/** Number of currently connected clients */
	connectedClients: number
	/** Port the server is listening on (null if attach mode) */
	port: number | null
	/** Total operations stored */
	totalOperations: number
	/** Server uptime in milliseconds */
	uptime: number
	/** Server package version */
	version: string
	/** Schema version the server expects */
	schemaVersion: number
	/** Array of connected node IDs */
	connectedNodeIds: string[]
	/** Peak connections since server start */
	peakConnections: number
	/** Total connections handled since server start */
	connectionsTotal: number
	/** Operations received since server start */
	operationsReceived: number
	/** Operations sent since server start */
	operationsSent: number
	/** Error count since server start */
	errorCount: number
	/**
	 * Whether the sync handshake requires an authenticated device: an `AuthProvider` other
	 * than the development-only `NoAuthProvider` is configured. A boolean only; never a
	 * credential or a hint about one.
	 */
	authRequired: boolean
	/** The highest sync protocol version this server speaks (2 from 1.0.0-beta.13). */
	protocolVersion: number
}
