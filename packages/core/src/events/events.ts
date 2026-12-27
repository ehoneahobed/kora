import type { ConnectionQuality, Operation, SyncDiagnosticsSnapshot } from '../types'

export interface SyncApplyFailureEvent {
	operationId: string
	collection: string
	recordId: string
	code: string
	message: string
	retriable: boolean
	firstSeenAt: number
	retryCount: number
}

/**
 * Identity a tab declares to the version gate: the build it runs, the Kora storage
 * format, its place in the order tabs opened the database, and a random id.
 */
export interface VersionGateTabIdentity {
	build: string
	format: number
	openSeq: number
	tabId: string
}

/**
 * Trace of a merge decision. Records all inputs and outputs for debugging and DevTools.
 */
export interface MergeTrace {
	operationA: Operation
	operationB: Operation
	field: string
	strategy: string
	inputA: unknown
	inputB: unknown
	base: unknown | null
	output: unknown
	tier: 1 | 2 | 3
	constraintViolated: string | null
	duration: number
}

/**
 * All events emitted by the Kora framework.
 * These are consumed by DevTools and can be observed by the developer.
 */
export type KoraEvent =
	| { type: 'operation:created'; operation: Operation }
	| { type: 'operation:applied'; operation: Operation; duration: number }
	| { type: 'merge:started'; operationA: Operation; operationB: Operation }
	| { type: 'merge:completed'; trace: MergeTrace }
	| { type: 'merge:conflict'; trace: MergeTrace }
	| { type: 'constraint:violated'; constraint: string; trace: MergeTrace }
	| { type: 'sync:connected'; nodeId: string }
	| { type: 'sync:disconnected'; reason: string }
	| {
			type: 'sync:schema-mismatch'
			clientSchemaVersion: number
			serverSchemaVersion: number
			supportedMin: number
			supportedMax: number
			reason: string
	  }
	| {
			/**
			 * A server refused an upload that reused a stored operation's id with different
			 * content (RT-77). Operation ids are content hashes, so this is tampering; the
			 * upload had no effect. Counted in metrics.
			 */
			type: 'sync:forged-duplicate'
			nodeId: string
			operationId: string
			collection: string
			message: string
	  }
	| {
			/**
			 * A sync server's `onOperationsCommitted` handler threw or rejected. The
			 * operations were committed and delivered regardless; the handler's work for
			 * them did not happen (or did not finish). Logged and counted as an error.
			 */
			type: 'server:commit-hook-failed'
			/** `sync` (a device upload) or `server` (a server-authored write). */
			source: 'sync' | 'server'
			/** The committing sync session, or null for a server-authored write. */
			sessionId: string | null
			operationIds: string[]
			message: string
	  }
	| {
			/**
			 * A sync server could not determine where a record's current deletion began, to
			 * decide whether an access-rules member may receive a write that landed on the
			 * deleted record (`reason`: the lookup failed, or the record's history is longer
			 * than the bound). The member's delivery stream is held before the write
			 * (`action: 'held'`, its watermark not advanced) while the record's summary is
			 * rebuilt. When the hold cannot resolve in time, past the hold cap, or on a stream
			 * that cannot be held, the write is withheld (`action: 'withheld'`): it is never
			 * sent, and when the record is live again the device first receives its current
			 * state. Logged; counted as an error unless held, and in the server metrics'
			 * `withheldDeliveries`.
			 */
			type: 'server:tombstone-delivery-undetermined'
			sessionId: string
			collection: string
			recordId: string
			operationId: string
			reason: 'lookup-failed' | 'undetermined' | 'hold-expired'
			action: 'held' | 'withheld'
			message: string
	  }
	| { type: 'sync:auth-failed'; reason: string }
	| {
			type: 'sync:suspended'
			reason: 'auth-loading' | 'auth-required' | 'auth-rejected' | 'device-revoked' | string
	  }
	| { type: 'sync:apply-blocked'; failure: SyncApplyFailureEvent }
	/** A large initial stream is being applied into a scratch replica (first-visit parity S3). */
	| { type: 'sync:staging-started'; signature: string; serverFrontier: number | null }
	/** The scratch replica was merged into the live database in one controlled pass. */
	| {
			type: 'sync:staging-merged'
			operations: number
			records: number
			contestedRecords: number
			replayedOperations: number
			quarantined: number
			durationMs: number
			/** Sequence-conflict rows copied with their records (legacy duplicates of a beta.12 log). */
			sequenceConflicts?: number
			/** Events the replica buffered beyond its caps and did not replay (counted, by type, in `eventCounts`). */
			eventsDropped?: number
			eventCounts?: Record<string, number>
			/** Listener exceptions caught while the buffered events were replayed. */
			listenerErrors?: number
			/** Held delivery events published as summaries (`sync:received` without its operations) or dropped over the cap. */
			heldEvents?: { summarized: number; dropped: number }
	  }
	/** The scratch replica was dropped; nothing of it reached the live database. */
	| { type: 'sync:staging-discarded'; reason: string }
	| { type: 'sync:apply-retrying'; failure: SyncApplyFailureEvent }
	| { type: 'sync:apply-recovered'; failure: SyncApplyFailureEvent }
	| { type: 'sync:apply-abandoned'; failure: SyncApplyFailureEvent }
	| {
			/**
			 * End-to-end encryption keyring status changed (ENC-1): locked (no passphrase,
			 * a wrong one, or a key record that must not be used), unlocking, unlocked.
			 * While not unlocked, sync is paused; local reads and writes continue.
			 */
			type: 'encryption:status'
			status: {
				state: 'locked' | 'unlocking' | 'unlocked' | 'error'
				keyring: string
				keyVersion: number | null
				code?: string
				message?: string
			}
	  }
	| {
			type: 'sync:clock-skew'
			/** serverTime - localTime in ms. Negative = this device's clock is fast. */
			skewMs: number
			/**
			 * - `slow-warning`: more than 10 minutes slow. Sync goes on; tell the person.
			 * - `fast-corrected`: more than 60 seconds fast. Sync goes on, with writes stamped by
			 *   the server's time; tell the person.
			 * - `fast-blocked`: the server refuses this device's writes and they cannot be
			 *   re-stamped. Sync waits (`clock-error`) and checks the clock again by itself.
			 */
			severity: 'info' | 'slow-warning' | 'fast-corrected' | 'fast-blocked'
			source: 'handshake' | 'server-reject'
	  }
	| {
			/**
			 * The server refused this device's node id (`NODE_ID_CLAIMED`, RT-21), so the
			 * device moved to a fresh node id and re-queued its unsynced writes under it.
			 */
			type: 'sync:node-id-rotated'
			previousNodeId: string
			nodeId: string
			/** Unsynced operations re-authored under the new node id. */
			reenqueuedCount: number
			/**
			 * Unsynced operations left under the previous node id, held for the principal
			 * that owns it (RT-38): they upload when that user signs in again on this device.
			 */
			heldCount?: number
	  }
	| {
			/**
			 * Sync bookkeeping of one of this database's own node ids (Phase 2):
			 * - `history-behind`: the server holds more of this node's operations than the
			 *   device (its log lost a tail, RT-35); the counter was raised past them and a
			 *   full resync fetches them back.
			 * - `adoption-started` / `adoption-completed` / `adoption-refused`: the engine
			 *   uploads the unsynced writes of a node no live tab uses (RT-40).
			 * - `held`: the server refused this node for the signed-in principal; its unsynced
			 *   writes wait for the principal that owns it (RT-38).
			 * - `server-behind`: the server holds fewer of this node's operations than the
			 *   device had acknowledged (a server restored from a backup, RT-45); the device
			 *   re-uploads them from the server's position.
			 * - `adoption-parked`: an adopted node made no upload progress for a whole session
			 *   (for example a write the server keeps deferring); the next session tries the
			 *   other nodes first (RT-46).
			 * - `clone-detected`: another live copy of this database uses the same node id
			 *   (copied app data, a restored image); this copy moved to a fresh node id (RT-44).
			 * - `principal-switched`: the signed-in user changed; local writes from now on are
			 *   authored under that user's own node (RT-42).
			 * - `held-assigned` / `held-discarded`: the app assigned a held node's writes to
			 *   the signed-in user, or discarded them from sync (RT-50).
			 */
			type: 'sync:local-node'
			nodeId: string
			action:
				| 'history-behind'
				| 'server-behind'
				| 'adoption-started'
				| 'adoption-completed'
				| 'adoption-refused'
				| 'adoption-parked'
				| 'held'
				| 'clone-detected'
				| 'principal-switched'
				| 'held-assigned'
				| 'held-discarded'
				| 'retired-repaired'
				| 'queue-settled'
			/** For `history-behind` / `server-behind`: the device's sequence and the server's. */
			localSequence?: number
			serverSequence?: number
			/** Unsynced operations concerned, when known. */
			operationCount?: number
			/**
			 * For `retired-repaired` (a node this database moved off, possibly shared with
			 * another user's database): the server confirmed it stores `storedCount` of the
			 * node's `operationCount` operations; `reauthoredCount` were re-authored under
			 * `reauthoredUnder` (see `sync:operations-rewritten`), and `unrecovered` are not
			 * sent at all. For `queue-settled` (a node
			 * known only from outbound-queue entries, possibly the user's other device): the
			 * server stores `storedCount` of the `operationCount` asked about; those are
			 * settled, the others stay held.
			 */
			storedCount?: number
			reauthoredUnder?: string
			reauthoredCount?: number
			/**
			 * Writes a server acknowledged and then lost (it was put back from an older copy) that
			 * can't go back under this node: another device may hold them, and would apply a copy
			 * a second time (`counts-twice`: an increment). They stay on this device.
			 */
			unrecovered?: ReadonlyArray<{
				operationId: string
				nodeId: string
				collection: string
				recordId: string
				reason: 'counts-twice'
			}>
	  }
	| {
			type: 'sync:clock-rebase'
			/** Number of unsynced operations that were re-stamped. */
			rebasedCount: number
			/** How far ahead of server time the most future queued operation was, in ms. */
			maxSkewMs: number
	  }
	| {
			/**
			 * The server's history was replaced (its `historyEpoch` changed), and this device
			 * receives it whole and sends back what it lost. `previousEpoch` is null when the
			 * device never followed an epoch.
			 */
			type: 'sync:history-rebase'
			phase: 'started'
			epoch: string
			previousEpoch: string | null
	  }
	| {
			/** The server put some lost operations off; the next session sends them again. */
			type: 'sync:history-rebase'
			phase: 'postponed'
			epoch: string
			resupplied: number
			postponed: number
	  }
	| {
			/** Everything the replacement lost was offered back. */
			type: 'sync:history-rebase'
			phase: 'completed'
			epoch: string
			/** Lost operations the server took back from this device. */
			resupplied: number
			/** Lost operations it refused; each also has its `sync:operation-rejected`. */
			refused: number
			/** Lost operations this device holds but can't send back (the first 500). */
			unrecovered: ReadonlyArray<{
				operationId: string
				nodeId: string
				collection: string
				recordId: string
				reason: 'server-authored' | 'author-only' | 'out-of-scope' | 'encrypted'
			}>
			unrecoveredCount: number
			/** Nodes with lost operations this device had already compacted away. */
			compactedNodeIds: readonly string[]
	  }
	| { type: 'sync:sent'; operations: Operation[]; batchSize: number }
	| {
			type: 'sync:received'
			operations: Operation[]
			batchSize: number
			/** Server-ingest outcomes. Omitted for ordinary client-side receive events. */
			uniqueOperations?: number
			duplicateOperations?: number
			rejectedOperations?: number
	  }
	| { type: 'sync:acknowledged'; sequenceNumber: number }
	| {
			/**
			 * The server acknowledged (stored) these operations of this device: they are
			 * synced and can no longer be refused. Emitted once per acknowledged upload batch.
			 */
			type: 'sync:operations-acknowledged'
			operationIds: string[]
	  }
	| {
			/**
			 * Unsent operations of this device were re-authored under new content-addressed
			 * ids before any server saw them (a clock rebase, a node-id rotation, a sequence
			 * renumbering). `idMapping` maps each old id to its new one; a later
			 * `sync:operation-rejected` or `sync:operations-acknowledged` names the new id.
			 */
			type: 'sync:operations-rewritten'
			reason: 'clock-rebase' | 'node-rotation' | 'resequence'
			idMapping: Record<string, string>
	  }
	| {
			type: 'sync:scope-retracted'
			collection: string
			recordId: string
			quarantinedOperationIds: string[]
	  }
	| {
			type: 'sync:apply-failed'
			operationId: string
			collection: string
			recordId: string
			code: string
			message: string
			retriable: boolean
	  }
	| {
			/**
			 * The server rejected one of THIS client's outbound operations before it
			 * became authoritative. The op has been diverted out of the pending sync
			 * queue into the durable rejected store (kept, not retried); the app can
			 * surface the reason and decide whether to roll back the optimistic local
			 * write or let the user edit and resubmit.
			 */
			type: 'sync:operation-rejected'
			operationId: string
			collection: string
			recordId: string
			code: string
			message: string
			retriable: boolean
	  }
	| {
			type: 'sync:delivery-gap'
			expectedBase: number
			receivedBase: number
			currentWatermark: number
			messageId: string
			repeatCount: number
	  }
	| {
			type: 'sync:delivery-stalled'
			sessionId: string
			watermark: number
			outstandingMaxDeliverySequence: number
			repeatCount: number
			reason: 'unacknowledged-delivery'
	  }
	| { type: 'query:subscribed'; queryId: string; collection: string }
	| { type: 'query:invalidated'; queryId: string; trigger: Operation }
	| { type: 'query:executed'; queryId: string; duration: number; resultCount: number }
	| {
			/**
			 * A reactive query delivered rows built by the instant-updates overlay (the last
			 * SQL result with this tab's pending writes applied) instead of a fresh SQL
			 * result. Only emitted when `createApp({ store: { instantUpdates } })` is on.
			 * `query:executed` is not emitted for these deliveries.
			 */
			type: 'query:patched'
			queryId: string
			collection: string
			resultCount: number
			durationMs: number
	  }
	| {
			/**
			 * A local write was registered with the instant-updates overlay, before its
			 * storage transaction started (`predicted: true`), or was not predicted
			 * (`predicted: false`, with the `reason`) and runs as it does without the
			 * overlay. Only emitted when instant updates are on. A transaction
			 * (`app.transaction`, `app.mutation`) is one event for all of its writes:
			 * `kind: 'transaction'`, `writeId` names the group, `recordIds` lists every
			 * record, `collection` is the first collection and `collections` all of them.
			 */
			type: 'store:write-pending'
			writeId: string
			collection: string
			/** Every collection the write touches (transactions); absent for a single write. */
			collections?: string[]
			recordIds: string[]
			kind: 'insert' | 'update' | 'delete' | 'transaction'
			predicted: boolean
			/** Why the write was not predicted; present when `predicted` is false. */
			reason?: string
	  }
	| {
			/**
			 * A predicted write reached its outcome. `committed`: its transaction committed.
			 * `rolled-back`: it failed and the overlay removed it (the row disappears from the
			 * tab's queries). `unknown`: the commit's answer was lost or the transaction did
			 * not settle; the write stays shown and the outcome is decided by a lookup.
			 * `pendingMs` is how long it was shown before its outcome. Never means "saved":
			 * the write's promise is the only saved signal. A transaction settles once, as a
			 * whole (its `writeId` is the one of its `store:write-pending`).
			 */
			type: 'store:write-settled'
			writeId: string
			collection: string
			/** Every collection the write touches (transactions); absent for a single write. */
			collections?: string[]
			outcome: 'committed' | 'rolled-back' | 'unknown'
			operationIds?: string[]
			pendingMs: number
	  }
	| {
			/**
			 * The overlay's prediction differed from what the database holds, on fields other
			 * than `createdAt` and `updatedAt`. Field names only, never values; `$membership`
			 * means a record was shown in (or missing from) a query result when the database
			 * disagreed. Three of these for one collection disable prediction for it for the
			 * rest of the session (`store:overlay-disabled`). Test builds throw.
			 */
			type: 'store:overlay-diverged'
			writeId: string
			collection: string
			fields: string[]
	  }
	| {
			/**
			 * The instant-updates circuit breaker opened: after repeated divergences the
			 * overlay stopped predicting writes to `collection` for this session. Writes
			 * there behave as with instant updates off.
			 */
			type: 'store:overlay-disabled'
			collection: string
			divergences: number
	  }
	| {
			/**
			 * A reactive query subscription failed (STORE-12). `phase` is `initial` (the
			 * first run), `refresh` (a re-run after a write) or `callback` (the
			 * subscriber's callback threw). The subscription stays registered and keeps
			 * its last results; the subscriber's `onError` receives the same failure.
			 */
			type: 'query:error'
			queryId: string
			collection: string
			phase: 'initial' | 'refresh' | 'callback'
			code: string
			message: string
	  }
	| {
			/**
			 * Durable-storage (`navigator.storage.persist`) state (NEW-STORE-4).
			 * `checked`: the boot-time `persisted()` read, which never prompts.
			 * `requested`: the outcome of an explicit `app.storage.persistence.request()`.
			 * `unsupported`: the runtime has no StorageManager persistence API.
			 * `error`: the check or request threw (`message` says why).
			 */
			type: 'storage:persistence'
			state: 'checked' | 'requested' | 'unsupported' | 'error'
			persisted: boolean
			message?: string
	  }
	| { type: 'connection:quality'; quality: ConnectionQuality }
	| { type: 'sync:diagnostics'; diagnostics: SyncDiagnosticsSnapshot }
	| {
			type: 'sync:bandwidth'
			bytesPerSecond: number
			direction: 'in' | 'out'
	  }
	| {
			type: 'sync:initial-sync-progress'
			progress: number
			totalBatches: number
			receivedBatches: number
	  }
	| { type: 'awareness:updated'; states: Map<number, unknown> }
	| {
			type: 'state-machine:transition'
			collection: string
			recordId: string
			from: string
			to: string
			valid: boolean
	  }
	| {
			type: 'state-machine:rejected'
			collection: string
			recordId: string
			from: string
			to: string
			allowed: string[]
	  }
	| {
			/**
			 * A write a closed tab queued before the store opened could not be applied when the
			 * app next started. `permanent: false` (storage busy or not durable) keeps the entry
			 * for the next start; `permanent: true` marks it failed and keeps it for inspection.
			 */
			type: 'journal:write-failed'
			dbName: string
			collection: string
			kind: string
			message: string
			permanent: boolean
	  }
	| {
			/**
			 * Unsent writes in the write journal were thrown away because the local database was
			 * deleted (`app.deleteDatabase()`): the data they were meant for is gone. `count` is
			 * the number of entries discarded.
			 */
			type: 'journal:discarded'
			dbName: string
			count: number
	  }
	| {
			/**
			 * The write journal of a deleted or signed-out database could not be removed because
			 * another tab keeps it open, even after retries. The unsent writes it holds are still
			 * on this device (and still listed in `heldOperations`); the journal is removed on the
			 * next attempt (the next sign-out, delete or start).
			 */
			type: 'journal:delete-blocked'
			dbName: string
			attempts: number
			message: string
	  }
	| {
			/**
			 * Journal entries that failed for good and were kept for inspection are 30 days old and
			 * about to be removed. Raised BEFORE the removal; `count` is how many and `entries`
			 * names each (collection, kind, owner). Writes waiting for their owner never expire:
			 * they stay in `heldOperations` until assigned or discarded.
			 */
			type: 'journal:write-expired'
			dbName: string
			count: number
			entries: Array<{ collection: string; kind: string; owner: string | null }>
	  }
	| {
			/**
			 * A write made through a hook before the store opened is held in memory only: it
			 * waits for the store but would be lost if the page closed first. `reason` says why it
			 * was not saved to the write journal.
			 */
			type: 'journal:memory-only'
			dbName: string
			collection: string
			kind: string
			reason:
				| 'atomic-operation'
				| 'secret-field'
				| 'encryption'
				| 'binary-value'
				| 'no-storage'
				| 'journal-error'
				| 'journal-timeout'
			/** Writes held in memory only right now, this one included. */
			pending: number
	  }
	| {
			type: 'store:persistence-error'
			dbName: string
			message: string
			code: string
	  }
	| {
			/** A committed local write could not be confirmed durable before its promise rejected. */
			type: 'store:write-durability'
			dbName: string
			state: 'failing' | 'restored'
			message: string
			operationIds: string[]
	  }
	| {
			/**
			 * The local database could not be made durable before an upload several times in
			 * a row (storage quota exceeded, IndexedDB broken; RT-49). Uploads no longer wait
			 * for it, so the server holds the only durable copy of new writes (a reload
			 * recovers them from it) until `sync:durability-restored`. Writes are still
			 * accepted; warn the user (free up storage, stay online).
			 */
			type: 'sync:durability-degraded'
			message: string
			failedAttempts: number
	  }
	| { type: 'sync:durability-restored' }
	| {
			type: 'store:quota-exceeded'
			dbName: string
			message: string
	  }
	| {
			/**
			 * A database that existed on this device vanished and was reopened empty: its OPFS
			 * pool or IndexedDB copy was deleted (storage pressure, a browser cleanup, the user
			 * clearing one kind of site data) while Kora's own records of it survived. Detected
			 * from two independent records (the storage manifest and a `localStorage` marker),
			 * each naming the same backend; never reported when the whole site's storage was
			 * cleared (nothing remains to compare with). The database is opened empty and
			 * re-syncs; writes that only that database held are gone. `lostWrites` is the
			 * number of unsynced writes at `unsyncedAt`; `certain` says no write followed it.
			 */
			type: 'store:storage-evicted'
			dbName: string
			detectedAt: number
			lastOpenedAt: number | null
			evidence: Array<'manifest' | 'localStorage'>
			lostWrites: { count: number; certain: boolean }
			message: string
	  }
	| {
			/**
			 * Offline-readiness metadata changed (a completion mark or delivery-unit marker
			 * was set, cleared or superseded, or a delivery watermark was reset). These writes
			 * change no record, so no record invalidation reaches `app.offline`; this does,
			 * in this tab and (relayed on the database channel) in every other tab.
			 * `mark-durable`: a persistence barrier covered the mark (IndexedDB fallback).
			 * `pin` / `hold`: a pin (`app.offline.keep`) or a component's hold on one was added,
			 * released or pruned; `files`: kept files arrived on the device.
			 */
			type: 'offline:meta-changed'
			kind:
				| 'unit-open'
				| 'unit-closed'
				| 'mark-set'
				| 'mark-cleared'
				| 'mark-durable'
				| 'reset'
				| 'mark-evicted'
				| 'pin'
				| 'hold'
				| 'files'
			/** The delivery view concerned, when one view is. */
			signature?: string
	  }
	| {
			/**
			 * The log-integrity scan (W8 step 0) changed the operation log: it repaired rows
			 * written by an earlier release (a JSON-encoded timestamp from a beta.12 backup
			 * restore) and/or moved rows it could not repair to the quarantine table, where
			 * no fold reads them. `clean` is false while anything is quarantined or this
			 * database's own nodes have sequence gaps. See `store.verifyLogIntegrity()`.
			 */
			type: 'store:log-integrity'
			dbName: string
			repaired: number
			quarantined: number
			gaps: number
			clean: boolean
			message: string
	  }
	| {
			/**
			 * The database was re-materialized with the W7 per-field fold (once, on the
			 * first open with fold-state version N, or after a replace-mode restore).
			 * `mode`: `'log'` rebuilt every record from its clean log (repairing
			 * pre-W7 divergence); `'snapshot+log'` used each row as a base snapshot
			 * because the log was compacted or has gaps; `'kept'` left every row as it
			 * was because the log has quarantined rows (never rebuilt from).
			 */
			type: 'store:rematerialized'
			dbName: string
			mode: 'log' | 'snapshot+log' | 'kept'
			records: number
			changedRows: number
			message: string
	  }
	| {
			/**
			 * OPFS persistence was unavailable, so the store fell back to a
			 * NON-PERSISTENT in-memory database. Anything written this session is lost
			 * on reload. This is emitted instead of failing silently so the condition
			 * is observable rather than a data-loss trap.
			 */
			type: 'store:opfs-unavailable'
			dbName: string
			/**
			 * Why OPFS could not be used. `lock-conflict` means another runtime on this
			 * origin already holds the OPFS pool for this database; `timeout` means the
			 * VFS install did not complete in time (common in headless CI); `unsupported`
			 * means the runtime has no usable OPFS.
			 */
			reason: 'lock-conflict' | 'timeout' | 'unsupported'
			message: string
	  }
	| {
			/**
			 * BLOCKING. The local database was already migrated by a NEWER build of the app
			 * (its stored schema version is above this code's `schema.version`), for example
			 * an old build served offline after an update ran (RT-109). The store refuses to
			 * open it (`SchemaVersionAheadError`, `app.ready` rejects) and changes nothing in
			 * it. Apps should ask the user to reload online so the newer build runs.
			 */
			type: 'store:schema-ahead'
			dbName: string
			/** The schema version stored in the database */
			storedVersion: number
			/** This code's `schema.version` */
			codeVersion: number
			message: string
	  }
	| {
			/**
			 * This tab was superseded by a tab running a newer build of the app (or a later
			 * deployment): it retires (version gate). Emitted synchronously BEFORE any write is
			 * refused with `BuildSupersededError`. Kora then shows "A new version of this app
			 * is available. Reload to continue." unless a listener calls `preventDefault()` or
			 * the app set `store.onBuildSuperseded`; call `app.reloadForNewBuild()` when the
			 * user accepts.
			 */
			type: 'app:build-superseded'
			currentBuild: string
			newerBuild: string
			/** Replace Kora's default prompt with your own UI (call synchronously). */
			preventDefault: () => void
			/** Whether a listener called `preventDefault()` so far. */
			readonly defaultPrevented: boolean
	  }
	| {
			/**
			 * `app.reloadForNewBuild()` is about to reload the page into the newer build.
			 * Emitted synchronously: save what a form needs (a draft) in the handler.
			 */
			type: 'app:before-build-reload'
	  }
	| {
			/**
			 * BLOCKING. The local database was opened by a build whose Kora storage format is
			 * NEWER than this code's (`KORA_STORAGE_FORMAT`). The store refuses to open it
			 * (`StorageFormatAheadError`, `app.ready` rejects) and writes nothing to it. Ask the
			 * user to reload online so the newer build runs.
			 */
			type: 'store:format-ahead'
			dbName: string
			/** The storage format stored with the database */
			storedFormat: number
			/** This code's storage format */
			codeFormat: number
			message: string
	  }
	| {
			/**
			 * BLOCKING while it lasts. This tab runs a newer build of the app (or is the
			 * later-opened one) and waits, before it opens storage, for tabs of another build
			 * to stop writing and release the database (version gate). Reported after 10
			 * seconds of waiting and again when the reason changes; the gate never opens on a
			 * deadline. `reason` is `unsaved-writes` when an older tab cannot save its latest
			 * changes (storage full): ask the user to attend to that tab. Otherwise ask the
			 * user to close the other tab.
			 */
			type: 'store:build-gate-waiting'
			dbName: string
			waitingFor: VersionGateTabIdentity[]
			reason: 'live-writer' | 'unsaved-writes' | 'legacy-build'
			message: string
	  }
	| {
			/**
			 * The app has no build id (`createApp({ build })` or the `@korajs/cli/vite`
			 * plugins), so tabs of two deployments are told apart by a fingerprint of the
			 * storage format and schema only: a deployment that changes only application
			 * code is not gated. Reported once per open.
			 */
			type: 'store:build-unidentified'
			dbName: string
			fingerprint: string
			message: string
	  }
	| {
			/**
			 * A tab running a build from before the version gate (it holds no tab lock and
			 * sends heartbeats without a build) is still the storage leader. This tab does not
			 * open storage until that tab is closed. Ask the user to close other tabs of the
			 * app, then reload.
			 */
			type: 'store:legacy-build-detected'
			dbName: string
			message: string
	  }
	| {
			/**
			 * BLOCKING while it lasts. The browser has Web Locks but no `BroadcastChannel`, so
			 * only one tab may use the database at a time; this tab waits until the tab
			 * holding it (`heldBy`, when known) is closed.
			 */
			type: 'store:tab-exclusive'
			dbName: string
			heldBy: VersionGateTabIdentity | null
			message: string
	  }
	| {
			/**
			 * BLOCKING. The browser has no Web Locks, so tabs cannot be kept from overwriting
			 * each other's writes; storage open is refused (`TabCoordinationUnavailableError`)
			 * unless `store.allowUncoordinatedTabs` is set (test environments).
			 */
			type: 'store:tab-coordination-unavailable'
			dbName: string
			message: string
	  }
	| {
			/**
			 * A preferred storage backend could not provide durable storage, so Kora
			 * promoted the app to another durable backend before user code observed the
			 * store. This is informational: data still survives reloads.
			 */
			type: 'store:storage-fallback'
			dbName: string
			from: 'opfs' | 'sqlite-wasm'
			to: 'indexeddb'
			reason: 'lock-conflict' | 'timeout' | 'unsupported'
			message: string
	  }
	| {
			/**
			 * BLOCKING. The store could not obtain durable storage when it opened or when
			 * this tab was promoted to storage leader, so it is running on a
			 * non-persistent in-memory database. Writes are refused with
			 * `StorageDurabilityError` (unless the app opted into non-durable storage)
			 * instead of being accepted and lost on reload. Apps should show a blocking
			 * state, for example asking the user to close other tabs and reload.
			 */
			type: 'store:durability-lost'
			dbName: string
			phase: 'open' | 'promotion'
			reason: 'lock-conflict' | 'timeout' | 'unsupported' | 'open-failed'
			message: string
	  }
	| {
			/**
			 * BLOCKING while `state` is `waiting`. Another holder (a previous storage
			 * owner still shutting down, or a tab running an older Kora that does not
			 * take part in the ownership protocol) has the database's OPFS storage, so
			 * the open waits instead of falling back to non-durable storage. Apps
			 * should show a "close other tabs of this app" state; `resolved` follows
			 * when the wait ends.
			 */
			type: 'store:storage-blocked'
			dbName: string
			/** `pool`: the database's own pool; `legacy-pool`: the pre-W8a shared pool. */
			resource: 'pool' | 'legacy-pool'
			state: 'waiting' | 'resolved'
			waitedMs?: number
			message: string
	  }
	| {
			/**
			 * Informational. The database's data was moved between storage locations
			 * explicitly (the pre-W8a shared OPFS pool to the database's own pool, or
			 * between OPFS and IndexedDB), so there is still exactly one copy.
			 */
			type: 'store:storage-migrated'
			dbName: string
			from: 'legacy-opfs-pool' | 'opfs' | 'indexeddb'
			to: 'opfs' | 'indexeddb'
			message: string
	  }
	| {
			/**
			 * Another runtime on this origin was already using this database name, so
			 * this runtime attached to it as a follower and now SHARES that one
			 * database. That is intended for multiple tabs of the SAME app; it is a bug
			 * if these are logically separate apps, which should each use a distinct
			 * store name (`store: { name: '...' }`) to stay isolated.
			 */
			type: 'store:db-name-collision'
			dbName: string
			message: string
	  }
	| {
			/**
			 * A blob chunk request was sent again, under the same request id: its last
			 * attempt went unanswered (`timeout`), could not be sent (`not-connected`), the
			 * connection came back (`reconnected`), or the server asked to wait
			 * (`throttled`). Re-sending is safe; the first answer wins.
			 */
			type: 'blob:request-retried'
			hash: string
			requestId: string
			/**
			 * Requests actually sent so far, this one included (2 for the first re-send).
			 * Tries that could not be sent are not counted and emit nothing, so a request
			 * that first leaves the device on a reconnect is attempt 1.
			 */
			attempt: number
			reason: 'timeout' | 'not-connected' | 'reconnected' | 'throttled'
	  }
	| {
			/**
			 * A blob chunk request ended without bytes (`app.blobs.pull` rejects with a
			 * `BlobTransferError` carrying the same `code`): `BLOB_CHUNK_TIMEOUT` (no answer
			 * within the deadline, or throttled too long), `BLOB_CHUNK_UNAVAILABLE` (answered:
			 * nobody reachable holds it) or `BLOB_CHUNK_CANCELLED` (the app closed). Chunks already received are kept; pulling again resumes.
			 */
			type: 'blob:request-failed'
			hash: string
			requestId: string
			/** Requests actually sent (0 when none could be). */
			attempts: number
			code: string
			/** The last attempt's outcome. */
			reason: 'not-connected' | 'timeout' | 'throttled' | 'not-held' | 'closed'
			message: string
	  }
	| {
			/**
			 * A handler on the sync connection's blob chunk channel threw, while the
			 * connection became ready (`ready`) or while a blob message was delivered
			 * (`message`, with its `messageType`). The other handlers still ran; the error
			 * is reported here instead of being swallowed. `code` is set for a `KoraError`.
			 */
			type: 'blob:handler-error'
			phase: 'ready' | 'message'
			messageType?: 'blob-chunk-request' | 'blob-chunk-response' | 'blob-chunk-push'
			code?: string
			message: string
	  }
	| {
			type: 'replay:completed'
			targetOperationId: string
			operationsApplied: number
			duration: number
	  }

/** Extract the event type string union from KoraEvent */
export type KoraEventType = KoraEvent['type']

/** Extract a specific event by its type */
export type KoraEventByType<T extends KoraEventType> = Extract<KoraEvent, { type: T }>

/** Listener function for a specific event type */
export type KoraEventListener<T extends KoraEventType> = (event: KoraEventByType<T>) => void

/**
 * Event emitter interface for the Kora framework.
 * All packages that emit events must implement this interface.
 */
export interface KoraEventEmitter {
	on<T extends KoraEventType>(type: T, listener: KoraEventListener<T>): () => void
	off<T extends KoraEventType>(type: T, listener: KoraEventListener<T>): void
	emit<T extends KoraEventType>(event: KoraEventByType<T>): void
}
