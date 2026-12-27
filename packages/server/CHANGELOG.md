# @korajs/server

## 1.0.0-beta.16

### Minor Changes

- db74fb6: Until a client's handshake is accepted, a WebSocket message may be at most `maxHandshakeBytes` (new in `syncOptions`, 1 MiB by default, never above `maxMessageBytes`); before, it was `maxMessageBytes` (32 MiB). A larger one closes the connection with 1009 before it is held whole or parsed, and logs `session.handshake_too_large`. Accepted clients keep the full `maxMessageBytes`.

  A handshake carries about 46 bytes for every device that ever wrote to the data the client holds, plus its scope and live query views: ten thousand devices take about 550 KiB. If your app has more than about 15,000 devices writing to one shared data set, raise it.

  A custom `ServerTransport` may implement the new optional `handshakeAccepted()`.

- dc280c0: History epochs: a sync server can name the history its database holds (`syncOptions.historyEpoch`), with a new value whenever the database is replaced by an older backup. A device that last synced under another value receives everything again from the start, whatever its delivery position and anchor say, and sends back every operation of its own that the replacement lost, before it uploads its unsent writes. Until it confirms the new epoch its uploads are refused (`REBASE_REQUIRED`). What the server refuses is listed in `app.sync.getRejectedOperations()`, and `sync:history-rebase` reports what was sent back and what could not be. Compaction pauses until the recovery is done.

  With `acceptResuppliedHistory: { until }`, devices also send back, until that time, lost operations they had received from others, so the writes of devices that never return are recovered. It is off by default because nothing proves who wrote a returned operation; the server takes only what it was offered and lacks, and nothing numbered implausibly far above what the author had sent (`HISTORY_NOT_ACCEPTED`, `IMPLAUSIBLE_SEQUENCE`). Devices from before this release still send back all of their own. A custom server store needs `reserveNodeForAuthor`, `getAuthorThrough` and `advanceAuthorThrough` for it.

  Without a `historyEpoch`, and between older clients and servers, nothing changes.

- be35b21: `operationalAuth: { mode: 'disabled' }` gives a production server no operational endpoint at all. Every path under `/__kora` (dashboard, status, events, metrics, insights, backups) answers `404` before any token is looked at, for every method, spelling and WebSocket upgrade, and the host's `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN` and `KORA_INSIGHTS_TOKEN` are not read. Use it when nobody outside the app, the hosting platform included, may read its data in bulk. A token or `allowPublic` beside it throws `InvalidServerConfigError`, so it cannot be half on. `/health` stays.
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

- db74fb6: `responseHeaders` adds headers to every HTTP answer of `createProductionServer`, and of each entry of `createSharedServer`: static files, the app shell, routes and errors. Names and values are checked when the server is created, and the headers the server itself depends on (content, caching, cookies, CORS, COOP and COEP) are refused. A header one of your routes sets wins on that route, for framing whichever of the two framing headers it uses; a route's own policy that says nothing about framing keeps the server's framing rule.

  **Behavior change: pages can no longer be framed by other origins by default.** Every HTTP answer now carries `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`. If another site shows your app in an `<iframe>` (an embedded form or widget, a portal, a website builder's or online editor's preview), name it:

  ```ts
  createProductionServer({
    store,
    responseHeaders: {
      "Content-Security-Policy":
        "frame-ancestors 'self' https://partner.example",
    },
  });
  ```

  or allow every site with `responseHeaders: { 'X-Frame-Options': null }`. Apps opened directly, installed apps, native shells that load the page as their top document, and frames on your own origin are not affected. A proxy in front that already sends either header will send it twice: browsers apply both policies.

- 38a67fe: A server whose clock ran ahead and was put right no longer stops its devices. It goes on accepting timestamps up to the newest one its log already holds, and announces that in the handshake (`acceptsTimestampsThrough`); devices go on at once instead of waiting until real time catches up. Custom `ServerStore`s can offer `getNewestTimestamp()` for this.

  `INVALID_TIMESTAMP` is retriable. A server clock that stepped back while it checked a change used to refuse that change for good. The device now keeps it, reconnects, measures its clock again and corrects the change.

- 6ae036c: `createSharedServer` hosts several independent runtimes in one process, behind one port, each with its own store, auth provider, routes and connections, chosen by an exact match on the request's one `Host` header. Unknown, malformed, repeated, IP and punycode hosts all get one identical `421`; forwarding headers are ignored; WebSocket upgrades follow the same rule. `/health` and the readiness path answer only on the platform hosts and on hosts nobody claimed, and say nothing about the entries. The operational endpoints do not exist on it.

  One runtime can be drained (new work refused with a `503` and your code, work under way finished, sockets closed with a retriable error, a bounded wait), closed and opened again while the others serve. A failure inside one, its database going away included, stays inside it. A close, or a stop or second drain with a shorter limit, cuts a running drain short.

  `KoraSyncServer.drain({ timeoutMs })` does the same for a sync server you host yourself, before `stop()`; an optional `signal` ends its wait early. Log entries have an optional `runtime` field.

### Patch Changes

- db74fb6: The in-memory sign-in limiter uses a bounded amount of memory. Keys are forgotten once their window has passed, and at most 50,000 accounts and, separately, 50,000 client addresses are tracked one by one (a new third argument of `InMemoryRateLimiter`). Beyond that, the address seen longest ago makes room, while new accounts share a fixed set of budgets, so no account that still counts is dropped. An IPv6 address counts as its /64 on sign-in, sign-up and password routes. A custom `RateLimiter` sees address keys as `<action>:ip:<address>`, sign-up included (`signup:ip:...`, before the bare address). Sign-in refuses an email over 254 characters with `400` before counting it (sign-up already did).

  The in-memory stores of OAuth sign-ins under way, device challenges and email send counts drop what has expired as new entries arrive.

- db74fb6: A write received while the database cannot be read is no longer lost. A failed read of the stored record or operation was taken as "not there", so a scoped device's change could be refused for good (`SCOPE_VIOLATION`). The session now ends with a retriable error and the device sends the change again; a scoped write through `kora.apply` in a route throws instead of answering with a refusal. A download interrupted the same way is tried again by the server, with a growing wait, so a device that was already up to date is no longer left waiting for its end (and holding its own uploads) until something else changes. A file reference that depends on a manifest of the writer's own data that cannot be read is sent again too, and the server logs that manifest's hash (`blob.manifest_unreadable`); files of other users never hold it up. A client without a delivery stream is asked to reconnect when a change could not be relayed to it. A delivery that keeps failing is logged as an error. A device whose message the server failed to handle is told only that, with a retriable error; the reason, and what caused it, are in the server's log (`session.message_failed`).
- 6ae036c: A failed store or auth call with a long error message no longer stops the server. The session was closed with that message as the WebSocket close reason, which may hold 123 bytes: `ws` threw on a longer one (a Postgres error quotes its whole query), the rejection was handled by nobody, and Node ended the process. The reason is now cut to fit. A session revalidation pass that fails as a whole is logged instead of being an unhandled rejection.
- 0888720: Opening a new Postgres store no longer hangs or fails when two instances do it at once (a deploy where the old and new versions overlap), or with a pool of two connections. The delivery stream's composite indexes were built with `CREATE INDEX CONCURRENTLY` on the store's own pool while `setSchema` ran. Such a build waits for every transaction that was open when it started, the setup transaction included, while setup waited for the connection the build was using: with two connections neither ever finished. Between two instances, Postgres could also abort one side as a deadlock. A new database now gets these indexes with its tables, in the same locked transaction. On an existing database the concurrent build starts only after the schema is set up, and a repeated `setSchema` interrupts a build still running and starts it over afterwards, so it never waits for one.
- 7bbb7e9: The PostgreSQL driver moves from postgres.js 3.4.x to 4.x (`postgres` peer range `^4.3.0`; new apps from `create-kora-app` and `kora deploy` get `^4.3.0`). postgres.js 3.4.8 to 3.4.11 crash the process when PostgreSQL ends a connection in the middle of a transaction: an uncaught `TypeError: Cannot read properties of null (reading 'write')` (from `nextWrite` in the driver's `connection.js`) escapes every handler, and every transaction waiting on that client hangs forever. Ended connections are routine: `pg_terminate_backend`, a password change retiring old logins, a managed database's maintenance or failover. 4.x rejects those calls with the server's error and the pool reconnects. Regression tests end the connections of the Postgres server store and of `PostgresUserStore` while a call is held inside its transaction (a row lock, no timers) and other calls run beside it and check that nothing escapes and nothing hangs; they fail on 3.4.8 and 3.4.11.

  `postgres` is a peer dependency: an app gets the fix only once its own `postgres` dependency is `^4.3.0` (`pnpm add postgres@^4.3.0`). postgres.js 4 is an ES module (`require('postgres')` returns the module, its function is `.default`) and needs Node.js 18 or later; Kora's own Postgres stores and drizzle-orm 0.45's postgres-js adapter work with it unchanged. Read postgres.js's [4.0 upgrade notes](https://github.com/porsager/postgres/releases/tag/v4.0.0) for code of your own that uses the client directly: `sql.array()` is removed, the server now types untyped parameters (`infer: false`), and a statement after its transaction has ended rejects.

  `kora doctor --db` and its migration dry run load `postgres` with `import()` instead of `require`, so they read an app's postgres.js 4 on every supported Node.js (`require` of an ES module needs Node.js 20.19 or 22.12).

- 383f1b0: A deploy that changes a merge rule while an instance on the old rules still runs no longer keeps a delete from a device with a scoped view. The old instance could rebuild the summary that decides who gets a delete by its own rules and mark it as up to date. A summary now counts only when it was built by the rules the record was folded with, and an instance leaves the collections a newer one re-planned to that one. Applies to the SQLite and PostgreSQL stores.

  Every running instance needs this version for that. An instance on an earlier version can still mark summaries from its old rules as up to date, and they stay that way. So deploy this version once without changing a merge rule, or stop the old instances first; after that, merge rules can change in a rolling deploy.

- 1451557: A server restored from a backup no longer reuses operation sequence numbers it handed out after that backup. The server's instance id (the last part of its `kora:server:<deploymentId>:<instanceId>` node id) used to live in the database (SQLite kept `1`, Postgres a counter), so a restored database gave the restarted server an id it had already used, and it counted that node's sequences up again from the restored version vector. Devices and peers that held the lost operations refused the new ones with `SequenceConflictError`. Every start now draws a fresh random instance id that is never stored, on SQLite and Postgres. A full (replace) `importBackup` on a running Postgres server also keeps counting past the numbers it already issued, instead of counting again from the backup's version vector. Operations authored under earlier ids stay authoritative (every `kora:server:` id is). If you configure `instanceId` yourself, change it whenever you restore the database from a backup.
- 96a48e4: When handling a sync message fails with an error that isn't Kora's own, such as a database error, the device is told only that the server failed. The same holds when `validateOperation` throws. It used to receive the raw message in both cases, which could hold SQL and its values. The full error is still in the server's log.
- Updated dependencies [db74fb6]
- Updated dependencies [38a67fe]
- Updated dependencies [8c39318]
- Updated dependencies [edd824c]
- Updated dependencies [6d70cc9]
- Updated dependencies [dc280c0]
- Updated dependencies [9bf61f5]
- Updated dependencies [df73be3]
- Updated dependencies [76f009a]
- Updated dependencies [735afa3]
- Updated dependencies [3786ea9]
- Updated dependencies [38a67fe]
- Updated dependencies [6128f47]
- Updated dependencies [8c39318]
- Updated dependencies [8c39318]
  - @korajs/core@1.0.0-beta.16
  - @korajs/store@1.0.0-beta.16
  - @korajs/sync@1.0.0-beta.16
  - @korajs/merge@1.0.0-beta.16

## 1.0.0-beta.15

### Minor Changes

- 24f5531: Scope grants may be disjunctive: a collection scope is a conjunction of field predicates or `{ $or: [conjunction, ...] }` (up to 8 branches), so "my own records OR records in spaces I belong to" is one grant. Every decision (delivery, live relay, scope snapshots, uploads, reference checks, route queries, presence partition keys, the client's upload pre-check and local scope narrowing) goes through one matcher in `@korajs/core`, which fails closed on any malformed scope. Equivalent grants normalize to one canonical form; a handshake can only narrow each branch. First step of the beta.15 access rules.

  Clients now declare `supportsScopeDisjunction` at handshake. A server refuses a client that does not (Kora beta.14 and earlier) with `CLIENT_TOO_OLD` when its resolved grant contains a disjunction, because an older client would read `$or` as a field name and treat every record as outside its scope. Grants without `$or` are unaffected.

  A grant whose field predicate is an object other than exactly `{ $in: [...] }` (for example `{ $in: [...], $ne: ... }` or `{ $ne: ... }`) is now refused at handshake (`SCOPE_PREDICATE_LIMIT`) instead of being normalized to its `$in` part.

  With a disjunctive upload grant, a write must keep the record in every branch it matched before: a team member cannot move a shared record out of the team into their own branch (moving between branches is a server write). A `null` or non-object collection grant now denies that collection instead of being read as `{}`, and grant normalization keeps `0`, `-0`, `NaN` and `±Infinity` distinct.

- 4ddcff5: Server stores keep a membership index for access rules: one interval per membership, opened and closed at the delivery sequence of the operation that changed it, inside that operation's write transaction (memory, SQLite and Postgres, including Postgres conditional applies). Memberships come from the schema's memberships collection and from the owners of group records (`access.groups`), who are members for as long as they own the record, deleted or not. The index is reconciled from each record's current state, never from deltas, and the whole index is reconciled after a schema change, a transform re-fold and a backup restore: intervals that still hold keep their join sequence, memberships of a newly indexed collection count as held from the start, anything else changes at the current sequence. During a rolling deploy, writes made by an instance still on the previous rules are reconciled when an instance with the new rules starts. `getMembershipIntervals(userId)` reads it. Access rules are still not enforced by the sync server.
- 6fd998a: Experimental: the sync server can enforce access rules (`experimentalAccessRules: true` on the server, `{ accessRulesEnforced: true }` on `store.setSchema`). Uploads to access collections are decided by the rules against the writer's memberships read inside the store's write transaction, so a revoke refuses the next write at once; cascades and rich-text updates follow the same rules. A client insert onto an existing group id is refused (`GROUP_EXISTS`), stamped fields must be present and equal to the writer (`STAMP_REQUIRED`, `STAMP_MISMATCH`), and the memberships collection is server-written (`SERVER_OWNED`). A session's read grant over access collections is compiled from its memberships at handshake (a user always reads their own membership rows); it does not yet follow membership changes until the client reconnects. `server.access.grant`, `revoke`, `transfer` and `sweepExpired` change memberships with logged server writes, and a sweeper ends expired memberships (`accessSweepIntervalMs`). Clients that cannot follow access rules are refused with `CLIENT_TOO_OLD`.
- 946dd42: With `experimentalAccessRules`, the download stream follows membership changes. When a session's stream reaches a change to the user's memberships, it re-reads them and sends what changed as one re-scope unit at that delivery sequence, starting a batch: a narrowing (the grant now in force per access collection, new `accessNarrowing` batch field) that the client applies to the records it holds, judged on its own values and keeping records with unsent writes, then scope entries (current values) for records the user may now read, filtered by the client's query view. Narrowing on the client removes records that moved or were deleted while the user was revoked, which the server cannot name. A group revoked and granted again, or a membership whose role changed in place since the client's watermark (tracked by a new `role_seq` index column, added to existing databases on open), is re-sent in full. History is gated by the open membership interval: a late joiner receives a group's current state, never the operations written before they joined, on a live session, a reconnect and a fresh device alike. What a reconnecting client holds is rebuilt from the membership intervals at its watermark, so a reconnect after changes made while offline resumes from the watermark. Access collections are reported to clients as unrestricted, so a client's view and its watermark stay the same across membership changes; the server alone enforces the grant. Records leaving an access collection's grant are always retracted. The delivery poll refreshes each session's memberships, so rich-text, presence and blob channels follow a change within one poll interval even when a client's stream is not progressing. `server.access.grant` no longer writes `expiresAt` when the memberships collection does not declare it.

  Rule types (`OwnerRule`, `MemberRule`, `OrRule`, ...) are exported from `@korajs/core` and `korajs`, so a schema module with declaration emit can export a schema that uses access rules.

  `@korajs/sync` applies a batch's `accessNarrowing` before its retractions and operations (`SyncStore.applyCollectionNarrowing`, implemented by `@korajs/store`); a failure stalls the delivery watermark so the batch is re-sent.

  A device keeps the key of the read rules it was last fully re-scoped under (`accessRulesKey`, sent at the handshake and carried by the batch that re-scopes it); a server running other read rules (a deploy, or another instance mid-rollout) narrows every access collection and sends everything it may read again, and a collection whose rules were dropped is re-sent under the session's own scope. Index reconciles, which write no operation, take a delivery sequence of their own, and the stream advances caught-up clients past it. When a client's own accepted write leaves an existing record outside what it may read (a write rule broader than the read rule), the server retracts that record from the client; records the client created stay. Records a narrowing kept for unsent writes are remembered on the device and removed once those writes are refused, unless the server sent them again meanwhile.

- 5a2e9df: Access rules: `createProductionServer` exposes the access API as `server.access` and to custom routes as `request.access`, so an "accept invitation" route can grant a membership; `AccessApi`, `GrantInput`, `GroupRef` and `AccessApiError` are exported from `@korajs/server`. New guide: Access Rules.
- 003d7bf: Capability grants: an auth provider can return `accessGrants` on a session's `AuthContext` (a share link, a signed URL), each a role in a group held without a membership. Under access rules every rule that admits members of the group admits the session, anonymous sessions included, for reads, writes, rich text, presence and blobs. Grants the schema cannot honor (not a group collection, an unknown role, a missing or deleted group, an expired grant) give nothing; `roleOf`, `server.access` and `@korajs/spaces` never see them; a change of grants ends the session at its next credential check and re-scopes the device in full. Membership rules (`member`, `memberOfKey`) now evaluate the memberships resolved for the principal even when it is anonymous (empty unless the server granted capabilities).
- 0b461fa: Field rules on insert: a field left at its schema default no longer needs the field rule's `create`. Before, a field rule that declared only `update` (`resolved: { update: member(...) }` on `resolved: t.boolean().default(false)`) refused every insert, because each device fills in the default and the missing `create` denied it. Now the collection's `create` rule judges a field that is unset or holds its default (the client did not choose it), and any other value still needs the field's `create`: a rule without one refuses it with an `ACCESS_DENIED` message that says so. A field without a default, and an `auto()` field, are still refused under a rule without `create`.

  The collection's `create` rule now applies to every insert. Before, it was skipped when every field of the collection had a field rule, so such a collection admitted inserts that leave fields unset with no rule consulted at all; a collection that relied on field rules alone to admit inserts now needs a `create` rule (leaving it out denies every client, as documented). `CollectionAccess` gains `fieldDefaults`.

  Security fix (atomic intents): access rules now judge exactly the value the fold stores. An insert's field value is `data[field]` (before, an insert carrying `atomicOps: { credits: { type: 'increment', value: 0 } }` beside `data: { credits: 1000000 }` was judged as 0, the default, and stored 1,000,000); a field carrying an atomic intent never takes the default or unset shortcut; and an update is judged on the record exactly as the fold stores it: each built-in store folds the write onto the record's stored fold state inside the write's critical section and hands the result to the authorizer (`ApplyRemoteOptions.previewResult`, `context.resulting`), because whether an intent composes is decided per field from that field's history. Before, a write could pass a `where()` or `custom()` rule or a field rule with values the fold never stored (also before this release); every field an update writes now counts as changed for the rules even when a newer write wins it. A custom store without `previewResult` has every combination of per-field outcomes judged and refuses more than 4 atomic intents per operation in access-ruled collections (`INVALID_ATOMIC_OP`). The server now refuses, with `INVALID_ATOMIC_OP`, an operation whose atomic intent has an unknown type (before, it was judged as an unset field) or an invalid operand (a non-finite number for `increment`, `max`, `min`; none for `append`, `remove`), names a field it does not write, sits on a delete, or disagrees with its data: `data[field]` must be the intent applied to `previousData[field]` (to an unset field on insert), as every Kora client and `kora.apply` write it.

- 8411be3: Access rules can require a real membership: `member(field, minRole, { grants: false })` and `memberOfKey(field, minRole, { grants: false })` hold only through a row of the memberships collection or ownership of the group record, never through a capability grant (`AuthContext.accessGrants`, such as a share link), whatever role the grant names. Evaluation, the compiled download scope and history gating all honor it, so a group reached only through a grant never enters such a rule's scope; a user holding both is judged on the membership's role. `defineSchema` refuses a non-boolean `grants` and leaves the default out of the resolved rule, so the read-rules key of existing schemas is unchanged (turning `grants` off changes it, and devices are re-scoped once). `MembershipView.roleOf` and `groupKeys` take an optional `{ grants: false }` for `custom()` checks; without it they count grants as before. On the server, grant-derived intervals now carry `source: 'grant'` (never stored, reconciled or reported by `roleOf`). `@korajs/spaces` declares `space_members` and `space_invitations` with `{ grants: false }`: a share-link holder receives the space's records, not its member list or its invitations (the read rules change, so each device of an app using the kit is re-scoped once after the upgrade).
- 34b477d: Access rules are no longer behind a flag: a schema that declares `access` is enforced by the sync server, and the built-in stores install it with no option. `experimentalAccessRules` (server) and `accessRulesEnforced` (`store.setSchema`) are deprecated and have no effect; the server option logs a warning. A store without a membership index (a custom store lacking `getMembershipIntervals` or `getAccessIndexState`) is refused for an access schema (`ACCESS_RULES_UNSUPPORTED_STORE`) instead of serving it unchecked, and a session for which the rules are not in force (it started before the schema declared them, or the store is rebuilding its membership index) is refused retriably (`ACCESS_RULES_CHANGED`) on every path (messages, relays, deliveries, Yjs, presence, blobs) and reconnects under them; a write it had in flight is not refused for good.

  A replace-mode backup restore (and any rebuild that opens memberships at sequence 0, such as a newly indexed group collection) now starts a new membership index generation, bound into the rules key the server announces, so every device is re-scoped in full at its next handshake. Before, a device that was away during a revoke kept the group's records after a restore, and a device granted while away could miss the records created before its watermark.

  `server.access.roleOf` and `tx.roleOf` return `proof`, the value to store as evidence that a role held (`since` repeats across restores). `@korajs/spaces` records it on invitations, so an invitation pending at an index rebuild stops working. Server stores may implement `isAccessIndexReady()` and `accessIndexGeneration()` (the built-in ones do): sessions are refused while any instance rebuilds the index (a schema install, a transform change or a restore; the rebuilds are counted, a failure part-way keeps access rules out of force until one succeeds, and `roleOf` throws a retriable `ACCESS_INDEX_NOT_READY` meanwhile), and sessions compiled before a rebuild are ended (at their next message, or by `server.revalidateAccessSessions()`, which runs on every delivery poll and after `/__kora/backup/import`).

- 28ec1ef: Shared links preview the page they point at. New `shellMeta` option on `createProductionServer` writes each URL's title, description and Open Graph tags into the app shell (values escaped; `null` or a throw serves the shell unchanged), with `applyShellMeta` and `metaExcerpt` exported. Link-preview crawlers and search engines asking for `*/*` now get the shell for extensionless app routes instead of a 404 (an app's own `fetch()` and paths under `/api/` and `/__kora` keep real 404s; `spaFallback: 'strict'` restores the beta.14 behavior). Custom routes may answer `html` or `raw` bytes as well as JSON.
- b91b0ee: Delivery visibility index (C2, first part). The server derives, for every collection, the fields an operation is filed under (`P(c)`): the scope and `sync` bindings, every field an access read rule names (recursively through `or` and `and`), the memberships collection's `userId` and `group`, and each group collection's `id` and owner field. A new `KoraSyncServer` option `deliveryPartitions: { [collection]: string[] }` adds fields for providers whose scopes the schema cannot show (a `TokenAuthProvider` scope is an arbitrary map). The plan's fingerprint is stored in `kora_server_meta` (`delivery_partition_fields`); the stores gain `setDeliveryPartitions` and `getDeliveryPartitionState`. The index only narrows what is read and never decides delivery: the session's filter stays the single authority.

  The index itself (C2.2): a `kora_delivery_partitions (partition_key, delivery_seq)` table (`WITHOUT ROWID` on SQLite, an in-memory sorted array per key on the memory store) and two composite indexes on `operations`, `idx_collection_delivery (collection, delivery_seq)` and `idx_node_delivery (node_id, delivery_seq)`. On Postgres they are built with `CREATE INDEX CONCURRENTLY` in the background after startup, and an index a crash left `INVALID` is dropped and built again. A changed partition plan, a new or dropped table resets the contiguous frontier (`delivery_partitions_through`) and the index is backfilled in the background in chunks of 5,000 operations, resumable and idempotent. Until the index is complete sessions keep reading through the global scan.

  Writes (C2.3): every apply path (`applyRemoteOperation`, the conditional apply, route apply and server-built transactions) files the operation's rows in `kora_delivery_partitions` in the same transaction as the operation and its scope snapshot, under the keys of its pre and post snapshots. An operation the index cannot place (no snapshot, an unknown post image, a snapshot gap) is filed under the collection's unknown key. The frontier advances by compare-and-set only on an instance running the stored plan, including for sequences reserved without an operation. Quarantining an unreadable operation and a replace-mode restore remove their rows.

  Reads (C2.4): `getOperationsAfterDeliveryIn(sources, after, limit)` on all three stores returns the operations filed under a set of partition keys, whole collections and nodes, merged in delivery order, with `complete` and `coveredThrough` (the frontier read before the query). Postgres probes each source with `LATERAL`; SQLite and the memory store merge per-source seeks. More than `MAX_DELIVERY_SOURCES` (256) sources, an index under another plan, or an invalid composite index answer `complete: false`. A scoped session without access rules or held writes now scans through the index and reads the tail above `coveredThrough` through the global scan; `filterDeliveryChunk` still judges every operation, so the result is identical to the global scan. A scope field outside the partition plan reads its collection whole and logs `delivery.partition_miss`.

- d6ec116: Devices now recover from a server restored underneath them by any means, including database-level restores Kora never sees (`pg_restore`, point-in-time recovery, a copied SQLite file, a disk snapshot). Each delivery batch carries a delivery anchor, the id of the newest operation at or below its max sequence; the device keeps it with its watermark and reports it at handshake. A server whose log holds another operation there was restored and then written past the device's position, so it resyncs the device from 0 instead of resuming above writes the device never received. Nothing to configure; devices and servers from before anchors behave as before. New optional `ServerStore.getDeliveryAnchor` (memory, SQLite and Postgres stores implement it) and `SyncStatePersistence.loadDeliveryAnchors` / `saveDeliveryAnchor`.
- ba4eaa7: Things apps had to work out for themselves now work out of the box, found by running Kora apps on Kora Cloud:

  - **File storage without code.** `createProductionServer` keeps the bytes behind `t.blob()` fields where the host says (`KORA_BLOB_STORE_URL`, or `KORA_BLOB_DIR`), and sweeps unused bytes daily. Set `blobStore` to choose a store in code, or `false` to keep none. An app that wires blob callbacks itself is unchanged.
  - **Unused-file sweeps never take a new upload.** `collectBlobGarbage` keeps unreferenced blobs written within the last day (`graceMs`), because a device uploads a blob before the record that points at it. This applies to stores that know write times: `FilesystemBlobStore` now does, and a re-upload refreshes it. `@korajs/store/blob-object` exports the server-side helpers (`toServerBlobCallbacks`, `collectBlobGarbage`).
  - **Settings declared in `.env.example`.** Tags in comments mark what production needs (`[required]`), credentials (`[secret]`) and local-only settings (`[development]`). `parseEnvExample` and `missingRequiredEnv` in `@korajs/core` read them, `kora doctor` reports them (`--production` fails on a missing required one), and templates ship a tagged file with the file-store settings.
  - **Testing access rules across users.** `new TestServer(schema, { auth: true })` and `new TestDevice({ user: 'alice', ... })` sign devices in, so access rules apply as in production, without assembling devices from internals.
  - **Quieter logs.** The Postgres auth stores no longer print "already exists, skipping" notices on every start.
  - **Generated `AGENTS.md`** covers file storage, settings, multi-user tests and deploying.

- b8f9e6f: Server read-through endpoint, `POST <syncPath>/read` (first-visit parity, stage S2). A device that has not replicated yet can ask the server for the current rows of a query: authenticated like a handshake, granted by the server (the request's `where` can only narrow the grant), respecting access rules and membership intervals, bounded by row, byte, candidate, request-size, rate and concurrency limits (`readThrough` option), and returning the delivery sequence the rows reflect (`frontier`, read after the rows). A read never returns more than the sync stream would deliver to the same session (enforced by a property test); a record with encrypted operations is never read through (it is left out and the result is `partial`); every truncation is explicit (`reason`, `includedStatus`), work per request is bounded (`maxWork`), cursors are signed (`cursorSecret`). `ServerStore` gains the optional `recordsWithEncryptedOperations`, and `queryCollection` the optional `columns` option. The query evaluator moved from `@korajs/store` to `@korajs/core/internal` so the server can share it; the store re-exports it unchanged. No client change.
- 622e628: `/health` on the sync server now reports `authRequired` (a boolean: an auth provider guards the sync handshake) and `protocolVersion` (the highest sync protocol the server speaks), and `getStatus()` carries both. They are additive and leak no secret. `kora doctor --production --url` uses them: `authRequired` lets its credential-free probe verify handshake authentication, and `protocolVersion` replaces the protocol it derived from the version string (a malformed value is ignored, and servers that do not report either field keep the old behavior).
- 0173675: Add `/__kora/insights`: device, sync, and operation statistics for operators, with no record values, user ids, or real device ids. Devices are remembered across restarts, including ones that only read. Set `operationalAuth.insightsToken` or `KORA_INSIGHTS_TOKEN` for a token that opens this endpoint and nothing else.
- fdebfac: A schema change re-folds only the collections whose merge rules changed. The server stores (SQLite and Postgres) record each collection's fold plan (`fold_plan_fingerprints`) and stamp each fold state with its collection's plan, as client stores already did, so changing one field's merge strategy in a 50-record collection re-folds those 50 records, not every record of the database (0.1 s instead of 2.6 s for 20,000 others on a laptop). Scope snapshots are dropped and rebuilt per collection too, and access rules are held for a membership-index rebuild only when a re-planned collection feeds the index. Transforms and explicit authorities still re-plan every collection.

  Upgrading is free: on the first start, a database whose plan is unchanged is restamped (one statement per collection) and nothing is re-folded; one whose plan changed in the same deploy is fully re-folded once. Rolling deploys keep working across versions: a state stamped with the current whole-schema plan is current, any other stamp is re-folded by the existing sweep. `getFoldMigrationReport().replanned` names the re-planned collections, and `kora doctor --db` estimates only their records and snapshots.

- 0b461fa: The sync server reports committed writes: `createKoraServer({ onOperationsCommitted(operations, context) })` (also `syncOptions.onOperationsCommitted`) and `server.onOperationsCommitted(handler)` on `KoraSyncServer` and `createProductionServer` (returns an unsubscribe function) run once per batch after it is durably committed. Device uploads over WebSocket and HTTP long-polling arrive with `source: 'sync'` and the session's `auth` and `sessionId`; server-authored writes (`server.kora.apply`, `applyConditional`, `transaction`, `server.access`, the spaces routes, writes a validator makes through `context.kora`, `applyLocalOperation`, `relayServerOperations`) with `source: 'server'`. The referential side effects and cross-record corrections a write causes are in its batch. Refused, ignored and duplicate operations never appear, and a backup restore does not call it. Each handler gets its own deep, frozen copy of the operations as stored and of the context (the session's `auth` included, so a handler cannot change the credential that decides the session's later reads and writes), are not awaited, and fire on the instance that committed; a handler that throws or rejects is logged (`operations.commit_hook_failed`), counted as an error and emitted on the server's `emitter` as the new `server:commit-hook-failed` event, and never affects the commit, the acknowledgment or the fan-out. Apps that wrapped `store.applyRemoteOperation` to see committed writes can use it instead (that wrapper missed transactions, conditional applies and server writes).

  An upload batch that stops part way (a store error, the session ending because a grant was deleted) now relays the operations it committed before stopping to the other connected sessions, as a completed batch does; before, a protocol-1 client missed them until it reconnected. A `kora.transaction` and the side effects it causes are fanned out together.

  Operations committed before a follow-up step fails (a cascade or set-null write, a cross-record correction, the side effects of a transaction) are now relayed to connected devices and reported to `onOperationsCommitted`; before, a failing follow-up left the committed write unannounced until the next delivery poll (and a protocol-1 client until it reconnected). A `kora.apply` whose follow-up failed still rejects.

### Patch Changes

- 962db5d: `server.access.backfill(memberships)` derives memberships from another source of truth (a collaborators table, an enrollment list) idempotently: memberships that already hold the same role and expiry are left alone, so it can run at every startup without writing. It validates every membership before writing any and reports groups whose record no longer exists (`missingGroups`).

  `grant`, `revoke` and `backfill` now act on every row holding a user's membership of a group, whatever its id: a memberships collection populated before `server.access` (rows under the app's own ids, or duplicates) is updated in place and left with one row, and `revoke` removes them all.

- 2a267d4: A deleted group grants its members nothing: deleting a record of a group collection ends every membership of it at that operation (their devices are re-scoped, their writes refused), the owner keeps it, and a write that revives the record restores the memberships. Previously members kept access to the children of a deleted group until the app revoked them.
- 047b788: `access.roleOf` and `tx.roleOf`: when a user holds the same role through a group record's owner field and a membership row, the owner field is reported (`source: 'owner'`), so a leftover membership row with the owner role never hides who owns the group.
- 033ba2e: Anonymous read rate limits are now keyed on the client's address bucket, with an IPv6 address reduced to its /64, as the sign-in failure limits already were. Before, rotating the low 64 bits of an IPv6 address gave a fresh anonymous read budget.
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

- 9263bef: The server's blob access index no longer keeps a cached set for every download scope it has seen. It's capped at 10,000 sets and evicts the least recently used first. Sets built from a collection are dropped as soon as that collection is invalidated, and expired sets are swept as new ones are cached. Memory no longer grows with the number of past users and group scopes.
- 714ebd2: Blob pulls no longer hang on a lost message. A blob chunk request was sent only while the sync engine was `streaming`, so a pull started while the initial sync was still arriving (when its rows are already visible) was silently dropped; it then waited 30 s and failed with a plain `Error`, and neither a lost answer nor a reconnect led to a retry.

  - Blob chunk messages go out as soon as the handshake is accepted (`syncing` or `streaming`); servers since 1.0.0-beta.13 already accept them then. `BlobChunkChannel.send` returns whether the message was sent, and `onReady(handler)` runs after each accepted handshake.
  - `createRemoteChunkProvider` re-sends an unanswered request under the same request id after 5 s, then a wait doubling to 30 s (20% jitter), re-sends every pending request when the connection is ready again, and fails only after 2 minutes without any answer (`deadlineMs`; `timeoutMs` is a deprecated alias). Failures reject with `BlobTransferError` (a `KoraError`: `BLOB_CHUNK_TIMEOUT`, `BLOB_CHUNK_UNAVAILABLE`, `BLOB_CHUNK_CANCELLED`, with `hash`, `attempts` (requests actually sent: tries made offline are not counted), `lastReason`); `receiveBlob` and `fetchBlobManifest` report a chunk nobody holds as `BLOB_CHUNK_UNAVAILABLE`. The provider takes an injectable `clock` and `random`, and `close()` cancels pending requests and clears their timers (called on `app.close()`).
  - New events `blob:request-retried`, `blob:request-failed` and `blob:handler-error`, recorded by DevTools. A blob channel handler that throws no longer stops the other handlers (or the message from reaching the chunk provider); its error is emitted as `blob:handler-error`, or logged when the engine has no emitter.
  - The sync server's blob relay always answers a connected requester: "not held" once every peer it asked said not held or left, and when a request expires (counted from its first arrival, so client re-sends do not extend it, on a timer rather than when the next request arrives); `throttled` (with `retryAfterMs`) over the per-session pending cap, when bytes are ready but the session may not receive them, and for a request id pending for another session. Counters are kept per answer kind (`BlobChunkRelay.getStats()`: each delivered answer once under its kind, a request whose requester left once under `requesterGone`), and the pending-cap and duplicate-id cases are logged.

  No wire or protocol change: every answer is a `blob-chunk-response` of a shape servers already send (`throttled` since 1.0.0-beta.13, whose clients retry on it). An older client against a new server gets an answer instead of silence (a beta.12 client reads `throttled` as "not held", as it already does for the request budget); a new client against an older server recovers through its retries.

- 2072a33: The blob access index now sweeps expired scope sets in the order they were built. A set that a read had moved behind newer ones survived every sweep until it was read again or evicted.
- eed5c87: A sync session's queue of received messages is now bounded. Messages are handled one at a time, so a peer could send a handshake to a server whose sign-in is slow, then flood frames of up to 32 MiB each, and the server parsed and held every one. Until a handshake is accepted, only 16 messages may wait. After that, the limits are `maxQueuedMessages` (default 10000) and `maxQueuedBytes` (default 64 MiB). Past either limit, the session is closed with the retriable `INBOUND_QUEUE_FULL` error. The WebSocket transport reports each frame's size to the session.
- 12ad88c: Delivery visibility index (C2.5 to C2.7): access-rules sessions and the handshake pre-pass now read through the index. An access session reads the sources of its grant, of its memberships (one key per case of `operationTouchesMemberships`: rows naming the user, a group owned by or transferred to or from the user, deletion or restore of a held group, revival of a group the user holds only a row for) and of its own node, and a membership change ends the chunk so the next read uses the sources of the new grant. `collectVisibleNodeIds` reads through the index to its covered frontier, then the global scan for the tail. `delivery.partition_miss` is logged once per store, collection and field. Every read the index cannot fully answer still falls back to the global scan, and `filterDeliveryChunk` stays the only authority on what a session receives.

  A delete, and any write after which the record is deleted, is also filed under every partition the record was in before, so a session whose view once held the record still receives the delete. An index read re-checks the index state after its probes and falls back to the global scan if another instance reset the index meanwhile.

  The delivery poll now indexes the gap an older instance leaves during a rolling deploy (`ServerStore.catchUpDeliveryIndex`), at the cost of one read when there is none.

- 0c98891: Fix a first download that took minutes when the database is in another region. Editing a group record you already own (a form, a board) is no longer treated as a membership change, so a fresh device no longer waits for a grant refresh and a rebuilt scope unit per edit; and an access session now reads the records of a delivery chunk in one batched query per collection instead of one read per operation. A form edited hundreds of times used to cost about 25 sequential statements per edit, about 1.6 seconds each at 65 ms between the server and its database.
- 5a17942: The delivery stream now pauses once 2 MiB (`deliveryMaxUnackedBytes`) is sent but not acknowledged, so a client that freezes costs one bounded retransmission instead of repeating its whole backlog. Each retransmission is logged as `session.delivery_rewind`.
- 1b3be4a: Devices report their own sync health to servers that record it, and operator insights show it. A device sends a `device-status` message (counts and a failure code only: delivery blocked, operations set aside, writes waiting to upload or held, local storage degraded) once per session and whenever one changes, only to a server that advertises `acceptsDeviceStatus`. The SQLite and Postgres stores record it (`recordDeviceHealth`, optional for custom stores), and `/__kora/insights` adds `stored.devices.health` (devices seen this week) and `stored.operations.quarantined` (rows the log-integrity scan set aside). Older devices and servers are unaffected. The insights endpoint is now documented in the production server guide.
- 180923d: The server's startup re-materialization (first start after upgrading from beta.12, a fold plan change, a replace-mode restore) is linear in the operation log again. Rebuilding each operation's scope snapshot materialized every field of the record after every operation, so a `t.richtext()` body was re-merged from all its stored edits once per operation (quadratic: a 1,100-edit document needed about 600,000 Yjs merges, and a 25-document production database took over 30 minutes). Snapshots now materialize only the scalar fields they keep; the values are byte-identical. A 600-edit document migrates with 599 merges instead of about 223,000 (1.5 s instead of 187 s).

  The migration commits in bounded transactions of whole records (at most 2,000 operations each), so the delivery-counter lock that appends take is held for one batch at a time, and a killed process resumes where it stopped; the scope snapshot rebuild is resumable too (`scope_snapshot_fields_pending`). A migration longer than 5 seconds logs its progress every 5 seconds.

  Rich-text writes no longer re-merge the field's whole history: each server keeps the merge of the updates it materialized last per field (bounded, 64 MiB) and merges only what a write adds (one Yjs merge per write instead of one per stored edit: 600 merges, about 1 s, per write to a 600-edit document in the regression test). Merges over incomplete Yjs content are always done from scratch, so the bytes never depend on the cache.

  New: `materialize(state, { fields })` materializes only the given fields, `FoldOptions.richtextKeyed` (a richtext merger told which record field it merges), and `mergeRichtextUpdate` in `@korajs/merge` (`mergeRichtext` without a base that also reports whether the merged Yjs document is complete).

- f16c664: When the payload gate withholds an update from a live relay, the relay's retractions are re-counted against the operations that stay, so a record that left and re-entered the scope in one relay does not end removed.
- ed1877a: The outbound payload gate decides whether an update's base (`previousData`) may be cut from the operation as the schema reads it: fields renamed by a schema transform are classified through the transformed view, and a field the schema does not know counts as base-reading (the update is withheld, not cut). The operation's wire form is unchanged.
- 16ed395: The sync server's last outbound gate now covers updates, not only deletes. In an access-rules collection, an update that moves a record into a member's group no longer delivers the old group's content as `previousData` (to a connected device, to one that joins later, in a live relay or in a version-vector delta). An update's `previousData` is kept whole when the record's values before the update (the server's own snapshot, never the writer's claim) are admitted for the recipient at the update's delivery sequence, which is every update that does not move a record in. Otherwise every entry that differs from the new value is cut (the copy keeps the id and declares no hash version, like a redacted delete). The fold reads the writer's base for arrays, objects, counters and custom resolvers, so cutting those would make a replica fold differently; a record entering the recipient's scope already arrives whole before the update that moved it (a scope entry carrying the folded state), so such an update is withheld instead of cut. Without a scope entry the base is cut anyway: confidentiality first.

  An uploaded delete may carry no payload: a delete with `data`, `previousData` or `atomicOps` is refused (`INVALID_DELETE_PAYLOAD`) and never stored or relayed. `fieldVersions` and `foldState` (unhashed, server-authored metadata) are stripped from every uploaded operation on arrival, so a delete carrying only those is accepted without them. Real client deletes (`data` and `previousData` null, with their `mutationName` and `transactionId`) are unchanged.

  Known gap, not changed here: the folded state a scope entry carries keeps array elements removed before the record entered the scope (and a counter's base).

- 9fb66f0: A handshake's query views (`syncQueries`) can no longer stall the server.
  - **Server validation:** the server now refuses a malformed list (`INVALID_SYNC_QUERIES`) and more entries than `maxSyncQueries` (new option, default 1000; `SYNC_QUERIES_LIMIT`) before working on it.
  - **Faster deduplication:** deduplicating and comparing views no longer compares every pair. 5,000 views take milliseconds instead of seconds, and 20,000 used to block the server for about 70 s. The results are identical.
  - **Client cap:** the client stays under the limit on its own: past 500 views it widens the busiest collections to the whole collection, which covers every view and syncs more, never less.
- 3caff5e: `kora.transaction(async (tx) => mutations | tx.reject(code, message))`: read, decide and write as one step. No other write (route, device upload or another transaction, on any instance sharing the database) commits between the reads and the commit, and the mutations commit all together or not at all, on the memory, SQLite and Postgres stores (`ServerStore.transact`; a custom store without it runs the decision and the writes one after the other, as before). `tx.roleOf` and `server.access.roleOf` read a user's effective role in a group from the access index; `server.access.prepareGrant(tx, ...)` and `prepareRevoke(tx, ...)` build membership changes inside a transaction. Starting a write inside a decision throws `RouteTransactionReentryError` instead of waiting for ever.

  `applyConditional` now runs as a transaction on every built-in store: it commits its whole set or nothing (on SQLite and memory a failing `also` mutation used to leave earlier ones applied), and its mutations are judged like any other write. On Postgres this adds the schema, constraint and relation checks the set used to skip, so a set that wrote invalid values is now refused. Mutations are checked against the state the whole set leaves (a parent inserted with its child passes; two inserts with one unique value are refused). Every `server.access` write runs as a transaction.

  On SQLite, a transaction is decided again when another connection to the same database file commits during the decision (up to five times, then `TransactionConflictError`); relations of a delete are judged on the state the whole batch leaves, so a transaction may remove every child and then their parent under `restrict`.

  Throughput note: on Postgres every transaction (and so every `applyConditional`) holds the lock all operation writes take, on every instance, for the duration of its decision (the old conditional path locked only its target record), so keep decisions short.

- 4e4ff72: The memory server store now orders strings containing U+0000, U+FFFF or a lone surrogate by their stored escape, as the SQLite and Postgres stores do. It used to order them by decoded code points, so `orderBy` on such values could return a different order on the memory store.
- 39c24c6: Desktop apps can sign in to a remote sync server. A Tauri WebView loads pages from `tauri://localhost` (or `http(s)://tauri.localhost`), so its calls to the server's auth routes are cross-origin, and the server answered no preflight: sign-in failed with a network error. `createProductionServer` now allows native app shell origins, the comma-separated `KORA_ALLOWED_ORIGINS`, an `allowedOrigins` option and, outside production, `http://localhost` on any port, for `httpRoutes` and `/health`, never with credentials. `kora doctor` no longer asks a Tauri app for the SQLite WASM worker.

  `createProductionServer` reads the settings a host sets when the app passes none: `KORA_TRUST_PROXY` (a hop count or comma-separated ranges) and the operational tokens `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN` and `KORA_BACKUP_TOKEN`. Apps no longer parse them by hand.

- 3d1816b: The production server compares the operational tokens (admin, metrics, backup and insights) in constant time. It hashes both tokens and compares the digests with `timingSafeEqual`. It used `===` before, which stops at the first wrong character, so response timing could reveal how much of a guessed token was right.
- 89cb4c4: A record deleted on the server while outside a device's view no longer comes back on that device, or on a new device, through a stale write. An operation after which the record is deleted (a delete, or a write older than the record's newest delete) is now delivered by the record's folded state and by what each session's view held of the record, not by the operation's own values: a delete reaches every view in which the record was live at some point (including `scopeExit: 'retain'` devices, retracted records, query-subset views and access-rules members who joined after the last write), and a stale write is sent only to such a view, when its values are in view, after the record's newest delete (sent once per delivery pass).

  The decision costs one batched read of a bounded per-record summary (`kora_record_live_views`) over the fields the server's own grants read, never the record's history. A summary is trusted only while the record's fold state records that it accounts for the record's newest operation (`lv_through` beside `covered_op_id`); a write by an instance that does not maintain it (an older version during a rolling deploy), a re-fold or a restore leaves it unknown until a background rebuild, and a later write never makes it current again. A write that changes neither the record's liveness nor a tracked value touches no summary. Scope snapshots gain an additive `deleted` field. Summaries and the tombstone state of existing data are filled by a background backfill after start (short, guarded transactions; no startup rebuild, the snapshot fingerprint is unchanged). While unknown, a delete is delivered as in 1.0.0-beta.14, and a write older than the record's delete is delivered as before when its values are in view, preceded by the record's newest delete (the fold keeps its fields, so a device without it would diverge after a revival); for an access-rules collection, only to a member whose membership began before the record was deleted (judged at the first delete after its last live write, so a second delete does not move it: read from the stored tombstone state, else decided by a bounded replay of the record's history; never withheld on a guess, since the watermark would pass the write. If it still cannot be decided, only that write is held (the watermark does not pass it; the rest of the member's stream and other devices of the author flow on) and the record rebuilt, judged again with a 500 ms to 5 s backoff from a per-operation cache shared by all sessions, and after 15 seconds the write is sent as before, which means a member who joined after the delete can be shown that one stale write once the hold expires (logged and emitted); at most 1,024 writes are held per session, the rest are sent; clients without a delivery watermark are refused when access rules apply, so no path sends past a hold). Tracked fields come from the server's grant before any client narrowing; a replace-mode restore or a snapshot wipe by this version bumps an epoch that voids rebuilds in flight (a wipe by an older instance does not; its snapshot fills are guarded by the snapshot they read, and its summary writes by the fold state); a fold state invalidated in place (`covered_seq = -1`) leaves its summary unknown. Stores gain the optional `registerLiveViewFields`, `getRecordLiveViews`, `requestLiveViewRebuild` and `whenLiveViewsIdle`; a custom store without them keeps the previous behavior. An undetermined deletion point is logged (`session.tombstone_delivery_undetermined`), counted in `errorCount` when it is a failed read or a send, and emitted as the new `server:tombstone-delivery-undetermined` event.

  A delete that carries the record it removed (a delete made through a server route) reaches a view that only held an earlier version of the record, before it moved elsewhere, without that record: the copy keeps the id, drops `previousData` and declares no hash version (clients do not check the id of such a server-rewritten operation). A write onto a tombstone still has to pass the access history gate (membership at the write), also on the known-summary path. A replace-mode restore resets the live-view backfill cursors and rebuilds the summaries of the restored log. A held write that resolves sends the operations scanned beyond it again in the chain that moves the watermark past them, and a version-vector delta carries a replayed delete once.

  For an access-rules collection, every outbound path (the delivery stream, a live relay and a version-vector delta) now cuts a delete's `previousData` unless the delete's own delivery sequence is known and the session's history gate admits the content at it; an unknown sequence is never replaced by the end of the log (that admitted a membership opened after the delete), so the content is cut and the delete still arrives. `ServerStore.findStoredOperations` returns the delivery sequence as an optional field. A write onto a tombstone also has to pass the membership-predates-the-tombstone gate when the record's summary is known, not only when it is unknown.

- 166c2a5: A client uploading an oversized body to a custom HTTP route (or the backup import) now receives the `413` instead of a reset connection. The server used to close the socket right after replying while the upload was still arriving. It now discards the rest of the body (never buffered) for at most 5 s or 64 MiB, then closes.
- aa834a9: Two fixes found by the packed-artifact release matrix. `createPostgresServerStore` no longer prints a screenful of `relation ... already exists, skipping` notices on every start against an existing database (the store's DDL is idempotent and postgres.js logs each skipped statement by default). `kora doctor --production` no longer reads a `0.0.0-canary-<datetime>` snapshot as a 0.x release that speaks sync protocol 1, which hid a protocol-1 server behind a canary client; a canary build now maps to no protocol, like `1.0.0-canary-*` did.
- 80787fa: A Postgres server backup's version vector now matches its rows. `exportBackup` used to record the store's live vector, read after the rows. An operation committed in between was claimed by the vector without being in the backup. A replace restore then told that operation's device the server already had it, so the device never sent it again and it was lost. The vector is now computed from the exported operations, which is how the store builds it when it starts.
- 85479ed: Two server instances starting together on one Postgres database (an overlapping deploy) no longer deadlock during schema setup: setup runs under a cross-instance advisory lock, and the scope-snapshot reset takes its row locks in the same order as the re-materialization (fold-state rows before operation rows). The pool given to `PostgresServerStore` needs at least two connections while setup runs.
- 35d91bd: `createProductionServer` now exposes `forceFullResync({ userId | nodeId })`, the same as `KoraSyncServer.forceFullResync`: apps built on the production server can repair devices (every device of a user, or one device) without reaching into the server store.
- 7cac53f: The `createProductionServer` handle has `revalidateAccessSessions()`, as `KoraSyncServer` does: after restoring a backup with `store.importBackup(...)` in your own code, call it to end the sessions the restored membership index no longer grants (each reconnects and is re-scoped) at once instead of at the next delivery poll.
- e9bba9b: `SqliteServerStore.close()` now closes the database connection that `createSqliteServerStore`
  opened (checkpointing the WAL and releasing the file). A store constructed on a caller's own
  Drizzle connection still leaves that connection to the caller. `close()` first waits for every
  call already running (reads, writes, backup export and import); calls made after it began fail
  with `SqliteServerStore is closed`.
- 2b294b4: `orderBy: 'id'` on the Postgres server store now sorts by code point like every other text column. It used to follow the database's locale collation, so on a database with an `en_US` collation it disagreed with the memory and SQLite stores. The documented query rules now also say that strings containing U+0000, U+FFFF or a lone surrogate are ordered by their stored escape.
- 7775735: A scope entry no longer shows a new member what a record held before they could read it. Removed array elements and deleted object keys keep their merge stamps under a salted digest, without the value, so a late write still merges exactly as before, and a max/min field's shadowed value and richtext updates hidden by a reset are no longer sent. Richtext sends only the updates no newer one contains, with deleted text removed, which also makes these entries far smaller. Counters, atomic chains and custom-resolver logs are still sent because merging needs them, as is richtext one device deleted while another saved a later edit without having seen the deletion; the access-rules guide says what to do about that.
- 678e2ff: Changing operation transforms or merge rules in a rolling deploy no longer leaves records folded with the previous plan. Each fold state records the plan it was folded with (SQLite, Postgres): a record an instance on the previous plan writes during the re-fold is folded again with the new plan, by the re-fold or by the next delivery poll of an instance on the new plan (`store.refoldOutdatedRecords()`), with the membership index rebuilt when memberships are involved.
- e3b41ec: The SQLite and Postgres server stores remember the delivery partitions (`deliveryPartitions`) they were last given. A store applies its schema before the sync server hands over the partitions, and a script opens it with `setSchema(schema)` alone. Before, either one derived a plan without the partitions, so every restart dropped the delivery index and rebuilt it (twice for a server), and sessions read through the slower global scan meanwhile. Partitions that really change still rebuild the index once.
- f03e493: Remove sync protocol 1 (Kora 1.0.0-beta.12 and earlier). A server now refuses such a client at the handshake, before authentication, with the non-retriable `PROTOCOL_VERSION_UNSUPPORTED` and logs `session.protocol_refused`. Update those apps before upgrading the server. Operations those versions wrote keep their version-1 ids and stay valid: an updated device can still upload them, and any id the server cannot verify is refused with `INVALID_OPERATION_ID`.

  Removed with it: `PROTOCOL_V1_DEPRECATED`, the `sync:protocol-deprecated` and `sync:unverified-legacy-operation` events, the `unverifiedLegacyOperations`, `legacyProtocolSessions` and `lastLegacyProtocolSessionAt` metrics, the `kora_legacy_protocol_sessions_total` and `kora_last_legacy_protocol_session_timestamp_seconds` gauges, and the protocol line in `kora status`.

- 87e09ca: A replace-mode backup restore clears the materialized records and their fold state in the same transaction that replaces the operation log (SQLite and Postgres). Before, a crash between the two left records the restore removed in place, and the next start kept them and indexed their memberships.
- b7175a5: The deadline for a custom route body now grows with `maxRequestBodyBytes`. It's long enough for the largest allowed body to arrive at 16 KiB/s after a 2 s grace, and never under 30 s, so 66 s at the 1 MiB default. Before, it was a flat 30 s, which a client on a 2G link couldn't meet near the limit. The new `routeBodyTimeoutMs` option sets it explicitly. The minimum-rate rule for small bodies is unchanged, and the docs now say that a chunked body gets the whole time with no rate check.
- d1c0f8a: Custom route bodies (`httpRoutes`: auth, webhooks, app APIs) now have a deadline and an in-flight cap, as the read endpoint already did.

  - **Deadline:** a body must arrive within 2 s plus 1 s per KiB, at most 30 s. A slower body gets `408` and the connection is closed. Before, a client that sent headers and stalled could hold a connection until Node's 300 s request timeout.
  - **Cap:** at most `maxConcurrentRequestBodies` bodies (128 by default) are read at once. Past it, a request with a body gets `503` with `Retry-After`.

- 528f576: The custom route body deadline now stays within what a timer can wait, 2³¹−1 ms (about 24.8 days). A `routeBodyTimeoutMs` above that throws `INVALID_SERVER_CONFIG`, and the default is capped there for a huge `maxRequestBodyBytes`. Before, such a value made Node fire the timer at once, so every body was answered 408.
- 8c56d93: Server hardening:

  - A damaged or truncated backup is refused (`BACKUP_CHECKSUM_MISMATCH`, HTTP 400 on the import route) before anything changes. Before, a replace-mode restore of a cut-off file emptied the store and reported success.
  - An interrupted upload is never processed, and a malformed `Host` header on a WebSocket upgrade no longer crashes the process. `stop()` ends open dashboard feeds, and a static file read error no longer crashes the process.
  - A handshake with `lastDeliverySequence: null` can no longer bypass the access-rules history gate.
  - A malformed frame closes the connection, a session closed mid-handshake stays closed, and a non-numeric acknowledgment is ignored.
  - The Postgres store's `close()` ends the client it opened.

- e531fa1: `createProductionServer` now checks `maxRequestBodyBytes`, `maxConcurrentRequestBodies` and `maxBackupBytes` when the server is created. A value that isn't a positive whole number throws `InvalidServerConfigError` (`INVALID_SERVER_CONFIG`). Before, `NaN` turned the limit off and `0` refused every request it covered.
- 2c44930: `SqliteServerStore.close()` and `PostgresServerStore.close()` no longer hang in a process with nothing else alive. The live-view backfill starts behind an unref'd timer, and `close()` waited for it, so a script or test that opened a store, set a schema and closed it ended with an unsettled await (Node's test runner reported the test as cancelled). `close()` now ends the wait itself, and a closed store starts no backfill pass. Regression in canaries since 20261024185231.
- e6d7372: The memory, SQLite and Postgres server stores now answer the same query the same way. This covers route queries, scoped route queries, constraint lookups and `countCollection`.

  - **Boolean filters:** `where { done: true }` works on SQLite and Postgres. It used to throw on SQLite.
  - **Null filters:** `where { field: null }` matches null or absent fields. It used to match nothing.
  - **Null ordering:** `orderBy` puts nulls last in both directions on every store.
  - **String ordering:** strings compare by code point, so Postgres no longer uses its database locale for this.
  - **Ties:** `id` breaks ties and is the default order, so paging with `limit` and `offset` is stable.
  - **Offset without limit:** SQLite now accepts `offset` without `limit`.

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
- 4f1cbb0: Operator insights report sign-in activity and file delivery. `createKoraAuthServer` counts what its routes do (sign-ins, sign-ups, second factors, OAuth, refreshes and verification or reset emails, by outcome and failure code, plus server errors) for the last hour and day, in memory, never an email or id: `auth.activity()`, and `auth.httpRoute` mounts the routes and reports these under `http.auth` in `/__kora/insights` (`httpRoutes: [auth.httpRoute]`; templates use it). Any production HTTP route may report counts through `insights`, sanitized to numbers. Insights also add `files`: file chunk requests served, found nowhere, throttled, and errors since start. `collectBlobGarbage` documents that its grace applies to dry runs (`graceMs: 0` lists everything).
- 8816154: Server transactions decide on the record the active fold plan defines. During a rolling deploy that changes operation transforms or merge rules, a record an instance still on the previous plan materialized was read as stored by `server.kora.transaction` and `applyConditional` until the delivery poll re-folded it, so an `if` predicate, an atomic op (`op.increment`) or route logic could decide on the previous plan's values. Every read inside a transaction (`tx.findById`, `tx.query`, the conditional set's target and predicate, the current value atomic ops resolve against, and the constraint and relation checks of its writes) now sees such a record folded with the deciding instance's plan, on SQLite and Postgres, without writing anything. Records already on the current plan are read as before.
- 76c76e7: `trustProxy: 0`, a negative count or `trustProxy: []` in `createProductionServer` now count as unset, as `KORA_TRUST_PROXY=0` already did. Before, the server treated the socket address as a real client address, so every client behind a proxy shared one per-address slot and sign-in failure bucket. It also skipped the warning that per-address protection is off. The server now warns at start, and the host's `KORA_TRUST_PROXY` doesn't replace the app's explicit choice.
- d93d324: Access rules: when the server cannot determine where a record's deletion began, a stale write onto that record is now **withheld** from the member instead of sent once the 15-second hold expires (#78). This also applies past the 1,024-hold cap and on streams that cannot be held. The gate never sends what it cannot prove the member may receive, so a member who joined after the delete is never shown it.

  The member's device keeps the record deleted. The server remembers the record for that device (`markDeliveryWithheld` / `getDeliveryWithheld` / `clearDeliveryWithheld` on the server stores, kept in `kora_server_meta`, shared by every instance and surviving reconnects). If the record is revived, the device first receives the record's current state and converges.

  `server:tombstone-delivery-undetermined` now reports `action: 'withheld'` instead of `'sent'`, and the server metrics gain `withheldDeliveries`.

- 2ebe545: The `maxYjsUpdateBytes` limit on live rich-text updates (added in this release) now counts decoded bytes exactly. Base64 padding used to be counted as payload, so an update of exactly the limit could be refused, and the refusal reported a size up to two bytes too large.
- ed0efbf: Live rich-text updates (`yjs-doc-update`) are now bounded for each sync session. Each one costs a store read and goes out to every peer in scope, so a flooding writer could push peers past their send buffer and get them disconnected. Two new limits apply. `maxYjsUpdatesPerMinute` (default 1200) caps how many a session sends; past it, updates are dropped with the retriable `YJS_UPDATE_THROTTLED`. `maxYjsUpdateBytes` (default 1 MiB) caps the size; anything larger is refused with `YJS_UPDATE_TOO_LARGE`. The session stays open, and nothing durable is lost, because rich text also syncs as operations.
- Updated dependencies [191930a]
- Updated dependencies [0c1f8f3]
- Updated dependencies [24f5531]
- Updated dependencies [6c72c04]
- Updated dependencies [6fd998a]
- Updated dependencies [946dd42]
- Updated dependencies [8667762]
- Updated dependencies [003d7bf]
- Updated dependencies [0b461fa]
- Updated dependencies [8411be3]
- Updated dependencies [eb2b41c]
- Updated dependencies [15c563b]
- Updated dependencies [a5c61ff]
- Updated dependencies [714ebd2]
- Updated dependencies [70e0611]
- Updated dependencies [4237195]
- Updated dependencies [d988dda]
- Updated dependencies [19cd5d9]
- Updated dependencies [c719240]
- Updated dependencies [d6ec116]
- Updated dependencies [1b3be4a]
- Updated dependencies [ba4eaa7]
- Updated dependencies [180923d]
- Updated dependencies [fa1a971]
- Updated dependencies [b8f9e6f]
- Updated dependencies [d8fbc4e]
- Updated dependencies [ab36d41]
- Updated dependencies [9fb66f0]
- Updated dependencies [72a3349]
- Updated dependencies [c5ef367]
- Updated dependencies [6470e48]
- Updated dependencies [ae1e0a9]
- Updated dependencies [ebf38cd]
- Updated dependencies [9afd6a0]
- Updated dependencies [d45441e]
- Updated dependencies [4d5f2a2]
- Updated dependencies [82c9f65]
- Updated dependencies [daf696c]
- Updated dependencies [c9defbd]
- Updated dependencies [d19c7f7]
- Updated dependencies [95f5a26]
- Updated dependencies [92f08d3]
- Updated dependencies [dec63c6]
- Updated dependencies [ea9f219]
- Updated dependencies [941c67e]
- Updated dependencies [ab20522]
- Updated dependencies [2b9b8b5]
- Updated dependencies [89cb4c4]
- Updated dependencies [31be80a]
- Updated dependencies [6834e78]
- Updated dependencies [73c34df]
- Updated dependencies [0d60975]
- Updated dependencies [361d05d]
- Updated dependencies [d6cc821]
- Updated dependencies [385a5bd]
- Updated dependencies [4d43690]
- Updated dependencies [f17a513]
- Updated dependencies [bc38faa]
- Updated dependencies [dd19dda]
- Updated dependencies [5b80d54]
- Updated dependencies [fef8dc8]
- Updated dependencies [f51b43c]
- Updated dependencies [7775735]
- Updated dependencies [408aa85]
- Updated dependencies [d2650f3]
- Updated dependencies [34d59d9]
- Updated dependencies [f03e493]
- Updated dependencies [bf5ed04]
- Updated dependencies [c893d28]
- Updated dependencies [c893d28]
- Updated dependencies [c893d28]
- Updated dependencies [54075f1]
- Updated dependencies [0b461fa]
- Updated dependencies [b378fb9]
- Updated dependencies [4f1cbb0]
- Updated dependencies [5d66138]
- Updated dependencies [22f5d75]
- Updated dependencies [0b4fc32]
- Updated dependencies [a9726dc]
- Updated dependencies [166c2a5]
- Updated dependencies [c4acf0d]
- Updated dependencies [fdbdec2]
- Updated dependencies [fe4d3cb]
- Updated dependencies [49643a5]
- Updated dependencies [9ba9573]
- Updated dependencies [1c9dbe0]
- Updated dependencies [ab5e75b]
- Updated dependencies [0388bd7]
- Updated dependencies [68cbb70]
- Updated dependencies [df7a430]
- Updated dependencies [b7f964a]
- Updated dependencies [48383c8]
- Updated dependencies [2786e9f]
- Updated dependencies [b54271b]
- Updated dependencies [6a38edf]
- Updated dependencies [d93d324]
  - @korajs/store@1.0.0-beta.15
  - @korajs/core@1.0.0-beta.15
  - @korajs/sync@1.0.0-beta.15
  - @korajs/merge@1.0.0-beta.15

## 1.0.0-beta.14

### Patch Changes

- 99cedc4: Smaller fixes from the beta.13 rollout:

  - `defineSchema` refuses a unique or capacity constraint whose `where` holds an operator object,
    an array, or an unknown field: none could ever match, so the constraint was silently disabled
    (F2).
  - `PostgresUserStore.close()` ends the connections of a store made by `createPostgresUserStore`,
    so scripts exit (F11).
  - `/health` and `getStatus()` report the real `@korajs/server` version instead of
    `1.0.0-beta.0` (F13).
  - A `sqlite3.wasm` download or compile failure fails the store open within seconds with a
    `WorkerInitError` naming the binary, instead of waiting out the 60-second init timeout, and a
    failed SQLite load is not cached, so the next open tries again (F15).
  - `undefined` inside a `t.json()` value is written the way JSON writes it (a member is absent, an
    array element is `null`), as the server already stored it, instead of failing the write on the
    device (F12a).

- 8b7de83: Make the `$in` scope predicate limit configurable (F17): `maxScopePredicateValues` (default 100)
  in the sync server options. Large grants got cheaper: membership in a normalized `$in` list of 32
  or more values is a set lookup instead of a scan, the canonical order no longer uses
  locale-aware comparison, and session revalidation compares already-normalized grants without
  normalizing them again. `pnpm --filter @korajs/server bench:scope-in` measures handshake,
  revalidation and delivery cost for 100, 1,000 and 5,000 values on SQLite and Postgres.
- 4ec1bc5: Protocol 1 (beta.12 clients), `experimental.legacyMerge` and the `allowLegacyAnonymousClaims`
  default stay as in beta.13: each would break part of the beta.12 upgrade path this release
  completes. The deprecation messages now say a later release refuses them, announced in its notes.
- f0f5375: Automatic device handover after a beta.12 server upgrade (F1). A signed-in device presenting a
  node id with history but no owner (beta.12 recorded no node claims), or one an administrator
  released, now claims it when the node id equals the device id the auth provider verified for that
  user (`metadata.deviceId`, from the token's `dev` claim with `@korajs/auth`). `@korajs/auth` apps
  no longer need the bind script: refused devices reconnect and their queued writes upload. The
  claim is one atomic store step, the new optional `ServerStore.claimUnownedNode` (SQLite, Postgres
  and memory); a node another principal owns is never taken, and another user presenting the node
  id is still refused. Logged as `node_claim.handover`; `deviceNodeHandover: false` restores the
  beta.13 refusal. The legacy anonymous re-claim uses the same atomic step when the store has it.
- 2c35276: New `findJsonStringValues(store)` diagnostic (F14): after an upgrade from a server older than
  beta.13, it lists the `t.json()` / `t.object()` fields whose rows hold JSON-encoded strings (which
  old servers decoded one layer of when building rows), with counts and sample ids. Values are not
  rewritten automatically, since a string is also a valid json value.
  It refuses a `pageSize` that is not a positive integer (`InvalidDiagnosticOptionsError`), which
  would otherwise loop forever.
- a1e5765: A `NODE_ID_CLAIMED` refusal now says whether another user owns the node
  (`nodeOwnership: 'other-principal'`) or it only has history with no recorded owner
  (`'unowned'`). A store with a pinned node id (the `createKoraAuthSync` device id) cannot move to
  a fresh node, so after `'other-principal'` it refuses local writes (`NODE_OWNED_BY_ANOTHER_USER`)
  instead of storing them under a node whose writes could only upload as its owner; the server
  accepting the node again lifts it. An `'unowned'` refusal (a beta.12 node awaiting handover or a
  bind) keeps writes on.
- ddafafb: Relay presence per record (F16). An awareness state whose cursor names a record now reaches every
  session whose download scope contains that record, the rule the Yjs doc channel already used, so
  collaborators with different grants see each other's carets on the documents they share. A cursor
  on a record the sender cannot read, or a malformed cursor, reaches nobody. A state without a cursor
  stays within sessions holding the identical download scope and never reaches or leaves anonymous
  sessions. A session shown an earlier state that it may no longer see receives a removal.
  `AwarenessRelay.handleUpdate` takes an optional audience callback. When the record a
  cursor names changes on the server (an upload, a server-authored write, or a write through another
  instance), the audience is decided again (`AwarenessRelay.updateAudience`): sessions that may no
  longer read the record get a removal and later catch-ups skip it.
- 4ec1bc5: Presence and side-channel writes are decided on the stored record (F16, round 3).

  - A delivery pass's prefetched rows are passed down the pass instead of held on the session, so
    nothing running meanwhile reuses them. Before, a Yjs doc update could be authorized against a
    row the pass read before the record moved out of the writer's grant, and reach the new owner's
    devices; an upload's reference check and the presence decisions could read such a row too.
  - Presence re-decisions after a write run one per record and never let an older read finishing
    last override a newer one; a cursor whose record moved while it was being read is read again.
    A row that writes keep overtaking is never used: the state is shown to nobody until a read
    that no write overtook decides it.
    Every write is noted before presence reads, through a shared `PresenceRecords` reader: one store
    read per burst of writes to a record however many cursors name it, cached until a write touches
    the record (one second at most), at most 16 at once.
  - An awareness update the relay drops (stamped with another client's id) no longer repoints the
    sender's presence at the record it named. New `AwarenessRelay.accepts`.

- f0f662d: `createProductionServer` no longer serves operational endpoints without a token in production
  (F5). With `NODE_ENV=production`, a group whose token is unset (`/__kora` dashboard and status,
  metrics, backup export and import) answers `403 OPERATIONAL_ENDPOINT_DISABLED`;
  `operationalAuth.allowPublic: true` restores the old behaviour on purpose. Every start logs
  `server.operational_endpoints_unprotected` when a group has no token.
- ecb9e77: Add `refreshScopes(userId)` to `KoraSyncServer` and the `ProductionServer` handle, and expose
  `revalidateSessions()` on `ProductionServer`. After a membership change, an app re-resolves the
  user's grant at once instead of waiting for the 30-second revalidation: sessions whose scope
  changed end with a retriable `SCOPE_CHANGED`, reconnect with the new grant and apply their
  `scopeExit` policy. A session still in its handshake re-checks once established.
- 3ce9411: New `spaFallback` option on `createProductionServer` (F7): `'extensionless'` answers every
  missing path without a file extension (outside `/assets/`) with the app shell, so a service
  worker can warm app routes with a plain `fetch(url)`. The default, `'navigation'`, keeps the
  shell for browser navigations only, and the guide shows the `Accept: text/html` header that
  makes a service-worker fetch count as one.
- 7e3df2f: One default location for the template databases (F8, F10): every template, the Tauri one
  included, now uses `./.kora/kora-server.db` and `./.kora/kora-auth.db` in `server.ts`,
  `.env.example` and its README (the Tauri server used `./kora-server.db`, and two different
  auth paths). `createSqliteServerStore`, `createSqliteUserStore` and `createSqliteOAuthStores`
  create the directory of their database file, so these defaults work on a fresh checkout.
- 267fa9f: A unique constraint's `where` now also selects the records a write is compared against, on
  devices and on the server: in "unique `slug` among `status: 'published'`" a draft no longer
  collides with a published form. When a write moves a record into the group and creates a
  duplicate (publishing a draft whose slug is taken), the server undoes that write (the status
  change) instead of deleting the record, and the winner is decided by when each record entered
  the group.
- 9c153b1: Restore the warning for signed-in servers that share every user's data (F4). beta.13 judged the
  provider's raw grant, and the built-in provider always returns a claims grant, so the warning never
  fired even when no schema sync rule bound it and every collection was granted whole. The server now
  judges the resolved grant. New `unscopedSharing` option: `'warn'` (default, once per provider),
  `'allow'` (silence it for apps whose users share one data set) or `'refuse'` (refuse the handshake
  with `UNSCOPED_SHARING_REFUSED`).
- Updated dependencies [afe97c6]
- Updated dependencies [99cedc4]
- Updated dependencies [8b7de83]
- Updated dependencies [4ec1bc5]
- Updated dependencies [a1e5765]
- Updated dependencies [267fa9f]
  - @korajs/sync@1.0.0-beta.14
  - @korajs/core@1.0.0-beta.14
  - @korajs/merge@1.0.0-beta.14

## 1.0.0-beta.13

### Major Changes

- **Breaking. Security:** nothing is accepted before the authenticated handshake
  (`HANDSHAKE_REQUIRED`); scopes are granted by the server and a client can only narrow them
  (`SCOPE_REQUIRED`); writes are authorized against the stored and resulting record, never
  client-sent `previousData`; operations must come from the session's own, per-user claimed node
  (`NODE_ID_MISMATCH`, `NODE_ID_CLAIMED`); uploaded ids are verified (`INVALID_OPERATION_ID`,
  `FORGED_DUPLICATE`); no client can act as the server (`INVALID_NODE_ID`); rich text, presence,
  blobs and foreign keys are isolated per tenant; history is visible per operation scope;
  revocation ends live sessions on every instance.
- Every stored operation carries a delivery sequence; first sync streams with backpressure;
  unreadable rows are quarantined; records are materialized with the core fold, and fields added
  later read their schema default.
- Protocol-1 (beta.12) clients are accepted for this release, with a deprecation warning.
- Encryption key service (`kora_encryption_keys`), optional `encryption: { required: true }`, key
  records in backups.
- Bounded sessions: message, batch, operation and body size limits, heartbeats, `maxConnections`,
  per-user rate limits; `X-Forwarded-For` is trusted only through `trustProxy`.
- One-time migration on first start (Postgres sequence columns to `BIGINT`, new tables, scope
  backfill, log-integrity scan, full fold); `ServerStoreUnavailableError` for an unreachable
  Postgres.
- Security fixes are described in the [security advisory](https://github.com/ehoneahobed/kora/blob/main/docs/releases/security-advisory-beta13.md).

See the [1.0.0-beta.13 release notes](https://github.com/ehoneahobed/kora/blob/main/docs/releases/v1.0.0-beta.13.md) and the [upgrade guide](https://github.com/ehoneahobed/kora/blob/main/docs/guide/upgrading-to-beta13.md) (servers first, then clients).

### Patch Changes

- Backup restore applies a newer revision of an encryption key record (replace mode takes the backup's record; merge mode advances an older record of the same ring) instead of keeping a stale one.
- The static file server serves a file, directory index or pre-compressed sibling only when its real path is inside the real `staticDir`; symlinks that escape it return 404.
- SQLite server stores keep hand-written CHECK constraints when relaxing beta.12 enum checks.

## 1.0.0-beta.12

### Minor Changes

- Fix false idle delivery stalls and add directional authorization and retractions.
- Treat uplink `SCOPE_VIOLATION` as a permanent per-operation rejection, acknowledge through it,
  continue evaluating the batch, and expose received-batch, newly materialized, duplicate, and
  rejected-operation counters.

## 1.0.0-beta.11

### Minor Changes

- Support canonical, bounded server-authoritative `$in` scope predicates across
  handshake, downlink, relay, backfill, and uplink validation. Empty `$in` is an
  explicit deny and excessive predicates fail closed.

## 1.0.0-beta.10

### Patch Changes

- Make SQLite delivery sequencing cross-instance safe by moving delivery sequence
  allocation from an in-memory counter to a durable `delivery_counter` table.
  Multiple `SqliteServerStore` instances sharing one database now allocate unique,
  monotonic delivery sequences, and backup restore reseeds the same counter.
- Add configurable `relayRetransmitIntervalMs` and `deliveryPollIntervalMs`
  options to `KoraSyncServerConfig`. The default remains 2000ms for backward
  compatibility, and `0` disables the corresponding periodic task.
- Split delivery-watermark polling from legacy relay retransmit. Live sync
  servers now poll the authoritative delivery log and wake connected
  delivery-watermark clients, so valid operations appended through another store
  instance can be delivered without restarting the server.
- Reject production-server listen errors instead of leaving `start()` pending
  forever when the port cannot be bound.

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
  - @korajs/sync@1.0.0-beta.9
  - @korajs/merge@1.0.0-beta.9

## 1.0.0-beta.5

### Minor Changes

- Add `applyConditional` to the production route context: a conditional,
  multi-collection admission gate for custom HTTP routes.

  `request.kora.applyConditional({ collection, id, if, update, also, reject,
idempotencyKey })` reads the target record, evaluates the `if` predicate against
  its current materialized state, and only then applies the `update` to the target
  plus every mutation in `also` as one set. When the predicate fails it applies
  nothing and returns the structured `reject`. `idempotencyKey` names a record whose
  prior existence proves the set already committed, so a retry returns the earlier
  outcome instead of re-running non-idempotent counter increments. The predicate
  language (`$eq`, `$ne`, `$lt`, `$lte`, `$gt`, `$gte`, `$in`) is exported as
  `RoutePredicate`.

  This also fixes the route `apply` path to resolve atomic-op sentinels
  (`op.increment`, `op.max`, ...): `data` now carries the concrete resolved value
  and the operation carries the atomic intent, so server-authored atomic writes
  compose in the merge engine exactly like client writes instead of being stored as
  raw sentinel objects.

  The whole mutation set is built and scope-validated before any of it is committed,
  so a malformed mutation or scope violation in `also` cannot leave the target update
  (for example a counter increment) committed while the rest is rejected.

  Within one server instance the check and writes do not interleave with other route
  mutations. Cross-instance race-free admission and all-or-nothing across a mid-set
  crash require a store-level conditional transaction (a Postgres `WHERE ... < cap`
  commit with row locking), which is a follow-up that needs a live-Postgres
  integration environment to certify.

- Make conditional route apply (`request.kora.applyConditional`) race-free across
  server instances backed by the same Postgres database.

  Previously the admission gate (read the target, check the predicate, apply the
  update plus its `also` set) was atomic only within a single server instance. Two
  instances admitting to the same capped record concurrently could both pass a
  `responseCount < max` check and over-admit. The Postgres store now implements a
  store-level conditional transaction: a transaction-scoped advisory lock keyed on
  the target record serializes the read-decide-write cycle across every instance
  sharing the database, the idempotency key is checked under that same lock (so a
  retry is at-most-once even across instances), and the whole set commits or rolls
  back together.

  Two correctness details this depends on:

  - The increment op is re-resolved against the value read under the lock, and its
    HLC is advanced past the target record's latest committed operation, so
    last-write-wins materialization reflects the serialized commit order even when
    two instances commit in the same millisecond. Without the advance, a
    same-millisecond tie could let materialization pick an earlier resolved value
    and undercount the counter, admitting past the cap.
  - Server-originated sequence numbers are now reserved atomically on the Postgres
    store (`reserveSequenceNumber`), so two concurrent server operations can never be
    handed the same number (which would let one shadow the other during
    version-vector delta sync).

  Stores that serve writes on a single process (in-memory, SQLite) are unchanged:
  they keep the per-instance serialized path, which is correct because only one
  server operation is ever in flight.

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

- The production server handle now exposes the data plane it already owns, so
  background jobs and scheduled tasks no longer have to reach past it.

  `server.kora` gives server-side callers `apply`, `query`, and `findById` through
  the exact validated pipeline sync uses (Tier 2 constraints, referential
  integrity, materialization, and fan-out to connected clients), with no HTTP
  request needed. It is the same context custom HTTP routes receive as
  `request.kora`, so a job and a request share one code path.

  `server.getLiveBlobRefs()` returns every blob reference still reachable from a
  live record, which is the live set for a scheduled mark-and-sweep: pair it with
  `collectBlobGarbage` from `@korajs/store` to reclaim orphaned central blob bytes.

  `maxOperationBytes` and `maxOpsPerMinute` are now settable on
  `KoraSyncServerConfig` (and therefore via `createProductionServer({ syncOptions })`),
  so one payload-size cap and one per-client rate cap apply to every connected
  session instead of being configured session by session.

  Every apply rejection now carries a `retriable` flag through a single shared
  taxonomy (`OperationRejection`, `isRetriableRejection`): `true` for transient
  conditions like a rate limit, `false` for permanent ones like a constraint or
  referential conflict. This is the same `retriable` flag the sync protocol already
  sends clients on the wire, so server-side callers and remote clients read one
  classification. See the new "Production server" guide for the central-blob +
  scheduled-GC example.

- Compose atomic operations in the server's materialized view so it matches what
  clients converge to.

  Previously the server materialized records by last-write-wins over each operation's
  resolved `data`, and did not persist the atomic-op intent (`op.increment`,
  `op.max`, `op.min`, `op.append`, `op.remove`). Concurrent, independent atomic writes
  to the same field — two offline clients each incrementing a shared counter, then
  syncing — collapsed to a single winner in the server's view (materialized reads and
  initial-sync hydration), even though clients converge to the composed result.

  The server now persists atomic-op intent alongside each operation and composes it
  during materialization. Per field, an atomic op composes onto the running value when
  the previous writer on that field was an atomic op of the same type (a same-type
  chain: increments sum, maxes take the max, appends accumulate); any other write,
  including the first atomic write after a plain set, resolves by last-write-wins. This
  mirrors the client merge engine, so the server's materialized value equals the
  clients' converged value. Verified end to end against real client devices syncing
  through the server (`@korajs/test`), plus SQLite and Postgres persistence.

  Details:

  - `@korajs/core` exports `applyAtomicOp(currentValue, atomicOp)`, the single source
    of truth for atomic-op semantics that both the client write path (`resolveAtomicOp`)
    and the server materialization use.
  - The SQLite and Postgres operation logs gain a nullable `atomic_ops` column, added
    by a backward-compatible migration. Existing rows read as "no atomic ops" and keep
    materializing by last-write-wins exactly as before, so no data migration is required.
  - Materialization now orders operations by full HLC total order (wallTime, logical,
    nodeId), matching `HybridLogicalClock.compare`, so composition and last-write-wins
    see operations in the order the merge engine converges them.

  Operations that carry no atomic-op intent (the common case) materialize exactly as
  before.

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

- Make relay delivery durable across reconnects, closing the remaining window in the
  reliable-relay fix.

  Reliable relay retransmits unacknowledged relay batches while the connection stays up,
  but a relay dropped just before the client disconnected was lost with the session
  (and delta sync on reconnect could not recover it, because a later operation had
  advanced the client's version vector past the missing one). The server now buffers a
  disconnecting client's unacknowledged relay operations by node id and, when that client
  reconnects and reaches streaming, replays them through the normal relay path (re-filtered
  by the reconnected session's current scope). The buffer is deduped by operation id,
  bounded per node, and expired by age so a client that never returns cannot grow it.

- Make server-to-client relay reliable, closing a lost-operation bug under a lossy
  transport.

  Real-time relay was fire-and-forget: if the transport dropped a relayed operation
  batch, the client never received it. Because a later operation from the same node
  still advanced the client's version vector past the missing one, delta sync on the
  next handshake would never re-send it, so the operation was lost and that client
  diverged permanently (a violation of the "no operation is ever lost" guarantee).

  The server now tracks each relay batch until the client acknowledges it (clients
  already ack every applied batch by messageId) and retransmits anything still unacked
  on a periodic tick. Redelivering an already-applied operation is harmless because
  clients dedup by content-addressed id. The pending set is bounded per session and
  cleared on close.

  Note: this closes the common case where the connection stays up while individual
  messages drop. A drop immediately followed by a reconnect (before retransmit) is not
  yet covered — that requires delivery tracking durable across reconnects, tracked
  separately.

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

- SQL identifiers are now quoted everywhere they are generated, so a collection or
  field name that is valid JavaScript always produces valid SQL. camelCase
  (`formResponses`), PascalCase (`UserProfiles`), and names that happen to be SQL
  reserved words (`order`, `select`) now work end to end across the client store,
  both server stores, migrations, and CLI-generated migration files. Previously a
  camelCase collection was rejected at `defineSchema` and a reserved-word name
  produced a runtime SQL syntax error.

  A new `quoteIdent` helper is exported from `@korajs/core`. Schema validation
  still fails fast for genuinely malformed names (empty, or containing characters
  that are not letters, numbers, or underscores). Existing all-lowercase schemas
  are unaffected: quoting a lowercase identifier is a no-op in both SQLite and
  Postgres.

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/sync@1.0.0-beta.5
  - @korajs/core@1.0.0-beta.5
  - @korajs/merge@1.0.0-beta.5

## 1.0.0-beta.0

### Minor Changes

- Reclaim storage from blobs no record references any more. Blob bytes are content-addressed and deduplicated, so a blob can outlive the record that created it (and be shared by several records); garbage collection frees the truly orphaned bytes without touching shared ones.

  - `@korajs/store` adds `collectBlobGarbage(store, liveRefs, { dryRun })`, a mark-and-sweep collector. The live set is closed over the reference graph — each live `BlobRef` retains its blob hash, its manifest hash, and every chunk hash the manifest names — so a chunk still referenced by any surviving blob is kept. Mark-and-sweep (not reference counting) is deliberate: it is correct under concurrent edits and CRDT merges, where counts are fragile. The `ContentAddressedBlobStore` interface gains `list()`, implemented by the memory, OPFS, and filesystem stores. `extractBlobRefs(record)` pulls the references out of a materialized record.
  - `korajs`: `app.blobs.gc()` sweeps the local blob store against the live records in every collection that has a `blob` field. `{ dryRun: true }` previews what would be collected. Returns a summary (scanned, live, collected, and the collected hashes).
  - `@korajs/server`: `KoraSyncServer.getLiveBlobRefs()` returns the live references across all server-side records, so a self-hosted server can GC its central blob store by passing them to `collectBlobGarbage`.

  Proven end to end: an orphaned blob is collected after its record is deleted (client and server), a blob is kept while still referenced, and a chunk shared by a surviving blob is never collected.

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

- Add a scoped, validated data-plane context to custom HTTP routes (`request.kora`).

  `httpRoutes` handlers now receive a `kora` context on the request so server-side REST endpoints stop bypassing the guarantees the sync path enforces:

  - `kora.apply(mutation, { scope })` builds a server-originated operation and runs it through the same pipeline as sync — Tier 2 constraint validation, referential integrity and cascade side effects, materialization, and fan-out to connected clients. When a `scope` is supplied, a mutation whose resulting record falls outside it is rejected with `SCOPE_VIOLATION` instead of being written.
  - `kora.query(collection, { scope, ...options })` and `kora.findById(collection, id, { scope })` read materialized state and, when a scope is supplied, only return records inside it.
  - Mutations are serialized so concurrent requests cannot race on server sequence-number allocation.

  `KoraSyncServer` gains a public `applyLocalOperation(op)` that applies a server-originated operation through the validated pipeline and relays it to connected clients (each session still applies its own per-scope visibility filter). Previously the only way to create data from a REST handler was to write to the store directly, which skipped constraints, referential integrity, scope, and live fan-out.

### Patch Changes

- Package export hygiene and auth secret-handling hardening.

  - Every published package now exposes `./package.json` in its `exports` map. Previously `require.resolve('@korajs/core/package.json')` (and the same for every other package) failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, which breaks tooling that reads a package's manifest or version at runtime.
  - `createKoraAuthServer` now warns loudly when it falls back to an ephemeral random JWT secret outside production, so a deployment that never set `NODE_ENV=production` no longer silently regenerates its signing key on every restart (which invalidates all existing tokens) without any signal.
  - `KORA_AUTH_SECRET` set to an empty or whitespace-only string is now treated as unset rather than as an invalid secret, so it triggers the intended dev fallback / production guard instead of crashing `TokenManager` with a "secret too short" error.

- Fix `createProductionServer` silently dropping POST/PUT/PATCH request bodies for `httpRoutes` handlers on some Node.js versions, and stop a single throwing route handler from crashing the entire server process.

  - `readBodyBuffer` now explicitly calls `req.resume()` (guarded by `req.readableFlowing`) after attaching its `data`/`end` listeners, and handles stream `error` events, so the request body reliably reaches `httpRoutes` handlers instead of resolving as an empty buffer.
  - The HTTP request listener passed to `http.createServer` is no longer an unawaited `async` callback. A thrown or rejected error inside a route handler is now caught and turned into a clean `500` response instead of becoming an unhandled promise rejection that takes down the whole process.
  - `@korajs/auth`'s built-in auth routes (`handleSignIn`, `handleSignUp`), `isValidEmail`, `sanitizeName`, `verifyJwt`, and the org routes' email validation now guard against non-string/undefined fields at runtime instead of assuming the compile-time `string` type holds for real network input, returning `400`/`401` responses instead of throwing.

  Signup/signin requests built on `httpRoutes` were reaching handlers with `body: undefined`, causing `TypeError`s that crashed the server.

- Multi-tenant sync guardrail, and keep the Node SQLite adapter out of browser bundles.

  - `@korajs/server` now warns (once per auth provider) when an authenticated session resolves to no sync scopes at all. With a real auth provider configured, "no scopes" means every user syncs every other user's data, so this surfaces a silent cross-tenant exposure. The warning is intentionally skipped for local-first apps (no auth provider) and for `NoAuthProvider` (dev/testing), where unscoped sync is the intended behavior. The message is explicit that declaring `sync` rules in the schema is not sufficient on its own: the per-user scope values must come from the auth provider (for example `KoraAuthProvider`'s `resolveScopes`).
  - `korajs`'s adapter resolver no longer lets the Node-only `better-sqlite3` adapter branch get pulled into browser bundles. The dynamic import specifier is now assembled at runtime so bundlers cannot statically follow it, while remaining a real `import()` that still resolves under Node and test runners. Previously a browser build of an app using `korajs` would drag `better-sqlite3` and its native bindings into the graph, forcing apps to add a manual alias/shim to exclude it.

- Updated dependencies
- Updated dependencies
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
  - @korajs/sync@1.0.0-beta.0

## 0.6.1

### Patch Changes

- Updated dependencies [5d2afa8]
  - @korajs/sync@0.6.1

## 0.6.0

### Minor Changes

- Public beta 0.6.0: Vue 3 and Svelte 5 bindings with shared QueryStore, sync-status controller, and richtext controller; `@korajs/core/bindings` shared types; `@korajs/auth` org hooks and providers for React/Vue/Svelte; presence/collaboration hooks; CLI scaffolds; `korajs/vue` and `korajs/svelte` meta-package re-exports; Svelte component precompile and KoraProvider context bridge fix.

### Patch Changes

- Updated dependencies
  - @korajs/core@0.6.0
  - @korajs/merge@0.6.0
  - @korajs/sync@0.6.0

## 0.5.0

### Minor Changes

- b909e5a: v0.5 internal beta: structured apply results and sync apply-failure events, audit trace export, benchmark gates in CI, release-gate script, and E2E fixture hardening (SQLite worker + local multi-tab Playwright project).

### Patch Changes

- Updated dependencies [b909e5a]
  - @korajs/core@0.5.0
  - @korajs/merge@0.5.0
  - @korajs/sync@0.5.0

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
  - @korajs/sync@0.4.0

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
  - @korajs/sync@0.3.1

## 0.3.0

### Patch Changes

- 6a05e88: Performance: Replace O(n²) topological sort with binary heap in @korajs/core (19x faster sync for large operation sets).

  New: @korajs/auth package with sessions, TOTP MFA, organizations, RBAC, passkeys, encrypted tokens, and E2E operation encryption (912 tests).

  New: Full Preact-based DevTools UI panel with sync timeline, conflict inspector, operation log, and network status.

  Docs: Comprehensive documentation refinement — added API references for merge, sync, auth, and devtools; added authentication guide; expanded sync configuration guide; updated all package descriptions.

- Updated dependencies [6a05e88]
  - @korajs/core@0.3.0
  - @korajs/sync@0.3.0

## 0.1.2

### Patch Changes

- Fix template path resolution in create-kora-app and add package READMEs
- Updated dependencies
  - @korajs/core@0.1.2
  - @korajs/sync@0.1.2

## 0.1.0

### Minor Changes

- Initial release

### Patch Changes

- Updated dependencies
  - @korajs/core@0.1.0
  - @korajs/sync@0.1.0
