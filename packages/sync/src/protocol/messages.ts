import type {
	AtomicOp,
	EncryptedOperationEnvelope,
	HLCTimestamp,
	OperationType,
} from '@korajs/core'
import type { EncryptionKeyMessage } from '../encryption/key-messages'
import { isEncryptionKeyMessage } from '../encryption/key-messages'
import type { SyncQuerySubset } from '../scopes/query-subset'

export type WireFormat = 'json' | 'protobuf'

/**
 * Wire-format operation. Plain object (no Map) for JSON serialization.
 * Maps 1:1 with Operation, but uses Record instead of Map for version vectors.
 */
export interface SerializedOperation {
	id: string
	nodeId: string
	type: OperationType
	collection: string
	recordId: string
	data: Record<string, unknown> | null
	previousData: Record<string, unknown> | null
	timestamp: HLCTimestamp
	sequenceNumber: number
	causalDeps: string[]
	schemaVersion: number
	/** Atomic operation intents, present only when atomic ops were used. */
	atomicOps?: Record<string, AtomicOp>
	/** Groups this operation with others in an atomic transaction. */
	transactionId?: string
	/** Human-readable name for the mutation group. For DevTools display. */
	mutationName?: string
	/** Per-field versions of a server scope-entry insert (RT-27). Server-authored only. */
	fieldVersions?: Record<string, HLCTimestamp>
	/**
	 * Content-hash version of `id` (CORE-1, protocol v2). Absent means 1. Protobuf
	 * operation field 14.
	 */
	hashVersion?: 1 | 2
	/**
	 * Serialized fold state of a server scope-entry operation (W7). Server-authored
	 * only: the server strips it from device uploads. Protobuf operation field 15.
	 */
	foldState?: string
	/**
	 * End-to-end encryption envelope v2 (W9). `data` is then null or holds only the
	 * documented cleartext scope fields. Protobuf operation field 16 (JSON).
	 */
	encrypted?: EncryptedOperationEnvelope
}

/**
 * Handshake message sent by client to initiate sync.
 */
export interface HandshakeMessage {
	type: 'handshake'
	messageId: string
	nodeId: string
	/** Version vector as plain object (nodeId -> sequence number) */
	versionVector: Record<string, number>
	schemaVersion: number
	authToken?: string
	supportedWireFormats?: WireFormat[]
	/** Per-collection sync scope filters. Limits which records are synced to this client. */
	syncScope?: Record<string, Record<string, unknown>>
	/** Base64url-encoded delta cursor for resuming paginated initial sync */
	deltaCursor?: string
	/** Live query filters that further narrow synced data within auth/schema scope */
	syncQueries?: SyncQuerySubset[]
	/**
	 * The client's persisted delivery watermark: the highest server delivery sequence
	 * up to which it has contiguously applied every in-scope operation. Omitted (or 0)
	 * on first sync. When present, the server resumes the gap-free server->client
	 * stream from just after it, superseding the version-vector delta and the resume
	 * cursor for the server->client direction. Optional, so old servers ignore it.
	 */
	lastDeliverySequence?: number
	/**
	 * The delivery anchor (`OperationBatchMessage.deliveryAnchor`) of the batch that took
	 * `lastDeliverySequence` to its value. The server compares it with its own log: a
	 * different operation there means the log was rewound (a restored database) and the
	 * client is resynced from 0, so operations written after the restore are never
	 * skipped. Optional: omitted when unknown, and old servers ignore it.
	 */
	lastDeliveryAnchor?: string
	/**
	 * SYNC-11: canonical key (`scopeViewKey`) of the downlink scope the server accepted at
	 * this client's last handshake, when it differs from `syncScope`. A server that
	 * resolves a scope with the same key resumes the delivery stream from
	 * `acceptedScopeWatermark` instead of restarting it from 0. Optional; old servers
	 * ignore it.
	 */
	acceptedScopeKey?: string
	/** The client's delivery watermark for the view named by `acceptedScopeKey`. */
	acceptedScopeWatermark?: number
	/** The delivery anchor that goes with `acceptedScopeWatermark` (see `lastDeliveryAnchor`). */
	acceptedScopeAnchor?: string
	/**
	 * Access rules: the key of the read rules this client was last fully re-scoped under
	 * (`OperationBatchMessage.accessRulesKey`). A server running other rules re-scopes it.
	 */
	accessRulesKey?: string
	/** Opt in to client-local removal when records leave the accepted downlink view. */
	scopeExitPolicy?: 'retain' | 'retract'
	/**
	 * The per-device secret the server issued at this node id's first claim
	 * (`HandshakeResponseMessage.nodeToken`). An anonymous principal must present it
	 * to reconnect with its node id, so another anonymous client cannot take the node
	 * over (RT-12). Stored by the client next to its node id; never sent elsewhere.
	 */
	nodeToken?: string
	/**
	 * Set by a client transport that understands `heartbeat` messages (LMS #12). Only
	 * then does the server send them, so an older client never receives a message type
	 * it cannot decode. Old servers ignore it.
	 */
	supportsHeartbeat?: boolean
	/**
	 * Capability (RT-37): this client reserves each operation's sequence number inside
	 * the same local transaction that writes the operation, so it never puts two
	 * different operations under one `(nodeId, sequenceNumber)`. Only for such a client
	 * does the server refuse a second, different operation under a held sequence
	 * (`SEQUENCE_CONFLICT`). A client that omits it (Kora <= beta.12, which could give
	 * two concurrent transactions one number) is served as legacy: such a pair is
	 * stored, both operations are delivered, and a warning is logged. Old servers
	 * ignore it. Protobuf field 45.
	 */
	sequenceReservation?: boolean
	/**
	 * Sync protocol version the client speaks (`SYNC_PROTOCOL_VERSION`). Absent means 1
	 * (Kora <= beta.12). A protocol-2 client sends hash-version-2 operation ids, the
	 * encryption envelope v2 and always `sequenceReservation`. Protobuf field 47.
	 */
	protocolVersion?: number
	/**
	 * Capability (beta.15): this client judges disjunctive scopes (`{ $or: [...] }`)
	 * with the shared matcher. A server whose resolved grant for this session contains a
	 * disjunction refuses a client that omits it (`CLIENT_TOO_OLD`): an older client
	 * would read `$or` as a field name, find every record outside its scope and, under
	 * `scopeExit: 'retract'`, remove its own local data. Old servers ignore it. Carried
	 * over protobuf by the residual field (49).
	 */
	supportsScopeDisjunction?: boolean
	/**
	 * Capability: this client applies a batch's retractions at their stream position
	 * (`ScopeRetraction.afterOperations`). A client that omits it applies every retraction
	 * before the batch's operations, so the server cuts a delivery batch (and splits a
	 * relay) before a retraction whose record has an earlier operation in it. Old servers
	 * ignore it. Carried over protobuf by the residual field (49).
	 */
	orderedRetractions?: boolean
	/**
	 * Capability: this client stores each page of a paged full download (access rules) in its
	 * live database as it comes, and says it is still downloading until the last one. A client
	 * that omits it is sent the same pages, marked so that it stores them directly too. Old
	 * servers ignore it. Carried over protobuf by the residual field (49).
	 */
	pagedDownload?: boolean
	/**
	 * Operation ids this client asks the server about (at most
	 * {@link MAX_PROBE_OPERATION_IDS}): which of them does it store? Sent for the writes of
	 * a retired local node (a browser shared between accounts: a node another user's
	 * database also authored under), whose server version-vector entry says nothing
	 * about THIS database's writes. Answered in `HandshakeResponseMessage.operationProbe`
	 * once the handshake is accepted; old servers ignore it. Carried over protobuf by the
	 * residual field (49).
	 */
	probeOperationIds?: string[]
	/**
	 * Capability: this client follows history epochs. It rebases when
	 * `HandshakeResponseMessage.historyEpoch` is not the one it reported, and confirms the
	 * new one (`AcknowledgmentMessage.historyEpoch`) before it uploads anything. Old servers
	 * ignore it. Carried over protobuf by the residual field (49).
	 */
	supportsHistoryEpoch?: boolean
	/**
	 * The history epoch this client last rebased onto. Absent when it never followed one.
	 * Carried over protobuf by the residual field (49).
	 */
	historyEpoch?: string
}

/** Most operation ids one handshake may ask about (`HandshakeMessage.probeOperationIds`). */
export const MAX_PROBE_OPERATION_IDS = 500

/** The server's answer to `HandshakeMessage.probeOperationIds`. */
export interface OperationProbeAnswer {
	/** The asked ids the server stores (content-addressed: the same operations). */
	stored: string[]
}

/**
 * Application-level liveness message (LMS #12). A server sends it every
 * `HandshakeResponseMessage.heartbeatIntervalMs` to a client that set
 * `HandshakeMessage.supportsHeartbeat`. Browsers cannot see WebSocket ping frames, so
 * this is how a client notices a half-open connection: no inbound traffic for about
 * two intervals means the connection is dead. Carries no data; never acknowledged.
 */
export interface HeartbeatMessage {
	type: 'heartbeat'
	messageId: string
}

/**
 * A device's own sync health, sent to a server that set
 * `HandshakeResponseMessage.acceptsDeviceStatus`: on connect, then whenever one of these
 * changes. Counts and a failure code only, never an operation id, record id or value, so
 * an operator can see that devices are stuck without seeing their data. Never acknowledged.
 */
export interface DeviceStatusMessage {
	type: 'device-status'
	messageId: string
	/** Delivery is stalled on an operation this device can't apply yet (`sync:apply-blocked`). */
	applyBlocked: boolean
	/** The blocking failure's code (such as `MISSING_TRANSFORM`), when `applyBlocked`. */
	blockedCode?: string
	/** Operations this device received but set aside to apply later (its inbound quarantine). */
	quarantined: number
	/** Local writes waiting to upload. */
	pendingOperations: number
	/** Local writes held for another user or until the app assigns them (RT-38). */
	heldOperations: number
	/** `degraded` when the local database couldn't be made durable (RT-49). */
	localDurability: 'durable' | 'degraded'
}

/** The largest count a device status carries; anything larger is refused as malformed. */
const DEVICE_STATUS_MAX_COUNT = 1_000_000_000

/**
 * Check if a value is a DeviceStatusMessage. Strict: it arrives from a device and is stored
 * and shown to operators, so only bounded counts and a short upper-case code pass.
 */
export function isDeviceStatusMessage(value: unknown): value is DeviceStatusMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	const count = (candidate: unknown): boolean =>
		typeof candidate === 'number' &&
		Number.isSafeInteger(candidate) &&
		candidate >= 0 &&
		candidate <= DEVICE_STATUS_MAX_COUNT
	return (
		msg.type === 'device-status' &&
		typeof msg.messageId === 'string' &&
		msg.messageId.length <= 128 &&
		typeof msg.applyBlocked === 'boolean' &&
		(msg.blockedCode === undefined ||
			(typeof msg.blockedCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(msg.blockedCode))) &&
		count(msg.quarantined) &&
		count(msg.pendingOperations) &&
		count(msg.heldOperations) &&
		(msg.localDurability === 'durable' || msg.localDurability === 'degraded')
	)
}

/**
 * Server response to a handshake.
 */
export interface HandshakeResponseMessage {
	type: 'handshake-response'
	messageId: string
	nodeId: string
	versionVector: Record<string, number>
	schemaVersion: number
	accepted: boolean
	rejectReason?: string
	/** Inclusive minimum schema version the server accepts (present when rejected for schema mismatch). */
	supportedSchemaMin?: number
	/** Inclusive maximum schema version the server accepts (present when rejected for schema mismatch). */
	supportedSchemaMax?: number
	selectedWireFormat?: WireFormat
	/** The server-accepted per-collection sync scope. Confirms what data will be synced. */
	acceptedScope?: Record<string, Record<string, unknown>>
	/** Server-authoritative scope for records delivered to this client. */
	acceptedDownlinkScopes?: Record<string, Record<string, unknown>>
	/** Server-authoritative scope for operations uploaded by this client. */
	acceptedUplinkScopes?: Record<string, Record<string, unknown>>
	/** Server wall-clock time (ms since epoch) at response creation. Lets clients measure their own clock skew. */
	serverTime?: number
	/**
	 * The newest operation timestamp (wall time, ms) the server holds, sent when it lies further
	 * ahead of `serverTime` than the server accepts new ones: its clock ran ahead once. It
	 * accepts timestamps up to this one, so a write to a record that holds one of those can
	 * still replace it.
	 */
	acceptsTimestampsThrough?: number
	/**
	 * Whether the server persists blob bytes centrally. When true, a client
	 * automatically uploads the bytes behind its `blob` fields so they remain
	 * available to other devices even after the authoring device goes offline.
	 */
	blobStorageEnabled?: boolean
	/**
	 * The server's highest delivery sequence at handshake time. A client whose
	 * persisted delivery watermark exceeds this (the server's operation log was rolled
	 * back, for example by a backup restore) resets its watermark to 0 so it resyncs
	 * from the beginning instead of sitting above a frontier that no longer exists.
	 */
	serverMaxDeliverySequence?: number
	/**
	 * A per-device secret issued when this handshake made the first claim of the node
	 * id for an anonymous principal (RT-12). The client stores it next to its node id
	 * and presents it in every later handshake (`HandshakeMessage.nodeToken`).
	 *
	 * The claim stays provisional until the client proves it saved the token, by
	 * presenting it in a later handshake or by echoing it in an acknowledgment of this
	 * response (`AcknowledgmentMessage.nodeToken`) right after persisting it (RT-21).
	 */
	nodeToken?: string
	/**
	 * Peer-relay servers (no central blob storage) set this to ask the client to push
	 * the bytes behind its blob references anyway: the server verifies them against
	 * their hash, records possession, and drops them (RT-23).
	 */
	blobPossessionProof?: boolean
	/**
	 * Interval of the server's `heartbeat` messages, in ms, present when the client set
	 * `supportsHeartbeat` and the server sends them (LMS #12).
	 */
	heartbeatIntervalMs?: number
	/**
	 * The server records device health: the client may send {@link DeviceStatusMessage}s.
	 * A client never sends one to a server that didn't say so.
	 */
	acceptsDeviceStatus?: boolean
	/**
	 * Sync protocol version the server speaks. Absent means 1 (a beta.12-era server).
	 * Protobuf field 47.
	 */
	protocolVersion?: number
	/**
	 * Explicit authoritative node ids (RT-75): legacy server node ids from before protocol
	 * 2 and extras configured on the server store. Every `kora:server:` node id is
	 * authoritative by its prefix and is not listed. Only operations of authoritative
	 * nodes may carry server-authored metadata (`fieldVersions`, `foldState`); the client
	 * keeps the union of every id it learns (`SyncStatePersistence.saveAuthoritativeNodeIds`).
	 * Absent from older servers. Protobuf field 46 (repeated).
	 */
	authoritativeNodeIds?: string[]
	/**
	 * Explicit authoritative node ids the deployment revoked (RT-81, server config
	 * `revokedAuthoritativeNodeIds`). A client removes them from the authority union it
	 * keeps, never learns them again, and re-folds the affected records; the server
	 * never accepts them as device node ids. Absent when nothing was revoked, and from
	 * older servers. Protobuf field 48 (repeated).
	 */
	revokedAuthoritativeNodeIds?: string[]
	/**
	 * Which of the handshake's `probeOperationIds` the server stores. Present only when the
	 * handshake asked and the server can answer (absent from older servers): an asked id
	 * missing from `stored` is not on the server. Carried over protobuf by the residual
	 * field (49).
	 */
	operationProbe?: OperationProbeAnswer
	/**
	 * Names the history the server holds (`KoraSyncServerConfig.historyEpoch`). It changes
	 * when the server's database is replaced by another copy of itself, such as an older
	 * backup. Sent only to a client that set `supportsHistoryEpoch`; absent when the server
	 * declares none, and from older servers. Carried over protobuf by the residual field (49).
	 */
	historyEpoch?: string
	/**
	 * With `historyEpoch`: the server takes back lost operations that other devices wrote
	 * (`KoraSyncServerConfig.acceptResuppliedHistory`). Absent, a client sends back only its
	 * own node's. Carried over protobuf by the residual field (49).
	 */
	acceptsResuppliedHistory?: boolean
}

/**
 * Batch of operations sent during delta exchange or streaming.
 */
export interface OperationBatchMessage {
	type: 'operation-batch'
	messageId: string
	operations: SerializedOperation[]
	/** Client-local authorization removals; these are never domain delete operations. */
	retractions?: ScopeRetraction[]
	/**
	 * Access rules (beta.15): the read grant now in force for these collections, as
	 * scope predicates (null: the collection is not readable at all). The client removes
	 * from its view every record of each collection that does not match, judged on the
	 * values it holds (records with unsent local operations are kept), BEFORE applying
	 * the batch's operations. Sent at the start of a re-scope unit, which always begins
	 * a batch. Carried over protobuf by the residual field (49).
	 */
	accessNarrowing?: Record<string, Record<string, unknown> | null>
	/**
	 * Access rules: the key of the read rules this batch's narrowing re-scoped the client
	 * under. The client keeps it once the batch is applied and sends it at its next
	 * handshake. Opaque: while a full download goes out in pages it is a provisional key
	 * (`rescope-key.ts`) that names the last page the client stored.
	 */
	accessRulesKey?: string
	/** True if this is the last batch in the delta exchange phase */
	isFinal: boolean
	/** Index of this batch (0-based) for ordering */
	batchIndex: number
	/** Base64url-encoded cursor marking the last operation in this batch */
	cursor?: string
	/** Total batches in this delta exchange (for progress reporting) */
	totalBatches?: number
	/**
	 * Delivery-watermark chaining (server->client). `baseDeliverySequence` is the
	 * delivery sequence the client must already hold for this batch to apply in order
	 * (it equals the previous batch's `maxDeliverySequence`, or the client's reported
	 * watermark for the first batch after a handshake). `maxDeliverySequence` is the
	 * highest delivery sequence carried by this batch. The client applies the batch
	 * only when its watermark equals `baseDeliverySequence`, then advances the
	 * watermark to `maxDeliverySequence`. A dropped batch breaks the chain and stalls
	 * the watermark, so the reconnect resend recovers it. Present only on batches the
	 * server sends as part of the delivery stream; absent on legacy version-vector
	 * batches.
	 */
	baseDeliverySequence?: number
	maxDeliverySequence?: number
	/**
	 * The id of the newest operation in the server's log at or below `maxDeliverySequence`,
	 * whether or not it is in this client's scope. The client keeps it with the watermark
	 * it advances to and reports it at its next handshake (`lastDeliveryAnchor`), which is
	 * how a server whose log was rewound by any kind of restore recognizes the client is
	 * ahead of it. Optional: absent from old servers and from logs with no operation yet.
	 */
	deliveryAnchor?: string
	/**
	 * The delivery position of each of `operations`, in order: its delivery sequence, or
	 * for a scope entry its trigger's sequence + 0.5 (after a retraction at that
	 * sequence). The client decides a retracted record's visibility by delivery order:
	 * an operation delivered after the record's retraction shows it again; one delivered
	 * before it (a quarantined insert replayed later, a duplicate re-delivery) does not.
	 * Absent from older servers and on relays: the client then keeps its previous rule.
	 * Carried over protobuf by the residual field (49).
	 */
	operationSequences?: number[]
	/**
	 * Client to server: these operations were stored before the server's history was
	 * replaced, and the replacement lost them (see {@link HistoryOfferMessage}). They may be
	 * other devices' operations, each under its author's node id, if the server set
	 * `acceptsResuppliedHistory` and answered that it lacks them. Only sent to a server that
	 * named a `historyEpoch`. Carried over protobuf by the residual field (49).
	 */
	resupply?: boolean
}

export interface ScopeRetraction {
	collection: string
	recordId: string
	/**
	 * Where the retraction sits in the server's delivery stream: the number of this
	 * batch's `operations` that precede it. The client applies operations and
	 * retractions in that order, so a record inserted and moved out of scope in one
	 * batch ends hidden, and one retracted and re-entering ends visible. Absent from
	 * older servers, which the client reads as 0 (before every operation, the order
	 * those servers' clients used). Travels inside `retractionsJson` over protobuf.
	 */
	afterOperations?: number
	/**
	 * The delivery sequence of the operation that moved the record out of the view
	 * (absent on relays and from older servers). Operations delivered after it show the
	 * record again; earlier ones do not. Travels inside `retractionsJson` over protobuf.
	 */
	deliverySequence?: number
}

/**
 * Acknowledgment of a received message.
 */
export interface AcknowledgmentMessage {
	type: 'acknowledgment'
	messageId: string
	acknowledgedMessageId: string
	lastSequenceNumber: number
	/**
	 * The acknowledged batch's `maxDeliverySequence`, echoed so the server can advance
	 * this client's durable delivery watermark. Present only when acking a delivery-
	 * stream batch. `lastSequenceNumber` stays for existing per-node behavior.
	 */
	deliverySequence?: number
	/**
	 * Claim confirmation (RT-21): the node token from a handshake response, echoed
	 * once the client has persisted it, so the server makes the provisional claim of
	 * the node id permanent. Sent with `acknowledgedMessageId` set to the response id.
	 */
	nodeToken?: string
	/**
	 * The history epoch of a handshake response, echoed once the client has durably rebased
	 * onto it. Until then the server refuses its uploads (`REBASE_REQUIRED`). Carried over
	 * protobuf by the residual field (49).
	 */
	historyEpoch?: string
	/**
	 * On the acknowledgment of a delivery batch that narrowed what this client holds: its newest
	 * own write by then. The narrowing cannot have met a later one, so the server need not send
	 * the record of such a write back. Carried over protobuf by the residual field (49).
	 */
	ownSequence?: number
}

/** Most operation ids one {@link HistoryOfferMessage} may name. */
export const MAX_HISTORY_OFFER_IDS = 500

/** Longest history epoch, in characters. */
export const MAX_HISTORY_EPOCH_LENGTH = 256

/**
 * After a history epoch change: ids of operations this client holds that the server once
 * stored. Answered by a {@link HistoryAnswerMessage}. Only sent to a server that named a
 * `historyEpoch`.
 */
export interface HistoryOfferMessage {
	type: 'history-offer'
	messageId: string
	/** Operation ids by the node that wrote them, at most {@link MAX_HISTORY_OFFER_IDS} in all. */
	offered: Record<string, string[]>
}

/** The server's answer to a {@link HistoryOfferMessage}. */
export interface HistoryAnswerMessage {
	type: 'history-answer'
	messageId: string
	/** The offer's `messageId`. */
	offerId: string
	/** The offered ids the server neither stores nor has already decided on. */
	missing: string[]
	/** Set when the offer was not looked at: ask again after this many milliseconds. */
	retryAfterMs?: number
}

/**
 * Error message from the server or client.
 */
export interface ErrorMessage {
	type: 'error'
	messageId: string
	code: string
	message: string
	retriable: boolean
	/**
	 * With `NODE_ID_CLAIMED` (beta.14 servers): `'other-principal'` when another user owns
	 * the node id, `'unowned'` when it has history with no recorded owner (a node a beta.12
	 * server accepted, or one an administrator released). Absent from older servers.
	 */
	nodeOwnership?: 'other-principal' | 'unowned'
}

/**
 * Server-to-client rejection of ONE specific operation the client submitted.
 *
 * Unlike {@link ErrorMessage}, which is connection-level, this is tied to an
 * `operationId` so the client can divert exactly that operation out of its
 * pending outbound queue and into a durable rejected-operations store — kept and
 * explainable rather than silently retried forever or lost on the batch ack. The
 * operation never entered the server's authoritative log, so no other replica
 * ever sees it; the submitter is told so its optimistic local copy can be
 * reconciled (rolled back or resubmitted) by the app.
 */
export interface OperationRejectedMessage {
	type: 'operation-rejected'
	messageId: string
	/** Content-addressed id of the rejected operation. */
	operationId: string
	/** Collection the rejected operation targeted (for app routing / display). */
	collection: string
	/** Record the rejected operation targeted. */
	recordId: string
	/** Stable, machine-readable reason code. */
	code: string
	/** Human-readable explanation. */
	message: string
	/** Whether resubmitting the identical operation may later succeed. */
	retriable: boolean
}

/**
 * Awareness state for a single client (cursor position, user info).
 * Wire-format representation for JSON transport.
 * Ephemeral -- not persisted, only shared with connected peers.
 */
export interface AwarenessStateWire {
	user: {
		name: string
		color: string
		avatar?: string
	}
	cursor?: {
		collection: string
		recordId: string
		field: string
		anchor: number
		head: number
	}
}

/**
 * Awareness update message. Carries ephemeral presence data (cursors, user info).
 * Processed separately from operation sync -- never persisted.
 */
export interface AwarenessUpdateMessage {
	type: 'awareness-update'
	messageId: string
	/** Client ID of the sender */
	clientId: number
	/** Map of clientId -> state (null means removal) */
	states: Record<string, AwarenessStateWire | null>
}

/**
 * Incremental Yjs update for a richtext field. Ephemeral side channel for large documents.
 * JSON transport only; not persisted on the server operation log.
 */
export interface YjsDocUpdateMessage {
	type: 'yjs-doc-update'
	messageId: string
	collection: string
	recordId: string
	field: string
	/** Base64-encoded Yjs update binary */
	update: string
}

/**
 * Request for a single blob chunk by content hash. Ephemeral side channel for
 * out-of-band blob transfer over the sync connection; never persisted in the
 * operation log (durable state is the BlobRef inside a record's fields).
 *
 * Knowing a hash is not a capability: the server serves (from its central store)
 * or forwards a request only when a live record inside the requester's download
 * scope references the hash (as a blob, a manifest, or a chunk of one), forwards it
 * only to peers whose own scope references it, accepts the answer only from a peer
 * it asked and only when the bytes hash to the requested hash. Any other request
 * is answered `bytes: null`, exactly like an unknown hash.
 */
export interface BlobChunkRequestMessage {
	type: 'blob-chunk-request'
	messageId: string
	/** Correlates the response to this request. */
	requestId: string
	/** SHA-256 hash of the requested chunk. */
	hash: string
}

/**
 * Response to a {@link BlobChunkRequestMessage}. Carries the chunk bytes, or
 * null when the responder does not hold that hash.
 */
export interface BlobChunkResponseMessage {
	type: 'blob-chunk-response'
	messageId: string
	/** Echoes the request's `requestId` for correlation. */
	requestId: string
	/** Base64-encoded chunk bytes, or null when the responder does not hold the hash. */
	bytes: string | null
	/**
	 * True when the server refused the request for rate (RT-24), not because the
	 * chunk is missing: retry after `retryAfterMs`. Absent (or false) otherwise.
	 */
	throttled?: boolean
	/** With `throttled`: milliseconds until the request may be retried. */
	retryAfterMs?: number
}

/**
 * Unsolicited upload of a blob chunk (or a blob manifest) from a client to the
 * server, so the server can persist it centrally and serve it to other devices
 * even after the authoring device disconnects. Content-addressed: the receiver
 * verifies the bytes hash to `hash`.
 */
export interface BlobChunkPushMessage {
	type: 'blob-chunk-push'
	messageId: string
	/** SHA-256 hash of the pushed bytes (a chunk hash or a manifest hash). */
	hash: string
	/** Base64-encoded bytes. */
	bytes: string
}

/**
 * Union of all sync protocol messages.
 */
export type SyncMessage =
	| HandshakeMessage
	| HandshakeResponseMessage
	| OperationBatchMessage
	| AcknowledgmentMessage
	| ErrorMessage
	| OperationRejectedMessage
	| AwarenessUpdateMessage
	| YjsDocUpdateMessage
	| BlobChunkRequestMessage
	| BlobChunkResponseMessage
	| BlobChunkPushMessage
	| HeartbeatMessage
	| EncryptionKeyMessage
	| DeviceStatusMessage
	| HistoryOfferMessage
	| HistoryAnswerMessage

// --- Type Guards ---

/**
 * Check if an unknown value is a valid SyncMessage.
 */
export function isSyncMessage(value: unknown): value is SyncMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	if (typeof msg.type !== 'string' || typeof msg.messageId !== 'string') return false
	switch (msg.type) {
		case 'handshake':
			return isHandshakeMessage(value)
		case 'handshake-response':
			return isHandshakeResponseMessage(value)
		case 'operation-batch':
			return isOperationBatchMessage(value)
		case 'acknowledgment':
			return isAcknowledgmentMessage(value)
		case 'error':
			return isErrorMessage(value)
		case 'operation-rejected':
			return isOperationRejectedMessage(value)
		case 'awareness-update':
			return isAwarenessUpdateMessage(value)
		case 'yjs-doc-update':
			return isYjsDocUpdateMessage(value)
		case 'blob-chunk-request':
			return isBlobChunkRequestMessage(value)
		case 'blob-chunk-response':
			return isBlobChunkResponseMessage(value)
		case 'blob-chunk-push':
			return isBlobChunkPushMessage(value)
		case 'heartbeat':
			return true
		case 'device-status':
			return isDeviceStatusMessage(value)
		case 'history-offer':
			return isHistoryOfferMessage(value)
		case 'history-answer':
			return isHistoryAnswerMessage(value)
		case 'encryption-key-request':
		case 'encryption-key-put':
		case 'encryption-key-response':
			return isEncryptionKeyMessage(value)
		default:
			return false
	}
}

function isOperationIdList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= MAX_HISTORY_OFFER_IDS &&
		value.every((id) => typeof id === 'string')
	)
}

/**
 * Check if a value is a HistoryOfferMessage.
 */
export function isHistoryOfferMessage(value: unknown): value is HistoryOfferMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'history-offer' &&
		typeof msg.messageId === 'string' &&
		typeof msg.offered === 'object' &&
		msg.offered !== null &&
		!Array.isArray(msg.offered) &&
		Object.values(msg.offered).every(isOperationIdList) &&
		Object.values(msg.offered as Record<string, string[]>).flat().length <= MAX_HISTORY_OFFER_IDS
	)
}

/**
 * Check if a value is a HistoryAnswerMessage.
 */
export function isHistoryAnswerMessage(value: unknown): value is HistoryAnswerMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'history-answer' &&
		typeof msg.messageId === 'string' &&
		typeof msg.offerId === 'string' &&
		isOperationIdList(msg.missing) &&
		(msg.retryAfterMs === undefined || typeof msg.retryAfterMs === 'number')
	)
}

/**
 * Check if a value is a HandshakeMessage.
 */
export function isHandshakeMessage(value: unknown): value is HandshakeMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'handshake' &&
		typeof msg.messageId === 'string' &&
		typeof msg.nodeId === 'string' &&
		typeof msg.versionVector === 'object' &&
		msg.versionVector !== null &&
		!Array.isArray(msg.versionVector) &&
		typeof msg.schemaVersion === 'number'
	)
}

/**
 * Check if a value is a HandshakeResponseMessage.
 */
export function isHandshakeResponseMessage(value: unknown): value is HandshakeResponseMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'handshake-response' &&
		typeof msg.messageId === 'string' &&
		typeof msg.nodeId === 'string' &&
		typeof msg.versionVector === 'object' &&
		msg.versionVector !== null &&
		!Array.isArray(msg.versionVector) &&
		typeof msg.schemaVersion === 'number' &&
		typeof msg.accepted === 'boolean'
	)
}

/**
 * Check if a value is an OperationBatchMessage.
 */
export function isOperationBatchMessage(value: unknown): value is OperationBatchMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'operation-batch' &&
		typeof msg.messageId === 'string' &&
		Array.isArray(msg.operations) &&
		typeof msg.isFinal === 'boolean' &&
		typeof msg.batchIndex === 'number'
	)
}

/**
 * Check if a value is an AcknowledgmentMessage.
 */
export function isAcknowledgmentMessage(value: unknown): value is AcknowledgmentMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'acknowledgment' &&
		typeof msg.messageId === 'string' &&
		typeof msg.acknowledgedMessageId === 'string' &&
		typeof msg.lastSequenceNumber === 'number'
	)
}

/**
 * Check if a value is an ErrorMessage.
 */
export function isErrorMessage(value: unknown): value is ErrorMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'error' &&
		typeof msg.messageId === 'string' &&
		typeof msg.code === 'string' &&
		typeof msg.message === 'string' &&
		typeof msg.retriable === 'boolean'
	)
}

/**
 * Check if a value is an OperationRejectedMessage.
 */
export function isOperationRejectedMessage(value: unknown): value is OperationRejectedMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'operation-rejected' &&
		typeof msg.messageId === 'string' &&
		typeof msg.operationId === 'string' &&
		typeof msg.collection === 'string' &&
		typeof msg.recordId === 'string' &&
		typeof msg.code === 'string' &&
		typeof msg.message === 'string' &&
		typeof msg.retriable === 'boolean'
	)
}

/**
 * Check if a value is an AwarenessUpdateMessage.
 */
export function isAwarenessUpdateMessage(value: unknown): value is AwarenessUpdateMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'awareness-update' &&
		typeof msg.messageId === 'string' &&
		typeof msg.clientId === 'number' &&
		typeof msg.states === 'object' &&
		msg.states !== null &&
		!Array.isArray(msg.states)
	)
}

/**
 * Check if a value is a YjsDocUpdateMessage.
 */
export function isYjsDocUpdateMessage(value: unknown): value is YjsDocUpdateMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'yjs-doc-update' &&
		typeof msg.messageId === 'string' &&
		typeof msg.collection === 'string' &&
		typeof msg.recordId === 'string' &&
		typeof msg.field === 'string' &&
		typeof msg.update === 'string'
	)
}

/**
 * Check if a value is a BlobChunkRequestMessage.
 */
export function isBlobChunkRequestMessage(value: unknown): value is BlobChunkRequestMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'blob-chunk-request' &&
		typeof msg.messageId === 'string' &&
		typeof msg.requestId === 'string' &&
		typeof msg.hash === 'string'
	)
}

/**
 * Check if a value is a BlobChunkResponseMessage.
 */
export function isBlobChunkResponseMessage(value: unknown): value is BlobChunkResponseMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'blob-chunk-response' &&
		typeof msg.messageId === 'string' &&
		typeof msg.requestId === 'string' &&
		(typeof msg.bytes === 'string' || msg.bytes === null)
	)
}

/**
 * Check if a value is a BlobChunkPushMessage.
 */
export function isBlobChunkPushMessage(value: unknown): value is BlobChunkPushMessage {
	if (typeof value !== 'object' || value === null) return false
	const msg = value as Record<string, unknown>
	return (
		msg.type === 'blob-chunk-push' &&
		typeof msg.messageId === 'string' &&
		typeof msg.hash === 'string' &&
		typeof msg.bytes === 'string'
	)
}
