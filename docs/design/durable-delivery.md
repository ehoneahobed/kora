# Design: durable, gap-free operation delivery

Code: `packages/server/src/store/*server-store.ts` (delivery sequence),
`packages/server/src/session/client-session.ts` (`sendDeliveryStream`, relays),
`packages/sync/src/engine/sync-engine.ts` (client watermark), and
`packages/sync/src/protocol/messages.ts` (wire fields). User-facing summary:
`docs/guide/sync-protocol.md`.

## Problem

Three sync failures turned out to be one: an operation could be skipped on a client while a
*position marker* advanced past it, so it was never recovered. The markers were the version
vector (max sequence per node) and the initial-sync resume cursor.

1. **Version-vector gap across reconnect.** Under a lossy transport, a relayed operation is
   dropped while a *later* operation from the same node is delivered. Applying the later one
   advances the client's vector to its sequence. On the next handshake the client reports that
   max, so a delta of `seq > reportedMax` never re-sends the dropped operation.
2. **Resume-cursor skip.** During paginated initial sync, an operation that fails to apply with
   a *retriable* error still lets the resume cursor advance past it (and later batches advance it
   further), so a resumed sync skips it.
3. **Cross-reconnect relay drop.** In-session relay retransmission recovers a dropped relay
   while the connection stays up, but a drop followed immediately by a reconnect loses the
   per-session pending set before the retransmit fires.

## Why the obvious fixes fail

- **A contiguous version-vector frontier** (report the highest gap-free sequence per node so
  gaps get re-requested) breaks scoped sync. A scoped client legitimately has per-node gaps,
  because it receives only operations for in-scope records. Its contiguous frontier per node is
  near 0, so it would re-request everything on every reconnect.
- **Freezing the resume cursor for one failed batch** does nothing, because the next successful
  batch advances it past the gap again.

Only the **server** knows each client's scope, so only the server can tell a drop-gap (must
recover) from a scope-gap (must not). The fix must be server-driven.

## How it works

The server assigns every stored operation a monotonic **delivery sequence**, separate from the
per-node `sequenceNumber` the version vector uses. Each client's server-to-client stream is the
server's operations filtered by that client's scope, in delivery-sequence order. The client
keeps a durable **delivery watermark**: the highest delivery sequence up to which it has applied
every in-scope operation with no gap. Because the stream is ordered and the watermark is
contiguous, a gap cannot form: a dropped or failed operation stops the watermark until it is
delivered and applied.

The version vector remains authoritative for the client-to-server direction (which of the
client's own operations the server still needs) and for local dedup.

### Delivery sequence

- Assigned **in commit order**. On Postgres it comes from a counter row locked inside the append
  transaction, so delivery order equals visibility order across concurrent server instances: a
  `> watermark` scan can never skip an operation that later becomes visible below the cursor. On
  the single-writer SQLite and memory stores it is an in-process counter.
- Commit order respects causal order (a dependency is committed, and so sequenced, before its
  dependent), so the delivery stream is causally ordered.
- Backup export is ordered by delivery sequence, so a restore reassigns sequences causally.

### Wire

- `HandshakeMessage.lastDeliverySequence`: the client's watermark for the current view (0 on
  first sync), plus the delivery anchor of the batch that set it.
- `OperationBatchMessage.baseDeliverySequence -> maxDeliverySequence`: batches chain. The base
  equals the previous batch's max, or the client's reported watermark for the first batch after
  a handshake. `deliveryAnchor` is the id of the newest operation in the server's log at or below
  `maxDeliverySequence`. The final page of an initial sync carries `isFinal`.
- `AcknowledgmentMessage.deliverySequence`: echoes the applied batch's max.

### Client rules

- Apply a batch only when it continues the chain (its base equals the watermark); advance to its
  max only when every operation in it is durably applied. A batch entirely at or below the
  watermark (a retransmit that crossed an acknowledgement) is re-acknowledged without being
  re-applied; one that straddles the watermark is applied whole, the part below being an
  idempotent no-op. A batch whose base is ahead of the watermark is not applied or acknowledged
  (`sync:delivery-gap`), so the server's retransmit or the next handshake redelivers the missing
  batch first.
- A delivery batch is applied in one storage transaction with its quarantine rows and its
  watermark advance (`SyncStore.applyDeliveryBatch` in `packages/sync/src/engine/sync-store.ts`). Anything that would leave it partly applied
  rolls it back and the batch is applied operation by operation instead, so the watermark still
  stops at the base. A device's large first sync of a view may be staged in a scratch replica
  (`sync.bulkReplication`); the live watermark is then written by the merge that makes the
  replica live, so a crash before it resumes from the live watermark.
- Any throw, retriable or terminal, stalls the watermark, and a failed batch is not acknowledged,
  so the server keeps re-sending it. An operation the device cannot apply yet (unknown
  collection, failed decrypt, far-future timestamp) goes to a durable quarantine and counts as
  handled; a possibly transient failure stalls delivery visibly (`sync:apply-blocked`). Nothing is
  silently dropped.

### Server rules

- At handshake, stream in-scope operations with delivery sequence above the reported watermark,
  paginated.
- During streaming, pushes resume from the client's last **acknowledged** delivery sequence, not
  the last sent, so a dropped or unapplied batch is re-included by the next push or the
  retransmit tick. Delivery batches are therefore not held in the bounded relay buffer, and
  recovery cannot be defeated by a buffer eviction.
- The watermark advances live during streaming, not only at handshake, so a reconnect resends
  only the true delta. A client's own operations are not echoed back during streaming but are
  included in a full resync.
- **Restores.** A client whose watermark is ahead of the server's frontier (the server was
  restored from a backup) is reset to a full resync. A client whose watermark is within the
  frontier but whose delivery anchor no longer matches the server's log was passed by writes
  made after a restore; it is resynced from 0 the same way. This needs no record of the restore,
  so database-level restores Kora never saw are covered too.
- **History epochs.** The anchor is a heuristic: after a restore, the operation at the client's
  position can be the same one by coincidence (its author re-uploaded it there). A server that
  declares a `historyEpoch` settles it: a client that reports another epoch is streamed from 0
  whatever its watermark and anchor say.
- On session teardown, unacknowledged relays move to a server-level buffer keyed by client node
  id (deduplicated, bounded, expiring) and are re-relayed, re-filtered by scope, when that node's
  next session reaches streaming. With the watermark this is a latency optimization, not the
  recovery mechanism.

### Views

The watermark is tracked per **view**: a deterministic signature over the active scope plus the
registered query subscriptions (`deliverySignature()`); the default view (no scope, no subsets)
is the empty signature and is stored under the bare `_kora_meta` key.

- Switching scope or subscriptions saves the outgoing view's watermark and restores the incoming
  one's (0 the first time), so each view back-fills at most once and returning to a synced view
  resumes instead of re-scanning.
- A widened, never-seen view scans from 0 because it can expose operations below the previous
  view's watermark; back-fill is deduplicated by content-addressed ids.
- View watermarks are kept under a least-recently-used cap (`MAX_DELIVERY_VIEW_WATERMARKS`, 64);
  the default and live views are never evicted, and eviction deletes the persisted row. Eviction
  is safe by construction: an evicted view back-fills from 0 when next visited.

## Records that name others

Above all else: **a device that says it is complete holds exactly the records its user may read, the
same as a device that was online all the time, whatever those records name.** If it cannot, it does not
say so, and the app is told.

A device's database checks a reference at the statement that makes it. A record that names one the
device has no row for (deleted, not the user's to read, or still to come) is refused, and the whole
batch with it. A device that was online meanwhile has a row: a delete, a retraction and a narrowing
only hide it. So every record on the watermark stream that names one this session has not sent goes
after a **placeholder** for it (`placeholder.ts`): an insert with no values, whose fold state says
"existed, never written". `withPlaceholders` is the one place that adds them, for the pages, the unit of
one batch, the unit of a group joined in the stream, and ordinary operations.

- The device folds it like any scope entry. With no row it makes a hidden one, which no query, join or
  include returns. Joined with what the device has, it changes nothing: its creation time is later than
  any and its write earlier than any, so a live record stays live, a deleted one stays deleted, and the
  real record replaces it whenever it comes, with its own creation time.
- Its delivery position is 0, before every retraction, so it never brings back a record that was
  taken away.
- It says only the collection and the id, which the record after it says in its own field. Whether the
  other record exists, was deleted or is out of reach is not said, and not looked up: each is sent once
  a session, whatever the reason. That also makes chains and cycles cost nothing.
- The operation log of a device does not keep the state an operation carried. A placeholder's is always
  the same, so it is filled in when its row is read (`deserializeOperationWithCollection`): a record
  that is folded from the log again (a changed merge rule, a restored backup) stays a place.
- Released clients (1.0.0-beta.15) store it as they store any scope entry. One thing is missing there:
  if an app changes how a collection merges while it stays on such a client, the device folds the
  collection again and shows an empty record for each place it kept.

Considered instead: sending the parent's deleted row (it holds values the user may never have been
allowed to see, and names parents of its own); a placeholder followed by a retraction or a delete (events
the app would see, cascades, unsent writes deferred); a device database without foreign keys (a rebuild
of every table, and no help to released clients); leaving the record out (the device is then short of a
record while it says `synced`).

It does not cover: end-to-end encrypted operations, whose references the server cannot read; a `Store`
opened directly with `materialization: 'legacy'`, which has no fold state and would show an empty
record; and the relay and version-vector paths, which only a client without a delivery watermark uses.
On a device that took a retraction from a server too old to send positions, a client up to 1.0.0-beta.15
shows the record again when another one names it.

## Full downloads in pages

Under access rules, a device moves from what it holds to what the rules grant it with a *re-scope
unit*: a narrowing of its own records, then the current state of each record it gained. A unit used to
be one batch, because three things have to hold:

1. The narrowing speaks of the device's state exactly at the unit's base. Operations after the base
   come after the unit, and the watermark may not pass anything that was not applied.
2. The rules key says "narrowed to these rules, and complete under them". The device may have it only
   when all of the unit is stored.
3. The entries show the store as it was when they were read (at or above `through`, the log's head
   when the unit was planned). A retraction at or below `through` must not undo one.

None of them needs the unit to be one *message*. A unit that does not fit `deliveryBatchBytes` is sent
at the handshake as pages: batches that start and end at the watermark (1), each with a provisional
rules key instead of the real one (2), parent collections first, in the order of the store's record ids. After the last page the
ordinary stream runs from the watermark. It repeats what the entries already show, and brings what
changed since a page was read. The real key follows when the watermark reaches `through`; a unit of
one batch is held to the same.

- **Nothing the device may not read is sent.** The memberships are read again before each page, after
  its records were read. If the plan no longer stands, the session ends.
- **It resumes.** The provisional key holds the position, `base`, `through`, and a digest of what the
  unit was planned from (rules, index generation, view, schema version, history epoch, memberships,
  and the operation at `through`, which tells a log put back from a copy from the one before).
  The server compares the digest at the handshake: the same, and it goes on after the last page
  stored; different, and it plans a new unit. A group joined after `through` is not part of the
  digest, so it does not throw a download away. It comes with the stream.
- **The position names only what was sent.** It is in the device's hands, so it is the last record of
  the page, never one the server looked at and passed over.
- **It always makes progress.** One page stored is one page fewer, whatever ends the connection.
- **The stream goes on beside it.** A device that was at a place above 0 has groups it must go on
  hearing of. The narrowing goes out at once, without waiting for a turn. Then, between pages and while
  the download waits for its turn, `streamAlongside` runs the ordinary stream from the watermark to
  where the log ended when it began, and waits until that is acknowledged before the next page. The end
  is fixed because on a busy server there is always more, and no page would ever go out. This is safe because a page speaks of the
  records as they are, not of a place in the stream: what the stream tells of a record whose page is
  still to come is merged with it like any other write. No batch is final and each page starts where the
  watermark is by then. A second large group joined meanwhile stops the stream just before that join
  until the first download is done. A new device has nothing to keep up to date and gets no stream.
- **Turns end.** While others wait, a device keeps its turn at most 30 seconds, or 10 seconds for one
  page or for the stream before one. Then it queues again, behind them. If a turn ends in the stream,
  the next one is waited for without the stream, and its first message is a page. So every turn sends
  a page or goes to the next device, at any rate of writes.
- **Access rules removed half way.** The device still names a provisional key. Without rules nothing
  says what it has, so it is streamed from 0, with a key of its own (`none`) at the end.
- **A log that went back proves nothing.** A device sent back to 0 because its place belongs to
  another log may hold records of a group that this log never let it join. Its rules key does not
  count then, nor does a finished key at watermark 0 (it was cut off before it was narrowed): it is
  re-scoped in full.
- **Leftovers go.** The narrowing of a new plan drops what an abandoned download may have left of a
  group joined since that download was planned: the history gate hides the retractions that would
  otherwise remove it. The device's own writes to such a group that were still unsent are sent back to
  it as entries once the server has them.
- **A narrowing withdraws the old key first.** The new key is saved after its batch. A device cut off in
  between would name the old key with part of its view hidden. If the server was back at the old rules or
  memberships by then, it would send nothing. So the client stores `kora:partial:restart` before the batch
  narrows anything, and a device cut off there is re-scoped in full. A narrowing in the middle of the
  stream has no key; the old one is withheld the same way and put back with the batch's commit.
- **Own writes while the view narrows.** A narrowing spares the records with unsent writes. Which these
  are is asked inside the transaction that hides, and includes writes that are committed but not yet
  announced: anything asked before is out of date by then, and a device is not sent its own writes, so
  a record hidden by mistake would stay hidden. A retraction asks the same way, and waits. Released
  clients ask too early. For them the server sends an own write back as an entry whenever the session
  has narrowed the view, at its start or in the middle of the stream (`ownWriteToReturn`).
  A record with an unsent delete is spared too, though it does not show: the delete may be refused.
  A narrowing waits for no upload, for an app may take any time to judge one. A write of the upload
  in hand that is already stored would be taken for unsent by the device, and nothing later in the
  stream names it: its record is retracted with the narrowing (`unansweredWritesLeaving`). One stored
  later is judged at its own place in the stream. Each record goes back once per narrowing, and an
  updated device names its newest own write on the acknowledgment of the narrowing (`ownSequence`):
  the narrowing cannot have met a later one, so nothing goes back for it. A record a device made itself stays only where its user may write but
  not read; one in a group they could read then and have lost since goes (`ownWriteLeavesGrant`).
  A write may also have been stored in an earlier session, whose line died before the answer. The
  device then takes it for unsent through any narrowing and sends it again, and the stream has long
  been past it. So when an upload holds writes that were stored before, the server judges their
  records and retracts those outside the grant (`retractOwnWrites`). The retraction goes out before
  the answer, beside the stream, and the answer waits until the device confirmed it (15 s at most).
  The device keeps the retraction on disk and carries it out once no write of the record is
  unanswered. So a line that dies again at any point leaves a device that has the retraction or
  sends the writes once more, and a later write that is really unsent keeps its record until it is
  judged. This works with released clients.
- **Batches follow the line.** A client hears nothing until a message is complete, and gives a line up
  after 62.5 s of silence. A page that takes longer would start again for ever. So every page and
  batch is as large as the device stores in about 5 s (`LinePace`): 64 KiB for a device nothing is
  known of, then up to four times more or less each time, between one record and `deliveryBatchBytes`.
  A line that dies under a batch lowers it too. The size is kept per device, across its sessions and
  in memory: a few numbers for each of the last 10,000 devices, and nothing of a session that ended.
  A batch that had to be sent again counts from its first copy, and only ever lowers the size: with a
  proxy that answers pings itself, that is the only sign of a slow line. On a slow line two batches
  may be unacknowledged, not `deliveryMaxUnackedBytes`, so that a loss of access does not queue
  behind minutes of history.
- **Only what is lost is sent again.** A batch under way on a slow line sits in buffers the server
  cannot see. Before it sends anything again, it asks the transport whether the first copy arrived
  (`whenReceived`; a WebSocket ping, which a client answers by itself and in order). Only from then on
  does the time without an acknowledgment count.
- **One record larger than the line can carry** in 62.5 s (180 KB at 3 KB/s, after compression) cannot
  be delivered: nothing smaller than a record is sent. The device keeps what it has, stays `syncing`,
  and tries again with each connection. The server logs `session.record_too_large_for_line` with the
  collection and the record. It gets through on a better line, or with a longer
  `appHeartbeatIntervalMs` and `heartbeatIntervalMs`. Large content belongs in blobs, which go in chunks.
- **A unit in the middle of the stream** (a connected device joins a large group) that does not fit
  ends the session, and the handshake sends it in pages.

Three rules of the ordinary stream cover records that move between groups while a unit is read:

- An operation that moves a record from one group the user may read to another, or brings a deleted
  record back, carries the whole record. The unit may have been read when the record was in neither
  the part the device gained nor the part it had.
- An operation that moves a record from a group the user has into one they join later retracts it.
  The join brings it back.
- A delete of a record that was restored since, in a group the user cannot read, goes out as a
  retraction. A device that got the record's later state from a page would take the old delete for
  something already undone, and show the record again.

## Guarantees

- No in-scope operation is skipped: the watermark never passes an operation the client has not
  applied or quarantined.
- No operation is applied twice: content-addressed ids deduplicate re-sends and back-fills.
- Scope gaps never trigger resends; delta sync stays proportional to what is new.
- Recovery depends only on the server's log and the client's persisted watermark, not on
  in-memory buffers on either side.

## Known limits

- A persistently unappliable operation that is not quarantinable stalls the view's delivery
  until the cause is fixed; this is deliberate (a visible stall over silent loss) but means one
  bad operation blocks later ones in that view.
- A never-seen or evicted view back-fills from 0; for large datasets this costs a full scan of
  the server's log for that scope (deduplicated on the client).
- The anchor is stored in the transaction that moves the watermark. Clients up to 1.0.0-beta.15
  stored it afterwards: cut off in between, they report a watermark without an anchor, and a
  server put back from a copy and written past that watermark is not recognized. The server
  cannot take a missing anchor for a rewound log, because a device whose line drops often would
  start over each time. A batch applied operation by operation (after its transaction failed, or
  with a narrowing) and cut off half way leaves what it applied under the old watermark.
- Without a `historyEpoch`, a restore is recognized only by position and anchor, and only an
  operation's author sends it again. The stream skips a record that was deleted further on, and a unit
  in the middle of it leaves out a group that was lost further on. A device cut off in between, whose
  server is then put back to a point in between, lacks them and is not told. Declare a `historyEpoch`
  for restores.
- The client-to-server direction still relies on the version vector plus server
  acknowledgements, not on a delivery watermark.

## Tests

- Server: `packages/server/src/store/delivery-sequence.test.ts`,
  `packages/server/src/session/delivery-stream.test.ts`,
  `packages/server/src/session/delivery-anchor.test.ts`,
  `packages/server/tests/integration/paged-download.test.ts`.
- Client: `packages/sync/src/engine/delivery-watermark.test.ts`, `delivery-anchor.test.ts`,
  `delivery-position.test.ts`; wire: `packages/sync/src/protocol/delivery-fields-wire.test.ts`.
- End to end: `packages/test/tests/delivery-watermark-convergence.test.ts` and
  `delivery-log-rewind.test.ts`. `paged-download-convergence.test.ts` runs random histories of
  writes, moves, grants, rule deploys, cut connections, restarts and servers put back from a copy, and
  compares every device with what the rules let it read.
- Chaos (`ChaosTransport.dropPredicate` for deterministic faults): drop one streaming relay,
  deliver a later operation, reconnect, and the dropped one is recovered; a retriable apply
  failure mid-initial-sync is retried after resume, not skipped; for a scoped client a drop-gap is
  recovered while a scope-gap triggers no resend; N clients under drop, reorder and duplicate all
  converge with no lost operation.
