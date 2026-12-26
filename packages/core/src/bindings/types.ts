import type { KoraEventEmitter } from '../events/events'
import type {
	OfflineKeepOptions,
	OfflineKeepQuery,
	OfflineKeepRelease,
} from '../offline/offline-keep'
import type { OfflineStatus } from '../offline/offline-status'
import type { ScopeMap } from '../scopes/build-scope-map'
import type { SchemaDefinition } from '../types'

/** Sync status shape consumed by framework binding hooks (matches {@link SyncStatusInfo} in `@korajs/sync`). */
export interface KoraBindingSyncStatus {
	status:
		| 'connected'
		| 'reconnecting'
		| 'syncing'
		| 'synced'
		| 'offline'
		| 'error'
		| 'schema-mismatch'
		| 'clock-error'
		| 'auth-required'
		| 'encryption-locked'
	reconnecting: boolean
	pendingOperations: number
	lastSyncedAt: number | null
	lastSuccessfulPush: number | null
	lastSuccessfulPull: number | null
	conflicts: number
	/** serverTime - localTime in ms at last handshake; negative = device clock is fast. */
	clockSkewMs: number | null
	/**
	 * Set when this device's clock is so wrong that the person should be told: `fast` (more
	 * than 60 seconds ahead of the server) or `slow` (more than 10 minutes behind). By how
	 * much is `clockSkewMs`. Sync itself goes on, unless `status` is `clock-error`.
	 */
	clockWarning?: 'fast' | 'slow' | null
	/**
	 * Why sync waits, when `status` alone does not say. For `clock-error`: `'change-from-future'`
	 * (see `waitsUntil`), `'server-clock-behind'` or `'timestamps-refused'`.
	 */
	reason?: string
	/** With reason `'change-from-future'`: when sync goes on by itself, in milliseconds. */
	waitsUntil?: number
}

/** Minimal sync bridge surface exposed on `createApp().sync`. */
export interface KoraBindingSyncBridge {
	subscribeStatus(listener: (status: KoraBindingSyncStatus) => void): () => void
}

/**
 * Structural type for a Kora application instance from `createApp()`.
 * Framework packages specialize `TStore` and `TSyncEngine` with concrete types.
 */
export interface KoraAppLike<TStore = unknown, TSyncEngine = unknown, TQueryCache = unknown> {
	ready: Promise<void>
	events?: KoraEventEmitter
	sync?: KoraBindingSyncBridge | null
	getStore(): TStore
	/**
	 * Collection accessors that work before `ready` (deferred queries, queued writes). The
	 * provider hands them to hooks as the pending store until the store opens; absent on
	 * apps built before they existed. Typed `object` (not an index signature) so a typed app's
	 * collection names stay literal types.
	 */
	collections?: object
	/**
	 * The application schema. Hooks that need schema facts (an access configuration, say) read
	 * it here because the store, and so `getStore().getSchema()`, does not exist before `ready`.
	 */
	schema?: SchemaDefinition
	getSyncEngine(): TSyncEngine | null
	getQueryStoreCache?(): TQueryCache
	/** Offline readiness (`app.offline`); absent on apps built before it existed. */
	offline?: {
		status(): OfflineStatus
		subscribe(listener: (status: OfflineStatus) => void): () => void
		/** Hold a pin for a component's lifetime (`useOfflineKeep`); absent on older apps. */
		hold?(query: OfflineKeepQuery, options?: OfflineKeepOptions): Promise<OfflineKeepRelease>
	}
}

/** Value provided by framework `KoraProvider` implementations. */
export interface KoraContextValue<TStore = unknown, TSyncEngine = unknown, TQueryCache = unknown> {
	store: TStore
	syncEngine: TSyncEngine | null
	app: KoraAppLike<TStore, TSyncEngine, TQueryCache> | null
	events: KoraEventEmitter | null
	subscribeSyncStatus: KoraBindingSyncBridge['subscribeStatus'] | null
	queryStoreCache: TQueryCache
}

/** Options for reactive query bindings (`useQuery`, `createQueryStore`, etc.). */
export interface UseQueryOptions {
	/** When false, the query subscription is disabled. Defaults to true. */
	enabled?: boolean
}

/** Optimistic mutation lifecycle callbacks shared across framework bindings. */
export interface UseMutationOptions<TData, TArgs extends unknown[], TContext = void> {
	onMutate?: (...args: TArgs) => TContext | Promise<TContext>
	onRollback?: (context: TContext, ...args: TArgs) => void | Promise<void>
	onSuccess?: (data: TData, ...args: TArgs) => void
	onError?: (error: Error, ...args: TArgs) => void
	onSettled?: (data: TData | undefined, error: Error | null, ...args: TArgs) => void
	/**
	 * The server permanently refused this write, possibly long after it resolved locally
	 * (offline, then synced later). Called at most once per write, while the component
	 * that made it is mounted. See {@link MutationRejection}.
	 */
	onRejected?: (rejection: MutationRejection<TArgs>) => void
}

/**
 * A write made through `useMutation` that the sync server permanently refused.
 *
 * One `mutate()` call is one write: every operation the call committed, including a
 * delete's referential cascades and every operation of an `app.transaction()` /
 * `app.mutation()` it ran. The first refused operation of the write is reported.
 */
export interface MutationRejection<TArgs extends unknown[] = unknown[]> {
	/** Stable, machine-readable reason (`WINDOW_CLOSED`, `ACCESS_DENIED`, `SCOPE_RETRACTED`, ...). */
	code: string
	/** Human-readable reason from the server (or the device, for scope refusals). */
	message: string
	/** Collection of the refused operation. */
	collection: string
	/** Record of the refused operation. */
	recordId: string
	/** Id of the refused operation. */
	operationId: string
	/** Every operation id the write produced, in commit order (several for a transaction). */
	operationIds: readonly string[]
	/**
	 * True when the device already undid the refused operation: the record shows what
	 * the server holds again. False when the write is kept locally but not synced
	 * (`OUT_OF_UPLINK_SCOPE`, `NODE_ID_MISMATCH`, `SEQUENCE_CONFLICT`).
	 */
	reverted: boolean
	/** The arguments the write was called with. */
	args: TArgs
}

/** Common mutation result surface (React uses plain values; Vue/Svelte extend this). */
export interface UseMutationResultBase<TData, TArgs extends unknown[]> {
	mutate: (...args: TArgs) => void
	mutateAsync: (...args: TArgs) => Promise<TData>
	reset: () => void
}

/**
 * Pre-built auth binding for `createApp({ sync: { authClient } })`.
 * Created by `createKoraAuthSync()` in `@korajs/auth`.
 */
export interface AuthSyncBinding {
	/**
	 * Returns the access token for sync handshake (empty string when signed out).
	 * Called with `{ forceRefresh: true }` after the server ended the session with
	 * `AUTH_EXPIRED` / `AUTH_REVOKED`: refresh instead of returning the cached token.
	 */
	auth: (options?: { forceRefresh?: boolean }) => Promise<{ token: string }>
	/** Resolve whether sync may currently open a transport. Tokens are never used as readiness signals. */
	resolveSyncState?: () => Promise<AuthSyncState>
	/** Builds a scope map from the current token and schema. */
	resolveScopeMap?: () => Promise<ScopeMap | undefined>
	/**
	 * Returns the device-bound sync node id from the token `dev` claim.
	 * Separate from the user id (`sub`).
	 */
	resolveNodeId?: () => Promise<string | undefined>
	/** Returns the authenticated user id used for local store namespacing. */
	resolveUserId?: () => Promise<string | undefined>
	/** Notifies when auth state changes so sync can refresh scope or reconnect. */
	subscribe?: (listener: () => void) => () => void
	/**
	 * Whether the signed-in session would be restored if this page reloaded with no network
	 * (offline readiness, `app.offline.status().auth`). Without it the app reports `unknown`
	 * sign-in and is never `ready`: Kora does not assume a session survives a reload.
	 */
	resolveOfflineRestore?: () => Promise<OfflineRestoreResult>
}

/** Why a signed-in session would not be restored by an offline reload. */
export type OfflineRestoreFailure =
	| 'signed-out'
	| 'locked'
	| 'non-durable-credentials'
	| 'expired'
	| 'clock-rollback'

/**
 * Answer of {@link AuthSyncBinding.resolveOfflineRestore}.
 *
 * `restorable: 'unknown'` means the credential store did not say whether it survives a reload;
 * it is never treated as restorable.
 */
export type OfflineRestoreResult =
	| {
			restorable: true
			/** Restorable until this time (ms since epoch); null when no limit is known. */
			until: number | null
	  }
	| { restorable: false; reason: OfflineRestoreFailure }
	| { restorable: 'unknown'; reason: 'credential-durability-unknown' }

/** Authentication state consumed by the sync and auth-isolated store lifecycles. */
export type AuthSyncState =
	| { state: 'loading' }
	| { state: 'signed-out'; mayConnectAnonymously: false }
	| { state: 'anonymous'; mayConnectAnonymously: true }
	| {
			state: 'authenticated'
			userId: string
			/**
			 * Fresh access token, or null while authenticated-offline: the identity
			 * is known from stored credentials but no fresh token can be minted now.
			 * The local store opens either way; a sync transport waits for a token.
			 */
			token: string | null
			/** Device id of the stored credentials, when known. */
			deviceId?: string
			/** True while the session is authenticated-offline (or locked). */
			offline?: boolean
			/**
			 * True when the offline grace period ran out or the device clock moved
			 * backwards. The UI should lock; local data is never wiped.
			 */
			locked?: boolean
	  }
