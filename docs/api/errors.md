---
title: Error Codes
description: "Every Kora.js error code: the error class, what causes it, and how to fix it, for core, store, sync, server, auth and CLI, plus the codes the sync server sends."
---

# Error Codes

Every error Kora throws extends `KoraError` (from `@korajs/core`), except `BlobIntegrityError`
(a plain `Error` subclass), and carries a stable `code` and a
`context` object with the details (collection, field, record id, ...). Match on `code`, not on the
message.

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
const schema = defineSchema({ version: 1, collections: { todos: { fields: { title: t.string() } } } })
const app = createApp({ schema })
-->

```typescript
import { getKoraErrorFix, KoraError } from '@korajs/core'

try {
  await app.todos.insert({ title: 'Ship it' })
} catch (error) {
  if (error instanceof KoraError) {
    console.error(error.code, error.context, getKoraErrorFix(error.code) ?? '')
  }
}
```

`SyncError` uses the code `SYNC_ERROR` and puts the specific reason in `context.code` (for
example `HELD_ASSIGN_NO_USER`). Codes that reach the app as events (`sync:operation-rejected`,
`sync:apply-failed`) are listed under [Codes from the sync server](#wire-codes) and
[Quarantine codes](#quarantine).

## Core {#core}

| Code | Class | Cause | Fix |
|------|-------|-------|-----|
| `SCHEMA_VALIDATION` | `SchemaValidationError` | `defineSchema()` found an invalid schema, or a write has a value outside its field's domain (wrong type, an enum value not in the list, a fractional timestamp, a missing required field). `context` names the collection and field. | Fix the schema or the value. Timestamps are integer milliseconds. On insert, `null` is accepted only for an optional field without a default; leave a defaulted field out to get its default. |
| `OPERATION_TOO_LARGE` | `OperationTooLargeError` | A local write's serialized operation exceeds `maxOperationBytes` (256 KiB by default). Nothing is written. | Store large content as a `t.blob()`, or split the record. Keep the store limit equal to the server's. |
| `OPERATION_ERROR` | `OperationError` | `createOperation` received invalid input, or a byte value could not be encoded. | Build operations through collections; check custom transports. |
| `NON_CANONICAL_VALUE` | `NonCanonicalValueError` | A value has no canonical JSON form (a function, a `Map`, a cyclic object, `NaN`). | Store plain JSON values. |
| `APP_NOT_READY` | `AppNotReadyError` | A collection method, `app.getStore()`, `app.blobs.store`, a transaction, a sequence or a backup call ran before the store exists. | `await app.ready`, or render inside `<KoraProvider>`. |
| `APP_OPEN_FAILED` | `AppOpenFailedError` | The local store did not open, so something that needs it cannot run (a query built before `app.ready`, a call that waited for the store). | See the error `app.ready` rejected with. |
| `BLOB_SYNC_UNAVAILABLE` | `BlobPullUnavailableError` | `app.blobs.pull()` ran without a sync connection to fetch the bytes over. | Configure sync and wait for the connection. Local blobs (`put`, `get`) work without sync. |
| `SSR_INERT_APP` | `ServerRenderingAppError` | `app.ready` in a server render (no `window`): the app is inert there. | Use the app only in client code; pass `ssr: false` for Node programs that need a database. See [Server Rendering](/guide/nextjs-app-router). |
| `INVALID_TIMESTAMP_FIELDS` | `InvalidTimestampError` | A remote HLC timestamp has non-integer or negative fields, or a logical counter above 99 999. | None on the receiving side: the operation is quarantined. Do not hand-build timestamps. |
| `REMOTE_CLOCK_DRIFT` | `RemoteClockDriftError` | A remote timestamp is more than 5 minutes ahead of this device's corrected time. | The operation is quarantined and applies when time catches up. See [Clock Integrity](/guide/clock-integrity). |
| `ACCESS_NARROWING_FAILED`, `ACCESS_NARROWING_UNSUPPORTED` | `sync:apply-blocked` failure | The sync engine could not apply the server's access narrowing for a collection: the store threw (`FAILED`, retried with each re-sent batch), or the configured sync store has no `applyCollectionNarrowing` (`UNSUPPORTED`). Delivery pauses at the batch, and `getStatus().blockedFailure` names the collection; `sync:apply-recovered` follows once it applies. | For `FAILED`, look at the logged cause (`[kora] Applying the access narrowing…`). For `UNSUPPORTED`, use a store that supports access rules (the built-in ones do). |
| `FOLD_STATE_INVALID` | `FoldStateError` | A record's merge state cannot be read or joined (unknown format, a state of another record). | The operation is quarantined; upgrade Kora. |
| `FOLD_CONFIGURATION` | `FoldConfigurationError` | The fold was called without what it needs, for example a rich-text field with concurrent updates and no `richtext` merger. | Pass `{ richtext: mergeYjsUpdates }` (from `@korajs/store`) when calling the fold directly. |
| `INVALID_OPERATION_TRANSFORM` | `OperationTransformError` | An `OperationTransform` changed an operation's identity or produced a non-JSON body. | Transforms may only rewrite `data`, `previousData`, `atomicOps` and `schemaVersion`. |
| `OPERATION_TRANSFORM_MISSING` | `OperationTransformCoverageError` | A server store or local database holds operations of a schema version with no transform path to the current schema (`versions`, `missingFrom` in the context); starting would erase them from their records. | Register the retired transform again (transforms must stay registered while their source version is in the log), or register none. |
| `MIGRATION_ROLLBACK` | `MigrationRollbackError` | A migration step has no automatic inverse (`removeField` without a builder, `backfill` without a reverse transform). | Add `.down(...)`, the old field builder, or a reverse transform. |
| `STORAGE_ERROR`, `SYNC_ERROR` | `StorageError`, `SyncError` | Generic storage or sync failures; see `message` and `context.code`. | Depends on `context.code` (below). |
| `MERGE_CONFLICT`, `CLOCK_DRIFT` | `MergeConflictError`, `ClockDriftError` | Defined but not thrown: merges never fail, and a drifting clock is reported (`onDriftWarning`, `sync:clock-skew`) instead of blocking writes. | |
| `ACCESS_NOT_LOADED` | `AccessNotLoadedError` | `schema.access` read before the runtime loaded: production browser builds compile access rules when the runtime loads. | Read it after `await app.ready`. |
| `APP_CLOSED` | `KoraError` | The app was closed while the runtime was still loading (a reload for new build files was pending). | None; open the app again. |
| `RUNTIME_LOAD_FAILED` | `KoraError` | The Kora runtime chunk could not be loaded, usually because the app was redeployed and this tab holds the old build's files. | Reload the page. |
| `AUTH_CLIENT_LOAD_FAILED` | `AuthClientLoadError` | The lazily loaded sign-in client (`lazyAuthSync`) failed to load. | Reload; check the network and that the build includes `@korajs/auth`. |
| `SYNC_NOT_CONFIGURED` | `KoraError` | A sync call on an app created without `sync`. | Pass `sync: { url }` to `createApp`. |
| `INVALID_SYNC_URL`, `INVALID_SYNC_CONFIG`, `INVALID_ENCRYPTION_CONFIG`, `MISSING_WORKER_URL` | `KoraError` | `createApp` config validation: an empty or malformed `sync.url`, an unknown `sync.unassignedWrites`, an invalid `sync.encryption.keyring` name (1 to 128 characters of `[A-Za-z0-9._:-]`), or browser storage without `store.workerUrl`. | See `error.fix`. |
| `ENCRYPTION_DISABLED` | `KoraError` | An `app.encryption` call on an app without `sync.encryption`. | Configure [sync encryption](/guide/sync-encryption). |
| `STORAGE_UNSUPPORTED` | `KoraError` | `app.storage.deleteDatabase()` on a server or Node store, which are files you manage. | Delete the file directly. |
| `WRITE_NOT_APPLIED` | `KoraError` | A write made before `app.ready` could not be applied once the app opened (the message says why, for example the store failed to open). | See the cause; write again after `app.ready`. |
| `JOURNAL_TIMEOUT`, `JOURNAL_DELETE_BLOCKED` | `JournalTimeoutError`, `KoraError` | The pre-ready write journal could not be read or written in time, or could not be deleted because another tab keeps it open. | Close other tabs of the app and retry. |
| `OFFLINE_PIN_RELEASED` | `KoraError` | A pin's completion promise, when the pin was released before it completed. | None; keep the collection again if needed. |
| `KORA_NOT_PROVIDED` | `KoraError` | A Kora hook or component used outside `KoraProvider`, or a provider given neither `app` nor `store`. | Wrap the tree in `KoraProvider` with `app={app}`. |
| `RICHTEXT_NOT_BOUND` | `KoraError` | Vue `useRichText()` used after its component scope was disposed. | Call it in a live component's `setup`. |
| `INITIALIZATION_FAILED`, `STORAGE_QUOTA_EXCEEDED` | `classifyKoraInitializationError` (`@korajs/react`) | `AuthBoundKoraProvider` reports an app that failed to open with the error's own code, or `INITIALIZATION_FAILED` when it has none (`STORAGE_QUOTA_EXCEEDED` for a browser `QuotaExceededError`). | See the cause; free storage for the quota case. |

## Store {#store}

| Code | Class | Cause | Fix |
|------|-------|-------|-----|
| `RECORD_NOT_FOUND` | `RecordNotFoundError` | `update` or `delete` of a record that does not exist or is deleted. | Check `findById` first, or treat it as already done. |
| `QUERY_ERROR` | `QueryError` | An invalid query: unknown field or include target, bad `orderBy` direction, negative or fractional `limit`/`offset`. | Fix the query; typed hooks catch most of these at compile time. |
| `INVALID_STATE_TRANSITION` | `InvalidStateTransitionError` | A local write moves a state-machine field along a transition the schema does not allow. `context` has `fromState`, `toState`, `allowedStates`. | Offer only allowed transitions in the UI. |
| `REFERENTIAL_INTEGRITY` | `ReferentialIntegrityError` | Deleting a parent with live children under `onDelete: 'restrict'`. | Delete or move the children first. |
| `SCHEMA_VERSION_AHEAD` | `SchemaVersionAheadError` | The local database was migrated by a newer build of the app (its stored schema version is above `schema.version`), for example an old build served from a stale cache. The store refuses to open it before changing anything; `store:schema-ahead` fires and `app.ready` rejects. | Show a blocking state ("a newer version was installed; reload while online"). Never lower `schema.version` in a deployed app. |
| `STORAGE_DURABILITY_LOST` | `StorageDurabilityError` | No durable storage could open (OPFS locked by another runtime, IndexedDB unavailable): writes are refused instead of being lost on reload. `store:durability-lost` fires. | Show a blocking state ("close other tabs and reload"). `store: { allowNonDurable: true }` accepts memory storage explicitly. |
| `BUILD_SUPERSEDED` | `BuildSupersededError` | A tab of a newer build of the app (or a later deployment) is open: this tab retired and refuses writes (`collection` and `operation` say which; never the data). Nothing of the write was applied. `app:build-superseded` fired first. Retriable after a reload. A local refusal, never a server rejection. | Reload (`app.reloadForNewBuild()`); see [App Updates](/guide/app-updates). |
| `STORAGE_FORMAT_AHEAD` | `StorageFormatAheadError` | The database was opened by a build with a newer Kora storage format; this code does not know its layout and refuses before writing anything (`store:format-ahead`). | Run the newer build (reload while online). A format change cannot be rolled back by redeploying. |
| `TAB_COORDINATION_UNAVAILABLE` | `TabCoordinationUnavailableError` | The page is served over HTTPS (or localhost) but the browser has no Web Locks (an outdated browser), so tabs cannot be kept from overwriting each other's writes. On plain HTTP this error is not raised: browsers expose no Web Locks outside a secure context, so the version gate is off there with one console warning. | Use a current browser. Plain HTTP: serve over HTTPS or from localhost to turn the gate on. Tests in jsdom or happy-dom: `store: { allowUncoordinatedTabs: true }`. |
| `VERSION_GATE_CLOSED` | `VersionGateClosedError` | The app (or adapter) was closed while its open still waited on the version gate. | None: the open was abandoned on purpose. |
| `STORAGE_IN_USE` | `StorageInUseError` | `app.storage.deleteDatabase()` on a database open in a tab or worker. | Close it everywhere (or `app.close()`), then retry. |
| `UNSYNCED_DATA` | `UnsyncedDataError` | `deleteDatabase()` on a database with writes the server never acknowledged. | Sync first, or pass `{ force: true }` to discard them. |
| `STORAGE_BACKEND_MISMATCH` | `StorageBackendMismatchError` | The database's data lives in a backend this runtime cannot read (it was written to OPFS and OPFS is unavailable now). Kora refuses to start an empty copy. | Open the app where that backend works, or export a backup there. |
| `PERSISTENCE_ERROR` | `PersistenceError` | The IndexedDB fallback could not persist. With `context.code: 'UNSAVED_WRITES'`: `app.close()` (or `store.close()`) was refused because this tab is handing the database to a newer build and its latest changes are not saved yet. | Check storage settings and quota. `UNSAVED_WRITES`: Retry or Export from the prompt, then close. |
| `SNAPSHOT_SUPERSEDED` | `PersistenceError` (`context.code`), `store:persistence-error`, `context.causeCode` of a `WriteNotDurableError` | IndexedDB fallback: the tab's worker database was replaced (a leader change, or the database was deleted) before a saved snapshot held the write, so the write is gone from this device. `ensureDurable()` and every later barrier of the tab reject with it, and sync keeps uploading in its degraded mode. A snapshot from a replaced database is refused with the same code. | Reload: the database opens in a new lineage. Writes that had already synced are on the server. |
| `QUOTA_EXCEEDED`, `STORAGE_UNAVAILABLE`, `PERSISTENCE_FAILED` | `store:persistence-error` code; `context.causeCode` of a `WriteNotDurableError` | An IndexedDB snapshot failed: storage is full, the tab has no storage worker left, or another failure. The reload prompt of a retiring tab names the first two. | Free storage; Retry or Export from the prompt. |
| `SNAPSHOT_PENDING`, `SNAPSHOT_UNVERSIONED`, `OPEN_SEQ_UNAVAILABLE`, `OPEN_SEQ_FAILED`, `UNSAFE_IDENTIFIER` | `PersistenceError` (`context.code`) | IndexedDB fallback and version gate internals: writes not in a saved snapshot yet; a stored snapshot without its version record; the tab could not get its open order from IndexedDB (unavailable, or the request failed), so storage does not open; a dump names an unsafe SQL identifier. | Retry; check that IndexedDB is available. Report one that repeats. |
| `BACKUP_KEEP_UNSYNCED_REQUIRED`, `BACKUP_SCHEMA_NEWER` | `errorCode` of an `importBackup` result | `keepUnsyncedWrites: false` on an app with sync (those writes may already be queued; discard them with `app.sync.discardHeld`), or a backup written by a newer schema version than the app runs. Nothing is restored. | Keep unsynced writes; update the app before restoring. |
| `OPTIMISTIC_LOCK` | `OptimisticLockError` | Internal: a row changed while a merge result was being written; the write rolled back and is retried. | None; it is retried automatically. |
| `RESERVED_NODE_ID` | `ReservedNodeIdError` | A node id in the reserved `kora:` namespace (server identities) was configured for a device store. | Use a generated node id. |
| `STORE_NOT_OPEN` | `StoreNotOpenError` | A `Store` used before `open()` (custom runtimes). | Call `open()`; with `createApp`, await `app.ready`. |
| `ADAPTER_ERROR` | `AdapterError` | A storage adapter failed (`context` has the cause). | See the message; often quota or a closed database. |
| `WORKER_INIT_ERROR`, `WORKER_TIMEOUT` | `WorkerInitError`, `WorkerTimeoutError` | The SQLite WASM worker did not start or did not answer. | Check `store.workerUrl` (it must point at the worker script; see [Storage Configuration](/guide/storage-configuration)) and the COOP/COEP headers. |
| `DB_NOT_OPEN`, `EXEC_ERROR`, `MIGRATE_ERROR`, `CLOSE_ERROR`, `CLOSE_FAILED`, `IMPORT_ERROR`, `IMPORT_NOT_SUPPORTED`, `EXPORT_NOT_SUPPORTED`, `INVALID_EXPORT`, `UNKNOWN_REQUEST`, `WORKER_ERROR`, `WORKER_TERMINATED`, `TRANSACTION_ABORTED` | `AdapterError` (`context.code`) | The SQLite WASM worker answered a request with an error: the database is not open, a statement, migration, close, import or export failed or is not supported by the backend, the request type is unknown, the worker failed or was terminated, or a tab's transaction was aborted because it stopped sending requests. | See the message; retry after reopening. A terminated worker or aborted transaction is retried by the store where it can be. |
| `NO_LEADER`, `LEADER_UNRESPONSIVE` | `NoLeaderError`, `LeaderUnresponsiveError` | A follower tab could not reach the tab that owns the database, or the owner hung; a new owner is elected. | Retry; the request is not applied twice. |
| `BRIDGE_TERMINATED`, `REQUEST_ABORTED` | `BridgeTerminatedError`, `RequestAbortedError` | The cross-tab channel closed while a request was in flight (the tab or app closed). | Retry after reopening. |
| `BACKUP_INVALID`, `BACKUP_FORMAT_OUTDATED`, `BACKUP_VERSION_UNSUPPORTED`, `BACKUP_CHECKSUM_MISMATCH`, `BACKUP_OPERATION_INVALID` | `BackupFormatError` | `importBackup` was given an unknown or corrupt backup. | Use a backup made by `exportBackup`; a format-1 file is converted on import (or with `convertBackupV1`). |
| (none) | `BlobIntegrityError` | Blob bytes do not hash to their key (corruption or tampering). | Pull the blob again from the server. |
| `BLOB_CHUNK_TIMEOUT` | `BlobTransferError` | `app.blobs.pull` got no answer for a chunk within 2 minutes, after re-sending it (or was throttled for longer than 10 minutes). `hash`, `attempts` and `lastReason` say which and why. | Pull again later: chunks already received are kept. |
| `BLOB_CHUNK_UNAVAILABLE` | `BlobTransferError` | No reachable peer or server holds the chunk, or may share it with this device. | Pull again when the author's device is online, or enable server blob storage (`resolveBlobChunk` / `persistBlobChunk`). |
| `BLOB_CHUNK_CANCELLED` | `BlobTransferError` | The app (or the chunk provider) closed while a pull waited. | Pull again after reopening. |
| `NODE_OWNED_BY_ANOTHER_USER` | `NodeOwnedByAnotherUserError` | A local write while the store's pinned node (the auth device id) belongs to another user than the one signed in, on a browser two users share, or after the sync server refused the pinned node as another user's. It would upload as the device owner's, so it is refused (F9). | Sign in as the device's owner, or use the account on its own device. |
| `STORE_READ_ONLY` | `StoreReadOnlyError` | A write while the app is read-only: the app called `app.setReadOnly(reason)`, and `context.reason` holds that reason. | Call `app.setReadOnly(null)` to allow writes again. |
| `LOCAL_DATABASE_NOT_FOUND` | `LocalDatabaseNotFoundError` | `app.storage` opened a database by name that does not exist on this origin. | Check the name with `app.storage.listDatabases()`. |
| `STAMP_MISMATCH`, `STAMP_USER_UNKNOWN` | `StampedFieldError` | An insert names another user in a `.stamp('userId')` field, or the device does not know who is signed in yet. | Leave stamped fields out; configure `sync.authClient`. See [access rules](/guide/access-rules). |
| `OVERLAY_DIVERGED` | `OverlayDivergedError` | Test builds only (`NODE_ENV=test`): an instant update predicted a record differently from what the database stored, so a prediction bug fails the app's own tests. Production builds emit `store:overlay-diverged` and show the database's value. | Report it with the collection and fields it names. |
| `REMOTE_BATCH_READ_ONLY` | `KoraError` | A remote batch handler wrote through its read view. | Write through the batch. |
| `TRANSACTION_COMMITTED`, `TRANSACTION_ROLLED_BACK` | `KoraError` | A transaction used after it committed, or committed after it rolled back. | Keep writes inside the transaction callback. |
| `JOURNAL_ALREADY_APPLIED` | `KoraError` | A journaled write was applied by another tab first. | None; the write is in the database. |
| `MIGRATION_UNKNOWN_COLLECTION`, `MIGRATION_UNKNOWN_FIELD` | `KoraError` | A migration backfill names a collection the schema lacks, or returns a field it lacks. | Fix the migration. |
| `NODE_ID_PINNED`, `NODE_ID_UNKNOWN`, `TIMESTAMP_TAKEN`, `NODE_REPAIR_IN_PROGRESS` | `KoraError` | Node repair: the sync server refused the node id (`NODE_ID_CLAIMED`) but it is pinned (`StoreConfig.nodeId` or per-tab isolation) so it cannot move to a fresh one; the node to re-author is not a local node of this database; a re-authored timestamp is taken; or another tab is repairing the node. | Pinned: give each copy of the database its own node id. In progress: close other tabs. Otherwise report it. |
| `BLOB_MANIFEST_MISSING`, `BLOB_CHUNK_MISSING`, `INVALID_BLOB_MANIFEST`, `INVALID_CHUNK_SIZE` | `KoraError` | Blob transfer: a reference without a manifest, a manifest whose chunk is not stored, a malformed manifest, or `chunkBlob` with a non-positive size. | Store blobs with `app.blobs.put`; pull again. |
| `OPFS_UNAVAILABLE` | `KoraError` | The OPFS blob store outside a browser with Origin Private File System support. | Use `MemoryBlobStore` or a server-side store. |
| `OBJECT_STORE_ERROR` | `ObjectStoreError` | An object blob store request failed: S3-compatible or Azure Blob (`status` holds the HTTP status). | Check the bucket or container, the credentials and the endpoint. |
| `INVALID_AUDIT_EXPORT`, `INVALID_RICHTEXT_VALUE` | `KoraError` | An audit import without its manifest, or a rich-text value that is not a string, bytes, `null` or `undefined`. | Import an unmodified export; pass a supported value. |
| `DELIVERY_BATCH_WRITE_FAILED`, `DELIVERY_BATCH_TRANSACTION_FAILED`, `STAGING_UNAVAILABLE`, `STAGING_CLOCK_NOT_ADOPTED`, `STAGING_MERGE_FAILED`, `STAGING_QUARANTINE_REPLAY_FAILED`, `SEED_PURGE_FAILED`, `SEED_ORPHANED`, `RETIRED_NODE_REPAIR_FAILED` | `store:persistence-error` | A delivered batch failed to write in the shared write buffer (it is retried); a batch could not be applied in one transaction (it is applied operation by operation); the staging database did not open (sync applies directly); the clock did not adopt the newest staged time; merging the staged replica failed (the stream is replicated again) or replaying the quarantine after it failed (retried at the next trigger); seeded records could not be cleared; seeded records have no server history and keep their snapshot; reading a retired local node for repair failed. | Check storage health if it repeats. |
| `STALE_STORE_WRITE`, `WRITE_INCOMPLETE`, `SEQUENCE_RESERVATION_FAILED`, `STAGING_UNMERGEABLE`, `STAGING_PRINCIPAL_CHANGED`, `DELIVERY_CONTEXT_MISSING` | `KoraError`, `SyncError` (`context.code`) | Internal: rolls back a write whose delivery position moved, a write transaction without a result, a failed sequence reservation, a staged replica that cannot merge or belongs to another user (sync then replicates directly), a delivery position written without its context. | None; report one that reaches your code. |
| `OFFLINE_KEEP_UNSUPPORTED_QUERY`, `OFFLINE_PIN_LIMIT` | `OfflineKeepError` | `app.offline.keep()` was given a query it cannot keep (a relation include; keep each related collection with its own call), or the database already keeps 64 pins. | Keep plain collection queries; release pins you no longer need. See [Offline](/api/offline). |

## Sync client {#sync}

Thrown by `app.sync` methods or reported in `sync:*` events and `status.reason`.

| Code | Where | Cause | Fix |
|------|-------|-------|-----|
| `SCHEMA_MISMATCH_BLOCKED` | `context.code` of a `SyncError` from `connect()` | The server does not accept this schema version (`status: 'schema-mismatch'`, `sync:schema-mismatch`). | Ship the app with a schema version the server supports, then `app.sync.clearSchemaBlock()` and `connect()`. |
| `AUTH_REFRESH_PENDING` | `context.code` | The server ended the session as expired or revoked; sync waits for a refreshed token. | None; it retries with backoff until the auth client can refresh. |
| `PRINCIPAL_CHANGED` | `context.code` | The signed-in user changed during the connection attempt; the attempt was abandoned so nothing uploads as the wrong user. | None; it reconnects as the new user. |
| `HELD_ASSIGN_NO_USER` | `assignHeld` | Nobody is signed in. | Sign in first. |
| `HELD_ASSIGN_USER_MISMATCH`, `HELD_ASSIGN_NOT_READY`, `HELD_ASSIGN_TARGET`, `HELD_ASSIGN_NO_SYNC`, `HELD_DISCARD_NO_SYNC`, `HELD_NODE_NOT_FOUND` | `assignHeld`, `discardHeld` | The open database belongs to another user than the one signed in now; the app is still opening; a target other than `'current-user'`; sync is not running; or no held writes belong to that node. | Reload (or finish signing in) for a mismatch; wait for `app.ready`; connect sync; pick a node from `status.heldNodes`. |
| `HELD_NODE_NOT_ASSIGNABLE`, `HELD_NODE_NOT_DISCARDABLE` | `assignHeld`, `discardHeld` | The node holds no unassigned writes (writes of another user stay with that user). | Act only on nodes with `reason: 'unassigned'`. |
| `OUT_OF_UPLINK_SCOPE` | `sync:operation-rejected` | A local write on a synced collection is outside what this session may upload. It is kept locally and in `getRejectedOperations()`. | Write only records the user's grant covers, or widen the grant on the server. |
| `SCOPE_RETRACTED` | `sync:scope-retracted` | A record left this device's sync scope; its unsynced operations are set aside. | Review them with `getRejectedOperations()`. |
| `ENCRYPTION_LOCKED` | `EncryptionKeyError` | Sync with encryption enabled before the keyring was unlocked. | `app.encryption.unlock(passphrase)`. |
| `EMPTY_PASSPHRASE`, `UNLOCK_THROTTLED`, `NO_RECOVERY_KEY`, `KEY_RECORD_EXISTS`, `KEY_RECORD_CONFLICT`, `KEY_RECORD_INVARIANT`, `KEY_SERVICE_OFFLINE`, `KEY_SERVICE_TIMEOUT`, `KEY_SERVICE_DISCONNECTED`, `KEY_UNWRAP_FAILED`, `RECOVERY_KEY_EXPORT`, `SALT_REQUIRED` | `EncryptionKeyError`, `SyncError` (`context.code`) from `app.encryption` calls | An empty passphrase; too many wrong unlocks (`retryAfterMs`); a ring without a recovery key; creating a ring the server already holds; the key service refused or raced a key record change; an internal key-record check; key management while sync is not connected, a key service that did not answer or a session that ended first; a key that could not be unwrapped or exported; `SyncEncryptor.create` without the shared salt. | See [Sync Encryption](/guide/sync-encryption#error-handling). |
| Keyring status codes | `app.encryption.getStatus().code`, `encryption:status` | `NO_PASSPHRASE`, `AWAITING_SERVER`, `LOCKED_BY_APP`, `WRONG_PASSPHRASE`, `PASSPHRASE_REQUIRED`, `KEY_RECORD_INVALID`, `KEY_RECORD_ROLLBACK`, `KEY_RECORD_MISSING`, `KEY_RING_FORK`, `KEY_SERVICE_FORBIDDEN`, `KEY_SERVICE_UNSUPPORTED`, `RECOVERY_FAILED` | See [Sync Encryption](/guide/sync-encryption#error-handling). |
| `UPLOAD_NOT_DURABLE`, `DURABILITY_DEGRADED` | `store:persistence-error`, `sync:durability-degraded` | Local writes could not be made durable before upload; after repeated failures uploads continue so the server holds a durable copy. | Free storage; stay online until `sync:durability-restored`. |
| `WRITE_NOT_DURABLE` | `WriteNotDurableError`, `store:write-durability` | The local transaction committed, but the IndexedDB fallback could not confirm a durable snapshot before the write promise returned. | Do not retry blindly. Keep the app open, free storage if needed, and wait for a `restored` event. |
| `NODE_REGISTRY_FAILED`, `NODE_ROTATION_FAILED`, `CLOCK_REBASE_FAILED`, `ADOPTION_SCHEDULE_FAILED`, `ACCEPTED_SCOPE_SAVE_FAILED`, `SETTLE_AFTER_CATCH_UP_FAILED` | `store:persistence-error` | A sync bookkeeping write failed; the step is retried at the next session. | Check storage health if it repeats. |
| `WRONG_RECOVERY_KEY` | `KeyUnwrapError` from `app.encryption.recover()` | The recovery key is malformed, belongs to another ring, or is a release-candidate `kora-rk1-`/`kora-rk2-` key (`context.reason: 'RECOVERY_KEY_RETIRED'`). | Use the `kora-rk3-` key of this ring; after a merge or with an old key, call `enableRecovery()` again from a device that is unlocked. |
| `SEALED_RELATION_FIELD` | `SealedRelationFieldError` | The encryption config encrypts a foreign key of an enforced relation, which the server must read. | List the field in `encryption.cleartextFields`. |
| `INVALID_SCOPE`, `SCOPE_VIOLATION` | `InvalidScopeError`, `ScopeViolationError` | A malformed scope map, or a write outside the scope (custom engines). | Fix the scope map. |
| `SYNC_ERROR` with `context.errorType` `DECRYPTION_ERROR`, `ENCRYPTION_ERROR`, `KEY_DERIVATION_ERROR`, `KEY_UNWRAP_ERROR` or `ENCRYPTION_KEY_ERROR` | encryption classes (extend `SyncError`) | Low-level encryption failures (wrong key, tampered data, invalid configuration such as `INVALID_CONFIG`). | See the message and [Sync Encryption](/guide/sync-encryption). |
| `READ_UNAVAILABLE`, `READ_UNAUTHORIZED`, `READ_NETWORK_ERROR`, `READ_RESPONSE_INVALID`, `READ_FAILED`, `READ_KEY_CONFLICT` | `ReadThroughError` (`@korajs/sync/read`) | The first-visit read-through request: the server has no read endpoint (`404`, not asked again), refused the credential (`401`), could not be reached, answered without a result for a query, kept failing after retries, or two queries shared one key. The server's endpoint answers `READ_UNAVAILABLE` and `READ_FAILED` with the same codes. | None needed: the store answers when it opens. Enable `sync.firstVisit.readThrough` on a server that serves `<syncPath>/read`. |

### Quarantine codes {#quarantine}

An operation the device cannot apply yet is quarantined, not dropped (`sync:apply-failed`), and
applied later: `DECRYPT_FAILED` (with `KEY_ID_MISMATCH`, `PLAINTEXT_REJECTED` or
`LEGACY_ENCRYPTED_PAYLOAD`), `INVALID_OPERATION_ID`, `SCHEMA_TRANSFORM_UNAVAILABLE`,
`SCHEMA_TRANSFORM_INVALID`, `REMOTE_CLOCK_DRIFT`, `INVALID_TIMESTAMP_FIELDS`,
`FOLD_STATE_INVALID` and `REFERENTIAL_INTEGRITY`. Each one's cause and release condition is in
[Sync Protocol: Quarantine](/guide/sync-protocol#quarantine). A failure that may be transient
(`APPLY_FAILED`) stalls delivery instead (`sync:apply-blocked`, `status.blockedFailure`) and is
retried.

## Codes from the sync server {#wire-codes}

### Refused operations

Sent per operation; the device keeps it in `app.sync.getRejectedOperations()` and emits
`sync:operation-rejected` with `{ code, message, retriable }`. Of the server's own codes only
`RATE_LIMIT` is retriable; a `validateOperation` rejection may set `retriable` itself, and a
validator that throws is reported as a retriable `VALIDATION_ERROR`.

| Code | Cause | Fix |
|------|-------|-----|
| `SCOPE_VIOLATION` | The stored record, or the record after the write, is outside the session's uplink grant (including moving a record out of the user's own scope). | Change ownership through a server route; check the grant. |
| `CONSTRAINT_VIOLATION` | The write breaks a `unique`, `capacity` or `referential` constraint as the server folds it. | Pick another value; show the message to the user. |
| `RESTRICTED` | A delete of a parent that still has live children under `onDelete: 'restrict'`. | Delete the children first. |
| `REFERENTIAL_INTEGRITY` | A foreign key points at a parent outside the writer's scope or that does not exist. | Reference records the user can see. |
| `SCHEMA_VALIDATION_ERROR`, `VALIDATION_ERROR` | The operation's values do not match the server's schema. | Align client and server schema versions. |
| `OPERATION_TOO_LARGE` | Larger than the server's `maxOperationBytes`. | As for the local error. |
| `RATE_LIMIT` | More than `maxOpsPerMinute` per connection (or `maxOpsPerMinutePerUser`). | Retried automatically after the window. |
| `INVALID_TIMESTAMP` | Stamped more than 60 s ahead of server time, and later than anything the server holds. Retriable. | None: the client reconnects, measures its clock again and corrects the time of the write. |
| `INVALID_OPERATION_ID` | The id is not the content hash of the operation. | A bug or tampering; the operation is never stored. |
| `FORGED_DUPLICATE` | The upload reuses the id of a stored operation but differs from it in a hashed field. Nothing is applied; the server logs it and emits `sync:forged-duplicate`. | A bug or tampering. |
| `INVALID_DELETE_PAYLOAD` | A delete carries `data`, `previousData` or `atomicOps`. It is never stored or relayed. | Send deletes with `data: null` and `previousData: null`, as Kora clients do. |
| `INVALID_ATOMIC_OP` | An atomic intent has an unknown type or an invalid operand, names a field the operation does not write, sits on a delete, or disagrees with its `data` (`data[field]` must be the intent applied to `previousData[field]`); in an access-rules collection, also more than 4 intents for a custom store without `previewResult`. | Build operations through collections; Kora clients write them correctly. |
| `INVALID_OPERATION`, `INVALID_SEQUENCE_NUMBER`, `INVALID_NODE_ID`, `INVALID_IDENTIFIER`, `MISSING_RECORD_ID`, `UNKNOWN_COLLECTION`, `UNSTORABLE_VALUE` | Malformed operation. | Upgrade the client; check custom transports. |
| `NODE_ID_MISMATCH` | The operation's node is not the session's node. | None; the device re-sends under its own node. |
| `SEQUENCE_CONFLICT` | The server holds a different operation under this node and sequence number. | None; the device renumbers the write and re-sends it. When another live copy of the database uses the same node id, the device moves to a fresh node id; a store with a pinned node id (`createKoraAuthSync`, `StoreConfig.nodeId`) cannot, and reports `NODE_ROTATION_FAILED`. |
| `PLAINTEXT_REJECTED` | A plaintext operation where the server requires encryption. | Enable `sync.encryption` on the client. |
| `SCHEMA_TRANSFORM_UNAVAILABLE`, `SCHEMA_TRANSFORM_INVALID` | No transform from the operation's schema version, or a transform broke its contract. | Register the transform on the server. |
| `BLOB_REFERENCE_FORBIDDEN`, `BLOB_QUOTA_EXCEEDED`, `BLOB_CHUNK_TOO_LARGE` | A `t.blob()` reference to content the user may not read, or over the blob limits. | Upload the bytes first; check `blobLimits`. |
| `ACCESS_DENIED`, `SERVER_OWNED`, `IMMUTABLE_ACCESS_FIELD`, `GROUP_EXISTS`, `STAMP_REQUIRED`, `STAMP_MISMATCH` | The schema's [access rules](/guide/access-rules#refusals) refuse the write. | See the access-rules table. |
| your codes | `validateOperation` returned `{ action: 'reject', code }`. | App-defined. |

Route writes report the same codes in `{ ok: false, code }`; `applyConditional` adds
`CONDITION_NOT_MET` (or your `reject.code`) when its predicate does not hold.

### Session errors

Sent before closing or refusing a session (`sync:disconnected`, `sync:auth-failed`,
`sync:suspended`):

| Code | Cause | Fix |
|------|-------|-----|
| `AUTH_FAILED`, `DEVICE_REVOKED` | The auth provider refused the token, or (a server that sends it) revoked this device. With an auth client, `AUTH_FAILED` is answered with one forced token refresh first (a slow device does not notice that its token expired). Then the client suspends sync (`device-revoked` for the second). | Sign in again. |
| `AUTH_EXPIRED`, `AUTH_REVOKED` | The credential expired or was revoked during the session. | None; the client refreshes and reconnects (or signs out on a definitive refusal). |
| `SCOPE_CHANGED` | The user's grant changed (for example removed from a team). | None; the client reconnects with the new grant. |
| `UNSCOPED_SHARING_REFUSED` | The server runs with `unscopedSharing: 'refuse'` and this signed-in session's grant restricts no collection. | Return per-user scopes from the auth provider and bind them with schema sync rules. |
| `INBOUND_QUEUE_FULL` | The client sent messages faster than the session handles them: more than 16 while its handshake was still being accepted (for example during a slow sign-in), or more than the server's `maxQueuedMessages` / `maxQueuedBytes` (10000 / 64 MiB) after it. The session is closed. Retriable. | The Kora client reconnects on its own. A custom client should wait for the handshake response, and for acknowledgments, before sending more. |
| `YJS_UPDATE_THROTTLED`, `YJS_UPDATE_TOO_LARGE` | A session sent more live rich-text updates than the server's `maxYjsUpdatesPerMinute` (1200 by default), or one larger than `maxYjsUpdateBytes` (1 MiB). The update is not relayed to peers; the session stays open. `THROTTLED` is retriable. | Nothing is lost: rich text also syncs as operations. Raise the limits only for an app that streams unusually large or frequent edits. |
| `SYNC_QUERIES_LIMIT`, `INVALID_SYNC_QUERIES` | The handshake's query views (`syncQueries`) hold more entries than the server's `maxSyncQueries` (default 1000), or are malformed (not a list of `{ collection, where }`, or a `where` with more than 32 fields). The session is refused and not retried. | A client built with this release stays under the limit on its own; raise `maxSyncQueries` only for a custom client that needs more. |
| `SCOPE_REQUIRED`, `INVALID_SCOPE_PREDICATE`, `SCOPE_PREDICATE_LIMIT` | The grant has a missing value for a scoped collection, a `null`/`undefined` predicate, or (`SCOPE_PREDICATE_LIMIT`) more `$in` values than `maxScopePredicateValues` (default 100), a predicate object other than exactly `{ $in: [...] }`, a collection grant that is not an object, or an `$or` without 1 to 8 conjunctions. The session is refused instead of matching too much. | Return complete grants from `scopeValues` / `resolveScopes`; raise `maxScopePredicateValues` for large grants (see [the trade-off](/guide/production-server#large-grants-the-in-value-limit)). |
| `NODE_ID_CLAIMED` | The device's node id belongs to another user, or has history from before node claims existed. From beta.14 the error carries `nodeOwnership`: `'other-principal'` or `'unowned'`; a store with a pinned node id refuses local writes after `'other-principal'` (`NODE_OWNED_BY_ANOTHER_USER`). | None for new nodes (the device rotates; a pinned node id, as with `createKoraAuthSync`, cannot: it stays refused and reports `NODE_ROTATION_FAILED`). Legacy nodes from a beta.12 server: from beta.14 a signed-in device whose verified device id is the node id takes it over automatically; on beta.13, bind auth-bound devices to their owners with the [one-time script](/guide/production-server#upgrading-a-beta-12-server-database-with-authentication); for other devices an administrator calls `releaseNodeClaim(nodeId)`. |
| `NODE_RELEASED` | An administrator released the node claim while the device was connected (retriable). | None; the device reconnects. |
| `RESYNC_REQUIRED` | An administrator called `forceFullResync` for this user or device (retriable). | None; the device reconnects and downloads its data again from the start. |
| `HANDSHAKE_REQUIRED`, `HANDSHAKE_TIMEOUT`, `DUPLICATE_HANDSHAKE` | Protocol misuse or a slow client. | Retried automatically. |
| `SERVER_DRAINING` | The server is stopping (`KoraSyncServer.drain`). A shared server sends its entry's own `unavailable.code` instead. Retriable: the client keeps its unsent changes. | Retried with backoff. |
| `MAX_CONNECTIONS` | The server is at `maxConnections`. | Retried with backoff. |
| `CLIENT_TOO_OLD` | The schema declares access rules and the client predates them (Kora before 1.0.0-beta.15, or no delivery watermark), or the session's grant contains `$or` and the client cannot evaluate it (Kora 1.0.0-beta.14 and earlier). | Upgrade the app. |
| `ACCESS_RULES_CHANGED` | Access rules are not in force for this session: they were installed after it started, the server is rebuilding its membership index (a schema change or a backup restore in progress, on any instance), or rebuilt it since the session started. Retriable. | None; the client reconnects and syncs under the rules. |
| `ACCESS_RULES_UNSUPPORTED_STORE` | The schema declares access rules, but the server store keeps no membership index (a custom store without `getMembershipIntervals` and `getAccessIndexState`). The server also refuses to start. | Use a built-in store, or implement the index methods. |
| `BATCH_TOO_LARGE` | A batch exceeded `maxOpsPerBatch` (1000 by default). | The client splits batches; upgrade old clients. |
| `REBASE_REQUIRED` | The server's history was replaced (`historyEpoch`) and the device uploaded before confirming the new one (retriable). | None; the device reconnects and rebases. |
| `HISTORY_NOT_VERIFIABLE` | A device sent back another device's end-to-end encrypted operation after a history epoch change; the server can't check it. | None; its author sends it back. |
| `HISTORY_NOT_ACCEPTED` | A device sent back another device's operation after `acceptResuppliedHistory` ended, or without offering it first (retriable). | None; its author sends it back. To take more back, set a later time with a new `historyEpoch`. |
| `IMPLAUSIBLE_SEQUENCE` | A device sent back another device's operation numbered more than 1,000,000 above the last one that device had sent itself. Stored, it could use up that device's sequence numbers. | None if the operation is genuine; its author sends it back. |
| `PROTOCOL_VERSION_UNSUPPORTED` | The client speaks sync protocol 1 (Kora 1.0.0-beta.12 or earlier), which servers refuse from 1.0.0-beta.15. | Update the app. |
| schema mismatch (`reason` starts with `SCHEMA_MISMATCH_PREFIX`) | The client's schema version is outside `supportedSchemaVersions`. | See `SCHEMA_MISMATCH_BLOCKED`. |

## Server {#server}

| Code | Class | Cause | Fix |
|------|-------|-------|-----|
| `INVALID_SERVER_IDENTITY` | `ServerIdentityError` | An invalid `nodeId`, `instanceId` or authoritative node list. | See [Server identity](/guide/production-server#server-identity). |
| `BACKUP_INVALID_OPERATION` | `BackupValidationError` | A backup import contains an operation that fails ingest validation. | Restore a backup made by Kora. |
| `BACKUP_INVALID_KEY_RECORD` | `KoraError` | A server backup's encryption key records (`encryption_keys`) are malformed; nothing is imported. | Restore an unmodified backup made by `exportBackup()`. |
| `SCOPE_REQUIRED`, `INVALID_SCOPE_PREDICATE`, `SCOPE_PREDICATE_LIMIT` | `ScopeRequiredError`, `InvalidScopePredicateError`, `ScopePredicateLimitError` | Thrown while resolving a session grant (see Session errors). | |
| `ACCESS_INDEX_NOT_READY` | `SyncError` (code in `context.code`) | `server.access.roleOf` or `tx.roleOf` while the membership index is rebuilt (a schema install, a transform change or a restore, on any instance) or after a rebuild failed part-way. Retriable. | Try again shortly; after a failure, complete the restore or restart the server with the schema. |
| `INVALID_DIAGNOSTIC_OPTIONS` | `InvalidDiagnosticOptionsError` | `findJsonStringValues` got a `pageSize` that is not a positive integer or a `sampleSize` that is not a non-negative one. | Pass whole numbers (`pageSize` at least 1). |
| `IN_MEMORY_AUTH_STORE` | `InMemoryAuthStoreError` (`@korajs/auth/server`) | `createKoraAuthServer` with in-memory user or revocation stores under `NODE_ENV=production`. | Use `createSqliteUserStore` / `createPostgresUserStore`, or `allowInMemory: true` deliberately. |
| `INVALID_SERVER_CONFIG` | `InvalidServerConfigError` | `createProductionServer` got a size, count or time option (`maxRequestBodyBytes`, `maxConcurrentRequestBodies`, `maxBackupBytes`, `routeBodyTimeoutMs`) that is not a positive whole number, or a `routeBodyTimeoutMs` above 2³¹−1 ms. | Pass a positive whole number, or leave it out for the default. |
| `INVALID_SERVER_CONFIG` | `InvalidServerConfigError` | `operationalAuth: { mode: 'disabled' }` beside a token or `allowPublic`, or with a `syncPath` under `/__kora`; or a `createSharedServer` option it cannot serve: a host name with a port, wildcard, address or punycode label, or one used twice, a repeated entry id, any other `operationalAuth`. | `context.fix` names the option and what it accepts. |
| `SHARED_SERVER_STATE` | `SharedServerStateError` | A `createSharedServer` handle was asked for something its state does not allow: opening an entry that is serving, closing or on a stopping server, a store or auth provider in use by another entry, an unknown entry id, `start()` twice. | See `context.fix`: usually await `close()` first. |
| `RUNTIME_CLOSED` | `RuntimeClosedError` | Code still running after its shared-server runtime was closed (a slow route handler) used `kora` or `access`. The call was not run. | Nothing for a request already cut off. A background job should take `runtime(id).kora` afresh each time. |
| `OPERATIONAL_ENDPOINT_DISABLED` | HTTP `403` from `/__kora/*` | An operational endpoint under `NODE_ENV=production` with no token configured for it. | Set `operationalAuth` tokens (or `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN`, `KORA_INSIGHTS_TOKEN`), or `operationalAuth.allowPublic: true`. |
| `BLOB_MANIFEST_UNREADABLE` | `BlobManifestUnreadableError` | The server could not read a file's manifest from the blob store, so it neither allowed nor refused the reference. `cause` holds what the store reported. | Try again. If it persists, check the server's log and its blob store. |
| `INVALID_BLOB_STORE_URL`, `UNSUPPORTED_BLOB_STORE`, `BLOB_STORE_CREDENTIALS_MISSING` | `KoraError` (`openBlobStoreFromEnv`) | `KORA_BLOB_STORE_URL` is not a URL; points at something other than `s3://<bucket>` or an Azure Blob container URL (`https://<account>.blob.core.windows.net/<container>`); or is an `s3://` URL without `KORA_BLOB_STORE_ACCESS_KEY_ID` and `KORA_BLOB_STORE_SECRET_ACCESS_KEY`. The server does not start. | Fix the variable, or unset it (with `KORA_BLOB_DIR`, files are kept on disk). |
| `INVALID_READ_REQUEST` | HTTP `400` from the read endpoint (`/read`) | A read-through request with no body, or one that is malformed. Not retried. | A Kora client sends valid requests; check a custom client. |
| `REQUEST_TIMEOUT` | HTTP `408` from the read endpoint | The read request's body did not arrive within its deadline. | None for the Kora client: it falls back to the local replica. |
| `READ_CONFLICT` | HTTP `409` from the read endpoint | The records kept changing while they were read, twice. Retriable. | None; the client retries. |
| `TOO_MANY_READS`, `RATE_LIMITED`, `AUTH_BUSY` | HTTP `429` from the read endpoint, with `retryAfterMs` | Too many reads in flight (for the user or the server), the per-address rate limit for signed-out reads (`readThrough.rate`), or the auth provider is saturated. Retriable. | None; the client waits for the hint. Raise the `readThrough` limits for unusually read-heavy apps. |
| `SERVER_STORE_UNAVAILABLE` | `ServerStoreUnavailableError` | The PostgreSQL server store could not start (the connection string is redacted in the message). | Check the database is reachable and the credentials. |
| `TRANSACTION_CONFLICT` | `TransactionConflictError` | Another connection kept writing to the SQLite server database; the transaction was retried without committing. | Retry, or run one server process per database file. |
| `ROUTE_TRANSACTION_REENTRY` | `RouteTransactionReentryError` | A write started inside `kora.transaction()`. | Return mutations from the decision (`prepareGrant`, `prepareRevoke`). |
| `ACCESS_API_ERROR` | `AccessApiError` | A `server.access` call names something the schema does not declare. | Use the schema's access names. |
| `INVALID_REFRESH_SCOPES_USER`, `INVALID_RESYNC_TARGET`, `INVALID_TERMINATE_FILTER` | `KoraError` | `refreshScopes` without a user id; `forceFullResync` or `terminateSessions` without a user or device (it refuses to act on every device). | See `error.fix`. |
| `FULL_RESYNC_UNSUPPORTED` | `KoraError` | `forceFullResync` on a server store that lacks the methods it needs. | Use the SQLite or PostgreSQL server store. |
| `REFOLD_INCOMPLETE` | `KoraError` | Some records written under an older fold plan could not be re-folded; the server keeps retrying. | Check the server log for the record ids. |
| `READ_AUTH_TIMEOUT` | `ReadAuthTimeoutError` | The auth provider did not answer a read-through request in time. | Check the auth provider's latency. |
| `DEVICE_STATUS_WRITE_FAILED` | `store:persistence-error` (server) | Recording a device's sync status failed. | Check the server store's health. |
| `NOT_EXPIRED`, `DELIVERY_STREAM_INTERRUPTED` | | Internal: an expiry sweep found a membership extended meanwhile (it stays); a delivery pass stopped for a retransmission. | None. |
| `SPACES_CONFIG_INVALID` | `SpacesConfigError` (`@korajs/spaces`) | `spacesCollections` got a configuration it cannot share safely. | See the message. |

A shared server entry without a running runtime answers 503 with the `code` your app gave it in `unavailable`. Kora defines none of these; `MAINTENANCE` in the examples is only a sample.

### Spaces routes {#spaces}

`@korajs/spaces` routes answer `{ error: { code, message } }` with one of: `INVALID_REQUEST`,
`UNAUTHENTICATED`, `FORBIDDEN` (anyone without authority over the space, whether it exists or not,
including the creator of a space that has not synced yet), `RATE_LIMITED`, `ROLE_NOT_ALLOWED`,
`ROLE_TOO_HIGH`, `ROLE_CHANGED`, `SPACE_NOT_FOUND`, `SPACE_NOT_SYNCED`, `NOT_A_MEMBER`,
`ALREADY_MEMBER`, `ALREADY_OWNER`, `CANNOT_CHANGE_OWNER`, `OWNER_CANNOT_LEAVE`, `TOO_MANY_PENDING`,
`INVITE_REFUSED`, `INVITATION_NOT_FOUND`, `INVITATION_EXPIRED`, `INVITER_NO_LONGER_AUTHORIZED`,
`EMAIL_NOT_VERIFIED`, `EMAIL_MISMATCH`, `DELIVERY_FAILED`, `WRITE_REFUSED`, `CONFLICT` and `INTERNAL`.
Each one's HTTP status and meaning is in [Sharing: Error codes](/guide/sharing#error-codes).

## Auth {#auth}

Client (`@korajs/auth`): `AUTH_MFA_REQUIRED` (`MfaRequiredError`: complete with
`verifyMfa(mfaToken, { code })`), `AUTH_DEVICE_IDENTITY_ERROR`, `DEVICE_IDENTITY_ERROR`,
`DEVICE_KEY_STORE_ERROR`, `CRYPTO_UNAVAILABLE` (Web Crypto missing: use a secure context),
`ENCRYPTED_TOKEN_STORE_ERROR`, `ENCRYPTION_ERROR`, `KEY_DERIVATION_ERROR`,
`OPERATION_ENCRYPTION_ERROR`, `PASSKEY_ERROR`, `PASSKEY_UNSUPPORTED` (check `isPasskeySupported()`
first). `AuthError` from a route carries the server's code.

Route responses (`{ error, code }`):

| Code | Cause | Fix |
|------|-------|-----|
| `INVALID_CREDENTIALS` | Wrong email or password (the response does not say which). | Ask again. |
| `RATE_LIMITED` | Too many sign-in attempts for the account or from the IP. | Wait; the client shows the message. |
| `ACCESS_TOKEN_REQUIRED`, `ACCESS_TOKEN_INVALID` | Missing, expired or revoked access token. | The client refreshes; sign in again if refresh fails. |
| `REFRESH_TOKEN_INVALID` | The refresh token is unknown, expired, revoked or reused. | Sign in again. |
| `REFRESH_IN_PROGRESS` | Another refresh of the same token is running. | Retried automatically. |
| `MFA_TOKEN_INVALID`, `MFA_CODE_INVALID` | The MFA session expired, or the code is wrong. | Sign in again, or re-enter the code. |
| `DEVICE_OWNERSHIP_CONFLICT` | The device id is registered to another user. | `createKoraAuth()` offers every device id the browser holds and the server picks one of the account's own, so this means none fits (a custom device identity offering one id, or a server from before candidates refusing them all). Use a fresh device identity. |

Server classes (`@korajs/auth/server`) and their codes: sessions (`SESSION_NOT_FOUND`,
`SESSION_EXPIRED`, `SESSION_LIMIT_EXCEEDED`, `SESSION_MFA_REQUIRED`), TOTP (`TOTP_INVALID_CODE`,
`TOTP_LOCKED` after 5 wrong codes, `TOTP_NOT_ENABLED`, `TOTP_ALREADY_ENABLED`, `TOTP_NOT_VERIFIED`,
`TOTP_RECOVERY_EXHAUSTED`), organizations (`ORG_NOT_FOUND`, `ORG_SLUG_TAKEN`,
`MEMBERSHIP_NOT_FOUND`, `MEMBER_ALREADY_EXISTS`, `INSUFFICIENT_ROLE`, `CANNOT_REMOVE_OWNER`,
`INVITATION_NOT_FOUND`, `INVITATION_EXPIRED`), RBAC (`INVALID_PERMISSION`, `ROLE_NOT_FOUND`,
`CIRCULAR_INHERITANCE`), OAuth (`OAUTH_STATE_MISMATCH`: the callback does not belong to this
client's flow; `OAUTH_CODE_EXCHANGE_FAILED`; `OAUTH_USER_INFO_FAILED`; `OAUTH_PROVIDER_NOT_FOUND`;
`DUPLICATE_LINKED_IDENTITY`), password reset and change (`RESET_TOKEN_INVALID`, `RESET_TOKEN_EXPIRED`,
`PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG`, `CURRENT_PASSWORD_INCORRECT`, and `PASSWORD_RESET_STORE_UNSUPPORTED` when a custom `UserStore` lacks `updatePasswordIf` or `markEmailVerifiedIfEmail`; `PASSWORD_CHANGE_STORE_UNSUPPORTED` when it lacks `updatePasswordIf`; a `PasswordResetManager.change` result may carry `SESSION_ENDED`, which the built-in route answers as `UNAUTHENTICATED`), email verification (`VERIFICATION_TOKEN_EXPIRED`,
`VERIFICATION_TOKEN_INVALID`, `VERIFICATION_WRONG_ACCOUNT`, `VERIFICATION_RATE_LIMITED`,
`EMAIL_DELIVERY_FAILED`, and `EMAIL_VERIFICATION_STORE_UNSUPPORTED` when a custom `UserStore` lacks `markEmailVerifiedIfEmail`), users (`DUPLICATE_EMAIL`, `DEVICE_OWNERSHIP_CONFLICT`), passkeys
(`PASSKEY_VERIFICATION_ERROR`), external providers (`AUTH_EXTERNAL_TOKEN_INVALID`,
`AUTH_EXTERNAL_OPERATION_NOT_SUPPORTED`), provider adapters (`AUTH_PROVIDER_ERROR`, `AuthProviderError`, with the HTTP-style `status`), admin and webhooks (`ADMIN_USER_NOT_FOUND`,
`ADMIN_UNAUTHORIZED`, `WEBHOOK_ENDPOINT_NOT_FOUND`, `WEBHOOK_TARGET_REFUSED`: the webhook URL is not
public `https`). See the [Auth API reference](/api/auth#errors).

Client codes (`AuthError` from `AuthClient`): `AUTH_REQUIRED` (an action that needs a session, signed
out), `AUTH_SERVER_ERROR` (the auth server answered an error; its own code is in `context`),
`AUTH_NETWORK_ERROR`, `AUTH_TIMEOUT` and `AUTH_INVALID_RESPONSE` (unreachable, too slow, or a
non-JSON answer such as a captive portal's), `AUTH_FETCH_UNAVAILABLE` (no `fetch` in the runtime:
pass `fetch`), `AUTH_OAUTH_REDIRECT_UNAVAILABLE` (no browser redirect: pass `redirect: false`), and
`ACCOUNT_CHANGED` (the tab shows an account it is no longer signed in to: reload). `OrgClient`
throws `OrgClientError` with `ORG_NOT_AUTHENTICATED`, `ORG_NETWORK_ERROR` and `ORG_SERVER_ERROR`.
TOTP: `TOTP_STORE_NOT_ATOMIC` (a custom `TotpStore` without `saveIf`, refused) and `TOTP_CONFLICT`
(the enrollment kept changing during a check: try again).

More auth codes: `ADMIN_REVOCATION_UNAVAILABLE` (`AdminRevocationUnavailableError`: `AdminApi` cannot
revoke tokens because the user store has no revocation store; pass `revokeAllForUser`),
`APP_SIGNER_INVALID` (`AppSignerError`: a mistake in the app's signer setup, never a visitor's token),
and the route codes `UNAUTHENTICATED` (sending a verification email while signed out) and
`USER_NOT_FOUND` (a verification email for a user that no longer exists).

## CLI and Tauri {#cli}

| Code | Class | Cause | Fix |
|------|-------|-------|-----|
| `PROJECT_EXISTS` | `ProjectExistsError` | `create` into a directory that already exists. | Choose another name or remove the directory. |
| `SCHEMA_NOT_FOUND` | `SchemaNotFoundError` | No schema file found. | Pass `--schema` or set `schema` in `kora.config.ts`. |
| `INVALID_PROJECT` | `InvalidProjectError` | The directory is not a Kora project. | Run inside the project. |
| `DEV_SERVER_ERROR` | `DevServerError` | Vite or the sync server failed to start in `kora dev`. | See the output; check ports. |
| `DEPLOY_PLATFORM_UNAVAILABLE` | `DeployPlatformUnavailableError` | `render` or `docker` was chosen. | Use `kora-cloud`, `fly`, `railway`, `aws-ecs` or `aws-lightsail`. |
| `CLI_ERROR` | `CliError` | Other CLI failures. | See the message. |
| `TAURI_ADAPTER_ERROR`, `STORE_NOT_OPEN` | `TauriAdapterError`, `TauriStoreNotOpenError` | The Tauri SQLite plugin failed or the database is not open. | Check the `kora-sqlite:default` capability and the plugin build. |
| `TAURI_DATABASE_IN_USE` | `TauriDatabaseInUseError` | `deleteTauriDatabase` was called while the app has that database open. | Close the app's store first, or use `app.storage.deleteDatabase()`. |
| `DATA_TRANSFER_ERROR` | `DataTransferError` | `kora export` or `kora import` met a damaged file or a bundle the destination refused. | Follow the message. |
| `DOCTOR_DATABASE_ERROR` | `DoctorDatabaseError` | `kora doctor` could not use the database URL (unknown scheme, missing file, missing driver). | Check the URL; install the driver it names. |
| `KORA_CLOUD_SIGN_IN_REQUIRED` | `KoraCloudSignInRequiredError` | Not signed in to Kora Cloud, or the sign-in ended. | Run `kora login`, or set `KORA_CLOUD_TOKEN` in CI. |
| `KORA_CLOUD_ERROR` | `KoraCloudError` | Kora Cloud refused a request or could not be reached (`cloudCode` and `status` hold its answer). | Follow the platform's message. |
| `UPGRADE_*` | `UpgradeError` | `kora upgrade`: bad flags (`UPGRADE_CONFLICTING_FLAGS`, `UPGRADE_INVALID_TAG`, `UPGRADE_INVALID_VERSION`, `UPGRADE_CONFIRMATION_REQUIRED` without `--yes` in a non-interactive shell, `UPGRADE_DOWNGRADE` without `--allow-downgrade`); the project (`UPGRADE_NO_PACKAGE_JSON`, `UPGRADE_INVALID_PACKAGE_JSON`, `UPGRADE_NO_PACKAGES`, `UPGRADE_PACKAGE_NOT_PUBLISHED`, `UPGRADE_READ_FAILED`); the registry (`UPGRADE_REGISTRY_UNREACHABLE`, `UPGRADE_REGISTRY_ERROR`, `UPGRADE_TAG_NOT_FOUND`, `UPGRADE_TAG_MISMATCH` when a dist-tag points at different versions, a release half published); applying (`UPGRADE_CANNOT_LOCATE_SPECIFIER`, `UPGRADE_CODEMOD_FAILED`, `UPGRADE_WRITE_FAILED`, which restores written files where it can, `UPGRADE_INSTALL_FAILED`); and the check after (`UPGRADE_DOCTOR_UNAVAILABLE`, `UPGRADE_DOCTOR_FAILED`). | Each message says what to do; `--to <version>` skips the registry lookup. |

## Test helpers {#test}

`@korajs/test/playwright` helpers throw `OfflineAssertionError`:

| Code | Cause |
|------|-------|
| `OFFLINE_STATUS_TIMEOUT` | `waitForOfflineStatus` did not see the expected status in time; the message carries the last status (check the `accessor`). |
| `READY_TIMEOUT`, `READY_OBSERVED` | The app never became ready, or `expectNeverReady` saw `ready` in a scenario where it must not. |
| `CRASH_UNSUPPORTED` | `killTab` outside Chromium (it uses `Page.crash` over CDP). |
| `UNKNOWN_NETWORK_PRESET` | `throttleNetwork` was given a preset name it does not know. |
