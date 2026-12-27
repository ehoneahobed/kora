import { createHash } from 'node:crypto'
import type {
	AccessDefinition,
	FoldState,
	HLCTimestamp,
	KoraEventEmitter,
	Operation,
	OperationTransform,
	RecordFieldVersions,
	SchemaDefinition,
	VersionVector,
} from '@korajs/core'
import {
	KoraError,
	canonicalizeLegacyOperation,
	isServerNodeId,
	operationSchemaView,
} from '@korajs/core'
import { generateUUIDv7, hashBlob } from '@korajs/core'
import {
	groupKey,
	isScopeDisjunction,
	isUnrestrictedScope,
	recordMatchesCollectionScope,
	scopeBranches,
	scopeFieldNames,
	topologicalSort,
} from '@korajs/core/internal'
import type { SideEffectOp } from '@korajs/merge'
import type {
	AwarenessUpdateMessage,
	BlobChunkPushMessage,
	BlobChunkRequestMessage,
	BlobChunkResponseMessage,
	DeviceStatusMessage,
	EncryptionKeyPutMessage,
	EncryptionKeyRequestMessage,
	HandshakeMessage,
	HistoryOfferMessage,
	MessageSerializer,
	OperationBatchMessage,
	OperationProbeAnswer,
	SerializedOperation,
	SyncMessage,
	WireFormat,
	WrappedKeyRecord,
	YjsDocUpdateMessage,
} from '@korajs/sync'
import { SyncEncryptor, decodeBlobChunkBytes } from '@korajs/sync'
import {
	type DeltaCursor,
	HISTORY_NOT_ACCEPTED,
	HISTORY_NOT_VERIFIABLE,
	IMPLAUSIBLE_SEQUENCE,
	INVALID_OPERATION_ID,
	LEGACY_SYNC_PROTOCOL_VERSION,
	MAX_PROBE_OPERATION_IDS,
	NegotiatedMessageSerializer,
	PLAINTEXT_REJECTED,
	PROTOCOL_VERSION_UNSUPPORTED,
	ProtobufMessageSerializer,
	REBASE_REQUIRED,
	SCHEMA_MISMATCH_PREFIX,
	SYNC_PROTOCOL_VERSION,
	type SyncQuerySubset,
	createDeltaCursorFromBatch,
	declaredProtocolVersion,
	decodeDeltaCursor,
	dedupeQuerySubsets,
	encodeDeltaCursor,
	isClientSchemaVersionSupported,
	operationMatchesQuerySubsets,
	sliceOperationsAfterCursor,
	versionVectorToWire,
	wireToVersionVector,
} from '@korajs/sync'
import {
	NO_COLLECTION_NARROWING,
	RESTART_RULES_KEY,
	isProvisionalRulesKey,
	scopeViewKey,
	verifyInboundOperation,
} from '@korajs/sync/internal'
import {
	type AccessPrincipal,
	accessReadGrant,
	authorizeAccessFieldUpdate,
	authorizeAccessOperation,
} from '../access/access-authorizer'
import {
	type RescopeBasis,
	historyAllows,
	intervalsAsOf,
	liveIntervals,
	operationTouchesMemberships,
	rescopeBasis,
} from '../access/access-delivery'
import {
	type ValidAccessGrant,
	accessGrantsChangeKey,
	accessGrantsKey,
	grantIntervals,
	validAccessGrants,
} from '../access/access-grants'
import { storeIndexesAccess } from '../access/access-guard'
import {
	type MembershipInterval,
	accessSessionRulesKey,
	cachedAccessReadRulesFingerprint,
} from '../access/membership-index'
import { timestampsAheadThrough, validateForStore } from '../apply/accepted-timestamps'
import {
	RESTRICTED_REJECTION_CODE,
	applyServerOperation,
	deriveServerSideEffects,
	isAuthoredCopyOfSideEffect,
	undoneSideEffectsOfStoredDelete,
} from '../apply/apply-server-operation'
import {
	INVALID_IDENTIFIER_CODE,
	INVALID_TIMESTAMP_CODE,
	isStorableIdentifier,
} from '../apply/ingest-validation'
import type { OperationValidator } from '../apply/operation-validator'
import { isRetriableRejection } from '../apply/rejection-taxonomy'
import { NoAuthProvider } from '../auth/no-auth'
import { PresenceRecords, presenceRecordKey } from '../awareness/presence-records'
import type { EncryptionKeyService } from '../encryption/key-record-service'
import { ANONYMOUS_KEY_OWNER, userKeyOwner } from '../encryption/key-record-service'
import type { Logger } from '../logging/structured-logger'
import {
	MAX_ACCESS_GRANT_VALUES,
	applyAccessGrant,
	readGrantedIntervalsFor,
	sessionDownlinkScope,
} from '../read/read-grant'
import type { BlobAccessIndex } from '../richtext/blob-access-index'
import {
	authorizeOperationReferences,
	operationHasReferences,
} from '../scopes/reference-authorization'
import { ScopeRequiredError, resolveSessionScopes } from '../scopes/resolve-session-scopes'
import { InvalidScopePredicateError } from '../scopes/scope-predicate-errors'
import {
	DEFAULT_MAX_SCOPE_PREDICATE_VALUES,
	type ScopeMap,
	type UplinkAuthorizationResult,
	authorizeRecordWrite,
	authorizeUplinkWrite,
	missingScopeFields,
	normalizeScopeMap,
	operationMatchesScopes,
	recordMatchesScopes,
	snapshotEntersScopes,
	snapshotExitsScopes,
	snapshotLacksScopeFields,
	snapshotValuesWithFallback,
} from '../scopes/server-scope-filter'
import type { ProductionHttpRouteContext } from '../server/route-context'
import {
	DeliverySourceBuilder,
	type DeliverySources,
	MAX_ACCESS_MEMBERSHIP_ROWS,
	addMembershipSources,
	addScopeSources,
} from '../store/delivery-partitions'
import {
	type RecordLiveViewsState,
	liveViewFieldsCover,
	liveViewsHeldBefore,
} from '../store/live-views'
import type {
	AccessIndexState,
	DeliveredOperation,
	LegacySequencePair,
	MaterializedRecord,
	OperationResolution,
	OperationResolutionOutcome,
	OperationScopeSnapshot,
	ResultingRecord,
	ServerStore,
	StoredOperationKey,
} from '../store/server-store'
import { RELEASED_NODE_OWNER, SEQUENCE_CONFLICT_CODE } from '../store/server-store'
import { readStoredRow } from '../store/stored-row'
import { CLOSE_CODE_SERVICE_RESTART, type ServerTransport } from '../transport/server-transport'
import type { AuthContext, AuthProvider, SessionRevocation } from '../types'
import type { DownloadTurn, StoreDownloadTurns } from './download-turns'
import {
	FORGED_DUPLICATE_CODE,
	isRewrittenEcho,
	isSameOperationAsStored,
} from './duplicate-identity'
import { cutPreviousData, rebaseRetractions } from './payload-gate'
import {
	NamedRecords,
	buildParentPlaceholder,
	isParentPlaceholder,
	parentsFirst,
} from './placeholder'
import { LinePace, LinePaces, TELLING_BYTES } from './receiver-pace'
import { type RescopeEntry, RescopePager } from './rescope-pager'
import {
	type RescopeCursor,
	type RescopeProgress,
	decodeRescopeProgress,
	encodeRescopeProgress,
	rescopeDigest,
} from './rescope-token'
import { SCOPE_ENTRY_NODE_ID, buildScopeEntryOperation } from './scope-entry'
import {
	BATCH_LOOKUP_RATE_COST,
	DEFAULT_MAX_BLOB_REQUESTS_PER_MINUTE,
	DEFAULT_MAX_OPERATION_BYTES,
	DEFAULT_MAX_OPS_PER_BATCH,
	DEFAULT_MAX_OPS_PER_MINUTE,
	type IngestRateLimiter,
	SessionRateLimiter,
	validateOperationSize,
} from './session-operation-limits'
import { DEFAULT_MAX_SYNC_QUERIES, checkSyncQueries } from './sync-queries-validation'

/** Default of KoraSyncServerConfig.maxQueuedMessages. */
/** Default of KoraSyncServerConfig.maxYjsUpdatesPerMinute. */
export const DEFAULT_MAX_YJS_UPDATES_PER_MINUTE = 1200
/** Default of KoraSyncServerConfig.maxYjsUpdateBytes. */
export const DEFAULT_MAX_YJS_UPDATE_BYTES = 1024 * 1024
export const DEFAULT_MAX_QUEUED_MESSAGES = 10_000
/** Default of KoraSyncServerConfig.maxQueuedBytes. */
export const DEFAULT_MAX_QUEUED_BYTES = 64 * 1024 * 1024
/** Messages that may wait before a handshake is accepted (the handshake and a few more). */
const PRE_HANDSHAKE_QUEUED_MESSAGES = 16
/** First wait before a failed delivery push is tried again; it doubles up to the maximum. */
const DELIVERY_RETRY_MS = 250
const DELIVERY_RETRY_MAX_MS = 10_000
/** Failed pushes in a row from which one is logged as an error: it is no passing hiccup. */
const DELIVERY_FAILURES_TO_ERROR = 4

const DEFAULT_BATCH_SIZE = 100
const DEFAULT_SCHEMA_VERSION = 1

/** Refusal of an operation larger than `maxOperationBytes` (RT-86), per operation. */
export const OPERATION_TOO_LARGE_CODE = 'OPERATION_TOO_LARGE'

/** Refusal of an operation whose schema transform broke its contract (RT-84). */
export const SCHEMA_TRANSFORM_INVALID_CODE = 'SCHEMA_TRANSFORM_INVALID'
/** A session writes its device's reported status at most this often, keeping the latest. */
export const DEVICE_STATUS_MIN_INTERVAL_MS = 5_000
/** Default time a connection has to send its handshake before it is closed (SRV-6). */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
/**
 * Default outbound bytes queued on the socket above which the delivery stream pauses
 * until the client drains it (SRV-5/SRV-6 backpressure): 1 MiB.
 */
export const DEFAULT_DELIVERY_HIGH_WATER_BYTES = 1024 * 1024
/**
 * Default delivery bytes one client may have sent but not acknowledged: 2 MiB. A retransmission
 * re-sends everything unacknowledged, so without this bound one long freeze of the client
 * repeats the whole backlog, not only what it had in flight. At this size a 300 ms round trip
 * still allows about 53 Mbps.
 */
export const DEFAULT_DELIVERY_MAX_UNACKED_BYTES = 2 * 1024 * 1024
/**
 * Default most bytes of operations in one delivery batch, and in one page of a full download.
 * Far below what a transport holds for a slow client, and small enough that a phone applies it
 * at once.
 */
export const DEFAULT_DELIVERY_BATCH_BYTES = 1024 * 1024
/** Operations a stream reads first, before it knows how large they are. */
const FIRST_SCAN_OPERATIONS = 100
/** How much of the log one read may hold, in batches of the byte bound. */
const SCAN_BATCHES = 4
/** The rules key of a device that is complete under a schema without access rules. */
const NO_RULES_KEY = 'none'
/** Shortest wait before a download page that was not acknowledged is sent again. */
const PAGE_RESEND_MS = 5_000
/** After this many unconfirmed retractions of its own writes a client gets its answer anyway. */
const OWN_RETRACTION_ATTEMPTS = 2
/** Receipt of a message not confirmed by then: the transport's answer is taken for lost. */
const RECEIPT_OVERDUE_MS = 2 * 60_000
/** A download that waits this long for its device gives up its turn while others wait. */
const PAGE_TURN_STALL_MS = 10_000
/** Longest turn while others wait, however well it goes. The download then goes to the back. */
const PAGE_TURN_MAX_MS = 30_000
/** Longest wait for a client to store what precedes a unit that has to go out in pages. */
const PAGED_UNIT_FLUSH_MS = 30_000
/** How often a paused delivery stream re-checks the transport's queued bytes. */
const DELIVERY_DRAIN_POLL_MS = 25
/**
 * Longest wait between re-sends of an unacknowledged delivery (the stale window
 * doubles on every re-send without progress, LMS #12): five minutes.
 */
export const MAX_DELIVERY_RETRANSMIT_BACKOFF_MS = 5 * 60_000
/** Delivery retransmit timeout before any round trip was measured. */
const INITIAL_DELIVERY_RTO_MS = 2_000
/** Floor of the measured delivery retransmit timeout. */
const MIN_DELIVERY_RTO_MS = 1_000
/** Ceiling of the measured delivery retransmit timeout (before backoff). */
const MAX_DELIVERY_RTO_MS = 60_000
/** Unacknowledged batches remembered for round-trip samples. */
const MAX_TRACKED_UNACKED_BATCHES = 4096
/**
 * How long a watermark stream may be held before a write whose record's deletion point
 * is undetermined (see undeterminedTombstone), and how often it is pushed again meanwhile.
 */
const TOMBSTONE_HOLD_MAX_MS = 15_000
const TOMBSTONE_HOLD_RETRY_MS = 500
/** The retry delay doubles while a write stays held, up to this (see scheduleTombstoneRetry). */
const TOMBSTONE_HOLD_RETRY_MAX_MS = 5_000
/** How far a device's clock may be ahead when its writes are told apart by age (`ownWriteToReturn`). */
const OWN_WRITE_CLOCK_TOLERANCE_MS = 5 * 60_000
/** Most held writes a session tracks (beyond: the oldest holds start over). */
const MAX_TOMBSTONE_HOLDS = 1024
/** setTimeout's largest delay; longer credential lifetimes are re-armed in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Revocations remembered for a session whose handshake has not resolved its principal. */
const MAX_PENDING_REVOCATIONS = 32

/**
 * Legacy node-claim owner shared by every anonymous principal (RT-5, superseded by
 * RT-12). Claims recorded under it by pre-release builds are not adopted by anyone;
 * an administrator releases them with `KoraSyncServer.releaseNodeClaim`.
 */
export const ANONYMOUS_NODE_OWNER = 'kora:anonymous'

/**
 * Prefix reserved for principals Kora itself synthesizes (node-claim owners of
 * anonymous devices). An auth provider may not issue a user id that starts with it,
 * so no real user can ever collide with an anonymous device's claim (RT-12).
 */
export const RESERVED_PRINCIPAL_PREFIX = 'kora:'

/** Prefix of the node-claim owner of an anonymous device: `kora:anon-node:<sha256(token)>`. */
const ANONYMOUS_NODE_OWNER_PREFIX = 'kora:anon-node:'
/**
 * Prefix of a PROVISIONAL anonymous claim (RT-21):
 * `kora:anon-pending:<sha256(token)>:<expiresAtMs>`. It becomes the confirmed
 * `kora:anon-node:<sha256(token)>` once the device proves it saved the token.
 */
const ANONYMOUS_PENDING_OWNER_PREFIX = 'kora:anon-pending:'
/** Default time an unconfirmed provisional claim stays re-issuable: 24 hours. */
export const DEFAULT_ANONYMOUS_CLAIM_TTL_MS = 24 * 60 * 60 * 1000

function pendingOwner(tokenHash: string, expiresAtMs: number): string {
	return `${ANONYMOUS_PENDING_OWNER_PREFIX}${tokenHash}:${String(expiresAtMs)}`
}

function parsePendingOwner(
	owner: string | null,
): { tokenHash: string; expiresAtMs: number } | null {
	if (owner === null || !owner.startsWith(ANONYMOUS_PENDING_OWNER_PREFIX)) return null
	const rest = owner.slice(ANONYMOUS_PENDING_OWNER_PREFIX.length)
	const separator = rest.lastIndexOf(':')
	if (separator <= 0) return null
	const expiresAtMs = Number(rest.slice(separator + 1))
	if (!Number.isFinite(expiresAtMs)) return null
	return { tokenHash: rest.slice(0, separator), expiresAtMs }
}

/** Outcome of an anonymous device's node claim at handshake (RT-12, RT-21). */
type AnonymousClaimOutcome =
	| {
			ok: true
			/** The claim owner now recorded for the node. */
			owner: string
			/** The device key (`kora:anon-node:<hash>`), stable across confirmation. */
			deviceKey: string
			/** A token to hand the device in the response, when one was (re-)issued. */
			issuedToken: string | null
			/** Set while the claim is provisional: what confirmation replaces it with. */
			pending: { owner: string; token: string; confirmedOwner: string } | null
	  }
	| { ok: false }
/** Longest node token a client may present. */
const MAX_NODE_TOKEN_LENGTH = 256
/** Bytes of randomness in a server-issued node token (256 bits). */
const NODE_TOKEN_BYTES = 32

/** 256 random bits, base64url: an unguessable per-device node token. */
function generateNodeToken(): string {
	const bytes = new Uint8Array(NODE_TOKEN_BYTES)
	globalThis.crypto.getRandomValues(bytes)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function nodeTokenHash(nodeToken: string): Promise<string> {
	return hashBlob(new TextEncoder().encode(nodeToken))
}

/**
 * Session-ending error codes, all retriable. `AUTH_REVOKED` / `AUTH_EXPIRED`: the
 * client refreshes its credential and re-handshakes. `SCOPE_CHANGED` (RT-26): the
 * principal's grant changed; the client simply reconnects and gets the new scope.
 */
export type SessionTerminationCode = 'AUTH_REVOKED' | 'AUTH_EXPIRED' | 'SCOPE_CHANGED'

/**
 * Same principal for re-validation: the same user and device, or both anonymous
 * (an anonymous principal gets a fresh user id per authentication).
 */
function samePrincipal(a: AuthContext, b: AuthContext): boolean {
	if (a.anonymous === true || b.anonymous === true)
		return a.anonymous === true && b.anonymous === true
	return a.userId === b.userId && a.metadata?.deviceId === b.metadata?.deviceId
}

function revocationMatches(principal: AuthContext, filter: SessionRevocation): boolean {
	if (filter.userId === undefined && filter.deviceId === undefined) return false
	if (filter.userId !== undefined && principal.userId !== filter.userId) return false
	if (filter.deviceId !== undefined && principal.metadata?.deviceId !== filter.deviceId) {
		return false
	}
	return true
}

/**
 * Tracks auth providers we have already warned about, so the multi-tenant
 * no-scopes guardrail fires once per server (keyed by provider instance)
 * rather than once per client connection.
 */
const warnedUnscopedProviders = new WeakSet<AuthProvider>()

/**
 * Warn once when a real (multi-user) auth provider is configured but an
 * authenticated session resolves to no sync scopes at all.
 *
 * With no scopes, `operationMatchesScopes` treats every operation as visible,
 * which is the correct zero-config behavior for a single-user local-first app.
 * But once a real auth provider is in play, "no scopes" means every user syncs
 * every other user's data — a silent cross-tenant data exposure. We cannot flip
 * the default to deny-all without breaking the zero-config promise, so instead
 * we surface the dangerous configuration loudly and exactly once.
 *
 * `null` auth (local-first, no auth) and `NoAuthProvider` (dev/testing) are
 * intentionally excluded: for those, unscoped sync is the intended behavior.
 */
function warnIfMultiTenantWithoutScopes(auth: AuthProvider): void {
	if (warnedUnscopedProviders.has(auth)) {
		return
	}
	warnedUnscopedProviders.add(auth)
	console.warn(
		'[kora] An authenticated session resolved to no sync scopes: its grant restricts no ' +
			"collection, so every user will sync every other user's data. Return per-user sync scopes " +
			"from your auth provider (for example KoraAuthProvider's resolveScopes or " +
			'scopeValues) and declare schema sync rules that bind them, to isolate tenants. ' +
			'If all signed-in users are meant to share the same data, set ' +
			"unscopedSharing: 'allow' in the sync server options to silence this; " +
			"'refuse' turns it into a handshake refusal.",
	)
}

/**
 * True when a signed-in, non-anonymous session's download grant restricts nothing: no
 * scope at all, or a scope in which every collection is granted whole (`{}`). That is
 * what a claims-only grant resolves to when the schema declares no sync rule that
 * binds it (F4). Anonymous grants are excluded: they are written by the app on purpose.
 */
function sharesEveryUsersData(
	auth: AuthProvider | null,
	principal: AuthContext | null,
	downlink: ScopeMap | undefined | null,
	schema: SchemaDefinition | null,
): boolean {
	if (downlink === null) return false
	if (!auth || auth instanceof NoAuthProvider) return false
	if (!principal || principal.anonymous === true) return false
	if (!schema || Object.keys(schema.collections).length === 0) return false
	if (downlink === undefined) return true
	const collections = Object.values(downlink)
	return (
		// isUnrestrictedScope, not "no keys": `{ $or: [..., {}] }` is unrestricted too.
		collections.length > 0 && collections.every((predicate) => isUnrestrictedScope(predicate))
	)
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableStringify(item)).join(',')}]`
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		const entries = Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
		return `{${entries.join(',')}}`
	}
	return JSON.stringify(value)
}

/** True when two scope maps that are both normalized ({@link normalizeScopeMap}) are equal. */
function sameNormalizedScopeMap(a: ScopeMap | undefined, b: ScopeMap | undefined): boolean {
	if (a === b) return true
	return stableStringify(a ?? null) === stableStringify(b ?? null)
}

function sameScopeMap(a: unknown, b: unknown, maxValues: number): boolean {
	const normalize = (value: unknown): unknown =>
		value && typeof value === 'object'
			? normalizeScopeMap(value as Record<string, Record<string, unknown>>, maxValues)
			: value
	return stableStringify(normalize(a) ?? null) === stableStringify(normalize(b) ?? null)
}

/**
 * Possible states for a client session.
 */
export type SessionState = 'connected' | 'authenticated' | 'syncing' | 'streaming' | 'closed'

/**
 * Callback invoked when a session has new operations to relay to other sessions.
 */
export type RelayCallback = (sourceSessionId: string, operations: Operation[]) => void

/** Store reads a session may spend on presence cursors per minute (F16). */
const MAX_PRESENCE_LOOKUPS_PER_MINUTE = 1200
/**
 * Re-reads of a presence cursor's record when a write touched it during the read,
 * before the update is relayed (the server's own re-decision then catches up).
 */
const MAX_PRESENCE_REREADS = 2

/**
 * Callback invoked when a session receives an awareness update to relay to other sessions.
 */
export type AwarenessRelayCallback = (
	sourceSessionId: string,
	message: AwarenessUpdateMessage,
	cursorTarget?: AwarenessCursorTarget,
) => void

/**
 * The record an awareness state's cursor names, as the sending session resolved it
 * from the store. `stored` is null for a record the server does not hold. A cursor
 * that is not a `{ collection, recordId }` pair of strings is `{ invalid: true }`;
 * a state without a cursor has no target.
 */
export type AwarenessCursorTarget =
	| {
			invalid?: false
			collection: string
			recordId: string
			stored: MaterializedRecord | null
			/** When the read of `stored` began, on the server's presence reader clock. */
			asOf?: number
	  }
	| { invalid: true }

/**
 * Callback invoked when a session receives a Yjs doc channel update to relay.
 */
export type YjsDocRelayCallback = (
	sourceSessionId: string,
	message: YjsDocUpdateMessage,
	storedRecord: MaterializedRecord | null,
) => void

/**
 * Callback invoked when a session receives a blob chunk request to route.
 */
export type BlobChunkRequestCallback = (
	sourceSessionId: string,
	message: BlobChunkRequestMessage,
) => void

/**
 * Callback invoked when a session receives a blob chunk response to route back.
 */
export type BlobChunkResponseCallback = (
	sourceSessionId: string,
	message: BlobChunkResponseMessage,
) => void

/**
 * Persist a blob chunk (or manifest) uploaded by a client, keyed by its content
 * hash. Provided by the server operator; enables central blob storage so bytes
 * survive the authoring device going offline.
 */
export type PersistBlobChunk = (hash: string, bytes: Uint8Array) => Promise<void> | void

/** Default largest single blob chunk (or manifest) a session may push: 1 MiB. */
export const DEFAULT_MAX_BLOB_CHUNK_BYTES = 1024 * 1024
/** Default total blob bytes one session may push for central persistence: 256 MiB. */
export const DEFAULT_MAX_BLOB_BYTES_PER_SESSION = 256 * 1024 * 1024

/**
 * Options for creating a ClientSession.
 */
export interface ClientSessionOptions {
	/** Unique session identifier */
	sessionId: string
	/** Transport for this client connection */
	transport: ServerTransport
	/** Server-side operation store */
	store: ServerStore
	/** Authentication provider (optional) */
	auth?: AuthProvider
	/** Message serializer */
	serializer?: MessageSerializer
	/** Event emitter for DevTools integration */
	emitter?: KoraEventEmitter
	/** Structured logger used for protocol and persistence failures */
	logger?: Logger
	/** Max operations per sync batch */
	batchSize?: number
	/** Schema version the server expects */
	schemaVersion?: number
	/** Inclusive client schema versions accepted at handshake */
	supportedSchemaVersions?: { min: number; max: number }
	/** Schema transforms: judged views of older operations (transforms at fold time, RT-84). */
	operationTransforms?: OperationTransform[]
	/** Called when this session has operations to relay to other sessions */
	onRelay?: RelayCallback
	/** Called when this session receives an awareness update to broadcast */
	onAwarenessUpdate?: AwarenessRelayCallback
	/**
	 * The reader of the records presence cursors name, shared by the server's sessions
	 * (F16). Defaults to one of this session's own.
	 */
	presenceRecords?: PresenceRecords
	/** Called when this session receives a Yjs doc channel update to broadcast */
	onYjsDocUpdate?: YjsDocRelayCallback
	/** Called when this session receives a blob chunk request to route */
	onBlobChunkRequest?: BlobChunkRequestCallback
	/** Called when this session receives a blob chunk response to route back */
	onBlobChunkResponse?: BlobChunkResponseCallback
	/** The key service storing wrapped encryption key records (ENC-1). */
	encryptionKeys?: EncryptionKeyService
	/** Called after this session wrote a key record, to push it to the owner's other sessions. */
	onEncryptionKeyWritten?: (
		sessionId: string,
		owner: string,
		keyring: string,
		record: WrappedKeyRecord,
	) => void
	/** Key-service messages allowed per session per minute. Defaults to 60. */
	maxKeyRequestsPerMinute?: number
	/** Persist a client-uploaded blob chunk centrally (keyed by content hash) */
	persistBlobChunk?: PersistBlobChunk
	/**
	 * Called once the session completes an accepted handshake and reaches streaming.
	 * Side channels (Yjs doc, blob and awareness relays) register the session here,
	 * never at connect time, so an unauthenticated connection is never on a relay.
	 */
	onReady?: (sessionId: string) => void
	/** Largest single blob chunk this session may push. Defaults to 1 MiB. */
	maxBlobChunkBytes?: number
	/** Total blob bytes this session may push. Defaults to 256 MiB. */
	maxBlobBytesPerSession?: number
	/** Called when this session closes */
	onClose?: (sessionId: string) => void
	/**
	 * Called on close with relay operations this client never acknowledged, so the
	 * server can buffer them per node id and redeliver on the client's next
	 * connection. Closes the window where a relay dropped just before a reconnect
	 * would otherwise be lost (the per-session retransmit tick never fires in time).
	 */
	onOrphanedRelays?: (nodeId: string, ops: Operation[]) => void
	/**
	 * Called once this session reaches streaming to pull any relay operations buffered
	 * for its node id while it was disconnected. They are re-sent through the normal
	 * relay path (re-filtered by this session's current scope).
	 */
	takeOrphanedRelays?: (nodeId: string) => Operation[]
	/**
	 * Called at the handshake of a delivery-watermark client: whether an operator asked
	 * this device to resync in full (`KoraSyncServer.forceFullResync`) and it has not yet
	 * done so in delivery view `view` (the session's resolved scope and query subsets: a
	 * device keeps a watermark per view). Resolves to a callback that marks the request
	 * done for that view (called once the device acknowledges the restarted stream), or
	 * null.
	 */
	fullResyncFor?: (
		userId: string | null,
		nodeId: string,
		view: string,
	) => Promise<(() => void) | null>
	/** Maximum serialized operation size in bytes. Defaults to 256 KiB. */
	maxOperationBytes?: number
	/** Maximum operations accepted per minute for this session. Defaults to 600. */
	maxOpsPerMinute?: number
	/**
	 * Blob chunk requests accepted per minute, separate from the operation budget
	 * (RT-24). Defaults to 6000.
	 */
	maxBlobRequestsPerMinute?: number
	/** Length of the blob request window in ms. One minute; shorter only in tests. */
	blobRequestWindowMs?: number
	/**
	 * Largest operation batch accepted in one message. A larger batch is refused whole
	 * (`BATCH_TOO_LARGE`) before it is decoded or the store is read. Defaults to 1000.
	 */
	maxOpsPerBatch?: number
	/**
	 * Most values one `$in` scope predicate may hold. A grant over the limit is
	 * refused at handshake (`SCOPE_PREDICATE_LIMIT`). Defaults to
	 * {@link DEFAULT_MAX_SCOPE_PREDICATE_VALUES} (100).
	 */
	maxScopePredicateValues?: number
	/** Most entries a handshake's `syncQueries` may hold (see KoraSyncServerConfig.maxSyncQueries). */
	maxSyncQueries?: number
	/** Most messages held received but not handled (see KoraSyncServerConfig.maxQueuedMessages). */
	maxQueuedMessages?: number
	/** Most bytes of frames held received but not handled (KoraSyncServerConfig.maxQueuedBytes). */
	maxQueuedBytes?: number
	/** Live rich-text updates relayed per minute (KoraSyncServerConfig.maxYjsUpdatesPerMinute). */
	maxYjsUpdatesPerMinute?: number
	/** Largest live rich-text update relayed (KoraSyncServerConfig.maxYjsUpdateBytes). */
	maxYjsUpdateBytes?: number
	/** The yjs budget's window (one minute; shorter only in tests). */
	yjsUpdateWindowMs?: number
	/**
	 * Adjudicate untrusted client operations before materialization. When present,
	 * each incoming operation is passed to this validator; a `reject` decision
	 * sends an operation-rejected message and skips materialization.
	 */
	validateOperation?: OperationValidator
	/** Trusted data-plane context handed to the validator (read state, author derived ops). */
	koraContext?: ProductionHttpRouteContext
	/**
	 * Blob reference authority (RT-11): decides which content hashes this session may
	 * reference in blob fields and records the bytes it pushes. Without it, blob
	 * references are not checked at ingest.
	 */
	blobAccess?: BlobAccessIndex
	/** See `KoraSyncServerConfig.allowLegacyAnonymousClaims` (RT-21). Defaults to true. */
	allowLegacyAnonymousClaims?: boolean
	/** See `KoraSyncServerConfig.deviceNodeHandover` (F1). Defaults to true. */
	deviceNodeHandover?: boolean
	/** See `KoraSyncServerConfig.unscopedSharing` (F4). Defaults to `'warn'`. */
	unscopedSharing?: 'warn' | 'allow' | 'refuse'
	/**
	 * @deprecated No effect: a schema that declares access rules is always enforced (see
	 * `KoraSyncServerConfig.experimentalAccessRules`).
	 */
	experimentalAccessRules?: boolean
	/** See `KoraSyncServerConfig.anonymousClaimTtlMs` (RT-21). Defaults to 24 hours. */
	anonymousClaimTtlMs?: number
	/**
	 * True when another live session (not `exceptSessionId`) is connected as `nodeId`.
	 * A provisional anonymous claim is never re-issued away from a connected device.
	 */
	isNodeLive?: (nodeId: string, exceptSessionId: string) => boolean
	/**
	 * Time a new connection has to deliver its handshake, in ms (SRV-6). A connection
	 * that sends none is closed with `HANDSHAKE_TIMEOUT`. Defaults to 10 seconds; 0
	 * disables the deadline.
	 */
	handshakeTimeoutMs?: number
	/**
	 * Queued outbound bytes above which the delivery stream pauses until the client
	 * drains its socket (transports that report `bufferedAmount`). Defaults to 1 MiB.
	 */
	deliveryHighWaterBytes?: number
	/**
	 * Delivery bytes this client may have sent but not acknowledged before the stream pauses
	 * for its acknowledgments. Defaults to 2 MiB; 0 disables the bound.
	 */
	deliveryMaxUnackedBytes?: number
	/** See `KoraSyncServerConfig.deliveryBatchBytes`. Defaults to 1 MiB. */
	deliveryBatchBytes?: number
	/** What a device's line carries, shared by its sessions. Without it each session learns anew. */
	linePaces?: LinePaces
	/** Turns for full downloads that take more than one page. Without it none waits. */
	downloadTurns?: StoreDownloadTurns
	/**
	 * The ingest rate limiter for a node, shared across that node's sessions so a
	 * reconnect does not reset it (SRV-6). Called once the handshake binds the node,
	 * with the authenticated principal's user id (null for anonymous and
	 * unauthenticated sessions) so a per-user budget can be layered on top: a user
	 * minting node ids must not multiply the per-node budget.
	 * Without it the session keeps a private limiter.
	 */
	rateLimiterFor?: (nodeId: string, principal: string | null) => IngestRateLimiter
	/**
	 * Interval of the application-level heartbeat sent to clients that advertised
	 * support for it, in ms (LMS #12). The handshake response tells the client the
	 * interval so it can declare the connection dead after missing two. 0 disables it.
	 */
	appHeartbeatIntervalMs?: number
	/**
	 * Node ids whose operations this server authors (protocol v2). Sent to clients in
	 * the handshake response (`authoritativeNodeIds`); only operations from these nodes
	 * may carry server-authored metadata (`fieldVersions`, `foldState`). Defaults to the
	 * ids the store folds with (`ServerStore.getAuthoritativeNodeIds`), which is what
	 * `KoraSyncServer` always passes. Scope-entry operations (`kora:scope-entry`) are not
	 * listed: they carry the server's fold state and are joined, never folded as writes.
	 */
	authoritativeNodeIds?: readonly string[]
	/**
	 * End-to-end encryption policy (protocol v2, ENC-3). With `required`, every uploaded
	 * data-bearing operation must carry the encryption envelope; a plaintext one is
	 * refused non-retriably (`PLAINTEXT_REJECTED`), unless `allowPlaintextMigration` is
	 * set for a migration window. Without it, the server stores whatever it receives
	 * (envelope operations always opaquely).
	 */
	encryption?: { required: boolean; allowPlaintextMigration?: boolean }
	/** See `KoraSyncServerConfig.historyEpoch`. */
	historyEpoch?: string
	/** See `KoraSyncServerConfig.acceptResuppliedHistory`, in ms since the epoch. Default: never. */
	acceptResuppliedUntil?: number
}

/** Most operations of other devices one session may be awaited to send back at a time. */
const MAX_AWAITED_RESUPPLY = 100_000

/**
 * How far above the last operation its author sent another device's may be numbered: more than
 * a device writes between two backups, and nowhere near using up its sequence numbers.
 */
const MAX_RESUPPLIED_SEQUENCE_GAP = 1_000_000

/** A side effect of an applied delete whose server copy waits for the author's own (RT-69). */
interface DeferredSideEffect {
	parent: Operation
	effect: SideEffectOp
	/** Ids of the author's operations in the batch that are copies of this effect. */
	copyIds: string[]
}

/**
 * Handles the sync protocol for a single connected client.
 *
 * Lifecycle: connected → (authenticated) → syncing → streaming → closed
 *
 * The session:
 * 1. Receives a handshake from the client
 * 2. Authenticates if an AuthProvider is configured
 * 3. Sends back a HandshakeResponse with the server's version vector
 * 4. Computes and sends the server's delta to the client (paginated)
 * 5. Processes incoming operation batches from the client
 * 6. Transitions to streaming for real-time bidirectional sync
 * 7. Relays new operations to other sessions via the RelayCallback
 */
/** Ends a delivery pass early because a retransmission is waiting behind it (not a failure). */
class DeliveryStreamInterrupted extends KoraError {
	constructor() {
		super('The delivery pass stopped for a retransmission', 'DELIVERY_STREAM_INTERRUPTED')
		this.name = 'DeliveryStreamInterrupted'
	}
}

export class ClientSession {
	/** Writes one session holds at once (lowered by tests; the rest are sent). */
	static maxTombstoneHolds = MAX_TOMBSTONE_HOLDS

	private state: SessionState = 'connected'
	private clientNodeId: string | null = null
	private authContext: AuthContext | null = null
	/**
	 * The context the auth provider returned, kept apart from {@link authContext}
	 * (which an unauthenticated session also gets, keyed by node id) so revocation
	 * only ever matches a verified principal.
	 */
	private principal: AuthContext | null = null
	/** Closes the session when its credential expires (AUTH-11). */
	private expiryTimer: ReturnType<typeof setTimeout> | null = null
	/** Ends the session when its first capability grant expires (see {@link armGrantExpiry}). */
	private grantExpiryTimer: ReturnType<typeof setTimeout> | null = null
	/** Revocations that arrived while the handshake was still authenticating. */
	private readonly pendingRevocations: SessionRevocation[] = []
	/** Node token issued by this handshake's first anonymous claim, sent once in the response (RT-12). */
	private issuedNodeToken: string | null = null
	/** The node-claim owner this session holds its node id under (userId, or an anonymous device key). */
	private nodeOwnerKey: string | null = null
	/** A provisional anonymous claim awaiting the device's confirmation (RT-21). */
	private pendingNodeClaim: { owner: string; token: string; confirmedOwner: string } | null = null
	private readonly allowLegacyAnonymousClaims: boolean
	private readonly deviceNodeHandover: boolean
	private readonly unscopedSharing: 'warn' | 'allow' | 'refuse'
	/** The principal access rules judge (null user id: anonymous), set at handshake. */
	private accessPrincipal: AccessPrincipal = { userId: null }
	/**
	 * The compiled read grant over access collections, from the memberships as the
	 * store holds them now (refreshed at handshake, when the stream meets a membership
	 * change of this user, and by the delivery poll).
	 */
	private accessGrant: Record<string, Record<string, unknown>> | null = null
	/**
	 * Set once the handshake has read the schema's access rules (and compiled the read
	 * grant when there were any): from then on, rules that appear without a grant were
	 * installed under this session.
	 */
	private accessRulesRead = false
	/**
	 * The read rules (memberships, roles, groups and read rules) the handshake compiled
	 * this session under: a schema installed later with other read rules ends it.
	 */
	private accessRulesFingerprint: string | undefined = undefined
	/**
	 * The membership index generation the read grant was compiled under (undefined: not
	 * recorded). A rebuild (restore, newly indexed collection) starts another one: the
	 * grant, the intervals and the client's held view all predate it.
	 */
	private accessGeneration: string | null | undefined = undefined
	/**
	 * The index state as last read for this session (handshake, then every delivery
	 * poll): what it is compared with when the store keeps no synchronous view of it.
	 */
	private observedIndexState: { generation: string | null; rebuilding: boolean } | null = null
	/**
	 * This user's membership intervals behind {@link accessGrant} (open and closed): the
	 * store's, and this session's capability grants ({@link grantedIntervals}).
	 */
	private accessIntervals: MembershipInterval[] = []
	/**
	 * The capability grants of this session's credential (`AuthContext.accessGrants`) as
	 * membership intervals, for the groups that exist; recomputed with the grant.
	 */
	private grantedIntervals: MembershipInterval[] = []
	/**
	 * The delivery sequence at which the handshake read this session's grants: a granted
	 * group deleted or restored after it ends the session (before it, the handshake saw
	 * the outcome).
	 */
	private grantsReadAtSeq = Number.POSITIVE_INFINITY
	/** The groups of this session's valid capability grants (existing or not). */
	private grantedGroups: ReadonlySet<string> = new Set()
	/** The server delivery frontier when {@link accessIntervals} was last read. */
	private accessRefreshedAtSeq = 0
	private readonly anonymousClaimTtlMs: number
	private readonly isNodeLive: ((nodeId: string, exceptSessionId: string) => boolean) | null
	/** The credential presented at handshake, kept to re-validate the session (RT-18). */
	private credential: string | null = null
	/** The scope the client asked for at handshake, kept to re-resolve scopes (RT-26). */
	private handshakeScope: HandshakeMessage['syncScope'] = undefined
	private syncQuerySubsets: SyncQuerySubset[] = []
	private scopeExitPolicy: 'retain' | 'retract' = 'retain'
	/** Live-view field sets this session registered after its handshake (scope refresh). */
	private readonly liveViewFieldsRegistered = new Set<string>()
	/** The provider's download grant before any client narrowing (see serverGrantFields). */
	private providerGrantScopes: ScopeMap | undefined = undefined
	private resumeDeltaCursor: DeltaCursor | null = null

	/**
	 * The delivery watermark the client reported at handshake, or null when the client
	 * does not use the delivery watermark (old client, or no watermark yet). When set,
	 * the server drives the gap-free server->client stream from delivery sequences
	 * instead of the version-vector delta.
	 */
	private clientDeliveryWatermark: number | null = null
	/** The access read rules' key the client was last fully re-scoped under. */
	private clientAccessRulesKey: string | null = null
	/**
	 * The re-scope unit this session sent at the client's watermark. Until the client is past
	 * `through`, a pass that starts over again (a re-send) must take the client as holding what
	 * the unit gave it, not only what its watermark tells.
	 */
	private baseUnit: BaseUnit | null = null
	/** The writes of each upload that the client has no answer to yet. */
	private readonly unansweredUploads = new Set<readonly Operation[]>()
	/** The client's last narrowing, at the start or in the stream (see `ownWriteToReturn`). */
	private lastNarrowing: LastNarrowing | null = null
	/** The rules key the client is owed, see {@link OwedRulesKey}. */
	private owedKey: OwedRulesKey | null = null
	/** The download page the client has not acknowledged yet. */
	private pageInFlight: {
		readonly messageId: string
		readonly acked: () => void
		readonly sent: OutstandingBatch
	} | null = null
	/** Set while a full download has the delivery chain: new operations arrived. */
	private wakeDownload: (() => void) | null = null
	/**
	 * The ordinary stream met a membership change that needs a full download of its own while one
	 * was going on. It waits below this sequence until that one is done.
	 */
	private streamWaitsAt: number | null = null
	/** What the device has a row for: see {@link withPlaceholders}. */
	private namedRecords: NamedRecords | null = null
	/** The end of the last pass of the stream: {@link namedRecords} holds for one that goes on. */
	private namedRecordsUpTo: number | null = null
	/**
	 * Retractions of {@link retractOwnWrites} under way, by message: called with the place the
	 * client says it is at. True when that confirms the retraction.
	 */
	private readonly ownRetractions = new Map<string, (deliverySequence: number | null) => boolean>()
	/** One was sent since the last final batch: the next pass ends in another. */
	private finalOwedAgain = false
	/** Pages sent in this session: their acknowledgments say nothing about the watermark. */
	private readonly pageMessageIds = new Set<string>()
	/**
	 * The highest delivery sequence this client has ACKNOWLEDGED (its confirmed
	 * watermark, as reported in acks). A retransmission rewinds the send cursor to here,
	 * so a dropped or unapplied batch is always re-included by a re-scan from the
	 * acknowledged position: recovery never depends on a bounded retransmit buffer.
	 * Seeded from the client's reported watermark at handshake.
	 */
	private lastAckedDeliverySeq = 0
	/**
	 * The delivery send cursor (SRV-3): the max of the last batch sent. Live pushes
	 * chain from it (base = lastSent), so each operation goes out once per retransmit
	 * epoch instead of the whole unacknowledged backlog on every write. Invariant:
	 * lastAcked <= lastSent. It rewinds to lastAcked only when the outstanding delivery
	 * went unacknowledged for the (backed-off) stale window.
	 */
	private lastSentDeliverySeq = 0
	/** The highest batch max ever sent to this client (acks are capped by it). */
	private highestSentDeliverySeq = 0
	/**
	 * Own-node operations at or below this delivery sequence are streamed to this
	 * client; above it they are skipped (it uploaded them itself). Set at handshake: a
	 * full resync (watermark 0) recovers the client's own history up to the frontier
	 * at that moment; a resume excludes all of them.
	 */
	private ownOperationsIncludedThrough = 0
	/** When the delivery last made progress (an ack advanced, or a fresh send/rewind). */
	private lastDeliveryProgressAtMs = 0
	/** Consecutive rewinds without acknowledgment progress (drives the backoff, LMS #12). */
	private deliveryRewinds = 0
	/**
	 * Sent, not yet acknowledged delivery batches in send order (their max and send
	 * time), for round-trip samples. `resent` marks a re-sent range, which yields no
	 * sample (Karn's rule: its ack cannot be matched to one transmission).
	 */
	private readonly unackedBatches: Array<OutstandingBatch & { max: number; resent: boolean }> = []
	/** Sum of `bytes` over {@link unackedBatches}. */
	private unackedDeliveryBytes = 0
	/** The batch {@link sendDeliveryBatch} sent last. */
	private lastDeliveryBatch: OutstandingBatch = { bytes: 0, sentAtMs: 0, only: null }
	/** When the client last acknowledged a batch: what was sent before had the line from then on. */
	private lastBatchStoredAtMs = 0
	/** The first batch that went out again since the client last answered one: it was too much. */
	private resentBatch: (OutstandingBatch & { max: number }) | null = null
	private lineCutNoted = false
	/** Whether the transport confirmed that the outstanding delivery arrived; null: not asked. */
	private receipt: { arrived: boolean; readonly askedAtMs: number } | null = null
	/**
	 * A retransmission is queued behind a running pass. A pass paused at the unacknowledged
	 * bound stops for it: the queue is serialized, so a pass waiting for acknowledgments that
	 * are not coming would otherwise hold back the very retransmission that recovers it. A pass
	 * under the bound runs to its end first, so a slow scan never repeats what it just sent.
	 */
	private deliveryRewindRequested = false
	/** A handshake stream was interrupted before its final batch: the next pass sends one. */
	private deliveryFinalizeOwed = false
	/** The initial stream failed before sending anything: the next push starts it over. */
	private initialStreamOwed = false
	/** Pushes again after one failed: nothing else has to come for the client to catch up. */
	private deliveryRetryTimer: ReturnType<typeof setTimeout> | null = null
	private deliveryRetryDelayMs = DELIVERY_RETRY_MS
	/** Delivery pushes that failed since one last worked. */
	private deliveryFailures = 0
	private smoothedRttMs: number | null = null
	private rttVarianceMs = 0
	/**
	 * Retransmit timeout of the delivery stream (RFC 6298 style: smoothed round trip
	 * plus four deviations, floored). An outstanding delivery with no acknowledgment
	 * progress for this long (doubled per consecutive re-send) is re-sent from the
	 * acknowledged position. Round trips include the client's apply time, so a slow
	 * device earns a longer timeout instead of spurious re-sends.
	 */
	private retransmitTimeoutMs = INITIAL_DELIVERY_RTO_MS
	private retransmitTimer: ReturnType<typeof setTimeout> | null = null
	/** Writes a watermark stream is held before, by id: when the hold began. */
	private readonly tombstoneHoldSince = new Map<string, number>()
	/**
	 * Records a write onto was withheld from this device (RT-115), by recordCacheKey: the
	 * gate could not prove the device may receive it. Loaded from the store once per session
	 * (see withheldEntryFor); when such a record is live again, its current state goes out
	 * before the next write onto it.
	 */
	private readonly withheldRecords = new Set<string>()
	private withheldLoad: Promise<void> | null = null
	/** Withheld records whose current state went out, with the delivery sequence it went at. */
	private readonly withheldServed = new Map<
		string,
		{ collection: string; recordId: string; seq: number }
	>()
	/**
	 * Writes the delivery stream is held before right now, by delivery sequence (the
	 * operation id as value). Everything else keeps flowing; the watermark stays below the
	 * lowest of them (see undeterminedTombstone).
	 */
	private heldWrites = new Map<number, string>()
	/** The highest delivery sequence the stream went through while writes are held. */
	private heldAheadThrough = 0
	private tombstoneRetryTimer: ReturnType<typeof setTimeout> | null = null
	private tombstoneRetryDelayMs = TOMBSTONE_HOLD_RETRY_MS
	/** A delivery push is queued but not started: further wake-ups coalesce into it. */
	private deliveryPushQueued = false
	/** Serializes delivery pushes so their batches never interleave. */
	private deliveryPushChain: Promise<void> = Promise.resolve()
	/**
	 * Records prefetched for the delivery chunk being filtered (LMS #11: one batched
	 * lookup per collection per chunk instead of one query per operation). Keyed
	 * `collection\u0000id`; null marks a record known to be absent. Only set while a
	 * chunk is filtered.
	 */
	private readonly deliveryHighWaterBytes: number
	private readonly deliveryMaxUnackedBytes: number
	private readonly deliveryBatchBytes: number
	private readonly linePaces: LinePaces
	/** Most bytes this device is sent in one batch or page now. */
	private pace: LinePace
	private readonly downloadTurns: StoreDownloadTurns | null
	/** Aborted when the session ends: a download waiting for its turn leaves the line. */
	private readonly ended = new AbortController()
	private readonly handshakeTimeoutMs: number
	private handshakeTimer: ReturnType<typeof setTimeout> | null = null
	private handshakeReceived = false
	private readonly rateLimiterFor:
		| ((nodeId: string, principal: string | null) => IngestRateLimiter)
		| null
	private readonly appHeartbeatIntervalMs: number
	private readonly historyEpoch: string | null
	private readonly acceptResuppliedUntil: number
	/** Whether the client was told that other devices' operations are taken back. */
	private offeredResupply = false
	/**
	 * Other devices' operations this session offered and was told are missing: the only ones it
	 * may send back. The oldest are forgotten first (`MAX_AWAITED_RESUPPLY`); the client offers
	 * what was not taken again.
	 */
	private readonly awaitedResupply = new Set<string>()
	/** Those the validator ignored, for this session only: their author is judged on its own. */
	private readonly ignoredResupply = new Set<string>()
	/** Operations sent back that this session put off: what builds on them can't be judged yet. */
	private readonly heldResupply = new Set<string>()
	/**
	 * Through where this device itself had sent its operations when others began to send some
	 * back, while that is what the handshake reported. Null when the stored maximum was.
	 */
	private authorThrough: number | null = null
	/**
	 * Where the client stands with {@link historyEpoch}: it does not follow epochs (or none is
	 * declared), it is in step, or it must confirm that it rebased before it uploads.
	 */
	private historyState: 'not-followed' | 'followed' | 'rebase-required' = 'not-followed'
	private appHeartbeatTimer: ReturnType<typeof setInterval> | null = null
	/** Last time anything was sent to the client (a heartbeat is skipped when recent). */
	private lastClientSendAtMs = 0

	/**
	 * Relay batches sent to this client but not yet acknowledged, keyed by messageId.
	 * The client acks every operation-batch it applies; on ack the entry is cleared.
	 * {@link retransmitPendingRelays} re-sends anything still unacked, so a relay
	 * dropped by a lossy transport is redelivered instead of leaving the client with a
	 * permanent version-vector gap (a lost operation) that delta sync cannot recover.
	 * Bounded so a silent client cannot grow it without limit.
	 */
	private readonly pendingRelays = new Map<string, PendingRelay>()
	/**
	 * Relay messages not sent yet, in order. A message that retracts a record waits here
	 * while an earlier relay carrying an operation of that record is unacknowledged
	 * (relays are retransmitted independently and an HTTP long-poll response can be lost
	 * after it was dequeued, so the retraction could otherwise apply before that
	 * operation, which then materializes the record). Every later message waits behind
	 * it, so relays reach the client in order.
	 */
	private readonly heldRelays: HeldRelay[] = []
	/** Serializes relay computations (see {@link relayOperations}). */
	private relayChain: Promise<void> = Promise.resolve()
	private static readonly MAX_PENDING_RELAYS = 1000

	private readonly sessionId: string
	private readonly transport: ServerTransport
	private readonly store: ServerStore
	private readonly auth: AuthProvider | null
	private readonly serializer: MessageSerializer
	private readonly emitter: KoraEventEmitter | null
	private readonly logger: Logger | null
	/**
	 * Bumped each time {@link refreshAccessGrant} installs a new grant. The delivery index
	 * sources follow the grant they were computed under, so a read whose sources predate a
	 * refresh is not trusted.
	 */
	private accessGrantVersion = 0
	/**
	 * The groups this user has a membership row for (null: more than
	 * MAX_ACCESS_MEMBERSHIP_ROWS), as of the grant version it was read under.
	 */
	private membershipRowGroups: { version: number; groups: string[] | null } | null = null
	private readonly batchSize: number
	private readonly schemaVersion: number
	private readonly supportedSchemaVersions: { min: number; max: number }
	private readonly operationTransforms: OperationTransform[]
	private readonly onRelay: RelayCallback | null
	private readonly onAwarenessUpdate: AwarenessRelayCallback | null
	private readonly onYjsDocUpdate: YjsDocRelayCallback | null
	private readonly onBlobChunkRequest: BlobChunkRequestCallback | null
	private readonly onBlobChunkResponse: BlobChunkResponseCallback | null
	private readonly encryptionKeys: EncryptionKeyService | null
	private readonly onEncryptionKeyWritten: ClientSessionOptions['onEncryptionKeyWritten'] | null
	/** Budget of key-service messages (each may cost a store read and write). */
	private readonly keyRateLimiter: SessionRateLimiter
	private readonly persistBlobChunk: PersistBlobChunk | null
	private readonly onClose: ((sessionId: string) => void) | null
	private readonly onReady: ((sessionId: string) => void) | null
	private readonly maxBlobChunkBytes: number
	private readonly maxBlobBytesPerSession: number
	private blobBytesPushed = 0
	private readonly onOrphanedRelays: ((nodeId: string, ops: Operation[]) => void) | null
	private readonly takeOrphanedRelays: ((nodeId: string) => Operation[]) | null
	private readonly fullResyncFor:
		| ((userId: string | null, nodeId: string, view: string) => Promise<(() => void) | null>)
		| null
	/** Marks a forced full resync done once the client acknowledges the restarted stream. */
	private confirmFullResync: (() => void) | null = null
	private readonly maxOperationBytes: number
	private readonly maxOpsPerMinute: number
	private readonly maxOpsPerBatch: number
	private readonly maxScopePredicateValues: number
	private readonly maxSyncQueries: number
	private readonly maxQueuedMessages: number
	private readonly maxQueuedBytes: number
	/** Messages received and not yet handled, and the bytes of their frames. */
	private queuedMessages = 0
	/** False once the server drains: see {@link finishReceived}. */
	private receiving = true
	private queuedBytes = 0
	/** {@link getScopePartitionKey}, cached for the scope map it was computed from. */
	private scopePartitionKeyCache: { scopes: ScopeMap; key: string } | null = null
	/** Store reads for presence cursors (F16), per minute. */
	private readonly presenceLookupLimiter = new SessionRateLimiter(MAX_PRESENCE_LOOKUPS_PER_MINUTE)
	/** Reads the records presence cursors name (shared by the server's sessions). */
	private readonly presenceRecords: PresenceRecords
	/** A {@link refreshScopes} request arrived during the handshake: re-check once streaming. */
	private scopeRefreshPending = false
	private rateLimiter: IngestRateLimiter
	/** Separate budget for blob chunk requests (RT-24). */
	private readonly blobRateLimiter: SessionRateLimiter
	private readonly yjsRateLimiter: SessionRateLimiter
	private readonly maxYjsUpdateBytes: number
	/** Whether the client was told it is over its yjs budget since the budget last allowed one. */
	private yjsThrottleNotified = false
	/** Operations refused by the rate limiter (RT-6), for diagnostics. */
	private rateLimitedOperations = 0
	/** Batches refused whole for exceeding {@link maxOpsPerBatch} (RT-6). */
	private rejectedBatches = 0
	/** Blob chunk requests answered "not held" because the session was over budget (RT-17). */
	private rateLimitedBlobRequests = 0
	/**
	 * The client advertised the `sequenceReservation` handshake capability (RT-37): it
	 * reserves sequence numbers in-transaction, so a second operation under a held
	 * (node, sequence) is refused with SEQUENCE_CONFLICT. False for a legacy client
	 * (Kora <= beta.12), whose duplicate pairs are stored instead.
	 */
	private sequenceReservation = false
	/** Legacy duplicate pairs this session stored (RT-37), for diagnostics. */
	private legacySequencePairs = 0
	/** Protocol version the client declared in its handshake (1 when absent). */
	private clientProtocolVersion = LEGACY_SYNC_PROTOCOL_VERSION
	/** The client judges `$or` scopes with the shared matcher (beta.15 capability). */
	private clientSupportsScopeDisjunction = false
	/**
	 * The client applies a batch's retractions at their stream position. An older
	 * client applies them before the batch's operations, so its batches are cut before
	 * a retraction whose record has an earlier operation in the batch.
	 */
	private clientOrderedRetractions = false
	/** The client stores download pages directly without being told to (`pagedDownload`). */
	private clientPagedDownload = false
	private readonly authoritativeNodeIds: readonly string[] | null
	/** Hash version an undeclared uploaded id was verified as (RT-64), by operation object. */
	private readonly matchedHashVersions = new WeakMap<Operation, 1 | 2>()
	/** Uploads whose data is stored as the beta.12 writer held it (RT-71). */
	private readonly restoredLegacyData = new WeakMap<Operation, Operation['data']>()
	/** Operations accepted with an unverified legacy (beta.12) id (RT-71). */
	private forgedDuplicates = 0
	private readonly encryptionPolicy: { required: boolean; allowPlaintextMigration: boolean }
	private readonly validateOperation: OperationValidator | null
	private readonly koraContext: ProductionHttpRouteContext | null
	private readonly blobAccess: BlobAccessIndex | null

	constructor(options: ClientSessionOptions) {
		this.sessionId = options.sessionId
		this.transport = options.transport
		this.store = options.store
		this.auth = options.auth ?? null
		this.serializer = options.serializer ?? new NegotiatedMessageSerializer('json')
		this.emitter = options.emitter ?? null
		this.logger = options.logger ?? null
		this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
		this.schemaVersion = options.schemaVersion ?? DEFAULT_SCHEMA_VERSION
		const supported = options.supportedSchemaVersions
		this.supportedSchemaVersions = supported ?? {
			min: this.schemaVersion,
			max: this.schemaVersion,
		}
		this.operationTransforms = options.operationTransforms ?? []
		this.onRelay = options.onRelay ?? null
		this.onAwarenessUpdate = options.onAwarenessUpdate ?? null
		this.presenceRecords = options.presenceRecords ?? new PresenceRecords(options.store)
		this.onYjsDocUpdate = options.onYjsDocUpdate ?? null
		this.onBlobChunkRequest = options.onBlobChunkRequest ?? null
		this.onBlobChunkResponse = options.onBlobChunkResponse ?? null
		this.encryptionKeys = options.encryptionKeys ?? null
		this.onEncryptionKeyWritten = options.onEncryptionKeyWritten ?? null
		this.keyRateLimiter = new SessionRateLimiter(options.maxKeyRequestsPerMinute ?? 60)
		this.persistBlobChunk = options.persistBlobChunk ?? null
		this.onClose = options.onClose ?? null
		this.onReady = options.onReady ?? null
		this.maxBlobChunkBytes = options.maxBlobChunkBytes ?? DEFAULT_MAX_BLOB_CHUNK_BYTES
		this.maxBlobBytesPerSession =
			options.maxBlobBytesPerSession ?? DEFAULT_MAX_BLOB_BYTES_PER_SESSION
		this.onOrphanedRelays = options.onOrphanedRelays ?? null
		this.takeOrphanedRelays = options.takeOrphanedRelays ?? null
		this.fullResyncFor = options.fullResyncFor ?? null
		this.maxOperationBytes = options.maxOperationBytes ?? DEFAULT_MAX_OPERATION_BYTES
		this.authoritativeNodeIds = options.authoritativeNodeIds
			? [...options.authoritativeNodeIds]
			: null
		this.encryptionPolicy = {
			required: options.encryption?.required === true,
			allowPlaintextMigration: options.encryption?.allowPlaintextMigration === true,
		}
		this.maxOpsPerMinute = options.maxOpsPerMinute ?? DEFAULT_MAX_OPS_PER_MINUTE
		this.rateLimiter = new SessionRateLimiter(this.maxOpsPerMinute)
		this.yjsRateLimiter = new SessionRateLimiter(
			options.maxYjsUpdatesPerMinute ?? DEFAULT_MAX_YJS_UPDATES_PER_MINUTE,
			options.yjsUpdateWindowMs ?? 60_000,
		)
		this.maxYjsUpdateBytes = options.maxYjsUpdateBytes ?? DEFAULT_MAX_YJS_UPDATE_BYTES
		this.blobRateLimiter = new SessionRateLimiter(
			options.maxBlobRequestsPerMinute ?? DEFAULT_MAX_BLOB_REQUESTS_PER_MINUTE,
			options.blobRequestWindowMs ?? 60_000,
		)
		this.maxOpsPerBatch = options.maxOpsPerBatch ?? DEFAULT_MAX_OPS_PER_BATCH
		this.maxScopePredicateValues =
			options.maxScopePredicateValues ?? DEFAULT_MAX_SCOPE_PREDICATE_VALUES
		this.maxSyncQueries = options.maxSyncQueries ?? DEFAULT_MAX_SYNC_QUERIES
		this.maxQueuedMessages = options.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_MESSAGES
		this.maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
		this.validateOperation = options.validateOperation ?? null
		this.koraContext = options.koraContext ?? null
		this.blobAccess = options.blobAccess ?? null
		this.allowLegacyAnonymousClaims = options.allowLegacyAnonymousClaims ?? true
		this.deviceNodeHandover = options.deviceNodeHandover ?? true
		this.unscopedSharing = options.unscopedSharing ?? 'warn'
		this.anonymousClaimTtlMs = options.anonymousClaimTtlMs ?? DEFAULT_ANONYMOUS_CLAIM_TTL_MS
		this.isNodeLive = options.isNodeLive ?? null
		this.deliveryHighWaterBytes =
			options.deliveryHighWaterBytes ?? DEFAULT_DELIVERY_HIGH_WATER_BYTES
		this.deliveryMaxUnackedBytes =
			options.deliveryMaxUnackedBytes ?? DEFAULT_DELIVERY_MAX_UNACKED_BYTES
		this.deliveryBatchBytes = options.deliveryBatchBytes ?? DEFAULT_DELIVERY_BATCH_BYTES
		this.linePaces = options.linePaces ?? new LinePaces(this.deliveryBatchBytes)
		this.pace = new LinePace(this.deliveryBatchBytes)
		this.downloadTurns = options.downloadTurns ?? null
		this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
		this.rateLimiterFor = options.rateLimiterFor ?? null
		this.appHeartbeatIntervalMs = options.appHeartbeatIntervalMs ?? 0
		this.historyEpoch = options.historyEpoch ?? null
		this.acceptResuppliedUntil = options.acceptResuppliedUntil ?? 0
	}

	/**
	 * Start handling messages from the client transport.
	 */
	start(): void {
		// A connection that never handshakes would hold a session (and a connection
		// slot) forever (SRV-6): close it once the deadline passes.
		if (this.handshakeTimeoutMs > 0) {
			this.handshakeTimer = setTimeout(() => {
				this.handshakeTimer = null
				if (this.handshakeReceived || this.state === 'closed') return
				this.sendError(
					'HANDSHAKE_TIMEOUT',
					`No handshake within ${String(this.handshakeTimeoutMs)} ms of connecting.`,
					true,
				)
				this.close('handshake timeout')
			}, this.handshakeTimeoutMs)
			;(this.handshakeTimer as { unref?: () => void }).unref?.()
		}
		this.transport.onMessage((msg, frameBytes) => this.enqueueMessage(msg, frameBytes ?? 0))
		this.transport.onClose((_code, _reason) => this.handleTransportClose())
		this.transport.onError((_err) => {
			// Transport errors during active session cause close
			if (this.state !== 'closed') {
				this.handleTransportClose()
				// A frame that fails to decode leaves the connection open: close it, or the
				// socket outlives its session (no longer counted by maxConnections, and its
				// handshake deadline cleared) for as long as the peer answers pings.
				if (this.transport.isConnected()) this.transport.close(1002, 'invalid message')
			}
		})
	}

	/**
	 * Relay operations from another session to this client.
	 * Only relays if the session is in streaming state and transport is connected.
	 */
	relayOperations(operations: Operation[]): void {
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		if (this.refuseIfAccessUnenforceable()) return
		// A delivery-watermark client is fed by the gap-free delivery stream, resumed from
		// the last sequence sent to it, so its watermark keeps advancing live and a
		// reconnect resends only what was genuinely missed. The specific operations from
		// the fan-out are only a wake-up: the push pulls everything in scope after the send
		// cursor from the delivery log, which is the authoritative, contiguous order.
		if (this.clientDeliveryWatermark !== null) {
			this.pushDeliveryStream('continue')
			return
		}
		if (operations.length === 0) return
		// Visibility now requires an async record lookup (scope/subset backfill); relay
		// is fire-and-forget, so run it without blocking the caller's fan-out loop. Relays
		// are computed one after another, so they go out in fan-out order: an insert and
		// the scope exit of its record relayed by two fan-outs never swap.
		this.relayChain = this.relayChain
			.then(() => this.relayVisibleOperations(operations))
			.catch((error: unknown) => {
				this.logger?.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'session.relay_failed',
					sessionId: this.sessionId,
					nodeId: this.clientNodeId ?? undefined,
					error: error instanceof Error ? error.message : String(error),
				})
				// This client has no delivery stream to repeat what the relay lost: reconnecting,
				// it is sent every operation its version vector lacks.
				if (this.isClosed()) return
				this.sendError('SYNC_ERROR', 'A change could not be relayed. Reconnect to get it.', true)
				this.close('relay failed')
			})
	}

	/**
	 * Push newly-available in-scope operations to a delivery-watermark client, chained
	 * from the send cursor (SRV-3): only what was not sent yet goes out. `rewind`
	 * first moves the cursor back to the acknowledged position (a retransmission), and
	 * `initial` is the handshake stream (it always ends in a final batch, even an empty
	 * one, so the client completes initial sync). Pushes are serialized so their batches
	 * never interleave (which would break the base/max chain); wake-ups that arrive
	 * while one is queued coalesce into it.
	 */
	private pushDeliveryStream(mode: 'continue' | 'rewind' | 'initial' = 'continue'): void {
		if (mode === 'continue') {
			this.wakeDownload?.()
			if (this.deliveryPushQueued) return
			this.deliveryPushQueued = true
		}
		this.deliveryPushChain = this.deliveryPushChain.then(async () => {
			if (mode === 'continue') this.deliveryPushQueued = false
			if (mode === 'rewind') this.deliveryRewindRequested = false
			if (this.state !== 'streaming' || !this.transport.isConnected()) return
			const initial = mode === 'initial' || this.initialStreamOwed
			this.initialStreamOwed = false
			if (this.finalOwedAgain) this.deliveryFinalizeOwed = true
			this.finalOwedAgain = false
			const startedAt = this.lastSentDeliverySeq
			try {
				if (mode === 'rewind' && this.lastSentDeliverySeq > this.lastAckedDeliverySeq) {
					this.lastSentDeliverySeq = this.lastAckedDeliverySeq
					this.lastDeliveryProgressAtMs = Date.now()
					// Earlier transmissions can no longer be matched to their acks (Karn).
					this.clearUnackedBatches()
				}
				// A unit sent at the client's watermark that may have been lost goes out again:
				// nothing else in the stream would.
				const unitLost = mode === 'rewind' && this.baseUnit?.base === this.lastSentDeliverySeq
				await this.streamDelivery(
					this.lastSentDeliverySeq,
					initial || this.deliveryFinalizeOwed,
					initial || unitLost,
				)
				this.deliveryFinalizeOwed = false
				this.deliveryRetryDelayMs = DELIVERY_RETRY_MS
				this.deliveryFailures = 0
			} catch (error) {
				if (error instanceof DeliveryStreamInterrupted) {
					// The queued retransmission continues from the acknowledged position.
					if (initial) this.deliveryFinalizeOwed = true
					return
				}
				if (initial) {
					// The client still waits for the end of its initial stream. If nothing went
					// out, the next push starts that stream over, with what only it sends.
					this.deliveryFinalizeOwed = true
					this.initialStreamOwed = this.lastSentDeliverySeq === startedAt
				}
				// A failed push (for example a transient store read error) must not reject the
				// chain and stall every future push. What it did not send stays above the send
				// cursor for the next push. That one is scheduled here: a client that has every
				// operation but not the end of its initial stream gets no other wake-up.
				this.scheduleDeliveryRetry()
				this.deliveryFailures += 1
				this.logger?.log({
					timestamp: Date.now(),
					level: this.deliveryFailures < DELIVERY_FAILURES_TO_ERROR ? 'warn' : 'error',
					event: 'session.delivery_push_failed',
					sessionId: this.sessionId,
					nodeId: this.clientNodeId ?? undefined,
					error: error instanceof Error ? error.message : String(error),
				})
			}
		})
	}

	/** Push again after a failure, backed off while it lasts and spread over the sessions. */
	private scheduleDeliveryRetry(): void {
		if (this.deliveryRetryTimer !== null || this.isClosed()) return
		this.deliveryRetryTimer = setTimeout(
			() => {
				this.deliveryRetryTimer = null
				this.pushDeliveryStream('continue')
			},
			this.deliveryRetryDelayMs * (0.5 + Math.random() / 2),
		)
		this.deliveryRetryTimer.unref?.()
		this.deliveryRetryDelayMs = Math.min(this.deliveryRetryDelayMs * 2, DELIVERY_RETRY_MAX_MS)
	}

	private async relayVisibleOperations(operations: Operation[]): Promise<void> {
		const visibleOperations: Operation[] = []
		const retractions: ScopeRetraction[] = []
		const snapshots = await this.scopeSnapshotsFor(operations)
		const tombstones = newTombstonePass()
		for (const op of operations) {
			const snapshot = snapshots.get(op.id) ?? null
			const tombstone =
				snapshot?.deleted === true
					? await this.tombstoneDelivery(op, null, snapshot, null, tombstones)
					: null
			if (tombstone !== null) {
				// The record is deleted after `op`: see tombstoneDelivery.
				if (tombstone.deletion) visibleOperations.push(tombstone.deletion)
				if (tombstone.sendOperation) visibleOperations.push(tombstone.redacted ?? op)
				continue
			}
			if (await this.operationVisibleToClient(op, snapshot)) {
				// A record entering the scope arrives whole, before the op that moved it (RT-19),
				// and so does a record whose write was withheld from this device (RT-115).
				const entry = await this.withheldEntryFor(
					op,
					null,
					null,
					await this.scopeEntryFor(op, snapshot),
				)
				if (entry) visibleOperations.push(entry)
				visibleOperations.push(op)
			} else if (await this.scopeRetractionFor(op, snapshot)) {
				// Its stream position: the client applies it after the operations before it.
				retractions.push({
					collection: op.collection,
					recordId: op.recordId,
					afterOperations: visibleOperations.length,
				})
			}
		}
		if (visibleOperations.length === 0 && retractions.length === 0) return
		// Re-check liveness and the access rules: awaits elapsed since the caller's guard.
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		if (this.refuseIfAccessUnenforceable()) return

		// A client without ordered retractions applies them before the operations, so the
		// relay is split before a retraction whose record has an earlier operation in it.
		// The retractions were counted against the list before the gate; they are re-counted
		// against what stays, so a withheld update never moves a later operation ahead of one.
		const gated = rebaseRetractions(
			await this.cutUnprovablePayloads(visibleOperations),
			retractions,
		)
		const outbound = gated.operations
		// Awaited again: the check above may have yielded.
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		const segments = this.clientOrderedRetractions
			? [{ operations: outbound, retractions: gated.retractions }]
			: splitRelayForUnorderedRetractions(outbound, gated.retractions)
		for (const segment of segments) {
			const msg: SyncMessage = {
				type: 'operation-batch',
				messageId: generateUUIDv7(),
				operations: segment.operations.map((op) => this.serializer.encodeOperation(op)),
				...(segment.retractions.length > 0 ? { retractions: segment.retractions } : {}),
				isFinal: true,
				batchIndex: 0,
			}
			const retracted = segment.retractions.map((retraction) =>
				recordCacheKey(retraction.collection, retraction.recordId),
			)
			// The operations that caused the retractions travel with the message for the
			// orphan buffer: re-relayed after a reconnect, they produce the retraction again.
			const sources = operations.filter(
				(op) =>
					!visibleOperations.includes(op) &&
					retracted.includes(recordCacheKey(op.collection, op.recordId)),
			)
			this.sendRelay(msg, segment.operations, sources, retracted)
		}
	}

	/**
	 * Send a relay message in order behind every held one, holding it while it retracts a
	 * record that an unacknowledged earlier relay carries an operation of.
	 */
	private sendRelay(
		message: SyncMessage,
		operations: Operation[],
		sources: Operation[],
		retracted: string[],
	): void {
		if (this.state === 'closed') return
		if (this.heldRelays.length >= ClientSession.MAX_PENDING_RELAYS) {
			// A client that stopped acknowledging: end the session. What is unacknowledged
			// or held goes to the orphan buffer and is relayed again on reconnect (that buffer
			// is bounded, expires and is per instance: legacy clients can still lose relays).
			this.heldRelays.push({ message, operations, sources, retracted })
			this.endForRelayBacklog()
			return
		}
		this.heldRelays.push({ message, operations, sources, retracted })
		this.releaseHeldRelays()
	}

	/** Send held relays, in order, up to the first that must wait for an acknowledgment. */
	private releaseHeldRelays(): void {
		for (let head = this.heldRelays[0]; head !== undefined; head = this.heldRelays[0]) {
			if (head.retracted.length > 0 && this.relayCarriesUnacknowledged(head.retracted)) return
			// Track this relay until the client acks it, so a drop can be retransmitted.
			if (!this.trackPendingRelay(head)) return
			this.heldRelays.shift()
			this.sendToClient(head.message)
		}
	}

	/** Whether an unacknowledged relay carries an operation of one of these records. */
	private relayCarriesUnacknowledged(records: readonly string[]): boolean {
		for (const pending of this.pendingRelays.values()) {
			for (const op of pending.ops) {
				if (records.includes(recordCacheKey(op.collection, op.recordId))) return true
			}
		}
		return false
	}

	/**
	 * Record a relay batch as awaiting acknowledgment. At the cap the session ends
	 * instead of evicting the oldest: an evicted relay could no longer hold back a
	 * retraction of its record. Everything unacknowledged then goes to the orphan buffer.
	 */
	private trackPendingRelay(relay: HeldRelay): boolean {
		if (this.pendingRelays.size >= ClientSession.MAX_PENDING_RELAYS) {
			this.endForRelayBacklog()
			return false
		}
		this.pendingRelays.set(relay.message.messageId, {
			message: relay.message,
			ops: relay.operations,
			sources: relay.sources,
			sentAtMs: Date.now(),
		})
		return true
	}

	/**
	 * End a session whose client stopped acknowledging relays. Its unacknowledged and
	 * held relays go to the server's orphan buffer, which re-relays them on reconnect.
	 * That buffer keeps the newest 5000 operations per node for 5 minutes on this
	 * instance only, so a legacy (non-watermark) client can still miss relays.
	 */
	private endForRelayBacklog(): void {
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.relay_backlog',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
		})
		this.close('relay backlog')
	}

	/**
	 * Retransmit relay batches this client has not acknowledged within `staleMs`.
	 * Called on a periodic tick by the server (and directly by tests). Redelivering an
	 * already-applied op is harmless: the client dedups by content-addressed id.
	 *
	 * For a delivery-watermark client it re-sends an outstanding (sent, unacknowledged)
	 * delivery from the acknowledged position, under the same backed-off window as the
	 * retransmit timer; `staleMs` 0 re-sends at once (a deterministic trigger for tests).
	 */
	retransmitPendingRelays(staleMs = 0): void {
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		if (this.refuseIfAccessUnenforceable()) return
		if (this.clientDeliveryWatermark !== null) {
			if (this.lastSentDeliverySeq > this.lastAckedDeliverySeq) {
				this.pushDeliveryStreamIfSupported(staleMs, { serverFrontier: this.lastSentDeliverySeq })
			}
			return
		}
		this.releaseHeldRelays()
		if (this.isClosed() || this.pendingRelays.size === 0) return
		const cutoff = Date.now() - staleMs
		for (const { message, sentAtMs } of this.pendingRelays.values()) {
			if (sentAtMs <= cutoff) {
				this.sendToClient(message)
			}
		}
	}

	/**
	 * Wake the durable delivery stream for clients that negotiated delivery
	 * watermarks: for operations appended by another server/store instance (sent from
	 * the send cursor), and for a delivery that went unacknowledged (re-sent from the
	 * acknowledged position once it made no progress for `staleMs`, backed off while it
	 * stays stuck). `staleMs` 0 re-sends at once.
	 *
	 * @param staleMs - Base stale window before an unacknowledged delivery is re-sent
	 * @param options - `serverFrontier`: the store's max delivery sequence, when known;
	 *   `trackStall`: emit `sync:delivery-stalled` after repeated re-sends
	 */
	pushDeliveryStreamIfSupported(
		staleMs = 0,
		options: { trackStall?: boolean; serverFrontier?: number } = {},
	): void {
		if (this.refuseIfAccessUnenforceable()) return
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		if (this.clientDeliveryWatermark === null) return
		const frontier = options.serverFrontier
		if (frontier !== undefined && frontier <= this.lastAckedDeliverySeq) {
			// Everything is acknowledged: nothing to send or re-send.
			this.deliveryRewinds = 0
			return
		}
		if (frontier !== undefined && frontier > this.lastSentDeliverySeq) {
			// New operations (possibly committed through another instance): send them.
			this.pushDeliveryStream('continue')
			return
		}
		if (this.lastSentDeliverySeq <= this.lastAckedDeliverySeq) {
			// Nothing outstanding. Without a known frontier, look for anything new.
			if (frontier === undefined) this.pushDeliveryStream('continue')
			return
		}
		// Everything is sent but not all acknowledged. The retransmit timer normally
		// handles this; the poll is a safety net with the same rule: re-send from the
		// acknowledged position only once the delivery made no progress for the window
		// (backed off while it stays stuck), so a client that cannot apply (or a
		// half-open socket) is not re-sent its backlog forever (LMS #12).
		if (this.transportBufferedAmount() > 0) return // still draining what was sent
		const window =
			staleMs <= 0
				? 0
				: Math.max(
						this.retransmitWindowMs(),
						Math.min(
							staleMs * 2 ** Math.min(this.deliveryRewinds, 16),
							MAX_DELIVERY_RETRANSMIT_BACKOFF_MS,
						),
					)
		if (Date.now() - this.lastDeliveryProgressAtMs < window) return
		if (staleMs > 0 && !this.outstandingArrived()) return
		this.rewindDelivery(options.trackStall === true)
	}

	/** Book-keeping for one sent delivery batch ending at `max`. */
	private recordDeliverySent(max: number): void {
		const now = Date.now()
		if (max <= this.lastAckedDeliverySeq) return
		if (this.lastSentDeliverySeq <= this.lastAckedDeliverySeq) {
			// A new outstanding delivery: its retransmit window starts now.
			this.lastDeliveryProgressAtMs = now
		}
		const resent = max <= this.highestSentDeliverySeq
		if (max > this.lastSentDeliverySeq) this.lastSentDeliverySeq = max
		if (max > this.highestSentDeliverySeq) this.highestSentDeliverySeq = max
		const { bytes } = this.lastDeliveryBatch
		this.unackedBatches.push({ ...this.lastDeliveryBatch, max, resent })
		this.unackedDeliveryBytes += bytes
		if (this.unackedBatches.length > MAX_TRACKED_UNACKED_BATCHES) {
			this.unackedDeliveryBytes -= this.unackedBatches.shift()?.bytes ?? 0
		}
		this.armRetransmitTimer()
	}

	/**
	 * A delivery acknowledgment: advance the confirmed watermark (a retransmission
	 * rewinds to it), take a round-trip sample, and reset the backoff. The watermark
	 * never passes what was sent: a client cannot acknowledge what it never received.
	 */
	private noteDeliveryAcked(deliverySequence: number): void {
		// Any delivery ack after the handshake (even of an empty stream, at 0) means the
		// client applied a batch chained from 0: a forced full resync is done for it.
		if (this.confirmFullResync) {
			this.confirmFullResync()
			this.confirmFullResync = null
		}
		const acked = Math.min(deliverySequence, this.highestSentDeliverySeq)
		if (acked <= this.lastAckedDeliverySeq) return
		const now = Date.now()
		this.lastAckedDeliverySeq = acked
		this.lastDeliveryProgressAtMs = now
		if (this.withheldServed.size > 0) this.clearServedWithheld(acked)
		this.deliveryRewinds = 0
		// An ack of a batch sent before a rewind: the re-send skips what it covers.
		if (this.lastSentDeliverySeq < acked) this.lastSentDeliverySeq = acked
		this.receipt = null
		let sample: number | null = null
		let storedBytes = 0
		let lineFreeAtMs = this.lastBatchStoredAtMs
		while (this.unackedBatches.length > 0) {
			const first = this.unackedBatches[0]
			if (!first || first.max > acked) break
			this.unackedBatches.shift()
			this.unackedDeliveryBytes -= first.bytes
			sample = first.resent ? null : now - first.sentAtMs
			if (first.resent) continue
			if (storedBytes === 0) lineFreeAtMs = Math.max(lineFreeAtMs, first.sentAtMs)
			storedBytes += first.bytes
		}
		const late = this.resentBatch
		if (late !== null && late.max <= acked) {
			this.resentBatch = null
			this.pace.storedLate(late.bytes, now - Math.max(late.sentAtMs, this.lastBatchStoredAtMs))
		}
		this.lastBatchStoredAtMs = now
		this.pace.stored(storedBytes, now - lineFreeAtMs)
		if (sample !== null) this.recordRoundTrip(sample)
		this.armRetransmitTimer()
	}

	/** Fold one round-trip sample into the retransmit timeout (RFC 6298). */
	private recordRoundTrip(sampleMs: number): void {
		const sample = Math.max(0, sampleMs)
		if (this.smoothedRttMs === null) {
			this.smoothedRttMs = sample
			this.rttVarianceMs = sample / 2
		} else {
			this.rttVarianceMs = 0.75 * this.rttVarianceMs + 0.25 * Math.abs(this.smoothedRttMs - sample)
			this.smoothedRttMs = 0.875 * this.smoothedRttMs + 0.125 * sample
		}
		this.retransmitTimeoutMs = Math.min(
			MAX_DELIVERY_RTO_MS,
			Math.max(MIN_DELIVERY_RTO_MS, this.smoothedRttMs + 4 * this.rttVarianceMs),
		)
	}

	/**
	 * The current retransmit window: the timeout, which each re-send doubled (up to
	 * five minutes) and which only a fresh round-trip sample brings back down.
	 */
	private retransmitWindowMs(): number {
		return Math.min(
			// The client has it all and is storing it: that is given time.
			this.receipt?.arrived && this.transport.whenReceived
				? Math.max(PAGE_RESEND_MS, this.retransmitTimeoutMs)
				: this.retransmitTimeoutMs,
			MAX_DELIVERY_RETRANSMIT_BACKOFF_MS,
		)
	}

	/**
	 * Whether the outstanding delivery reached the client, as far as the transport can tell. Only
	 * then does a missing acknowledgment mean that something was lost: on a slow line it may be on
	 * its way for a long time, in buffers nobody here can see, and sending it again would take the
	 * line from it. The wait for the acknowledgment starts over when it arrived.
	 */
	private outstandingArrived(): boolean {
		if (!this.transport.whenReceived) return true
		if (this.receipt === null) {
			const receipt = { arrived: false, askedAtMs: Date.now() }
			this.receipt = receipt
			const asked = this.transport.whenReceived(() => {
				receipt.arrived = true
				if (this.receipt !== receipt) return
				this.lastDeliveryProgressAtMs = Date.now()
				this.armRetransmitTimer()
			})
			if (!asked) receipt.arrived = true
		}
		return this.receipt.arrived || Date.now() - this.receipt.askedAtMs > RECEIPT_OVERDUE_MS
	}

	/** Given to the pace of the device, which outlives this session: see {@link LinePace.end}. */
	private readonly judgeLine = (): void => this.noteLineCut()

	/** The line went down: what it did not carry is more than it can. */
	private noteLineCut(): void {
		const lost = this.pageInFlight?.sent ?? this.unackedBatches[0]
		if (!lost || this.lineCutNoted) return
		this.lineCutNoted = true
		const ms = Date.now() - Math.max(lost.sentAtMs, this.lastBatchStoredAtMs)
		this.pace.cutOff(lost.bytes, ms)
		// Nothing smaller can be sent: this record keeps the device from getting any further.
		// (A few bytes that got no answer say that the line was dead, not that they were too many.)
		if (lost.only === null || lost.bytes < TELLING_BYTES || ms < this.pace.hopelessMs) return
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.record_too_large_for_line',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			details: { ...lost.only, bytes: lost.bytes, waitedMs: ms },
		})
	}

	/**
	 * (Re)arm the retransmit timer for the outstanding delivery: it fires once no
	 * acknowledgment progress was made for the retransmit window.
	 */
	private armRetransmitTimer(): void {
		if (this.retransmitTimer !== null) {
			clearTimeout(this.retransmitTimer)
			this.retransmitTimer = null
		}
		if (this.state === 'closed' || this.lastSentDeliverySeq <= this.lastAckedDeliverySeq) return
		const due = this.lastDeliveryProgressAtMs + this.retransmitWindowMs() - Date.now()
		this.retransmitTimer = setTimeout(
			() => {
				this.retransmitTimer = null
				this.onRetransmitTimeout()
			},
			Math.max(0, due),
		)
		;(this.retransmitTimer as { unref?: () => void }).unref?.()
	}

	/**
	 * No acknowledgment progress for the retransmit window: re-send from the
	 * acknowledged position (the batch was dropped, or the client could not apply it),
	 * unless the socket is still draining what was sent.
	 */
	private onRetransmitTimeout(): void {
		if (this.state !== 'streaming' || !this.transport.isConnected()) return
		if (this.lastSentDeliverySeq <= this.lastAckedDeliverySeq) return
		if (Date.now() - this.lastDeliveryProgressAtMs < this.retransmitWindowMs()) {
			this.armRetransmitTimer()
			return
		}
		if (this.transportBufferedAmount() > 0) {
			// Still writing to a slow link: that is not a loss. Look again later.
			this.lastDeliveryProgressAtMs = Date.now()
			this.armRetransmitTimer()
			return
		}
		if (!this.outstandingArrived()) {
			this.lastDeliveryProgressAtMs = Date.now()
			this.armRetransmitTimer()
			return
		}
		this.rewindDelivery(true)
	}

	/** Forget the sent batches (a retransmission or a reset): nothing is outstanding by count. */
	private clearUnackedBatches(): void {
		this.resentBatch ??= this.unackedBatches[0] ?? null
		this.unackedBatches.length = 0
		this.unackedDeliveryBytes = 0
		this.receipt = null
	}

	/** Re-send the outstanding delivery from the acknowledged position. */
	private rewindDelivery(trackStall: boolean): void {
		this.deliveryRewinds += 1
		this.deliveryRewindRequested = true
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.delivery_rewind',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			details: {
				acknowledged: this.lastAckedDeliverySeq,
				lastSent: this.lastSentDeliverySeq,
				repeatCount: this.deliveryRewinds,
				unackedBytes: this.unackedDeliveryBytes,
				windowMs: this.retransmitWindowMs(),
			},
		})
		// Exponential backoff that survives acknowledgment progress until a fresh
		// round-trip sample (RFC 6298 5.5-5.7): acks of re-sent batches give no sample.
		this.retransmitTimeoutMs = Math.min(
			this.retransmitTimeoutMs * 2,
			MAX_DELIVERY_RETRANSMIT_BACKOFF_MS,
		)
		if (trackStall && this.deliveryRewinds >= 3) {
			this.emitter?.emit({
				type: 'sync:delivery-stalled',
				sessionId: this.sessionId,
				watermark: this.lastAckedDeliverySeq,
				outstandingMaxDeliverySequence: this.lastSentDeliverySeq,
				repeatCount: this.deliveryRewinds,
				reason: 'unacknowledged-delivery',
			})
		}
		this.pushDeliveryStream('rewind')
	}

	/** Bytes queued on the transport and not yet written to the network (0 if unknown). */
	private transportBufferedAmount(): number {
		const amount = this.transport.bufferedAmount?.()
		return typeof amount === 'number' && Number.isFinite(amount) ? amount : 0
	}

	/**
	 * Wait until the transport's queued bytes drop to the high-water mark (SRV-5
	 * backpressure), so a slow client never makes the server buffer the whole stream
	 * in socket memory, and until enough of what was sent is acknowledged, so a client that
	 * freezes costs at most one bounded retransmission. On a slow line that bound is two batches,
	 * so that what is urgent (a loss of access) does not queue behind minutes of history.
	 * Resolves early when the session closes.
	 *
	 * @throws DeliveryStreamInterrupted when paused at the bound with a retransmission waiting
	 */
	private async waitForSendWindow(): Promise<void> {
		const overBound = (): boolean =>
			this.deliveryMaxUnackedBytes > 0 &&
			this.unackedDeliveryBytes >
				(this.pace.full
					? this.deliveryMaxUnackedBytes
					: Math.min(this.deliveryMaxUnackedBytes, 2 * this.pace.bytes))
		const interrupted = (): boolean => this.deliveryRewindRequested && overBound()
		while (
			this.state !== 'closed' &&
			this.transport.isConnected() &&
			!interrupted() &&
			(this.transportBufferedAmount() > this.deliveryHighWaterBytes || overBound())
		) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, DELIVERY_DRAIN_POLL_MS)
				;(timer as { unref?: () => void }).unref?.()
			})
		}
		if (interrupted()) throw new DeliveryStreamInterrupted()
	}

	/**
	 * Close this session.
	 */
	/**
	 * Hand any unacknowledged relays to the server so they survive this session and are
	 * redelivered when this client reconnects (per-node buffer), then clear them. Called
	 * from every session-teardown path (explicit close and transport close).
	 */
	private flushOrphanedRelays(): void {
		const unsent = this.pendingRelays.size > 0 || this.heldRelays.length > 0
		if (this.onOrphanedRelays && this.clientNodeId && unsent) {
			const ops: Operation[] = []
			for (const entry of this.pendingRelays.values()) {
				ops.push(...entry.ops, ...entry.sources)
			}
			for (const entry of this.heldRelays) {
				ops.push(...entry.operations, ...entry.sources)
			}
			if (ops.length > 0) {
				this.onOrphanedRelays(this.clientNodeId, ops)
			}
		}
		this.pendingRelays.clear()
		this.heldRelays.length = 0
	}

	close(reason?: string, code = 1000): void {
		if (this.state === 'closed') return
		this.noteLineCut()
		this.pace.end(this.judgeLine)
		this.state = 'closed'
		this.ended.abort()
		this.clearSessionTimers()
		this.flushOrphanedRelays()

		if (this.transport.isConnected()) {
			this.transport.close(code, reason ?? 'session closed')
		}

		this.onClose?.(this.sessionId)
	}

	/**
	 * End this session if its verified principal matches a credential revocation
	 * (AUTH-11): send a retriable `code` error so the client refreshes and
	 * re-handshakes, then close. A session still authenticating remembers the
	 * revocation and applies it as soon as its principal is known.
	 *
	 * @returns True when the session was closed by this call
	 */
	terminateIfMatches(filter: SessionRevocation, code: SessionTerminationCode): boolean {
		if (this.state === 'closed') return false
		if (!this.principal) {
			if (this.state === 'connected' && this.pendingRevocations.length < MAX_PENDING_REVOCATIONS) {
				this.pendingRevocations.push({ ...filter })
			}
			return false
		}
		if (!revocationMatches(this.principal, filter)) return false
		this.terminate(code)
		return true
	}

	/**
	 * Re-authenticate the credential that opened this session (RT-18). The session is
	 * ended with a retriable `AUTH_REVOKED` (`AUTH_EXPIRED` once past its expiry) when
	 * the provider now refuses the credential or resolves it to another principal, for
	 * example after a revocation persisted by another server instance.
	 *
	 * @returns `'terminated'` when this call ended the session, `'error'` when the
	 *   provider threw (nothing is ended; the caller retries later), else `'valid'`
	 */
	async revalidateCredential(): Promise<'valid' | 'terminated' | 'error'> {
		if (this.state === 'closed' || !this.auth || !this.principal || this.credential === null) {
			return 'valid'
		}
		const principal = this.principal
		let context: AuthContext | null
		try {
			context = await this.auth.authenticate(this.credential)
		} catch {
			return 'error'
		}
		// The session may have closed (or re-authenticated) while the provider ran.
		if (this.getState() === 'closed' || this.principal !== principal) return 'valid'
		if (context && samePrincipal(principal, context)) {
			// Same principal: the grant may still have changed (a role or team change).
			// A session whose resolved scopes differ is ended so the client reconnects and
			// is handed its new scope at handshake (RT-26).
			if (this.scopesChangedFor(context)) {
				this.terminate('SCOPE_CHANGED')
				return 'terminated'
			}
			return 'valid'
		}
		const expired = principal.expiresAt !== undefined && Date.now() >= principal.expiresAt
		this.terminate(expired ? 'AUTH_EXPIRED' : 'AUTH_REVOKED')
		return 'terminated'
	}

	/**
	 * Re-resolve this session's grant on request (`KoraSyncServer.refreshScopes`), for
	 * the user named. A streaming session whose principal is that user re-authenticates
	 * now and ends with a retriable `SCOPE_CHANGED` when its grant changed (or
	 * `AUTH_REVOKED` when the credential is no longer accepted). A session still in its
	 * handshake may have resolved its grant from membership read before the change, so
	 * it re-checks as soon as it reaches streaming; a session whose principal is not
	 * known yet does the same (the re-check is a no-op for a grant that did not change).
	 *
	 * @param userId - The user whose grant changed
	 * @returns The revalidation outcome, `'deferred'` when the check waits for the
	 *   handshake, or `'skipped'` for another user's (or a closed) session
	 */
	async refreshScopes(
		userId: string,
	): Promise<'valid' | 'terminated' | 'error' | 'deferred' | 'skipped'> {
		if (this.state === 'closed') return 'skipped'
		const principal = this.principal
		if (principal && principal.userId !== userId) return 'skipped'
		if (!principal || (this.state !== 'streaming' && this.state !== 'syncing')) {
			this.scopeRefreshPending = true
			return 'deferred'
		}
		return this.revalidateCredential()
	}

	/** Run a re-check deferred by {@link refreshScopes} once the session streams. */
	private runDeferredScopeRefresh(): void {
		if (!this.scopeRefreshPending) return
		this.scopeRefreshPending = false
		const run = this.revalidateCredential().then((outcome) => {
			if (outcome !== 'error') return
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.revalidation_failed',
				sessionId: this.sessionId,
				details: { reason: 'deferred scope refresh' },
			})
		})
		// Tracked as queued work, so `queuedWork()` (and `KoraSyncServer.whenIdle`) do not
		// report idle while a deferred re-check (slow authentication) is still running.
		this.deferredRefreshChain = this.deferredRefreshChain.then(
			() => run,
			() => run,
		)
	}

	/** Tail of the deferred scope re-checks started by {@link runDeferredScopeRefresh}. */
	private deferredRefreshChain: Promise<void> = Promise.resolve()

	/**
	 * True when `context` (a fresh authentication of this session's principal)
	 * resolves to download or upload scopes other than the ones this session holds.
	 * A grant that no longer resolves at all counts as changed.
	 */
	private scopesChangedFor(context: AuthContext): boolean {
		if (this.state !== 'streaming' && this.state !== 'syncing') return false
		const resolution = this.computeSessionScopes(context, this.handshakeScope)
		if (!resolution.ok) return true
		// Both sides are already normalized (the session holds the maps a previous
		// resolution produced), so they compare by their canonical form without being
		// normalized again: a large `$in` grant makes normalizing the main cost of a pass.
		const access = this.store.getSchema()?.access
		return (
			!sameNormalizedScopeMap(resolution.downlink, this.authContext?.downlinkScopes) ||
			!sameNormalizedScopeMap(resolution.uplink, this.authContext?.uplinkScopes) ||
			// Capability grants changed (a share revoked, a role changed on the link).
			(access !== undefined &&
				accessGrantsChangeKey(validAccessGrants(access, context.accessGrants, Date.now())) !==
					accessGrantsChangeKey(this.validGrants()))
		)
	}

	/**
	 * End this session because an admin released its node id (RT-5). Retriable: a
	 * client that still owns the node simply reconnects and claims it again.
	 */
	endForNodeRelease(): void {
		if (this.state === 'closed') return
		this.sendError(
			'NODE_RELEASED',
			'An administrator released this device node id. Reconnect to claim it again.',
			true,
		)
		this.close('node id released')
	}

	/**
	 * End this session for an operator-forced full resync (`KoraSyncServer.forceFullResync`):
	 * a retriable `RESYNC_REQUIRED`, so the client reconnects and its next handshake
	 * restarts delivery from 0.
	 */
	endForFullResync(): void {
		if (this.state === 'closed') return
		this.sendError(
			'RESYNC_REQUIRED',
			'An administrator asked this device to resync in full. Reconnect to restart the download.',
			true,
		)
		this.close('full resync required')
	}

	/**
	 * Take no further message and resolve once those already received are handled. What the
	 * client sends from now on is dropped unacknowledged, so it sends it again elsewhere.
	 */
	finishReceived(): Promise<void> {
		this.receiving = false
		return this.messageChain
	}

	/** Messages received and not handled yet, the one being handled included. */
	getQueuedMessageCount(): number {
		return this.queuedMessages
	}

	/**
	 * End this session because its server is draining (`KoraSyncServer.drain`): a retriable
	 * error, then a close with 1012, so the client keeps its changes and reconnects.
	 */
	endForDrain(code: string, message: string): void {
		if (this.state === 'closed') return
		this.sendError(code, message, true)
		this.close(message, CLOSE_CODE_SERVICE_RESTART)
	}

	private terminate(code: SessionTerminationCode): void {
		const message =
			code === 'AUTH_EXPIRED'
				? 'The credential for this sync session expired. Refresh it and reconnect.'
				: code === 'SCOPE_CHANGED'
					? 'The sync scope granted to this session changed. Reconnect to receive the new scope.'
					: 'The credential for this sync session was revoked. Refresh it and reconnect.'
		this.sendError(code, message, true)
		this.close(
			code === 'AUTH_EXPIRED'
				? 'credential expired'
				: code === 'SCOPE_CHANGED'
					? 'sync scope changed'
					: 'credential revoked',
		)
	}

	/** Clear every timer this session owns (expiry, handshake deadline, heartbeat). */
	private clearSessionTimers(): void {
		this.clearExpiryTimer()
		if (this.handshakeTimer !== null) {
			clearTimeout(this.handshakeTimer)
			this.handshakeTimer = null
		}
		if (this.appHeartbeatTimer !== null) {
			clearInterval(this.appHeartbeatTimer)
			this.appHeartbeatTimer = null
		}
		if (this.retransmitTimer !== null) {
			clearTimeout(this.retransmitTimer)
			this.retransmitTimer = null
		}
		if (this.deliveryRetryTimer !== null) {
			clearTimeout(this.deliveryRetryTimer)
			this.deliveryRetryTimer = null
		}
		if (this.tombstoneRetryTimer !== null) {
			clearTimeout(this.tombstoneRetryTimer)
			this.tombstoneRetryTimer = null
		}
		this.heldWrites.clear()
		this.tombstoneHoldSince.clear()
	}

	/**
	 * Start the application-level heartbeat for a client that advertised support for it
	 * (LMS #12): a `heartbeat` message whenever nothing else was sent for an interval,
	 * so the client can detect a dead connection it cannot see (browsers never surface
	 * WebSocket pings).
	 */
	private startAppHeartbeat(): void {
		if (this.appHeartbeatIntervalMs <= 0 || this.appHeartbeatTimer !== null) return
		const interval = this.appHeartbeatIntervalMs
		this.appHeartbeatTimer = setInterval(() => {
			if (this.state === 'closed') return
			if (Date.now() - this.lastClientSendAtMs < interval / 2) return
			this.sendToClient({ type: 'heartbeat', messageId: generateUUIDv7() })
		}, interval)
		;(this.appHeartbeatTimer as { unref?: () => void }).unref?.()
	}

	/**
	 * Arm the expiry timer from `AuthContext.expiresAt`. Returns false when the
	 * credential has already expired (the caller refuses the handshake).
	 */
	private armExpiryTimer(expiresAt: number | undefined): boolean {
		if (this.expiryTimer !== null) {
			clearTimeout(this.expiryTimer)
			this.expiryTimer = null
		}
		if (expiresAt === undefined || !Number.isFinite(expiresAt)) return true
		const remaining = expiresAt - Date.now()
		if (remaining <= 0) return false
		this.expiryTimer = setTimeout(
			() => {
				this.expiryTimer = null
				if (this.state === 'closed') return
				if (Date.now() >= expiresAt) {
					this.terminate('AUTH_EXPIRED')
				} else {
					this.armExpiryTimer(expiresAt)
				}
			},
			Math.min(remaining, MAX_TIMER_DELAY_MS),
		)
		// A pending expiry must not keep a Node process alive on its own.
		const timer = this.expiryTimer as { unref?: () => void }
		timer.unref?.()
		return true
	}

	/**
	 * Arm a timer for the earliest expiry among this session's capability grants: a
	 * grant that expires has no operation in the log to re-scope at, so the session ends
	 * then (independently of the delivery poll) and the device is re-scoped in full.
	 */
	private armGrantExpiry(): void {
		if (this.grantExpiryTimer !== null) {
			clearTimeout(this.grantExpiryTimer)
			this.grantExpiryTimer = null
		}
		let earliest = Number.POSITIVE_INFINITY
		for (const interval of this.grantedIntervals) {
			if (interval.expiresAt !== null && interval.expiresAt < earliest)
				earliest = interval.expiresAt
		}
		if (!Number.isFinite(earliest)) return
		const fire = (): void => {
			this.grantExpiryTimer = null
			if (this.state === 'closed') return
			if (Date.now() >= earliest) this.terminate('SCOPE_CHANGED')
			else this.armGrantExpiry()
		}
		this.grantExpiryTimer = setTimeout(
			fire,
			Math.max(0, Math.min(earliest - Date.now(), MAX_TIMER_DELAY_MS)),
		)
		const timer = this.grantExpiryTimer as { unref?: () => void }
		timer.unref?.()
	}

	private clearExpiryTimer(): void {
		if (this.grantExpiryTimer !== null) {
			clearTimeout(this.grantExpiryTimer)
			this.grantExpiryTimer = null
		}
		if (this.expiryTimer !== null) {
			clearTimeout(this.expiryTimer)
			this.expiryTimer = null
		}
	}

	// --- Getters ---

	getState(): SessionState {
		return this.state
	}

	/** Whether the session closed (it can close in the middle of a method). */
	private isClosed(): boolean {
		return this.getState() === 'closed'
	}

	getSessionId(): string {
		return this.sessionId
	}

	/** The position this client has confirmed applying, or null when it doesn't report one. */
	getConfirmedDeliveryPosition(): number | null {
		return this.clientDeliveryWatermark === null && this.lastAckedDeliverySeq === 0
			? null
			: this.lastAckedDeliverySeq
	}

	/** The device's latest status, waiting for its write; and when one was last written. */
	private pendingDeviceStatus: DeviceStatusMessage | null = null
	private deviceStatusWrittenAt = 0
	private deviceStatusTimer: ReturnType<typeof setTimeout> | null = null

	/**
	 * Records what the device reported about its own sync, for operators. At most one write
	 * every {@link DEVICE_STATUS_MIN_INTERVAL_MS} per session, keeping the latest, so a device
	 * sending too often costs nothing; a failure is logged and never affects sync.
	 */
	private noteDeviceStatus(message: DeviceStatusMessage): void {
		if (!this.store.recordDeviceHealth) return
		this.pendingDeviceStatus = message
		if (this.deviceStatusTimer) return
		const wait = Math.max(
			0,
			this.deviceStatusWrittenAt + DEVICE_STATUS_MIN_INTERVAL_MS - Date.now(),
		)
		this.deviceStatusTimer = setTimeout(() => {
			this.deviceStatusTimer = null
			void this.writeDeviceStatus()
		}, wait)
		this.deviceStatusTimer.unref?.()
	}

	private async writeDeviceStatus(): Promise<void> {
		const status = this.pendingDeviceStatus
		const nodeId = this.getClientNodeId()
		this.pendingDeviceStatus = null
		if (!status || !nodeId || !this.store.recordDeviceHealth) return
		this.deviceStatusWrittenAt = Date.now()
		try {
			await this.store.recordDeviceHealth({
				nodeId,
				reportedAt: this.deviceStatusWrittenAt,
				applyBlocked: status.applyBlocked,
				blockedCode: status.applyBlocked ? (status.blockedCode ?? null) : null,
				quarantined: status.quarantined,
				pendingOperations: status.pendingOperations,
				heldOperations: status.heldOperations,
				storageDegraded: status.localDurability === 'degraded',
			})
		} catch (error) {
			this.emitter?.emit({
				type: 'store:persistence-error',
				dbName: '',
				message: `Recording a device's sync status failed: ${error instanceof Error ? error.message : String(error)}`,
				code: 'DEVICE_STATUS_WRITE_FAILED',
			})
		}
	}

	getClientNodeId(): string | null {
		return this.clientNodeId
	}

	getAuthContext(): AuthContext | null {
		return this.authContext
	}

	/**
	 * The principal the auth provider verified at handshake, or null before (or
	 * without) authentication. Unlike {@link getAuthContext}, never a context
	 * synthesized for an unauthenticated session.
	 */
	getPrincipal(): AuthContext | null {
		return this.principal
	}

	isStreaming(): boolean {
		// Blob requests and forwards treat a session whose access rules are not in force as
		// gone (it is closed here).
		return this.state === 'streaming' && !this.refuseIfAccessUnenforceable()
	}

	/**
	 * Ingest refusals that happen before any store work (RT-6): operations refused by
	 * the per-minute rate limiter and batches refused for exceeding the per-batch cap.
	 */
	getIngestLimitCounts(): {
		rateLimitedOperations: number
		rejectedBatches: number
		rateLimitedBlobRequests: number
	} {
		return {
			rateLimitedOperations: this.rateLimitedOperations,
			rejectedBatches: this.rejectedBatches,
			rateLimitedBlobRequests: this.rateLimitedBlobRequests,
		}
	}

	/**
	 * True when the client did not advertise the `sequenceReservation` capability
	 * (RT-37): a legacy client (Kora <= beta.12) that may give two operations one
	 * sequence number. Such a pair is stored and delivered, never refused with
	 * SEQUENCE_CONFLICT. Meaningful once the handshake was accepted.
	 */
	isLegacySequenceClient(): boolean {
		return !this.sequenceReservation
	}

	/** Legacy duplicate (node, sequence) pairs this session stored (RT-37). */
	getLegacySequencePairCount(): number {
		return this.legacySequencePairs
	}

	/**
	 * True when a stored record is inside this session's download scope, so a side
	 * channel (for example a Yjs doc update) about it may be delivered here. A record
	 * not stored yet is judged by its id alone.
	 */
	canReceiveRecord(
		collection: string,
		recordId: string,
		storedRecord: Record<string, unknown> | null,
	): boolean {
		if (this.state !== 'streaming') return false
		// Side channels (Yjs, presence) must not reach a session whose rules are not in force.
		if (this.refuseIfAccessUnenforceable()) return false
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		return recordMatchesScopes(collection, { ...(storedRecord ?? {}), id: recordId }, scopes)
	}

	/** This session's download scope, or undefined when it is unscoped. */
	getDownlinkScopes(): ScopeMap | undefined {
		return this.authContext?.downlinkScopes ?? this.authContext?.scopes
	}

	/**
	 * A stable key for this session's download scope: sessions with the same key see
	 * exactly the same data. Unscoped sessions share the key `"*"`. Cached per scope
	 * map, since a large `$in` grant makes the key costly and the relays read it often.
	 */
	getScopePartitionKey(): string {
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		if (!scopes) return '*'
		if (this.scopePartitionKeyCache?.scopes !== scopes) {
			this.scopePartitionKeyCache = {
				scopes,
				key: stableStringify(
					normalizeScopeMap(
						scopes,
						this.accessGrant !== null
							? Math.max(this.maxScopePredicateValues, MAX_ACCESS_GRANT_VALUES)
							: this.maxScopePredicateValues,
					),
				),
			}
		}
		return this.scopePartitionKeyCache.key
	}

	/**
	 * Partition for presence without a cursor (a "who is online" state that names no
	 * record): only sessions with the same key see each other's. Signed-in sessions
	 * use their download scope key; every anonymous session is its own partition,
	 * because sessions holding the same anonymous grant are unrelated people.
	 */
	getPresencePartitionKey(): string {
		const key = this.getScopePartitionKey()
		return this.principal?.anonymous === true ? `anonymous:${this.sessionId}|${key}` : key
	}

	/**
	 * Get the transport for this session.
	 * Used by the awareness relay to send messages to this client.
	 */
	getTransport(): ServerTransport {
		return this.transport
	}

	/**
	 * The tails of this session's work queues (received messages, relays, delivery
	 * pushes, deferred scope re-checks). Each resolves once everything queued on it so far has run; a queue that
	 * receives more work gets a new tail, so comparing two readings tells whether work
	 * was queued in between.
	 *
	 * @internal A deterministic barrier for tests (see `KoraSyncServer.whenIdle`); not a
	 * public API.
	 */
	queuedWork(): readonly Promise<void>[] {
		return [this.messageChain, this.relayChain, this.deliveryPushChain, this.deferredRefreshChain]
	}

	// --- Private protocol handlers ---

	private messageChain: Promise<void> = Promise.resolve()

	/** Send to the client when the transport is still connected; no-op otherwise. */
	private sendToClient(message: SyncMessage): boolean {
		if (!this.transport.isConnected()) {
			return false
		}
		// Every message to the client passes here, so access rules that appear under the
		// session (installed while it awaited a read for a relay, a delta or a stream)
		// stop it before anything is sent unchecked. Errors pass: the refusal is one.
		if (message.type !== 'error' && this.refuseIfAccessUnenforceable()) return false
		try {
			this.transport.send(message)
			this.lastClientSendAtMs = Date.now()
			return true
		} catch {
			return false
		}
	}

	private enqueueMessage(message: SyncMessage, frameBytes: number): void {
		if (this.state === 'closed' || !this.receiving) return
		// Messages are handled one at a time, so a peer that sends faster than they are handled
		// (while its sign-in is pending, or behind a large batch) would hold the server's memory
		// with parsed frames. Before a handshake is accepted only a handful may wait.
		const accepted = this.state === 'syncing' || this.state === 'streaming'
		const messageLimit = accepted ? this.maxQueuedMessages : PRE_HANDSHAKE_QUEUED_MESSAGES
		if (
			this.queuedMessages + 1 > messageLimit ||
			this.queuedBytes + frameBytes > this.maxQueuedBytes
		) {
			this.sendError(
				'INBOUND_QUEUE_FULL',
				`More than ${String(messageLimit)} messages (or ${String(this.maxQueuedBytes)} bytes) were waiting to be handled. Reconnect and send at the pace of the server's acknowledgments.`,
				true,
			)
			this.close('inbound queue full')
			return
		}
		this.queuedMessages += 1
		this.queuedBytes += frameBytes
		if (message.type === 'handshake' && !this.handshakeReceived) {
			// The deadline covers the handshake's arrival, not its (possibly slow) auth.
			this.handshakeReceived = true
			if (this.handshakeTimer !== null) {
				clearTimeout(this.handshakeTimer)
				this.handshakeTimer = null
			}
		}
		this.messageChain = this.messageChain
			.then(() => this.handleMessageAsync(message))
			.catch((error) => this.handleMessageFailure(error))
			.finally(() => {
				this.queuedMessages -= 1
				this.queuedBytes -= frameBytes
			})
	}

	private async handleMessageAsync(message: SyncMessage): Promise<void> {
		if (this.state === 'closed') return
		if (this.refuseIfAccessUnenforceable()) return
		// Nothing but a handshake is accepted until a handshake has been accepted (and,
		// with auth configured, authenticated). Operations, acknowledgments and every
		// side channel from a session that skipped it are refused and the connection is
		// closed, so an unauthenticated peer can neither write nor reach other sessions.
		if (message.type !== 'handshake' && this.state !== 'syncing' && this.state !== 'streaming') {
			this.sendError(
				'HANDSHAKE_REQUIRED',
				`Received "${message.type}" before a successful handshake. Send a handshake first.`,
				false,
			)
			this.close('handshake required')
			return
		}
		switch (message.type) {
			case 'handshake':
				await this.handleHandshake(message)
				break
			case 'operation-batch':
				await this.handleOperationBatch(message)
				break
			case 'acknowledgment': {
				this.pendingRelays.delete(message.acknowledgedMessageId)
				// A retraction held behind an acknowledged relay may go out now.
				if (!this.isClosed()) this.releaseHeldRelays()
				if (typeof message.nodeToken === 'string') {
					await this.confirmNodeClaim(message.nodeToken)
				}
				if (this.historyEpoch !== null && message.historyEpoch === this.historyEpoch) {
					this.historyState = 'followed'
				}
				if (
					this.lastNarrowing?.messageId === message.acknowledgedMessageId &&
					Number.isSafeInteger(message.ownSequence)
				) {
					this.lastNarrowing.ownSequence = message.ownSequence ?? null
				}
				if (this.pageMessageIds.has(message.acknowledgedMessageId)) {
					if (this.pageInFlight?.messageId === message.acknowledgedMessageId) {
						this.pageInFlight.acked()
					}
					break
				}
				if (this.owedKey?.sentWith.has(message.acknowledgedMessageId)) this.owedKey = null
				const ackedDelivery = deliveryWatermarkField(message.deliverySequence)
				const retracted = this.ownRetractions.get(message.acknowledgedMessageId)
				// It speaks of the stream only when the client is past the place it was sent at.
				if (retracted?.(ackedDelivery)) break
				if (ackedDelivery !== null) {
					// Advance the confirmed watermark (a retransmission rewinds to it). It never
					// passes the send cursor: a client cannot acknowledge what was not sent. A
					// value that is not a count is ignored (a string would make it NaN and
					// clear every unacknowledged batch).
					this.noteDeliveryAcked(ackedDelivery)
				}
				break
			}
			case 'history-offer':
				await this.answerHistoryOffer(message)
				break
			case 'history-answer':
				// Server -> client only.
				break
			case 'error':
			case 'heartbeat':
				// A client liveness probe needs no answer: receiving it is the point.
				break
			case 'device-status':
				this.noteDeviceStatus(message)
				break
			case 'awareness-update':
				await this.handleAwarenessUpdate(message)
				break
			case 'yjs-doc-update':
				await this.handleYjsDocUpdate(message)
				break
			case 'blob-chunk-request':
				// Every request costs access checks and possibly a central-store read, so it
				// is rate-limited (RT-17), on its own budget: a large blob is one request per
				// chunk and must not starve (or be starved by) operation sync (RT-24). Over
				// budget the answer is a retriable "throttled", never "not held", so the
				// client backs off and retries instead of failing the transfer.
				if (!this.blobRateLimiter.allow(1)) {
					this.rateLimitedBlobRequests += 1
					this.sendToClient({
						type: 'blob-chunk-response',
						messageId: `blob-resp-${message.requestId}`,
						requestId: message.requestId,
						bytes: null,
						throttled: true,
						retryAfterMs: this.blobRateLimiter.retryAfterMs(),
					})
					break
				}
				this.onBlobChunkRequest?.(this.sessionId, message)
				break
			case 'blob-chunk-response':
				this.onBlobChunkResponse?.(this.sessionId, message)
				break
			case 'blob-chunk-push':
				await this.handleBlobChunkPush(message)
				break
			case 'encryption-key-request':
			case 'encryption-key-put':
				await this.handleEncryptionKeyMessage(message)
				break
			case 'encryption-key-response':
				// Server -> client only.
				break
		}
	}

	/**
	 * The owner of this session's encryption key records (ENC-1), or null when it may
	 * hold none: the authenticated user, or on a server without auth the one shared
	 * anonymous owner. An anonymous principal of a mixed provider has no stable
	 * identity, so it holds no keys.
	 */
	getEncryptionKeyOwner(): string | null {
		if (this.state !== 'syncing' && this.state !== 'streaming') return null
		if (!this.auth || this.auth instanceof NoAuthProvider) return ANONYMOUS_KEY_OWNER
		if (!this.principal || this.principal.anonymous === true) return null
		return userKeyOwner(this.principal.userId)
	}

	/** Push a key record another session of the same owner wrote (rotation, new passphrase). */
	pushEncryptionKeyRecord(keyring: string, record: WrappedKeyRecord): void {
		if (this.state !== 'syncing' && this.state !== 'streaming') return
		this.sendToClient({
			type: 'encryption-key-response',
			messageId: generateUUIDv7(),
			keyring,
			status: 'ok',
			record,
		})
	}

	private async handleEncryptionKeyMessage(
		message: EncryptionKeyRequestMessage | EncryptionKeyPutMessage,
	): Promise<void> {
		const refuse = (status: 'unsupported' | 'throttled', text: string): void => {
			this.sendToClient({
				type: 'encryption-key-response',
				messageId: generateUUIDv7(),
				requestId: message.requestId,
				keyring: message.keyring,
				status,
				record: null,
				message: text,
			})
		}
		if (!this.encryptionKeys) {
			refuse('unsupported', 'This sync server does not serve encryption keys.')
			return
		}
		if (!this.keyRateLimiter.allow(1)) {
			refuse('throttled', 'Too many encryption key requests; retry later.')
			return
		}
		const owner = this.getEncryptionKeyOwner()
		const outcome = await this.encryptionKeys.handle(owner, message)
		if (this.state === 'closed') return
		this.sendToClient(outcome.response)
		if (outcome.written && owner !== null) {
			this.onEncryptionKeyWritten?.(this.sessionId, owner, message.keyring, outcome.written)
		}
	}

	/**
	 * Persist a client-uploaded blob chunk (or manifest) centrally. The bytes are
	 * verified to hash to the declared hash before storing, so a corrupt or
	 * mislabeled upload is rejected rather than served later as trusted content.
	 */
	private async handleBlobChunkPush(message: BlobChunkPushMessage): Promise<void> {
		// Without central persistence a push is still accepted as proof of possession
		// (RT-23): the bytes are verified and the pusher recorded as an owner, then
		// dropped. Without either, there is nothing to do with the bytes.
		if (!this.persistBlobChunk && !this.blobAccess) {
			return
		}
		const bytes = decodeBlobChunkBytes(message.bytes)
		// Bound what one session can make the server persist: a per-chunk size cap and a
		// per-session byte quota, so a client cannot fill the operator's disk.
		if (bytes.byteLength > this.maxBlobChunkBytes) {
			this.sendError(
				'BLOB_CHUNK_TOO_LARGE',
				`Blob chunk ${message.hash} is ${String(bytes.byteLength)} bytes; the limit is ${String(this.maxBlobChunkBytes)}.`,
				false,
			)
			return
		}
		if (this.blobBytesPushed + bytes.byteLength > this.maxBlobBytesPerSession) {
			this.sendError(
				'BLOB_QUOTA_EXCEEDED',
				`This session exceeded its blob upload quota of ${String(this.maxBlobBytesPerSession)} bytes.`,
				false,
			)
			return
		}
		const actual = await hashBlob(bytes)
		if (actual !== message.hash) {
			// Reject a mismatched upload rather than persisting untrusted bytes.
			return
		}
		const owner = this.getBlobOwnerKey()
		const scopes = this.referenceScopes()
		// A manifest may only list chunks the pusher may reference itself (RT-11), so a
		// crafted manifest cannot make another tenant's chunk reachable.
		if (
			this.blobAccess &&
			scopes !== undefined &&
			!(await this.blobAccess.authorizeManifestPush(bytes, scopes, owner))
		) {
			this.sendError(
				'BLOB_REFERENCE_FORBIDDEN',
				`Blob manifest ${message.hash} lists content this session cannot read and has not uploaded.`,
				false,
			)
			return
		}
		this.blobBytesPushed += bytes.byteLength
		if (this.persistBlobChunk) {
			await this.persistBlobChunk(message.hash, bytes)
		}
		// Pushing the bytes proves possession: the session may reference this hash.
		await this.blobAccess?.recordPush(message.hash, bytes, owner)
	}

	/**
	 * Claim (or re-claim) a node id for an anonymous device (RT-12, RT-21).
	 *
	 * A device presenting a token holds the node when the claim is (or can become)
	 * `kora:anon-node:<hash(token)>`: its confirmed claim, a fresh claim, or its own
	 * provisional claim, which presenting the token confirms.
	 *
	 * A device presenting no token gets a fresh token and a PROVISIONAL claim, which it
	 * confirms by acknowledging the response with the token once saved (or by
	 * presenting it next time). Until then the claim may be re-issued to a device that
	 * again presents no token (the response was lost in transit), but only while no
	 * session is connected as that node and before the claim expires. Legacy claims
	 * (expired provisional ones, and nodes of the pre-release shared anonymous owner)
	 * are re-issued only with `allowLegacyAnonymousClaims`, with a deprecation warning.
	 */
	private async claimAnonymousNode(
		nodeId: string,
		presentedToken: string | null,
	): Promise<AnonymousClaimOutcome> {
		const store = this.store
		if (!store.claimNode) return { ok: false }
		if (presentedToken !== null) {
			const hash = await nodeTokenHash(presentedToken)
			const confirmed = `${ANONYMOUS_NODE_OWNER_PREFIX}${hash}`
			const base = { deviceKey: confirmed, issuedToken: null, pending: null }
			if (await store.claimNode(nodeId, confirmed)) return { ok: true, owner: confirmed, ...base }
			const current = (await store.getNodeClaimOwner?.(nodeId)) ?? null
			const pending = parsePendingOwner(current)
			if (
				current !== null &&
				pending?.tokenHash === hash &&
				(await store.replaceNodeClaim?.(nodeId, current, confirmed)) === true
			) {
				return { ok: true, owner: confirmed, ...base }
			}
			return { ok: false }
		}

		const token = generateNodeToken()
		const hash = await nodeTokenHash(token)
		const confirmedOwner = `${ANONYMOUS_NODE_OWNER_PREFIX}${hash}`
		const owner = pendingOwner(hash, Date.now() + this.anonymousClaimTtlMs)
		const issued = {
			ok: true as const,
			owner,
			deviceKey: confirmedOwner,
			issuedToken: token,
			pending: { owner, token, confirmedOwner },
		}
		if (await store.claimNode(nodeId, owner)) return issued
		if (!store.getNodeClaimOwner || !store.replaceNodeClaim) return { ok: false }
		const current = await store.getNodeClaimOwner(nodeId)
		if (current === null) {
			// History with no claim row: written before node claims existed (a database a
			// beta.12 or older server wrote; RT-91). Such an anonymous device is a legacy
			// anonymous claim exactly like the shared `kora:anonymous` owner below: adopted
			// only with allowLegacyAnonymousClaims, provisionally, with a token for clients
			// that can keep one. The release and the claim are separate steps, so of two
			// concurrent claimants one wins and the other is refused (and rotates).
			if (!this.allowLegacyAnonymousClaims) return { ok: false }
			if (this.isNodeLive?.(nodeId, this.sessionId) === true) return { ok: false }
			if (store.claimUnownedNode) {
				// One atomic step: no window in which the node is released and another
				// principal's handshake could take it.
				if (!(await store.claimUnownedNode(nodeId, owner))) return { ok: false }
			} else {
				if (!store.releaseNodeClaim) return { ok: false }
				if (!(await store.releaseNodeClaim(nodeId))) return { ok: false }
				if (!(await store.claimNode(nodeId, owner))) return { ok: false }
			}
			this.warnLegacyAnonymousClaim(nodeId)
			return issued
		}
		const pending = parsePendingOwner(current)
		let legacy = false
		if (pending) {
			// Never take a provisional claim away from a device that is connected now.
			if (this.isNodeLive?.(nodeId, this.sessionId) === true) return { ok: false }
			if (pending.expiresAtMs <= Date.now()) {
				if (!this.allowLegacyAnonymousClaims) return { ok: false }
				legacy = true
			}
		} else if (current === ANONYMOUS_NODE_OWNER) {
			if (!this.allowLegacyAnonymousClaims) return { ok: false }
			legacy = true
		} else {
			return { ok: false }
		}
		if (!(await store.replaceNodeClaim(nodeId, current, owner))) return { ok: false }
		if (legacy) this.warnLegacyAnonymousClaim(nodeId)
		return issued
	}

	/**
	 * Automatic device handover after an upgrade from beta.12 (F1). A node with
	 * history but no owner (written before node claims existed) or released by an
	 * admin is claimed for the signed-in user when the node id IS the device id the
	 * auth provider verified for this credential (`metadata.deviceId`; the built-in
	 * provider takes it from the token's `dev` claim, which names a device registered
	 * to that user). `@korajs/auth` clients use that device id as their node id and
	 * cannot change it, so without this they stay refused until an operator binds the
	 * node. The claim is one atomic store step; a node another principal owns is never
	 * taken, and another user presenting the node id is still refused.
	 *
	 * The claim decides ownership from now on only. History written under the node on
	 * beta.12 may include operations another user forged (beta.12 did not verify node
	 * ids); the operation log integrity scan is the tool for auditing it.
	 */
	private async handOverDeviceNode(nodeId: string, context: AuthContext): Promise<boolean> {
		if (!this.deviceNodeHandover || context.anonymous === true) return false
		if (!this.store.claimUnownedNode) return false
		const deviceId = context.metadata?.deviceId
		if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId !== nodeId) return false
		const previousOwner = (await this.store.getNodeClaimOwner?.(nodeId)) ?? null
		if (previousOwner !== null && previousOwner !== RELEASED_NODE_OWNER) return false
		if (!(await this.store.claimUnownedNode(nodeId, context.userId))) return false
		this.logger?.log({
			timestamp: Date.now(),
			level: 'info',
			event: 'node_claim.handover',
			sessionId: this.sessionId,
			nodeId,
			details: {
				userId: context.userId,
				previousOwner: previousOwner === null ? 'none (pre-claims history)' : 'released',
				message:
					'A signed-in device took over its own node id, which had history but no owner (a database upgraded from beta.12, or a node an administrator released). The node id equals the device id the auth provider verified for this user.',
			},
		})
		return true
	}

	/**
	 * The download grant the server itself gives this session, before the client's
	 * handshake scope narrows it (F4). A client may narrow its own view, but that does
	 * not isolate tenants: another client of the same user set can ask for everything.
	 * `null` when the grant cannot be resolved here (the handshake already refused or
	 * accepted it on the full path); then nothing is judged.
	 */
	private grantWithoutHandshakeNarrowing(
		downlinkAuthScopes: ScopeMap | undefined,
		authenticated: boolean,
	): ScopeMap | undefined | null {
		let grant: ScopeMap | undefined
		try {
			grant = resolveSessionScopes(this.store.getSchema(), {
				handshakeScope: undefined,
				authScopes: downlinkAuthScopes,
				authenticated,
				onUnresolved: 'deny',
			})
		} catch {
			return null
		}
		// Access collections are granted by their rules, never by the provider: only the
		// other collections can share every user's data.
		const schema = this.store.getSchema()
		const access = schema?.access
		if (!schema || !access || this.accessGrant === null) return grant
		const others: ScopeMap = {}
		for (const name of Object.keys(schema.collections)) {
			if (Object.prototype.hasOwnProperty.call(access.collections, name)) continue
			if (grant === undefined) others[name] = {}
			else if (Object.prototype.hasOwnProperty.call(grant, name)) {
				const scope = grant[name]
				if (scope !== undefined) others[name] = scope
			}
		}
		return Object.keys(others).length > 0 ? others : null
	}

	/**
	 * Which of the handshake's `probeOperationIds` this server stores (a lookup by id).
	 * A client asks about the writes of a node its database retired (a browser shared
	 * between accounts gave each account its own node): the version vector cannot tell
	 * that database's writes under a shared node from another database's, an id can. The
	 * ids are content hashes of operations the client holds, so the answer discloses
	 * nothing it could not already read. No answer (null) for a malformed or oversized
	 * question, or a store without the batch lookup: the client then re-authors nothing.
	 */
	private async answerOperationProbe(asked: unknown): Promise<OperationProbeAnswer | null> {
		if (!Array.isArray(asked) || asked.length === 0) return null
		if (asked.length > MAX_PROBE_OPERATION_IDS || !this.store.findStoredOperations) return null
		const ids: string[] = []
		for (const id of asked) {
			if (typeof id !== 'string' || id.length === 0 || !isStorableIdentifier(id)) return null
			ids.push(id)
		}
		try {
			const stored = await this.store.findStoredOperations([...new Set(ids)])
			return { stored: ids.filter((id) => stored.has(id)) }
		} catch (error) {
			// The probe is advisory: without an answer the client re-authors nothing and asks
			// again at its next handshake. A failed lookup never fails the handshake itself.
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.operation_probe_failed',
				sessionId: this.sessionId,
				details: {
					message: error instanceof Error ? error.message : String(error),
					asked: ids.length,
				},
			})
			return null
		}
	}

	/** Whether other devices' operations are taken back right now. */
	private resupplyOpen(): boolean {
		return Date.now() < this.acceptResuppliedUntil
	}

	/**
	 * Which of the operations a client offers after a history epoch change this server lacks:
	 * neither stored nor already decided on (ignored or refused).
	 */
	private async answerHistoryOffer(offer: HistoryOfferMessage): Promise<void> {
		const answer = (missing: string[], retryAfterMs?: number): void => {
			this.sendToClient({
				type: 'history-answer',
				messageId: generateUUIDv7(),
				offerId: offer.messageId,
				missing,
				...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
			})
		}
		if (this.historyState !== 'followed') {
			this.sendError(REBASE_REQUIRED, 'Rebase onto the history of this server first.', true)
			return
		}
		if (!this.rateLimiter.allow(BATCH_LOOKUP_RATE_COST)) {
			answer([], this.rateLimiter.retryAfterMs())
			return
		}
		const offered = Object.entries(offer.offered)
			.filter(([nodeId]) => isStorableIdentifier(nodeId))
			.map(([nodeId, ids]) => [nodeId, ids.filter((id) => isStorableIdentifier(id))] as const)
		const stored = await this.store.findStoredOperations?.([
			...new Set(offered.flatMap(([, ids]) => ids)),
		])
		const missing: string[] = []
		for (const [nodeId, ids] of offered) {
			const absent = ids.filter((id) => !stored?.has(id))
			const decided =
				absent.length > 0 ? await this.store.findOperationResolutions?.(nodeId, absent) : undefined
			for (const id of absent) {
				// `stored-elsewhere` names a stored copy that is not there: lost with the rest.
				const outcome = decided?.get(id)?.outcome
				if (outcome !== undefined && outcome !== 'stored-elsewhere') continue
				if (nodeId !== this.clientNodeId) {
					if (this.ignoredResupply.has(id)) continue
					this.awaitResupply(id)
				}
				missing.push(id)
			}
		}
		if (!this.isClosed()) answer(missing)
	}

	private awaitResupply(operationId: string): void {
		if (!this.offeredResupply) return
		this.awaitedResupply.delete(operationId)
		this.awaitedResupply.add(operationId)
		if (this.awaitedResupply.size <= MAX_AWAITED_RESUPPLY) return
		for (const oldest of this.awaitedResupply) {
			this.awaitedResupply.delete(oldest)
			break
		}
	}

	/** Who holds a refused node id, as `NODE_ID_CLAIMED` reports it (F9). */
	private async nodeOwnershipOf(
		nodeId: string,
	): Promise<'other-principal' | 'unowned' | undefined> {
		if (!this.store.getNodeClaimOwner) return undefined
		const owner = await this.store.getNodeClaimOwner(nodeId)
		return owner === null || owner === RELEASED_NODE_OWNER ? 'unowned' : 'other-principal'
	}

	/** The deprecation warning for an anonymous device adopted under a legacy claim (RT-21, RT-91). */
	private warnLegacyAnonymousClaim(nodeId: string): void {
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.legacy_anonymous_claim',
			sessionId: this.sessionId,
			nodeId,
			details: {
				message:
					'An anonymous device re-claimed a node id under a legacy claim (no confirmed node token, or history from before node claims). Upgrade the client; allowLegacyAnonymousClaims will default to false in a later release, announced in its release notes.',
			},
		})
	}

	/**
	 * The device proved it saved the node token issued by this handshake: make the
	 * provisional claim permanent (RT-21). A mismatched token is ignored.
	 */
	private async confirmNodeClaim(token: string): Promise<void> {
		const pending = this.pendingNodeClaim
		if (!pending || token !== pending.token || !this.clientNodeId) return
		this.pendingNodeClaim = null
		await this.store.replaceNodeClaim?.(this.clientNodeId, pending.owner, pending.confirmedOwner)
	}

	/**
	 * The download scope references are authorized against (RT-11, RT-13), or
	 * undefined when they are not checked: without a real auth provider there is no
	 * tenant boundary to protect.
	 */
	private referenceScopes(): ScopeMap | undefined {
		if (!this.auth || this.auth instanceof NoAuthProvider) return undefined
		if (!this.principal) return {}
		return this.authContext?.downlinkScopes ?? this.authContext?.scopes
	}

	/**
	 * Stable blob-ownership key of this session's principal: the user id, or for an
	 * anonymous device its node-claim owner (never shared by two anonymous devices).
	 */
	getBlobOwnerKey(): string {
		if (this.principal?.anonymous === true) {
			return this.nodeOwnerKey ?? `kora:node:${this.clientNodeId ?? this.sessionId}`
		}
		return this.principal?.userId ?? `kora:node:${this.clientNodeId ?? this.sessionId}`
	}

	/**
	 * Partition key for peer-to-peer blob forwarding. Sessions with the same download
	 * scope share a tenant view, except anonymous devices: every anonymous session has
	 * the same grant but they are unrelated people, so each is its own partition.
	 */
	getBlobPartitionKey(): string {
		const key = this.getScopePartitionKey()
		return this.principal?.anonymous === true ? `${this.getBlobOwnerKey()}|${key}` : key
	}

	/**
	 * The upload grant used for reference reachability. Access collections are left out:
	 * their upload grant is unrestricted because the rules decide each write, so only
	 * the read grant may make one of their records a reachable parent.
	 */
	private referenceUplinkScopes(): ScopeMap | undefined {
		const uplink = this.uplinkScopes()
		const access = this.store.getSchema()?.access
		if (!uplink || !access || this.accessGrant === null) return uplink
		const out: ScopeMap = { ...uplink }
		for (const name of Object.keys(access.collections)) delete out[name]
		return out
	}

	/** Authorize foreign-key targets and blob references of an untrusted write. */
	private async authorizeReferences(op: Operation): Promise<UplinkAuthorizationResult> {
		const scopes = this.referenceScopes()
		const schema = this.store.getSchema()
		if (scopes === undefined || !schema || !operationHasReferences(op, schema)) {
			return { allowed: true }
		}
		const stored = (await this.lookupRecordFields(op.collection, op.recordId)) ?? null
		return authorizeOperationReferences(op, stored, {
			schema,
			downlinkScopes: scopes,
			uplinkScopes: this.referenceUplinkScopes(),
			readRow: async (collection, recordId) =>
				(await this.lookupRecordFields(collection, recordId)) ?? null,
			...(this.blobAccess ? { blobs: this.blobAccess } : {}),
			blobOwner: this.getBlobOwnerKey(),
		})
	}

	private handleMessageFailure(error: unknown): void {
		const reason = error instanceof Error ? error.message : 'Message handling failed'
		const cause = error instanceof Error ? error.cause : undefined
		this.logger?.log({
			timestamp: Date.now(),
			level: 'error',
			event: 'session.message_failed',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			error: reason,
			details: {
				state: this.state,
				errorName: error instanceof Error ? error.name : typeof error,
				...(cause === undefined
					? {}
					: { cause: cause instanceof Error ? cause.message : String(cause) }),
			},
		})
		// Never the error's own words, Kora's included: they can name servers, buckets, SQL and
		// values. What a device can act on is answered where it is found, with a code of its own.
		const told = "The server failed to handle a message; see the server's log."
		this.sendError('SYNC_ERROR', told, true)
		this.close(told)
	}

	private async handleHandshake(msg: HandshakeMessage): Promise<void> {
		// Only accept handshake in 'connected' state (prevent duplicate handshakes)
		if (this.state !== 'connected') {
			this.sendError('DUPLICATE_HANDSHAKE', 'Handshake already completed', false)
			return
		}

		// The client-supplied query views are checked before anything works on them (RT-116).
		const queriesVerdict = checkSyncQueries(msg.syncQueries, this.maxSyncQueries)
		if (queriesVerdict) {
			this.sendError(queriesVerdict.code, queriesVerdict.message, false)
			this.close(queriesVerdict.code)
			return
		}

		this.clientNodeId = msg.nodeId
		this.scopeExitPolicy = msg.scopeExitPolicy ?? 'retain'
		this.sequenceReservation = msg.sequenceReservation === true
		this.clientProtocolVersion = declaredProtocolVersion(msg.protocolVersion)
		if (this.clientProtocolVersion < SYNC_PROTOCOL_VERSION) {
			this.refuseLegacyProtocol(msg.nodeId)
			return
		}
		this.clientSupportsScopeDisjunction = msg.supportsScopeDisjunction === true
		this.clientOrderedRetractions = msg.orderedRetractions === true
		this.clientPagedDownload = msg.pagedDownload === true

		// Node ids in the `kora:` namespace belong to Kora itself (scope-entry
		// operations use `kora:scope-entry`, RT-19); no device may use one.
		if (typeof msg.nodeId !== 'string' || msg.nodeId.startsWith(RESERVED_PRINCIPAL_PREFIX)) {
			this.sendError(
				'INVALID_NODE_ID',
				`Node id "${String(msg.nodeId)}" is in the reserved "${RESERVED_PRINCIPAL_PREFIX}" namespace. Use a generated device node id.`,
				false,
			)
			this.close('reserved node id')
			return
		}
		if (!isStorableIdentifier(msg.nodeId)) {
			this.sendError(
				'INVALID_NODE_ID',
				'The node id holds U+0000 or an unpaired UTF-16 surrogate. Use a generated device node id.',
				false,
			)
			this.close('malformed node id')
			return
		}
		// The server's own node ids, current and legacy (published in the handshake's
		// `authoritativeNodeIds`), are never a device's: a device presenting one would
		// author `merge('server-authoritative')` writes as the server (RT-61).
		if (this.isServerAuthorNodeId(msg.nodeId)) {
			this.sendError(
				'INVALID_NODE_ID',
				`Node id "${msg.nodeId}" is a server node id (an authoritative node of this deployment). Use a generated device node id.`,
				false,
			)
			this.close('server node id')
			return
		}

		// Authenticate if provider is configured
		if (this.auth) {
			const token = msg.authToken ?? ''
			const context = await this.auth.authenticate(token)
			if (!context) {
				this.sendError('AUTH_FAILED', 'Authentication failed', false)
				this.close('authentication failed')
				return
			}
			// The `kora:` namespace belongs to principals Kora synthesizes (anonymous node
			// owners). A provider issuing such a user id could collide with them (RT-12).
			if (context.anonymous !== true && context.userId.startsWith(RESERVED_PRINCIPAL_PREFIX)) {
				this.sendError(
					'AUTH_FAILED',
					`The auth provider returned the user id "${context.userId}", which is in the reserved "${RESERVED_PRINCIPAL_PREFIX}" namespace. Issue user ids without that prefix.`,
					false,
				)
				this.close('reserved principal id')
				return
			}
			// Bind the device node id to this principal. A node id another user already
			// claimed is refused, so nobody can upload operations as someone else's device.
			// Anonymous principals get a fresh userId per connection, so their claim is
			// keyed by a per-device secret instead (RT-12): the server issues a node token
			// at the first claim, the client stores it next to its node id, and only a
			// handshake presenting it may use the node again. NoAuthProvider has no
			// identity at all.
			if (this.store.claimNode && !(this.auth instanceof NoAuthProvider)) {
				let claimed: boolean
				if (context.anonymous === true) {
					const presented =
						typeof msg.nodeToken === 'string' &&
						msg.nodeToken.length > 0 &&
						msg.nodeToken.length <= MAX_NODE_TOKEN_LENGTH
							? msg.nodeToken
							: null
					const outcome = await this.claimAnonymousNode(msg.nodeId, presented)
					claimed = outcome.ok
					if (outcome.ok) {
						this.nodeOwnerKey = outcome.deviceKey
						this.issuedNodeToken = outcome.issuedToken
						this.pendingNodeClaim = outcome.pending
					}
				} else {
					this.nodeOwnerKey = context.userId
					claimed = await this.store.claimNode(msg.nodeId, context.userId)
					if (!claimed) claimed = await this.handOverDeviceNode(msg.nodeId, context)
				}
				if (!claimed) {
					this.issuedNodeToken = null
					// Tell a signed-in device whether another user owns the node (a pinned store
					// then stops writing under it) or it only has ownerless history (it may still
					// be handed over or bound). Anonymous claims are keyed by device secrets.
					const nodeOwnership =
						context.anonymous === true ? undefined : await this.nodeOwnershipOf(msg.nodeId)
					this.sendToClient({
						type: 'error',
						messageId: generateUUIDv7(),
						code: 'NODE_ID_CLAIMED',
						message: `Node id "${msg.nodeId}" belongs to another principal, or has operation history with no recorded owner (an administrator can release it with KoraSyncServer.releaseNodeClaim). Use a fresh node id per signed-in user.`,
						retriable: false,
						...(nodeOwnership ? { nodeOwnership } : {}),
					})
					this.close('node id claimed by another user')
					return
				}
			}
			// The connection may have closed during the awaits above: a closed session must
			// not be brought back to 'authenticated', re-arm timers or reach onReady.
			if (this.isClosed()) return
			// A revocation that landed while this handshake was authenticating applies now.
			if (this.pendingRevocations.some((filter) => revocationMatches(context, filter))) {
				this.pendingRevocations.length = 0
				this.sendError(
					'AUTH_REVOKED',
					'The credential for this sync session was revoked. Refresh it and reconnect.',
					true,
				)
				this.close('credential revoked')
				return
			}
			this.pendingRevocations.length = 0
			// The session must not outlive the credential that opened it (AUTH-11).
			if (!this.armExpiryTimer(context.expiresAt)) {
				this.sendError(
					'AUTH_EXPIRED',
					'The credential presented at handshake has expired. Refresh it and reconnect.',
					true,
				)
				this.close('credential expired')
				return
			}
			this.principal = context
			this.authContext = context
			this.credential = token
			this.state = 'authenticated'
		}

		// Access rules: the read grant over access collections is compiled from the
		// user's memberships as the store holds them now.
		const access = this.store.getSchema()?.access
		if (access) {
			if (!this.clientSupportsScopeDisjunction) {
				this.sendError(
					'CLIENT_TOO_OLD',
					'This server enforces access rules, which this client cannot follow. Upgrade the app to Kora 1.0.0-beta.15 or later.',
					false,
				)
				this.close('client too old')
				return
			}
			const userId =
				this.authContext && this.authContext.anonymous !== true ? this.authContext.userId : null
			this.accessPrincipal = { userId }
			if (deliveryWatermarkField(msg.lastDeliverySequence) === null) {
				// Re-scoping rides on the gap-free delivery stream (watermark clients only).
				// A `null` (or any non-count) must not pass: it would fall back to the
				// version-vector delta, which never applies the access history gate.
				this.sendError(
					'CLIENT_TOO_OLD',
					'This server enforces access rules, which need the delivery watermark. Upgrade the app to Kora 1.0.0-beta.15 or later.',
					false,
				)
				this.close('client too old')
				return
			}
			this.accessRefreshedAtSeq = await this.store.getMaxDeliverySequence()
			// The generation is read before the intervals, and the state again after them: a
			// rebuild that started, committed or rotated the generation meanwhile shows in the
			// second read, and the session is refused (retriably) before it serves anything
			// under a grant compiled from that index.
			const indexState = await this.store.getAccessIndexState?.()
			this.accessGeneration = indexState?.generation ?? null
			const stored =
				userId !== null ? ((await this.store.getMembershipIntervals?.(userId)) ?? []) : []
			this.grantedIntervals = await this.readGrantedIntervals()
			this.grantsReadAtSeq = this.accessRefreshedAtSeq
			if (this.isClosed()) return
			this.armGrantExpiry()
			this.accessIntervals = [...stored, ...this.grantedIntervals]
			await this.observeIndexStateAfterRead(indexState)
			this.accessGrant = accessReadGrant(
				access,
				this.accessPrincipal,
				this.accessIntervals,
				Date.now(),
			)
		}
		this.accessRulesRead = true
		this.accessRulesFingerprint = cachedAccessReadRulesFingerprint(access)

		// The fields the server's own grant reads, before the client narrows it: the only
		// ones live-view summaries track for this session (never client-chosen filters).
		const resolution = this.computeSessionScopes(this.authContext, msg.syncScope)
		if (!resolution.ok) {
			this.sendError(resolution.code, resolution.message, false)
			this.close(resolution.reason)
			return
		}
		this.handshakeScope = msg.syncScope
		const resolvedDownlinkScopes = resolution.downlink
		const resolvedUplinkScopes = resolution.uplink
		const authenticated = resolution.authenticated
		const downlinkAuthScopes = resolution.downlinkAuthScopes

		if (resolvedDownlinkScopes || resolvedUplinkScopes) {
			if (this.authContext) {
				this.authContext = {
					...this.authContext,
					scopes: resolvedDownlinkScopes,
					downlinkScopes: resolvedDownlinkScopes,
					uplinkScopes: resolvedUplinkScopes,
				}
			} else {
				this.authContext = {
					userId: msg.nodeId,
					scopes: resolvedDownlinkScopes,
					downlinkScopes: resolvedDownlinkScopes,
					uplinkScopes: resolvedUplinkScopes,
				}
			}
		} else if (this.authContext) {
			// The grant resolved to "unscoped" (RT-89: a claims-only grant on a schemaless
			// server). The provider's raw grant must not stay on the context: it names no
			// collection, so the upload and delivery checks, which read the context, would
			// refuse every operation the handshake just accepted.
			const {
				scopes: _scopes,
				downlinkScopes: _down,
				uplinkScopes: _up,
				...rest
			} = this.authContext
			this.authContext = rest
		}

		// A signed-in grant that restricts nothing shares every user's data with every
		// other user (F4): warned once per provider, silenced or refused by
		// `unscopedSharing`.
		if (
			this.unscopedSharing !== 'allow' &&
			this.auth &&
			sharesEveryUsersData(
				this.auth,
				this.principal,
				this.grantWithoutHandshakeNarrowing(downlinkAuthScopes, authenticated),
				this.store.getSchema(),
			)
		) {
			if (this.unscopedSharing === 'refuse') {
				this.sendError(
					'UNSCOPED_SHARING_REFUSED',
					"This server refuses signed-in sessions whose grant restricts no collection (unscopedSharing: 'refuse'). Return per-user sync scopes from the auth provider.",
					false,
				)
				this.close('unscoped sharing refused')
				return
			}
			warnIfMultiTenantWithoutScopes(this.auth)
		}

		if (msg.syncQueries && msg.syncQueries.length > 0) {
			this.syncQuerySubsets = dedupeQuerySubsets(msg.syncQueries)
		} else {
			this.syncQuerySubsets = []
		}

		this.resumeDeltaCursor = msg.deltaCursor ? decodeDeltaCursor(msg.deltaCursor) : null
		this.clientDeliveryWatermark = deliveryWatermarkField(msg.lastDeliverySequence)
		// The anchor that goes with whichever watermark this session resumes from.
		let clientDeliveryAnchor = deliveryAnchorField(msg.lastDeliveryAnchor)
		this.clientAccessRulesKey = typeof msg.accessRulesKey === 'string' ? msg.accessRulesKey : null
		// A delivery watermark is valid only for the exact server-visible view that
		// earned it. `lastDeliverySequence` belongs to the scope the client REQUESTED.
		// When the server resolves a different scope (server-auth scopes, promotions,
		// invite acceptance), it resumes from the watermark the client reports for the
		// accepted scope it last streamed under, if that scope has the same canonical key
		// as the one resolved now (SYNC-11). Otherwise the resolved view is new to the
		// client (for example a widened grant): a full scoped backfill from 0, never a
		// cursor that may have advanced over operations hidden from its earlier view.
		if (
			this.clientDeliveryWatermark !== null &&
			!sameScopeMap(
				msg.syncScope,
				this.clientFacingScopes(this.authContext?.downlinkScopes),
				this.maxScopePredicateValues,
			)
		) {
			const acceptedWatermark = msg.acceptedScopeWatermark
			const resumable =
				typeof msg.acceptedScopeKey === 'string' &&
				typeof acceptedWatermark === 'number' &&
				Number.isSafeInteger(acceptedWatermark) &&
				acceptedWatermark >= 0 &&
				msg.acceptedScopeKey ===
					scopeViewKey(this.clientFacingScopes(this.authContext?.downlinkScopes))
			this.clientDeliveryWatermark = resumable ? acceptedWatermark : 0
			clientDeliveryAnchor = resumable ? deliveryAnchorField(msg.acceptedScopeAnchor) : null
		}

		// The client was in step with another history than the one this server holds now: no
		// position it reports means anything here, whether or not it looks plausible. It gets
		// everything from the start, and may not upload until it confirms that it rebased.
		const rebases =
			this.historyEpoch !== null &&
			msg.supportsHistoryEpoch === true &&
			msg.historyEpoch !== this.historyEpoch
		if (this.historyEpoch !== null && msg.supportsHistoryEpoch === true) {
			this.historyState = rebases ? 'rebase-required' : 'followed'
		}
		if (rebases) {
			this.resumeDeltaCursor = null
			if (this.clientDeliveryWatermark !== null) this.clientDeliveryWatermark = 0
			this.clientAccessRulesKey = null
			this.logger?.log({
				timestamp: Date.now(),
				level: 'info',
				event: 'session.history_rebase',
				sessionId: this.sessionId,
				nodeId: msg.nodeId,
			})
		}

		// Only read the server's delivery frontier when the client actually uses the
		// watermark. If the client's reported watermark exceeds that frontier, the server's
		// log was rolled back (for example a backup restore reset the sequence), so resync
		// that client from the beginning rather than let it sit above a frontier that no
		// longer exists; the server advertises its max so the client resets to match.
		const clientUsesWatermark = this.clientDeliveryWatermark !== null
		let serverMaxDelivery = 0
		if (clientUsesWatermark) {
			serverMaxDelivery = await this.store.getMaxDeliverySequence()
			if (
				this.clientDeliveryWatermark !== null &&
				this.clientDeliveryWatermark > serverMaxDelivery
			) {
				this.clientDeliveryWatermark = 0
				// It may hold records of a group that only the lost part of the log let it join, and
				// nothing in this log says that it left. Its key speaks of the other log, so it is
				// narrowed to what it may read now and sent all of it.
				this.clientAccessRulesKey = null
			}
		}
		// What the response advertises as the delivery frontier. An operator-forced full
		// resync (forceFullResync) reuses the rollback path every watermark client has
		// (1.0.0-beta.5 and later): a frontier below the client's watermark makes it reset its
		// watermark to 0 durably, and the stream restarts from 0. Advertised just below its
		// watermark, the rest of the client's bookkeeping stays as close to right as it can.
		let advertisedMaxDelivery = serverMaxDelivery
		if (this.fullResyncFor !== null && this.clientDeliveryWatermark !== null) {
			const userId =
				this.authContext && this.authContext.anonymous !== true ? this.authContext.userId : null
			let confirm: (() => void) | null = null
			try {
				confirm = await this.fullResyncFor(userId, msg.nodeId, this.deliveryViewKey())
			} catch (error) {
				// Unreadable: no forced resync this time; the next handshake asks again.
				this.logger?.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'session.full_resync_check_failed',
					sessionId: this.sessionId,
					nodeId: msg.nodeId,
					error: error instanceof Error ? error.message : String(error),
				})
			}
			if (confirm) {
				// Below every watermark the client reported (requested and accepted view), so
				// it resets whichever view it settles on after this response.
				const reported = [
					msg.lastDeliverySequence,
					msg.acceptedScopeWatermark,
					this.clientDeliveryWatermark,
				].filter((value): value is number => typeof value === 'number' && value > 0)
				if (reported.length > 0) {
					advertisedMaxDelivery = Math.min(advertisedMaxDelivery, Math.min(...reported) - 1)
				}
				this.clientDeliveryWatermark = 0
				// Done for this view once the client acknowledges the restarted stream: its
				// watermark for this view was reset durably, and it advances gap-free from 0
				// from then on. The device's other views keep their watermarks; each restarts
				// when the device next streams under it (its own completion record).
				this.confirmFullResync = confirm
				this.logger?.log({
					timestamp: Date.now(),
					level: 'info',
					event: 'session.full_resync_forced',
					sessionId: this.sessionId,
					nodeId: msg.nodeId,
				})
			}
		}

		// The rules were taken away while a full download was half way. The client dropped what it
		// may not have been allowed to read and got part of it back, and no unit will bring the
		// rest: there is nothing to scope any more. The log has all of it, so it starts over there.
		const abandoned = this.store.getSchema()?.access ? null : this.clientAccessRulesKey
		if (abandoned !== null && isProvisionalRulesKey(abandoned) && clientUsesWatermark) {
			const going = decodeRescopeProgress(abandoned)
			const through = Math.min(
				going?.rulesKey === NO_RULES_KEY ? going.through : serverMaxDelivery,
				serverMaxDelivery,
			)
			if (going?.rulesKey !== NO_RULES_KEY || this.clientDeliveryWatermark === 0) {
				const reported = [
					msg.lastDeliverySequence,
					msg.acceptedScopeWatermark,
					this.clientDeliveryWatermark,
				].filter((value): value is number => typeof value === 'number' && value > 0)
				if (reported.length > 0) {
					advertisedMaxDelivery = Math.min(advertisedMaxDelivery, Math.min(...reported) - 1)
				}
				this.clientDeliveryWatermark = 0
			}
			this.owedKey = {
				key: NO_RULES_KEY,
				until: through,
				meanwhile: encodeRescopeProgress({
					digest: '',
					rulesKey: NO_RULES_KEY,
					base: 0,
					through,
					full: true,
					forced: false,
					cursor: 'done',
				}),
				sentWith: new Set(),
			}
		}

		// A watermark within the frontier can still belong to another log: one rewound by a
		// restore (Kora's, or a database-level one Kora never saw) and then written past the
		// client's position again. The newest operation at or below the watermark tells them
		// apart: the client's anchor names the one it was in step with. Another operation
		// there means the client would skip what was written since the restore, so it is
		// resynced from 0 exactly as an operator-forced resync is (advertised just below
		// its watermark, which every watermark client resets on).
		if (
			this.clientDeliveryWatermark !== null &&
			this.clientDeliveryWatermark > 0 &&
			clientDeliveryAnchor !== null &&
			this.store.getDeliveryAnchor
		) {
			const expected = await this.store.getDeliveryAnchor(this.clientDeliveryWatermark)
			if (expected !== clientDeliveryAnchor) {
				const reported = [
					msg.lastDeliverySequence,
					msg.acceptedScopeWatermark,
					this.clientDeliveryWatermark,
				].filter((value): value is number => typeof value === 'number' && value > 0)
				advertisedMaxDelivery = Math.min(advertisedMaxDelivery, Math.min(...reported) - 1)
				this.logger?.log({
					timestamp: Date.now(),
					level: 'info',
					event: 'session.delivery_log_rewound',
					sessionId: this.sessionId,
					nodeId: msg.nodeId,
					details: { watermark: this.clientDeliveryWatermark },
				})
				this.clientDeliveryWatermark = 0
				// As above: what it holds came from another log.
				this.clientAccessRulesKey = null
			}
		}

		// Report the format the transport actually frames with, never one the client merely
		// offered (SYNC-9). The serializer is shared by every session on the server, so a
		// per-session switch would flip the wire format of every other session too.
		const selectedWireFormat = framingWireFormat(this.serializer)

		if (!isClientSchemaVersionSupported(msg.schemaVersion, this.supportedSchemaVersions)) {
			const { min, max } = this.supportedSchemaVersions
			this.emitter?.emit({
				type: 'sync:schema-mismatch',
				clientSchemaVersion: msg.schemaVersion,
				serverSchemaVersion: this.schemaVersion,
				supportedMin: min,
				supportedMax: max,
				reason: `${SCHEMA_MISMATCH_PREFIX}: client schema version ${msg.schemaVersion} not in supported range [${min}, ${max}]`,
			})
			const response: SyncMessage = {
				type: 'handshake-response',
				messageId: generateUUIDv7(),
				nodeId: this.store.getNodeId(),
				versionVector: {},
				schemaVersion: this.schemaVersion,
				accepted: false,
				rejectReason: `${SCHEMA_MISMATCH_PREFIX}: client schema version ${msg.schemaVersion} not in supported range [${min}, ${max}]`,
				supportedSchemaMin: min,
				supportedSchemaMax: max,
				serverTime: Date.now(),
			}
			this.sendToClient(response)
			this.close('schema version mismatch')
			return
		}

		// The store keeps live-view summaries over the fields this session's views read
		// (deletion delivery, see tombstoneDelivery). Not awaited: until it is in place,
		// tombstoning operations are judged as before (unknown), so the handshake never
		// waits on it.
		void this.registerLiveViewFields()

		// The version vector as committed in the store, shared by every server instance
		// (SRV-4), not this instance's cache.
		const serverVector = await this.readServerVector()
		const clientVector = rebases ? new Map() : wireToVersionVector(msg.versionVector)
		// A client that reports a delivery watermark gets the gap-free delivery stream,
		// streamed after the response (SRV-5: never collected whole). An older client gets
		// the version-vector delta, collected before answering. Both hold only in-scope
		// operations.
		const deltaPlan =
			this.clientDeliveryWatermark === null ? await this.collectDeltaOperations(clientVector) : []

		// Only reveal vector entries for the client's own node and the nodes whose in-scope
		// operations it is about to receive. The full vector would leak every device id and
		// write count across tenants, and echoing the nodes the client names in its own
		// vector would make the handshake a write-count oracle for any device id (RT-7).
		// The client merges these entries so the operations it receives are not counted
		// as its own pending uploads. A delivery-stream client's stream is not collected
		// in advance (SRV-5): an unscoped session may see every operation, so it gets the
		// whole vector; a scoped one gets the nodes a metadata pre-pass finds visible.
		// Clients of this release count pending from their own acks (RT-28) and would not
		// need the pre-pass, but beta.12 clients count every node ahead of this vector as
		// pending (and `kora compact` uses the persisted peer entries), so it stays. It
		// starts at the resumed watermark (SYNC-11), so a reconnect scans only new ops.
		const visibleNodes = new Set<string>([msg.nodeId])
		for (const op of deltaPlan) {
			visibleNodes.add(op.nodeId)
		}
		const unscoped = (this.authContext?.downlinkScopes ?? this.authContext?.scopes) === undefined
		if (this.clientDeliveryWatermark !== null) {
			if (unscoped) {
				for (const nodeId of serverVector.keys()) visibleNodes.add(nodeId)
			} else {
				for (const nodeId of await this.collectVisibleNodeIds(this.clientDeliveryWatermark)) {
					visibleNodes.add(nodeId)
				}
			}
		}
		const visibleServerVector = new Map(
			[...serverVector].filter(([nodeId]) => visibleNodes.has(nodeId)),
		)
		// The session's own node is ALWAYS advertised, 0 when the server holds nothing of
		// it (RT-45): a device must learn that the server lost its operations (restored
		// from an older backup) to upload them again. The entry is the highest sequence
		// the server has RESOLVED for the node (stored, validator-ignored, terminally
		// refused, or stored under another number; RT-43), so an operation the server
		// decided without storing is never read as lost and re-submitted at every
		// reconnect. It names only the client's own node, so it discloses nothing (RT-7).
		// While other devices send its lost operations back, the highest one stored says nothing
		// about those below it: the device is told how far it had sent them itself, and sends the
		// rest. Unless its own log is behind the stored one: then it must learn the numbers taken.
		const storedThrough = serverVector.get(msg.nodeId) ?? 0
		const heldByClient = wireToVersionVector(msg.versionVector).get(msg.nodeId) ?? 0
		this.authorThrough =
			heldByClient >= storedThrough
				? ((await this.store.getAuthorThrough?.(msg.nodeId)) ?? null)
				: null
		visibleServerVector.set(
			msg.nodeId,
			this.authorThrough ?? Math.max(storedThrough, await this.resolvedThrough(msg.nodeId)),
		)
		const heartbeat = msg.supportsHeartbeat === true && this.appHeartbeatIntervalMs > 0
		const operationProbe = await this.answerOperationProbe(msg.probeOperationIds)
		const timestampsAhead = await timestampsAheadThrough(this.store)
		this.offeredResupply = this.historyState !== 'not-followed' && this.resupplyOpen()

		// Send handshake response with the visible version vector and accepted scope
		const response: SyncMessage = {
			type: 'handshake-response',
			messageId: generateUUIDv7(),
			nodeId: this.store.getNodeId(),
			versionVector: versionVectorToWire(visibleServerVector),
			schemaVersion: this.schemaVersion,
			accepted: true,
			selectedWireFormat,
			serverTime: Date.now(),
			...(timestampsAhead !== null ? { acceptsTimestampsThrough: timestampsAhead } : {}),
			// The server's highest delivery sequence, so a client whose persisted watermark
			// is ahead of it (server rolled back) can reset to a full resync. Sent only to
			// watermark-using clients.
			...(clientUsesWatermark ? { serverMaxDeliverySequence: advertisedMaxDelivery } : {}),
			// Advertise central blob storage so the client uploads the bytes behind
			// its blob fields, keeping them available after the author goes offline.
			...(this.persistBlobChunk ? { blobStorageEnabled: true } : {}),
			// Peer-relay mode: ask the client to push the bytes behind a blob reference
			// anyway, so the server can verify possession (and then drop them) before
			// accepting the reference (RT-23).
			...(!this.persistBlobChunk && this.blobAccess && this.referenceScopes() !== undefined
				? { blobPossessionProof: true }
				: {}),
			// Confirm the accepted scope so the client knows what data will be synced.
			// This may differ from what the client requested if auth scopes are narrower.
			...(this.authContext?.downlinkScopes
				? {
						acceptedScope: this.clientFacingScopes(this.authContext.downlinkScopes),
						acceptedDownlinkScopes: this.clientFacingScopes(this.authContext.downlinkScopes),
					}
				: {}),
			...(this.authContext?.uplinkScopes
				? { acceptedUplinkScopes: this.authContext.uplinkScopes }
				: {}),
			...(this.issuedNodeToken !== null ? { nodeToken: this.issuedNodeToken } : {}),
			...(heartbeat ? { heartbeatIntervalMs: this.appHeartbeatIntervalMs } : {}),
			...(this.store.recordDeviceHealth ? { acceptsDeviceStatus: true } : {}),
			protocolVersion: SYNC_PROTOCOL_VERSION,
			authoritativeNodeIds: this.advertisedAuthoritativeNodeIds(),
			...this.advertisedRevocations(),
			...(operationProbe ? { operationProbe } : {}),
			...(this.historyEpoch !== null && msg.supportsHistoryEpoch === true
				? { historyEpoch: this.historyEpoch }
				: {}),
			...(this.offeredResupply ? { acceptsResuppliedHistory: true } : {}),
		}
		this.issuedNodeToken = null
		// Closed during the reads above: nothing is sent, and the session stays closed
		// (no streaming state, heartbeat or onReady, which would re-register it in relays).
		if (this.isClosed()) return
		// Rules installed during the reads above (the grant was never compiled): refused
		// before the client is told it is in sync or sent anything.
		if (this.refuseIfAccessUnenforceable()) return
		// Before the send: the client may answer with a full-size batch at once.
		this.transport.handshakeAccepted?.()
		this.sendToClient(response)

		this.emitter?.emit({ type: 'sync:connected', nodeId: msg.nodeId })

		this.pace.end(this.judgeLine)
		this.pace = this.linePaces.of(msg.nodeId)
		// A session that ended meanwhile has nothing to report, and must not be kept.
		if (!this.isClosed()) this.pace.begin(this.judgeLine)
		// The ingest rate limit follows the node across reconnects (SRV-6): the node id
		// is bound to this principal by now (claimed when auth is configured).
		if (this.rateLimiterFor) {
			const principal =
				this.principal &&
				this.principal.anonymous !== true &&
				!(this.auth instanceof NoAuthProvider)
					? this.principal.userId
					: null
			this.rateLimiter = this.rateLimiterFor(msg.nodeId, principal)
		}

		if (this.clientDeliveryWatermark !== null) {
			// Resuming from a non-zero watermark excludes the client's own operations (it
			// already holds its history); a full resync (watermark 0) includes those
			// committed so far, so it recovers everything.
			const watermark = this.clientDeliveryWatermark
			this.lastAckedDeliverySeq = watermark
			this.lastSentDeliverySeq = watermark
			this.highestSentDeliverySeq = watermark
			this.ownOperationsIncludedThrough = watermark === 0 ? serverMaxDelivery : 0
			this.lastDeliveryProgressAtMs = Date.now()
			this.deliveryRewinds = 0
			// The stream runs on the delivery chain, so this session keeps processing the
			// client's acknowledgments and uploads while it streams (with backpressure).
			this.state = 'streaming'
			this.pushDeliveryStream('initial')
		} else {
			this.state = 'syncing'
			this.sendCollectedDelta(deltaPlan)
			// Transition to streaming after delta is sent
			if (this.state !== 'syncing') return
			this.state = 'streaming'
		}
		this.onReady?.(this.sessionId)
		if (heartbeat) this.startAppHeartbeat()
		this.runDeferredScopeRefresh()

		// Redeliver any relays buffered while this client's node id was disconnected
		// (dropped just before a prior reconnect). relayOperations re-filters them by
		// this session's current scope and re-tracks them for acknowledgment.
		if (this.takeOrphanedRelays && this.clientNodeId) {
			const buffered = this.takeOrphanedRelays(this.clientNodeId)
			if (buffered.length > 0) {
				this.relayOperations(buffered)
			}
		}
		// A delivery-watermark client needs no explicit drain here: the initial stream
		// scans to the end of the log, and anything committed after its last scan is
		// above the send cursor, where the next relay wake-up or delivery poll sends it.
	}

	/**
	 * The nodes whose operations after `fromDeliverySeq` this scoped session will
	 * receive, for the handshake vector (RT-7). Scans the delivery log without holding
	 * it (memory is O(nodes)), and judges each node only until one of its operations is
	 * visible, so most operations cost one scope comparison and no record read.
	 */
	private async collectVisibleNodeIds(fromDeliverySeq: number): Promise<Set<string>> {
		const visible = new Set<string>()
		// With the candidate list, the scan stops as soon as every candidate is known
		// visible (typically after a few chunks); only nodes that never become visible
		// (other tenants' devices) make it read to the end.
		let pending: Set<string> | null = null
		if (this.store.getNodeIdsAfterDelivery) {
			try {
				pending = new Set(await this.store.getNodeIdsAfterDelivery(fromDeliverySeq))
			} catch {
				pending = null
			}
		}
		const scanChunk = Math.max(this.batchSize, 1) * 20
		let cursor = fromDeliverySeq
		const tombstones = newTombstonePass('probe')
		// The delivery visibility index narrows the probe to the operations the grant can
		// see, up to its covered frontier; the global scan reads the tail above it. The
		// probe judges visibility only, so the membership and node sources are not needed.
		let indexed = await this.deliveryIndexSources('visibility')
		while (this.state !== 'closed' && (pending === null || pending.size > 0)) {
			let chunk: DeliveredOperation[]
			let next: number
			let ended: boolean
			const read = indexed
				? await this.store.getOperationsAfterDeliveryIn?.(indexed.sources, cursor, scanChunk)
				: undefined
			if (read?.complete === true && read.coveredThrough > cursor) {
				chunk = read.operations
				// As in streamDelivery: a full chunk is exhausted up to its last operation, a
				// short one up to the covered frontier.
				const tail = chunk[chunk.length - 1]
				next =
					chunk.length >= scanChunk && tail !== undefined
						? tail.deliverySequence
						: read.coveredThrough
				ended = false
			} else {
				indexed = null
				chunk = await this.store.getOperationsAfterDelivery(cursor, scanChunk)
				const last = chunk[chunk.length - 1]
				if (last === undefined) break
				next = last.deliverySequence
				ended = chunk.length < scanChunk
			}
			for (const delivered of chunk) {
				const op = delivered.operation
				if (visible.has(op.nodeId)) continue
				if (
					await this.operationVisibleToClient(op, delivered.scopeSnapshot ?? null, null, {
						pass: tombstones,
						seq: delivered.deliverySequence,
					})
				) {
					visible.add(op.nodeId)
					pending?.delete(op.nodeId)
				}
			}
			cursor = next
			if (ended) break
		}
		return visible
	}

	/**
	 * The version vector as committed in the store (SRV-4). A store shared by several
	 * instances reads it fresh; others serve their own (complete) vector.
	 */
	private async readServerVector(): Promise<VersionVector> {
		if (this.store.readVersionVector) {
			try {
				return await this.store.readVersionVector()
			} catch (error) {
				this.logger?.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'session.version_vector_read_failed',
					sessionId: this.sessionId,
					error: error instanceof Error ? error.message : String(error),
				})
			}
		}
		return this.store.getVersionVector()
	}

	/**
	 * Resolve this session's download and upload scopes from an auth context and the
	 * scope the client asked for at handshake. Side-effect free, so revalidation can
	 * recompute it and compare (RT-26). The legacy `scopes` contract remains shorthand
	 * for both directions.
	 */
	private computeSessionScopes(
		context: AuthContext | null,
		handshakeScope: HandshakeMessage['syncScope'],
	):
		| {
				ok: true
				downlink: ScopeMap | undefined
				uplink: ScopeMap | undefined
				downlinkAuthScopes: ScopeMap | undefined
				authenticated: boolean
		  }
		| { ok: false; code: string; message: string; reason: string } {
		const directionalScopesConfigured =
			context?.downlinkScopes !== undefined || context?.uplinkScopes !== undefined
		const downlinkAuthScopes = directionalScopesConfigured
			? (context?.downlinkScopes ?? context?.scopes ?? {})
			: context?.scopes
		// The server's own grant, before the handshake narrows it: the only scopes whose
		// fields live-view summaries track (see serverGrantFields).
		this.providerGrantScopes = downlinkAuthScopes
		const uplinkAuthScopes = directionalScopesConfigured
			? (context?.uplinkScopes ?? context?.scopes ?? {})
			: context?.scopes
		// A real auth provider that grants nothing for a schema-scoped collection is
		// refused, never handed the scope the client asked for (AUTH-1). A schemaless
		// server has no scoped collections to protect, so it keeps the provider's
		// (absent) grant as "unscoped" and the multi-tenant warning.
		const authenticated =
			this.auth !== null &&
			!(this.auth instanceof NoAuthProvider) &&
			this.store.getSchema() !== null
		let rawDownlink: ReturnType<typeof resolveSessionScopes>
		let rawUplink: ReturnType<typeof resolveSessionScopes>
		try {
			rawDownlink = resolveSessionScopes(this.store.getSchema(), {
				handshakeScope,
				authScopes: downlinkAuthScopes,
				authenticated,
				onUnresolved: 'throw',
			})
			// A directional uplink grant goes through the same resolver as the downlink one
			// (RT-16): verified `$claims` are bound to the schema, an unresolved binding
			// denies the collection (fail closed; the session may still read), and the
			// handshake can only narrow it, exactly as for a non-directional grant.
			rawUplink = directionalScopesConfigured
				? resolveSessionScopes(this.store.getSchema(), {
						handshakeScope,
						authScopes: uplinkAuthScopes,
						authenticated,
						onUnresolved: 'deny',
					})
				: rawDownlink
		} catch (error) {
			if (error instanceof InvalidScopePredicateError) {
				return {
					ok: false,
					code: 'INVALID_SCOPE_PREDICATE',
					message: error.message,
					reason: 'invalid scope predicate',
				}
			}
			if (!(error instanceof ScopeRequiredError)) throw error
			return {
				ok: false,
				code: 'SCOPE_REQUIRED',
				message: error.message,
				reason: 'sync scope required',
			}
		}
		try {
			const downlink = rawDownlink
				? normalizeScopeMap(rawDownlink, this.maxScopePredicateValues)
				: directionalScopesConfigured
					? {}
					: undefined
			const uplink =
				rawUplink !== undefined && rawUplink === rawDownlink
					? downlink
					: rawUplink
						? normalizeScopeMap(rawUplink, this.maxScopePredicateValues)
						: directionalScopesConfigured
							? {}
							: undefined
			const withAccess = this.withAccessGrant(downlink, uplink)
			if (!withAccess.ok) return withAccess.failure
			const { downlink: accessDownlink, uplink: accessUplink } = withAccess
			// An older client reads `$or` as a field name: every record would fall outside
			// its scope and `scopeExit: 'retract'` would remove its local data. Refuse it
			// with a clear upgrade message instead (fail closed, nothing delivered).
			if (
				!this.clientSupportsScopeDisjunction &&
				(scopeMapHasDisjunction(accessDownlink) || scopeMapHasDisjunction(accessUplink))
			) {
				return {
					ok: false,
					code: 'CLIENT_TOO_OLD',
					message:
						'This session is granted a disjunctive ($or) sync scope, which this client cannot evaluate. Upgrade the app to Kora 1.0.0-beta.15 or later.',
					reason: 'client too old',
				}
			}
			return {
				ok: true,
				downlink: accessDownlink,
				uplink: accessUplink,
				downlinkAuthScopes,
				authenticated,
			}
		} catch (error) {
			return {
				ok: false,
				code:
					error instanceof InvalidScopePredicateError
						? 'INVALID_SCOPE_PREDICATE'
						: 'SCOPE_PREDICATE_LIMIT',
				message: error instanceof Error ? error.message : 'Invalid scope predicate',
				reason: 'invalid scope predicate',
			}
		}
	}

	/**
	 * A stable key for the delivery view this session streams under: the resolved
	 * downlink scope and the query subsets, the two things a client keys its delivery
	 * watermarks by. Hashed so a large scope keeps a bounded store key; empty for the
	 * unscoped, unfiltered view.
	 */
	private deliveryViewKey(): string {
		const scope = scopeViewKey(this.clientFacingScopes(this.authContext?.downlinkScopes))
		const subsets = this.syncQuerySubsets
			.map((subset) => scopeViewKey({ [subset.collection]: subset.where }))
			.sort()
		if (scope === '' && subsets.length === 0) return ''
		return createHash('sha256').update(JSON.stringify({ scope, subsets })).digest('base64url')
	}

	/**
	 * The download scopes as the client is told them: access collections appear
	 * unrestricted. The real grant follows memberships and changes mid-stream, so it
	 * is enforced by the server alone (the stream sends entries and retractions); the
	 * client's view, and with it its delivery watermark, stays the same across
	 * membership changes and rule deploys.
	 */
	private clientFacingScopes(scopes: ScopeMap | undefined): ScopeMap | undefined {
		const access = this.store.getSchema()?.access
		if (!scopes || !access || this.accessGrant === null) return scopes
		const out: ScopeMap = { ...scopes }
		for (const name of Object.keys(access.collections)) out[name] = {}
		return out
	}

	/**
	 * Re-read this user's memberships and recompile the read grant, keeping the
	 * provider's grant for collections without rules.
	 */
	private async refreshAccessGrant(): Promise<void> {
		const access = this.store.getSchema()?.access
		const userId = this.accessPrincipal.userId
		if (!access || this.accessGrant === null || !this.authContext) return
		const frontier = await this.store.getMaxDeliverySequence()
		const intervals =
			userId !== null ? ((await this.store.getMembershipIntervals?.(userId)) ?? []) : []
		const granted = await this.readGrantedIntervals()
		// Intervals read during a rebuild, or from a generation other than the session's,
		// are not compiled: the session is refused and reconnects under the current index.
		await this.observeIndexStateAfterRead(undefined)
		if (this.refuseIfAccessUnenforceable()) return
		// A granted group deleted or restored: the device's rules key names the grants it
		// was scoped under, so it reconnects and is re-scoped in full under the new ones
		// (a narrowing here would leave the key, and a later restore, unaccounted for).
		if (accessGrantsKey(granted) !== accessGrantsKey(this.grantedIntervals)) {
			this.terminate('SCOPE_CHANGED')
			return
		}
		this.grantedIntervals = granted
		this.armGrantExpiry()
		this.accessIntervals = [...intervals, ...granted]
		this.accessRefreshedAtSeq = frontier
		this.accessGrant = accessReadGrant(
			access,
			this.accessPrincipal,
			this.accessIntervals,
			Date.now(),
		)
		const merged = this.withAccessGrant(
			this.authContext.downlinkScopes,
			this.authContext.uplinkScopes,
		)
		if (!merged.ok) {
			// A grant this large cannot be held: end the session rather than serve a stale one.
			this.sendError(merged.failure.code, merged.failure.message, false)
			this.close(merged.failure.reason)
			return
		}
		this.authContext = {
			...this.authContext,
			scopes: merged.downlink,
			downlinkScopes: merged.downlink,
			uplinkScopes: merged.uplink,
		}
		this.accessGrantVersion += 1
	}

	/**
	 * Called by the delivery poll: when the log advanced since this session last read
	 * its memberships, re-read them, so live channels (rich text, presence, blobs) follow
	 * a membership change within one poll interval even if this client's download
	 * stream is not progressing.
	 */
	async refreshAccessIfStale(frontier: number): Promise<void> {
		if (this.accessGrant === null || this.state !== 'streaming') return
		// A membership that expired since the last read changes the grant with no write.
		const now = Date.now()
		// A capability grant that expired has no operation in the log to re-scope at: the
		// session ends, and the device is re-scoped in full under its remaining grants.
		if (this.grantedIntervals.some((i) => i.expiresAt !== null && i.expiresAt <= now)) {
			this.terminate('SCOPE_CHANGED')
			return
		}
		const expired = this.accessIntervals.some(
			(i) => i.leftSeq === null && i.expiresAt !== null && i.expiresAt <= now,
		)
		if (frontier <= this.accessRefreshedAtSeq && !expired) return
		await this.refreshAccessGrant()
	}

	/** Reads the records of a re-scope unit, one bounded page at a time. */
	private rescopePager(
		access: AccessDefinition,
		basis: Pick<RescopeBasis, 'held' | 'current'>,
		formerAccess: readonly string[],
		triggerId: string,
		after: RescopeCursor | null = null,
	): RescopePager | null {
		const schema = this.store.getSchema()
		if (!schema) return null
		return new RescopePager({
			store: this.store,
			schema,
			held: basis.held,
			current: basis.current,
			collections: [...Object.keys(access.collections), ...formerAccess],
			after,
			named: this.deviceRecords(),
			stopped: () => this.isClosed(),
			maxBytes: () => this.pace.bytes,
			entryFor: async (collection, row, foldState): Promise<RescopeEntry | null> => {
				const entry = await this.scopeEntryForRecord(
					triggerId,
					collection,
					row.id,
					row,
					foldState ?? undefined,
				)
				if (!entry) return null
				// The client's query view narrows what it is sent, entries included.
				if (!this.inQueryView(collection, row)) return null
				return { operation: entry, ...this.encodeForWire(entry) }
			},
		})
	}

	/**
	 * Bring the client's own records in line with what it may read now, at the watermark it
	 * handshook with, before the ordinary stream goes on from there. The unit is a narrowing the
	 * client applies to what it holds, then the current state of every record it gained.
	 *
	 * Why it is special: the narrowing speaks of the client's state exactly at the watermark, the
	 * watermark must not move for it (it would claim operations the client never got), and the
	 * rules key says that all of it arrived. So a unit that fits one batch is returned to go out
	 * in the stream's first batch. A larger one goes out here, in pages:
	 *
	 * - every page is a batch that starts and ends at the watermark, so the client applies it
	 *   whole and stays where it is;
	 * - with every page the client stores how far it got, in place of the real rules key
	 *   (`rescope-token.ts`), so a cut connection or a restarted server costs one page;
	 * - a page is sent only when the one before was acknowledged, so none can be missing;
	 * - before each page the grant is checked again. If anything the plan rests on changed, the
	 *   session ends and the client is re-scoped from the start. A group joined meanwhile does
	 *   not count: it comes with the stream;
	 * - between pages, and while the download waits for its turn, the ordinary stream goes on for
	 *   a client that held something before (`streamAlongside`).
	 *
	 * What changes while pages go out has a later sequence than the client's watermark, so the
	 * stream brings it and nothing is missed.
	 *
	 * @returns The unit to send with the stream's first batch, `'paged'` when it went out already,
	 *   or null when the session ended
	 */
	private async rescopeAtWatermark(
		run: AccessStreamRun,
		watermark: number,
		index: AccessIndexState,
	): Promise<DeliverableOperation[] | 'paged' | null> {
		// Everything is planned from memberships read after `through`, so none it should know
		// of is missing.
		if ((await this.store.getMaxDeliverySequence()) > this.accessRefreshedAtSeq) {
			await this.refreshAccessGrant()
		}
		const access = this.store.getSchema()?.access
		if (this.isClosed()) return null
		if (!access) return []
		// A rules deploy keeps the client's view and watermark (access collections look
		// unrestricted to it), so the handshake is where it catches up: the client names the
		// rules it was last narrowed under, and any other rules (a deploy, or another instance
		// mid-rollout) re-scope it in full. A backup restore rebuilt the index (new
		// generation): what the device held cannot be rebuilt from it, so it is re-scoped in
		// full too. So is a device whose capability grants changed while it was away.
		const rulesKey = accessSessionRulesKey(
			access,
			index.generation,
			accessGrantsKey(this.grantedIntervals),
		)
		const reported = this.clientAccessRulesKey
		const progress = await this.usableProgress(rulesKey, watermark)
		const caughtUp = progress?.cursor === 'done' && watermark >= progress.through
		// A device at 0 that names finished rules was sent back there (see the handshake) and cut
		// off before it was narrowed: how it came by what it holds is not known any more.
		const full =
			progress !== null && !caughtUp
				? progress.full
				: (reported !== rulesKey || watermark === 0) && !caughtUp
		const base = progress !== null && !caughtUp ? progress.base : watermark
		const through = progress !== null && !caughtUp ? progress.through : this.accessRefreshedAtSeq
		const formerAccess = full
			? index.accessCollectionsEver.filter(
					(collection) =>
						!Object.prototype.hasOwnProperty.call(access.collections, collection) &&
						Object.prototype.hasOwnProperty.call(
							this.store.getSchema()?.collections ?? {},
							collection,
						),
				)
			: []
		const now = Date.now()
		const live = liveIntervals(this.accessIntervals, now).filter((i) => i.joinedSeq <= through)
		const basis = this.withFormerAccess(
			rescopeBasis(
				access,
				this.accessPrincipal,
				intervalsAsOf(this.accessIntervals, base),
				live,
				now,
				base,
				full,
				full && progress === null ? this.leftoversUpTo(rulesKey, base) : null,
			),
			formerAccess,
		)
		const unit: BaseUnit = {
			base: watermark,
			through,
			held: live,
			entries: { held: basis.held, current: basis.current, throughSeq: through },
			narrowed: basis.narrowing !== null || progress !== null,
		}
		if (unit.narrowed) this.lastNarrowing = newNarrowing()
		const plan: RescopeProgress = {
			digest: await this.rescopePlanDigest(rulesKey, base, through, full),
			rulesKey,
			base,
			through,
			full,
			forced: this.confirmFullResync !== null,
			cursor: 'done',
		}
		const tail = encodeRescopeProgress(plan)
		const settled = (): void => {
			this.baseUnit = unit
			run.held = unit.held
			run.asOfSeq = null
			run.entryBases = [unit.entries]
			run.committedThrough = through
		}
		if (progress !== null && !caughtUp && progress.cursor === 'done') {
			// Every page is on the device; what is left of the unit is the way up to `through`.
			settled()
			this.owedKey = { key: rulesKey, until: through, meanwhile: tail, sentWith: new Set() }
			return []
		}
		const pagerFrom = (after: RescopeCursor | null): RescopePager | null =>
			this.rescopePager(
				access,
				basis,
				formerAccess,
				`kora:rescope:${base}:${through}:${this.accessPrincipal.userId ?? 'anonymous'}`,
				after,
			)
		const resumed = progress !== null && !caughtUp && progress.cursor !== 'done' ? progress : null
		const pager = pagerFrom(resumed?.cursor === 'done' ? null : (resumed?.cursor ?? null))
		if (!pager) return []
		const first = resumed ? null : await pager.page()
		if (first?.last) {
			settled()
			// The unit shows what the user has at `through`, above the place the client says it is at:
			// groups they joined since, and none they lost since. Until the watermark is past
			// `through`, a later session (or a server put back to a place in between) would judge by the
			// watermark alone what the client holds, and be wrong. So it does not get the real key before.
			if (full || reported !== rulesKey || basis.narrowing !== null) {
				this.owedKey = { key: rulesKey, until: through, meanwhile: tail, sentWith: new Set() }
			}
			return rescopeItems(watermark, basis.narrowing, first.entries)
		}
		this.baseUnit = unit
		// The page read to see whether one is enough is read again when its turn comes.
		const fresh = resumed ? pager : pagerFrom(null)
		if (!fresh || !(await this.sendRescopePages(fresh, plan, watermark, basis.narrowing, !resumed)))
			return null
		this.clientAccessRulesKey = tail
		this.owedKey = { key: rulesKey, until: through, meanwhile: tail, sentWith: new Set() }
		return 'paged'
	}

	/**
	 * The sequence an abandoned download was planned at, when the client may hold part of one, or
	 * null. Under other rules or a rebuilt membership index the client's word says nothing about
	 * today's memberships, so then only what it can hold by its watermark counts.
	 */
	private leftoversUpTo(rulesKey: string, watermark: number): number | null {
		const reported = this.clientAccessRulesKey
		if (reported === null || !isProvisionalRulesKey(reported)) return null
		const abandoned = decodeRescopeProgress(reported)
		return abandoned?.rulesKey === rulesKey ? abandoned.through : watermark
	}

	/** The progress the client reported, if the unit it belongs to can go on. */
	private async usableProgress(
		rulesKey: string,
		watermark: number,
	): Promise<RescopeProgress | null> {
		const progress = decodeRescopeProgress(this.clientAccessRulesKey)
		if (progress === null || progress.rulesKey !== rulesKey) return null
		// An operator asked for a full resync after these pages went out: they do not count.
		if (this.confirmFullResync !== null && !progress.forced) return null
		if (progress.through > this.accessRefreshedAtSeq) return null
		if (progress.cursor === 'done' && watermark >= progress.through) return progress
		// The stream goes on beside the pages, so the watermark may be anywhere from the base on.
		if (watermark < progress.base) return null
		const { base, through, full } = progress
		return (await this.rescopePlanDigest(rulesKey, base, through, full)) === progress.digest
			? progress
			: null
	}

	/** The digest of a unit planned now with these bounds (see {@link rescopeDigest}). */
	private async rescopePlanDigest(
		rulesKey: string,
		base: number,
		through: number,
		full: boolean,
	): Promise<string> {
		const schema = this.store.getSchema()
		return rescopeDigest({
			rulesKey,
			viewKey: this.deliveryViewKey(),
			userId: this.accessPrincipal.userId,
			historyEpoch: this.historyEpoch,
			log: (await this.store.getDeliveryAnchor?.(through)) ?? null,
			schemaVersion: this.schemaVersion,
			order: schema ? parentsFirst(schema, Object.keys(schema.collections)) : [],
			base,
			through,
			full,
			held: intervalsAsOf(this.accessIntervals, base),
			current: liveIntervals(this.accessIntervals, Date.now()).filter(
				(i) => i.joinedSeq <= through,
			),
		})
	}

	/**
	 * Collections whose rules were dropped: the client may hold what the old rules admitted and
	 * lack what they denied, so it narrows to the session's own scope for them and is sent
	 * everything in it.
	 */
	private withFormerAccess(basis: RescopeBasis, formerAccess: readonly string[]): RescopeBasis {
		if (formerAccess.length === 0) return basis
		const held = { ...basis.held }
		const current = { ...basis.current }
		const narrowing = { ...(basis.narrowing ?? {}) }
		for (const collection of formerAccess) {
			const scope = this.sessionDownlinkScope(collection)
			narrowing[collection] = scope
			if (scope !== null) current[collection] = scope
			delete held[collection]
		}
		return { held, current, narrowing }
	}

	/**
	 * Send a unit in pages. Runs on the delivery chain, so nothing else of the stream goes out
	 * except what {@link streamAlongside} sends; the client's own uploads are handled as always.
	 *
	 * @param begin - The client has nothing of the unit yet
	 * @returns False when the session ended before the last page was acknowledged
	 */
	private async sendRescopePages(
		pager: RescopePager,
		plan: RescopeProgress,
		watermark: number,
		narrowing: RescopeBasis['narrowing'],
		begin: boolean,
	): Promise<boolean> {
		// A new device has nothing the stream could keep up to date, and the whole log to come.
		const alongside = watermark > 0
		if (begin) {
			// The narrowing goes first, alone, and waits for no turn: with it the device drops what
			// it may no longer read, however long the rest takes, and from then on it says that it is
			// not complete.
			if (!(await this.rescopePlanStands(plan))) return false
			await this.deliverPage(
				rescopeItems(watermark, narrowing ?? { [NO_COLLECTION_NARROWING]: null }, []),
				{ ...plan, cursor: null },
				null,
			)
			if (this.isClosed()) return false
		}
		let turn: HeldTurn | null = null
		try {
			for (;;) {
				turn = await this.nextDownloadTurn(turn, alongside)
				if (this.isClosed()) return false
				const page = await pager.page()
				// After the page was read, so nothing goes out that a change made since took away.
				if (!(await this.rescopePlanStands(plan))) return false
				if (page.entries.length === 0 && !page.last) continue
				turn = await this.deliverPage(
					this.withPlaceholders(rescopeItems(this.lastSentDeliverySeq, null, page.entries)),
					{ ...plan, cursor: page.last ? 'done' : page.cursor },
					turn,
				)
				if (this.isClosed()) return false
				if (page.last) return true
			}
		} finally {
			turn?.release()
		}
	}

	/**
	 * The turn for the next page: the one held, unless others wait and it lasted long enough.
	 * With `alongside` the client gets what else is new before each page and while it waits.
	 *
	 * Every turn sends a page or goes to the next in line, however much is written meanwhile. The
	 * stream before a page has an end that is fixed when it starts, a turn is given up when that
	 * takes too long while others wait, and after that the next turn is waited for without the
	 * stream, so that nothing stands between it and its page.
	 */
	private async nextDownloadTurn(
		held: HeldTurn | null,
		alongside: boolean,
	): Promise<HeldTurn | null> {
		const place: { turn: HeldTurn | null } = { turn: held }
		this.giveWay(place, Date.now())
		let stream = alongside
		if (stream && place.turn !== null) {
			await this.streamAlongside(place)
			if (place.turn === null) stream = false
		} else if (stream && this.downloadTurns === null) {
			await this.streamAlongside(place)
		}
		while (place.turn === null && this.downloadTurns !== null && !this.isClosed()) {
			let answered = false
			const taken = this.downloadTurns.take(this.ended.signal).then((got) => {
				answered = true
				if (got) place.turn = { since: Date.now(), release: () => got.release() }
			})
			// What is new already counts as a wake-up, and so does what comes during a pass.
			let woken: Promise<void> = Promise.resolve()
			try {
				while (!answered) {
					await Promise.race(stream ? [taken, woken] : [taken])
					if (!stream || answered) continue
					woken = new Promise<void>((resolve) => {
						this.wakeDownload = resolve
					})
					await this.streamAlongside(place)
				}
			} catch (error) {
				void taken.then(() => place.turn?.release())
				throw error
			} finally {
				this.wakeDownload = null
			}
			// Without a turn now: it came during a long pass and was given up again.
			stream = false
		}
		return place.turn
	}

	/**
	 * Let the next in line have the turn, if anyone waits, when it was held for long or its client
	 * has kept it waiting since `waitingSince`.
	 */
	private giveWay(place: { turn: HeldTurn | null }, waitingSince: number): void {
		const { turn } = place
		if (turn === null || !this.downloadTurns?.contended()) return
		const now = Date.now()
		if (
			now - turn.since > PAGE_TURN_MAX_MS ||
			now - Math.max(waitingSince, turn.since) > PAGE_TURN_STALL_MS
		) {
			turn.release()
			place.turn = null
		}
	}

	/**
	 * The ordinary stream, for a client that is getting a full download and held something before:
	 * what is new in the groups it had all along must not wait until the download is done.
	 *
	 * It is safe between two pages. A page speaks of the records themselves, as they are when it
	 * is read, and not of a point in the stream; so it does not matter where between them the
	 * client's watermark moves. What the stream tells of a record whose page is still to come is
	 * merged with it like any other write. Each page starts where the client stands, so what
	 * was sent of the stream is acknowledged before the next one.
	 *
	 * It goes as far as the log went when it started, and no further: on a server that is written
	 * to all the time, by anyone, there is always more, and the page would never get its turn.
	 */
	private async streamAlongside(place: { turn: HeldTurn | null }): Promise<void> {
		const startedAt = Date.now()
		const watch = setInterval(() => this.giveWay(place, startedAt), 250)
		watch.unref?.()
		try {
			await this.streamAsFarAs(await this.store.getMaxDeliverySequence())
		} finally {
			clearInterval(watch)
		}
	}

	/** Send the stream up to `end`, and wait until the client stored it. */
	private async streamAsFarAs(end: number): Promise<void> {
		while (!this.isClosed() && this.transport.isConnected()) {
			const caughtUp =
				this.lastSentDeliverySeq >= end ||
				(this.streamWaitsAt !== null && this.lastSentDeliverySeq >= this.streamWaitsAt - 1)
			if (caughtUp && this.lastAckedDeliverySeq >= this.lastSentDeliverySeq) return
			const before = this.lastSentDeliverySeq
			let lost = false
			try {
				if (!caughtUp) {
					await this.streamDelivery(before, false, false, end)
					this.namedRecordsUpTo = this.lastSentDeliverySeq
				}
				lost = !(await this.streamAcknowledged())
			} catch (error) {
				if (!(error instanceof DeliveryStreamInterrupted)) throw error
				lost = true
			}
			if (lost) {
				// What a queued retransmission would do; it cannot run while the download does.
				this.deliveryRewindRequested = false
				this.lastSentDeliverySeq = this.lastAckedDeliverySeq
				this.lastDeliveryProgressAtMs = Date.now()
				this.clearUnackedBatches()
				this.namedRecordsUpTo = null
			} else if (this.lastSentDeliverySeq === before) {
				// Nothing more can go out now (a held write): the stream after the download has it.
				return
			}
		}
	}

	/** Wait until the client stored all it was sent. False when some of it has to go out again. */
	private async streamAcknowledged(): Promise<boolean> {
		while (!this.isClosed() && this.lastAckedDeliverySeq < this.lastSentDeliverySeq) {
			if (this.deliveryRewindRequested) return false
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, DELIVERY_DRAIN_POLL_MS)
				;(timer as { unref?: () => void }).unref?.()
			})
		}
		return true
	}

	/** What this client has a row for, as far as this session knows. */
	private deviceRecords(): NamedRecords {
		this.namedRecords ??= new NamedRecords(this.store.getSchema())
		return this.namedRecords
	}

	/**
	 * `items` with a placeholder before each one that names a record the client may have no row
	 * for (`placeholder.ts`). Everything the client is sent on its watermark stream goes
	 * through here, so there is one answer to a record that is deleted, not this user's to read or
	 * still to come, however the record that names it travels. Whether it is any of these is not
	 * asked: a placeholder for a record the client has does nothing, and it gets each one once.
	 */
	private withPlaceholders(items: DeliverableOperation[]): DeliverableOperation[] {
		const known = this.deviceRecords()
		const result: DeliverableOperation[] = []
		for (const item of items) {
			if (item.retraction || item.accessNarrowing !== undefined) {
				result.push(item)
				continue
			}
			for (const parent of known.unknownParents(this.asRead(item.operation))) {
				known.add(parent)
				result.push({
					operation: buildParentPlaceholder(parent, this.schemaVersion),
					deliverySequence: item.deliverySequence,
					scopeEntry: true,
					synthesized: true,
				})
			}
			if (item.operation.type === 'insert') known.add(item.operation)
			result.push(item)
		}
		const first = result[0]
		if (first && items[0]?.unitStart && first !== items[0]) {
			first.unitStart = true
			items[0].unitStart = false
		}
		return result
	}

	/** An operation as this server's schema reads it, or as it is when it cannot be read so. */
	private asRead(op: Operation): Operation {
		if (op.schemaVersion === this.schemaVersion) return op
		try {
			return operationSchemaView(op, this.schemaVersion, this.operationTransforms) ?? op
		} catch {
			return op
		}
	}

	/**
	 * Whether a unit planned earlier is still what the client should get. Reads the memberships
	 * again when the log moved on. When it is not, the session ends: the client comes back at
	 * once and gets a new one.
	 */
	private async rescopePlanStands(plan: RescopeProgress): Promise<boolean> {
		if (this.isClosed() || !this.transport.isConnected()) return false
		if ((await this.store.getMaxDeliverySequence()) > this.accessRefreshedAtSeq) {
			await this.refreshAccessGrant()
		}
		if (this.isClosed() || this.refuseIfAccessUnenforceable()) return false
		const { rulesKey, base, through, full } = plan
		if ((await this.rescopePlanDigest(rulesKey, base, through, full)) === plan.digest) return true
		this.terminate('SCOPE_CHANGED')
		return false
	}

	/**
	 * Send one page and wait until the client stored it. A page that gets no answer is sent again
	 * with growing pauses: the client may be unable to store it, or a relay may have lost it. A
	 * client that takes long gives its turn to the next one waiting.
	 *
	 * @returns The turn if it is still held
	 */
	private async deliverPage(
		items: DeliverableOperation[],
		progress: RescopeProgress,
		held: HeldTurn | null,
	): Promise<HeldTurn | null> {
		const place = { turn: held }
		let answered = false
		let answer = (): void => {}
		const acked = new Promise<void>((resolve) => {
			answer = (): void => {
				answered = true
				resolve()
			}
		})
		this.ended.signal.addEventListener('abort', answer, { once: true })
		const watermark = this.lastSentDeliverySeq
		const progressKey = encodeRescopeProgress(progress)
		const messageId = generateUUIDv7()
		this.pageMessageIds.add(messageId)
		const startedAt = Date.now()
		let sentAt = startedAt
		let resendAfterMs = Math.max(
			PAGE_RESEND_MS,
			this.retransmitTimeoutMs,
			Math.min(2 * this.pace.lastBatchMs, RECEIPT_OVERDUE_MS),
		)
		let resends = 0
		const message = this.sendDeliveryBatch(items, watermark, watermark, 0, false, null, {
			messageId,
			rulesKey: progressKey,
		})
		const sent = this.lastDeliveryBatch
		this.pageInFlight = { messageId, acked: answer, sent }
		// A page on its way over a slow line is not lost (see `outstandingArrived`).
		let receipt = this.askReceipt()
		while (!answered && !this.isClosed()) {
			let timer: ReturnType<typeof setTimeout> | undefined
			const tick = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 250)
				timer.unref?.()
			})
			await Promise.race([acked, tick])
			clearTimeout(timer)
			if (answered || this.isClosed()) break
			const now = Date.now()
			this.giveWay(place, startedAt)
			// Still on its way out of a slow socket: not lost.
			if (this.transportBufferedAmount() > 0) sentAt = now
			const arrivedAt = receipt.at ?? sentAt + RECEIPT_OVERDUE_MS
			if (now - Math.max(sentAt, arrivedAt) < resendAfterMs || message === null) continue
			// The page was read a while ago: what it holds may not be the client's to read any more.
			if (!(await this.rescopePlanStands(progress))) break
			if (answered) break
			sentAt = Date.now()
			resendAfterMs = Math.min(resendAfterMs * 2, MAX_DELIVERY_RETRANSMIT_BACKOFF_MS)
			resends += 1
			this.sendToClient(message)
			receipt = this.askReceipt()
			if (resends >= 3) {
				this.emitter?.emit({
					type: 'sync:delivery-stalled',
					sessionId: this.sessionId,
					watermark,
					outstandingMaxDeliverySequence: watermark,
					repeatCount: resends,
					reason: 'unacknowledged-delivery',
				})
			}
		}
		this.pageInFlight = null
		this.ended.signal.removeEventListener('abort', answer)
		if (!this.isClosed()) {
			this.clientAccessRulesKey = progressKey
			const tookMs = Date.now() - sent.sentAtMs
			if (resends === 0) this.pace.stored(sent.bytes, tookMs)
			else this.pace.storedLate(sent.bytes, tookMs)
		}
		return place.turn
	}

	/** When the client has received what was sent so far; at once if the transport cannot tell. */
	private askReceipt(): { at: number | null } {
		const receipt: { at: number | null } = { at: null }
		const asked = this.transport.whenReceived?.(() => {
			receipt.at = Date.now()
		})
		if (!asked) receipt.at = Date.now()
		return receipt
	}

	/**
	 * A membership change in the middle of the stream gave the client more than one batch holds.
	 * Such a unit goes out in pages at a handshake, so the session ends once the client stored
	 * what comes before; it reconnects at once and goes on from there.
	 */
	private async endForPagedUnit(): Promise<void> {
		const deadline = Date.now() + PAGED_UNIT_FLUSH_MS
		while (
			!this.isClosed() &&
			this.lastAckedDeliverySeq < this.lastSentDeliverySeq &&
			Date.now() < deadline
		) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, DELIVERY_DRAIN_POLL_MS)
				;(timer as { unref?: () => void }).unref?.()
			})
		}
		if (this.isClosed()) return
		if (this.owedKey !== null && this.lastAckedDeliverySeq < this.owedKey.until) {
			// The client is still on its way up from an earlier unit, and would come back to that
			// one and stop here again. It starts over instead, with both in one.
			this.sendDeliveryBatch(
				[],
				this.lastAckedDeliverySeq,
				this.lastAckedDeliverySeq,
				0,
				false,
				null,
				{ messageId: undefined, rulesKey: RESTART_RULES_KEY },
			)
		}
		this.terminate('SCOPE_CHANGED')
	}

	/** An operation as it goes on the wire, with its size. */
	private encodeForWire(operation: Operation): { encoded: SerializedOperation; bytes: number } {
		const encoded = this.serializer.encodeOperation(operation)
		return { encoded, bytes: Buffer.byteLength(JSON.stringify(encoded)) }
	}

	/** {@link encodeForWire} of an item of the stream, worked out once. */
	private wireOf(item: DeliverableOperation): { encoded: SerializedOperation; bytes: number } {
		if (item.wire?.operation === item.operation) return item.wire
		item.wire = { operation: item.operation, ...this.encodeForWire(item.operation) }
		return item.wire
	}

	/** What an item adds to a batch. A narrowing and a retraction carry no operation. */
	private wireBytes(item: DeliverableOperation): number {
		return item.retraction || item.accessNarrowing !== undefined ? 0 : this.wireOf(item).bytes
	}

	/**
	 * The download scope of a collection without access rules: the provider's grant for
	 * it (`{}` when the provider grants everything), or null when it is denied.
	 */
	private sessionDownlinkScope(collection: string): Record<string, unknown> | null {
		return sessionDownlinkScope(this.authContext, collection)
	}

	/** Live records of `collection` inside `scope` (none for a denied collection). */
	private async recordsMatching(
		collection: string,
		scope: Record<string, unknown> | undefined,
	): Promise<MaterializedRecord[]> {
		if (scope === undefined) return []
		const found = new Map<string, MaterializedRecord>()
		for (const branch of scopeBranches(scope)) {
			const equalities: Record<string, unknown> = {}
			let inField: { field: string; values: readonly unknown[] } | null = null
			for (const [field, predicate] of Object.entries(branch)) {
				const list =
					predicate !== null && typeof predicate === 'object' && !Array.isArray(predicate)
						? (predicate as { $in?: unknown }).$in
						: undefined
				// Only strings are pushed down to the store query (a store may not compare
				// other types, e.g. booleans on Postgres); everything is re-checked below.
				if (Array.isArray(list)) {
					if (inField === null && list.every((value) => typeof value === 'string')) {
						inField = { field, values: list }
					}
				} else if (typeof predicate === 'string') equalities[field] = predicate
			}
			const queries: Record<string, unknown>[] = inField
				? inField.values.map((value) => ({
						...equalities,
						[(inField as { field: string }).field]: value,
					}))
				: [equalities]
			for (const where of queries) {
				const rows = await this.store.queryCollection(collection, { where })
				for (const row of rows) {
					if (recordMatchesCollectionScope({ ...row, id: row.id }, branch)) {
						found.set(String(row.id), row)
					}
				}
			}
		}
		return [...found.values()]
	}

	/**
	 * Replace the grant of every access collection with the one the rules compile to.
	 * Downlink: the compiled read grant (a collection the user may not read is left
	 * out, which denies it). Uplink: unrestricted, because the write rules decide each
	 * write at decision time ({@link authorizeAccess}). Collections without rules keep
	 * the provider's grant; when the provider grants everything (an undefined map),
	 * they stay unrestricted.
	 */
	private withAccessGrant(
		downlink: ScopeMap | undefined,
		uplink: ScopeMap | undefined,
	):
		| { ok: true; downlink: ScopeMap | undefined; uplink: ScopeMap | undefined }
		| {
				ok: false
				failure: { ok: false; code: string; message: string; reason: string }
		  } {
		return applyAccessGrant(this.store.getSchema(), this.accessGrant, downlink, uplink)
	}

	/**
	 * True when this session's access rules cannot be judged right now: the store keeps
	 * no membership index, the store is rebuilding it (a schema change or a restore in
	 * progress), the handshake read the schema before it declared access rules (the
	 * read grant was never compiled, so the session would read and write those
	 * collections unchecked), or the index was rebuilt since the grant was compiled.
	 */
	private accessUnenforceable(): boolean {
		const current = this.store.getSchema()?.access
		// Read rules changed since the handshake (a deploy that tightened, widened, added or
		// removed them): the grant, the scopes and the client's held view follow the old
		// ones, so the session reconnects and is re-scoped under the new rules.
		if (
			this.accessRulesFingerprint !== undefined &&
			cachedAccessReadRulesFingerprint(current) !== this.accessRulesFingerprint
		) {
			return true
		}
		if (!current) return false
		if (!storeIndexesAccess(this.store)) return true
		if (this.store.isAccessIndexReady?.() === false) return true
		if (this.accessRulesRead && this.accessGrant === null) return true
		// A store without a synchronous view: what the last poll read stands in for it.
		if (!this.store.isAccessIndexReady && this.observedIndexState?.rebuilding) return true
		// The index was rebuilt since the grant was compiled: grant, intervals and the
		// client's held view are stale, and the new generation re-scopes it in full.
		if (this.accessGeneration === undefined) return false
		const generation = this.store.accessIndexGeneration
			? this.store.accessIndexGeneration()
			: this.observedIndexState?.generation
		return generation !== undefined && generation !== this.accessGeneration
	}

	/**
	 * Reads the index state after this session read its membership intervals and records
	 * it, so {@link accessUnenforceable} sees a rebuild that ran during the read. `before`
	 * (the read that set the session's generation) keeps a rebuild it saw in force.
	 */
	private async observeIndexStateAfterRead(before: AccessIndexState | undefined): Promise<void> {
		const after = await this.store.getAccessIndexState?.()
		this.observedIndexState = {
			generation: (after ?? before)?.generation ?? null,
			rebuilding: before?.rebuilding === true || after?.rebuilding === true,
		}
	}

	/**
	 * Closes this session when its access rules are no longer in force (see
	 * {@link accessUnenforceable}); the sync server calls it on every delivery poll and
	 * after a restore, so an idle session is not left on a stale grant.
	 *
	 * @param state - The index state the server just read (it stands in for stores that
	 *   keep no synchronous view of the generation)
	 *
	 * @returns True when the session was (or already is) refused
	 */
	checkAccessInForce(state?: { generation?: string | null; rebuilding?: boolean }): boolean {
		if (state) {
			this.observedIndexState = {
				generation: state.generation ?? null,
				rebuilding: state.rebuilding === true,
			}
		}
		return this.refuseIfAccessUnenforceable()
	}

	/**
	 * Closes a session whose access rules cannot be judged ({@link accessUnenforceable})
	 * and reports it: every message, relay, delivery push and batch, the handshake
	 * response, writes and side channels check it, so nothing is served or refused under
	 * rules that are not in force. A missing index is final; the others are retriable
	 * (the client reconnects and handshakes under the rules once they are ready).
	 *
	 * @returns True while access rules cannot be judged (closed or not)
	 */
	private refuseIfAccessUnenforceable(): boolean {
		if (!this.accessUnenforceable()) return false
		if (this.state === 'closed') return true
		if (this.store.getSchema()?.access && !storeIndexesAccess(this.store)) {
			this.sendError(
				'ACCESS_RULES_UNSUPPORTED_STORE',
				'This schema declares access rules, but the server store keeps no membership index.',
				false,
			)
			this.close('access rules unsupported by the store')
			return true
		}
		this.refuseAccessChanged()
		return true
	}

	/** Ends the session retriably: it reconnects and syncs under the rules in force. */
	private refuseAccessChanged(): void {
		if (this.state === 'closed') return
		this.sendError(
			'ACCESS_RULES_CHANGED',
			'The access rules or the membership index changed. Reconnect to sync under them.',
			true,
		)
		this.close('access rules not in force for this session')
	}

	private async handleOperationBatch(msg: OperationBatchMessage): Promise<void> {
		const applied: Operation[] = []
		const waiting = new Set(this.unansweredUploads)
		let answer: (() => void) | null = null
		try {
			answer = await this.ingestOperationBatch(msg, applied)
		} finally {
			// This one is answered by now, unless its answer waits for a retraction.
			for (const upload of answer === null ? [...this.unansweredUploads] : []) {
				if (!waiting.has(upload)) this.unansweredUploads.delete(upload)
			}
			// Relay only newly applied operations to other sessions (and hand them to the
			// server's onOperationsCommitted handlers). Also when the batch stopped early (the
			// session ended because a grant went away, or a store call failed): what it
			// committed before that is committed, and must not go unannounced.
			if (applied.length > 0) {
				try {
					this.onRelay?.(this.sessionId, applied)
				} catch (relayError) {
					// Logged, not thrown: a failure here must not hide the batch's own error (if
					// any), and the operations are committed regardless.
					const entry = {
						timestamp: Date.now(),
						level: 'error' as const,
						event: 'operations.relay_failed',
						sessionId: this.sessionId,
						count: applied.length,
						error: relayError instanceof Error ? relayError.message : String(relayError),
					}
					if (this.logger) this.logger.log(entry)
					else console.error('[kora] relaying committed operations failed', entry)
				}
			}
		}
	}

	/**
	 * Judge and apply one upload batch. Every operation it commits (with the side
	 * effects it derives) is pushed onto `applied` as soon as it is committed.
	 *
	 * @returns The answer to the client when it still has to wait, or null
	 */
	private async ingestOperationBatch(
		msg: OperationBatchMessage,
		applied: Operation[],
	): Promise<(() => void) | null> {
		// Refuse an oversized batch before decoding it or reading the store (RT-6). The
		// whole batch is refused and nothing is acknowledged, so a client that sent it
		// legitimately can split it and resubmit; no operation is lost.
		if (msg.operations.length > this.maxOpsPerBatch) {
			this.rejectedBatches += 1
			this.sendError(
				'BATCH_TOO_LARGE',
				`Operation batch "${msg.messageId}" holds ${String(msg.operations.length)} operations; the limit is ${String(this.maxOpsPerBatch)} per batch. Send smaller batches.`,
				false,
			)
			return null
		}
		if (this.historyState === 'rebase-required' && msg.operations.length > 0) {
			this.sendError(
				REBASE_REQUIRED,
				'The history on this server was replaced. Rebase onto it before uploading.',
				true,
			)
			return null
		}
		// Operations of any device, sent back because the replaced history lost them. Only while
		// the operator takes them back, and only those this session was told are missing.
		const resupplied =
			msg.resupply === true && this.historyState === 'followed' && this.offeredResupply
		// Per-field versions and fold state are server-authored only (scope-entry
		// operations, RT-27, W7). A device never sends them; one that does would forge
		// field precedence on its peers, so they are dropped before anything else sees
		// the operation.
		const operations = msg.operations.map((s) => {
			const {
				fieldVersions: _forged,
				foldState: _forgedFold,
				...op
			} = this.serializer.decodeOperation(s)
			return op
		})
		this.unansweredUploads.add(operations)
		let acknowledgedThrough = 0
		let canAdvanceAck = true
		let uniqueOperations = 0
		let duplicateOperations = 0
		let rejectedOperations = 0
		// Which of the batch's ids the server already holds, read once per batch and
		// before any other per-operation check. A device re-uploading its history (the
		// one-time upgrade re-upload, or an op its sequence repair renumbered under the
		// same id) must get a duplicate ack, never a rejection from today's authorization
		// or validators for an operation the server already accepted (RT-31).
		//
		// Rate limiting (RT-6, RT-39): the lookup is charged once per batch
		// (BATCH_LOOKUP_RATE_COST; the batch size is already capped), and an operation
		// the lookup finds stored costs nothing more: acknowledging it writes nothing and
		// reads nothing else. Every other operation is charged before anything touches
		// the store for it. So a device's upgrade re-upload of thousands of stored
		// operations is not cut off by RATE_LIMIT, while lookups still cost per batch.
		let stored: Map<string, StoredOperationKey> = new Map()
		let resolved: Map<string, OperationResolution> = new Map()
		let lookupCredit = 0
		if (operations.length > 0) {
			if (this.rateLimiter.allow(BATCH_LOOKUP_RATE_COST)) {
				lookupCredit = BATCH_LOOKUP_RATE_COST
				// Identifiers a store cannot hold are refused in the loop, never looked up (RT-65).
				const lookupable = operations.filter((op) => operationIdentifiersStorable(op))
				stored = await this.lookupStoredOperations(lookupable)
				resolved = await this.findResolutions(lookupable, stored)
			} else {
				this.rateLimitedOperations += operations.length
				this.sendRateLimited()
				canAdvanceAck = false
			}
		}

		// The author's own cascades / set-nulls of a delete in this batch (RT-69): the
		// server does not derive a second copy of an effect the author uploads itself.
		const authoredCopies = this.indexAuthoredSideEffectCopies(operations, resupplied)
		const deferredEffects: DeferredSideEffect[] = []
		const storedInBatch = new Set<string>()

		// A write put off for now stops an ordinary upload, so that the device's writes stay in order.
		// Among lost operations sent back it is only skipped: they are of many devices, and it would
		// keep every one behind it from returning, in every session. The device still owes it.
		const holdBack = (op: Operation): void => {
			if (resupplied) this.heldResupply.add(op.id)
			else canAdvanceAck = false
		}
		// While one is put off, a refusal of another may only mean that what it builds on is not
		// back yet (its record, its parent): it is not final until nothing is.
		const refuse = async (op: Operation, code: string, message: string): Promise<void> => {
			this.heldResupply.delete(op.id)
			if (resupplied && this.heldResupply.size > 0) {
				this.sendOperationRejected(op, code, message, true)
			} else {
				await this.refuseTerminally(op, code, message)
			}
		}

		for (const op of operations) {
			if (!canAdvanceAck) {
				continue
			}
			// Rules that came into force during an await of this batch: stop without judging
			// (or remembering a refusal of) the rest; the client resends after reconnecting.
			if (this.refuseIfAccessUnenforceable()) {
				canAdvanceAck = false
				continue
			}

			// An identifier holding U+0000 or a lone surrogate cannot be stored or looked up
			// (Postgres refuses it). Refused terminally without touching the store, so it
			// never fails the session (RT-65); nothing is recorded under such an id.
			if (!operationIdentifiersStorable(op)) {
				this.sendOperationRejected(
					op,
					INVALID_IDENTIFIER_CODE,
					`Operation "${String(op.id)}" has an identifier holding U+0000 or an unpaired UTF-16 surrogate. Identifiers must be well-formed strings.`,
					false,
				)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// Already stored (found by the batch lookup): a duplicate ack, free of charge,
			// but only for the SAME operation (RT-77). The stored copy is loaded and compared
			// on every field its id covers; an upload that reuses a stored id with any other
			// content is refused (non-retriable, logged as tampering) with no effect at all.
			const storedCopy = this.isStoredDuplicate(op, stored)
				? await this.loadStoredOperation(op, stored)
				: null
			if (storedCopy !== null) {
				const schema = this.store.getSchema()
				if (
					!(await isSameOperationAsStored(op, storedCopy, schema)) &&
					!(op.nodeId !== this.clientNodeId && (await isRewrittenEcho(op, storedCopy, schema)))
				) {
					this.refuseForgedDuplicate(op, storedCopy)
					rejectedOperations += 1
					acknowledgedThrough = op.sequenceNumber
					continue
				}
				await this.noteStoredElsewhere(op, stored)
				// A delete sent again (the batch that stored it failed later, or was never
				// acknowledged): any referential effect still undone is derived (or deferred
				// to the author's copies in this batch) now, so an effect deferred in memory
				// by a failed batch is never lost (RT-73). Judged on the STORED delete only.
				if (storedCopy.type === 'delete') {
					await this.resumeStoredDeleteEffects(storedCopy, authoredCopies, deferredEffects, applied)
				}
				storedInBatch.add(op.id)
				this.heldResupply.delete(op.id)
				duplicateOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// Already resolved for this device without being stored (RT-43, RT-47): the
			// original answer again, free of charge, and never a second judgement. A refused
			// operation stays refused even when the device lost its rejection marker (a
			// restored copy): re-running authorization and validators against today's state
			// could apply a write the server refused. An ignored one is not handed to the
			// validator again (its out-of-band effect must not repeat).
			const resolution = resolved.get(op.id)
			if (resolution) {
				if (resolution.outcome === 'refused') {
					this.sendOperationRejected(
						op,
						resolution.code ?? RESTRICTED_REJECTION_CODE,
						resolution.message ?? 'This operation was refused earlier.',
						false,
					)
					rejectedOperations += 1
				} else {
					duplicateOperations += 1
				}
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// Charge the rate limiter before anything that touches the store (RT-6): a
			// refused operation (foreign node, out of scope) still costs a store read, so
			// it must count against the budget like an accepted one. The batch's lookup
			// unit pays for its first such operation, so a batch of N new operations costs
			// N, exactly as before, and a batch of stored duplicates costs one.
			if (lookupCredit > 0) {
				lookupCredit -= 1
			} else if (!this.rateLimiter.allow(1)) {
				this.rateLimitedOperations += 1
				this.sendRateLimited()
				canAdvanceAck = false
				continue
			}

			// A session may only upload its own device's operations. A foreign nodeId
			// would let one peer advance another device's version-vector entry and make
			// that device skip uploading its real writes. The ack does not advance over a
			// foreign op: its sequence number is not in this client's sequence space.
			const foreign = op.nodeId !== this.clientNodeId
			if (
				foreign &&
				resupplied &&
				op.timestamp.nodeId === op.nodeId &&
				!(this.resupplyOpen() && this.awaitedResupply.has(op.id))
			) {
				// Not final: the client offers it again, now or in its next session.
				this.sendOperationRejected(
					op,
					HISTORY_NOT_ACCEPTED,
					this.resupplyOpen()
						? `Operation "${op.id}" is another device's and was not offered to this server first.`
						: `Operation "${op.id}" is another device's, and this server no longer takes those back.`,
					true,
				)
				rejectedOperations += 1
				continue
			}
			if ((foreign && !resupplied) || op.timestamp.nodeId !== op.nodeId) {
				// A client may echo back another device's operation that the server itself
				// delivered (its delta is computed against the handshake-time vector). That
				// op is already stored under its id, so accepting it as a duplicate writes
				// nothing and cannot advance any vector: treat it exactly like a duplicate.
				if (await this.isStoredOperation(op, stored)) {
					duplicateOperations += 1
					acknowledgedThrough = op.sequenceNumber
					continue
				}
				this.sendOperationRejected(
					op,
					'NODE_ID_MISMATCH',
					`Operation "${op.id}" claims node "${op.nodeId}" (timestamp node "${op.timestamp.nodeId}") but this session is node "${String(this.clientNodeId)}". A client may only upload operations it authored.`,
					false,
				)
				rejectedOperations += 1
				continue
			}

			// This device's own operation, already stored under its id (content-addressed,
			// so the same write): nothing to judge or write again. It was authorized and
			// validated when first accepted; re-judging it now could refuse a write the
			// server holds and make the device roll it back.
			// The (node, sequence) may differ from the stored one: the client's sequence
			// repair renumbers a legacy duplicate and keeps its id.
			// A custom store without the batch lookup is asked per op by (node, sequence).
			if (
				stored.get(op.id)?.nodeId === op.nodeId ||
				(!this.store.findStoredOperations && (await this.isStoredOperation(op, stored)))
			) {
				await this.noteStoredElsewhere(op, stored)
				storedInBatch.add(op.id)
				this.heldResupply.delete(op.id)
				duplicateOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// What another device sent back is judged exactly as if this session had written it,
			// and its content must match its id: that is all that vouches for it. A refusal is
			// not remembered, so the author can still send it under its own rights.
			if (foreign && isSealed(op)) {
				await refuse(
					op,
					HISTORY_NOT_VERIFIABLE,
					`Operation "${op.id}" is another device's sealed operation, which the server can't check. Only the device that wrote it can send it back.`,
				)
				rejectedOperations += 1
				continue
			}

			const authorization = await this.authorizeClientOperation(op)
			if (!authorization.allowed) {
				await refuse(
					op,
					authorization.code,
					authorization.code === 'SCOPE_VIOLATION'
						? `${authorization.message} Refresh scopes before creating or explicitly resubmitting an authorized operation.`
						: authorization.message,
				)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			const refuseTimestamp = (): void => {
				const message = `Operation "${op.id}" timestamp is too far in the future`
				if (foreign) {
					this.sendOperationRejected(op, INVALID_TIMESTAMP_CODE, message, true)
					rejectedOperations += 1
				} else {
					// For the session, not the operation: the device measures its clock again when
					// it reconnects and re-stamps the operation, however old its release is.
					this.sendError(INVALID_TIMESTAMP_CODE, message, false)
				}
				holdBack(op)
			}
			const stamped = await validateForStore(this.store, op)
			if (!stamped.valid && stamped.code === INVALID_TIMESTAMP_CODE) {
				refuseTimestamp()
				continue
			}

			// An oversized operation is refused on its own, terminally, and the ack moves
			// past it (RT-86): a session-level error would stop acknowledging the batch, and
			// the device would re-send it every session, so none of its later writes would
			// ever reach the server. The device records the refusal (sync:operation-rejected).
			const sizeCheck = validateOperationSize(op, this.maxOperationBytes)
			if (!sizeCheck.valid) {
				await refuse(
					op,
					OPERATION_TOO_LARGE_CODE,
					`${sizeCheck.message ?? `Operation "${op.id}" is too large.`} Store large content as a blob, or raise maxOperationBytes on the server and the client together.`,
				)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// Content-hash verification (CORE-1, protocol v2) runs on the operation exactly
			// as uploaded, BEFORE any schema transform (which rewrites data) and before any
			// validator or store sees it. Only plaintext version-2 ids are verified here: an
			// envelope's id covers the plaintext, which only the clients can check (they do,
			// after decryption), and a version-1 id never covered every field.
			const integrity = await this.checkUploadIntegrity(op)
			if (integrity !== null) {
				await refuse(op, integrity.code, integrity.message)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			if (foreign) {
				// Remembers how far the author itself had sent its operations, and keeps its node
				// claimable: it may never have connected since the restore, and history without an
				// owner can't be claimed (RT-5).
				const authorThrough = (await this.store.reserveNodeForAuthor?.(op.nodeId)) ?? 0
				if (
					!Number.isSafeInteger(op.sequenceNumber) ||
					op.sequenceNumber < 1 ||
					op.sequenceNumber > authorThrough + MAX_RESUPPLIED_SEQUENCE_GAP
				) {
					// Stored, it would use up the author's sequence numbers: the author continues
					// above the highest one the server holds.
					await refuse(
						op,
						IMPLAUSIBLE_SEQUENCE,
						`Operation "${op.id}" has sequence number ${String(op.sequenceNumber)}, too far above ${String(authorThrough)}, the last one its own device sent. Only that device can send it.`,
					)
					rejectedOperations += 1
					continue
				}
			}

			// Transforms at fold time (RT-84): the operation is stored exactly as uploaded
			// (plus the hash version the server verified, and a beta.12 clear made explicit,
			// both identical under its id), never as a transformed rewrite under its id.
			// Authorization, validators and constraint checks judge its view in the server
			// schema; every store folds that same view.
			const storedOp = this.declareVerifiedHashVersion(op)
			const view = this.schemaView(storedOp)
			if (!view.ok) {
				await refuse(op, view.code, view.message)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}
			const serverOp = view.op

			// Server-side adjudication of untrusted client operations. Runs after
			// the built-in guards and before materialization, so a rejected op never
			// enters the authoritative log and never relays to other clients.
			if (this.validateOperation && this.koraContext) {
				let decision: Awaited<ReturnType<OperationValidator>>
				try {
					decision = await this.validateOperation(serverOp, {
						auth: this.authContext,
						kora: this.koraContext,
					})
				} catch (error) {
					// A throwing validator must not crash ingestion or silently accept.
					// Treat it as a retriable rejection so the submitter can try again.
					// What it threw may be a database error, so only the log gets it.
					this.logger?.log({
						timestamp: Date.now(),
						level: 'error',
						event: 'session.validator_failed',
						sessionId: this.sessionId,
						nodeId: this.clientNodeId ?? undefined,
						error: error instanceof Error ? error.message : String(error),
						details: { operationId: op.id, collection: op.collection },
					})
					this.sendOperationRejected(
						serverOp,
						'VALIDATION_ERROR',
						'validateOperation failed on the server; see its log. The write will be sent again.',
						true,
					)
					holdBack(op)
					continue
				}
				if (decision.action === 'reject') {
					const retriable = decision.retriable ?? isRetriableRejection(decision.code)
					if (retriable) {
						this.sendOperationRejected(serverOp, decision.code, decision.message, true)
					} else {
						await refuse(serverOp, decision.code, decision.message)
					}
					rejectedOperations += 1
					if (retriable) {
						holdBack(op)
					} else {
						acknowledgedThrough = op.sequenceNumber
					}
					continue
				}
				if (decision.action === 'ignore') {
					// The server took responsibility out of band; do not materialize the
					// raw op and do not reject. The batch ack lets the client drop it.
					// Recorded first, durably: the handshake then counts its sequence as
					// resolved, and a resubmission is acknowledged without being handed to
					// the validator again (RT-43). Another device's is not: this session's rights
					// decided it, and its author must still be able to send it under its own.
					this.heldResupply.delete(op.id)
					if (foreign) this.ignoredResupply.add(op.id)
					else await this.recordResolution(op, 'ignored', null, null)
					acknowledgedThrough = op.sequenceNumber
					continue
				}
				// action === 'accept' falls through to normal materialization.
			}

			// What the write points at (foreign-key parents, blob content) must be inside
			// what this writer may read (RT-11, RT-13).
			const references = await this.authorizeReferences(serverOp)
			if (!references.allowed) {
				await refuse(serverOp, references.code, references.message)
				rejectedOperations += 1
				acknowledgedThrough = op.sequenceNumber
				continue
			}

			// Re-check authorization inside the store's apply critical section against the
			// row as it is at commit time, so a concurrent ownership change or same-id
			// insert cannot slip in between the pre-check above and this write.
			const uplinkScopes = this.uplinkScopes()
			// Side effects are judged with the memberships read before the apply; the
			// primary write reads them inside the store's critical section.
			const effectParts = await this.readAccessIntervalParts()
			// A store that cannot check grant liveness at commit time: grants authorize no
			// write, effects included (fail closed); memberships still do.
			const grantsForWrites = this.store.reportsLiveGroups === true
			const effectGranted = grantsForWrites ? effectParts.granted : []
			const effectIntervals = [...effectParts.stored, ...effectGranted]
			// Every grant the session holds counts, not only those the effects used: the
			// reference check above judged against the compiled read grant, which holds them
			// all, so any of them gone at commit time ends the session (the write is resent).
			const effectGrantGroups = grantsForWrites
				? this.grantedIntervals.map((interval) => interval.group)
				: []
			let grantGoneDuringWrite = false
			// Everything this apply commits lands in `applied` as it commits (the primary, then
			// its side effects and corrections), so a later step that throws cannot leave a
			// committed operation unrelayed and unreported.
			const applyResult = await applyServerOperation(this.store, storedOp, undefined, {
				committed: applied,
				view: serverOp,
				authorize: (stored, context) => {
					const scoped = authorizeUplinkWrite(serverOp, stored, uplinkScopes)
					if (!scoped.allowed) return scoped
					// Side effects were judged with the grants read before the apply: one whose
					// group is no longer live here may have admitted one, so the write is refused
					// (fail closed) rather than committing effects on a deleted group.
					// A store that does not report liveness honors no grant: fail closed.
					const liveGroups = (grantsForWrites ? context.liveGroups : undefined) ?? new Set<string>()
					// A grant that expired since the checks counts as lost too.
					const commitNow = Date.now()
					const expiredGrant = this.grantedIntervals.some(
						(interval) => interval.expiresAt !== null && interval.expiresAt <= commitNow,
					)
					if (
						(grantsForWrites && expiredGrant) ||
						effectGrantGroups.some((group) => !liveGroups.has(group))
					) {
						// Not the writer's doing: the session ends (below) and the client resends
						// the write once re-scoped, instead of it being refused for good.
						grantGoneDuringWrite = true
						return {
							allowed: false,
							code: 'ACCESS_DENIED',
							message: 'A group this session was granted was deleted meanwhile.',
						}
					}
					// Capability grants count only for groups live in this same critical section,
					// so a write is ordered against the group's deletion (as members' are).
					const granted = this.grantedIntervals.filter((interval) => liveGroups.has(interval.group))
					return this.accessDecision(
						serverOp,
						stored,
						[...context.memberships, ...granted],
						context.resulting,
					)
				},
				// Access rules judge the record exactly as the fold stores it, folded by the store
				// in this same critical section (atomic intents compose per field).
				...(this.accessRulesApply(serverOp.collection) ? { previewResult: true } : {}),
				...(this.accessPrincipal.userId !== null && this.store.getSchema()?.access
					? { membershipsFor: this.accessPrincipal.userId }
					: {}),
				...(this.grantedGroups.size > 0 && this.store.getSchema()?.access
					? {
							liveGroupsOf: [...this.grantedGroups],
							// A granted group deleted since the handshake read the grants (even if
							// restored) no longer grants this session anything: it re-scopes first.
							...(Number.isFinite(this.grantsReadAtSeq)
								? { liveGroupsSince: this.grantsReadAtSeq }
								: {}),
						}
					: {}),
				// Cascades and set-nulls of a delete are judged against the same scope (RT-10)
				// and, in access collections, the child's own rules.
				authorizeSideEffect: (effect, stored) => {
					const scoped = authorizeUplinkWrite(effect, stored, uplinkScopes)
					if (!scoped.allowed) return scoped
					return this.accessDecision(effect, stored, effectIntervals)
				},
				// A client without the sequence-reservation capability may legitimately
				// produce two operations under one sequence: store the pair (RT-37).
				legacySequenceWriter: !this.sequenceReservation,
				onLegacySequencePair: (pair) => this.recordLegacySequencePair(pair),
				isAuthoredSideEffect: (effect) =>
					(authoredCopies.get(serverOp.id) ?? []).some((copy) =>
						isAuthoredCopyOfSideEffect(copy, serverOp.id, effect),
					),
			})
			for (const effect of applyResult.deferredSideEffects ?? []) {
				const copyIds = (authoredCopies.get(serverOp.id) ?? [])
					.filter((copy) => isAuthoredCopyOfSideEffect(copy, serverOp.id, effect))
					.map((copy) => copy.id)
				deferredEffects.push({ parent: storedOp, effect, copyIds })
			}
			if (applyResult.rejection && grantGoneDuringWrite) {
				this.terminate('SCOPE_CHANGED')
				return null
			}
			if (applyResult.rejection?.code === INVALID_TIMESTAMP_CODE) {
				// Fine a moment ago, above: this server's clock was set back in between. That says
				// nothing about the write, so it is neither refused for good nor left waiting.
				refuseTimestamp()
				continue
			}
			if (applyResult.rejection) {
				// A SEQUENCE_CONFLICT is not final: the client renumbers the operation and
				// resubmits it under the same id, so it is never remembered as refused.
				if (
					applyResult.rejection.retriable ||
					applyResult.rejection.code === SEQUENCE_CONFLICT_CODE
				) {
					this.sendOperationRejected(
						serverOp,
						applyResult.rejection.code,
						applyResult.rejection.message,
						applyResult.rejection.retriable,
					)
				} else {
					await refuse(serverOp, applyResult.rejection.code, applyResult.rejection.message)
				}
				rejectedOperations += 1
				if (applyResult.rejection.retriable) {
					holdBack(op)
				} else {
					acknowledgedThrough = op.sequenceNumber
				}
				continue
			}
			if (applyResult.result === 'applied') {
				storedInBatch.add(op.id)
				this.heldResupply.delete(op.id)
				uniqueOperations += 1
				acknowledgedThrough = op.sequenceNumber
			} else {
				storedInBatch.add(op.id)
				this.heldResupply.delete(op.id)
				duplicateOperations += 1
				acknowledgedThrough = op.sequenceNumber
			}
		}

		// Derive the server's copy of every deferred effect whose authored copy did not
		// end up stored (refused, rate-limited, or not reached in this batch): the
		// referential effect of an applied delete is never left undone (RT-69).
		await this.deriveUncoveredSideEffects(deferredEffects, storedInBatch, applied)

		if (operations.length > 0) {
			this.emitter?.emit({
				type: 'sync:received',
				operations,
				batchSize: operations.length,
				uniqueOperations,
				duplicateOperations,
				rejectedOperations,
			})
		}

		// This device's own upload, in sequence order: what others sent back below it is settled.
		if (
			this.authorThrough !== null &&
			msg.resupply !== true &&
			acknowledgedThrough > this.authorThrough &&
			this.clientNodeId !== null
		) {
			this.authorThrough = acknowledgedThrough
			await this.store.advanceAuthorThrough?.(this.clientNodeId, acknowledgedThrough)
		}

		// Send acknowledgment
		const lastOp = operations[operations.length - 1]
		const ack: SyncMessage = {
			type: 'acknowledgment',
			messageId: generateUUIDv7(),
			acknowledgedMessageId: msg.messageId,
			lastSequenceNumber: lastOp ? Math.min(acknowledgedThrough, lastOp.sequenceNumber) : 0,
		}
		const answer = (): void => {
			this.unansweredUploads.delete(operations)
			this.sendToClient(ack)
		}
		// Written by this device, and stored before this upload came: see `retractOwnWrites`.
		const again = operations.filter(
			(op) => op.nodeId === this.clientNodeId && storedInBatch.has(op.id) && stored.has(op.id),
		)
		if (this.clientDeliveryWatermark !== null && again.length > 0) {
			const leaving = await this.leavingWrites(again, stored)
			if (leaving.length > 0) {
				void this.retractOwnWrites(again, stored, leaving, answer)
				return answer
			}
		}
		answer()
		return null
	}

	/**
	 * For each delete of this session's node in an upload batch, the batch's later
	 * operations of the same node that name it as a causal parent: candidates for the
	 * author's own copies of its cascades and set-nulls (RT-69). Indexed by the delete's
	 * id, in the server's schema (field names as the server derives effects).
	 */
	private indexAuthoredSideEffectCopies(
		operations: Operation[],
		resupplied: boolean,
	): Map<string, Operation[]> {
		const copies = new Map<string, Operation[]>()
		const deletes = new Set<string>()
		for (const op of operations) {
			if (op.nodeId !== this.clientNodeId && !resupplied) continue
			const parents = op.causalDeps.filter((dep) => deletes.has(dep))
			if (parents.length > 0) {
				const view = this.schemaView(op)
				if (view.ok) {
					for (const parent of parents) {
						copies.set(parent, [...(copies.get(parent) ?? []), view.op])
					}
				}
			}
			if (op.type === 'delete') deletes.add(op.id)
		}
		return copies
	}

	/**
	 * The referential effects of a delete that arrived again as a stored duplicate and
	 * are still undone (RT-73): effects the author covers later in this batch are
	 * deferred like a fresh delete's (derived after the batch unless a copy is stored);
	 * the rest are derived now. Derived ids are deterministic, so a concurrent retry or
	 * another instance stores the same operations.
	 *
	 * @param committed - Receives each derived operation as soon as it is committed
	 */
	private async resumeStoredDeleteEffects(
		op: Operation,
		authoredCopies: Map<string, Operation[]>,
		deferredEffects: DeferredSideEffect[],
		committed: Operation[],
	): Promise<void> {
		const view = this.schemaView(op)
		if (!view.ok) return
		const serverDelete = view.op
		const uplinkScopes = this.uplinkScopes()
		// The delete was authorized and committed: its effects are its consequences, judged
		// with every grant the credential names (a grant whose group this delete removed
		// still counts), so recovery never leaves the delete without them.
		const stored = (await this.readAccessIntervalParts()).stored
		const intervals = [
			...stored,
			...grantIntervals(this.validGrants(), this.accessPrincipal.userId),
		]
		const effects = await undoneSideEffectsOfStoredDelete(
			this.store,
			serverDelete,
			(effect, row) => {
				const scoped = authorizeUplinkWrite(effect, row, uplinkScopes)
				if (!scoped.allowed) return scoped
				return this.accessDecision(effect, row, intervals)
			},
		)
		const derive: SideEffectOp[] = []
		for (const effect of effects) {
			const copyIds = (authoredCopies.get(serverDelete.id) ?? [])
				.filter((copy) => isAuthoredCopyOfSideEffect(copy, serverDelete.id, effect))
				.map((copy) => copy.id)
			if (copyIds.length > 0) deferredEffects.push({ parent: serverDelete, effect, copyIds })
			else derive.push(effect)
		}
		if (derive.length > 0) {
			await deriveServerSideEffects(this.store, serverDelete, derive, committed)
		}
	}

	/**
	 * Derive the server's copy of each deferred side effect unless one of the author's
	 * copies is stored (applied or already held). A store with the batch lookup is asked
	 * again, so a copy stored by a concurrent session counts too.
	 */
	private async deriveUncoveredSideEffects(
		deferred: DeferredSideEffect[],
		storedInBatch: Set<string>,
		committed: Operation[],
	): Promise<void> {
		if (deferred.length === 0) return
		const unresolved = [
			...new Set(deferred.flatMap((d) => d.copyIds).filter((id) => !storedInBatch.has(id))),
		]
		const storedElsewhere: Map<string, unknown> =
			unresolved.length > 0 ? await this.findStoredOperationIds(unresolved) : new Map()
		for (const { parent, effect, copyIds } of deferred) {
			if (copyIds.some((id) => storedInBatch.has(id) || storedElsewhere.has(id))) continue
			await deriveServerSideEffects(this.store, parent, [effect], committed)
		}
	}

	/** {@link ServerStore.findStoredOperations} by id; empty without it or on a failed read. */
	private async findStoredOperationIds(ids: string[]): Promise<Map<string, unknown>> {
		if (!this.store.findStoredOperations) return new Map()
		try {
			return await this.store.findStoredOperations(ids)
		} catch (error) {
			console.warn(
				`[kora] findStoredOperations failed; deriving the server's side effects: ${error instanceof Error ? error.message : String(error)}`,
			)
			return new Map()
		}
	}

	/**
	 * The operation as the server schema reads it (transforms at fold time, RT-84): the
	 * view authorization, validators, constraint checks and scope filters judge, and the
	 * one the server stores fold (core `operationSchemaView`, same transforms). Never
	 * stored: the store keeps the operation as uploaded. An envelope operation is opaque
	 * to the server (NEW-ENC-1) and judged as is; devices transform after decryption.
	 */
	private schemaView(
		op: Operation,
	): { ok: true; op: Operation } | { ok: false; code: string; message: string } {
		let view: Operation | null
		try {
			view = operationSchemaView(op, this.schemaVersion, this.operationTransforms)
		} catch (error) {
			return {
				ok: false,
				code: SCHEMA_TRANSFORM_INVALID_CODE,
				message: `Operation "${op.id}" cannot be read in server schema v${this.schemaVersion}: ${error instanceof Error ? error.message : String(error)}`,
			}
		}
		if (view === null) {
			return {
				ok: false,
				code: 'SCHEMA_TRANSFORM_UNAVAILABLE',
				message: `Operation "${op.id}" cannot be transformed from schema v${op.schemaVersion} to server schema v${this.schemaVersion}.`,
			}
		}
		return { ok: true, op: view }
	}

	/**
	 * Integrity checks on an uploaded operation before anything else judges it:
	 * - a version-2 plaintext id must be the content hash (`INVALID_OPERATION_ID`);
	 * - an unknown declared hash version is refused the same way;
	 * - with required encryption, a data-bearing plaintext operation is refused
	 *   (`PLAINTEXT_REJECTED`) unless the plaintext migration window is open.
	 *
	 * @returns null when the operation passes, or the refusal
	 */
	private async checkUploadIntegrity(
		op: Operation,
	): Promise<{ code: string; message: string } | null> {
		// Defense in depth: the handshake already refused a server node id (RT-61).
		if (this.isServerAuthorNodeId(op.nodeId)) {
			return {
				code: 'INVALID_NODE_ID',
				message: `Operation "${op.id}" is authored by "${op.nodeId}", a server node id. A device may never upload operations under one.`,
			}
		}
		// A delete removes a record: it carries no data, no base, no atomic intent and no
		// server-authored metadata. Real clients write `data: null, previousData: null`
		// (their id covers exactly that), so anything else is attacker-supplied content that
		// would be relayed to every member who may read the record (and a forged
		// `previousData` would steer the history gate). Refused, not stripped: the id covers
		// the body, and a stripped copy would no longer match it.
		if (op.type === 'delete' && uploadedDeleteCarriesPayload(op)) {
			return {
				code: INVALID_DELETE_PAYLOAD,
				message: `Operation "${op.id}" is a delete that carries a payload (data, previousData or atomicOps). A delete names only the record it removes. It is refused and never stored or relayed.`,
			}
		}
		const declared = op.hashVersion
		if (declared !== undefined && declared !== 1 && declared !== 2) {
			return {
				code: INVALID_OPERATION_ID,
				message: `Operation "${op.id}" declares unknown content-hash version ${String(declared)}. Upgrade the server or the client so both speak the same protocol version.`,
			}
		}
		if (op.encrypted === undefined) {
			if (
				this.encryptionPolicy.required &&
				!this.encryptionPolicy.allowPlaintextMigration &&
				(op.data !== null || op.previousData !== null)
			) {
				return {
					code: PLAINTEXT_REJECTED,
					message: `Operation "${op.id}" is plaintext but this server requires end-to-end encryption. Enable sync encryption on the client, or open a plaintext migration window (encryption.allowPlaintextMigration) on the server.`,
				}
			}
			// A protocol-1 encrypted payload: its id covers the plaintext, which the server
			// never sees, so it cannot be checked here (the receivers refuse the format).
			if (
				SyncEncryptor.isEncryptedPayload(op.data) ||
				SyncEncryptor.isEncryptedPayload(op.previousData)
			) {
				return null
			}
			// Every plaintext id is verified, version 1 included (RT-64): an operation that
			// declares no version must carry its version-1 (or version-2) content hash, so
			// omitting `hashVersion` skips nothing and no client stores an op under a chosen id.
			const integrity = await verifyInboundOperation(op, {
				encrypted: false,
				absentVersion: 'verify-ids',
				schema: this.store.getSchema(),
			})
			if (
				integrity.ok &&
				integrity.matchedVersion !== undefined &&
				integrity.declarable !== false
			) {
				this.matchedHashVersions.set(op, integrity.matchedVersion)
			}
			if (integrity.ok && integrity.restoredData !== undefined) {
				this.restoredLegacyData.set(op, integrity.restoredData)
			}
			// Every replica folds a version-1 update in its canonical body: a previousData key
			// absent from data is a clear (core canonicalizeLegacyOperation). beta.12 only
			// ever produced that shape from `undefined` members, whose id covers the clear;
			// an id that verifies WITHOUT the clear names a body no beta.12 wrote, and storing
			// it would let authorization judge one body while every fold applies another.
			if (
				integrity.ok &&
				declared === undefined &&
				integrity.restoredData === undefined &&
				canonicalizeLegacyOperation(op) !== op
			) {
				return {
					code: INVALID_OPERATION_ID,
					message: `Operation "${op.id}" is a version-1 update whose previousData names fields its data lacks, but its id does not cover clearing them. No Kora client writes this shape; it is refused and never stored or relayed.`,
				}
			}
			if (!integrity.ok) {
				return {
					code: INVALID_OPERATION_ID,
					message:
						declared === 2
							? `Operation "${op.id}" does not match its content hash (hash version 2): its id, data, previousData, sequenceNumber, causalDeps or schemaVersion was altered after it was created. It is refused and never stored or relayed.`
							: `Operation "${op.id}" does not match its content hash (hash version 1: type, collection, recordId, data, timestamp, nodeId, atomicOps): its id was not computed from its content, or the content was altered. It is refused and never stored or relayed.`,
				}
			}
		}
		return null
	}

	/** Sync protocol version the client declared in its handshake. */
	getClientProtocolVersion(): number {
		return this.clientProtocolVersion
	}

	/**
	 * The operation as the server stores it: an undeclared plaintext id this server
	 * verified declares the version it matched (1, or 2 when the declaration was lost),
	 * so receivers verify it too (RT-64). An absent version is left only on ids nobody
	 * could verify (protocol-1 encrypted payloads, server-side transforms).
	 */
	private declareVerifiedHashVersion(op: Operation): Operation {
		if (op.hashVersion !== undefined) return op
		const matched = this.matchedHashVersions.get(op)
		// A beta.12 update that cleared fields with `undefined` is stored with those fields
		// `null` (RT-71): what the writer applied, and the same version-1 hash.
		const restored = this.restoredLegacyData.get(op)
		const content = restored === undefined ? op : { ...op, data: restored }
		return matched === undefined ? content : { ...content, hashVersion: matched }
	}

	/**
	 * True for a node id that is (or was) the server's own: the `kora:` namespace, the
	 * store's node id, and every id the server advertises or folds as authoritative
	 * (other instances, legacy server node ids, configured extras). No device may use one
	 * (RT-61), whether or not it has history yet.
	 */
	private isServerAuthorNodeId(nodeId: string): boolean {
		if (nodeId.startsWith(RESERVED_PRINCIPAL_PREFIX)) return true
		if (nodeId === this.store.getNodeId()) return true
		if (this.serverAuthoritativeNodeIds().includes(nodeId)) return true
		// Every id the deployment ever held authoritative, revoked ones included (RT-81):
		// devices may still hold it as authoritative (until they learn the revocation).
		if (this.store.getEverAuthoritativeNodeIds?.().includes(nodeId)) return true
		return this.store.getAuthoritativeNodeIds?.().includes(nodeId) ?? false
	}

	/**
	 * The authoritative ids a handshake advertises (RT-75): only explicit ones (legacy
	 * server node ids, configured extras). Every `kora:server:` id is authoritative by
	 * prefix on every replica, and listing instance ids would make the list differ per
	 * instance and per start, which devices would have to treat as news.
	 */
	/** The handshake's explicit revocations (RT-81), when the deployment has any. */
	private advertisedRevocations(): { revokedAuthoritativeNodeIds?: string[] } {
		const revoked = (this.store.getRevokedAuthoritativeNodeIds?.() ?? []).filter(
			(id) => !isServerNodeId(id),
		)
		return revoked.length > 0 ? { revokedAuthoritativeNodeIds: revoked } : {}
	}

	private advertisedAuthoritativeNodeIds(): string[] {
		return [...new Set(this.serverAuthoritativeNodeIds())].filter((id) => !isServerNodeId(id))
	}

	/** Node ids this server authors operations under (protocol v2 handshake response). */
	private serverAuthoritativeNodeIds(): string[] {
		if (this.authoritativeNodeIds !== null) return [...this.authoritativeNodeIds]
		// Exactly the ids the server stores fold with (seam 3): a client that folded with
		// a different set would resolve `merge('server-authoritative')` differently.
		return this.store.getAuthoritativeNodeIds?.() ?? [this.store.getNodeId()]
	}

	/**
	 * Refuse a client below this server's sync protocol (Kora <= beta.12). Its operation
	 * ids and encrypted payloads cannot be verified, so nothing it sends is safe to accept.
	 * The refusal happens before authentication and is not retriable.
	 */
	private refuseLegacyProtocol(nodeId: unknown): void {
		const message = `This client speaks sync protocol ${String(this.clientProtocolVersion)}; this server requires protocol ${String(SYNC_PROTOCOL_VERSION)}. Update the app to Kora 1.0.0-beta.13 or later.`
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.protocol_refused',
			sessionId: this.sessionId,
			nodeId: typeof nodeId === 'string' ? nodeId : undefined,
			details: {
				code: PROTOCOL_VERSION_UNSUPPORTED,
				clientProtocolVersion: this.clientProtocolVersion,
				serverProtocolVersion: SYNC_PROTOCOL_VERSION,
			},
		})
		this.sendError(PROTOCOL_VERSION_UNSUPPORTED, message, false)
		this.close('unsupported protocol version')
	}

	/** The in-scope operations a version-vector client is missing (not yet sent). */
	private async collectDeltaOperations(clientVector: Map<string, number>): Promise<Operation[]> {
		const serverVector = await this.readServerVector()
		const missing: Operation[] = []
		// A replayed delete (preceding a stale write of another node) can be met again in its
		// own node's range; the delta carries each operation once (a duplicate id would read
		// as a cycle to the topological sort).
		const collected = new Set<string>()
		const collect = (operation: Operation): void => {
			if (collected.has(operation.id)) return
			collected.add(operation.id)
			missing.push(operation)
		}
		const tombstones = newTombstonePass()

		for (const [nodeId, serverSeq] of serverVector) {
			const clientSeq = clientVector.get(nodeId) ?? 0
			// A legacy pair (two operations under one (node, sequence), RT-37) at or below
			// the client's entry: the client may hold only one of them, and the range read
			// below starts above its entry, so both are sent again (RT-48). The client
			// dedups by id; pairs are few (legacy writers only), so the resend is small.
			const pairs =
				clientSeq > 0 && this.store.getSequencePairOperations
					? await this.store.getSequencePairOperations(nodeId, Math.min(clientSeq, serverSeq))
					: []
			if (serverSeq > clientSeq || pairs.length > 0) {
				const range =
					serverSeq > clientSeq
						? await this.store.getOperationRange(nodeId, clientSeq + 1, serverSeq)
						: []
				const ops = [...pairs, ...range]
				const snapshots = await this.scopeSnapshotsFor(ops)
				for (const op of ops) {
					const snapshot = snapshots.get(op.id) ?? null
					const tombstone =
						snapshot?.deleted === true
							? await this.tombstoneDelivery(op, null, snapshot, null, tombstones)
							: null
					if (tombstone !== null) {
						// The record is deleted after `op`: see tombstoneDelivery.
						if (tombstone.deletion) collect(tombstone.deletion)
						if (tombstone.sendOperation) collect(tombstone.redacted ?? op)
						continue
					}
					if (await this.operationVisibleToClient(op, snapshot)) {
						const entry = await this.withheldEntryFor(
							op,
							null,
							null,
							await this.scopeEntryFor(op, snapshot),
						)
						if (entry) collect(entry)
						collect(op)
					}
				}
			}
		}
		return (await this.cutUnprovablePayloads(missing)).filter((op): op is Operation => op !== null)
	}

	/** Send a collected version-vector delta in paginated, cursor-carrying batches. */
	private sendCollectedDelta(missing: Operation[]): void {
		if (missing.length === 0) {
			const emptyBatch: SyncMessage = {
				type: 'operation-batch',
				messageId: generateUUIDv7(),
				operations: [],
				isFinal: true,
				batchIndex: 0,
				totalBatches: 1,
			}
			this.sendToClient(emptyBatch)
			return
		}

		const sorted = topologicalSort(missing)
		const afterCursor = sliceOperationsAfterCursor(sorted, this.resumeDeltaCursor)
		if (afterCursor.length === 0) {
			const emptyBatch: SyncMessage = {
				type: 'operation-batch',
				messageId: generateUUIDv7(),
				operations: [],
				isFinal: true,
				batchIndex: this.resumeDeltaCursor?.batchIndex ?? 0,
				totalBatches: 1,
			}
			this.sendToClient(emptyBatch)
			return
		}

		const batches: Operation[][] = []
		let batchBytes = 0
		for (const operation of afterCursor) {
			const { bytes } = this.encodeForWire(operation)
			const batch = batches[batches.length - 1]
			if (!batch || batch.length >= this.batchSize || batchBytes + bytes > this.pace.bytes) {
				batches.push([operation])
				batchBytes = bytes
			} else {
				batch.push(operation)
				batchBytes += bytes
			}
		}
		const totalBatches = batches.length
		for (const [i, batchOps] of batches.entries()) {
			const serializedOps = batchOps.map((op) => this.serializer.encodeOperation(op))
			const batchCursor = createDeltaCursorFromBatch(batchOps, i)

			const batchMsg: SyncMessage = {
				type: 'operation-batch',
				messageId: generateUUIDv7(),
				operations: serializedOps,
				isFinal: i === totalBatches - 1,
				batchIndex: i,
				totalBatches,
				...(batchCursor ? { cursor: encodeDeltaCursor(batchCursor) } : {}),
			}
			this.sendToClient(batchMsg)

			this.emitter?.emit({
				type: 'sync:sent',
				operations: batchOps,
				batchSize: batchOps.length,
			})
		}
	}

	/**
	 * Stream the gap-free server->client delivery stream, resuming just after
	 * `fromDeliverySeq`. Operations are scanned in server delivery-sequence order
	 * (commit order), scope-filtered for this session, and sent in batches that chain:
	 * each batch's `baseDeliverySequence` equals the previous batch's
	 * `maxDeliverySequence` (the first batch bases on `fromDeliverySeq`). The client
	 * applies a batch only when its watermark equals the base and advances the
	 * watermark to the max, so a dropped batch stalls the watermark and is recovered by
	 * a re-send from the acknowledged position. Because delivery-sequence order respects
	 * causal order (a dependency is always committed, and thus sequenced, before its
	 * dependent), no topological sort is needed.
	 *
	 * Batches go out as each scan chunk is filtered (SRV-5): the server holds at most
	 * one scan chunk plus two batches per stream, never the whole backlog, and the
	 * first batch reaches the client after one chunk. One full batch is held back so
	 * the stream's last batch can be marked `isFinal` (one-batch lookahead). The final
	 * batch carries the highest sequence scanned, not merely the last in-scope one, so
	 * an out-of-scope tail is not re-scanned. Every sent batch advances the send cursor
	 * ({@link lastSentDeliverySeq}). Between batches the stream waits for the client to
	 * drain its socket (backpressure).
	 *
	 * @param fromDeliverySeq - The chain base: the client's watermark or the send cursor
	 * @param finalizeWhenEmpty - Send an empty final batch even when nothing new was
	 *   scanned (the handshake stream, so the client completes initial sync)
	 * @param rescopeAtBase - Bring the client in line with its access rules first
	 * @param besideDownloadTo - A full download is going on ({@link streamAlongside}): the stream
	 *   ends soon after this sequence, no batch is marked final, and a unit that needs pages of its
	 *   own waits
	 */
	private async streamDelivery(
		fromDeliverySeq: number,
		finalizeWhenEmpty: boolean,
		rescopeAtBase = finalizeWhenEmpty,
		besideDownloadTo: number | null = null,
	): Promise<{ sentOperations: number; maxScanned: number }> {
		if (rescopeAtBase || this.namedRecordsUpTo !== fromDeliverySeq) {
			this.deviceRecords().forget()
			this.lastNarrowing?.returned.clear()
		}
		// Until this pass ends well, nobody knows how much of it the client got.
		this.namedRecordsUpTo = null
		const batchSize = Math.max(this.batchSize, 1)
		const scanChunk = batchSize * 5
		// How much of the log is read at once follows the size of what is read: a few large
		// records must not fill the server's memory where many small ones would not.
		let scanLimit = Math.min(scanChunk, FIRST_SCAN_OPERATIONS)
		// Writes the previous pass held (see undeterminedTombstone): a pass that continues
		// right below the lowest resumes after what that pass already went through and
		// judges the held writes again. Any other start (a rewind re-sends from the
		// acknowledged position, the handshake) starts over.
		let heldBefore = this.heldWrites
		let resumeFrom = fromDeliverySeq
		if (heldBefore.size > 0) {
			if (fromDeliverySeq === Math.min(...heldBefore.keys()) - 1) {
				resumeFrom = Math.max(this.heldAheadThrough, fromDeliverySeq)
			} else {
				heldBefore = new Map()
				this.heldWrites = heldBefore
				this.heldAheadThrough = 0
			}
		}
		let scanCursor = resumeFrom
		let maxScanned = resumeFrom
		let base = fromDeliverySeq
		let batchIndex = 0
		let sentOperations = 0
		let pending: DeliverableOperation[] = []
		let held: DeliverableOperation[] | null = null
		// Access rules: what the client holds at the stream base, rebuilt from the
		// membership intervals open at that sequence. Only the handshake stream sends a
		// unit at its base: there the base is the client's own watermark. A continued or
		// re-sent stream may start below what the client already applied, where a batch
		// would be discarded; its differences go out at the membership operations met.
		const run: AccessStreamRun = { held: null, asOfSeq: null }
		const access = this.store.getSchema()?.access
		// Sequences index reconciles took without an operation: the final batch may claim
		// the highest, so a client does not stay below a reconcile it has caught up with.
		let reservedFrontier = 0
		if (access && this.accessGrant !== null) {
			const indexState: AccessIndexState = (await this.store.getAccessIndexState?.()) ?? {
				frontier: 0,
				accessCollectionsEver: [],
			}
			reservedFrontier = indexState.frontier
			run.held = intervalsAsOf(this.accessIntervals, resumeFrom)
			run.asOfSeq = resumeFrom
			const unit = this.baseUnit
			if (rescopeAtBase) {
				const items = await this.rescopeAtWatermarkOrEnd(run, fromDeliverySeq, indexState)
				if (items === null) return { sentOperations, maxScanned }
				if (items === 'paged') {
					// The client's watermark may have moved meanwhile: go on from where it is.
					this.streamWaitsAt = null
					this.namedRecordsUpTo = this.lastSentDeliverySeq
					return this.streamDelivery(this.lastSentDeliverySeq, finalizeWhenEmpty, false)
				}
				endUnit(items)
				pending.push(...this.withPlaceholders(items))
			} else if (unit !== null && resumeFrom >= unit.base && resumeFrom < unit.through) {
				run.held = unit.held
				run.asOfSeq = null
				run.entryBases = [unit.entries]
				run.committedThrough = unit.through
			}
		}

		const live = (): boolean => this.state !== 'closed' && this.transport.isConnected()
		const send = async (
			planned: DeliverableOperation[],
			isFinal: boolean,
			reached?: number,
		): Promise<void> => {
			// The last gate before the wire (see cutUnprovablePayloads). The batch's position
			// in the chain is that of the planned slice: a withheld operation is skipped like an
			// out-of-scope one, it does not move the watermark.
			const cut = await this.cutUnprovablePayloads(planned.map((item) => item.operation))
			const slice = planned.flatMap((item, index) => {
				const operation = cut[index]
				if (operation === null) return []
				return operation === undefined || operation === item.operation
					? [item]
					: [{ ...item, operation }]
			})
			const last = planned[planned.length - 1]
			const lastSeq = last ? last.deliverySequence : base
			// The final batch carries the max scanned sequence (>= lastSeq) so the client
			// skips past any out-of-scope operations above the last in-scope one.
			// A held write keeps the watermark below it: later operations still flow (the client
			// applies a batch whole and dedups by id when they are sent again), but no batch
			// claims a sequence at or above the lowest held write.
			const ceiling = lowestHeld(run) - 1
			const max = Math.min(
				isFinal
					? Math.max(maxScanned, lastSeq, reservedFrontier, run.committedThrough ?? 0)
					: (reached ?? lastSeq),
				ceiling,
			)
			// Every operation at or below `max` is committed (sequences follow commit order), so
			// the newest one there is fixed: the client's proof of which log it is in step with.
			const anchor = this.store.getDeliveryAnchor ? await this.store.getDeliveryAnchor(max) : null
			this.sendDeliveryBatch(
				slice,
				base,
				max,
				batchIndex,
				isFinal && besideDownloadTo === null,
				anchor,
			)
			batchIndex += 1
			base = max
			sentOperations += slice.filter(
				(item) => !item.retraction && item.accessNarrowing === undefined,
			).length
			this.recordDeliverySent(max)
			await this.waitForSendWindow()
		}

		if (heldBefore.size > 0) {
			// The held writes again, now that the rebuild may have run: those that resolve go
			// out in this pass, the rest stay held.
			const recheck: DeliveredOperation[] = []
			for (const seq of [...heldBefore.keys()].sort((a, b) => a - b)) {
				const [entry] = await this.store.getOperationsAfterDelivery(seq - 1, 1)
				if (entry && entry.deliverySequence === seq && entry.operation.id === heldBefore.get(seq)) {
					recheck.push(entry)
				}
			}
			// What judging them changes in the run (deletes marked as sent, summaries read,
			// re-scope state) is undone together with their results if the scan restarts.
			const before = {
				held: run.held,
				asOfSeq: run.asOfSeq,
			}
			const rechecked = await this.filterDeliveryChunk(recheck, run)
			if ((run.heldWrites?.size ?? 0) < heldBefore.size) {
				run.tombstones = undefined
				run.held = before.held
				run.asOfSeq = before.asOfSeq
				// A hold resolved, so the watermark is about to move past the operations this
				// stream sent beyond it, in batches that could not claim them (and may have been
				// lost: nothing acknowledges what a batch does not cover). They go out again,
				// in the chain that carries the watermark past them (the client dedups by id).
				scanCursor = fromDeliverySeq
				maxScanned = fromDeliverySeq
				run.heldWrites = undefined
				this.deviceRecords().forget()
				this.lastNarrowing?.returned.clear()
				if (run.asOfSeq !== null) {
					run.held = intervalsAsOf(this.accessIntervals, fromDeliverySeq)
					run.asOfSeq = fromDeliverySeq
				}
			} else {
				pending.push(...this.withPlaceholders(rechecked))
			}
		}

		// The delivery visibility index (C2) narrows the scan of a session whose scope sees a
		// small part of the log. It never decides delivery: filterDeliveryChunk judges every
		// operation it returns. Sessions with held writes or an unrestricted view keep the
		// global scan, and so does any read the index cannot fully answer. An access session
		// reads the sources of its grant, of its memberships and of its own node; the sources
		// follow the grant, so a membership change that re-scopes the stream ends the chunk
		// (see AccessStreamRun.stoppedAfter) and the next read uses the new ones.
		let indexed =
			(access === undefined || this.accessGrant !== null) && heldBefore.size === 0
				? await this.deliveryIndexSources('stream')
				: null
		while (live() && run.pagedUnitAt === undefined) {
			let chunk: DeliveredOperation[]
			let scannedTo: number
			let exhausted: boolean
			const read = indexed
				? await this.store.getOperationsAfterDeliveryIn?.(indexed.sources, scanCursor, scanLimit)
				: undefined
			run.splitOnUnit = false
			run.stoppedAfter = undefined
			if (read?.complete === true && read.coveredThrough > scanCursor) {
				run.splitOnUnit = access !== undefined
				chunk = read.operations
				// A full chunk is exhausted only up to its last operation; a short one up to
				// the covered frontier, above which the global scan reads the tail.
				const tail = chunk[chunk.length - 1]
				const full = chunk.length >= scanLimit && tail !== undefined
				scannedTo = full ? tail.deliverySequence : read.coveredThrough
				exhausted = false
			} else {
				indexed = null
				chunk = await this.store.getOperationsAfterDelivery(scanCursor, scanLimit)
				const tail = chunk[chunk.length - 1]
				if (tail === undefined) break
				scannedTo = tail.deliverySequence
				exhausted = chunk.length < scanLimit
			}
			scanLimit = nextScanLimit(chunk, scanLimit, scanChunk, this.deliveryBatchBytes)
			const deliverable = chunk.length > 0 ? await this.filterDeliveryChunk(chunk, run) : []
			if (indexed !== null) {
				if (run.stoppedAfter !== undefined) {
					// A membership change moved the grant at this operation: the chunk ends
					// there and everything after it is read again under the new sources. The
					// unit's own sequence is the boundary, so what the old sources never saw is
					// covered by the unit's entries, and what follows by the new read.
					scannedTo = run.stoppedAfter
					exhausted = false
					// Summaries read for the operations that were not judged are read again
					// with the chunk they now belong to.
					for (const skipped of chunk) {
						if (
							skipped.deliverySequence > run.stoppedAfter &&
							skipped.scopeSnapshot?.deleted === true
						) {
							run.tombstones?.views.delete(
								recordCacheKey(skipped.operation.collection, skipped.operation.recordId),
							)
						}
					}
					indexed =
						this.state !== 'closed' && this.accessGrant !== null
							? await this.deliveryIndexSources('stream')
							: null
				} else if (this.accessGrantVersion !== indexed.version) {
					// The grant was refreshed by the delivery poll while this chunk was judged,
					// outside any operation of the chunk: do not trust sources computed before it.
					indexed = null
				}
			}
			run.splitOnUnit = false
			pending.push(...this.withPlaceholders(deliverable))
			while (live()) {
				const end = this.nextBatchEnd(pending, batchSize)
				if (end === 0) break
				const slice = pending.slice(0, end)
				pending = pending.slice(end)
				if (held) await send(held, false)
				held = slice
			}
			if (run.pagedUnitAt !== undefined) break
			scanCursor = scannedTo
			// maxScanned counts every operation scanned, including excluded (own or
			// out-of-scope) ones, so the final max advances the watermark past them.
			maxScanned = scanCursor
			if (exhausted || (besideDownloadTo !== null && scanCursor >= besideDownloadTo)) break
		}
		if (!live()) return { sentOperations, maxScanned }
		if (run.pagedUnitAt !== undefined) {
			if (held) await send(held, false)
			if (pending.length > 0 || base < run.pagedUnitAt - 1) {
				await send(pending, false, run.pagedUnitAt - 1)
			}
			if (besideDownloadTo !== null) this.streamWaitsAt = run.pagedUnitAt
			else await this.endForPagedUnit()
			return { sentOperations, maxScanned }
		}

		if (held && pending.length > 0) {
			await send(held, false)
			await send(pending, true)
		} else if (held) {
			await send(held, true)
		} else if (pending.length > 0) {
			await send(pending, true)
		} else if (finalizeWhenEmpty || Math.min(maxScanned, lowestHeld(run) - 1) > fromDeliverySeq) {
			// Nothing in scope after the cursor. On a handshake, a single empty final batch
			// lets the client advance past an out-of-scope tail and complete initial sync;
			// during streaming it advances the watermark past newly scanned out-of-scope
			// operations. With nothing scanned at all, a live push sends nothing.
			await send([], true)
		}
		// Which writes stay held now, and how far this pass went (the next one resumes there).
		const stillHeld = run.heldWrites ?? new Map<number, string>()
		const stillHeldIds = new Set(stillHeld.values())
		// A pass runs through everything it judges, so a write not held now is settled (sent,
		// dropped or expired): its hold budget is spent or no longer needed.
		for (const id of [...this.tombstoneHoldSince.keys()]) {
			if (!stillHeldIds.has(id)) this.tombstoneHoldSince.delete(id)
		}
		this.heldWrites = stillHeld
		this.heldAheadThrough = stillHeld.size > 0 ? maxScanned : 0
		if (stillHeld.size === 0) this.tombstoneRetryDelayMs = TOMBSTONE_HOLD_RETRY_MS
		this.namedRecordsUpTo = this.lastSentDeliverySeq
		return { sentOperations, maxScanned }
	}

	/**
	 * {@link rescopeAtWatermark}, or the end of the session when it fails: the client
	 * reconnects and the unit is tried again (from its last page), rather than the stream going
	 * on without it.
	 */
	private async rescopeAtWatermarkOrEnd(
		run: AccessStreamRun,
		watermark: number,
		index: AccessIndexState,
	): Promise<DeliverableOperation[] | 'paged' | null> {
		try {
			return await this.rescopeAtWatermark(run, watermark, index)
		} catch (error) {
			this.endForFailedRescope(error)
			throw error
		}
	}

	private endForFailedRescope(error: unknown): void {
		this.logger?.log({
			timestamp: Date.now(),
			level: 'error',
			event: 'session.rescope_failed',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			error: error instanceof Error ? error.message : String(error),
		})
		this.sendError(
			'RESCOPE_FAILED',
			'The server could not update what this session may read; reconnect to retry.',
			true,
		)
		this.close('rescope failed')
	}

	/**
	 * How many of `pending` make the next batch, or 0 when there is not enough for a full one
	 * yet. A batch is full at the count or the byte bound, whichever comes first; a single item
	 * over the byte bound goes alone.
	 *
	 * - A batch never ends on a scope entry: the entry and the operation that triggered it share
	 *   one delivery sequence, and a batch max of that sequence would claim the trigger was
	 *   delivered too. (The trigger always follows its entry in the same chunk, so the rest is
	 *   already in `pending`.) That can take a batch over the bound by one unit.
	 * - A re-scope unit starts a batch: its narrowing applies to the client's state before the
	 *   unit, so everything before it is cut off first.
	 * - A client without ordered retractions applies a batch's retractions before its
	 *   operations: a batch is cut before a retraction whose record has an earlier operation in
	 *   it, so the retraction applies after that operation.
	 */
	private nextBatchEnd(pending: readonly DeliverableOperation[], batchSize: number): number {
		let end = 0
		let bytes = 0
		let full = false
		for (const item of pending) {
			const size = this.wireBytes(item)
			if (end > 0 && bytes + size > this.pace.bytes) {
				full = true
				break
			}
			bytes += size
			end += 1
			if (end >= batchSize || bytes >= this.pace.bytes) {
				full = true
				break
			}
		}
		const unitAt = pending.findIndex((item, index) => index > 0 && item.unitStart === true)
		const retractionAt = this.clientOrderedRetractions
			? -1
			: unorderedRetractionCut(pending, batchSize)
		const cuts = [unitAt, retractionAt].filter((at) => at > 0 && at <= end)
		if (cuts.length > 0) return Math.min(...cuts)
		if (!full) return 0
		while (end < pending.length && pending[end - 1]?.scopeEntry === true) end += 1
		return pending[end - 1]?.scopeEntry === true ? 0 : end
	}

	/**
	 * What the delivery visibility index reads for this session, and the grant version the
	 * answer follows. Null when the global scan must be used (an unrestricted session, no
	 * index, or more sources than MAX_DELIVERY_SOURCES even after collapsing).
	 *
	 * Superset by construction: a collection the scope cannot be narrowed on, or whose scope
	 * is not readable, is read whole. A collection absent from the scope map is never
	 * delivered (recordMatchesScopes), so it needs no source.
	 *
	 * @param purpose - `stream`: everything `filterDeliveryChunk` acts on, which for an
	 *   access session adds the sources of `operationTouchesMemberships` (one case each, see
	 *   `addMembershipSources`) and the session's own node (`ownWriteLeavesGrant`).
	 *   `visibility`: only what a handshake probe judges (visibility on the post image).
	 */
	private async deliveryIndexSources(
		purpose: 'stream' | 'visibility',
	): Promise<{ sources: DeliverySources; version: number } | null> {
		if (!this.store.getOperationsAfterDeliveryIn) return null
		// The sources follow the grant. One that lands while the membership rows are read
		// makes them stale before they are used: read again, and give up (global scan) if
		// the grant keeps moving.
		for (let attempt = 0; attempt < 3; attempt++) {
			const version = this.accessGrantVersion
			const sources = await this.computeDeliveryIndexSources(purpose)
			if (sources === null) return null
			if (version === this.accessGrantVersion) return { sources, version }
		}
		return null
	}

	private async computeDeliveryIndexSources(
		purpose: 'stream' | 'visibility',
	): Promise<DeliverySources | null> {
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const plan = this.store.getDeliveryPartitionPlan?.() ?? null
		if (!scopes || !plan) return null
		const builder = new DeliverySourceBuilder()
		for (const [collection, scope] of Object.entries(scopes)) {
			if (scopeBranches(scope).length === 0) {
				builder.addCollection(collection)
				continue
			}
			for (const miss of addScopeSources(builder, plan, collection, scope)) {
				this.reportPartitionMiss(miss.collection, miss.field)
			}
		}
		const access = this.store.getSchema()?.access
		if (purpose === 'stream' && access && this.accessGrant !== null) {
			const userId = this.accessPrincipal.userId
			// Every group the user holds or held, whichever way: a superset of the groups
			// operationTouchesMemberships is asked about, which are the 'membership' ones.
			const groups = new Set<string>(this.accessIntervals.map((interval) => interval.group))
			for (const group of this.grantedGroups) groups.add(group)
			const rows = await this.membershipRowGroupsOf(access.memberships, userId)
			if (rows === null) {
				// Too many rows to list their groups: read every group collection whole.
				for (const collection of Object.keys(access.groups)) builder.addCollection(collection)
			} else {
				for (const group of rows) groups.add(group)
			}
			addMembershipSources(builder, plan, access, userId, groups)
			if (this.clientNodeId !== null) builder.addNode(this.clientNodeId)
		}
		return builder.build()
	}

	/**
	 * The groups this user has a membership row for, including rows with no interval (a
	 * group deleted when the row was granted): `revivesGroupOfMine` asks the memberships
	 * collection, so the index sources do too. Null when the user has more rows than
	 * MAX_ACCESS_MEMBERSHIP_ROWS. Cached for the grant version it was read under: a row
	 * change names the user, so it refreshes the grant before it is relied on.
	 */
	private async membershipRowGroupsOf(
		memberships: string | null,
		userId: string | null,
	): Promise<string[] | null> {
		if (memberships === null || userId === null) return []
		const version = this.accessGrantVersion
		if (this.membershipRowGroups?.version === version) return this.membershipRowGroups.groups
		const rows = await this.store.queryCollection(memberships, {
			where: { userId },
			limit: MAX_ACCESS_MEMBERSHIP_ROWS + 1,
		})
		const groups =
			rows.length > MAX_ACCESS_MEMBERSHIP_ROWS
				? null
				: rows.flatMap((row) => (typeof row.group === 'string' ? [row.group] : []))
		this.membershipRowGroups = { version, groups }
		return groups
	}

	/**
	 * A scope field the partition plan does not contain: the collection is read whole, which
	 * is correct but slow on a large log. Declare it in the schema's scope or in the server's
	 * `deliveryPartitions` option. Reported once per store, collection and field (every
	 * session of a server meets the same misses).
	 */
	private reportPartitionMiss(collection: string, field: string): void {
		const key = `${collection}\0${field}`
		let reported = PARTITION_MISSES_REPORTED.get(this.store)
		if (!reported) {
			reported = new Set()
			PARTITION_MISSES_REPORTED.set(this.store, reported)
		}
		if (reported.has(key)) return
		reported.add(key)
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'delivery.partition_miss',
			sessionId: this.sessionId,
			details: { collection, field },
		})
	}

	/**
	 * Filter one scan chunk of the delivery log down to what this session receives:
	 * visible operations (each preceded by its scope-entry insert, RT-19) and
	 * retractions. The records the decisions need are fetched for the whole chunk at
	 * once (LMS #11), one batched read per collection instead of one query per op.
	 */
	private async filterDeliveryChunk(
		chunk: DeliveredOperation[],
		run: AccessStreamRun = { held: null, asOfSeq: null },
	): Promise<DeliverableOperation[]> {
		const deliverable: DeliverableOperation[] = []
		const clientNodeId = this.clientNodeId
		const candidates = chunk.filter(
			(delivered) =>
				// The client's own operations are skipped above the inclusion point: it
				// uploaded them itself. A full resync still recovers its own history.
				!(
					clientNodeId !== null &&
					delivered.operation.nodeId === clientNodeId &&
					delivered.deliverySequence > this.ownOperationsIncludedThrough
				),
		)
		// The rows are this pass's own: passed down explicitly, never left where another
		// code path running meanwhile (a presence decision, an upload) could read them.
		const rows = await this.prefetchRecordsFor(candidates)
		// Live-view summaries of the records this chunk deletes, one read per collection.
		run.tombstones ??= newTombstonePass('hold')
		const tombstones = run.tombstones
		const deletedIds = new Map<string, string[]>()
		for (const { operation, scopeSnapshot } of candidates) {
			if (
				scopeSnapshot?.post &&
				scopeSnapshot.deleted === undefined &&
				this.viewRestricts(operation.collection)
			) {
				// Written by an instance that does not record the tombstone state: judged as
				// before, and the record's snapshots are filled in the background.
				this.store.requestLiveViewRebuild?.(operation.collection, operation.recordId)
			}
			if (scopeSnapshot?.deleted !== true || !this.viewRestricts(operation.collection)) continue
			const ids = deletedIds.get(operation.collection) ?? []
			ids.push(operation.recordId)
			deletedIds.set(operation.collection, ids)
		}
		for (const [collection, ids] of deletedIds)
			await this.readLiveViews(collection, ids, tombstones)
		const access = this.store.getSchema()?.access
		const candidateIds = new Set(candidates.map((delivered) => delivered.operation.id))
		// Every operation of the chunk is checked for a membership change, the client's own
		// included (creating a group record makes its owner a member).
		for (const delivered of chunk) {
			// The grant moved at an earlier operation of this chunk (read through the index):
			// the rest of it is read again under the new grant's sources.
			if (run.stoppedAfter !== undefined) break
			const snapshot = delivered.scopeSnapshot ?? null
			// A granted group deleted or restored at this operation: whatever it is now, the
			// grant did not hold throughout, so the session ends here and the device is
			// re-scoped in full when it reconnects (nothing after this is sent).
			if (this.grantedGroups.size > 0 && delivered.deliverySequence > this.grantsReadAtSeq) {
				const op = delivered.operation
				const changed =
					(op.type === 'delete' || (snapshot !== null && snapshot.pre === null)) &&
					this.grantedGroups.has(groupKey(op.collection, op.recordId))
				if (changed) {
					this.terminate('SCOPE_CHANGED')
					return deliverable
				}
			}
			// A change to this user's memberships: re-read them and send what changed as a
			// re-scope unit at this operation's sequence, before judging it and what follows.
			let unit: DeliverableOperation[] = []
			if (
				access &&
				run.held !== null &&
				this.accessGrant !== null &&
				(operationTouchesMemberships(
					access,
					delivered.operation,
					snapshot,
					this.accessPrincipal.userId,
					new Set([
						...this.accessIntervals
							.filter((interval) => interval.source === 'membership')
							.map((interval) => interval.group),
						// A deleted (or restored) group of a capability grant changes it too.
						...this.grantedGroups,
					]),
				) ||
					(await this.revivesGroupOfMine(access, delivered.operation, snapshot)))
			) {
				await this.refreshAccessGrant()
				if (this.accessGrant !== null) {
					unit = await this.rescopeUnitFor(run, delivered.deliverySequence, delivered.operation.id)
					if (run.pagedUnitAt !== undefined) return deliverable
					if (unit.some((item) => item.accessNarrowing !== undefined)) {
						this.lastNarrowing = newNarrowing()
						unit.push(...(await this.unansweredWritesLeaving(delivered.deliverySequence)))
					}
					deliverable.push(...unit)
				}
				if (run.splitOnUnit === true) run.stoppedAfter = delivered.deliverySequence
			}
			if (!candidateIds.has(delivered.operation.id)) {
				// The client's own write the server accepted, to a record it may no longer
				// read (a write rule broader than the read rule, or a write made before a
				// revoke reached it): the record holds others' data, so it is retracted.
				// A record the client created itself is its own data and stays.
				if (await this.ownWriteLeavesGrant(delivered, rows)) {
					deliverable.push({ ...delivered, retraction: true })
					continue
				}
				const returned = await this.ownWriteToReturn(delivered.operation, rows)
				if (returned) {
					deliverable.push({
						operation: returned,
						deliverySequence: delivered.deliverySequence,
						synthesized: true,
					})
				} else {
					endUnit(unit)
				}
				continue
			}
			// The record is deleted after this operation: decided on what the device may hold
			// of it, not on the operation's values (see tombstoneDelivery).
			const tombstone =
				snapshot?.deleted === true
					? await this.tombstoneDelivery(
							delivered.operation,
							delivered.deliverySequence,
							snapshot,
							rows,
							tombstones,
						)
					: null
			if (tombstone?.hold) {
				// Undetermined (see undeterminedTombstone): this write is skipped, everything
				// else keeps flowing, and the watermark stays below it.
				run.heldWrites ??= new Map()
				run.heldWrites.set(delivered.deliverySequence, delivered.operation.id)
				endUnit(unit)
				continue
			}
			if (tombstone !== null) {
				if (
					(tombstone.deletion || tombstone.sendOperation) &&
					(await this.restoredOutOfReach(delivered.operation, rows))
				) {
					deliverable.push({ ...delivered, retraction: true })
					continue
				}
				if (tombstone.deletion) {
					// Shares the write's sequence and precedes it, like a scope entry: a resend
					// from any watermark regenerates it, and a batch never ends between them.
					deliverable.push({
						operation: tombstone.deletion,
						deliverySequence: delivered.deliverySequence,
						scopeEntry: tombstone.sendOperation,
					})
				}
				if (tombstone.sendOperation) {
					deliverable.push(
						tombstone.redacted ? { ...delivered, operation: tombstone.redacted } : delivered,
					)
				} else if (!tombstone.deletion) endUnit(unit)
				continue
			}
			const visible = await this.operationVisibleToClient(delivered.operation, snapshot, rows)
			const historyOk = visible ? await this.accessHistoryAllows(delivered, rows) : true
			if (visible && !historyOk) {
				// Visible now, but written before this user's membership began: nothing is sent
				// for it, not even a retraction, if the user never held the record. One that came
				// from a group the user had already is on the device, with the old group in it: it is
				// removed here, and the group's join brings it back. Left as it is, it would stay
				// for good on a device that is cut off before that join and loses the group.
				if (
					(await this.accessPreHeld(delivered, rows)) &&
					!(await this.retractionCoveredByEntry(run, delivered, rows))
				) {
					deliverable.push({ ...delivered, retraction: true })
					continue
				}
				endUnit(unit)
				continue
			}
			if (
				visible &&
				delivered.operation.type === 'delete' &&
				(await this.restoredOutOfReach(delivered.operation, rows))
			) {
				deliverable.push({ ...delivered, retraction: true })
				continue
			}
			if (visible) {
				// The scope-entry shares the trigger's delivery sequence and precedes it,
				// so a resend from any watermark regenerates it (same id) with its trigger.
				// A record whose write was withheld from this device (RT-115) arrives whole too.
				const entry = await this.withheldEntryFor(
					delivered.operation,
					rows,
					delivered.deliverySequence,
					await this.scopeEntryFor(delivered.operation, snapshot, rows),
				)
				if (entry && this.entryIsDue(entry, delivered, run)) {
					deliverable.push({
						operation: entry,
						deliverySequence: delivered.deliverySequence,
						scopeEntry: true,
						synthesized: true,
					})
				}
				deliverable.push(delivered)
			} else if (
				(await this.accessPreHeld(delivered, rows)) &&
				(await this.scopeRetractionFor(delivered.operation, snapshot, rows)) &&
				!(await this.retractionCoveredByEntry(run, delivered, rows))
			) {
				deliverable.push({ ...delivered, retraction: true })
			} else if (
				// A full download goes through the client's own writes too.
				delivered.operation.nodeId === clientNodeId &&
				(await this.ownWriteLeavesGrant(delivered, rows))
			) {
				deliverable.push({ ...delivered, retraction: true })
			} else {
				// The trigger itself is not sent: the unit's last item may end a batch.
				endUnit(unit)
			}
		}
		return deliverable
	}

	/**
	 * Whether a record that was deleted at an operation still to be sent lives again, outside what
	 * the user may read now. A device that got the record as it is now (in a page, before the group
	 * was taken away) keeps it hidden with its later state. The old delete would come after the
	 * narrowing that hid it, and joined with that state the record is not deleted: it would be
	 * shown again. A retraction there says the same to any other device.
	 */
	private async restoredOutOfReach(op: Operation, rows: RecordRows | null): Promise<boolean> {
		const access = this.store.getSchema()?.access
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			return false
		}
		const row = await this.lookupRecordFields(op.collection, op.recordId, rows)
		const grant = Object.prototype.hasOwnProperty.call(this.accessGrant, op.collection)
			? this.accessGrant[op.collection]
			: undefined
		return (
			row !== undefined &&
			!row._deleted &&
			(grant === undefined || !recordMatchesCollectionScope({ ...row, id: op.recordId }, grant))
		)
	}

	/**
	 * Whether an entry may go out with `delivered`. It shows the record as it is now, perhaps in a
	 * group the client is told of only later in the stream. Then that group's unit brings it, with
	 * the group itself; until then the client could not store it, or would keep it if the group
	 * were taken away meanwhile.
	 */
	private entryIsDue(
		entry: Operation,
		delivered: DeliveredOperation,
		run: AccessStreamRun,
	): boolean {
		return this.readableAt(
			entry.collection,
			{ ...entry.data, id: entry.recordId },
			Math.max(delivered.deliverySequence, run.committedThrough ?? 0),
		)
	}

	/** Whether the user may read a record through what they had joined by delivery sequence `seq`. */
	private readableAt(collection: string, values: Record<string, unknown>, seq: number): boolean {
		const access = this.store.getSchema()?.access
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, collection)
		) {
			return true
		}
		return historyAllows(
			access,
			collection,
			values,
			this.accessPrincipal,
			this.accessIntervals,
			seq,
			Date.now(),
		)
	}

	/** Whether the client's query view takes a record. */
	private inQueryView(collection: string, row: MaterializedRecord): boolean {
		const subsets = this.syncQuerySubsets
		return (
			subsets.length === 0 ||
			operationMatchesQuerySubsets(
				{ collection, recordId: row.id, data: null, previousData: null } as Operation,
				subsets,
				row,
			)
		)
	}

	/**
	 * True when a re-scope unit of this run already delivered the record's current values
	 * as an entry and this retraction is older than those values: the entry is anchored
	 * at the unit's sequence but carries the record as of the log's head, so replaying
	 * an older move out of the grant after it would delete a record the device may read.
	 * A record the device held before the unit (inside the held grant) gets no entry, so
	 * its retractions stand.
	 */
	private async retractionCoveredByEntry(
		run: AccessStreamRun,
		delivered: DeliveredOperation,
		rows: RecordRows | null,
	): Promise<boolean> {
		const bases = (run.entryBases ?? []).filter((b) => delivered.deliverySequence <= b.throughSeq)
		if (bases.length === 0) return false
		const op = delivered.operation
		const row = await this.lookupRecordFields(op.collection, op.recordId, rows)
		if (!row || row._deleted === 1 || row._deleted === true) return false
		const values = { ...row, id: op.recordId }
		return bases.some((basis) => {
			const grant = Object.prototype.hasOwnProperty.call(basis.current, op.collection)
				? basis.current[op.collection]
				: undefined
			if (grant === undefined || !recordMatchesCollectionScope(values, grant)) return false
			const held = Object.prototype.hasOwnProperty.call(basis.held, op.collection)
				? basis.held[op.collection]
				: undefined
			return held === undefined || !recordMatchesCollectionScope(values, held)
		})
	}

	/**
	 * True when the client's own accepted write leaves an existing record of an access
	 * collection outside what the client may read (see {@link filterDeliveryChunk}).
	 *
	 * A record it created is its own data where it may write but not read. Not so where it could
	 * read when it wrote, and lost the group since: a client that heard of both removed it. One
	 * that was away for both has the same grant as before, and nothing else would tell it.
	 */
	private async ownWriteLeavesGrant(
		delivered: DeliveredOperation,
		rows: RecordRows | null,
	): Promise<boolean> {
		const access = this.store.getSchema()?.access
		const op = delivered.operation
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			return false
		}
		const snapshot = delivered.scopeSnapshot ?? null
		// A delete already removed the record there.
		if (!snapshot?.post) return false
		// Judged on the read grant alone: a record outside the client's query view is
		// not one it may not read.
		const grant = Object.prototype.hasOwnProperty.call(this.accessGrant, op.collection)
			? this.accessGrant[op.collection]
			: undefined
		const current = await this.lookupRecordFields(op.collection, op.recordId, rows)
		const values = { ...(current ?? {}), ...(snapshot.post ?? {}), id: op.recordId }
		// The client named this record itself, so retracting it reveals nothing.
		if (grant !== undefined && recordMatchesCollectionScope(values, grant)) return false
		if (snapshot.pre) return true
		const then = accessReadGrant(
			access,
			this.accessPrincipal,
			intervalsAsOf(this.accessIntervals, delivered.deliverySequence),
			Number.NEGATIVE_INFINITY,
		)
		const could = Object.prototype.hasOwnProperty.call(then, op.collection)
			? then[op.collection]
			: undefined
		return could !== undefined && recordMatchesCollectionScope(values, could)
	}

	/**
	 * After a re-scope unit, the record of a write the client had not sent when the unit reached
	 * it. The client kept that record for the write alone and removes it once the write is
	 * accepted, if the narrowing excluded its group (one it left and joined again). The unit
	 * replaces it, unless its page was read before the write arrived, and a client is not sent
	 * its own writes. A narrowing in the middle of the stream is no different (a connected client
	 * joins a group, and has another by the time it hears of it), and a released client may also
	 * hide a record written in the very moment it narrows.
	 *
	 * Only a write made before the client narrowed can be affected. A client says up to which of
	 * its writes that was; one that does not (a released one, or before it answered) is judged by
	 * the write's age. And each record goes back once: it is whole, and later writes to it stay.
	 */
	private async ownWriteToReturn(
		op: Operation,
		rows: RecordRows | null,
	): Promise<Operation | null> {
		const access = this.store.getSchema()?.access
		const narrowing = this.lastNarrowing
		if (
			!access ||
			narrowing === null ||
			op.type === 'delete' ||
			(narrowing.ownSequence !== null
				? op.sequenceNumber > narrowing.ownSequence
				: op.timestamp.wallTime > narrowing.at + OWN_WRITE_CLOCK_TOLERANCE_MS) ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			return null
		}
		const key = recordCacheKey(op.collection, op.recordId)
		if (narrowing.returned.has(key)) return null
		const row = await this.lookupRecordFields(op.collection, op.recordId, rows)
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		if (!row || !recordMatchesScopes(op.collection, { ...row, id: op.recordId }, scopes))
			return null
		const entry = await this.scopeEntryForRecord(op.id, op.collection, op.recordId, row)
		if (entry) narrowing.returned.add(key)
		return entry
	}

	/**
	 * Retractions, at `seq`, of the records that leave the grant there and that the upload being
	 * applied has already written to. The client takes these writes for unsent and keeps the
	 * records through the narrowing. No later part of the stream would name them, for the writes
	 * come before `seq`. (Those still to be stored come after it, and are judged there.) So the
	 * narrowing waits for no upload, however long an app takes to judge one.
	 */
	private async unansweredWritesLeaving(seq: number): Promise<DeliverableOperation[]> {
		const uploads = [...this.unansweredUploads].flat()
		if (uploads.length === 0) return []
		const known = await this.lookupStoredOperations(uploads)
		const stored = uploads.filter((op) => {
			const at = known.get(op.id)?.deliverySequence
			return typeof at === 'number' && at <= seq
		})
		return (await this.leavingWrites(stored, known)).map((operation) => ({
			operation,
			deliverySequence: seq,
			scopeEntry: true,
			retraction: true,
		}))
	}

	/** Those of the client's stored writes whose record it may not keep, one for each record. */
	private async leavingWrites(
		operations: Operation[],
		known: Map<string, StoredOperationKey>,
	): Promise<Operation[]> {
		const access = this.store.getSchema()?.access
		if (!access || this.accessGrant === null) return []
		const judged = operations.filter((op) =>
			Object.prototype.hasOwnProperty.call(access.collections, op.collection),
		)
		if (judged.length === 0) return []
		const snapshots = await this.scopeSnapshotsFor(judged)
		const rows = await this.readRecords(judged)
		const leaving = new Map<string, Operation>()
		for (const operation of judged) {
			const deliverySequence = known.get(operation.id)?.deliverySequence
			const key = recordCacheKey(operation.collection, operation.recordId)
			if (typeof deliverySequence !== 'number' || leaving.has(key)) continue
			const scopeSnapshot = snapshots.get(operation.id) ?? null
			if (await this.ownWriteLeavesGrant({ operation, deliverySequence, scopeSnapshot }, rows)) {
				leaving.set(key, operation)
			}
		}
		return [...leaving.values()]
	}

	/**
	 * The client sent writes that were stored long ago: the line died before the answer. If their
	 * user lost the group meanwhile, the narrowing took these writes for unsent and kept their
	 * records, and the stream has been past them. Now that they are answered, nothing else would
	 * ever name the records, so they are retracted here.
	 *
	 * The retraction goes out before the answer, and the client confirms it first. It puts the
	 * retraction off while a write of the record is unanswered, on disk, and carries it out with
	 * the answer, or after a later write it really has not sent. So a line that dies at any point
	 * leaves a client that either has the retraction or sends the writes again.
	 *
	 * It goes beside the stream, at the place the stream has reached: the stream may be busy with
	 * a full download for a long time.
	 *
	 * @param leaving - What {@link leavingWrites} said of `writes` just now
	 * @param answer - Acknowledges the upload
	 */
	private async retractOwnWrites(
		writes: Operation[],
		known: Map<string, StoredOperationKey>,
		leaving: Operation[],
		answer: () => void,
	): Promise<void> {
		let records = leaving
		let answered = false
		try {
			let waitMs = PAGE_RESEND_MS
			for (let attempt = 1; records.length > 0; attempt++) {
				if (await this.sendOwnRetractions(records, waitMs)) break
				if (this.isClosed()) return
				if (attempt === OWN_RETRACTION_ATTEMPTS && !answered) {
					// A client that cannot take it now must not stand still for it.
					answered = true
					answer()
				}
				waitMs = Math.min(waitMs * 2, MAX_DELIVERY_RETRANSMIT_BACKOFF_MS)
				// The user may have the group again by now.
				let version: number
				do {
					version = this.accessGrantVersion
					records = await this.leavingWrites(writes, known)
				} while (version !== this.accessGrantVersion)
			}
		} catch (error) {
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.own_retraction_failed',
				sessionId: this.sessionId,
				nodeId: this.clientNodeId ?? undefined,
				error: error instanceof Error ? error.message : String(error),
			})
			// Not answered: the client sends the writes again, and they are judged again.
			this.close('own writes could not be judged')
			return
		}
		if (this.isClosed()) return
		if (!answered) answer()
	}

	/** Send the retractions of these records. True once the client confirmed that it has them. */
	private async sendOwnRetractions(records: Operation[], waitMs: number): Promise<boolean> {
		if (this.isClosed()) return false
		const place = this.lastSentDeliverySeq
		const message = this.sendDeliveryBatch(
			records.map((operation) => ({ operation, deliverySequence: place, retraction: true })),
			place,
			place,
			0,
			false,
		)
		if (message === null) return false
		// The client takes a batch that removes records for the start of something: it is complete
		// again with the end of the next pass.
		this.finalOwedAgain = true
		this.pushDeliveryStream('continue')
		let timer: ReturnType<typeof setTimeout> | undefined
		let ended = (): void => {}
		const confirmed = await new Promise<boolean>((resolve) => {
			ended = () => resolve(false)
			timer = setTimeout(ended, waitMs)
			timer.unref?.()
			this.ended.signal.addEventListener('abort', ended, { once: true })
			this.ownRetractions.set(message.messageId, (reached) => {
				// A client that is past this place says so without looking at the batch.
				resolve(reached === place)
				return reached === place
			})
		})
		clearTimeout(timer)
		this.ended.signal.removeEventListener('abort', ended)
		this.ownRetractions.delete(message.messageId)
		return confirmed
	}

	/** The current rows of these records, or null when the store has no bulk read. */
	private async readRecords(operations: Operation[]): Promise<RecordRows | null> {
		if (!this.store.findRecordsByIds) return null
		const wanted = new Map<string, Set<string>>()
		for (const { collection, recordId } of operations) {
			const ids = wanted.get(collection) ?? new Set()
			wanted.set(collection, ids.add(recordId))
		}
		const found: RecordRows = new Map()
		for (const [collection, ids] of wanted) {
			const rows = await this.store.findRecordsByIds(collection, [...ids])
			for (const id of ids) found.set(recordCacheKey(collection, id), rows.get(id) ?? null)
		}
		return found
	}

	/**
	 * Access rules: a record leaving the grant is retracted only if the client could have
	 * held it at that point (its values before the operation pass the history gate), so a
	 * retraction never names a record of a group the user was not yet a member of.
	 */
	private async accessPreHeld(
		delivered: DeliveredOperation,
		rows: RecordRows | null,
	): Promise<boolean> {
		const access = this.store.getSchema()?.access
		const op = delivered.operation
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			return true
		}
		const pre = delivered.scopeSnapshot?.pre ?? null
		if (pre === null) return false
		const current = await this.lookupRecordFields(op.collection, op.recordId, rows)
		return historyAllows(
			access,
			op.collection,
			{ ...(current ?? {}), ...pre, id: op.recordId },
			this.accessPrincipal,
			this.accessIntervals,
			delivered.deliverySequence,
			Number.NEGATIVE_INFINITY,
		)
	}

	/**
	 * True when `op` revives a deleted group (an update of a group record that was
	 * absent or deleted before it) that this user has a membership row for: a row
	 * granted while the group was deleted had no interval, so the user's intervals
	 * alone cannot tell.
	 */
	private async revivesGroupOfMine(
		access: AccessDefinition,
		op: Operation,
		snapshot: OperationScopeSnapshot | null,
	): Promise<boolean> {
		const userId = this.accessPrincipal.userId
		if (userId === null || access.memberships === null) return false
		if (
			op.type !== 'update' ||
			snapshot === null ||
			snapshot.pre !== null ||
			snapshot.post === null
		) {
			return false
		}
		if (!Object.prototype.hasOwnProperty.call(access.groups, op.collection)) return false
		const rows = await this.store.queryCollection(access.memberships, {
			where: { userId, group: groupKey(op.collection, op.recordId) },
			limit: 1,
		})
		return rows.length > 0
	}

	/**
	 * Build the re-scope unit at `seq` from what the run holds to what the rules grant
	 * now, and record that the client holds the current grant afterwards. A unit larger than one
	 * batch is not built: `run.pagedUnitAt` says so. A failure ends the session (the client
	 * reconnects and the handshake unit retries) rather than let the stream continue without
	 * the unit.
	 */
	private async rescopeUnitFor(
		run: AccessStreamRun,
		seq: number,
		triggerId: string,
	): Promise<DeliverableOperation[]> {
		const access = this.store.getSchema()?.access
		if (!access || run.held === null) return []
		const now = Date.now()
		// A group joined later comes with the operation that says so, not with this one: a client
		// cut off in between would hold its records with a watermark below the join, and nothing
		// would tell a later session to remove them if the group were taken away meanwhile.
		const reached = Math.max(seq, run.committedThrough ?? 0)
		const current = liveIntervals(this.accessIntervals, now).filter((i) => i.joinedSeq <= reached)
		const basis = rescopeBasis(access, this.accessPrincipal, run.held, current, now, run.asOfSeq)
		try {
			// Read before the entries are built: every operation at or below it is reflected in
			// the rows the entries carry.
			const throughSeq = await this.store.getMaxDeliverySequence()
			const page = await this.rescopePager(access, basis, [], triggerId)?.page()
			if (page && !page.last) {
				run.pagedUnitAt = seq
				return []
			}
			run.entryBases = [
				...(run.entryBases ?? []),
				{ held: basis.held, current: basis.current, throughSeq },
			]
			run.held = current
			run.asOfSeq = null
			return rescopeItems(seq, basis.narrowing, page?.entries ?? [])
		} catch (error) {
			this.endForFailedRescope(error)
			throw error
		}
	}

	/**
	 * History gating (access rules): an operation of an access collection is sent only
	 * when its record is readable through memberships whose open interval began at or
	 * before the operation (a late joiner gets the current state as a scope entry, not
	 * the history before joining).
	 */
	private async accessHistoryAllows(
		delivered: DeliveredOperation,
		rows: RecordRows | null,
	): Promise<boolean> {
		const access = this.store.getSchema()?.access
		const op = delivered.operation
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			return true
		}
		const post = delivered.scopeSnapshot?.post ?? null
		const current = await this.lookupRecordFields(op.collection, op.recordId, rows)
		const values = { ...(current ?? {}), ...(post ?? {}), id: op.recordId }
		return historyAllows(
			access,
			op.collection,
			values,
			this.accessPrincipal,
			this.accessIntervals,
			delivered.deliverySequence,
			Date.now(),
		)
	}

	/**
	 * Read, in one batched query per collection, every record the visibility decisions
	 * for these operations may look up, when the store supports batched reads. Returns
	 * null (per-operation lookups) otherwise. Over-fetching is harmless: the chunk
	 * bounds it.
	 */
	private async prefetchRecordsFor(delivered: DeliveredOperation[]): Promise<RecordRows | null> {
		const store = this.store
		if (!store.findRecordsByIds || delivered.length === 0) return null
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const subsets = this.syncQuerySubsets.length > 0
		const idsByCollection = new Map<string, Set<string>>()
		// History gating (accessHistoryAllows) reads the current row of every operation of an
		// access collection. Without this, an access session read each record once per
		// operation, a round trip each: minutes for a long history on a remote database.
		const access = this.accessGrant !== null ? this.store.getSchema()?.access : undefined
		for (const { operation: op, scopeSnapshot } of delivered) {
			const snapshot = scopeSnapshot ?? null
			const needsRecord =
				subsets ||
				(access !== undefined &&
					Object.prototype.hasOwnProperty.call(access.collections, op.collection)) ||
				(snapshot?.post
					? snapshotLacksScopeFields(op.collection, { pre: null, post: snapshot.post }, scopes)
					: missingScopeFields(op, scopes).length > 0) ||
				(snapshot !== null &&
					scopes !== undefined &&
					(snapshotLacksScopeFields(op.collection, snapshot, scopes) ||
						(changesExistingRecord(op, snapshot) && snapshotEntersScopes(op, snapshot, scopes))))
			if (!needsRecord) continue
			let ids = idsByCollection.get(op.collection)
			if (!ids) {
				ids = new Set()
				idsByCollection.set(op.collection, ids)
			}
			ids.add(op.recordId)
		}
		if (idsByCollection.size === 0) return null
		const cache = new Map<string, MaterializedRecord | null>()
		try {
			for (const [collection, ids] of idsByCollection) {
				const rows = await store.findRecordsByIds(collection, [...ids])
				for (const id of ids) cache.set(recordCacheKey(collection, id), rows.get(id) ?? null)
			}
		} catch {
			// A failed batched read falls back to per-operation lookups.
			return null
		}
		return cache
	}

	/** Build, track, and send one chained delivery-stream batch. */
	private sendDeliveryBatch(
		slice: DeliverableOperation[],
		base: number,
		max: number,
		batchIndex: number,
		isFinal: boolean,
		anchor: string | null = null,
		page: { readonly messageId: string | undefined; readonly rulesKey: string } | null = null,
	): SyncMessage | null {
		// Every delivered batch passes here: rules installed mid-stream stop it.
		if (this.refuseIfAccessUnenforceable()) return null
		let narrowing: Record<string, Record<string, unknown> | null> | null = null
		const messageId = page?.messageId ?? generateUUIDv7()
		let rulesKey = page?.rulesKey
		if (page === null && this.owedKey !== null) {
			// The real key goes with every batch that takes the client far enough, until one of them
			// is acknowledged; the others may have been lost.
			if (max >= this.owedKey.until) {
				rulesKey = this.owedKey.key
				this.owedKey.sentWith.add(messageId)
			} else {
				rulesKey = this.owedKey.meanwhile
			}
		}
		const operations: SerializedOperation[] = []
		let bytes = 0
		const operationSequences: number[] = []
		// Each retraction carries its stream position (the operations before it), so the
		// client applies it in order: a record inserted and moved out of scope in one
		// batch ends hidden, and one retracted and re-entering ends visible. Operations and
		// retractions carry their delivery sequences, which decide a retracted record's
		// visibility however the client applies them later (a quarantine replay).
		const retractions: ScopeRetraction[] = []
		for (const item of slice) {
			if (item.accessNarrowing) narrowing = { ...(narrowing ?? {}), ...item.accessNarrowing }
			if (item.retraction) {
				retractions.push({
					collection: item.operation.collection,
					recordId: item.operation.recordId,
					afterOperations: operations.length,
					deliverySequence: item.deliverySequence,
				})
			} else if (item.accessNarrowing === undefined) {
				const wire = this.wireOf(item)
				operations.push(wire.encoded)
				bytes += wire.bytes
				// A scope entry shares its trigger's sequence and comes after a retraction
				// at that sequence (the record left one view and entered another).
				// A placeholder comes before everything, so it never shows a hidden record.
				operationSequences.push(
					isParentPlaceholder(item.operation)
						? 0
						: item.deliverySequence + (item.synthesized ? 0.5 : 0),
				)
			}
		}
		if (narrowing !== null) {
			this.lastNarrowing ??= newNarrowing()
			this.lastNarrowing.messageId = messageId
		}
		if (
			narrowing === null &&
			base === 0 &&
			!this.clientPagedDownload &&
			(page !== null ||
				this.owedKey !== null ||
				(retractions.length > 0 && operations.length === 0))
		) {
			// A client from before paged downloads collects a stream that starts at 0 in a scratch
			// database until its end, and would lose all of it with the connection. A batch with a
			// narrowing it stores at once; this one narrows nothing.
			narrowing = { [NO_COLLECTION_NARROWING]: null }
		}
		const batchMsg: SyncMessage = {
			type: 'operation-batch',
			messageId,
			operations,
			...(operations.length > 0 ? { operationSequences } : {}),
			...(narrowing ? { accessNarrowing: narrowing } : {}),
			...(rulesKey ? { accessRulesKey: rulesKey } : {}),
			...(retractions.length > 0 ? { retractions } : {}),
			isFinal,
			batchIndex,
			baseDeliverySequence: base,
			maxDeliverySequence: max,
			...(anchor !== null ? { deliveryAnchor: anchor } : {}),
		}
		// Delivery batches are NOT tracked in the bounded pending-relay buffer: recovery of
		// a dropped or unapplied batch is by re-scan from the client's acknowledged
		// position (the next push or the retransmit tick), which cannot be defeated by a
		// buffer eviction. The client re-acks a duplicate and stalls on a gap, so re-sends
		// are always safe.
		const records = slice.filter(({ operation }) => !isParentPlaceholder(operation))
		this.lastDeliveryBatch = {
			bytes,
			sentAtMs: Date.now(),
			only:
				records.length === 1 && records[0]
					? { collection: records[0].operation.collection, recordId: records[0].operation.recordId }
					: null,
		}
		this.sendToClient(batchMsg)
		const sentOperations = slice.filter(
			(delivered) =>
				!delivered.retraction &&
				delivered.accessNarrowing === undefined &&
				!isParentPlaceholder(delivered.operation),
		)
		if (sentOperations.length > 0) {
			this.emitter?.emit({
				type: 'sync:sent',
				operations: sentOperations.map((delivered) => delivered.operation),
				batchSize: sentOperations.length,
			})
		}
		return batchMsg
	}

	/** The scope snapshots of these operations, when the store keeps them (RT-14). */
	private async scopeSnapshotsFor(
		operations: Operation[],
	): Promise<Map<string, OperationScopeSnapshot>> {
		// A failed read is not "no snapshot": judged without it, an operation could reach a
		// client that may not see it, or be skipped for one that may.
		if (!this.store.getOperationScopeSnapshots || operations.length === 0) return new Map()
		return this.store.getOperationScopeSnapshots(operations.map((op) => op.id))
	}

	/**
	 * Download visibility of one operation. With a scope snapshot (RT-14) the
	 * operation is judged on the record's scope values right after it was applied, so
	 * history written while a record belonged to someone else stays hidden after an
	 * ownership transfer, and a previous owner still receives its own history. Query
	 * subsets (a client-chosen narrowing, not an authorization) keep using the current
	 * row. Operations without a snapshot (legacy rows, custom stores) fall back to the
	 * current row plus `op.data`.
	 */
	private async operationVisibleToClient(
		stored: Operation,
		snapshot: OperationScopeSnapshot | null = null,
		rows: RecordRows | null = null,
		tombstones: { pass: TombstonePass; seq: number | null } | null = null,
	): Promise<boolean> {
		// An operation that leaves the record deleted is judged on what the device may
		// hold of the record, not on the operation's own values (see tombstoneDelivery).
		if (snapshot?.deleted === true) {
			const plan = await this.tombstoneDelivery(
				stored,
				tombstones?.seq ?? null,
				snapshot,
				rows,
				tombstones?.pass ?? newTombstonePass(),
			)
			if (plan !== null) return plan.sendOperation
		}
		return this.operationValuesInView(stored, snapshot, rows)
	}

	/**
	 * What to send for an operation after which the record is deleted (its snapshot's
	 * `deleted`), or null when the caller judges it on its own values, as before (the view
	 * is unrestricted or the store keeps no live-view summaries; or, for a delete only,
	 * the record's summary is unknown: missing, stale, overflowed or narrower than the
	 * view; a rebuild is requested when it is missing or stale). A write onto the
	 * tombstone whose summary is unknown is handled by unknownTombstoneDelivery.
	 *
	 * Such an operation is decided by the record's folded state, never by its own values:
	 * a stale write landing on a tombstone carries values the record no longer has, and a
	 * delete keeps values (the record's last ones) that may lie outside a view that held an
	 * earlier version of the record. So it reaches the session only when the session's view
	 * held a live version of the record before it (`held`: a device there may still show
	 * it, whether it kept it under `scopeExit: 'retain'`, hid it under a retraction, or
	 * never received the move out), read from the record's live-view summary with a cost
	 * bounded by the summary's caps, never by the record's history:
	 * - a delete is sent;
	 * - a write that lands on the tombstone is sent when its own values are in view, and
	 *   is preceded by the record's newest delete (`deletion`) unless this pass already
	 *   sent that delete, so a device that never received it ends deleted rather than
	 *   revived by the stale write. Out of view, only the delete is sent (once per pass).
	 * A view that never held a live version receives nothing: the record never existed
	 * there, and a stale write must not make it appear.
	 *
	 * @param op - The operation (as stored)
	 * @param seq - Its delivery sequence, or null when unknown (a relay or a version-vector
	 *   delta: every live version the summary holds counts)
	 * @param snapshot - Its scope snapshot (`deleted` true)
	 * @param rows - Rows read in advance by the delivery pass, if any
	 * @param pass - Summaries read and deletes sent during this pass
	 */
	private async tombstoneDelivery(
		op: Operation,
		seq: number | null,
		snapshot: OperationScopeSnapshot,
		rows: RecordRows | null,
		pass: TombstonePass,
	): Promise<TombstonePlan | null> {
		if (!this.viewRestricts(op.collection) || !this.store.getRecordLiveViews) return null
		const key = recordCacheKey(op.collection, op.recordId)
		if (!pass.views.has(key)) await this.readLiveViews(op.collection, [op.recordId], pass)
		let state = pass.views.get(key) ?? null
		// A summary read earlier in this pass may predate `op` (committed since, or a live
		// relay): read it again, so versions written in between are not missed.
		if (state !== null && (seq === null || state.coveredSeq < seq)) {
			pass.views.delete(key)
			await this.readLiveViews(op.collection, [op.recordId], pass)
			state = pass.views.get(key) ?? null
			if (state !== null && seq !== null && state.coveredSeq < seq) state = null
		}
		const fields = this.liveViewFieldsFor(op.collection)
		if (state !== null && !liveViewFieldsCover(state.views.fields, fields)) {
			// The grant changed since the handshake (a scope refresh, a membership change)
			// to read more fields: register what the server's grant reads now (a field only
			// a client filter reads is never tracked; such a view stays unknown).
			const grant = this.serverGrantFields().get(op.collection) ?? []
			const registered = `${op.collection}\u0000${grant.join('\u0000')}`
			if (grant.length > 0 && !this.liveViewFieldsRegistered.has(registered)) {
				this.liveViewFieldsRegistered.add(registered)
				void this.store.registerLiveViewFields?.(op.collection, grant).catch(() => undefined)
			}
		}
		const known =
			state?.current && !state.views.overflow && liveViewFieldsCover(state.views.fields, fields)
		// Only a missing or stale summary is rebuilt: an overflowed one would overflow again,
		// and one narrower than a client-narrowed view (a field the grant does not read) is
		// as wide as it will ever be.
		if (state === null || !state.current) {
			this.store.requestLiveViewRebuild?.(op.collection, op.recordId)
		}
		if (!known || state === null)
			return this.unknownTombstoneDelivery(op, seq, snapshot, rows, pass)
		const held = liveViewsHeldBefore(
			state.views,
			seq ?? Number.POSITIVE_INFINITY,
			(values, lastSeq) => this.liveValuesInView(op.collection, op.recordId, values, lastSeq),
		)
		if (!held) return { sendOperation: false, deletion: null }
		if (op.type === 'delete') {
			pass.deletesSent.add(op.id)
			return {
				sendOperation: true,
				deletion: null,
				...this.redactionFor(op, seq ?? (await this.deliverySequenceOf(op))),
			}
		}
		let inView = await this.operationValuesInView(op, { ...snapshot, deleted: false }, rows)
		// The write's own history gate (access rules), apart from the proof that the view held
		// the record: a member of the record's former group who joined its current one only
		// after this write has no claim to its content.
		if (
			inView &&
			seq !== null &&
			!(await this.accessHistoryAllows(
				{ operation: op, deliverySequence: seq, scopeSnapshot: snapshot },
				rows,
			))
		) {
			inView = false
		}
		const deleteId = state.views.newestDelete?.id ?? null
		let deletion: Operation | null = null
		if (deleteId !== null && !pass.deletesSent.has(deleteId)) {
			const loaded = await this.loadOperationById(deleteId)
			if (loaded) {
				pass.deletesSent.add(deleteId)
				deletion =
					this.redactionFor(loaded.operation, loaded.deliverySequence).redacted ?? loaded.operation
			}
		}
		if (inView) {
			// A member who joined after the record was deleted has no claim to a stale write
			// onto it, whether or not the record's summary is known.
			const gate = await this.tombstoneStartGate(op, seq, snapshot, pass)
			if (gate === 'hold') return { sendOperation: false, deletion: null, hold: true }
			if (gate === 'deny') inView = false
		}
		return { sendOperation: inView, deletion }
	}

	/**
	 * A tombstoning operation whose record's summary is unknown. A delete is judged on its
	 * own values (null), as before. A write older than the record's delete is sent, as
	 * before, when its own values are in view: the fold keeps it (a later revival shows
	 * its fields), so a device without it would diverge. The record's newest delete goes
	 * first (at most once per pass), so the device ends deleted. For an access collection
	 * both go only to a session whose membership admits the write's values from before the
	 * record's current tombstone began (the first operation after its last live state:
	 * a later delete does not move it), so a member who joined after the record was
	 * deleted never receives its stale content; when that point cannot be pinned down
	 * (an older instance's operation in the way), the write is withheld from such a
	 * session.
	 */
	private async unknownTombstoneDelivery(
		op: Operation,
		seq: number | null,
		snapshot: OperationScopeSnapshot,
		rows: RecordRows | null,
		pass: TombstonePass,
	): Promise<TombstonePlan | null> {
		if (op.type === 'delete') return null
		const nothing = { sendOperation: false, deletion: null }
		if (!(await this.operationValuesInView(op, { ...snapshot, deleted: false }, rows))) {
			return nothing
		}
		const loadedDeletion = await this.newestDeleteOf(op.collection, op.recordId, pass)
		const deletion = loadedDeletion
			? (this.redactionFor(loadedDeletion.operation, loadedDeletion.deliverySequence).redacted ??
				loadedDeletion.operation)
			: null
		const access = this.store.getSchema()?.access
		if (
			access &&
			this.accessGrant !== null &&
			Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		) {
			if (
				seq !== null &&
				!(await this.accessHistoryAllows(
					{ operation: op, deliverySequence: seq, scopeSnapshot: snapshot },
					rows,
				))
			) {
				return nothing
			}
			// The membership must predate the tombstone this write lands on: see tombstoneStartGate.
			const gate = await this.tombstoneStartGate(op, seq, snapshot, pass)
			if (gate === 'hold') return { sendOperation: false, deletion: null, hold: true }
			if (gate === 'deny') return nothing
		}
		if (deletion && !pass.deletesSent.has(deletion.id)) {
			pass.deletesSent.add(deletion.id)
			return { sendOperation: true, deletion }
		}
		return { sendOperation: true, deletion: null }
	}

	/**
	 * For an access-rules member, whether a write that lands on a record's tombstone may be
	 * sent: the membership must predate the tombstone (the first operation after the
	 * record's last live state, which a later, newer delete does not move), read from the
	 * stored tombstone state or, failing that, a bounded replay of the record's history.
	 * Never denied on a guess: a member who held the record and missed the write would
	 * diverge after a revival, and the watermark would pass the write for good.
	 * Undetermined, a watermark stream is held before the write (see undeterminedTombstone).
	 * Both the known-summary and the unknown-summary paths go through here.
	 */
	private async tombstoneStartGate(
		op: Operation,
		seq: number | null,
		snapshot: OperationScopeSnapshot,
		pass: TombstonePass,
	): Promise<'allow' | 'deny' | 'hold'> {
		const access = this.store.getSchema()?.access
		if (!access || !this.isHistoryGated(op.collection) || !this.store.getTombstoneStart) {
			return 'allow'
		}
		let deletedAt: number | null = null
		let failure: unknown = null
		try {
			deletedAt = await this.store.getTombstoneStart(op.collection, op.recordId, op.id)
		} catch (error) {
			failure = error
		}
		if (deletedAt === null) {
			const verdict = await this.undeterminedTombstone(op, seq, pass, failure)
			return verdict === 'hold' ? 'hold' : verdict === 'withhold' ? 'deny' : 'allow'
		}
		return historyAllows(
			access,
			op.collection,
			{ ...(snapshot.post ?? {}), id: op.recordId },
			this.accessPrincipal,
			this.accessIntervals,
			deletedAt - 1,
			Date.now(),
		)
			? 'allow'
			: 'deny'
	}

	/**
	 * A delete that carries the record it removed (`previousData`, as a delete made through
	 * a server route does) is sent to a view that only held an earlier version of the record
	 * (before it moved elsewhere) without that record: the deletion must reach the view, but
	 * the content it removed may not. The copy keeps the id and declares no hash version,
	 * which is how a client already receives an operation the server rewrote (a schema
	 * transform): the client does not check the id of such an operation.
	 *
	 * Fails closed: for an access collection the content is kept only when the delete's own
	 * delivery sequence is known and this session's membership admitted the record's values
	 * at it. An unknown sequence is never replaced by "the end of the log" (that admits a
	 * membership opened after the delete): the payload is cut instead.
	 *
	 * @param seq - The delete's delivery sequence, or null when it cannot be established
	 * @returns `{ redacted }` when the delete must be cut down, else nothing
	 */
	private redactionFor(deletion: Operation, seq: number | null): { redacted?: Operation } {
		if (deletion.type !== 'delete' || !deletion.previousData) return {}
		if (deletion.encrypted !== undefined) return {}
		if (Object.keys(deletion.previousData).length === 0) return {}
		// The sequence only matters to a history gate, which only access collections have.
		const historyGated = this.isHistoryGated(deletion.collection)
		const readable =
			historyGated && seq === null
				? false
				: this.liveValuesInView(
						deletion.collection,
						deletion.recordId,
						deletion.previousData,
						seq ?? Number.POSITIVE_INFINITY,
					)
		if (readable) return {}
		const { hashVersion, ...rest } = deletion
		void hashVersion
		return { redacted: { ...rest, previousData: null } }
	}

	/**
	 * The last gate before the wire for every outbound path (the delivery stream, a live
	 * relay and a version-vector delta; a retransmission regenerates its batch through the
	 * stream). In an access-rules collection no operation leaves with old-scope content its
	 * recipient's gate cannot be shown to admit:
	 *
	 * - A delete that carries the record it removed (`previousData`, as one made through a
	 *   server route does) keeps that content only if the session's history gate admits it
	 *   at the delete's own delivery sequence. The sequence is read from the store by id;
	 *   when it cannot be established the content is cut (fail closed), never judged at "the
	 *   end of the log", which admits a membership that opened after the delete.
	 * - An update's `previousData` keeps its content only if the record's values before the
	 *   update (the server's own snapshot, never the writer's claim; its values after it
	 *   when there are none) are admitted at the update's delivery sequence. Otherwise (an
	 *   update that moves a record in from a group the session cannot read, or whose
	 *   sequence or snapshot is unknown) every entry that differs from the new value is cut.
	 *   The fold reads the base only to tell an unchanged restatement apart, except for
	 *   arrays, objects, counters and custom resolvers (see payload-gate.ts): cutting those
	 *   would make this replica fold differently. A record that enters the session's scope
	 *   arrives whole before the update that moved it (a scope entry carrying the folded
	 *   state), so the update is then withheld instead of cut: the entry already holds
	 *   everything it did. Without an entry the base is cut anyway (confidentiality first).
	 *
	 * The cut copy keeps the id and declares no hash version (see redactionFor). An operation
	 * that is withheld is returned as null. Other operations pass untouched.
	 */
	private async cutUnprovablePayloads(
		operations: readonly Operation[],
	): Promise<Array<Operation | null>> {
		const deletes = new Set<string>()
		const updates = new Set<string>()
		for (const op of operations) {
			if (
				op.encrypted !== undefined ||
				op.nodeId === SCOPE_ENTRY_NODE_ID ||
				op.previousData === null ||
				op.previousData === undefined ||
				!this.isHistoryGated(op.collection)
			) {
				continue
			}
			if (op.type === 'delete') deletes.add(op.id)
			else if (op.type === 'update' && Object.keys(op.previousData).length > 0) updates.add(op.id)
		}
		if (deletes.size === 0 && updates.size === 0) return [...operations]
		const judged = operations.filter((op) => deletes.has(op.id) || updates.has(op.id))
		const known = await this.findStoredOperations(judged)
		const snapshots = await this.scopeSnapshotsFor(judged.filter((op) => updates.has(op.id)))
		const schema = this.store.getSchema()
		const entered = new Set<string>()
		const result: Array<Operation | null> = []
		for (const op of operations) {
			const key = recordCacheKey(op.collection, op.recordId)
			if (op.nodeId === SCOPE_ENTRY_NODE_ID) {
				if (!isParentPlaceholder(op)) entered.add(key)
				result.push(op)
			} else if (deletes.has(op.id)) {
				result.push(
					this.redactionFor(op, known.get(op.id)?.deliverySequence ?? null).redacted ?? op,
				)
			} else if (updates.has(op.id)) {
				const seq = known.get(op.id)?.deliverySequence ?? null
				const snapshot = snapshots.get(op.id)
				const basis = snapshot?.pre ?? snapshot?.post ?? null
				if (
					seq !== null &&
					basis !== null &&
					this.liveValuesInView(op.collection, op.recordId, basis, seq)
				) {
					result.push(op)
					continue
				}
				let view: Operation | null | 'unreadable'
				try {
					view = operationSchemaView(op, this.schemaVersion, this.operationTransforms)
				} catch {
					view = 'unreadable'
				}
				const cut = cutPreviousData(op, schema?.collections[op.collection], view)
				if (!cut.changed) result.push(op)
				else if (cut.lostBase && entered.has(key)) result.push(null)
				else result.push(cut.operation)
			} else {
				result.push(op)
			}
		}
		return result
	}

	/** True when this session reads `collection` through an access-rules history gate. */
	private isHistoryGated(collection: string): boolean {
		const access = this.store.getSchema()?.access
		return (
			access !== undefined &&
			this.accessGrant !== null &&
			Object.prototype.hasOwnProperty.call(access.collections, collection)
		)
	}

	/** An operation's delivery sequence from the store, or null when it cannot be read. */
	private async deliverySequenceOf(op: Operation): Promise<number | null> {
		try {
			return (await this.findStoredOperations([op])).get(op.id)?.deliverySequence ?? null
		} catch {
			return null
		}
	}

	/** The record's newest delete (by the fold), read once per pass. */
	private async newestDeleteOf(
		collection: string,
		recordId: string,
		pass: TombstonePass,
	): Promise<LoadedOperation | null> {
		const key = recordCacheKey(collection, recordId)
		const known = pass.newestDeletes.get(key)
		if (known !== undefined) return known
		let deletion: LoadedOperation | null = null
		try {
			const state = await this.store.getRecordFoldState?.(collection, recordId)
			const id = state?.d?.o
			if (id) deletion = await this.loadOperationById(id)
		} catch {
			deletion = null
		}
		pass.newestDeletes.set(key, deletion)
		return deletion
	}

	/** Read the live-view summaries of records into the pass (absent ones as null). */
	/**
	 * Where a record's deletion began could not be determined (the lookup failed, or its
	 * history is longer than the replay bound) for a write onto it, judged for an
	 * access-rules member. A watermark stream (`pass.mode` 'hold', known sequence) is held
	 * before the write: nothing at or after it is sent and the watermark is not advanced,
	 * the record's summary is rebuilt, and the stream is pushed again shortly, for at most
	 * TOMBSTONE_HOLD_MAX_MS. When the hold cannot resolve in time, past the hold cap, or when
	 * the stream cannot be held, the write is withheld (RT-115): the gate never sends what it
	 * cannot prove the device may receive. The device keeps the record deleted, which is what
	 * it shows anyway; the record is remembered for the device (durably, when the store can),
	 * and if it is live again the device first receives its current state (withheldEntryFor),
	 * so it converges. Each outcome is logged and emitted.
	 */
	private async undeterminedTombstone(
		op: Operation,
		seq: number | null,
		pass: TombstonePass,
		failure: unknown,
	): Promise<'hold' | 'withhold' | 'send'> {
		if (pass.mode === 'probe') return 'send'
		const reason = failure !== null ? 'lookup-failed' : 'undetermined'
		if (pass.mode === 'hold' && seq !== null) {
			const since = this.tombstoneHoldSince.get(op.id)
			const now = Date.now()
			if (since === undefined) {
				if (this.tombstoneHoldSince.size >= ClientSession.maxTombstoneHolds) {
					// A flood of undetermined writes cannot hold the stream open: past the cap
					// the new ones are withheld like an expired hold.
					await this.withholdWrite(op, 'hold-expired', failure)
					return 'withhold'
				}
				this.tombstoneHoldSince.set(op.id, now)
				this.reportTombstoneUndetermined(op, reason, 'held', failure)
			} else if (since === Number.NEGATIVE_INFINITY) {
				// Expired and withheld already (a pass judging it again).
				return 'withhold'
			} else if (now - since >= TOMBSTONE_HOLD_MAX_MS) {
				this.tombstoneHoldSince.set(op.id, Number.NEGATIVE_INFINITY)
				await this.withholdWrite(op, 'hold-expired', failure)
				return 'withhold'
			}
			this.store.requestLiveViewRebuild?.(op.collection, op.recordId)
			this.scheduleTombstoneRetry()
			return 'hold'
		}
		await this.withholdWrite(op, reason, failure)
		return 'withhold'
	}

	/** Withhold a write from this device and remember its record (see undeterminedTombstone). */
	private async withholdWrite(
		op: Operation,
		reason: 'lookup-failed' | 'undetermined' | 'hold-expired',
		failure: unknown,
	): Promise<void> {
		this.reportTombstoneUndetermined(op, reason, 'withheld', failure)
		const key = recordCacheKey(op.collection, op.recordId)
		if (this.withheldRecords.has(key)) return
		this.withheldRecords.add(key)
		const nodeId = this.clientNodeId
		if (nodeId === null || !this.store.markDeliveryWithheld) return
		try {
			await this.store.markDeliveryWithheld(nodeId, op.collection, op.recordId)
		} catch (error) {
			// The mark lasts this session only: logged, so an operator can see it.
			this.logger?.log({
				timestamp: Date.now(),
				level: 'error',
				event: 'session.delivery_withheld_unrecorded',
				sessionId: this.sessionId,
				nodeId,
				error: error instanceof Error ? error.message : String(error),
				details: { collection: op.collection, recordId: op.recordId },
			})
		}
	}

	/**
	 * The record's current state to send before `op` when a write onto that record was
	 * withheld from this device (RT-115) and the record is live again, or null. `entry` is a
	 * scope entry the caller already built for `op`: it carries the same state, so it is used
	 * instead. The device's mark is cleared once it acknowledges `seq` (clearServedWithheld).
	 */
	private async withheldEntryFor(
		op: Operation,
		rows: RecordRows | null,
		seq: number | null,
		entry: Operation | null,
	): Promise<Operation | null> {
		const nodeId = this.clientNodeId
		if (nodeId === null) return entry
		await this.loadWithheld(nodeId)
		const key = recordCacheKey(op.collection, op.recordId)
		if (!this.withheldRecords.has(key)) return entry
		let state = entry
		if (state === null) {
			const row = await this.lookupRecordFields(op.collection, op.recordId, rows)
			if (!row) return null
			state = await this.scopeEntryForRecord(op.id, op.collection, op.recordId, row)
		}
		if (state !== null && seq !== null) {
			const served = this.withheldServed.get(key)
			this.withheldServed.set(key, {
				collection: op.collection,
				recordId: op.recordId,
				seq: Math.max(seq, served?.seq ?? seq),
			})
		}
		return state
	}

	/** Read the records withheld from this device in earlier sessions (once per session). */
	private loadWithheld(nodeId: string): Promise<void> {
		this.withheldLoad ??= (async () => {
			if (!this.store.getDeliveryWithheld) return
			try {
				for (const record of await this.store.getDeliveryWithheld(nodeId)) {
					this.withheldRecords.add(recordCacheKey(record.collection, record.recordId))
				}
			} catch (error) {
				this.logger?.log({
					timestamp: Date.now(),
					level: 'error',
					event: 'session.delivery_withheld_unreadable',
					sessionId: this.sessionId,
					nodeId,
					error: error instanceof Error ? error.message : String(error),
				})
			}
		})()
		return this.withheldLoad
	}

	/** Forget the withheld records whose current state the device has acknowledged. */
	private clearServedWithheld(acked: number): void {
		const nodeId = this.clientNodeId
		for (const [key, served] of this.withheldServed) {
			if (served.seq > acked) continue
			this.withheldServed.delete(key)
			this.withheldRecords.delete(key)
			if (nodeId === null || !this.store.clearDeliveryWithheld) continue
			void this.store
				.clearDeliveryWithheld(nodeId, served.collection, served.recordId)
				.catch(() => undefined) // Kept: the device receives the state once more, harmlessly.
		}
	}

	private reportTombstoneUndetermined(
		op: Operation,
		reason: 'lookup-failed' | 'undetermined' | 'hold-expired',
		action: 'held' | 'withheld',
		failure: unknown,
	): void {
		const message =
			failure !== null
				? failure instanceof Error
					? failure.message
					: String(failure)
				: action === 'held'
					? 'where the record was deleted is not known yet; delivery is held before this write'
					: 'where the record was deleted could not be determined; the write was withheld from this device'
		this.logger?.log({
			timestamp: Date.now(),
			level: action === 'withheld' || reason === 'lookup-failed' ? 'error' : 'warn',
			event: 'session.tombstone_delivery_undetermined',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			error: message,
			details: {
				collection: op.collection,
				recordId: op.recordId,
				operationId: op.id,
				reason,
				action,
			},
		})
		this.emitter?.emit({
			type: 'server:tombstone-delivery-undetermined',
			sessionId: this.sessionId,
			collection: op.collection,
			recordId: op.recordId,
			operationId: op.id,
			reason,
			action,
			message,
		})
	}

	/** Push the held stream again once the record's rebuild has had a chance to run. */
	private scheduleTombstoneRetry(): void {
		if (this.tombstoneRetryTimer !== null || this.state === 'closed') return
		this.tombstoneRetryTimer = setTimeout(() => {
			this.tombstoneRetryTimer = null
			// Backed off while it stays held: each pass re-judges the held writes.
			this.tombstoneRetryDelayMs = Math.min(
				this.tombstoneRetryDelayMs * 2,
				TOMBSTONE_HOLD_RETRY_MAX_MS,
			)
			void this.waitForRebuildOrDeadline()
				.catch(() => undefined)
				.then(() => this.pushDeliveryStream('continue'))
		}, this.tombstoneRetryDelayMs)
		this.tombstoneRetryTimer.unref?.()
	}

	/**
	 * Wait for the store's live-view work, but never past the earliest hold's deadline (or
	 * TOMBSTONE_HOLD_RETRY_MAX_MS): the store's whole backfill, other collections included,
	 * can run far longer than a hold may, and the hold's expiry must still be judged on time.
	 */
	private async waitForRebuildOrDeadline(): Promise<void> {
		const idle = this.store.whenLiveViewsIdle?.()
		if (!idle) return
		let earliest = Number.POSITIVE_INFINITY
		for (const since of this.tombstoneHoldSince.values()) {
			if (Number.isFinite(since)) earliest = Math.min(earliest, since + TOMBSTONE_HOLD_MAX_MS)
		}
		const bound = Math.max(0, Math.min(TOMBSTONE_HOLD_RETRY_MAX_MS, earliest - Date.now()))
		let timer: ReturnType<typeof setTimeout> | undefined
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, bound)
			timer.unref?.()
		})
		try {
			await Promise.race([idle, deadline])
		} finally {
			clearTimeout(timer)
		}
	}

	private async readLiveViews(
		collection: string,
		recordIds: readonly string[],
		pass: TombstonePass,
	): Promise<void> {
		const wanted = recordIds.filter((id) => !pass.views.has(recordCacheKey(collection, id)))
		if (wanted.length === 0 || !this.store.getRecordLiveViews) return
		let found: Map<string, RecordLiveViewsState>
		try {
			found = await this.store.getRecordLiveViews(collection, wanted)
		} catch (error) {
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.live_views_failed',
				sessionId: this.sessionId,
				nodeId: this.clientNodeId ?? undefined,
				error: error instanceof Error ? error.message : String(error),
				details: { collection, records: wanted.length },
			})
			found = new Map()
		}
		for (const id of wanted) pass.views.set(recordCacheKey(collection, id), found.get(id) ?? null)
	}

	/**
	 * A stored operation by id (one lookup) with its delivery sequence, or null. The
	 * sequence is null when the store cannot say: a caller that needs it for a history
	 * decision must then fail closed (see redactionFor).
	 */
	private async loadOperationById(id: string): Promise<LoadedOperation | null> {
		const known = (await this.findStoredOperations([{ id } as Operation])).get(id)
		if (!known) return null
		try {
			const range = await this.store.getOperationRange(
				known.nodeId,
				known.sequenceNumber,
				known.sequenceNumber,
			)
			const operation = range.find((candidate) => candidate.id === id)
			return operation ? { operation, deliverySequence: known.deliverySequence ?? null } : null
		} catch {
			return null
		}
	}

	/**
	 * True when this session's download scope of `collection` restricts it by field
	 * predicates: only then can a delete miss a device that held the record, so only
	 * then is a tombstoning operation decided by the live-view summary.
	 */
	private viewRestricts(collection: string): boolean {
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const scope = scopes?.[collection]
		return scope !== undefined && !isUnrestrictedScope(scope)
	}

	/**
	 * The fields this session's download scope of `collection` reads: a summary must
	 * cover them all to decide for this session (client query subsets are not part of
	 * it: they narrow what the device asks for, never what it may hold).
	 */
	private liveViewFieldsFor(collection: string): string[] {
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const fields = new Set(scopeFieldNames(scopes?.[collection]))
		fields.delete('id')
		return [...fields].sort()
	}

	/**
	 * Per collection, the fields the server's own grant reads: the auth provider's scopes
	 * (before the handshake narrows them), the schema's declared scope fields and the
	 * access-rules read grant. Client filters never contribute; the store keeps only the
	 * schema's scalar fields among them.
	 */
	private serverGrantFields(): Map<string, string[]> {
		const fields = new Map<string, Set<string>>()
		const add = (collection: string, names: readonly string[]): void => {
			const set = fields.get(collection) ?? new Set<string>()
			for (const name of names) if (name !== 'id') set.add(name)
			fields.set(collection, set)
		}
		for (const [collection, scope] of Object.entries(this.providerGrantScopes ?? {})) {
			add(collection, scopeFieldNames(scope))
		}
		for (const [collection, definition] of Object.entries(
			this.store.getSchema()?.collections ?? {},
		)) {
			const declared = (definition as { scope?: unknown }).scope
			if (Array.isArray(declared)) {
				add(
					collection,
					declared.filter((name): name is string => typeof name === 'string'),
				)
			}
		}
		for (const [collection, grant] of Object.entries(this.accessGrant ?? {})) {
			add(collection, scopeFieldNames(grant))
		}
		return new Map([...fields].map(([collection, set]) => [collection, [...set].sort()]))
	}

	/**
	 * Register the fields the server's grant reads with the store, so it keeps live-view
	 * summaries over them (see `live-views.ts`). Failures only leave tombstoning
	 * operations judged as before.
	 */
	private async registerLiveViewFields(): Promise<void> {
		if (!this.store.registerLiveViewFields) return
		for (const [collection, fields] of this.serverGrantFields()) {
			if (!this.viewRestricts(collection) || fields.length === 0) continue
			try {
				await this.store.registerLiveViewFields(collection, fields)
			} catch (error) {
				this.logger?.log({
					timestamp: Date.now(),
					level: 'warn',
					event: 'session.live_view_fields_failed',
					sessionId: this.sessionId,
					nodeId: this.clientNodeId ?? undefined,
					error: error instanceof Error ? error.message : String(error),
					details: { collection },
				})
			}
		}
	}

	/**
	 * True when a live version of a record (its projected values, live up to `lastSeq`)
	 * is inside this session's download scope and, for an access collection, passes the
	 * history gate at `lastSeq` (a membership opened by then admits it, from the state it
	 * received at joining). Query subsets are not consulted: a delete sent to a device
	 * whose narrower query view never held the record is a no-op on a record it may read.
	 */
	private liveValuesInView(
		collection: string,
		recordId: string,
		values: Record<string, unknown>,
		lastSeq: number,
	): boolean {
		const record = { ...values, id: recordId }
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		if (!recordMatchesScopes(collection, record, scopes)) return false
		const access = this.store.getSchema()?.access
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, collection)
		) {
			return true
		}
		return historyAllows(
			access,
			collection,
			record,
			this.accessPrincipal,
			this.accessIntervals,
			lastSeq,
			Date.now(),
		)
	}

	/** Download visibility of one operation judged on its own (snapshot) values. */
	private async operationValuesInView(
		stored: Operation,
		snapshot: OperationScopeSnapshot | null = null,
		rows: RecordRows | null = null,
	): Promise<boolean> {
		// Judged on the operation as the server schema reads it (RT-84): a stored
		// operation of an older schema version names its fields as its author did.
		const judged = this.schemaView(stored)
		const op = judged.ok ? judged.op : stored
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const subsets = this.syncQuerySubsets
		if (snapshot?.post) {
			// A snapshot captured before a scope field existed lacks it: judge that field
			// on the current row instead of as "no value" (RT-20).
			let current: MaterializedRecord | undefined
			let post: Record<string, unknown> | null = snapshot.post
			if (snapshotLacksScopeFields(op.collection, { pre: null, post }, scopes)) {
				current = await this.lookupRecordFields(op.collection, op.recordId, rows)
				post = snapshotValuesWithFallback(op.collection, post, scopes, current)
			}
			if (!post || !recordMatchesScopes(op.collection, { ...post, id: op.recordId }, scopes)) {
				return false
			}
			if (subsets.length === 0) return true
			current ??= await this.lookupRecordFields(op.collection, op.recordId, rows)
			return operationMatchesQuerySubsets(op, subsets, current)
		}
		// Visibility is judged on the server-materialized row plus op.data, never on the
		// writer's previousData (RT-3: it is unverified, so it could push an op into
		// another tenant's log or hide it from the writer's own devices). A partial
		// update (or a delete) may not carry the scope / query-subset fields in its own
		// data, so backfill them from the materialized record (including a soft-deleted
		// one) whenever they are missing. Only look up when needed so the common case
		// (inserts, or ops that already carry the fields) stays lookup-free.
		const needsBackfill =
			missingScopeFields(op, scopes).length > 0 || (subsets !== undefined && subsets.length > 0)
		const fullRecord = needsBackfill
			? await this.lookupRecordFields(op.collection, op.recordId, rows)
			: undefined

		if (!operationMatchesScopes(op, scopes, fullRecord)) {
			return false
		}
		return operationMatchesQuerySubsets(op, subsets, fullRecord)
	}

	/**
	 * Where the store already holds each of `operations` (by id), in one store read.
	 * Empty when the store cannot answer by id (a custom store without
	 * `findStoredOperations`): the upload then falls back to a per-operation (node,
	 * sequence) lookup and the store's own dedup at apply. Throws when the read fails:
	 * judged as new, a write the server holds could be refused and undone on its device.
	 */
	private async lookupStoredOperations(
		operations: Operation[],
	): Promise<Map<string, StoredOperationKey>> {
		if (!this.store.findStoredOperations) return new Map()
		return this.store.findStoredOperations(operations.map((op) => op.id))
	}

	/** {@link lookupStoredOperations} for delivery, where an unknown sequence fails closed. */
	private async findStoredOperations(
		operations: Operation[],
	): Promise<Map<string, StoredOperationKey>> {
		try {
			return await this.lookupStoredOperations(operations)
		} catch (error) {
			console.warn(
				`[kora] findStoredOperations failed; delivering without it: ${error instanceof Error ? error.message : String(error)}`,
			)
			return new Map()
		}
	}

	/**
	 * True when the batch lookup alone shows `op` is already stored and may be
	 * acknowledged as a duplicate with no further store work (RT-31, RT-39): this
	 * device's own operation stored under its node (its sequence repair may have
	 * renumbered it, keeping the id), or any other operation stored under exactly its
	 * (node, sequence, id), such as one the server itself delivered and the client
	 * echoed back. Never true for a store without the batch lookup.
	 */
	private isStoredDuplicate(op: Operation, batch: Map<string, StoredOperationKey>): boolean {
		const known = batch.get(op.id)
		if (!known || known.nodeId !== op.nodeId) return false
		const own = op.nodeId === this.clientNodeId && op.timestamp.nodeId === op.nodeId
		return own || known.sequenceNumber === op.sequenceNumber
	}

	/**
	 * The operation the store holds under `op`'s id (at the node and sequence the batch
	 * lookup found), or null when it is not there (the upload is then judged like any
	 * other: verified, validated, charged, and deduplicated by the store at apply). Throws
	 * when the read fails: acknowledging a delete unread would leave its effects undone.
	 */
	private async loadStoredOperation(
		op: Operation,
		batch: Map<string, StoredOperationKey>,
	): Promise<Operation | null> {
		const known = batch.get(op.id)
		if (!known) return null
		const range = await this.store.getOperationRange(
			known.nodeId,
			known.sequenceNumber,
			known.sequenceNumber,
		)
		return range.find((candidate) => candidate.id === op.id) ?? null
	}

	/**
	 * Refuse an upload that reuses a stored operation's id with different content (RT-77):
	 * terminal, nothing recorded or derived, logged and emitted as tampering. An honest
	 * client never does this (ids are content hashes), so the rejection only reaches a
	 * forger. No resolution is recorded: the id belongs to the stored operation.
	 */
	private refuseForgedDuplicate(op: Operation, storedCopy: Operation): void {
		this.forgedDuplicates += 1
		const message = `Operation "${op.id}" reuses the id of an operation the server stores, with different content (${storedCopy.type} ${storedCopy.collection}/${storedCopy.recordId} is stored; ${op.type} ${op.collection}/${op.recordId} was sent). Operation ids are content hashes, so this upload was altered. It is refused and has no effect.`
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.forged_duplicate',
			sessionId: this.sessionId,
			nodeId: this.clientNodeId ?? undefined,
			details: {
				operationId: op.id,
				uploadedNodeId: op.nodeId,
				uploaded: { type: op.type, collection: op.collection, recordId: op.recordId },
				stored: {
					type: storedCopy.type,
					collection: storedCopy.collection,
					recordId: storedCopy.recordId,
				},
			},
		})
		this.emitter?.emit({
			type: 'sync:forged-duplicate',
			nodeId: op.nodeId,
			operationId: op.id,
			collection: op.collection,
			message,
		})
		this.sendOperationRejected(op, FORGED_DUPLICATE_CODE, message, false)
	}

	/** Uploads refused for reusing a stored id with other content (RT-77). */
	getForgedDuplicateCount(): number {
		return this.forgedDuplicates
	}

	/**
	 * The recorded resolutions of the batch's own-node operations that the lookup did
	 * not find stored (RT-43, RT-47). Asked only for this session's own node, so the
	 * answer never reveals another device's (or tenant's) refusals. Throws when the read
	 * fails: judged again, a write the server took over out of band could be refused.
	 */
	private async findResolutions(
		operations: Operation[],
		stored: Map<string, StoredOperationKey>,
	): Promise<Map<string, OperationResolution>> {
		const nodeId = this.clientNodeId
		if (!this.store.findOperationResolutions || nodeId === null) return new Map()
		const ids = operations
			.filter((op) => op.nodeId === nodeId && op.timestamp.nodeId === nodeId && !stored.has(op.id))
			.map((op) => op.id)
		if (ids.length === 0) return new Map()
		const found = await this.store.findOperationResolutions(nodeId, ids)
		// Only ids the lookup did NOT find stored are asked for, so a `stored-elsewhere`
		// hit here is stale: it claims a stored copy the lookup has just disproved (the
		// copy was lost by a restore, RT-51). Acking on it would drop the operation, so it
		// is forgotten and the operation is judged normally (its real outcome is then
		// recorded in its place).
		for (const [id, resolution] of found) {
			if (resolution.outcome !== 'stored-elsewhere') continue
			found.delete(id)
			await this.store.deleteOperationResolution?.(nodeId, id)
		}
		return found
	}

	/** The highest resolved sequence of `nodeId` (0 without the store method or on error). */
	private async resolvedThrough(nodeId: string): Promise<number> {
		if (!this.store.getResolvedThrough) return 0
		try {
			return await this.store.getResolvedThrough(nodeId)
		} catch (error) {
			console.warn(
				`[kora] getResolvedThrough failed; advertising the stored maximum: ${error instanceof Error ? error.message : String(error)}`,
			)
			return 0
		}
	}

	/**
	 * Durably record how this session's own operation was resolved without being stored
	 * under its sequence. Awaited before the answer is sent: a failure propagates (the
	 * batch fails and is not acknowledged), so the client never acts on a resolution the
	 * server could forget.
	 */
	private async recordResolution(
		op: Operation,
		outcome: OperationResolutionOutcome,
		code: string | null,
		message: string | null,
	): Promise<void> {
		if (!this.store.recordOperationResolution || op.nodeId !== this.clientNodeId) return
		await this.store.recordOperationResolution({
			operationId: op.id,
			nodeId: op.nodeId,
			sequenceNumber: op.sequenceNumber,
			outcome,
			code,
			message,
		})
	}

	/**
	 * Refuse an operation for good (non-retriable): remember the refusal (RT-47), then
	 * tell the client. A resubmission of the same id is answered with this rejection
	 * without being judged again.
	 */
	private async refuseTerminally(op: Operation, code: string, message: string): Promise<void> {
		// A refusal decided while access rules were not in force for this session (it was
		// judged without its memberships) is not remembered: the session is closed and the
		// client resends, to be judged under the rules.
		if (this.refuseIfAccessUnenforceable()) return
		// Another instance may be rebuilding (or have rebuilt) the index without this one
		// knowing yet: a refusal judged on it must not be remembered. One meta read per
		// refusal, only under access rules.
		if (this.accessGeneration !== undefined && this.store.getAccessIndexState) {
			const state = await this.store.getAccessIndexState()
			if (state.rebuilding === true || (state.generation ?? null) !== this.accessGeneration) {
				this.refuseAccessChanged()
				return
			}
		}
		await this.recordResolution(op, 'refused', code, message)
		this.sendOperationRejected(op, code, message, false)
	}

	/**
	 * An own operation acknowledged as a duplicate of the copy stored under ANOTHER
	 * sequence (the client's sequence repair renumbered it, keeping its id): record the
	 * submitted sequence as resolved, so the handshake does not read it as lost (RT-43).
	 */
	private async noteStoredElsewhere(
		op: Operation,
		stored: Map<string, StoredOperationKey>,
	): Promise<void> {
		const known = stored.get(op.id)
		if (
			!known ||
			known.nodeId !== op.nodeId ||
			known.sequenceNumber === op.sequenceNumber ||
			op.nodeId !== this.clientNodeId
		) {
			return
		}
		await this.recordResolution(op, 'stored-elsewhere', null, null)
	}

	/** Refuse the rest of a batch for the per-minute ingest budget (retriable). */
	private sendRateLimited(): void {
		this.sendError(
			'RATE_LIMIT',
			`Session exceeded operation rate limit (${String(this.rateLimiter.limit)} ops/min for this device; a signed-in user's devices also share a per-user budget); retry in ${String(this.rateLimiter.retryAfterMs())} ms`,
			true,
		)
	}

	/**
	 * True when the store already holds exactly this operation (same node, sequence and
	 * id). Answered from the batch lookup when the store supports it.
	 */
	private async isStoredOperation(
		op: Operation,
		batch: Map<string, StoredOperationKey>,
	): Promise<boolean> {
		const known = batch.get(op.id)
		if (known) return known.nodeId === op.nodeId && known.sequenceNumber === op.sequenceNumber
		if (this.store.findStoredOperations) return false
		const stored = await this.store.getOperationRange(
			op.nodeId,
			op.sequenceNumber,
			op.sequenceNumber,
		)
		return stored.some((candidate) => candidate.id === op.id)
	}

	/**
	 * The scopes this session may write under. Fails closed: with auth configured but
	 * no accepted authentication, the session may write nothing (an empty scope map),
	 * never everything.
	 */
	private uplinkScopes(): ScopeMap | undefined {
		if (this.auth && !this.authContext) return {}
		return this.authContext?.uplinkScopes ?? this.authContext?.scopes
	}

	/**
	 * Upload authorization, independent from the client's downloaded/query view. The
	 * stored row (including a soft-deleted one) is always loaded when scopes apply and
	 * is authoritative; client-supplied previousData is never consulted.
	 */
	private async authorizeClientOperation(op: Operation): Promise<UplinkAuthorizationResult> {
		const scopes = this.uplinkScopes()
		const judgedByRules = this.accessRulesApply(op.collection)
		const stored =
			scopes || judgedByRules
				? await this.lookupRecordFields(op.collection, op.recordId)
				: undefined
		const scoped = authorizeUplinkWrite(op, stored ?? null, scopes)
		if (!scoped.allowed || !judgedByRules) return scoped
		// The authoritative decision is re-made inside the store's critical section; this
		// pre-check refuses early with the same rules and the memberships as read now.
		// With atomic intents, the record the fold would leave now (the store's preview);
		// a store without one has every outcome judged instead.
		const preview =
			op.atomicOps && Object.keys(op.atomicOps).length > 0 && op.type !== 'delete'
				? await this.previewResultingRecord(op)
				: undefined
		return this.accessDecision(op, stored ?? null, await this.readAccessIntervals(), preview)
	}

	/** The record `op` would leave now, from the store's preview (undefined without one). */
	private async previewResultingRecord(op: Operation): Promise<ResultingRecord | undefined> {
		if (!this.store.previewOperation) return undefined
		const record = await this.store.previewOperation(op)
		return record === null ? undefined : { values: record, deleted: false }
	}

	/** True when the collection's writes are judged by the schema's access rules. */
	private accessRulesApply(collection: string): boolean {
		const access = this.store.getSchema()?.access
		return (
			access !== undefined && Object.prototype.hasOwnProperty.call(access.collections, collection)
		)
	}

	/** The access-rule decision for an operation, given the writer's intervals. */
	private accessDecision(
		op: Operation,
		stored: Readonly<Record<string, unknown>> | null,
		intervals: readonly MembershipInterval[],
		resulting?: ResultingRecord | null,
	): UplinkAuthorizationResult {
		const access = this.store.getSchema()?.access
		if (!access || !this.accessRulesApply(op.collection)) return { allowed: true }
		// Re-checked here, inside the store's critical section: the index may have started
		// rebuilding since the batch was checked. The refusal is not remembered
		// (refuseTerminally): the session closes and the client resends.
		if (this.accessUnenforceable()) {
			return {
				allowed: false,
				code: 'ACCESS_DENIED',
				message: 'Access rules are not in force for this session; reconnect.',
			}
		}
		return authorizeAccessOperation(
			access,
			op,
			stored,
			this.accessPrincipal,
			intervals,
			Date.now(),
			resulting,
		)
	}

	/** The writer's membership intervals as the store holds them now. */
	private async readAccessIntervals(): Promise<MembershipInterval[]> {
		const { stored, granted } = await this.readAccessIntervalParts()
		return [...stored, ...granted]
	}

	/** {@link readAccessIntervals}: the store's intervals and the capability grants apart. */
	private async readAccessIntervalParts(): Promise<{
		stored: MembershipInterval[]
		granted: MembershipInterval[]
	}> {
		const userId = this.accessPrincipal.userId
		if (!this.store.getSchema()?.access) return { stored: [], granted: [] }
		const stored =
			userId !== null ? ((await this.store.getMembershipIntervals?.(userId)) ?? []) : []
		// Grants re-read with the memberships: a group deleted since the last refresh
		// grants nothing to the decision taken now. These intervals decide writes: a store
		// that cannot check grant liveness at commit time gets none (fail closed).
		if (this.store.reportsLiveGroups !== true) return { stored, granted: [] }
		// Only the grants the session holds now (a group missing at its last read and
		// restored since activates nothing before the session re-scopes), and still live.
		// The incarnation counts too: a group deleted since the grants were read (even if
		// restored) grants this session no write before it re-scopes.
		const held = this.grantedIntervals
		if (held.length === 0 || !this.store.getLiveGroups) return { stored, granted: [] }
		const live = await this.store.getLiveGroups(
			held.map((interval) => interval.group),
			Number.isFinite(this.grantsReadAtSeq) ? this.grantsReadAtSeq : undefined,
		)
		return { stored, granted: held.filter((interval) => live.has(interval.group)) }
	}

	/** This session's capability grants the schema can honor (see `AuthContext.accessGrants`). */
	private validGrants(): ValidAccessGrant[] {
		const access = this.store.getSchema()?.access
		if (!access) return []
		return validAccessGrants(access, this.authContext?.accessGrants, Date.now())
	}

	/**
	 * This session's capability grants as membership intervals of its principal, for the
	 * groups whose record exists: a deleted group grants nothing, as for its members.
	 */
	private async readGrantedIntervals(): Promise<MembershipInterval[]> {
		const { intervals, groups } = await readGrantedIntervalsFor(
			this.store,
			this.store.getSchema()?.access,
			this.authContext?.accessGrants,
			this.accessPrincipal.userId,
			Date.now(),
		)
		this.grantedGroups = groups
		return intervals
	}

	/**
	 * True when this update moved the record out of the session's scope, judged on the
	 * store's own before/after values (RT-15), never on the writer's previousData. An
	 * operation without a snapshot never produces a retraction (fail quiet: the
	 * client keeps what it already had, and no other tenant's record id leaks).
	 */
	private async scopeRetractionFor(
		op: Operation,
		snapshot: OperationScopeSnapshot | null = null,
		rows: RecordRows | null = null,
	): Promise<boolean> {
		// Access collections always retract: a record that leaves what the rules let this
		// user read is removed from the device, whatever the client's exit policy.
		const access = this.store.getSchema()?.access
		const ruleGoverned =
			access !== undefined &&
			this.accessGrant !== null &&
			Object.prototype.hasOwnProperty.call(access.collections, op.collection)
		if (this.scopeExitPolicy !== 'retract' && !ruleGoverned) return false
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		if (!scopes || !snapshot) return false
		const current = snapshotLacksScopeFields(op.collection, snapshot, scopes)
			? await this.lookupRecordFields(op.collection, op.recordId, rows)
			: undefined
		return snapshotExitsScopes(op, snapshot, scopes, current)
	}

	/** A scope-entry insert carrying a record's current values (RT-19), for a re-scope unit. */
	private async scopeEntryForRecord(
		triggerId: string,
		collection: string,
		recordId: string,
		row: MaterializedRecord,
		knownFoldState?: FoldState,
	): Promise<Operation | null> {
		const schema = this.store.getSchema()
		if (!schema || row._deleted === 1 || row._deleted === true) return null
		if (knownFoldState) {
			// The state holds the field versions and the newest timestamp too.
			return buildScopeEntryOperation({
				trigger: { id: triggerId, collection, recordId } as Operation,
				row,
				schema,
				timestamp: { wallTime: 0, logical: 0, nodeId: SCOPE_ENTRY_NODE_ID },
				foldState: knownFoldState,
				schemaVersion: this.schemaVersion,
			})
		}
		let fieldVersions: RecordFieldVersions | null = null
		if (this.store.getRecordFieldVersions) {
			try {
				fieldVersions = await this.store.getRecordFieldVersions(collection, recordId)
			} catch {
				// Fall back to a single whole-row stamp below.
			}
		}
		const foldState = await this.store.getRecordFoldState?.(collection, recordId).catch(() => null)
		let timestamp: HLCTimestamp = fieldVersions?.latest ?? {
			wallTime: 0,
			logical: 0,
			nodeId: 'kora:scope-entry',
		}
		if (!fieldVersions && this.store.getRecordLatestTimestamp) {
			try {
				timestamp = (await this.store.getRecordLatestTimestamp(collection, recordId)) ?? timestamp
			} catch {
				// Keep the fallback stamp.
			}
		}
		return buildScopeEntryOperation({
			trigger: { id: triggerId, collection, recordId } as Operation,
			row,
			schema,
			timestamp,
			fieldVersions,
			foldState,
			schemaVersion: this.schemaVersion,
		})
	}

	/**
	 * The scope-entry operation to send before `op` when `op` moved an existing record
	 * into this session's download scope (RT-19), or null. Judged on the store's own
	 * pre/post snapshot; built from the record's CURRENT row, and only while that row
	 * is live and still inside the scope (a record that has since left again, or was
	 * deleted, gets no entry: its later operations retract or delete it anyway).
	 * Operations without a snapshot (legacy rows, custom stores) never produce one.
	 */
	private async scopeEntryFor(
		op: Operation,
		snapshot: OperationScopeSnapshot | null,
		rows: RecordRows | null = null,
	): Promise<Operation | null> {
		const scopes = this.authContext?.downlinkScopes ?? this.authContext?.scopes
		const schema = this.store.getSchema()
		// An update, or an insert onto a record that already existed (an explicit-id server
		// write): either can bring an existing record into the scope.
		if (!scopes || !snapshot || !schema || !changesExistingRecord(op, snapshot)) return null
		const mayBeMissing = this.mayMissRecordBefore(op, snapshot, scopes)
		// Cheap pre-check on the snapshot alone; the row is read only for a candidate.
		if (
			!mayBeMissing &&
			!snapshotLacksScopeFields(op.collection, snapshot, scopes) &&
			!snapshotEntersScopes(op, snapshot, scopes)
		) {
			return null
		}
		const current = await this.lookupRecordFields(op.collection, op.recordId, rows)
		if (!current || current._deleted === 1 || current._deleted === true) return null
		if (!mayBeMissing && !snapshotEntersScopes(op, snapshot, scopes, current)) return null
		if (!recordMatchesScopes(op.collection, { ...current, id: op.recordId }, scopes)) return null
		let fieldVersions: RecordFieldVersions | null = null
		if (this.store.getRecordFieldVersions) {
			try {
				fieldVersions = await this.store.getRecordFieldVersions(op.collection, op.recordId)
			} catch {
				// Fall back to a single whole-row stamp below.
			}
		}
		// W7 / RT-29 (B2): the record's fold state rides on the entry (filtered to its fields).
		const foldState = await this.store
			.getRecordFoldState?.(op.collection, op.recordId)
			.catch(() => null)
		let timestamp = fieldVersions?.latest ?? op.timestamp
		if (!fieldVersions && this.store.getRecordLatestTimestamp) {
			try {
				timestamp =
					(await this.store.getRecordLatestTimestamp(op.collection, op.recordId)) ?? timestamp
			} catch {
				// Fall back to the trigger's timestamp: still at or above every field it wrote.
			}
		}
		return buildScopeEntryOperation({
			trigger: op,
			row: current,
			schema,
			timestamp,
			fieldVersions,
			foldState,
			schemaVersion: this.schemaVersion,
		})
	}

	/**
	 * Access rules: true when the client may lack a record it could already read before `op`.
	 * What a client gains with a group it joins is read some time after the join, and shows
	 * where records are by then. One that has since moved on to a group the client had all along
	 * is in neither part: not in what it gained, and not in what it held. One that was deleted
	 * at that moment is missing as well. Nothing but the operation that moved or restored the
	 * record tells, and it holds only what it changed, so the record goes with it. This looks at
	 * the operation alone, not at which unit ran when, so it holds across sessions too; a client
	 * that has the record merges the entry without effect.
	 */
	private mayMissRecordBefore(
		op: Operation,
		snapshot: OperationScopeSnapshot,
		scopes: ScopeMap,
	): boolean {
		const access = this.store.getSchema()?.access
		if (
			!access ||
			this.accessGrant === null ||
			!Object.prototype.hasOwnProperty.call(access.collections, op.collection) ||
			snapshot.post === null
		) {
			return false
		}
		const { pre, post } = snapshot
		if (pre === null) return op.type === 'update'
		const scope = Object.prototype.hasOwnProperty.call(scopes, op.collection)
			? scopes[op.collection]
			: undefined
		return scope !== undefined && scopeFieldNames(scope).some((field) => pre[field] !== post[field])
	}

	/**
	 * Read a record's current field values from the materialized store for scope /
	 * query-subset backfill. Includes soft-deleted rows so a relayed delete (whose op
	 * carries no fields) is still judged against the record's actual scope. Returns
	 * undefined when there is no such record (never materialized, or no schema); throws when
	 * the read fails, which says nothing about the record: an upload then ends the session
	 * (the client sends it again) and a delivery stops before the operation.
	 * `rows` are the rows one delivery pass prefetched for its own decisions.
	 */
	private async lookupRecordFields(
		collection: string,
		recordId: string,
		rows: RecordRows | null = null,
	): Promise<MaterializedRecord | undefined> {
		const cached = rows?.get(recordCacheKey(collection, recordId))
		if (cached !== undefined) return cached ?? undefined
		return (await readStoredRow(this.store, collection, recordId)) ?? undefined
	}

	/**
	 * Hand an awareness update to the server's relay, with the record its cursor
	 * names, read from the store, so the relay can deliver it only to sessions whose
	 * download scope contains that record (the rule of the Yjs doc channel).
	 * Awareness is purely ephemeral: nothing is persisted.
	 */
	private async handleAwarenessUpdate(msg: AwarenessUpdateMessage): Promise<void> {
		if (!this.onAwarenessUpdate) return
		const state = msg.states[String(msg.clientId)]
		const cursor: unknown = state ? (state as { cursor?: unknown }).cursor : undefined
		if (cursor === undefined || cursor === null) {
			this.onAwarenessUpdate(this.sessionId, msg)
			return
		}
		const collection = (cursor as { collection?: unknown }).collection
		const recordId = (cursor as { recordId?: unknown }).recordId
		if (
			typeof cursor !== 'object' ||
			typeof collection !== 'string' ||
			typeof recordId !== 'string' ||
			!isStorableIdentifier(collection) ||
			!isStorableIdentifier(recordId)
		) {
			this.onAwarenessUpdate(this.sessionId, msg, { invalid: true })
			return
		}
		let read = this.presenceRecords.peek(collection, recordId)
		if (read === undefined) {
			// Each cursor on a record not read lately costs a store read, so lookups are
			// budgeted per session; past the budget the state is relayed to nobody (presence
			// is ephemeral and the next update within budget restores it).
			if (!this.presenceLookupLimiter.allow(1)) {
				this.onAwarenessUpdate(this.sessionId, msg, { invalid: true })
				return
			}
			try {
				read = await this.presenceRecords.read(collection, recordId)
				// A write to the record committed while it was read: the row may predate it,
				// and the server's re-decision for that write may already have run. Read again
				// (the read is shared with that re-decision) rather than relay on the old row.
				const key = presenceRecordKey(collection, recordId)
				for (
					let attempt = 0;
					attempt < MAX_PRESENCE_REREADS && this.presenceRecords.touchedSince(key, read.asOf);
					attempt++
				) {
					read = await this.presenceRecords.read(collection, recordId)
				}
			} catch {
				// Unreadable now: nobody may see it until it can be decided again.
				this.onAwarenessUpdate(this.sessionId, msg, { invalid: true })
				return
			}
		}
		this.onAwarenessUpdate(this.sessionId, msg, {
			collection,
			recordId,
			stored: read.stored,
			asOf: read.asOf,
		})
	}

	/**
	 * A Yjs doc-channel update is a write to a richtext field: the sender must be
	 * allowed to write the stored record (same rule as operation uploads). The stored
	 * row is handed to the relay so delivery can be limited to sessions whose download
	 * scope contains the record.
	 */
	private async handleYjsDocUpdate(msg: YjsDocUpdateMessage): Promise<void> {
		if (!this.onYjsDocUpdate) return
		// Bounded before anything costs a read or a fan-out. Live updates only: rich text also
		// syncs as operations, so a dropped one loses nothing durable.
		const bytes = decodedBase64Length(msg.update)
		if (bytes > this.maxYjsUpdateBytes) {
			this.sendError(
				'YJS_UPDATE_TOO_LARGE',
				`A live rich-text update of ${String(bytes)} bytes is over the server's ${String(this.maxYjsUpdateBytes)}-byte limit; it was not relayed.`,
				false,
			)
			return
		}
		if (!this.yjsRateLimiter.allow(1)) {
			if (!this.yjsThrottleNotified) {
				this.yjsThrottleNotified = true
				this.sendError(
					'YJS_UPDATE_THROTTLED',
					`More than ${String(this.yjsRateLimiter.limit)} live rich-text updates a minute: further ones are dropped for ${String(this.yjsRateLimiter.retryAfterMs())} ms.`,
					true,
				)
			}
			return
		}
		this.yjsThrottleNotified = false
		let stored: MaterializedRecord | null
		try {
			stored = (await this.lookupRecordFields(msg.collection, msg.recordId)) ?? null
		} catch (error) {
			// Dropped, as above: not worth the session, since the text also syncs as operations.
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.yjs_update_undecided',
				sessionId: this.sessionId,
				nodeId: this.clientNodeId ?? undefined,
				error: error instanceof Error ? error.message : String(error),
				details: { collection: msg.collection, recordId: msg.recordId },
			})
			return
		}
		let decision = authorizeRecordWrite(msg.collection, msg.recordId, stored, this.uplinkScopes())
		const access = this.store.getSchema()?.access
		if (decision.allowed && access && this.accessRulesApply(msg.collection)) {
			decision = authorizeAccessFieldUpdate(
				access,
				msg.collection,
				msg.recordId,
				msg.field,
				stored,
				this.accessPrincipal,
				await this.readAccessIntervals(),
				Date.now(),
			)
		}
		if (!decision.allowed) {
			this.logger?.log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'session.yjs_update_rejected',
				sessionId: this.sessionId,
				nodeId: this.clientNodeId ?? undefined,
				details: { collection: msg.collection, recordId: msg.recordId, code: decision.code },
			})
			return
		}
		this.onYjsDocUpdate(this.sessionId, msg, stored)
	}

	/** A legacy client's duplicate pair was stored (RT-37): count it and log it. */
	private recordLegacySequencePair(pair: LegacySequencePair): void {
		this.legacySequencePairs += 1
		this.logger?.log({
			timestamp: Date.now(),
			level: 'warn',
			event: 'session.legacy_sequence_pair',
			sessionId: this.sessionId,
			nodeId: pair.nodeId,
			details: {
				operationId: pair.operationId,
				sequenceNumber: pair.sequenceNumber,
				holderIds: pair.holderIds,
				legacyWriter: pair.legacyWriter,
				message: pair.legacyWriter
					? 'A client without the sequenceReservation capability (Kora <= beta.12) uploaded a second operation under a held sequence number. Both are stored and delivered. Upgrade the client.'
					: 'An operation shares its sequence number with one stored before sequence enforcement (Kora <= beta.12). Both are stored.',
			},
		})
	}

	private sendError(code: string, message: string, retriable: boolean): void {
		const errorMsg: SyncMessage = {
			type: 'error',
			messageId: generateUUIDv7(),
			code,
			message,
			retriable,
		}
		this.sendToClient(errorMsg)
	}

	/**
	 * Reject one specific client operation, tied to its id, so the submitter can
	 * divert it out of its pending queue into a durable rejected store rather than
	 * losing it or retrying forever. The op is NOT materialized, so no other
	 * replica ever sees it.
	 */
	private sendOperationRejected(
		op: Operation,
		code: string,
		message: string,
		retriable: boolean,
	): void {
		const rejectedMsg: SyncMessage = {
			type: 'operation-rejected',
			messageId: generateUUIDv7(),
			operationId: op.id,
			collection: op.collection,
			recordId: op.recordId,
			code,
			message,
			retriable,
		}
		this.sendToClient(rejectedMsg)
	}

	private handleTransportClose(): void {
		if (this.state === 'closed') return
		this.noteLineCut()
		this.pace.end(this.judgeLine)
		this.state = 'closed'
		this.ended.abort()
		this.clearSessionTimers()
		this.flushOrphanedRelays()
		this.emitter?.emit({ type: 'sync:disconnected', reason: 'transport closed' })
		this.onClose?.(this.sessionId)
	}
}

/** Key of a record in the delivery chunk's prefetch cache. */
/** Rows one delivery pass read in advance for its own decisions, by {@link recordCacheKey}. */
type RecordRows = Map<string, MaterializedRecord | null>

function recordCacheKey(collection: string, recordId: string): string {
	return `${collection}\u0000${recordId}`
}

/**
 * Whether `op` changes a record that existed before it: an update, or an insert onto an
 * existing record (an explicit-id server write, which the fold merges per field). Only
 * such an operation can move a record into or out of a scope; a fresh insert enters
 * with its own values.
 */
function changesExistingRecord(op: Operation, snapshot: OperationScopeSnapshot): boolean {
	return op.type === 'update' || (op.type === 'insert' && snapshot.pre !== null)
}

/** One retraction of an operation batch, with its stream position. */
type ScopeRetraction = NonNullable<OperationBatchMessage['retractions']>[number]

/** A relay message waiting to be sent (see `ClientSession.heldRelays`). */
interface HeldRelay {
	message: SyncMessage
	/** The operations the message delivers. */
	operations: Operation[]
	/** The operations whose scope exit the message's retractions report. */
	sources: Operation[]
	/** Record keys (`recordCacheKey`) the message retracts. */
	retracted: string[]
}

/** A relay message sent and awaiting the client's acknowledgment. */
interface PendingRelay {
	message: SyncMessage
	/** The operations the message delivers. */
	ops: Operation[]
	/** The operations whose scope exit its retractions report (orphan buffer only). */
	sources: Operation[]
	sentAtMs: number
}

/**
 * One item of a session's delivery stream: a stored operation, a retraction of its
 * record, or a synthesized scope entry sharing the triggering operation's sequence.
 */
type DeliverableOperation = DeliveredOperation & {
	retraction?: boolean
	scopeEntry?: boolean
	/**
	 * A synthesized scope entry (a re-scope unit's or one before its trigger). Unlike
	 * `scopeEntry`, which only says that a batch may not end after it, this never changes:
	 * it places the entry after a retraction at the same sequence (delivery position
	 * sequence + 0.5).
	 */
	synthesized?: boolean
	/** A re-scope unit's narrowing (sent as the batch's `accessNarrowing`, not an operation). */
	accessNarrowing?: Record<string, Record<string, unknown> | null>
	/** The first item of a re-scope unit: a batch starts with it. */
	unitStart?: boolean
	/** The operation as it goes on the wire, for the operation it was worked out from. */
	wire?: { operation: Operation; encoded: SerializedOperation; bytes: number }
}

/** What a client was given at its watermark, ahead of the stream (see `rescopeAtWatermark`). */
interface BaseUnit {
	readonly base: number
	readonly through: number
	/** The memberships the client was scoped under. */
	readonly held: MembershipInterval[]
	readonly entries: EntryBasis
	/** The client removed records for it (now, or in the session that began it). */
	readonly narrowed: boolean
}

/**
 * A rules key the client gets only when its watermark reaches `until`. The key says that the
 * device holds what the rules admit, so it must not have it while something is still to come.
 */
interface OwedRulesKey {
	readonly key: string
	readonly until: number
	/** What it is given instead before that: where to go on from. */
	readonly meanwhile: string
	/** The batches that carried the key. */
	readonly sentWith: Set<string>
}

/** A batch or page the client has not acknowledged yet. */
interface OutstandingBatch {
	readonly bytes: number
	readonly sentAtMs: number
	/** The record it carries, when that is the only one. */
	readonly only: { readonly collection: string; readonly recordId: string } | null
}

/** What a session remembers of the narrowing it sent last. */
interface LastNarrowing {
	readonly at: number
	/** The batch that carries it, once sent. */
	messageId: string | null
	/** The client's newest own write when it had narrowed, if it says so. */
	ownSequence: number | null
	/** Records sent back since because the client wrote to them. */
	readonly returned: Set<string>
}

function newNarrowing(): LastNarrowing {
	return { at: Date.now(), messageId: null, ownSequence: null, returned: new Set() }
}

/** A turn to send a full download, and since when it is held. */
interface HeldTurn extends DownloadTurn {
	readonly since: number
}

/** The grants a unit's entries were chosen by, and what they are known to include. */
interface EntryBasis {
	readonly held: Record<string, Record<string, unknown>>
	readonly current: Record<string, Record<string, unknown>>
	readonly throughSeq: number
}

/**
 * The wire format a serializer frames messages with: its own report when it has one, protobuf
 * for the fixed protobuf serializer, and JSON otherwise.
 */
function framingWireFormat(serializer: MessageSerializer): WireFormat {
	if (typeof serializer.getWireFormat === 'function') return serializer.getWireFormat()
	if (serializer instanceof ProtobufMessageSerializer) return 'protobuf'
	return 'json'
}

/** True when every identifier of `op` can be stored and looked up by every store (RT-65). */
function operationIdentifiersStorable(op: Operation): boolean {
	return (
		isStorableIdentifier(op.id) &&
		isStorableIdentifier(op.nodeId) &&
		isStorableIdentifier(op.collection) &&
		isStorableIdentifier(op.recordId) &&
		(Array.isArray(op.causalDeps) ? op.causalDeps.every(isStorableIdentifier) : true)
	)
}

/**
 * `delivery.partition_miss` reports already logged, per store (`collection\0field`): every
 * session of a server meets the same misses, so one line per collection and field is
 * enough. Keyed by store so servers in one process (tests) report independently.
 */
const PARTITION_MISSES_REPORTED = new WeakMap<object, Set<string>>()

/** True when some collection of the map is scoped by a disjunction (`$or`). */
function scopeMapHasDisjunction(map: ScopeMap | undefined): boolean {
	if (!map) return false
	return Object.values(map).some((scope) => isScopeDisjunction(scope))
}

/** Access-rule state of one delivery stream run: the grant the client holds so far. */
interface AccessStreamRun {
	/** The membership intervals the client holds at the point the run has reached. */
	held: MembershipInterval[] | null
	/**
	 * The delivery sequence `held` was rebuilt for (roles changed in place after it are
	 * unknown), or null once a unit has run (then `held` is exactly what was sent).
	 */
	asOfSeq: number | null
	/**
	 * Every operation up to here was stored before this run began reading, so a run that read
	 * to the end of the log is past it even if the last numbers belong to no operation.
	 */
	committedThrough?: number
	/** Set by the filter: a unit at this sequence is too large for one batch. */
	pagedUnitAt?: number
	/** Live-view summaries read and deletes sent during this run (see tombstoneDelivery). */
	tombstones?: TombstonePass
	/**
	 * Writes this pass holds (delivery sequence -> operation id): skipped, while the
	 * watermark stays below the lowest (see undeterminedTombstone).
	 */
	heldWrites?: Map<number, string>
	/**
	 * The chunk was read through the delivery index (set by the stream): a membership change
	 * that re-grants the session ends the judgment of the chunk at its operation, because the
	 * rest of the chunk was read under sources that followed the old grant.
	 */
	splitOnUnit?: boolean
	/** Set by the filter: the delivery sequence of the operation the chunk ended after. */
	stoppedAfter?: number
	/**
	 * What each re-scope unit of this run covered: its entries carry a record's values as of
	 * `throughSeq` or later (read before the unit was built), so a retraction at or below it
	 * must not undo an entry (see retractionCoveredByEntry). A later unit with nothing new to
	 * send must not hide an earlier one, so they accumulate.
	 */
	entryBases?: EntryBasis[]
}

/** The lowest delivery sequence this pass holds a write before, or Infinity. */
function lowestHeld(run: AccessStreamRun): number {
	let lowest = Number.POSITIVE_INFINITY
	for (const seq of run.heldWrites?.keys() ?? []) if (seq < lowest) lowest = seq
	return lowest
}

/** What to send for an operation after which the record is deleted (tombstoneDelivery). */
interface TombstonePlan {
	sendOperation: boolean
	/** The operation as it is sent when that differs from the stored one (a redacted delete). */
	redacted?: Operation
	deletion: Operation | null
	/** Undetermined: hold the stream before this operation (see undeterminedTombstone). */
	hold?: true
}

/** What one delivery pass read and sent for tombstoning operations. */
interface TombstonePass {
	/**
	 * What an undetermined tombstone does (see undeterminedTombstone): `hold` a watermark
	 * stream, `send` where a stream cannot be held, or decide silently (`probe`: nothing
	 * is sent, e.g. which nodes a session may learn of).
	 */
	mode: 'hold' | 'send' | 'probe'
	/** Live-view summaries by record (`recordCacheKey`); null when the store has none. */
	views: Map<string, RecordLiveViewsState | null>
	/** Deletes already sent in this pass (each is sent at most once per pass). */
	deletesSent: Set<string>
	/** Each record's newest delete, read once per pass (see newestDeleteOf). */
	newestDeletes: Map<string, LoadedOperation | null>
}

/** Refusal code of an uploaded delete that carries a payload. */
const INVALID_DELETE_PAYLOAD = 'INVALID_DELETE_PAYLOAD'

/**
 * True when an uploaded delete holds a payload the id covers: `data`, `previousData` or
 * `atomicOps`. `fieldVersions` and `foldState` are not in this list on purpose: they are
 * unhashed, server-authored metadata that every uploaded operation has stripped right
 * after decoding (before any check, store write or relay), so a delete carrying only
 * those is accepted without them.
 */
function uploadedDeleteCarriesPayload(op: Operation): boolean {
	return (
		(op.data !== null && op.data !== undefined) ||
		(op.previousData !== null && op.previousData !== undefined) ||
		(op.atomicOps !== undefined && Object.keys(op.atomicOps).length > 0)
	)
}

/** A stored operation with its delivery sequence (null when the store cannot say). */
interface LoadedOperation {
	operation: Operation
	deliverySequence: number | null
}

function newTombstonePass(mode: TombstonePass['mode'] = 'send'): TombstonePass {
	return { mode, views: new Map(), deletesSent: new Set(), newestDeletes: new Map() }
}

/**
 * For a client that applies a batch's retractions before its operations: the first
 * index (at most `limit`) of a retraction whose record has an operation earlier in
 * `items`, where a batch may end just before it (not after a scope entry, which shares
 * its trigger's sequence). -1 when there is none.
 */
function unorderedRetractionCut(items: readonly DeliverableOperation[], limit: number): number {
	const touched = new Set<string>()
	const last = Math.min(limit, items.length - 1)
	for (let index = 0; index <= last; index++) {
		const item = items[index]
		if (!item) break
		const key = recordCacheKey(item.operation.collection, item.operation.recordId)
		if (item.retraction) {
			if (index > 0 && touched.has(key) && items[index - 1]?.scopeEntry !== true) return index
		} else if (item.accessNarrowing === undefined) {
			touched.add(key)
		}
	}
	return -1
}

/**
 * Split a relay for a client that applies a batch's retractions before its operations:
 * a new message starts before each retraction whose record has an operation earlier in
 * the current one. Retraction positions are rebased to their message.
 */
export function splitRelayForUnorderedRetractions(
	operations: readonly Operation[],
	retractions: readonly ScopeRetraction[],
): Array<{ operations: Operation[]; retractions: ScopeRetraction[] }> {
	const segments: Array<{ operations: Operation[]; retractions: ScopeRetraction[] }> = []
	let current = { operations: [] as Operation[], retractions: [] as ScopeRetraction[] }
	let touched = new Set<string>()
	let consumed = 0
	const take = (until: number): void => {
		for (; consumed < until; consumed++) {
			const op = operations[consumed]
			if (!op) break
			current.operations.push(op)
			touched.add(recordCacheKey(op.collection, op.recordId))
		}
	}
	for (const retraction of retractions) {
		take(retraction.afterOperations ?? 0)
		if (touched.has(recordCacheKey(retraction.collection, retraction.recordId))) {
			segments.push(current)
			current = { operations: [], retractions: [] }
			touched = new Set()
		}
		current.retractions.push({ ...retraction, afterOperations: current.operations.length })
	}
	take(operations.length)
	segments.push(current)
	return segments
}

/**
 * A re-scope unit as items of the stream at sequence `seq`: the narrowing, then the entries.
 * Every item but the last is marked so that no batch ends inside the unit.
 */
function rescopeItems(
	seq: number,
	narrowing: RescopeBasis['narrowing'],
	entries: readonly RescopeEntry[],
): DeliverableOperation[] {
	const items: DeliverableOperation[] = []
	if (narrowing !== null) {
		items.push({
			operation: { id: 'kora:narrowing', collection: '', recordId: '' } as Operation,
			deliverySequence: seq,
			scopeEntry: true,
			accessNarrowing: narrowing,
		})
	}
	for (const entry of entries) {
		items.push({
			operation: entry.operation,
			deliverySequence: seq,
			scopeEntry: true,
			synthesized: true,
			wire: { operation: entry.operation, encoded: entry.encoded, bytes: entry.bytes },
		})
	}
	const first = items[0]
	if (first) first.unitStart = true
	return items
}

/** How many operations to read next, from the size of those just read. */
function nextScanLimit(
	chunk: readonly DeliveredOperation[],
	limit: number,
	most: number,
	batchBytes: number,
): number {
	if (chunk.length === 0) return limit
	let bytes = 0
	for (const { operation } of chunk) {
		bytes += roughSize(operation.data) + roughSize(operation.previousData) + 200
	}
	const fits = Math.floor((SCAN_BATCHES * batchBytes) / (bytes / chunk.length))
	return Math.max(1, Math.min(fits, most, limit * 4))
}

/** About how many characters a value takes, without serializing it. */
function roughSize(value: unknown): number {
	if (typeof value === 'string') return value.length
	if (value === null || typeof value !== 'object') return 8
	if (ArrayBuffer.isView(value)) return value.byteLength
	let size = 0
	for (const [key, member] of Object.entries(value)) size += key.length + roughSize(member)
	return size
}

/** Let a re-scope unit's last item end a batch (every earlier item is marked as an entry). */
function endUnit(unit: DeliverableOperation[]): void {
	const last = unit[unit.length - 1]
	if (last) last.scopeEntry = false
}

/** A reported delivery anchor, or null when absent or not an operation id. */
function deliveryAnchorField(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null
}

/** Whether an operation's content is encrypted end to end, in either protocol's form. */
function isSealed(op: Operation): boolean {
	return (
		op.encrypted !== undefined ||
		SyncEncryptor.isEncryptedPayload(op.data) ||
		SyncEncryptor.isEncryptedPayload(op.previousData)
	)
}

/**
 * A reported delivery watermark, or null when absent or not a non-negative safe integer
 * (the decoder does not check the field: a `null` or a string must not count as one).
 */
function deliveryWatermarkField(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * The number of bytes a base64 string decodes to, without decoding it: trailing `=` padding is
 * not payload (a 1,024-byte update encodes to 1,368 characters, two of them padding).
 */
function decodedBase64Length(encoded: string): number {
	let end = encoded.length
	while (end > 0 && end > encoded.length - 2 && encoded.charCodeAt(end - 1) === 61) end--
	return Math.floor((end * 3) / 4)
}
