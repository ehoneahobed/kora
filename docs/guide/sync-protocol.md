---
title: Sync Protocol
description: "The Kora.js sync protocol v2: message flow, content-hash v2 ids, the encryption envelope, delivery watermark, heartbeats, verification, the protobuf field table and version compatibility."
---

# Sync Protocol v2

This page is the reference for what travels between a Kora client and the sync server. You do
not need it to build an app; it is for operators, protocol implementers and anyone debugging a
deployment. Kora 1.0.0-beta.13 and later speak **protocol 2**. Kora 1.0.0-beta.12 and earlier
speak protocol 1, which servers refuse from 1.0.0-beta.15.

Protocol 2 is one wire bump carrying every wire change of the remediation programme:

- **Content-hash version 2.** New operation ids also cover `previousData`, `sequenceNumber`,
  `causalDeps` (as a set) and `schemaVersion`. `hashVersion` travels with each operation and is
  verified on receive.
- **Encryption envelope v2.** Ciphertext lives in `op.encrypted`, bound to the operation by
  AES-GCM additional data, and keys come from a server-stored wrapped keyring. See
  [Sync Encryption](/guide/sync-encryption).
- **Sequence reservation.** A protocol-2 client reserves each operation's sequence number in the
  same local transaction that writes it, so it never puts two operations under one
  `(nodeId, sequenceNumber)`.
- **Server-authored metadata.** `authoritativeNodeIds` and `revokedAuthoritativeNodeIds` in the
  handshake response; `foldState` on scope-entry operations.

The constants live in `@korajs/sync`: `SYNC_PROTOCOL_VERSION` (2), `INVALID_OPERATION_ID`,
`PLAINTEXT_REJECTED` and `PROTOCOL_VERSION_UNSUPPORTED`.

## Message flow

```
Client                                      Server
  |--- handshake (vector, watermark, scope) -->|  refused: every other message before it
  |<-- handshake-response (accepted scopes) ---|
  |<-- encryption-key-* (encrypted apps) ----->|  keyring side channel
  |--- operation-batch (own missing ops) ----->|
  |<-- acknowledgment / operation-rejected ----|
  |<-- operation-batch (base..max delivery) ---|  delivery stream, chained
  |--- acknowledgment (deliverySequence) ----->|
  |<-- heartbeat (every 25 s) -----------------|
  |--- device-status (when it changes) ------->|  only to a server that accepts it
  |    awareness-update, yjs-doc-update, blob-chunk-* (side channels, scoped)
```

- **The handshake comes first.** The server refuses every other message until an authenticated
  handshake has completed (`HANDSHAKE_REQUIRED`), on WebSocket and HTTP long-poll. A connection
  has `handshakeTimeoutMs` (default 10 s) to send it, in a message of at most
  `maxHandshakeBytes` (default 1 MiB).
- **Uploads (client to server)** are decided by version vectors: the client sends the operations
  of its own nodes that the server's vector does not cover, in causal order, in batches of
  `batchSize` (default 100; the server refuses batches over `maxOpsPerBatch`, default 1000, with
  `BATCH_TOO_LARGE`).
- **Downloads (server to client)** are a gap-free delivery stream (below).
- **Device health.** A client sends `device-status` (counts and a failure code only: whether
  delivery is blocked and its code, operations quarantined, writes pending and held, local
  durability) once per session and whenever one changes, debounced, and only to a server whose
  handshake response set `acceptsDeviceStatus`. Servers that record it show it in operator
  insights.
- Each operation the server refuses is answered with `operation-rejected` (operation id, code,
  message, `retriable`); the rest of the batch is acknowledged. Connection-level problems are
  `error` messages. A `NODE_ID_CLAIMED` error from a beta.14 server also carries
  `nodeOwnership` (`'other-principal'` or `'unowned'`), which protobuf carries in its residual
  field.

## Delivery watermark

Every stored operation has a monotonic **delivery sequence**. Each client persists a **delivery
watermark** per view (scope plus query subsets): the highest delivery sequence up to which it
has applied, or durably quarantined, every in-scope operation with no gap.

- Server batches chain `baseDeliverySequence -> maxDeliverySequence`. The client applies a batch
  only when its watermark equals the base, and advances it only after the batch is fully applied.
  The batch's operations, the quarantine rows of the ones it could not apply and the watermark
  advance commit in ONE storage transaction (each operation in its own savepoint), so a crash
  leaves the whole batch with its watermark or none of it. A batch that cannot be fully applied
  (a retriable failure) is rolled back and applied operation by operation, which stops the
  watermark at the batch's base as before; so do batches with an access narrowing or a
  retraction of a record that has unsent writes. A dropped or failed batch stalls the watermark
  and is re-sent; nothing is skipped.
- The handshake reports the watermark (`lastDeliverySequence`), and the server resumes just after
  it. A server whose log was rolled back (a restore) reports `serverMaxDeliverySequence` below the
  client's watermark; the client then resets to 0 and resyncs.
- Each delivery batch carries `deliveryAnchor`: the id of the newest operation in the server's log
  at or below `maxDeliverySequence`. The client keeps it with the watermark it advanced to and
  reports it at handshake (`lastDeliveryAnchor`, and `acceptedScopeAnchor` for the accepted view),
  only while it belongs to exactly the reported watermark. A server holding another operation at
  that position was rewound and written past it again (any restore, including a database-level
  one), and resyncs the client from 0 through the same advertised-frontier reset.
- `acceptedScopeKey` and `acceptedScopeWatermark` resume an auth-scoped client's accepted view
  after a reconnect instead of restarting it.
- A device's first sync of a view (watermark 0, at least 2000 server operations, more than one
  batch) can be staged: the client applies the batches into a scratch in-memory replica through
  the same batch path and merges it into the live database once, writing the live watermark and
  completion mark in the merge. Until then nothing staged is live, so a crash or reload resumes
  from the live watermark. This is client-side only (`sync.bulkReplication`); the wire is the same.
- First sync streams in chunks with backpressure: the server pauses a client's stream above
  `deliveryHighWaterBytes` (1 MiB) and disconnects a consumer that leaves more than
  `maxBufferedBytes` (32 MiB) unsent.
- Live delivery chains from a send cursor; unacknowledged batches are retransmitted on a timer
  (`relayRetransmitIntervalMs`, 2 s).
- A batch's `retractions` (records leaving the client's view, `scopeExit: 'retract'` and access
  rules) are part of the stream. Each carries `afterOperations`, the number of the batch's
  operations before it, and the client applies operations and retractions in that order: a
  record inserted and moved out of the view in one batch ends hidden, and one that leaves and
  comes back ends visible. A client declares this with `orderedRetractions` in its handshake.
  For a client that does not (1.0.0-beta.14 and older apply every retraction before the batch's
  operations), the server cuts the batch before a retraction whose record has an earlier
  operation in it. A client without the watermark gets relays instead: a relay that retracts a
  record waits until every earlier relay carrying an operation of that record is acknowledged,
  and later relays wait behind it. A client that stops acknowledging is disconnected; its
  unacknowledged relays go to a per-instance buffer (newest 5000 operations per device,
  5 minutes) that is re-relayed when it reconnects.
- Delivery batches carry `operationSequences` (each operation's delivery sequence; a scope
  entry's is its trigger's + 0.5) and each retraction its `deliverySequence`. A retracted
  record's visibility follows delivery order: whichever is later, its latest delivered
  operation or its latest retraction, decides. So a quarantined insert replayed after its
  record's retraction stays hidden, a duplicate re-delivery of an earlier operation does not
  show it, and any operation delivered after the retraction (a scope entry, an update, an
  insert onto the existing record) shows it again. A stream that restarts lower (another view,
  a rollback, `forceFullResync`) moves the earlier run's positions before itself, so the new
  run decides. Without positions (relays, older servers) the earlier rule holds: a new insert
  or a scope entry shows the record, an update or a duplicate does not.
- An insert onto an existing record (an explicit-id server write) enters or leaves a scope like
  an update: it gets a scope entry, or a retraction.
- `KoraSyncServer.forceFullResync({ userId })` (or `{ nodeId }`) restarts a device's delivery
  from 0 at its next handshake, by advertising a frontier below its watermark. A device that kept
  a record outside its view because of a bug is repaired by that replay against a fixed server;
  re-scoping is not enough, because it judges the device's own (stale) values. A device keeps a
  watermark per delivery view (scope and query subsets), so the request completes per view: each
  view restarts from 0 the first time the device streams under it after the request. A custom
  `ServerStore` must implement `requestFullResync`, `getFullResyncState` and `completeFullResync`
  together; otherwise `forceFullResync` refuses with `FULL_RESYNC_UNSUPPORTED`.

### Access narrowing

With [access rules](/guide/access-rules), the download stream follows membership changes. When it
reaches a change to the user's memberships, the server sends a re-scope unit that starts a batch:
`accessNarrowing` (per access collection, the read grant now in force, or `null` for none) and
`accessRulesKey` (the key of the read rules the device is re-scoped under), followed by scope
entries for records the user may now read. The client removes every record of those collections
that the grant no longer matches, judged on the values it holds and keeping records with unsent
writes, before it applies the batch's retractions and operations; it then keeps `accessRulesKey`
and reports it at its next handshake. A server running other read rules re-scopes the device in
full. If the store cannot apply a narrowing, delivery stops at that batch and says so
(`sync:apply-blocked`, `blockedFailure` with `ACCESS_NARROWING_FAILED`, or
`ACCESS_NARROWING_UNSUPPORTED` for a store without `applyCollectionNarrowing`), and resumes with
`sync:apply-recovered` once it applies.

### Full downloads {#full-downloads}

What a new device may read under access rules, or a device that is re-scoped in full, can be far
more than one message should hold. The server sends it in pages:

- A page is a batch with `baseDeliverySequence` equal to `maxDeliverySequence`: the device's
  watermark. The device stores it and stays where it is. The first page is the narrowing alone.
- Pages, like every delivery batch, hold at most `deliveryBatchBytes` (1 MiB) of operations. A
  larger single record goes alone. On a slow line they are smaller: see [slow lines](#slow-lines).
- The server sends a page only when the one before was acknowledged, and reads it from the database
  only then. Before each one it checks the memberships again: if what the download was planned from
  changed, the session ends with a retriable `SCOPE_CHANGED` and the download is planned anew.
- Each page carries a **provisional** `accessRulesKey` (it starts with `kora:partial:`) that says how
  far the download got. The device keeps it like any other key and names it when it reconnects, so a
  cut connection or a restarted server continues after the last page stored. The key is opaque to the
  device, and a forged one gains nothing: what is sent always comes from the rules in force.
- A device that was in step before (it joined a large group, or the rules changed) goes on receiving
  everything else between the pages, and while it waits for its turn. If it joins a second large group
  meanwhile, what comes after that waits until the first download is done.
- After the last page the ordinary stream goes on from the watermark and brings what changed
  meanwhile. The real key follows once the device's watermark is past that. Until then the device is
  not `synced`.

A download that fits one batch is sent as one, with the stream's first batch.

A server sends a limited number of paged downloads at once (`fullDownloads`); the others wait their
turn. A device that waits stays connected, uploads its own writes, and shows `syncing`.

The design note is `docs/design/durable-delivery.md` in the repository.

### Records that name others {#placeholders}

A relation field may name a record the device does not have: it was deleted (`onDelete: 'no-action'`),
the user may not read it, or it is still to come. The device's database refuses a reference to nothing,
so the server sends a **placeholder** first: an insert from the node `kora:scope-entry` with empty `data`,
at delivery position 0, whose fold state makes a hidden row. No query, join or include returns it, and
it is `null` where you follow the relation, as on a device that saw the record go. It says no more than
the id in the field that names it. When the record comes later (its group is joined, or it is restored)
it takes the place of the hidden row.

This holds for everything a device is sent, so your app needs no rule for it: a record the user may
read arrives, whatever it names. Do not expect the named record to be there.

## Quarantine

An operation the client cannot apply yet is not dropped. It is stored in `_kora_unapplied_ops`
(and the watermark passes it) when:

| Code | Cause | Applies on a replay once |
|------|-------|---------------|
| `DECRYPT_FAILED` | no key, a wrong key (`KEY_ID_MISMATCH`), a plaintext op under encryption (`PLAINTEXT_REJECTED`), a protocol-1 encrypted payload (`LEGACY_ENCRYPTED_PAYLOAD`) | the keyring unlocks or gains the key (replayed at once) |
| `INVALID_OPERATION_ID` | the id is not the content hash it declares | never (kept for inspection) |
| `SCHEMA_TRANSFORM_UNAVAILABLE` / `SCHEMA_TRANSFORM_INVALID` | no transform path to this client's schema version, or a transform broke its contract | the app upgrades |
| `REMOTE_CLOCK_DRIFT`, `INVALID_TIMESTAMP_FIELDS` | the operation is stamped too far in the future | time catches up |
| `FOLD_STATE_INVALID` | the record's merge state cannot take it even after one re-fold | an upgrade |
| `REFERENTIAL_INTEGRITY` | not appliable in this view (a child whose parent is outside it) | the parent is present |

The quarantine is replayed on every start and whenever the keyring gains keys (and on demand
with the sync engine's `retryQuarantinedOperations()`); each quarantine and release is an event
(`sync:apply-failed`, `sync:apply-recovered`). A failure that may be
transient (a busy database) instead **stalls** delivery (`sync:apply-blocked`, status
`blockedFailure`) and the server re-sends.

## Liveness

- The server pings every WebSocket every `heartbeatIntervalMs` (25 s) and terminates a connection
  that leaves two pings unanswered.
- Browsers cannot see pings, so a client that sets `supportsHeartbeat` also receives an
  application `heartbeat` message every `appHeartbeatIntervalMs` (25 s, announced as
  `heartbeatIntervalMs` in the handshake response). A client that hears nothing for about 2.5
  intervals treats the connection as dead and reconnects.
- A reconnect succeeds only once the new session reaches streaming. The backoff starts at
  `reconnectInterval` (1 s), doubles up to `maxReconnectInterval` (30 s) with 25% jitter, and
  resets only after a connection stayed up for 10 s.
- A server that does not answer the handshake within 60 s is given up, and the client retries. It then waits twice as long each time, up to 8 minutes, until a server answers.

### Slow lines {#slow-lines}

A client hears nothing until a message is complete, so a message that takes longer than its patience
(62.5 s) would never arrive. The server therefore sizes delivery batches and pages by the line: the
first one to a device holds 64 KiB, and later ones what the device stores in about 5 seconds, from one
record up to `deliveryBatchBytes`. It remembers the size while the device reconnects. It sends a batch
again only when the first copy arrived and was not acknowledged, never because it is still on its way.

A single record that the line cannot carry in that time cannot be delivered. The device keeps
what it has and stays `syncing`, and the server logs `session.record_too_large_for_line` with the record.
Keep large content in blobs, which are sent in chunks, or raise
`appHeartbeatIntervalMs` together with `heartbeatIntervalMs`.

## Handshake fields

| Message | Field | Meaning |
|---|---|---|
| `handshake` | `protocolVersion` | `2`. Absent means protocol 1 (Kora 1.0.0-beta.12 and earlier), which the server refuses. |
| `handshake` | `nodeId`, `versionVector`, `schemaVersion` | The device's node, what it holds, its schema version. |
| `handshake` | `authToken` | The credential, unless the transport sends it out of band. |
| `handshake` | `syncScope`, `syncQueries` | What the client asks for; the server's grant can only be narrowed by it. The client sends at most 500 query views; the server refuses more than `maxSyncQueries` (default 1000, `SYNC_QUERIES_LIMIT`) or a malformed list (`INVALID_SYNC_QUERIES`). |
| `handshake` | `lastDeliverySequence`, `acceptedScopeKey`, `acceptedScopeWatermark` | Where the delivery stream resumes. |
| `handshake` | `lastDeliveryAnchor`, `acceptedScopeAnchor` | The delivery anchors that go with those watermarks (see [Delivery watermark](#delivery-watermark)). |
| `handshake` | `accessRulesKey` | The read rules the device was last fully re-scoped under, or how far a [full download](#full-downloads) got (access rules). |
| `handshake` | `pagedDownload` | Capability: the client stores the pages of a [full download](#full-downloads) as they come. A client without it (beta.15 and earlier) is sent pages too, each with a narrowing that narrows nothing, which has the same effect there. |
| `handshake` | `scopeExitPolicy` | `'retract'` when the app set `scopeExit: 'retract'`. |
| `handshake` | `supportsScopeDisjunction`, `orderedRetractions` | Capabilities (beta.15): the client reads `$or` grants (without it, a grant with `$or` is refused `CLIENT_TOO_OLD`), and applies retractions at their stream position. |
| `handshake` | `nodeToken` | An anonymous device's secret for its node id. |
| `handshake` | `supportsHeartbeat`, `sequenceReservation` | Capabilities; a protocol-2 client always sends `sequenceReservation: true`. |
| `handshake` | `supportedWireFormats` | Always `['json']`: protobuf is never negotiated (below). |
| `handshake-response` | `accepted`, `rejectReason`, `supportedSchemaMin/Max` | The verdict. |
| `handshake-response` | `acceptedScope`, `acceptedDownlinkScopes`, `acceptedUplinkScopes` | The scopes the server granted. |
| `handshake-response` | `serverTime`, `serverMaxDeliverySequence`, `heartbeatIntervalMs`, `blobStorageEnabled`, `blobPossessionProof`, `nodeToken`, `protocolVersion` | Session facts. |
| `handshake-response` | `acceptsTimestampsThrough` | Only when the log holds a timestamp further ahead than the server accepts new ones: the newest it holds, up to which it goes on accepting (see [Clock integrity](/guide/clock-integrity#when-the-server-s-clock-was-wrong)). |
| `handshake-response` | `acceptsDeviceStatus` | The server records device health; the client may send `device-status`. |
| `handshake-response` | `authoritativeNodeIds` | The explicit authoritative node ids: legacy server ids (from before beta.13) and configured extras. Every `kora:server:` id is authoritative by its prefix whether listed or not. Clients keep the union of every id they learn and re-fold affected records when it grows. |
| `handshake-response` | `revokedAuthoritativeNodeIds` | Explicit ids the deployment revoked (permanent): clients drop them for good and re-fold. |
| `handshake` | `supportsHistoryEpoch`, `historyEpoch` | The client follows [history epochs](#history-epoch), and the one it last rebased onto. |
| `handshake-response` | `historyEpoch` | Names the history the server holds. Sent only to a client that follows epochs, when the server declares one. |
| `handshake-response` | `acceptsResuppliedHistory` | With `historyEpoch`: the server also takes back lost operations of other nodes. Absent, the client sends back only its own node's. |
| `handshake` | `probeOperationIds` | At most 500 operation ids of a node the client's database retired (below): which does the server store? |
| `handshake-response` | `operationProbe` | `{ stored }`: the asked ids the server stores. Absent when nothing was asked, the question was malformed or oversized, or the server predates it. |

### Retired nodes (shared browsers)

A database namespaced by its user (`store.namespaceByAuthUser`) whose pinned node moved retires
the previous node: the user's device id changed, typically because the browser is shared between
accounts and each account now signs in with a device id of its own. beta.12 gave every account on
a browser the same device id, so two users' databases may have authored under the retired node,
each numbering from 1: the server's version-vector entry for it says nothing about which of THIS
database's writes the server holds. A retired node is never used for a session, adopted or handed
over. At a handshake of the store's own node the client asks about the retired node's operations
above its settled prefix (`probeOperationIds`, oldest first, never one refused for good); the
stored ones are settled, and the rest are re-authored under the store's own node (new content ids,
causal deps rewritten, `sync:operations-rewritten` with reason `node-rotation`) and upload in that
session. A server that does not answer leaves them pending: nothing is re-authored without its word.

Every operation of the retired node above its settled prefix is asked about, queued or not:
beta.12 dropped the queue entry of a write it wrongly counted as synced (the shared node's vector
entry, raised by the other database, covered it). Only an operation this database recorded as
received under one of its own node ids (from this release on) is the other database's: it is
settled, never re-authored. A beta.12 database recorded nothing, and needed nothing: a beta.12
server never delivered a session's own node back to it, so what it holds under that node it wrote.

A node the database knows only from its outbound queue (registered at open because queue
entries named it as their author, never the database's own node) is asked about the same way.
beta.12 put operations a tab RECEIVED from the user's other device into its queue when it
reloaded, so after the upgrade that device's node read as this database's unassigned held
writes. At a handshake of the store's own node the client asks by id (at most 500 per
handshake); the operations the server stores are settled (`sync:local-node`, action
`queue-settled`), and only those: an operation the server lacks stays held as before, so an
unsent write is never settled. The re-authored
operations, their outbound-queue entries and a persisted old-to-new id map (causal deps of a later
batch follow it) are written in one transaction. Tabs pinned to a node hold its Web Lock in shared
mode, and the repair takes it exclusively from the question to the re-authoring: a retired node a
tab still has open (writing, and uploading, under it) is not asked about until that tab is gone.

No device may hand-shake with a `kora:` node id, the server's node id or any authoritative id,
current, legacy or revoked (`INVALID_NODE_ID`, not retriable). A protocol-1 client is refused
before authentication (`PROTOCOL_VERSION_UNSUPPORTED`, not retriable), and the server logs
`session.protocol_refused` with its node id. Update that app to Kora 1.0.0-beta.13 or later.

### History epoch

A server may name the history its database holds (`historyEpoch`); the value changes when the
database is replaced by another copy of itself (see
[Name the history](/guide/backup-restore#name-the-history-historyepoch)). When a client that follows
epochs reports another value, or none:

1. The server ignores every position in the handshake and streams from delivery sequence 0. It
   answers a non-empty `operation-batch` with the retriable error `REBASE_REQUIRED`.
2. The client resets every view's watermark, stores the new epoch durably, and confirms it with an
   `acknowledgment` of the handshake response that carries `historyEpoch`.
3. The client sends `history-offer` messages: `offered` maps node ids to operation ids, at most 500
   in all. Of its own nodes it offers what the earlier history had acknowledged, of others all it
   holds. The server answers each with a `history-answer` (`offerId`, `missing`): the ids it neither
   stores nor has decided on. With `retryAfterMs` the offer was over the rate limit and is repeated.
4. The client sends the missing operations (other nodes' only if the handshake response set
   `acceptsResuppliedHistory`) in `operation-batch` messages with `resupply: true`, in
   timestamp order, waits for each acknowledgment, and offers them again until none is missing. Only
   in such a batch does the server accept operations of another node. A refusal of one of those is
   not remembered, so its author can still upload it.
5. The client's own unacknowledged operations follow as usual.

Steps 3 and 4 are repeated in the next session if they were interrupted. The new messages and fields
are sent only between a client and a server that both know them.

## Operation fields

| Field | Type | Hashed (v2) | Notes |
|---|---|---|---|
| `id` | string | | SHA-256 content hash of the canonical body. |
| `nodeId`, `type`, `collection`, `recordId` | string | yes | |
| `data`, `previousData` | object or `null` | yes | Canonical JSON (see [Schema Design](/guide/schema-design#how-values-are-normalized)). |
| `timestamp` | `{ wallTime, logical, nodeId }` | yes | HLC. |
| `sequenceNumber` | number | yes | Unique and gap-free per node. |
| `causalDeps` | string[] | yes (as a set) | |
| `schemaVersion` | number | yes | |
| `hashVersion` | `1 \| 2` | domain tag | Absent means 1. Persisted on the client and every server store. Operations whose id is not a content hash (server side effects, constraint corrections, scope entries) never declare it. |
| `atomicOps`, `transactionId`, `mutationName` | | | Ride inside the data JSON. |
| `fieldVersions`, `foldState` | | no | Server-authored (scope entries). The server strips them from every device upload. `foldState` is redacted of removed array elements and deleted object keys; see `docs/design/server-fold-authority.md`. |
| `encrypted` | envelope | no | `{ v: 2, alg, keyId, keyVersion, data, previousData, atomicOps? }`, each member `{ iv, ct }`. `data` is then `null` or the cleartext fields; the id is the v2 hash of the plaintext. Every server store keeps it verbatim and relays it. |

## Verification

| Where | What | On mismatch |
|---|---|---|
| Server ingest | A plaintext operation declaring `hashVersion: 2` is verified as uploaded, after authorization, timestamp and size checks, before validators and transforms. An operation without `hashVersion` is verified as a version-1 hash. An unknown version fails closed. Encrypted operations cannot be verified by the server (no plaintext). | `INVALID_OPERATION_ID`, not retriable; never stored or relayed. |
| Server ingest, duplicates | An upload reusing a stored id is a duplicate only when every hashed field is equal. | `FORGED_DUPLICATE`, not retriable, no effect; logged, emitted (`sync:forged-duplicate`) and counted. |
| Client, after decryption | Encrypted operations always; plaintext operations declaring version 1 or 2. Reserved `kora:` system nodes are exempt. | Quarantined (`INVALID_OPERATION_ID`), never released. |

Operations written by Kora 1.0.0-beta.12 and earlier stay valid. An updated device can still
upload them over protocol 2: version-1 ids are verified where beta.12's hash form can be rebuilt
(`undefined` members, binary values, a `Date` inside a json value), and any other unverifiable
id is refused (`INVALID_OPERATION_ID`).

Local rewrites of a version-2 operation before it is shared (clock rebase, node rotation,
`SEQUENCE_CONFLICT` renumbering) re-hash it; never-sent operations naming it in `causalDeps` are
rewritten in the same transaction.

## Wire format

JSON on every transport. `ProtobufMessageSerializer` is lossless for every message type (members
without a native slot ride in field 49, `extJson`), but it is **not negotiated**: clients advertise
`supportedWireFormats: ['json']` and the server reports the format its transport frames with. Use
protobuf only as an explicit choice on both ends of a transport you control. Encryption-key
messages are always JSON. WebSocket messages of 1 KiB or more are compressed with
permessage-deflate unless the server disables it.

### Protobuf field table

Envelope (`SyncEnvelope`):

| # | Field | Type | # | Field | Type |
|---|---|---|---|---|---|
| 1 | `type` | string | 26 | `operationId` | string |
| 2 | `messageId` | string | 27 | `collection` | string |
| 3 | `nodeId` | string | 28 | `recordId` | string |
| 4 | `versionVector` | repeated `{1 key, 2 value}` | 29 | `lastDeliverySequence` | int64 |
| 5 | `schemaVersion` | int32 | 30 | `baseDeliverySequence` | int64 |
| 6 | `authToken` | string | 31 | `maxDeliverySequence` | int64 |
| 7 | `supportedWireFormats` | repeated string | 32 | `deliverySequence` | int64 |
| 8 | `accepted` | bool | 33 | `serverMaxDeliverySequence` | int64 |
| 9 | `rejectReason` | string | 34 | `acceptedScopeJson` | string |
| 10 | `selectedWireFormat` | string | 35 | `acceptedDownlinkScopesJson` | string |
| 11 | `operations` | repeated `SyncOperation` | 36 | `acceptedUplinkScopesJson` | string |
| 12 | `isFinal` | bool | 37 | `retractionsJson` | string |
| 13 | `batchIndex` | uint32 | 38 | `scopeExitPolicy` | string |
| 14 | `acknowledgedMessageId` | string | 39 | `nodeToken` | string |
| 15 | `lastSequenceNumber` | int64 | 40 | `blobPossessionProof` | bool |
| 16 | `errorCode` | string | 41 | `throttled` | bool |
| 17 | `errorMessage` | string | 42 | `retryAfterMs` | int64 |
| 18 | `retriable` | bool | 43 | `acceptedScopeKey` | string |
| 19 | `serverTime` | int64 | 44 | `acceptedScopeWatermark` | int64 |
| 20 | `requestId` | string | 45 | `sequenceReservation` | bool |
| 21 | `hash` | string | 46 | `authoritativeNodeIds` | repeated string |
| 22 | `chunkBytes` | string (base64) | 47 | `protocolVersion` | uint32 |
| 23 | `hasBytes` | bool | 48 | `revokedAuthoritativeNodeIds` | repeated string |
| 24 | unused, never reuse | | 49 | `extJson` | string (`{ set?, unset? }`) |
| 25 | `blobStorageEnabled` | bool | 50 | `acceptsTimestampsThrough` | int64 |

Operation (`SyncOperation`, envelope field 11):

| # | Field | Type |
|---|---|---|
| 1-5 | `id`, `nodeId`, `type`, `collection`, `recordId` | string |
| 6, 7 | `dataJson`, `previousDataJson` | string |
| 8 | `timestamp` | `{1 wallTime int64, 2 logical uint32, 3 nodeId string}` |
| 9 | `sequenceNumber` | int64 |
| 10 | `causalDeps` | repeated string |
| 11 | `schemaVersion` | int32 |
| 12, 13 | `hasData`, `hasPreviousData` | bool |
| 14 | `hashVersion` | uint32 (absent = 1) |
| 15 | `foldState` | string |
| 16 | `encryptedJson` | string (envelope JSON) |

Older decoders skip unknown fields. The unused `DynamicProtobufSerializer` was removed.

## Compatibility

Upgrade sync servers first, then clients. Within protocol 2, new handshake and delivery fields
are optional: a client or server that does not know one ignores it, and a beta.15 server cuts
delivery batches for a client that does not declare `orderedRetractions`. The protocol-1 rows below
were verified against 1.0.0-beta.12 (tag `v1.0.0-beta.12`), when protocol 2 shipped, with
`node scripts/remediation/compat-beta12.mjs <beta12-build>` (clients and servers both ways,
databases upgraded in place, mixed fleets under chaos; results in
`remediation/evidence/compat-beta12.md`) and
`node scripts/remediation/protocol-v2-compat.mjs <beta12-build>`, plus the unit and integration
suites.

| Client | Server | Result |
|---|---|---|
| protocol 2 | protocol 2 | Full protocol 2: ids verified on both sides, encrypted operations stored opaquely. |
| protocol 2, beta.13 or beta.14 | beta.15 | Syncs, except where the session's grant contains `$or` or the schema declares access rules: refused at the handshake (`CLIENT_TOO_OLD`), because such a client cannot apply them. Update the app. |
| protocol 1 (beta.12) | protocol 2 | Refused at the handshake (`PROTOCOL_VERSION_UNSUPPORTED`). Update the app. |
| protocol 2 | protocol 1 | Plaintext sync converges, but an old server drops `hashVersion` (relayed operations are treated as version 1) and `op.encrypted` (encrypted sync does not work: receivers quarantine). There is no key service (`KEY_SERVICE_UNSUPPORTED`). Do not run this way: upgrade the server first. |
