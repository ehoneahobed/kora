// @korajs/sync — public API
// Every export here is a public API commitment. Be explicit.

// === Types ===
export type {
	QueueStorage,
	QuarantinedOperation,
	RejectedOperation,
	RejectedOperationStorage,
	DeliveryAnchorRecord,
	HistoryEpochRecord,
	HistoryRecoveryReport,
	UnrecoveredOperation,
	SyncStatePersistence,
	SyncAuthRequest,
	BulkReplicationConfig,
	SyncConfig,
	SyncEncryptionConfig,
	SyncScopeContext,
	SyncScopeMap,
	SyncState,
	SyncStatus,
	SyncStatusInfo,
	SyncPhase,
	SyncSettlementOptions,
	SyncSettlementResult,
	ActiveApplyFailure,
	DeltaCursor,
	LocalNodeInfo,
	HeldNodeInfo,
	HeldWriteInfo,
	HeldReason,
	AdoptionScheduleInfo,
	TerminalRejectionRecord,
} from './types'

export {
	InvalidScopeError,
	MemoryRejectedOperationStorage,
	ScopeViolationError,
	SYNC_STATES,
	SYNC_STATUSES,
} from './types'

// === Status summary (indicator copy shared by Kora apps) ===
export { summarizeSyncStatus } from './status/summarize'
export type {
	SummarizeSyncOptions,
	SyncSummary,
	SyncSummaryState,
	SyncTone,
} from './status/summarize'

// === Scope Filtering ===
export { filterOperationsByScope, operationMatchesScope } from './scopes/scope-filter'
export type { ScopeSnapshotOptions } from './scopes/scope-snapshot'
export {
	dedupeQuerySubsets,
	querySubsetContains,
	operationMatchesQuerySubsets,
	type SyncQuerySubset,
} from './scopes/query-subset'

// === Delta Cursor ===
export {
	createDeltaCursorFromBatch,
	decodeDeltaCursor,
	encodeDeltaCursor,
	sliceOperationsAfterCursor,
} from './delta/delta-cursor'

// === SyncStore Interface ===
export type {
	ApplyFailureReason,
	ApplyResult,
	BulkReplication,
	BulkReplicationMergeResult,
	BulkReplicationProgress,
	SyncStore,
	SyncStoreBatch,
} from './engine/sync-store'

// === Protocol Messages ===
export type {
	AcknowledgmentMessage,
	ErrorMessage,
	HandshakeMessage,
	DeviceStatusMessage,
	HeartbeatMessage,
	HistoryAnswerMessage,
	HistoryOfferMessage,
	HandshakeResponseMessage,
	OperationBatchMessage,
	OperationProbeAnswer,
	OperationRejectedMessage,
	SerializedOperation,
	SyncMessage,
	WireFormat,
} from './protocol/messages'

export {
	MAX_HISTORY_EPOCH_LENGTH,
	MAX_HISTORY_OFFER_IDS,
	MAX_PROBE_OPERATION_IDS,
} from './protocol/messages'

export {
	isClientSchemaVersionSupported,
	isSchemaMismatchReject,
	SCHEMA_MISMATCH_PREFIX,
} from './protocol/schema-version'

export {
	declaredProtocolVersion,
	HISTORY_NOT_ACCEPTED,
	HISTORY_NOT_VERIFIABLE,
	IMPLAUSIBLE_SEQUENCE,
	INVALID_OPERATION_ID,
	LEGACY_SYNC_PROTOCOL_VERSION,
	PLAINTEXT_REJECTED,
	PROTOCOL_VERSION_UNSUPPORTED,
	REBASE_REQUIRED,
	SYNC_PROTOCOL_VERSION,
} from './protocol/protocol-version'

export {
	isAcknowledgmentMessage,
	isErrorMessage,
	isHandshakeMessage,
	isDeviceStatusMessage,
	isHandshakeResponseMessage,
	isOperationBatchMessage,
	isOperationRejectedMessage,
	isSyncMessage,
} from './protocol/messages'

// === Serialization ===
export type { MessageSerializer } from './protocol/serializer'

export {
	JsonMessageSerializer,
	versionVectorToWire,
	wireToVersionVector,
} from './protocol/serializer'

// The protobuf wire format is an explicit opt-in. These re-exports keep the 1.0.0 import
// path working, but they are tree-shaken (the package is `sideEffects: false` and the module
// touches protobufjs only when it encodes or decodes). Import them from
// `@korajs/sync/protobuf` to make the opt-in visible, and to keep protobufjs out of the
// default import graph in tools that do not tree-shake.
export {
	NegotiatedMessageSerializer,
	ProtobufMessageSerializer,
} from './protocol/protobuf-serializer'

// === Transport ===
export type {
	SyncTransport,
	TransportCloseHandler,
	TransportErrorHandler,
	TransportMessageHandler,
	TransportOptions,
} from './transport/transport'

export type {
	WebSocketConstructor,
	WebSocketLike,
	WebSocketTransportOptions,
} from './transport/websocket-transport'

export type { HttpLongPollingTransportOptions } from './transport/http-long-polling-transport'

export { WebSocketTransport } from './transport/websocket-transport'
export {
	HTTP_SYNC_SESSION_HEADER,
	HttpLongPollingTransport,
} from './transport/http-long-polling-transport'

export type { ChaosConfig } from './transport/chaos-transport'

export { ChaosTransport } from './transport/chaos-transport'

// === Engine ===
export type { SyncDiagnostics, SyncEngineOptions } from './engine/sync-engine'

export { SyncEngine } from './engine/sync-engine'

export type { OutboundBatch } from './engine/outbound-queue'

export { OutboundQueue } from './engine/outbound-queue'

export type { ConnectionMonitorConfig } from './engine/connection-monitor'

export { ConnectionMonitor } from './engine/connection-monitor'

export type { ReconnectionConfig } from './engine/reconnection-manager'

export { ReconnectionManager } from './engine/reconnection-manager'

// === Awareness ===
export type {
	AwarenessChange,
	AwarenessCursor,
	AwarenessMessage,
	AwarenessState,
	AwarenessUser,
	CursorInfo,
} from './awareness/types'

export { AwarenessManager } from './awareness/awareness-manager'

// === Awareness Protocol Messages ===
export type {
	AwarenessStateWire,
	AwarenessUpdateMessage,
} from './protocol/messages'

export { isAwarenessUpdateMessage } from './protocol/messages'

// === Richtext doc channel (large documents) ===
export type { YjsDocUpdateMessage } from './protocol/messages'

export { isYjsDocUpdateMessage } from './protocol/messages'

export {
	DEFAULT_RICHTEXT_DOC_CHANNEL_THRESHOLD,
	RichtextDocChannel,
} from './richtext/richtext-doc-channel'

export type {
	RichtextDocChannelOptions,
	RichtextDocListener,
} from './richtext/richtext-doc-channel'

export { decodeYjsUpdate, encodeYjsUpdate, richtextDocKey } from './richtext/doc-channel-wire'

// === Blob chunk channel (out-of-band blob transfer) ===
export type {
	BlobChunkPushMessage,
	BlobChunkRequestMessage,
	BlobChunkResponseMessage,
} from './protocol/messages'

export {
	isBlobChunkPushMessage,
	isBlobChunkRequestMessage,
	isBlobChunkResponseMessage,
} from './protocol/messages'

export {
	BlobChunkChannel,
	decodeBlobChunkBytes,
	encodeBlobChunkBytes,
} from './blob/blob-chunk-channel'

export type {
	BlobChunkChannelMessage,
	BlobChunkChannelOptions,
	BlobChunkHandlerError,
	BlobChunkSendHandler,
} from './blob/blob-chunk-channel'

// === Encryption ===
export type {
	EncryptedPayload,
	SyncEncryptionAlgorithm,
	VersionedKey,
} from './encryption/types'

export {
	SyncEncryptor,
	EncryptionError,
	DecryptionError,
	isEncryptedPayload,
} from './encryption/sync-encryptor'

export {
	SealedRelationFieldError,
	validateEncryptedRelations,
} from './encryption/encrypted-relations'
export type { EncryptedRelationConfig } from './encryption/encrypted-relations'

export {
	KeyDerivationError,
	deriveKey,
	deriveVersionedKey,
	generateSalt,
} from './encryption/key-derivation'

// Shared key material (ENC-1): the server-stored, passphrase-wrapped keyring.
export { EncryptionKeyring, EncryptionKeyError } from './encryption/keyring'
export type {
	EncryptionKeyringOptions,
	EncryptionLockState,
	EncryptionStatus,
	EncryptionStatusCode,
	KeyServiceChannel,
	KeyServiceReply,
} from './encryption/keyring'
export {
	IndexedDbKeyCache,
	MemoryKeyCache,
	NoKeyCache,
	createKeyCache,
} from './encryption/key-cache'
export type { CachedKeyring, KeyCache } from './encryption/key-cache'
export {
	DEFAULT_KEYRING,
	KEY_RECORD_FORMAT,
	MAX_KDF_ITERATIONS,
	MAX_KEY_RECORD_BYTES,
	isKeyId,
	isKeyRecordSuccessor,
	isValidKeyringName,
	validateKeyRecord,
} from './encryption/key-record'
export type {
	KeyRecordKdf,
	KeyRecordRecovery,
	KeyRecordValidation,
	WrappedDataKey,
	WrappedKeyRecord,
	WrappedMasterKey,
} from './encryption/key-record'
export { KeyUnwrapError } from './encryption/keyring-crypto'
export { isEncryptionKeyMessage } from './encryption/key-messages'
export type {
	EncryptionKeyMessage,
	EncryptionKeyPutMessage,
	EncryptionKeyRequestMessage,
	EncryptionKeyResponseMessage,
	EncryptionKeyResponseStatus,
} from './encryption/key-messages'

export {
	createSyncStatusController,
	OFFLINE_SYNC_STATUS,
} from './reactivity/sync-status-controller'
export type {
	SyncStatusController,
	SyncStatusControllerOptions,
} from './reactivity/sync-status-controller'

export {
	getRemoteAwarenessStates,
	subscribeRemoteAwarenessStates,
} from './reactivity/collaborators-snapshot'

export { MAX_READ_QUERIES, READ_PROTOCOL_VERSION } from './read/read-types'
export type {
	ReadErrorBody,
	ReadIncludeStatus,
	ReadOrderBy,
	ReadQuery,
	ReadRecord,
	ReadRequest,
	ReadResponse,
	ReadResult,
	ReadStatus,
} from './read/read-types'
export { ReadThroughClient, ReadThroughError } from './read/read-through-client'
export type {
	ReadAnswer,
	ReadCallOptions,
	ReadFetch,
	ReadFetchInit,
	ReadFetchResponse,
	ReadThroughClientOptions,
} from './read/read-through-client'
