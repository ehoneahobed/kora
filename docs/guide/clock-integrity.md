---
title: Clock Integrity
description: "How Kora.js handles wrong device clocks: HLC drift protection, server timestamp validation, clock skew detection at handshake, and what your users see."
---

# Clock Integrity

Kora orders concurrent edits with Hybrid Logical Clocks (HLC), which combine each device's wall clock with a logical counter. Wall clocks are wrong all the time: dead RTC batteries, manually set time, drifted VMs. This page explains exactly what Kora does about that, what your app gets for free, and what your users see.

The design follows one rule above all others: **a wrong clock never blocks local writes, and never stops sync.** The user's data always outranks the quality of its timestamps.

## The threat model

A device with a **fast clock** (set in the future) stamps its operations ahead of everyone else's. Under last-write-wins, those operations would beat legitimately newer edits from other devices, and because HLC adopts the maximum wall time it sees, one bad clock could drag every replica's clock forward permanently. A device with a **slow clock** stamps its operations behind everyone else's: a concurrent edit loses a conflict it might deserve to win. An edit of something the device has already seen always wins over it, whatever the clock says (see [Restarts](#restarts-and-clocks-that-move)).

## The four layers of protection

**1. Server ingest validation.** The sync server rejects any operation stamped more than 60 seconds ahead of server time (`INVALID_TIMESTAMP`). This is the load-bearing wall: it keeps future timestamps out of the shared operation log, so a bad clock stays a local problem with a local fix. Operations are content-addressed and immutable, so poison that reached the shared log could never be removed.

**2. Validate-before-adopt on every replica.** When a client receives a remote operation, its HLC validates the timestamp against reference-corrected local time *before* adopting any state. A timestamp more than 5 minutes ahead is rejected (`RemoteClockDriftError`) and cannot poison the local clock. The operation is set aside, and the client measures the skew again, at once and then ever more rarely: the server accepts no such timestamp, so the likelier fault is a clock that was set since the last handshake.

**3. Skew measurement at handshake.** The server includes its own wall-clock time in every handshake response. The client computes its skew (`serverTime - localTime`) and acts on it:

| Measured skew | `clockWarning` | Behavior |
|---|---|---|
| Within 60s fast and 10min slow | `null` | Nothing. Clocks are never perfectly aligned. |
| More than 60s **fast** | `'fast'` | Sync continues. New writes are stamped by the server's time, and queued ones are re-stamped before they upload (see below). A `sync:clock-skew` event fires with `severity: 'fast-corrected'`. |
| More than 10min **slow** | `'slow'` | Sync continues. A `sync:clock-skew` event fires with `severity: 'slow-warning'`. |

The time the handshake spent on the network is not counted as skew: only what the round trip cannot explain is.

The measured skew is also the store's reference offset. A device with a wrong clock therefore still validates *remote* timestamps correctly, and a fast device stamps its own writes with the corrected time. The correction only ever moves a stamp back, never forward: a mistaken offset cannot push writes into the future.

**4. Drift reporting, never write-blocking.** If the physical clock falls behind the HLC (typically because the user just corrected a fast clock), `now()` keeps issuing monotonic timestamps by freezing wall time and advancing the logical counter. Drift is reported through callbacks and events instead of exceptions. Local inserts, updates, and deletes never fail because of clock state.

## What your app gets with zero work

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
import { useSyncStatus } from '@korajs/react'
const schema = defineSchema({ version: 1, collections: { todos: { fields: { title: t.string() } } } })
const app = createApp({ schema, sync: { url: 'wss://sync.example.com/kora-sync' } })
-->

The sync status includes everything you need (`useSyncStatus()` in React, `app.sync.getStatus()`
anywhere):

```ts
const status = useSyncStatus()
status.clockWarning  // 'fast' | 'slow' | null: tell the person to set this device's clock
status.clockSkewMs   // serverTime - localTime in ms; negative = this device is fast
status.status        // 'clock-error' only when sync has to wait for the clock (rare, see below)
```

The scaffolded templates already render a plain-language banner when `clockWarning` is set, written for non-technical users:

> This device's clock looks wrong (about 12 min ahead). Your changes are saved and still sync. Open your device's Settings, find Date & Time, and turn on "Set automatically".

No dialogs, no decisions they can't evaluate, no data loss, and nothing that waits for them.

For custom handling, subscribe to the event:

```ts
app.events.on('sync:clock-skew', (event) => {
  // event.skewMs     serverTime - localTime in ms
  // event.severity   'info' | 'slow-warning' | 'fast-corrected' | 'fast-blocked'
  // event.source     'handshake' | 'server-reject'
})
```

### When sync still waits: `clock-error`

`status: 'clock-error'` (event `severity: 'fast-blocked'`) remains for these cases:

- The **server's** clock stepped back. The server then holds operations that it would refuse today, which this device can see from the handshake. Following that clock would stamp new work before the values it replaces, so the device waits instead. `clockWarning` stays `null`: the person's clock is not the wrong one.
- The server refuses this device's timestamps twice in a row although they were corrected.
- A custom store cannot correct its clock or re-stamp its operations.

 Sync then checks the clock again by itself with every retry and continues as soon as the server accepts; `clearClockBlock()` is not needed.

## Restarts and clocks that move

A device's clock can also change under a running or closed app: a flat battery, a clock put right by hand, a network time correction. A new local change must still sort after everything the device has seen, or it would lose to the value it replaces. So the clock never starts from the device's time alone: when the store opens, it first moves past the newest timestamp the database holds, whether that came from this device or another, and each write moves past the version of the record it changes. The store keeps that newest timestamp as it writes, so opening a large database does not read the log again; the first open after an upgrade reads it once.

When the clock is set back while the app runs, the offset measured earlier is corrected with the device's monotonic timer until the next handshake measures it again.

## Signing in with a wrong clock

Token expiry is judged by the auth server. A slow device can hold an access token that has expired without noticing: when the server refuses it, the client refreshes once before it treats the session as ended, and sync does the same before it asks for a sign-in. A fast device that believes its refresh token has expired presents it anyway, and only ends the session by itself when the server cannot be reached. See [Authentication](/guide/authentication).

## Why slow clocks warn instead of block

A device that reports a time far in the past is indistinguishable from a device that has legitimately been offline for weeks, which is a first-class citizen in an offline-first framework. Blocking or interrogating those users would punish exactly the field-work scenarios Kora exists for. The cost of a slow clock is bounded and self-inflicted (concurrent edits lose LWW conflicts), so the default is to warn and let your app decide whether to surface it. If your domain needs stricter behavior, listen for `severity: 'slow-warning'` and gate whatever you like.

## The unsolvable case, and why it's fine

A device that has been offline since first boot with a wrong clock cannot detect that fact: it has no reference. But wrong timestamps only cause harm at a merge, and merges only happen after connecting, which is exactly when the reference appears and every layer above activates. Offline, the wrong clock is harmless: a single writer's local order comes from the operation log sequence, not wall time.

## Timestamp rebase (automatic)

Operations stamped in the future are re-stamped automatically, whether the clock has been corrected meanwhile or not. At the handshake the engine:

1. **Measures the skew** and gives it to the store's clock.
2. **Detects future stamps.** If the store's clock, or any queued (never-acknowledged) operation, is more than 60 seconds ahead of the server's handshake time, a rebase runs *before* the delta exchange begins, so only re-stamped operations ever reach the wire. An operation that was sent but never acknowledged is included only when it is stamped beyond what the server accepts: the server cannot hold it.
3. **Re-stamps in place, preserving order.** The unsynced operations are sorted by their original HLC total order and assigned fresh timestamps on a single wall time chosen to sort after both corrected "now" and every operation that stays in the log. Because timestamps are part of the content hash, each operation gets a new content-addressed id; causal dependencies between rebased operations are remapped to the new ids. Materialized row version stamps that came from rebased operations are updated to match. The store's HLC then advances past the highest new timestamp so subsequent writes keep sorting after the rebased ones, and drops back from the future stamps it no longer needs to follow.
4. **Emits `sync:clock-rebase`.** The event carries `rebasedCount` and `maxSkewMs` (how far ahead the most future queued operation was) for DevTools and custom handling.

This rewrite is safe precisely because unacknowledged operations have never been shared: like rewriting unpushed git commits, no other replica can hold a reference to the old ids or timestamps. Acknowledged operations are immutable forever and are never touched. If the rebase itself fails (e.g. a storage error), the handshake continues with the old operations; the server rejects them with `INVALID_TIMESTAMP`, the session ends, and the next handshake tries again, so no data is ever lost.

Stores that implement the sync contract by hand may omit `rebaseUnsyncedOperations` and `setClockReferenceOffset`. Sync then waits (`clock-error`) while the clock is fast.

Two tabs that edited the same field offline on a device with a fast clock are the one case where the order between them can be lost: each tab re-stamps its own operations.

## Timestamp encoding

HLC timestamps serialize to a string that must sort lexicographically in exactly the same order as `HybridLogicalClock.compare`: a zero-padded 15-digit wall time, a zero-padded 5-digit logical counter, and the node id (`001712188800000:00042:node-abc` style). Stored version columns, fold states and the operation log rely on that property for every last-write-wins comparison, so both components are hard-bounded:

- **The logical counter is capped at 99,999** (`MAX_LOGICAL`, exported from `@korajs/core`). When an increment would exceed the cap, reachable when the physical clock is frozen behind the HLC (drift-freeze after a corrected fast clock) and every write increments the counter, the clock **carries into wall time** instead: wall time advances by 1ms and the counter resets to 0. Monotonicity and serialized ordering are both preserved. `receive()` rejects remote timestamps with non-integer or negative fields or a logical counter beyond the cap (`InvalidTimestampError`, code `INVALID_TIMESTAMP_FIELDS`) before adopting any state, and the sync server rejects such operations at ingest.
- **Wall time has a 15-digit horizon** (10^15 ms, roughly the year 33658). `serialize()` throws on values at or beyond it. Unreachable by honest clocks, this only guards against hand-built timestamps that would silently overflow the padded slot and corrupt lexicographic ordering.
