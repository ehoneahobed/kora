---
title: DevTools API
description: "@korajs/devtools API reference and the complete Kora event catalog: every event, its payload, who emits it and whether DevTools records it."
---

# DevTools API Reference

`@korajs/devtools` records Kora's instrumentation events and shows them in a browser DevTools panel
or an in-page overlay. `createApp({ devtools: true })` sets it up; see the
[DevTools guide](/guide/devtools) for using the panels.

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
const schema = defineSchema({ version: 1, collections: { todos: { fields: { title: t.string() } } } })
const app = createApp({ schema })
-->

## Events {#events}

Kora reports what happens to your data as typed events (`KoraEvent` in `@korajs/core`).
Subscribe on the app:

```typescript
const off = app.events.on('sync:operation-rejected', (event) => {
  console.warn(`${event.collection}/${event.recordId} was refused: ${event.code}`)
})
app.on('merge:conflict', (event) => console.log(event.trace.strategy))
off()
```

`app.on` is the same as `app.events.on`. A sync server emits its events on the emitter passed to
`KoraSyncServer` / `createProductionServer`. The **DevTools** column says whether the
`Instrumenter` records the event for the panel.

### Operations and merges

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `operation:created` | `operation` | after every local write | yes |
| `operation:applied` | `operation`, `duration` | after the store applies a remote operation (not for local writes) | yes |
| `merge:started` | `operationA`, `operationB` | before the conflict traces of an applied remote operation | yes |
| `merge:conflict` | `trace` (`MergeTrace`) | once per fold decision that was a conflict | yes |
| `merge:completed` | `trace` | after the traces of one merge | yes |
| `constraint:violated` | `constraint`, `trace` | a device's optimistic constraint check failed after applying a remote operation (the server is the authority) | yes |
| `replay:completed` | `targetOperationId`, `operationsApplied`, `duration` | `app.replayTo()` finished | yes |

### Sync connection

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `sync:connected` | `nodeId` | handshake accepted | yes |
| `sync:disconnected` | `reason` | connection closed | yes |
| `sync:suspended` | `reason` (`auth-loading`, `auth-required`, `auth-rejected`, `device-revoked`, `encryption-locked`, ...) | sync is paused on purpose | yes |
| `sync:auth-failed` | `reason` | the server refused the credentials | yes |
| `sync:schema-mismatch` | `clientSchemaVersion`, `serverSchemaVersion`, `supportedMin`, `supportedMax`, `reason` | the server does not accept this schema version | yes |
| `sync:clock-skew` | `skewMs`, `severity` (`info`, `slow-warning`, `fast-corrected`, `fast-blocked`), `source` | clock skew measured at the handshake or reported by the server | yes |
| `sync:clock-rebase` | `rebasedCount`, `maxSkewMs` | unsynced future-dated operations were re-stamped | yes |
| `sync:history-rebase` | `phase` (`started`, `postponed`, `completed`), `epoch`, `previousEpoch?`, `resupplied?`, `postponed?`, `refused?`, `unrecovered?`, `unrecoveredCount?`, `compactedNodeIds?` | the server's history was replaced: this device resyncs and sends back the operations it lost | yes |
| `sync:node-id-rotated` | `previousNodeId`, `nodeId`, `reenqueuedCount`, `heldCount?` | the server refused this device's node id; writes moved to a new node | yes |
| `sync:local-node` | `nodeId`, `action`, `localSequence?`, `serverSequence?`, `operationCount?` | bookkeeping of this database's nodes: `history-behind`, `server-behind`, `adoption-*`, `held`, `clone-detected`, `principal-switched`, `held-assigned`, `held-discarded`, `retired-repaired` (`storedCount?`, `reauthoredCount?`, `reauthoredUnder?`, `unrecovered?`: a retired node's writes the server holds, how many were re-authored and where, and those that [can't be sent](/guide/backup-restore#devices-added-again)), `queue-settled` (`storedCount?`: operations of a node known only from queue entries that the server holds, settled; the rest stay held) | yes |
| `connection:quality` | `quality` | the measured quality changed | yes |
| `sync:diagnostics` | `diagnostics` | periodic metrics snapshot | yes |
| `sync:bandwidth` | `bytesPerSecond`, `direction` | bandwidth sample | yes |
| `encryption:status` | `status` (`state`, `keyring`, `keyVersion`, `code?`, `message?`) | the encryption keyring locked, unlocked or failed | yes |

### Sync data flow

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `sync:sent` | `operations`, `batchSize` | a batch was uploaded | yes |
| `sync:received` | `operations`, `batchSize` (server: also `uniqueOperations`, `duplicateOperations`, `rejectedOperations`) | a batch arrived | yes |
| `sync:acknowledged` | `sequenceNumber` | the server acknowledged an upload | yes |
| `sync:operations-acknowledged` | `operationIds` | the server stored these operations of this device (they can no longer be refused) | yes |
| `sync:operations-rewritten` | `reason` (`clock-rebase`, `node-rotation`, `resequence`), `idMapping` | unsent operations were re-authored under new ids before upload; later events name the new ids | yes |
| `sync:initial-sync-progress` | `progress`, `totalBatches`, `receivedBatches` | during the first sync | yes |
| `sync:operation-rejected` | `operationId`, `collection`, `recordId`, `code`, `message`, `retriable` | the server refused one of this device's operations; it is kept in `app.sync.getRejectedOperations()`, not retried | yes |
| `sync:apply-failed` | `operationId`, `collection`, `recordId`, `code`, `message`, `retriable` | a received operation could not be applied (it is retried or quarantined, never skipped) | yes |
| `sync:apply-blocked` / `sync:apply-retrying` / `sync:apply-recovered` | `failure` | a failed apply blocks delivery, is retried, or succeeded | yes |
| `sync:staging-started` | `signature`, `serverFrontier` | a large first download is being applied into a scratch replica | yes |
| `sync:staging-merged` | `operations`, `records`, `contestedRecords`, `replayedOperations`, `quarantined`, `durationMs`, `sequenceConflicts?`, `eventsDropped?`, `eventCounts?`, `listenerErrors?`, `heldEvents?` | the scratch replica was merged into the live database in one pass | yes |
| `sync:staging-discarded` | `reason` | the scratch replica was dropped; nothing of it reached the live database | yes |
| `sync:delivery-gap` | `expectedBase`, `receivedBase`, `currentWatermark`, `messageId`, `repeatCount` | a batch did not continue the delivery watermark; it is re-requested | yes |
| `sync:scope-retracted` | `collection`, `recordId`, `quarantinedOperationIds` | a record left this device's sync scope | yes |
| `sync:durability-degraded` / `sync:durability-restored` | `message`, `failedAttempts` / none | the local database could not be made durable before uploads (the server holds the durable copy), and recovery | yes |

### Server only

| Event | Payload | Emitted |
|-------|---------|---------|
| `sync:forged-duplicate` | `nodeId`, `operationId`, `collection`, `message` | an upload reused a stored operation id with different content (refused) |
| `server:commit-hook-failed` | `source`, `sessionId`, `operationIds`, `message` | an `onOperationsCommitted` handler threw or rejected (the write was committed regardless) |
| `server:tombstone-delivery-undetermined` | `sessionId`, `collection`, `recordId`, `operationId`, `reason`, `action`, `message` | the server could not determine where a record's deletion began for an access-rules member; the member's stream was held before the write (`held`), or, when the hold could not resolve, past the hold cap, or when the stream cannot be held, the write was withheld (`withheld`, logged as an error and counted in `withheldDeliveries`): it is never sent, and the device receives the record's state if the record is live again |
| `sync:delivery-stalled` | `sessionId`, `watermark`, `outstandingMaxDeliverySequence`, `repeatCount`, `reason` | a client stopped acknowledging deliveries |

### Blobs

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `blob:request-retried` | `hash`, `requestId`, `attempt`, `reason` (`timeout`, `not-connected`, `reconnected`, `throttled`) | a blob chunk request was re-sent under the same request id; `attempt` counts requests actually sent, this one included (tries made offline are not counted and emit nothing) | yes |
| `blob:handler-error` | `phase` (`ready`, `message`), `messageType`, `code`, `message` | a handler on the blob chunk channel threw; the other handlers still ran | yes |
| `blob:request-failed` | `hash`, `requestId`, `attempts`, `code` (`BLOB_CHUNK_TIMEOUT`, `BLOB_CHUNK_UNAVAILABLE`, `BLOB_CHUNK_CANCELLED`), `reason`, `message` | a chunk request ended without bytes; `app.blobs.pull` rejects with `BlobTransferError` | yes |

### Storage

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `store:durability-lost` | `dbName`, `phase` (`open`, `promotion`), `reason`, `message` | **blocking**: no durable storage; writes are refused with `StorageDurabilityError` unless `allowNonDurable` | yes |
| `store:storage-blocked` | `dbName`, `resource`, `state` (`waiting`, `resolved`), `waitedMs?`, `message` | **blocking while waiting**: another holder has the database's OPFS storage | yes |
| `store:opfs-unavailable` | `dbName`, `reason`, `message` | OPFS could not be used and the store is not durable (emitted with `store:durability-lost`) | yes |
| `store:storage-fallback` | `dbName`, `from`, `to`, `reason`, `message` | OPFS was unavailable and the app opened on durable IndexedDB instead | yes |
| `store:storage-migrated` | `dbName`, `from`, `to`, `message` | data moved between storage locations (one copy remains) | yes |
| `store:write-pending` | `writeId`, `collection`, `collections?`, `recordIds`, `kind` (`insert`, `update`, `delete`, `transaction`), `predicted`, `reason?` | a local write was registered with the instant-updates overlay before its transaction (`predicted: false` with a `reason` when it is not shown early); a transaction (`app.transaction`, `app.mutation`) is one event with `kind: 'transaction'` and every collection in `collections`; instant updates only | yes |
| `store:write-settled` | `writeId`, `collection`, `collections?`, `outcome` (`committed`, `rolled-back`, `unknown`), `operationIds?`, `pendingMs` | a shown write reached its outcome; a transaction settles once, as a whole, under the `writeId` of its `store:write-pending`; never means "saved" (the write's promise is the only saved signal); instant updates only | yes |
| `store:overlay-diverged` | `writeId`, `collection`, `fields` | a prediction differed from the database (field names only; `$membership` for a row wrongly in or out of a result); throws in test builds | yes |
| `store:overlay-disabled` | `collection`, `divergences` | the circuit breaker stopped prediction for the collection for the session | yes |
| `store:storage-evicted` | `dbName`, `detectedAt`, `lastOpenedAt`, `evidence`, `lostWrites`, `message` | a database that existed on this device was reopened empty because its storage was deleted; `lostWrites.count` unsynced writes only that copy held are gone | yes |
| `offline:meta-changed` | `kind`, `signature?` | an offline-readiness completion mark, delivery-unit marker or watermark reset changed (no record changed); relayed to every tab | yes |
| `store:schema-ahead` | `dbName`, `storedVersion`, `codeVersion`, `message` | the database was migrated by a newer build; the store refused to open it (`SchemaVersionAheadError`) | yes |
| `store:format-ahead` | `dbName`, `storedFormat`, `codeFormat`, `message` | **blocking**: a build with a newer storage format opened the database; refused (`StorageFormatAheadError`) | yes |
| `store:build-gate-waiting` | `dbName`, `waitingFor` (tab identities), `reason` (`live-writer`, `unsaved-writes`, `legacy-build`), `message` | **blocking while waiting**: this tab waits for tabs of another build to stop writing (after 10 s, again when the reason changes) | yes |
| `store:build-unidentified` | `dbName`, `fingerprint`, `message` | no build id: tabs are told apart by a schema fingerprint only | yes |
| `store:legacy-build-detected` | `dbName`, `message` | a tab of a pre-gate build leads the database; this tab waits until it closes | yes |
| `store:tab-exclusive` | `dbName`, `heldBy`, `message` | **blocking while waiting**: no `BroadcastChannel`, one tab at a time | yes |
| `store:tab-coordination-unavailable` | `dbName`, `message` | **blocking**: no Web Locks; refused (`TabCoordinationUnavailableError`) unless `allowUncoordinatedTabs` | yes |
| `app:build-superseded` | `currentBuild`, `newerBuild`, `preventDefault()`, `defaultPrevented` | this tab was superseded by a newer build; emitted before any write is refused | yes |
| `app:before-build-reload` | none | `app.reloadForNewBuild()` is about to reload (save form drafts here) | yes |
| `store:db-name-collision` | `dbName`, `message` | another runtime on this origin uses this database name (shared on purpose for tabs of one app; a bug for separate apps) | yes |
| `journal:write-failed` | `dbName`, `collection`, `kind`, `message`, `permanent` | a write a closed tab queued before the store opened could not be applied at the next start (`permanent: false` is retried at the start after) | yes |
| `journal:discarded` | `dbName`, `count` | unsent writes in the write journal were thrown away because `app.deleteDatabase()` removed the data they were meant for | yes |
| `journal:delete-blocked` | `dbName`, `attempts`, `message` | the write journal of a deleted or signed-out database could not be removed because another tab keeps it open, even after retries; its unsent writes are still on the device and listed in `heldOperations` | yes |
| `journal:write-expired` | `dbName`, `count`, `entries` (collection, kind, owner) | failed journal entries kept for inspection are 30 days old and about to be removed (raised before the removal; waiting writes never expire) | yes |
| `journal:memory-only` | `dbName`, `collection`, `kind`, `reason`, `pending` | a write made before the store opened is held in memory only (atomic helper, binary value, secret collection, encryption, no storage, or a journal that did not answer): it is lost if the page closes first | yes |
| `store:persistence-error` | `dbName`, `message`, `code` | persisting failed | yes |
| `store:write-durability` | `dbName`, `state` (`failing`, `restored`), `message`, `operationIds` | a committed local write could not be confirmed durable before its promise rejected, or a later barrier recovered | yes |
| `store:quota-exceeded` | `dbName`, `message` | a write exceeded the storage quota | yes |
| `store:log-integrity` | `dbName`, `repaired`, `quarantined`, `gaps`, `clean`, `message` | the open-time log scan repaired or quarantined rows | yes |
| `store:rematerialized` | `dbName`, `mode`, `records`, `changedRows`, `message` | records were rebuilt with the fold (first open after upgrading, or after a restore) | yes |
| `storage:persistence` | `state`, `persisted`, `message?` | the `navigator.storage` persistence check or request | yes |

### Queries and presence

| Event | Payload | Emitted | DevTools |
|-------|---------|---------|----------|
| `query:error` | `queryId`, `collection`, `phase`, `code`, `message` | a subscription failed (it keeps its last results) | yes |
| `query:patched` | `queryId`, `collection`, `resultCount`, `durationMs` | a subscription delivered rows built from a pending write before its commit (instant updates only; `query:executed` is not emitted for these) | yes |
| `awareness:updated` | `states` | presence states changed | yes |

### Declared but not emitted

`query:subscribed`, `query:invalidated`, `query:executed`, `state-machine:transition`,
`state-machine:rejected` and `sync:apply-abandoned` are part of the `KoraEvent` type but no Kora
package emits them as of 1.0.0-beta.15. Do not build on them. State-machine refusals surface as
`InvalidStateTransitionError` from the write.

---

## createApp integration

With `devtools: true`, `createApp` loads `@korajs/devtools` with a dynamic `import()` (it is never
in the bundle's first-paint code, and not loaded at all when `devtools` is off), creates an
`Instrumenter` on the app's emitter, forwards events to the browser extension through
`window.postMessage` and mounts the in-page overlay (toggle with Ctrl+Shift+K, Cmd+Shift+K on
macOS). Events emitted before DevTools finished loading are held and replayed into the
instrumenter in order, so the panel shows the same history as if it had loaded first. In Node and
server renders only the instrumenter runs.

The overlay redraws only when events arrive. Mounting it again (on HMR, or for a second app) tears
down the previous overlay first.

## Instrumenter

<!-- docs-check: signature @korajs/devtools @korajs/core -->
```typescript
class Instrumenter {
  constructor(emitter: KoraEventEmitter, config?: {
    bufferSize?: number      // default 10000
    bridgeEnabled?: boolean  // default true: post events through a MessageBridge
    channelName?: string     // default 'kora-devtools'
  })
}
```

Methods: `getBuffer()`, `getBridge()`, `pause()`, `resume()`, `isPaused()`, `replay(events)`
(records `{ event, receivedAt }` entries emitted before the instrumenter existed, in order),
`destroy()`. Events received while paused are dropped. The recorded types are listed in the tables above.

```typescript
import { Instrumenter } from '@korajs/devtools'

const instrumenter = new Instrumenter(app.events, { bufferSize: 5000, bridgeEnabled: false })
const recent = instrumenter.getBuffer().getAll()
instrumenter.destroy()
```

## Building blocks

| Export | Description |
|--------|-------------|
| `EventBuffer(capacity = 10000)` | Ring buffer of `TimestampedEvent` (`{ id, event, receivedAt }`): `push`, `getAll`, `getRange(startId, endId)`, `getByType`, `clear`, `size`, `capacity`, and `version` (changes on every push and clear, so a view redraws only when it moved). |
| `MessageBridge(channelName = 'kora-devtools')` | `window.postMessage` transport: `send`, `onReceive`, `destroy`; a no-op without `window`. |
| `filterEvents(events, { categories?, types?, timeRange?, collection? })` | AND-combined filter. |
| `getEventCategory(type)` | `'operation' \| 'merge' \| 'sync' \| 'query' \| 'connection'`. |
| `computeStatistics(events)` | Counts by category and type, merge conflicts, constraint violations, average merge and query durations, sync totals. |
| `buildPanelModel(events)` | `{ timeline, conflicts, operations, network }`, the data behind the panels. |
| `renderDevtoolsPanel(target, events)` | Renders the panel with Preact. |
| `mountKoraDevtoolsOverlay(instrumenter)` (`@korajs/devtools/overlay`) | Mounts the overlay; returns a teardown function. |
| `PortRouter` | Routes `kora-content` ports to the `kora-panel` port of the same tab in the extension's background script. |
