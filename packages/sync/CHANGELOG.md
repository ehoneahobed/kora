# @korajs/sync

## 1.0.0-beta.16

### Minor Changes

- 38a67fe: A change made offline keeps the time it was made at, whatever the device's clock said and whatever day it is sent.

  One unsent change stamped in the future used to move the whole queue to the moment of sending, so an old offline price could beat a newer one from another device, and `createdAt` of records made over a weekend said Monday. The store now notes when each unsent change was made and corrects it by the measured error of the clock. This works for slow clocks as for fast ones, across restarts and sleep, and for all people who share a device. Where the clock was changed several times between two connections, the time stays within what is known; see the clock integrity guide.

  The outbound queue follows the operation log in the same transaction. A device that was killed between the two (in this release's prereleases or earlier ones) repairs its queue when it opens.

  A write that a server acknowledged once is never sent under another id where that could count twice, also when that server was put back from an older copy and asks for it again. Until now a clock correction or a new node id could do so, and devices that held the first applied its increments twice.

  When a server is put back and a device is added again under another account, what the server had taken from the earlier account and lost is sent again. A change that only sets a value goes as a copy; an increment is reported instead (`counts-twice`, in `unrecovered` of the `sync:local-node` event and in the report of the history epoch), or goes back as it was where the server takes back other devices' writes. This includes accounts of the device that had sent everything before: until now their writes were reported as another device's.

  A queue storage of your own can keep the server's history epoch beside its sent flag (`markSent(operations, epochs)` and `loadSentEpochs()`, both optional). Without it, an increment that was sent before a restart and never answered is reported after a restore, rather than sent again.

  Unsent changes of an earlier release are corrected as well, also those that never reached the queue and those made after going back to that release for a while.

  While such a write waits for the server's clock, the status says so: `reason` and `waitsUntil` beside `clock-error`, shown by the React templates and `summarizeSyncStatus`.

  More than 32,766 unsent changes no longer fail with "too many SQL variables", and a queue step that fails no longer reads as synced. Includes over large result sets are read in parts for the same reason.

- dc280c0: History epochs: a sync server can name the history its database holds (`syncOptions.historyEpoch`), with a new value whenever the database is replaced by an older backup. A device that last synced under another value receives everything again from the start, whatever its delivery position and anchor say, and sends back every operation of its own that the replacement lost, before it uploads its unsent writes. Until it confirms the new epoch its uploads are refused (`REBASE_REQUIRED`). What the server refuses is listed in `app.sync.getRejectedOperations()`, and `sync:history-rebase` reports what was sent back and what could not be. Compaction pauses until the recovery is done.

  With `acceptResuppliedHistory: { until }`, devices also send back, until that time, lost operations they had received from others, so the writes of devices that never return are recovered. It is off by default because nothing proves who wrote a returned operation; the server takes only what it was offered and lacks, and nothing numbered implausibly far above what the author had sent (`HISTORY_NOT_ACCEPTED`, `IMPLAUSIBLE_SEQUENCE`). Devices from before this release still send back all of their own. A custom server store needs `reserveNodeForAuthor`, `getAuthorThrough` and `advanceAuthorThrough` for it.

  Without a `historyEpoch`, and between older clients and servers, nothing changes.

- 76f009a: Under access rules, a device's first download, and the full re-scope after a rules deploy or a large grant, is now sent in pages. It used to be built whole in memory and sent as one message. Once that message passed `maxBufferedBytes` (32 MiB) the server cut the device off at every attempt, so no new device could join, and a larger one exhausted the server's memory.

  - **Bounded by bytes.** Pages and all other delivery batches hold at most `deliveryBatchBytes` of operations (new option, 1 MiB by default), besides the `batchSize` count. A larger single record goes alone. A page is read from the store only after the device stored the one before, with bulk reads instead of several queries per record.
  - **Resumes.** A cut connection or a restarted server costs at most one page. If the user's grants or the rules change meanwhile, the download is planned anew.
  - **Slow lines finish.** Batches and pages are as large as the device stores in about 5 seconds: 64 KiB to begin with, then up to `deliveryBatchBytes` on a fast line and down to one record on a slow one. Before, one that took longer than a client waits (62.5 s) started again for ever, and pages still under way were sent again and took the line for themselves. What is on its way is no longer sent twice. A single record too large for the line is named in the log (`session.record_too_large_for_line`). `ServerTransport` has a new optional method for this, `whenReceived`.
  - **Takes turns.** At most `fullDownloads.maxConcurrent` paged downloads (4) run at once. `createSharedServer` takes `fullDownloads` for the whole process, with `maxPerStore` (2), and its runtimes take turns. A device keeps its turn at most 30 seconds while others wait. Ordinary sync never waits.
  - **Whatever a record names.** A record that names one the device lacks (deleted, not the user's to read, or still to come) arrives all the same, in pages, in one batch, or with the stream: the server sends a hidden placeholder with nothing but the id first. Before, such a record could block a device for good while it said `synced`. The app sees what a device that was online all the time sees: the id in the field, and no record behind it.
  - **The rest goes on.** A connected device that joins a large group keeps receiving its other groups while it waits and downloads.
  - **Never "synced" half way.** While part of a download is still to come, `status` is `'syncing'`, and `initialSync.complete`, `activeViewComplete` and the offline completion stay false. `status` is also `'syncing'`, no longer `'synced'`, while `blockedFailure` is set.

  Devices on 1.0.0-beta.15 get pages too, without an update. An updated device works with a beta.15 server as before.

  Faults of record delivery under access rules that are fixed with it:

  - A device stopped for good with `FOREIGN KEY constraint failed` when it was sent a record that named one it had no row for: a deleted one, one its user may not read, or one written later than the group that shows the record. Devices blocked this way go on by themselves when they connect to an updated server. In an app of an earlier version that stays open meanwhile, `getStatus().phase` says `blocked` until it is reloaded, though everything arrives; an updated client clears it.
  - A device kept a group's records for good when the server was put back from a copy older than the user's only membership.
  - A device whose line dropped while it stored a batch could no longer tell that its server was put back from a copy, and could miss records for good. It now stores the delivery anchor together with the watermark. This one needs the updated client.
  - A device that lost a group while it was cut off right after receiving it kept the group's records.
  - A record that moved from a group the user had just joined to one they already had could be missing on their device.
  - A record that moved to a group the user joined right afterwards could stay on their device after they lost that group.
  - A record that was deleted, and restored in another group, could show again on a device that lost that group during its download.
  - A backup of a device could not be restored (`BACKUP_OPERATION_INVALID`), and `verifyLogIntegrity()` moved healthy rows to the quarantine, once the server had sent the device anything to bring a record into view (after a grant, a move between groups, a first download).
  - Replacing a device's data with a backup failed with `FOREIGN KEY constraint failed` when a collection came before one it names in the schema.
  - A record written on a device in the very moment it applied a change of its user's groups could be hidden on that device for good, while the server and every other device had it. An edit made in the moment its record left the view was refused instead of sent. An updated client prevents both; an updated server also brings the hidden record back on released clients.
  - A record deleted on a device that had just lost its group came back into view there once the server refused the delete, and stayed. This one needs the updated client.
  - A device whose line dropped while it applied a change of the read rules missed records for good when the server went back to the earlier rules (a deploy undone, a backup restored) before it connected again. This one needs the updated client.
  - A record a device had made itself could stay on it after its user lost the group.
  - A device kept a record it had written when the line dropped before the server's answer and its user lost the group while it was away. This one works with released clients too.
  - A record shown from a direct read disappeared until the record itself arrived, when another record that names it came first. This one needs the updated client.
  - A device's own unsent write to a group it left and joined again could disappear from that device.

  Custom server stores can implement `readCollectionPage` and `getRecordFoldStates` for bulk reads. Without them, downloads are still sent in pages, but each page reads all matching records.

  `saveDeliveryWatermark` of a custom sync persistence layer gets the delivery anchor as an optional fourth argument, to be stored in the same transaction. A layer that ignores it works as before.

- 38a67fe: A server whose clock ran ahead and was put right no longer stops its devices. It goes on accepting timestamps up to the newest one its log already holds, and announces that in the handshake (`acceptsTimestampsThrough`); devices go on at once instead of waiting until real time catches up. Custom `ServerStore`s can offer `getNewestTimestamp()` for this.

  `INVALID_TIMESTAMP` is retriable. A server clock that stepped back while it checked a change used to refuse that change for good. The device now keeps it, reconnects, measures its clock again and corrects the change.

- 8c39318: Sync no longer stays offline while the line is fine.

  - `connect()` right after `disconnect()` could overtake it, or join the attempt that `disconnect()` had just cancelled. Either way the app stayed offline until the line dropped and came back. The last call now decides.
  - An attempt that failed before there was a connection to lose raised no event, and nothing tried again. Sync now looks at the engine's state after every change and every attempt: while sync is wanted, it is connected, connecting, or has a retry scheduled.
  - A retry loop that had been stopped could take the next retry request and drop it.
  - While waiting for a refreshed token, sync followed the auth events its own attempts caused, over and over without a pause. It now backs off.
  - A server that never answers the handshake is given up after 60 seconds, then after twice as long each time (up to 8 minutes), and `disconnect()` ends a WebSocket still connecting at once.
  - A write made in the moment sync was disconnecting could block every upload of the next connection until that one ended.
  - `disconnect()` now also holds across sign-in events, and a signed-out app waits for a sign-in instead of trying again and again.

  A `connect()` or `retryNow()` that fails still rejects; the retries go on without it. `SyncEngine` gains `isTransitioning()`, `isAuthRejected()` and `onAttemptSettled()` for custom retry policies.

- 8c39318: A device whose clock is wrong keeps syncing, and the app can tell the person.

  A clock more than 60 seconds fast used to stop sync (`clock-error`) until somebody set it right, and sometimes until real time caught up with writes already sent. Such a device now stamps new writes by the server's time and corrects the times of unsent ones before they upload, so nothing leaves it stamped in the future.

  `status.clockWarning` is new: `'fast'`, `'slow'` (more than 10 minutes behind) or `null`, with the amount in `status.clockSkewMs`. The `sync:clock-skew` event has a new severity, `'fast-corrected'`. The time a handshake spends on the network no longer counts as skew.

  **What to change:** an app that shows a clock message on `status === 'clock-error'` should show it on `clockWarning`. `clock-error` remains for custom stores that cannot re-stamp, for a device that agrees with timestamps its server holds from the server's future, and for one that refuses corrected timestamps twice in a row; sync then checks again by itself.

  A remote operation set aside because it looked far in the future is now released as soon as a new measurement shows that it was the clock, not the operation. It used to wait for the next start.

  A server that refuses the credentials (`AUTH_FAILED`) is now answered with one forced token refresh before sync asks for a sign-in: a slow device does not notice that its token expired.

### Patch Changes

- edd824c: Setting a device's clock no longer ends or prolongs Kora's own waits. Backoffs, timeouts and ages (the full download's minimum interval, the check that another tab still answers, attachment requests, wrong-passphrase backoff, presence, connection quality) run on a clock that only moves forward. Writes that a closed tab left and that wait for a retry are retried after the clock was set back, not only once it catches up.
- 9bf61f5: A signed-in device that has been offline for longer than its access token lasts now reports `offline`, not `auth-required`. Before, `useSyncSummary` showed "Sign in to sync" after about 15 minutes without a connection, although the user was still signed in and sync resumed by itself. `getStatus().reason` is still `auth-loading` while sync waits for the session or a fresh token.
- 6128f47: A schema-version refusal or a fast-clock block at the handshake now shows in `useSyncStatus` / `useSyncSummary` (and the Vue and Svelte bindings) as `schema-mismatch` or `clock-error`. The engine announced each (`sync:schema-mismatch`, `sync:clock-skew`) before entering its blocked state, so a status read on the event still said "syncing", and a new device's first download showed "Downloading" forever instead of "Update needed" or "Check the clock". The engine now blocks first, then announces.
- Updated dependencies [db74fb6]
- Updated dependencies [38a67fe]
- Updated dependencies [8c39318]
- Updated dependencies [edd824c]
- Updated dependencies [dc280c0]
- Updated dependencies [8c39318]
  - @korajs/core@1.0.0-beta.16

## 1.0.0-beta.15

### Minor Changes

- 24f5531: Scope grants may be disjunctive: a collection scope is a conjunction of field predicates or `{ $or: [conjunction, ...] }` (up to 8 branches), so "my own records OR records in spaces I belong to" is one grant. Every decision (delivery, live relay, scope snapshots, uploads, reference checks, route queries, presence partition keys, the client's upload pre-check and local scope narrowing) goes through one matcher in `@korajs/core`, which fails closed on any malformed scope. Equivalent grants normalize to one canonical form; a handshake can only narrow each branch. First step of the beta.15 access rules.

  Clients now declare `supportsScopeDisjunction` at handshake. A server refuses a client that does not (Kora beta.14 and earlier) with `CLIENT_TOO_OLD` when its resolved grant contains a disjunction, because an older client would read `$or` as a field name and treat every record as outside its scope. Grants without `$or` are unaffected.

  A grant whose field predicate is an object other than exactly `{ $in: [...] }` (for example `{ $in: [...], $ne: ... }` or `{ $ne: ... }`) is now refused at handshake (`SCOPE_PREDICATE_LIMIT`) instead of being normalized to its `$in` part.

  With a disjunctive upload grant, a write must keep the record in every branch it matched before: a team member cannot move a shared record out of the team into their own branch (moving between branches is a server write). A `null` or non-object collection grant now denies that collection instead of being read as `{}`, and grant normalization keeps `0`, `-0`, `NaN` and `±Infinity` distinct.

- 946dd42: With `experimentalAccessRules`, the download stream follows membership changes. When a session's stream reaches a change to the user's memberships, it re-reads them and sends what changed as one re-scope unit at that delivery sequence, starting a batch: a narrowing (the grant now in force per access collection, new `accessNarrowing` batch field) that the client applies to the records it holds, judged on its own values and keeping records with unsent writes, then scope entries (current values) for records the user may now read, filtered by the client's query view. Narrowing on the client removes records that moved or were deleted while the user was revoked, which the server cannot name. A group revoked and granted again, or a membership whose role changed in place since the client's watermark (tracked by a new `role_seq` index column, added to existing databases on open), is re-sent in full. History is gated by the open membership interval: a late joiner receives a group's current state, never the operations written before they joined, on a live session, a reconnect and a fresh device alike. What a reconnecting client holds is rebuilt from the membership intervals at its watermark, so a reconnect after changes made while offline resumes from the watermark. Access collections are reported to clients as unrestricted, so a client's view and its watermark stay the same across membership changes; the server alone enforces the grant. Records leaving an access collection's grant are always retracted. The delivery poll refreshes each session's memberships, so rich-text, presence and blob channels follow a change within one poll interval even when a client's stream is not progressing. `server.access.grant` no longer writes `expiresAt` when the memberships collection does not declare it.

  Rule types (`OwnerRule`, `MemberRule`, `OrRule`, ...) are exported from `@korajs/core` and `korajs`, so a schema module with declaration emit can export a schema that uses access rules.

  `@korajs/sync` applies a batch's `accessNarrowing` before its retractions and operations (`SyncStore.applyCollectionNarrowing`, implemented by `@korajs/store`); a failure stalls the delivery watermark so the batch is re-sent.

  A device keeps the key of the read rules it was last fully re-scoped under (`accessRulesKey`, sent at the handshake and carried by the batch that re-scopes it); a server running other read rules (a deploy, or another instance mid-rollout) narrows every access collection and sends everything it may read again, and a collection whose rules were dropped is re-sent under the session's own scope. Index reconciles, which write no operation, take a delivery sequence of their own, and the stream advances caught-up clients past it. When a client's own accepted write leaves an existing record outside what it may read (a write rule broader than the read rule), the server retracts that record from the client; records the client created stay. Records a narrowing kept for unsent writes are remembered on the device and removed once those writes are refused, unless the server sent them again meanwhile.

- 8667762: Access rules on the device. An insert fills fields declared `t.string().stamp('userId')` with the signed-in user (the app knows it through `authClient` or a `principal`), so apps no longer pass `ownerId` themselves; naming another user, or inserting before the app knows who is signed in without passing the field, throws `StampedFieldError` (`STAMP_MISMATCH`, `STAMP_USER_UNKNOWN`). A group created offline, with content in it, syncs without ever leaving the device. A scope retraction of an access-collection record that has unsent writes is deferred, durably, until those writes are acknowledged or refused, so offline work is judged by the server instead of quarantined; the record is hidden then and `sync:scope-retracted` is emitted.
- d6ec116: Devices now recover from a server restored underneath them by any means, including database-level restores Kora never sees (`pg_restore`, point-in-time recovery, a copied SQLite file, a disk snapshot). Each delivery batch carries a delivery anchor, the id of the newest operation at or below its max sequence; the device keeps it with its watermark and reports it at handshake. A server whose log holds another operation there was restored and then written past the device's position, so it resyncs the device from 0 instead of resuming above writes the device never received. Nothing to configure; devices and servers from before anchors behave as before. New optional `ServerStore.getDeliveryAnchor` (memory, SQLite and Postgres stores implement it) and `SyncStatePersistence.loadDeliveryAnchors` / `saveDeliveryAnchor`.
- d8fbc4e: First-visit parity, stage S4a: `KoraProvider` (React, Vue, Svelte) renders its children before `app.ready`, and the SQLite WASM and the store runtime load after the first paint. New `waitForStorage` prop restores the old gate (the provider renders `fallback` until the store is open). Until the store opens, `useQuery` and its siblings return empty values (`useQueryState().ready` is `false`) and `app.<collection>.where(...)` returns a deferred query with the same descriptor and `queryKey` as the real one. Writes made through `useMutation` before the store opens are queued, saved to a small IndexedDB journal first, and applied in order once the store opens; a tab closed in between does not lose them, and the next visit applies what is left (per user, with Web Locks so two tabs never apply an entry twice). A direct `await app.todos.insert(...)` before `app.ready` still throws `AppNotReadyError`; writes that use atomic helpers, writes to a collection with a `t.secret()` field and every write when `sync.encryption` is enabled wait in memory only and are not journaled (the journal would hold them before the store's at-rest transform could run). Each journaled insert gets its record id and time when the user acts, so a replay after a crash never creates a second record. A store that fails to open rejects waiting and later hook writes with `WRITE_NOT_APPLIED` (saying whether the write was kept for the next start), and `close()` before the deferred start rejects them too. A recovered write that fails is retried at the next start when the cause is transient and reported with the new `journal:write-failed` event when it is not. Entries made by another user, or before anyone was signed in, wait for their owner. `await app.ready` keeps its meaning, and a connection requested with `autoConnect` or `app.sync.connect()` now starts in parallel with the store open.

  `korajs`'s `createApp` is a small shell that loads the runtime with a dynamic import after the first paint (or at once outside a browser). New `lite` entries (`@korajs/core/lite`, `@korajs/store/lite`, `@korajs/sync/lite`) hold the few modules the first paint needs so bundlers do not pull the runtime in with them; the packages declare `"sideEffects"` (the SQLite worker entry stays listed). The templates drop the startup `fallback`, call `app.sync?.connect()` without waiting for `ready`, and show their empty state only once `useQueryState().ready`; the offline-shell registration script is minified. `KoraAppLike` gains an optional `collections`, and `SyncTransport` an optional `warmUp(url)`.

  Access-rule validation no longer runs on the critical path of a production browser bundle: `defineSchema` validates `access` eagerly when the compiler is loaded (development builds of `korajs`, a server, the Kora runtime) and otherwise on the first read of `schema.access`, which the runtime forces while it opens, so a bad rule still surfaces as an `app.ready` rejection with the same error. `@korajs/core` exports `registerAccessCompiler` and `AccessNotLoadedError`; `@korajs/server` registers the compiler itself. The sync engine's query-subset reconnect is avoided at startup: the queries subscribed before the store opens are registered with the sync engine before it starts. `WriteOptions` gains internal `recordId`, `recordIds` and `writtenAt` (used by the journal). `bundle-budget` reports gzip per package. A write held in memory only raises the new `journal:memory-only` event. `sync.authClient` can be wrapped in the new `lazyAuthSync(() => import(...))` to keep the sign-in client out of the first paint, and `WriteOptions` no longer carries the journal's internal `recordId`, `recordIds` and `writtenAt` fields.

  The Vue, Svelte and Tauri sync templates load the sign-in client after the first paint, like the React ones. The K3 budget is a no-growth ratchet (CI compares head with the merge base measured on the same runner; the template adds 25.3 KB gzip, 22.5 KB brotli, the floor the first screen needs; ratchet 26,330 bytes). The absolute first-paint values (1.0 s on Slow 4G, 250 ms on broadband) are the nightly dedicated-host contract and are reported, not enforced, in CI.

  The write journal now identifies each write (`opKey`) and `@korajs/store` records it in a local table (`_kora_journal_applied`) in the same transaction as the write, exposed as `Store.hasJournalApplied` and `Store.forgetJournalApplied`, so a replay never applies a write twice or reverts a later edit. New events: `journal:discarded` (unsent writes thrown away by `deleteDatabase`) and `journal:write-expired` (raised with the count before unclaimed entries are removed). The sign-in client of every sync template loads behind an error boundary, so a failed chunk load leaves the app working. `lazyAuthSync` keeps its subscribers across a failed load. Listeners added before the app opened are told only when a status actually changed.

  `defineSchema` returns a lightweight schema synchronously; its full validation, access rules and the merge fold load with the runtime. Development builds, servers and tests validate at `defineSchema` as before; in a production browser build a schema error rejects `app.ready` (and `schema.access` before the runtime loaded throws the new `AccessNotLoadedError`). `@korajs/core` exports `finalizeSchema`. `createApp` validates its configuration (sync URL, encryption options, `store.workerUrl`, the schema) at the call in development builds and, in production builds, when the runtime loads: a bad option then rejects `app.ready` with the same `KoraError` and its fix. `@korajs/store/lite` splits `QueryError` out of the store's error module. Held journal writes (entries with no owner yet, or another user's) are reported through the held-writes contract (`sync.unassignedWrites`, `sync.assignHeld`, `sync.discardHeld`, `heldOperations`) and never expire. A runtime chunk that cannot be loaded is retried three times and then rejects `app.ready` with `RUNTIME_LOAD_FAILED`; the sign-in client chunk of the React, Vue and Svelte templates is retried the same way (`retryImport`).

  Review fixes: a failed chunk import (the lazy runtime, journal or recovery chunk after a deploy) recovers with one guarded page reload; `assignHeld` refuses a mismatched owner (`HELD_ASSIGN_USER_MISMATCH`, `NO_USER`, `NOT_READY`, `TARGET`); the journal claim runs in `BEGIN IMMEDIATE` (native SQLite too); CJS builds split the lite entries; the bundled server finalizes its schema explicitly; an unfinalized schema serializes with `unfinalized: true` instead of throwing. Fixed a race in which a query subscribing while `start()` was still reading the stored delivery watermarks saved 0 over them and left the offline status `data-incomplete` after a reload (`SyncEngine.watermarksPending`). New: the `journal:delete-blocked` event and `HeldNodeInfo.oldestWrittenAt`. CI runs the offline smoke test on the React, Vue and Svelte sync templates.

- 6470e48: A delivery batch is applied on the device in one storage transaction (beta.15 workstream C3).

  The operations of a server delivery batch, the quarantine rows of the ones the device cannot apply, and the delivery watermark advance now commit together, instead of one transaction per operation followed by a separate watermark write. A crash leaves either the whole batch with its watermark or none of it, and the server re-sends it. Each operation and retraction runs in its own savepoint, so one that fails is undone alone and quarantined exactly as before; retractions keep their stream position (#54). Live queries, `operation:applied`, merge traces and `sync:*` apply events are published only after the commit, coalesced, and never for a rolled-back attempt. Each step's write statements go to the SQLite worker in `batch` requests.

  A batch of more than 500 operations (the server's default is 100) is applied in chunks of at most 500, one transaction each, so no transaction holds the database for long (live queries, local writes and other tabs wait behind it). Only the last chunk advances the watermark; a crash between chunks leaves the earlier chunks applied under the old watermark, and the re-sent batch finds them as duplicates (the per-operation path's guarantee).

  Nothing about what is applied changes. A batch that cannot be fully applied (a retriable failure, a failed retraction) is rolled back as a whole and applied operation by operation, which stops the watermark at the batch's base as before. Batches that carry an access narrowing, or retract a record with unsent local writes, also keep the per-operation path (their bookkeeping is written outside the store's transaction). A batch re-sent after it fell back, or that holds the operation blocking the stream, goes straight to the per-operation path instead of trying the transaction again.

  The optimistic check of cross-record constraints (unique, capacity, referential) after a remote operation runs right after that operation, inside the batch's transaction (it sees the batch's writes so far), so each `constraint:violated` report describes the operation it names, exactly as when operations are applied one by one; the reports are emitted after the commit. A failing check stalls the operation, as before.

  First sync of 20,000 operations on native SQLite (the `bench:first-sync` fixture): see `docs/benchmarks/baseline.md`. In the browser the gain is larger: one OPFS commit per batch of 100 instead of 100.

  New APIs, all optional for custom implementations: `Store.applyRemoteBatch(fn)` (`RemoteApplyBatch`, `ProvisionalSideEffect` types), `SyncStore.applyDeliveryBatch` and `storageIdentity`, `SyncStatePersistence.storageIdentity`, and the `SyncStoreBatch` type. A sync store and sync-state persistence written for earlier releases keep the per-operation path.

- 95f5a26: `useMutation` reports writes the sync server refuses. In React, Vue and Svelte, `useMutation(fn, { onRejected })` and a `rejected` state (`{ code, message, collection, recordId, operationId, operationIds, reverted, args }`) tell the component that made a write when the server permanently refuses it, even hours later after an offline period, so an app can show "this change was undone, and why" without listening to sync events. One `mutate()` call is one write: every operation it committed, including a delete's cascades and a whole `app.transaction()`; it is reported once. `reverted` is false only for the refusals the device keeps locally (`OUT_OF_UPLINK_SCOPE`, `NODE_ID_MISMATCH`, `SEQUENCE_CONFLICT`). Retriable rejections are not reported. A hook reports nothing after it unmounts, and tracks at most 500 unsynced writes; the app-level `sync:operation-rejected` event and `app.sync.getRejectedOperations()` still report every refusal. Tracking needs `<KoraProvider app={app}>`. Svelte's mutation also gains `subscribeRejected(fn)`.

  Two new sync events support it: `sync:operations-acknowledged` (`operationIds` the server stored) and `sync:operations-rewritten` (`reason`, `idMapping`: unsent operations re-authored under new ids by a clock rebase, a node-id rotation or a sequence renumbering).

- ea9f219: `app.offline.status()` and `app.offline.subscribe()` report whether a reload with no network would open the app with its data, and `useOfflineReady()` (React, Vue, Svelte `createOfflineReadyStore`) renders it. `data.state` is `complete` only on a durable completion mark, written in the same transaction as the delivery watermark of a fully applied final batch, cleared before a batch that narrows the view or removes records and by every watermark reset, and held back by a delivery-unit key while a unit that spans several transactions is open: a delivery that crashed or stalled mid-way is never `complete` after a reload. On the IndexedDB fallback a mark counts once a persisted snapshot holds it. Readiness changes reach other tabs through the new `kora-offline-meta-changed` bus message. The shell, files and sign-in components report `none`, zeros and `unknown` until their steps land, so no app reads `ready` yet. `offline` joins the reserved app property names.
- ab20522: `app.offline.keep(query, { files })` keeps data on the device on purpose: it returns a handle (`status`, `subscribe`, `whenComplete`) and `app.offline.release`, `hold` (reference counted, for components) and `list` complete the API. Pins are stored in the device database, widen the sync query views so `data.state` is judged over them, are limited to 64 (`OFFLINE_PIN_LIMIT`) and refuse `limit`, `offset` and `include`. Holds of a closed or killed tab are pruned by the other tabs. With `files: true` one elected tab fetches the referenced blobs in the background, verified by SHA-256, and reports `quota`, `unavailable`, `integrity` or `error` failures; persistent storage is requested in the background. `useOfflineKeep` is available in `@korajs/react`, `@korajs/vue` and `@korajs/svelte` (and `korajs/*`). Blob stores gain a `durable` flag.
- ab5e75b: Accepting a new version never loses a write on screen, and apps share one honest sync summary.

  - The offline shell's update (`koraServiceWorker()`) waits until no write is still committing before the new version takes over and the page reloads. It dispatches `kora:update-waiting` meanwhile. Before, tapping "Reload" during a sale's commit could lose the sale. The store exposes the count it waits on: `store.pendingWriteCount()` and `store.whenWritesSettled()`, published to the page as `__KORA_WRITES__`.
  - `summarizeSyncStatus()` (`@korajs/sync`, `korajs`) and `useSyncSummary()` (`@korajs/react`) summarize a sync status for an indicator: tone, title, one honest line of detail, pending writes, and `downloading` while the first download runs. Four Kora apps had each written their own version.

### Patch Changes

- 15c563b: Presence works between pages again. Every page numbered its awareness client from 1, so two pages announced the same id. Each dropped the other's presence as its own echo, and one page leaving cleared the other's presence for everyone.

  - **Client:** each page now picks a random 31-bit id.
  - **Server:** the relay keeps every connected client under an id no other client uses. Older clients that still announce 1 are covered too.

- a5c61ff: Retractions apply in stream order within a delivery batch. A client applied every retraction of
  a batch before the batch's operations, so a record that entered the device's view and left it
  again within one batch (inserted, then moved out of scope) was retracted before its insert and
  then materialized: the device kept a record outside its view. This affects access-rule
  collections and `scopeExit: 'retract'`.

  - Each retraction now carries `afterOperations`, its position among the batch's operations, and
    the client applies operations and retractions in that order. The client declares this with
    `orderedRetractions` in its handshake.
  - For a client that does not declare it, the server cuts the delivery batch (and splits a relay)
    before a retraction whose record has an earlier operation in it, so older clients converge
    too.
  - A retraction without a position (from an older server) still applies before the operations.
  - A retracted record's visibility follows delivery order. Delivery batches carry each
    operation's delivery sequence and each retraction's; whichever is later, the record's latest
    delivered operation or its latest retraction, decides. A quarantined insert (undecryptable,
    no schema transform yet, a far-future timestamp) replayed after its record's retraction stays
    hidden, a duplicate re-delivery of an earlier operation does not show it, and any operation
    delivered after the retraction shows it again (`@korajs/store`, `@korajs/sync`).
  - An insert onto an existing record (an explicit-id server write) now enters and leaves a
    device's view like an update: it gets a scope entry, or a retraction. Before, a record moved
    out of scope by such an insert was never retracted.
  - For a client without the delivery watermark, a relay that retracts a record is sent only
    after every earlier relay carrying an operation of that record is acknowledged. A client that
    stops acknowledging is disconnected; its relays go to the bounded per-instance re-relay
    buffer.

  Devices that already kept such a record are not repaired by re-scoping: the access narrowing,
  a rules change and the `scopeExit: 'retract'` handshake narrowing all judge the record by the
  values the device holds, which are its last in-scope values. Replaying the delivery stream from
  watermark 0 against an upgraded server repairs them. The new
  `KoraSyncServer.forceFullResync({ userId })` (or `{ nodeId }`) does that for already-shipped
  watermark clients (1.0.0-beta.5 and later): their next handshake restarts delivery from 0, and live
  sessions reconnect at once. It completes per delivery view, so a device with several scopes or
  query-subset views restarts each one when it next streams under it. It needs a store that
  implements `requestFullResync`, `getFullResyncState` and `completeFullResync` (all built-in stores
  do); a custom store missing any of them is refused with `FULL_RESYNC_UNSUPPORTED`.

- 714ebd2: Blob pulls no longer hang on a lost message. A blob chunk request was sent only while the sync engine was `streaming`, so a pull started while the initial sync was still arriving (when its rows are already visible) was silently dropped; it then waited 30 s and failed with a plain `Error`, and neither a lost answer nor a reconnect led to a retry.

  - Blob chunk messages go out as soon as the handshake is accepted (`syncing` or `streaming`); servers since 1.0.0-beta.13 already accept them then. `BlobChunkChannel.send` returns whether the message was sent, and `onReady(handler)` runs after each accepted handshake.
  - `createRemoteChunkProvider` re-sends an unanswered request under the same request id after 5 s, then a wait doubling to 30 s (20% jitter), re-sends every pending request when the connection is ready again, and fails only after 2 minutes without any answer (`deadlineMs`; `timeoutMs` is a deprecated alias). Failures reject with `BlobTransferError` (a `KoraError`: `BLOB_CHUNK_TIMEOUT`, `BLOB_CHUNK_UNAVAILABLE`, `BLOB_CHUNK_CANCELLED`, with `hash`, `attempts` (requests actually sent: tries made offline are not counted), `lastReason`); `receiveBlob` and `fetchBlobManifest` report a chunk nobody holds as `BLOB_CHUNK_UNAVAILABLE`. The provider takes an injectable `clock` and `random`, and `close()` cancels pending requests and clears their timers (called on `app.close()`).
  - New events `blob:request-retried`, `blob:request-failed` and `blob:handler-error`, recorded by DevTools. A blob channel handler that throws no longer stops the other handlers (or the message from reaching the chunk provider); its error is emitted as `blob:handler-error`, or logged when the engine has no emitter.
  - The sync server's blob relay always answers a connected requester: "not held" once every peer it asked said not held or left, and when a request expires (counted from its first arrival, so client re-sends do not extend it, on a timer rather than when the next request arrives); `throttled` (with `retryAfterMs`) over the per-session pending cap, when bytes are ready but the session may not receive them, and for a request id pending for another session. Counters are kept per answer kind (`BlobChunkRelay.getStats()`: each delivered answer once under its kind, a request whose requester left once under `requesterGone`), and the pending-cap and duplicate-id cases are logged.

  No wire or protocol change: every answer is a `blob-chunk-response` of a shape servers already send (`throttled` since 1.0.0-beta.13, whose clients retry on it). An older client against a new server gets an answer instead of silence (a beta.12 client reads `throttled` as "not held", as it already does for the request budget); a new client against an older server recovers through its retries.

- d988dda: A delivery batch is now decrypted and its operation content ids verified up front, before its storage transaction opens, in bounded concurrent groups so the digests overlap. Every operation is still verified, exactly once (a batch that falls back to operation-by-operation application is not verified again); a forged id is quarantined with the same code and events as before, and the order of application is unchanged. Roughly halves the engine's per-operation cost of applying a large batch.
- 19cd5d9: Applying a delivery batch on the device costs about 1 storage round trip per operation instead of about 18 (13 reads, 5 writes). The sync engine announces the chunk's operations (`SyncStoreBatch.prefetch`, optional) and the store reads what they need once, in a few queries: which are already logged or compacted, who holds their sequence numbers, each record's fold state, base, snapshot, provisional effects, retraction marker and row. Each operation then folds from what the batch knows, which its own earlier writes keep current, so operations of one batch that touch the same record see each other. The prior operations of merge traces are read together before the commit, and a step's `SAVEPOINT`, statements and `RELEASE` travel in one request. Records the cache cannot answer for (a retraction marker, a base or snapshot, a shared node id, a taken sequence number, a record the batch changed by another route) take the per-operation path exactly as before. The batch is still one storage transaction with its quarantine rows and watermark, one savepoint per operation, and the same fold results and events after the commit. In Chromium on OPFS, first sync of a 20,000-operation school went from about 6.4 minutes to about 2.3 minutes (about 2.7x; the rest is OPFS journal I/O, see `docs/design/fast-first-sync.md`).
- 1b3be4a: Devices report their own sync health to servers that record it, and operator insights show it. A device sends a `device-status` message (counts and a failure code only: delivery blocked, operations set aside, writes waiting to upload or held, local storage degraded) once per session and whenever one changes, only to a server that advertises `acceptsDeviceStatus`. The SQLite and Postgres stores record it (`recordDeviceHealth`, optional for custom stores), and `/__kora/insights` adds `stored.devices.health` (devices seen this week) and `stored.operations.quarantined` (rows the log-integrity scan set aside). Older devices and servers are unaffected. The insights endpoint is now documented in the production server guide.
- 9fb66f0: A handshake's query views (`syncQueries`) can no longer stall the server.
  - **Server validation:** the server now refuses a malformed list (`INVALID_SYNC_QUERIES`) and more entries than `maxSyncQueries` (new option, default 1000; `SYNC_QUERIES_LIMIT`) before working on it.
  - **Faster deduplication:** deduplicating and comparing views no longer compares every pair. 5,000 views take milliseconds instead of seconds, and 20,000 used to block the server for about 70 s. The results are identical.
  - **Client cap:** the client stays under the limit on its own: past 500 views it widens the busiest collections to the whole collection, which covers every view and syncs more, never less.
- 31be80a: Queueing writes made offline no longer re-sorts the whole outbound queue for each one. 10,000 writes used to take about 14 seconds of main-thread time; now it takes milliseconds. A new operation is appended when that is exactly where a causal sort would put it: it comes after the last queued operation in timestamp order, and nothing queued depends on it. That is always the case for a fresh local write. Otherwise the queue is fully re-sorted as before, so the upload order is unchanged.
- 6834e78: The outbound queue's append shortcut (added in this release) now compares a new operation with the latest timestamp in the queue, not with its last entry. In a rare arrival order, the shortcut could place an operation after one that a full causal sort puts after it. The order stayed causal, but it wasn't the queue's canonical order.
- 4d43690: Other people's presence is cleared when the sync session ends, through a closed or failed connection, and a change fires. It used to stay shown for as long as the device was offline. Your own presence stays, and when you reconnect the server's catch-up shows the others again.
- f17a513: The client keeps the query views in its handshake under the cap even when more than 500 collections each have one view. Collapsing a single-view collection to the whole collection used to save nothing, so the server could still refuse the handshake. Collections over the cap are now left unrestricted, which syncs them whole.
- bc38faa: Mounting many live queries is much faster. Registering or removing a live query used to recompute the whole sync view several times, so 1,500 views took about 12.6 s on the main thread. Registrations made in a burst, such as a list mounting a query per row across one render's microtasks, now switch the view once, on the next timer turn. The active views and signature are memoized, and the dedupe sort computes each key once. 1,500 views mount and unmount in a few milliseconds. Any read of the view, and stopping the engine, settles a pending switch first.
- dd19dda: Read-through first visits are faster on slow links. The first screen's reads now go out from the first paint, without waiting for the answers code to download, which saves a round trip. A navigation's read that is still waiting for its answer now holds back the store's storage downloads for at most a second, instead of sharing the link with them. `@korajs/sync/read` also exports the `ReadRequest` type.
- f03e493: Remove sync protocol 1 (Kora 1.0.0-beta.12 and earlier). A server now refuses such a client at the handshake, before authentication, with the non-retriable `PROTOCOL_VERSION_UNSUPPORTED` and logs `session.protocol_refused`. Update those apps before upgrading the server. Operations those versions wrote keep their version-1 ids and stay valid: an updated device can still upload them, and any id the server cannot verify is refused with `INVALID_OPERATION_ID`.

  Removed with it: `PROTOCOL_V1_DEPRECATED`, the `sync:protocol-deprecated` and `sync:unverified-legacy-operation` events, the `unverifiedLegacyOperations`, `legacyProtocolSessions` and `lastLegacyProtocolSessionAt` metrics, the `kora_legacy_protocol_sessions_total` and `kora_last_legacy_protocol_session_timestamp_seconds` gauges, and the protocol line in `kora status`.

- c893d28: Staged replication (first-visit parity S3). A device's first sync of a view (delivery base 0, at least `bulkReplication.minOperations` = 2000 server operations, more than one batch) is applied into a scratch replica (`SyncStore.beginBulkReplication`) through the same one-transaction batch path as before (decrypt, verify, transforms, quarantine, chained watermark), and merged into the live database once with the final batch. The live delivery watermark and completion mark are written by the merge, so a crash, reload, stop, view switch or failed merge leaves the live database where it was and the next session replicates again from its watermark; nothing is dropped. A batch that narrows the view, retracts records or fails to apply in the replica merges the clean staged prefix (watermark of the prefix included) and the rest of the stream is applied directly on the same connection; a view change, stop, revocation or server rollback drops the replica and restores the live watermark. Events from the replica are buffered and replayed to the live listeners only after the merge commits. New `SyncConfig.bulkReplication` (`false` turns it off), the `BulkReplication` types, and the events `sync:staging-started`, `sync:staging-merged` and `sync:staging-discarded`.

  Review round 2: delivery events (`sync:received`, `sync:acknowledged`, `sync:apply-failed`, `sync:apply-blocked`) are held while a replica is active and published after the live commit; `replayQuarantine()` runs after a merge that carried quarantined rows; `stop()` cancels and awaits an in-flight merge; revocation, auth failure and a principal change drop the replica; `bulkReplication` accepts `{ minOperations, maxOperations, maxBytes }` and a scope above 150000 operations or a replica above 256 MiB falls back to direct apply.

  Review round 3: a replica dropped (stop, reconnect, subset, credential, rollback) while a batch awaits no longer advances the watermark, the view cache or the acknowledgment; `stop()` during replica open closes the replica; the cap `maxOperations` (default now 150000) also applies when the server announces no frontier; a transient merge failure retries staging once; held `sync:received` events are bounded (`heldEvents` on `sync:staging-merged`).

  Review round 4: every delivery batch carries the position it was received at (session, view, user, replica, watermark) and is dropped, unapplied and unacknowledged, when that position moved while it was verified, applied into the replica or while the replica opened; `HoldingEmitter` release is sliced; a merge cancelled by a closing store no longer disables staging; a clock skew measured after the replica opened reaches the replica clock (`BulkReplication.setClockReferenceOffset`).

  Review round 5: the delivery position (watermark, per-view cache, access-rules key, acknowledgment) has one writer, `commitDeliveryProgress`, which re-validates where the batch was received (session, connection, view, user, replica, drop counter, access-rules key) synchronously before it writes. The apply transaction and the replica merge write through it, so a scope change, a dropped query subset, a principal change or a full resync that lands mid-apply or after a merge writes, acknowledges and keys nothing for the batch it interrupted. A source-reading test fails when any other method writes the position.

  Review round 6: a batch received before the delivery position moved no longer hides records (access narrowing, retractions, the unit key) on the per-operation path; a durable watermark or access-rules key write that lands on a moved position (a full resync, another user) is put back to what the engine holds; a discarded replica is a stale batch, not a failed transaction.

  Review round 7: a delivery batch whose position moved can no longer hide a record that has unsent local writes or reject those writes (the retraction path re-checks the position synchronously before it hides, and `SyncStore.deferScopeRetraction` / `applyCollectionNarrowing` take an `isCurrent` check and persist nothing for a position that moved); the delivery watermark, per-view cache and access-rules key are private state of `DeliveryPosition`; the durable put-back of round 6 is removed (a full resync is serialized with batch handling, and a test pins it); events announced by a replica after its held ones were discarded are discarded with the dropped batch.

  Review round 8: a hide that waited for the database can no longer reject unsent writes after the position moved (`SyncStore.applyScopeRetraction` takes `isCurrent`, asks it first inside its own transaction and returns whether it hid; narrowing and deferral are one transaction each that asks first and before commit; the per-operation path and the store's two write transactions ask it too, and a stale write rolls back as `STALE_STORE_WRITE`); `SyncStore.applyCollectionNarrowing` and `recheckAccessNarrowing` take the delivery view, and a list a narrowing kept is judged only under that view; a staged merge asks the same check inside its own transactions and writes nothing for a position that moved; a merge that finds its store closed is cancelled, not a `STAGING_MERGE_FAILED`; `SyncEngine.onActivity` reports the traffic of held delivery events so a long staged stream does not read as an offline connection (`korajs` feeds it to the connection monitor). The source-reading test now reads binding patterns with literal keys, dynamic code and imports, the gate semantics (a result that is ignored, a branch that does not leave, awaits between the gate and the call), unlisted mutators, member mutation and every use of the persisted position's key.

- 54075f1: A session the server ends with `SCOPE_CHANGED` (the access grant changed, "Reconnect to receive the new scope") now reconnects without growing the failure backoff. Since staged replication a delivery batch that was still applying when that error arrived counts for nothing and is redelivered after the reconnect, so a backoff of 8 to 16 s turned a change of access (a link expiring or being extended) into a wait of that long on a busy device. Found upgrading koradocs to the 20261107 canary.
- b378fb9: Shared browsers: each account gets a device id, and so a sync node, of its own. beta.12 gave every
  account on a browser the same device id, so with `store.namespaceByAuthUser` two users' databases
  authored under one node; later servers refused every account but the device's first
  (`DEVICE_OWNERSHIP_CONFLICT`). The persistent device identity now holds one device id per account
  that signed in on the device (and one unused id), storing nothing about the accounts; every
  sign-in, sign-up and OAuth callback offers them all (`deviceCandidates`) and the auth server picks
  the one registered to the account, else an unregistered one (sign-up checks before creating the
  account; an MFA sign-in registers it only after the second factor; when every candidate is refused
  the browser replaces its unused id and retries once). A namespaced database whose pinned node moved retires the previous node, asks the server
  by id which of its own writes it stores (`probeOperationIds` / `operationProbe` in the handshake),
  and re-authors the rest under its own node (`sync:operations-rewritten`, reason `node-rotation`;
  `sync:local-node` action `retired-repaired`), never an operation it received under that node, and
  not while a tab still has the node open. The device's registered owner keeps the old node, and the
  server hands it over as before.
  A node known only from outbound-queue entries (beta.12 queued writes a tab received from the
  user's other device) is asked about by id too: what the server stores is settled
  (`queue-settled`) instead of being reported as held unassigned writes.
- 0b4fc32: A first visit's staged replication hands the main thread back every few milliseconds instead of applying a 100-operation batch as one task, and the post-merge event replay runs in smaller slices. On a throttled CPU (4x) this halves the number of main-thread stalls over 50 ms and the blocking time while the app prepares offline; the data written and its order are unchanged.
- a9726dc: A staged first sync now merges a log that holds legacy sequence conflicts (operations from beta.12 and earlier that share a node and sequence number). Each conflict row is copied or replayed with its record, exactly as the direct path stores it, so such a device no longer discards the staged download and fetches everything again. A staged log with conflict rows from a local repair still refuses the merge, and the server still refuses new sequence conflicts.
- 166c2a5: Closing the app while sync is still starting no longer produces an unhandled `StoreNotOpenError`. `app.close()` destroys the sync engine and then closes the store, so a `connect()` already in flight could fail on a read of the closed store. A start cancelled by `stop()` or `destroy()` now settles quietly, while any other failure still rejects.
- fdbdec2: A failed access narrowing no longer stalls sync silently. Before, when the store could not apply the server's narrowing for a collection, the engine swallowed the error: delivery stopped at that batch with no event, log or status. Now it reports the failure the way a blocked operation is reported. It emits `sync:apply-blocked` on the first failure and `sync:apply-retrying` when it repeats, sets `getStatus().blockedFailure`, logs the cause and updates device status. The code is `ACCESS_NARROWING_FAILED` when the store threw, or `ACCESS_NARROWING_UNSUPPORTED` when the store has no `applyCollectionNarrowing`. Once the narrowing applies, it emits `sync:apply-recovered`.
- fe4d3cb: A stopped or disconnected sync engine no longer keeps its diagnostics interval running (it emitted `sync:diagnostics` every 5 s forever after the first connection). A Node process that used a sync engine can now exit after `stop()`.

  Messages still queued when a sync session ends no longer act on the next session: a stale handshake response, batch or acknowledgment is dropped, an error from a session that a new connection attempt replaced no longer ends or suspends that attempt, and a scope narrowing started by an ended session stops before hiding further rows (`applyScopeNarrowing` takes an optional `shouldContinue`).

- 49643a5: `summarizeSyncStatus()` / `useSyncSummary()` report `downloading` only for a device's first download. The engine resets its catch-up counters every session, so the catch-up after a reconnect or restart also read as "Downloading", and an app that held its first-run screens on it blocked a till with its data already present. `SyncStatusInfo.initialSync.first` (new) says whether this session's catch-up started with nothing from the server.
- 1c9dbe0: Smaller critical-path JavaScript for a web app (first-visit parity, K3): Kora's share of the `react-tailwind-sync` template's entry bundle drops from 277.2 KB to 242.1 KB gzip (970.9 KB to 840.8 KB raw), with no behavior or wire-format change.

  - DevTools (`@korajs/devtools`, Preact, htm) loads with a dynamic `import()` only when `devtools` is on. Events emitted before it loads are held and replayed into the instrumenter in order (`Instrumenter.replay`, `SimpleEventEmitter.onAny`).
  - protobufjs is an explicit opt-in. `ProtobufMessageSerializer` and `NegotiatedMessageSerializer` keep their `@korajs/sync` exports and are also available from the new `@korajs/sync/protobuf`; `@korajs/sync` is now `sideEffects: false` so they are dropped from a bundle that does not use them. The sync engine's default serializer is `JsonMessageSerializer`; `HttpLongPollingTransport` still defaults to the negotiated serializer (JSON unless told otherwise), loaded on connect.

- 68cbb70: Version gate, stage 2: the app API. `createApp({ build })` names the deployment (otherwise the build id the `@korajs/cli/vite` plugins inject, read from `globalThis.__KORA_BUILD__` or `<meta name="kora-build">`; never the package version). In a browser, createApp creates the database's version gate and:

  - announces supersession with `app:build-superseded` (`{ currentBuild, newerBuild, preventDefault() }`) before any write is refused, then shows "A new version of this app is available. Reload to continue." with a Reload button, unless a listener called `preventDefault()`, the app set `store.onBuildSuperseded`, `store.buildPrompt` is false, or the app handles the offline shell's `kora:update-available` event (reused for this prompt);
  - shows "Your latest changes are not saved yet. Retry, or Export them." with Retry and Export (a JSON download of the in-memory database) while a failed IndexedDB barrier holds retirement, naming the reason when it is known (`QUOTA_EXCEEDED`: storage is full; `STORAGE_UNAVAILABLE`: no storage worker left), and waiting / other-tab messages in a tab whose gate is closed; from the moment retirement starts, `app.close()` saves every admitted write first and is refused (`PersistenceError`, `context.code: 'UNSAVED_WRITES'`) before anything is torn down when that fails;
  - stops sync as a retirement step: the engine is destroyed (a permanent fence: an auth reconnect or a `connect()` already in flight never opens a session or touches persisted sync state), and retirement waits (bounded) for those attempts before releasing the tab lock; inbound operations refused meanwhile stall without a `sync:apply-blocked` report. Every sync API that connects or changes persisted sync state (`connect`, `reconnect`, `retryNow`, `setQuerySubsets`, `clearRejectedOperations`, `assignHeld`, `discardHeld`) then refuses with `BuildSupersededError`; `app.sync.connect()` and `reconnect()` then refuse with `BuildSupersededError`, and no automatic reconnect starts. Queued operations stay in the outbound queue and the new build uploads them;
  - refuses blob writes (`app.blobs.put`, `delete`, `pull`, `gc`, and `put` / `delete` on `app.blobs.store`) like every other write.

  New: `app.reloadForNewBuild()` (emits `app:before-build-reload` synchronously; under the offline shell it checks for (within 10 s) and activates the newer build's waiting service worker, `KORA_SW_SKIP_WAITING`, and reloads on `controllerchange`; it never reloads under the worker that served the page's own build: when no newer worker is ready (offline, a failed update) it resolves false and the prompt offers Try again; otherwise a plain reload), `store.onBuildSuperseded`, `store.buildPrompt`, `store.allowUncoordinatedTabs`, exports `BuildSupersededError`, `StorageFormatAheadError`, `TabCoordinationUnavailableError`. `BUILD_SUPERSEDED` is a local refusal: it is a mutation's `error`, never its server `rejected` state. A storage format or schema ahead, a superseded tab and missing Web Locks are never answered with an in-memory database. On plain HTTP (not HTTPS, not localhost) the gate is off, as before it, with one console warning. A failed initialization whose cleanup close is refused with `UNSAVED_WRITES` keeps the gate (the retirement releases it once the writes are saved).

- 2786e9f: Live queries that mount while the app is still loading its stored sync positions are now cheap too. A burst of them is checked once to decide whether to reconnect, instead of rebuilding the whole view after every one: 1,500 rows took about 1.4 s and now take about 4 ms.
- b54271b: Vue and Svelte get the two React APIs they were missing:

  - **`useSyncSummary()`.** The sync status summarized for an indicator (`tone`, `title`, `detail`). In Vue it's a computed ref. In Svelte it's a readable store, as `createSyncSummaryStore()` or `useSyncSummary()`.
  - **`createKoraHooks<typeof app>()`.** Typed collection names, accessors and rows from your app's schema.

  `summarizeSyncStatus` is now also exported from `@korajs/sync/lite`, so an indicator can render at first paint. `korajs/vue` and `korajs/svelte` re-export the new APIs.

- Updated dependencies [24f5531]
- Updated dependencies [6c72c04]
- Updated dependencies [6fd998a]
- Updated dependencies [946dd42]
- Updated dependencies [8667762]
- Updated dependencies [003d7bf]
- Updated dependencies [0b461fa]
- Updated dependencies [8411be3]
- Updated dependencies [714ebd2]
- Updated dependencies [ba4eaa7]
- Updated dependencies [180923d]
- Updated dependencies [b8f9e6f]
- Updated dependencies [d8fbc4e]
- Updated dependencies [ae1e0a9]
- Updated dependencies [ebf38cd]
- Updated dependencies [9afd6a0]
- Updated dependencies [d45441e]
- Updated dependencies [4d5f2a2]
- Updated dependencies [82c9f65]
- Updated dependencies [95f5a26]
- Updated dependencies [dec63c6]
- Updated dependencies [ea9f219]
- Updated dependencies [941c67e]
- Updated dependencies [ab20522]
- Updated dependencies [2b9b8b5]
- Updated dependencies [89cb4c4]
- Updated dependencies [5b80d54]
- Updated dependencies [fef8dc8]
- Updated dependencies [f51b43c]
- Updated dependencies [7775735]
- Updated dependencies [f03e493]
- Updated dependencies [c893d28]
- Updated dependencies [0b461fa]
- Updated dependencies [b378fb9]
- Updated dependencies [22f5d75]
- Updated dependencies [a9726dc]
- Updated dependencies [1c9dbe0]
- Updated dependencies [0388bd7]
- Updated dependencies [68cbb70]
- Updated dependencies [df7a430]
- Updated dependencies [b7f964a]
- Updated dependencies [6a38edf]
- Updated dependencies [d93d324]
  - @korajs/core@1.0.0-beta.15

## 1.0.0-beta.14

### Patch Changes

- afe97c6: A beta.12 database whose user signed up and wrote without reloading the page no longer strands
  those writes after the upgrade. beta.12 authored them under the random node the store opened with
  before anyone signed in; once `createKoraAuthSync` pinned the store to the device id, that node
  was never registered, so its queued writes stayed in the queue, neither uploaded nor reported.
  `Store.open` now registers the node id a pinned `nodeId` replaced and the authors of queued
  operations: the writes are held as `unassigned` (`status.heldNodes`) until the app assigns them.
  When the server then refuses the assigned node (beta.12 history with no recorded owner), the
  writes it never stored are re-authored under a fresh node of the user's
  (`Store.reauthorLocalNode`) and upload; what it stored is not repeated.
- 8b7de83: Make the `$in` scope predicate limit configurable (F17): `maxScopePredicateValues` (default 100)
  in the sync server options. Large grants got cheaper: membership in a normalized `$in` list of 32
  or more values is a set lookup instead of a scan, the canonical order no longer uses
  locale-aware comparison, and session revalidation compares already-normalized grants without
  normalizing them again. `pnpm --filter @korajs/server bench:scope-in` measures handshake,
  revalidation and delivery cost for 100, 1,000 and 5,000 values on SQLite and Postgres.
- a1e5765: A `NODE_ID_CLAIMED` refusal now says whether another user owns the node
  (`nodeOwnership: 'other-principal'`) or it only has history with no recorded owner
  (`'unowned'`). A store with a pinned node id (the `createKoraAuthSync` device id) cannot move to
  a fresh node, so after `'other-principal'` it refuses local writes (`NODE_OWNED_BY_ANOTHER_USER`)
  instead of storing them under a node whose writes could only upload as its owner; the server
  accepting the node again lifts it. An `'unowned'` refusal (a beta.12 node awaiting handover or a
  bind) keeps writes on.
- Updated dependencies [99cedc4]
- Updated dependencies [4ec1bc5]
- Updated dependencies [267fa9f]
  - @korajs/core@1.0.0-beta.14
  - @korajs/merge@1.0.0-beta.14

## 1.0.0-beta.13

### Major Changes

- **Breaking.** Sync protocol v2 (verifiable operation ids, encryption envelope v2, sequence
  reservation, server-authored metadata). JSON is the wire format; protobuf is an explicit opt-in
  on both ends and `DynamicProtobufSerializer` is removed.
- Gap-free server-to-client delivery with a durable watermark; unappliable operations are
  quarantined and replayed (`sync:apply-blocked`, `sync:apply-failed`, `sync:apply-recovered`).
- An operation counts as synced only when the server acknowledged it; nothing is uploaded before
  it is durable on the device (`localDurability: 'degraded'` after repeated barrier failures).
- Writes are bound to the signed-in principal (held writes, `sync:local-node`); cloned databases
  and servers restored from older backups recover automatically; refused writes are undone on
  their author (`sync:operation-rejected`, `OUT_OF_UPLINK_SCOPE`).
- End-to-end encryption uses a per-user keyring (authenticated, forward-only key records; recovery
  keys anchored to their ring); ciphertext is bound to its operation.
- Tokens are no longer sent in the WebSocket URL (`tokenInUrl` to opt in); HTTP long-poll sessions
  carry `x-kora-session`; client-side scope filtering is removed (the server is the scope
  authority).
- Security fixes are described in the [security advisory](https://github.com/ehoneahobed/kora/blob/main/docs/releases/security-advisory-beta13.md).

See the [1.0.0-beta.13 release notes](https://github.com/ehoneahobed/kora/blob/main/docs/releases/v1.0.0-beta.13.md) and the [upgrade guide](https://github.com/ehoneahobed/kora/blob/main/docs/guide/upgrading-to-beta13.md) (servers first, then clients).

## 1.0.0-beta.12

### Minor Changes

- Add directional scope negotiation, scope retractions, and pending-write quarantine.
- Persist permanent uplink scope violations in rejected-operation storage without retrying them,
  and use configurable bounded exponential backoff for genuinely transient operation rejections.

## 1.0.0-beta.11

### Minor Changes

- Add auth readiness gating, canonical and configurable query subsets with safe
  contained-view watermark reuse, detailed sync phases/completeness, and active
  blocking apply-failure lifecycle state.

## 1.0.0-beta.9

### Patch Changes

- b657130: Harden the framework paths surfaced by production-style E2E usage.

  - Fix generated app templates so auth routes proxy correctly, dev database writes do not trigger Vite full reloads, and cross-origin isolation can be configured for embedded media.
  - Keep React auth subscriptions stable through StrictMode remounts, and keep `useQuery` from transiently reporting an empty result while a replacement query subscription is still settling.
  - Add query-store snapshot readiness so adapters can distinguish "not emitted yet" from an authoritative empty result.
  - Serialize `json`, `object`, and `blob` fields during server materialization, and fail loudly instead of acknowledging an operation whose persistence failed.
  - Serialize sync start/stop transitions and retry pending outbound operations when an auth/session transition leaves the connection idle.
  - Register broad and unsupported-only live queries as collection-wide sync subsets, so mixed narrow and `where({})` subscriptions cannot starve admin-style broad views.
  - Invalidate a client's delivery watermark when the server resolves a different authoritative scope than the client requested, forcing a scoped backfill instead of skipping operations hidden under the old view.
  - Treat retryable per-operation rejections as unacknowledged on the client, and have the server acknowledge only through the last safely processed operation. Stale-scope pushes now remain queued for rescope/retry instead of being silently dropped.
  - Make delivery-stream retransmission stale-aware so slow or large server-to-client batches are not re-sent on every retry tick while the original ack is still in flight.
  - Add a serialized `sync.reconnect()` control and use it for auth-driven scope refreshes and query-subset reconnects, avoiding app-level disconnect/connect races during permission changes.
  - Load local `.env` files in `kora dev` and generated sync servers before auth/server setup, so first-run auth configuration mounts consistently whether the app is started by the CLI or the server is run directly.
  - Update generated template docs to use `/kora-sync` WebSocket endpoints for `VITE_SYNC_URL`, avoiding noisy root-path WebSocket retries from copied defaults.
  - Pin `create-kora-app` template dependencies to the exact Kora prerelease when the CLI itself is a prerelease, avoiding accidental stable-range resolution or split beta installs.
  - Improve JSON schema validation errors by reporting the exact invalid nested path, including `undefined`, non-finite numbers, and circular objects.
  - Fix IndexedDB fallback persistence so logical dumps are durable when binary SQLite export is unavailable, stale binary snapshots cannot shadow newer dumps, and dump-only databases restore correctly.
  - Allow production server COEP policy configuration and document route access to the owned Kora data plane.

- Updated dependencies [b657130]
  - @korajs/core@1.0.0-beta.9
  - @korajs/merge@1.0.0-beta.9

## 1.0.0-beta.5

### Minor Changes

- Add a gap-free server-to-client delivery watermark, so no operation the server holds is
  ever lost on its way to a client, even across drops, reconnects, restarts, and scoped
  sync.

  Previously the server drove server-to-client sync from the version vector. Under a lossy
  transport this could strand an operation permanently: if a relayed operation was dropped
  while a later operation from the same node was delivered, the client's version vector
  advanced past the gap, and version-vector delta on the next connection never re-sent the
  missing one. The paginated initial-sync resume cursor had the mirror problem: a retriable
  apply failure let the cursor advance past the failed operation, skipping it on resume.

  The server now assigns every stored operation a monotonic delivery sequence in commit
  order and drives each client's stream from a durable, per-client delivery watermark. On
  Postgres the sequence is assigned from a counter row locked inside the append
  transaction, so delivery order equals visibility order and a `> watermark` scan can never
  skip an operation that later becomes visible below the cursor, even across concurrent
  server instances. Each server-to-client batch chains `base -> max` delivery sequences;
  the client applies a batch only when its watermark equals the base and advances the
  watermark only when every operation applied, so a dropped or failed batch stalls the
  watermark and is recovered contiguously rather than skipped. The watermark advances live
  during streaming and is persisted on the client, so a reconnect resends only what was
  genuinely missed. Because a causal dependency is always committed (and thus sequenced)
  before its dependent, delivery order respects causal order and needs no reordering.

  The watermark also advances live during streaming (a client's watermark tracks the
  server frontier while connected, so a reconnect resends only the true delta), a client's
  own operations are not echoed back to it during streaming (they are still included in a
  full resync so a client that lost its local store recovers its own history), and a client
  whose persisted watermark is ahead of the server's frontier (the server restored an older
  backup) resets to a full resync instead of stalling above a frontier that no longer
  exists.

  All wire fields are optional and additive: an old client omits its watermark and gets the
  version-vector delta unchanged, and a new client against an old server keeps its version
  vector, so both still converge. The version vector remains authoritative for the
  client-to-server direction and for local deduplication. On Postgres the schema setup and
  delivery-sequence backfill run under an advisory-locked transaction, so simultaneous
  cold start of multiple server replicas against a fresh database is safe.

  Correctness characteristics worth knowing when adopting:

  - The delivery watermark is tracked per view (a stable signature of the active scope plus
    query subscriptions), so changing the scope or registering a new query subscription
    back-fills that view at most once and returning to a previously-synced view resumes from
    its own watermark instead of re-scanning it. A widened scope can expose operations below
    the current watermark, so the first visit to a view scans from zero; any back-fill is
    deduplicated, so operations already applied under another view are re-received but not
    re-applied.
  - Per-view watermarks are retained under a bounded, least-recently-used cap (default and
    live views are never evicted), so a client that churns through many distinct views (for
    example a search that registers a fresh subscription per keystroke) cannot accumulate an
    unbounded number of persisted watermark rows. Eviction is a storage tradeoff only, never
    a correctness one: an evicted cold view simply back-fills from zero (deduplicated) the
    next time it is visited.
  - An inbound operation that cannot be applied (for example a scope that includes a child
    record but excludes its parent) surfaces as a visible, recoverable sync stall rather
    than being silently skipped: the watermark holds and the operation is re-fetched until
    it applies. This upholds the no-silent-loss guarantee.
  - A dropped or unacknowledged streaming batch is recovered by re-sending from the client's
    last acknowledged position, so recovery does not depend on a bounded retransmit buffer.
  - Backup export preserves delivery (commit) order, so restoring a backup keeps causal
    order and a resumed client never receives a dependent before its dependency.

- Server-side adjudication of untrusted client operations before they become
  authoritative. This is what lets Kora serve public and multi-tenant offline apps
  where the client cannot be trusted (anonymous form submissions, one tenant that
  must not write another's data).

  Pass `validateOperation` in the server's `syncOptions` (or to `KoraSyncServer`).
  It runs at sync ingestion, after HLC ordering and the built-in guards, and before
  materialization, returning `accept`, `reject`, or `ignore`. On `reject` the
  operation never enters the authoritative log, so no other replica ever sees it,
  and a structured rejection travels back to the submitter tied to the operation id.
  The validator receives an `auth` context (null for anonymous connections) and the
  trusted `kora` data-plane, so it can read current state and author a derived
  server operation — for example promoting a validated anonymous submission into an
  owner-visible collection.

  On the client, a rejected operation is diverted out of the pending outbound queue
  into a durable rejected store (`_kora_sync_rejected`, survives a page refresh)
  rather than being retried forever or lost on the batch ack, and a
  `sync:operation-rejected` event fires. `app.sync.getRejectedOperations()` and
  `app.sync.clearRejectedOperations()` let the app surface failed submissions and
  reconcile (roll back the optimistic write or resubmit). Convergence holds: the
  authoritative state is defined purely by accepted operations, so every synced
  device agrees without the rejected op, and the submitter is told rather than
  diverging silently. See the new "Server-side operation validation" guide.

### Patch Changes

- Add a deterministic targeted-drop hook to `ChaosTransport` (`ChaosConfig.dropPredicate`).
  When it returns true for a message and direction, that message is dropped
  unconditionally, independent of `dropRate`. This lets convergence tests reproduce an
  exact fault (for example dropping one specific operation to force a version-vector
  gap) instead of relying on probabilistic drops, keeping such tests deterministic per
  AGENTS.md's no-timing-dependent-tests rule.
- Fix multi-tenant scoped sync dropping any update that does not restate the scope
  field, which silently diverged tenants across devices.

  Scope visibility was judged from an operation's own `data`/`previousData` only. A
  partial update that changed a non-scope field (toggling `completed`, an atomic
  increment, a cascade side-effect) or a delete carried no scope field, so it was
  treated as out of scope and never relayed, delta-synced, or (when the client
  configured a scope) pushed. Two devices of the same tenant would then disagree.

  Visibility now backfills the scope (and query-subset) fields from the record's
  materialized state when the operation itself does not carry them, on both the server
  relay/delta path and the client push path. The record read includes soft-deleted
  rows so a relayed delete is judged against the record's actual scope, and an
  operation that reassigns the scope field is judged by its new value (the record
  leaving one tenant and entering another). Genuinely out-of-scope operations are still
  hidden, preserving tenant isolation.

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/core@1.0.0-beta.5
  - @korajs/merge@1.0.0-beta.5

## 1.0.0-beta.0

### Minor Changes

- Transfer blob bytes over the live sync connection. Blob fields already synced their content-addressed `BlobRef` through the operation log; now the referenced bytes move out of band over the same WebSocket, so a blob inserted on one device becomes downloadable on another with no second connection and no server-side blob storage required.

  - `@korajs/sync` adds two ephemeral `SyncMessage` variants (`blob-chunk-request` / `blob-chunk-response`) and a `BlobChunkChannel` side channel on the `SyncEngine` (`getBlobChunkChannel()`), mirroring the richtext doc channel. Unlike ephemeral presence messages, blob chunks carry durable user data, so they are fully represented on the protobuf wire (not JSON-only) and round-trip byte-for-byte, with a `hasBytes` flag distinguishing a held chunk from "not held".
  - `@korajs/server` routes chunks between peers with a new `BlobChunkRelay`. By default the server is a pure relay: it forwards a chunk request to peer sessions and routes the first peer's answer back to the requester by `requestId`, never storing or inspecting blob bytes. A new optional `resolveBlobChunk(hash)` server config lets central-store deployments answer chunk requests directly from their own storage, falling back to peer relay on a miss.
  - `korajs` adds `createSyncEngineChunkPort(syncEngine)`, which binds `@korajs/store`'s transport-agnostic `ChunkMessagePort` to the live sync connection, plus re-exports the blob toolkit (`createRemoteChunkProvider`, `receiveBlob`, `prepareBlobForSend`, `MemoryBlobStore`, `createBlobRef`, and related types) so an app can pull and serve blob bytes with `app.getSyncEngine()`.
  - `@korajs/test` devices gain a blob store and `stageBlob` / `pullBlob` / `getBlobBytes` helpers, backing an end-to-end two-device test: a multi-chunk blob authored on device A transfers to device B over the real server relay, resumes fetching only missing chunks after a partial transfer, and verifies integrity against the manifest hash.

  Security note: possessing a chunk hash is itself the capability to request it. Hashes are learned only from `BlobRef`s inside records a peer already received through its scope-filtered sync, and SHA-256 preimage resistance makes guessing one infeasible, so the relay needs no separate blob ACL.

- Keep blobs available after the authoring device goes offline. A self-hosted server can now persist blob bytes centrally, and clients upload the bytes behind their `blob` fields automatically as records sync — so a blob authored on one device is retrievable by others even once the author disconnects.

  - `@korajs/server` gains an optional `persistBlobChunk(hash, bytes)` config. When set, the server advertises central blob storage at handshake, verifies every uploaded chunk against its content hash before storing, and serves stored blobs through the same relay used for peer transfer (`resolveBlobChunk`). With no persistence configured the server stays a pure peer relay, unchanged.
  - `@korajs/store` adds `toServerBlobCallbacks(store)` (and `createMemoryServerBlobStore()`), which adapt any `ContentAddressedBlobStore` — for example a `FilesystemBlobStore` — into the server's read/persist callbacks, so a server can back central blob storage with a durable store without `@korajs/server` depending on `@korajs/store`.
  - `@korajs/sync` adds a `blob-chunk-push` message (client → server upload) and a `blobStorageEnabled` handshake-response flag, both fully represented on the JSON and protobuf wire. `SyncEngine` exposes `isBlobStorageEnabled()` and `uploadBlobChunk()`.
  - `korajs`: when the connected server advertises blob storage, the app automatically uploads a blob's manifest and chunks as its operation is sent — including on reconnect for blobs authored offline — deduplicated per session. No developer wiring.

  Proven end to end: a blob authored on device A auto-uploads to the server as its record syncs, device A disconnects entirely, and device B still pulls the bytes from the server using only the reference from the synced record.

- Clock integrity: protection against wrong device clocks at every layer.

  - HLC now validates remote timestamps BEFORE adopting them (`RemoteClockDriftError`),
    so a far-future timestamp can no longer poison a replica's clock.
  - Local timestamp generation never throws and never blocks writes: drift is
    reported through callbacks and `sync:clock-skew` events instead.
  - The sync handshake now carries `serverTime`; clients measure their own skew,
    pause sync with a new `clock-error` status when the device clock is more than
    60s fast (local writes keep queuing), and warn via events when it is very slow.
  - `SyncStatusInfo` gains `clockSkewMs`; the store's HLC receives the measured
    offset so remote validation works even on devices with wrong clocks.
  - Scaffolded templates render a plain-language banner telling end users how to
    fix their device clock. See the new Clock Integrity guide.
  - Automatic timestamp rebase: after the clock is corrected, the next handshake
    clears the clock block on its own and re-stamps queued never-acknowledged
    operations (new content-addressed ids, causal deps remapped, original order
    preserved) so sync resumes immediately instead of waiting for real time to
    catch up. A new `sync:clock-rebase` event reports `rebasedCount` and
    `maxSkewMs`. Safe because unacknowledged operations are private to the
    device — like rewriting unpushed git commits.
  - Bounded logical counter with carry: the HLC logical counter is capped at
    99,999 (`MAX_LOGICAL`, exported from `@korajs/core`) so serialized timestamps
    always sort lexicographically identically to `HybridLogicalClock.compare`.
    Overflow carries into wallTime (+1ms, counter resets) in `now()`, `receive()`,
    and `advanceTo()`; malformed timestamps (non-integer/negative fields, logical
    past the cap) are rejected with `InvalidTimestampError`
    (`INVALID_TIMESTAMP_FIELDS`) before any clock state changes, both at the
    replica and at server ingest.
  - Canonical binary encoding in op payloads: richtext `Uint8Array`/`ArrayBuffer`
    values are normalized to a tagged `{ $koraBytes: base64 }` form in
    `op.data`/`op.previousData` at operation creation, BEFORE content hashing, so
    the hash input, persisted JSON, and wire payload are the identical value and
    operation ids survive persistence round-trips. Plain-string richtext values
    are untouched (existing operation ids are unaffected); apply paths decode the
    tagged form (and tolerate the pre-fix numeric-key shape from dev databases)
    back to bytes.

### Patch Changes

- Package export hygiene and auth secret-handling hardening.

  - Every published package now exposes `./package.json` in its `exports` map. Previously `require.resolve('@korajs/core/package.json')` (and the same for every other package) failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, which breaks tooling that reads a package's manifest or version at runtime.
  - `createKoraAuthServer` now warns loudly when it falls back to an ephemeral random JWT secret outside production, so a deployment that never set `NODE_ENV=production` no longer silently regenerates its signing key on every restart (which invalidates all existing tokens) without any signal.
  - `KORA_AUTH_SECRET` set to an empty or whitespace-only string is now treated as unset rather than as an invalid secret, so it triggers the intended dev fallback / production guard instead of crashing `TokenManager` with a "secret too short" error.

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/core@1.0.0-beta.0
  - @korajs/merge@1.0.0-beta.0

## 0.6.1

### Patch Changes

- 5d2afa8: Fix React StrictMode breaking useMutation, useSyncStatus, and useRichText.

  StrictMode's simulated unmount permanently destroyed the useMemo-cached
  controller, so every mutation in a freshly scaffolded app silently failed
  ("Mutation controller is destroyed") and the sync badge stayed stuck on
  "Offline". Controllers are now managed by a StrictMode-safe lifecycle
  helper (useController) that recreates them on remount.

  Also fix `korajs` failing to load in plain Node.js ESM: import
  `protobufjs/minimal.js` with an explicit extension (protobufjs has no
  exports map, so the extensionless subpath only resolves in bundlers).

## 0.6.0

### Minor Changes

- Public beta 0.6.0: Vue 3 and Svelte 5 bindings with shared QueryStore, sync-status controller, and richtext controller; `@korajs/core/bindings` shared types; `@korajs/auth` org hooks and providers for React/Vue/Svelte; presence/collaboration hooks; CLI scaffolds; `korajs/vue` and `korajs/svelte` meta-package re-exports; Svelte component precompile and KoraProvider context bridge fix.

### Patch Changes

- Updated dependencies
  - @korajs/core@0.6.0
  - @korajs/merge@0.6.0

## 0.5.0

### Minor Changes

- b909e5a: v0.5 internal beta: structured apply results and sync apply-failure events, audit trace export, benchmark gates in CI, release-gate script, and E2E fixture hardening (SQLite worker + local multi-tab Playwright project).

### Patch Changes

- Updated dependencies [b909e5a]
  - @korajs/core@0.5.0
  - @korajs/merge@0.5.0

## 0.4.0

### Minor Changes

- ff155cd: Add framework enhancements and 9 completeness features

  **Phase 1-5 features:**

  - `op.increment()`, `op.decrement()`, `op.max()`, `op.min()`, `op.append()`, `op.remove()` — atomic field operations
  - `t.number().merge('counter')`, `.merge('max')`, `.merge('min')`, `t.array().merge('append-only')`, `.merge('server-authoritative')` — schema-level merge strategies
  - `app.transaction()` and `app.mutation()` — atomic multi-collection operations
  - `app.sequences.next()`, `.current()`, `.reset()` — offline-safe formatted sequences
  - `buildScopeMap()` — sync scope computation from schema
  - `migrate()` / `MigrationBuilder` — programmatic schema migration builder
  - `@korajs/test` — testing harness with `createTestNetwork()`, `TestDevice`, `expectConverged()`

  **Framework completeness features:**

  - E2E sync encryption (AES-256-GCM, PBKDF2 key derivation)
  - Bloom filter subscription optimization for high-volume reactive queries
  - Referential integrity enforcement during merge (cascade, set-null, restrict)
  - Sync diagnostics and metrics (bandwidth estimation, RTT tracking, percentiles)
  - Migration rollbacks with auto-generated inverse steps
  - Sync scope filtering for operation-level access control
  - State machine constraints on enum fields with `.transitions()` API
  - Awareness/presence protocol with `usePresence()` and `useCollaborators()` React hooks
  - Protobuf code generation from schema definitions

  **Fixes:**

  - Resolved all biome lint errors across the entire codebase

### Patch Changes

- Updated dependencies [ff155cd]
  - @korajs/core@0.4.0
  - @korajs/merge@0.4.0

## 0.3.1

### Patch Changes

- fix(server): use BIGINT for PostgreSQL timestamp columns to prevent overflow

  - **server**: Fixed critical bug where PostgreSQL `INTEGER` columns overflowed for millisecond timestamps (wall_time, received_at, last_seen_at). Now uses `BIGINT`.
  - **server**: Added `/health` endpoint to production server.
  - **auth**: Added `UserStore` interface with `createSqliteUserStore` and `createPostgresUserStore` factory functions.
  - **core**: Added `sync:auth-failed` event for detecting stale auth tokens.
  - **sync**: Sync engine now emits `sync:auth-failed` when the server rejects authentication.
  - **cli**: Added AWS ECS Fargate and Lightsail Container deploy adapters.
  - **cli**: Docker builds now use `--platform linux/amd64` for Apple Silicon compatibility.
  - **cli**: Lightsail adapter forwards `DATABASE_URL`, `AUTH_SECRET`, `PUBLIC_URL` environment variables to containers.
  - **cli**: Fixed trailing slash in Lightsail URLs causing double-slash in sync endpoint.

- Updated dependencies
  - @korajs/core@0.3.1
  - @korajs/merge@0.3.1

## 0.3.0

### Patch Changes

- 6a05e88: Performance: Replace O(n²) topological sort with binary heap in @korajs/core (19x faster sync for large operation sets).

  New: @korajs/auth package with sessions, TOTP MFA, organizations, RBAC, passkeys, encrypted tokens, and E2E operation encryption (912 tests).

  New: Full Preact-based DevTools UI panel with sync timeline, conflict inspector, operation log, and network status.

  Docs: Comprehensive documentation refinement — added API references for merge, sync, auth, and devtools; added authentication guide; expanded sync configuration guide; updated all package descriptions.

- Updated dependencies [6a05e88]
  - @korajs/core@0.3.0
  - @korajs/merge@0.3.0

## 0.1.2

### Patch Changes

- Fix template path resolution in create-kora-app and add package READMEs
- Updated dependencies
  - @korajs/core@0.1.2
  - @korajs/merge@0.1.2

## 0.1.0

### Minor Changes

- Initial release

### Patch Changes

- Updated dependencies
  - @korajs/merge@0.1.0
  - @korajs/core@0.1.0
