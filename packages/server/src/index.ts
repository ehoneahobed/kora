// @korajs/server — public API
// Every export here is a public API commitment. Be explicit.

// === Types ===
export type {
	AccessGrant,
	AuthContext,
	AuthProvider,
	HttpSyncRequest,
	HttpSyncResponse,
	KoraSyncServerConfig,
	ServerStatus,
	SessionRevocation,
	TerminateSessionsFilter,
} from './types'

export type {
	ApplyRemoteOptions,
	ServerStore,
	MaterializedRecord,
	CollectionPageOptions,
	CollectionQueryOptions,
	ServerSchemaOptions,
	AccessIndexState,
	StoredOperationKey,
	StoreTransactionResult,
	StoreTransactionRun,
	FullResyncTarget,
	FullResyncState,
	DeliveryPartitionState,
} from './store/server-store'
export type {
	DeliveryIndexRead,
	DeliveryPartitionOverrides,
	DeliverySources,
} from './store/delivery-partitions'
export { MAX_DELIVERY_SOURCES } from './store/delivery-partitions'
export type { ReadThroughOptions } from './read/read-limits'
export type { ReadHttpRequest, ReadHttpResponse } from './read/read-through'
export type {
	ReadErrorBody,
	ReadOrderBy,
	ReadQuery,
	ReadRecord,
	ReadRequest,
	ReadResponse,
	ReadResult,
	ReadStatus,
} from './read/read-types'
export type { TrustProxySetting } from './server/trust-proxy'

export type {
	ServerCloseHandler,
	ServerErrorHandler,
	ServerMessageHandler,
	ServerTransport,
} from './transport/server-transport'

export type { HttpPollResponse } from './transport/http-server-transport'

export type {
	WsWebSocket,
	WsServerTransportOptions,
} from './transport/ws-server-transport'

export type {
	AwarenessCursorTarget,
	AwarenessRelayCallback,
	ClientSessionOptions,
	RelayCallback,
	SessionState,
} from './session/client-session'

// === Diagnostics ===
export type {
	ClientMetrics,
	ServerMetricsCollector,
	ServerMetricsSnapshot,
} from './diagnostics/server-metrics-collector'

export {
	findJsonStringValues,
	InvalidDiagnosticOptionsError,
	type FindJsonStringValuesOptions,
	type JsonStringValueReport,
} from './diagnostics/json-string-values'

// === Logging ===
export type { LogEntry, LogLevel, Logger } from './logging/structured-logger'
export {
	createDefaultLogger,
	createJsonLogger,
	createPrettyLogger,
	createSilentLogger,
} from './logging/structured-logger'

export type {
	WsServerConstructor,
	WsServerLike,
} from './server/kora-sync-server'

export type {
	ProductionServerConfig,
	ProductionHttpRoute,
	ProductionHttpRouteRequest,
	ProductionHttpRouteResponse,
	ProductionShellRequest,
	ProductionServer,
} from './server/production-server'
export type { ResponseHeadersConfig } from './server/response-headers'
export { SharedServerStateError, createSharedServer } from './server/shared-server'
export type {
	DrainResult,
	HostEntryConfig,
	HostRuntimeConfig,
	HostRuntimeHandle,
	HostUnavailableAnswer,
	SharedServer,
	SharedServerConfig,
} from './server/shared-server'
export { RuntimeClosedError } from './server/store-lease'
export type { SyncDrainOptions } from './server/kora-sync-server'

export type {
	CommittedOperationsSource,
	OperationsCommittedContext,
	OperationsCommittedHandler,
} from './server/operations-committed'

export type { AccessApi, BackfillResult, GrantInput, GroupRef } from './access/access-api'
export { AccessApiError } from './access/access-api'
export type { GroupRole } from './access/access-authorizer'

export type {
	ProductionHttpRouteContext,
	RouteMutation,
	RouteScopeOptions,
	RouteApplyResult,
	RouteConditionalApply,
	RouteConditionalResult,
	RouteGroupRef,
	RouteGroupRole,
	RouteTransaction,
	RouteTransactionDecision,
	RouteTransactionResult,
} from './server/route-context'
export {
	RouteTransactionRejection,
	RouteTransactionReentryError,
} from './server/route-context'
export type { RoutePredicate, RoutePredicateOperators } from './apply/route-predicate'

export type { OperationRejection } from './apply/rejection-taxonomy'
export { RETRIABLE_REJECTION_CODES, isRetriableRejection } from './apply/rejection-taxonomy'

export type {
	OperationDecision,
	OperationValidationContext,
	OperationValidator,
} from './apply/operation-validator'

export type { TokenAuthProviderOptions } from './auth/token-auth'
export type { KoraAuthProviderOptions } from './auth/kora-auth-provider'
export type { MixedAuthProviderOptions } from './auth/mixed-auth-provider'

// === Classes ===
export { MemoryServerStore, type MemoryServerStoreOptions } from './store/memory-server-store'
export type { FoldMigrationReport } from './store/record-fold'
export { PostgresServerStore } from './store/postgres-server-store'
export { SqliteServerStore } from './store/sqlite-server-store'
export type { DeviceActivity, DeviceHealth, StoreInsights } from './store/store-insights'
export {
	SERVER_NODE_PREFIX,
	ServerIdentityError,
	type ServerIdentityOptions,
	isServerNodeId,
} from './store/server-identity'
export { HttpServerTransport } from './transport/http-server-transport'
export { WsServerTransport } from './transport/ws-server-transport'
export { ClientSession, type SessionTerminationCode } from './session/client-session'
export { KoraSyncServer } from './server/kora-sync-server'
export { NoAuthProvider } from './auth/no-auth'
export { TokenAuthProvider } from './auth/token-auth'
export { KoraAuthProvider } from './auth/kora-auth-provider'
export { MixedAuthProvider } from './auth/mixed-auth-provider'
export {
	DEFAULT_MAX_SCOPE_PREDICATE_VALUES,
	UplinkAuthorizationError,
	authorizeUplinkWrite,
	normalizeScopeMap,
	operationMatchesScopes,
	type UplinkAuthorizationCode,
	type UplinkAuthorizationResult,
} from './scopes/server-scope-filter'
export {
	InvalidScopePredicateError,
	ScopePredicateLimitError,
} from './scopes/scope-predicate-errors'
export {
	ScopeRequiredError,
	resolveSessionScopeGrant,
	resolveSessionScopes,
} from './scopes/resolve-session-scopes'
export type {
	DeniedScopeCollection,
	ResolveSessionScopesOptions,
	ResolvedSessionScopeGrant,
} from './scopes/resolve-session-scopes'
export { SCOPE_CLAIMS_KEY, claimScopes } from '@korajs/core'

// === Awareness ===
export { AwarenessRelay, type AwarenessAudience } from './awareness/awareness-relay'

// === Factory Functions ===
export { createKoraServer } from './server/create-server'
export { createProductionServer } from './server/production-server'
export { applyShellMeta, metaExcerpt, type ShellMeta, type ShellMetaTag } from './server/shell-meta'
export {
	ServerStoreUnavailableError,
	createPostgresServerStore,
} from './store/postgres-server-store'
export { createSqliteServerStore } from './store/sqlite-server-store'

// A schema defined through the lite entry of a production build compiles its access rules on
// its first read; loading this package (a Node server or program, the runtime) is what makes
// the compiler available. Bundled browser apps register it from the Kora runtime instead.
import { registerAccessCompiler } from '@korajs/core'
registerAccessCompiler()
export { InvalidServerConfigError } from './server/server-config-error'
export type { FullDownloadLimits } from './session/download-turns'
