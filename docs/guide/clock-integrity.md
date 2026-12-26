---
title: Clock Integrity
description: "How Kora.js handles wrong device clocks: HLC drift protection, server timestamp validation, clock skew detection at handshake, and what your users see."
---

# Clock Integrity

Kora orders concurrent edits with Hybrid Logical Clocks (HLC), which combine each device's wall clock with a logical counter. Wall clocks are wrong all the time: dead RTC batteries, manually set time, drifted VMs. This page explains exactly what Kora does about that, what your app gets for free, and what your users see.

The design follows one rule above all others: **a wrong clock never blocks local writes, and never stops sync.** The user's data always outranks the quality of its timestamps. A second one follows from it: **a change keeps meaning the time it was made at**, whatever day it is sent. Correcting a clock moves a timestamp by the clock's error, never to "now".

## The threat model

A device with a **fast clock** (set in the future) stamps its operations ahead of everyone else's. Under last-write-wins, those operations would beat legitimately newer edits from other devices, and because HLC adopts the maximum wall time it sees, one bad clock could drag every replica's clock forward permanently. A device with a **slow clock** stamps its operations behind everyone else's: a concurrent edit loses a conflict it deserves to win. An edit of something the device has already seen always wins over it, whatever the clock says (see [Restarts](#restarts-and-clocks-that-move)).

## The four layers of protection

**1. Server ingest validation.** The sync server rejects any operation stamped more than 60 seconds ahead of server time (`INVALID_TIMESTAMP`). The one exception are timestamps no later than one its log already holds (see [When the server's clock was wrong](#when-the-server-s-clock-was-wrong)). This is the load-bearing wall: it keeps future timestamps out of the shared operation log, so a bad clock stays a local problem with a local fix. Operations are content-addressed and immutable, so poison that reached the shared log could never be removed.

**2. Validate-before-adopt on every replica.** When a client receives a remote operation, its HLC validates the timestamp against reference-corrected local time *before* adopting any state. A timestamp more than 5 minutes ahead is rejected (`RemoteClockDriftError`) and cannot poison the local clock. The operation is set aside, and the client measures the skew again, at once and then ever more rarely: the server accepts no such timestamp, so the likelier fault is a clock that was set since the last handshake.

**3. Skew measurement at handshake.** The server includes its own wall-clock time in every handshake response. The client computes its skew (`serverTime - localTime`) and acts on it:

| Measured skew | `clockWarning` | Behavior |
|---|---|---|
| Within 60s fast and 10min slow | `null` | Nothing. Clocks are never perfectly aligned. |
| More than 60s **fast** | `'fast'` | Sync continues. New writes are stamped by the server's time, and the times of unsent ones are corrected before they upload (see below). A `sync:clock-skew` event fires with `severity: 'fast-corrected'`. |
| More than 10min **slow** | `'slow'` | Sync continues, with the same correction. A `sync:clock-skew` event fires with `severity: 'slow-warning'`. |

The time the handshake spent on the network is not counted as skew: only what the round trip cannot explain is.

The measured skew is also the store's reference. A device with a wrong clock therefore still validates *remote* timestamps correctly, and it stamps its own writes with the server's time, whether it is fast or slow. It remembers the skew, so this also holds after a restart without a connection.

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

- The **server's** clock is behind, and this device's own clock agrees with timestamps the server holds from later than that. Following the server would stamp new work before the values it replaces, so the device waits. `clockWarning` stays `null`: the person's clock need not be the wrong one.
- This device holds a change that other devices may hold too, stamped later than the server accepts yet. That happens after a server whose clock ran ahead was put back from an older copy. The change must keep its timestamp and id, so it waits until the server's time gets there.
- The server refuses this device's timestamps twice in a row although they were corrected.
- A custom store cannot correct its clock or re-stamp its operations.

`status.reason` says which:

| `reason` | Meaning |
|----------|---------|
| `'change-from-future'` | A change waits for the server's time. `status.waitsUntil` is when it goes on, in milliseconds. |
| `'server-clock-behind'` | The server's clock is behind what it holds. Set the server's clock. |
| `'timestamps-refused'` | The server refuses the timestamps, or the store cannot correct them. |

While it waits, everything this device wrote after that change waits with it; what other devices write still arrives. The server knows what it holds of a device by the highest sequence number, so a later change sent first would make it, and every device that asks it, believe the waiting one had arrived. The templates show a banner with the time, and `summarizeSyncStatus` says it in words.

Sync then checks the clock again by itself with every retry and continues as soon as the server accepts; `clearClockBlock()` is not needed.

## Restarts and clocks that move

A device's clock can also change under a running or closed app: a flat battery, a clock put right by hand, a network time correction. A new local change must still sort after everything the device has seen, or it would lose to the value it replaces. So the clock never starts from the device's time alone: when the store opens, it first moves past the newest timestamp the database holds, whether that came from this device or another, and each write moves past the version of the record it changes. The store keeps that newest timestamp as it writes, so opening a large database does not read the log again; the first open after an upgrade reads it once.

While the app runs, its time runs on with the device's monotonic timer, which nobody can set. A clock set back is noticed that way and changes nothing. A clock that leaps ahead looks the same as a device that woke from sleep, so it is believed until the next handshake.

## Signing in with a wrong clock

Token expiry is judged by the auth server. A slow device can hold an access token that has expired without noticing: when the server refuses it, the client refreshes once before it treats the session as ended, and sync does the same before it asks for a sign-in. A fast device that believes its refresh token has expired presents it anyway.

Without a connection the client cannot ask, so it goes by the time it knows:

- It keeps the server's time from the last token it was issued, and that time never runs backwards. A clock that stands before the last contact (a flat battery, a clock put right) neither ends nor locks the session: it goes on from the latest time the app has seen.
- A clock so far ahead that the refresh token looks expired, or the offline limit reached, *locks* the session. The credentials stay, and the server decides at the next connection.

The line this draws: somebody who sets the clock back to stretch an offline session gains at most the time during which the app is closed. Time in use always counts, across restarts too. Where that is still too much, keep `maxOfflineGraceMs` short. A custom `AuthTokenStorage` without `getClock` and `setClock` cannot remember the time, and locks when the clock stands before the last contact. See [Authentication](/guide/authentication).

## Why slow clocks warn instead of block

A device that reports a time far in the past is indistinguishable from a device that has legitimately been offline for weeks, which is a first-class citizen in an offline-first framework. Blocking or interrogating those users would punish exactly the field-work scenarios Kora exists for. Its changes are corrected like those of a fast device, so the default is to warn and let your app decide whether to surface it. If your domain needs stricter behavior, listen for `severity: 'slow-warning'` and gate whatever you like.

## The times of unsent changes

Beside each change that was not sent yet, the store keeps the time it was made at and the *run* of the clock it was made in: a stretch during which the clock moved undisturbed. At the handshake, *before* anything is uploaded, the engine measures the skew and the store brings each unsent change to its real time. When a change had the right time to within a second, it is left alone.

What is guaranteed:

- **Always:** changes made on one device keep the order they were made in, also across people who share the device and across restarts. A change sorts after its causes and after the value it replaced. No change is stamped later than the moment it was sent.
- **Exact, to about a second:** the time of every change made in the run that reaches the server, however wrong the clock is and in either direction. The same holds for earlier runs while the device's clock stayed as wrong as it was when last measured, or, on a device that never reached a server, as wrong as it is now.
- **Within bounds:** when the clock was changed while the app was closed, or right after a sleep, and the app was started again before the device reached a server, nothing tells whether the changes in between were made by the old clock or the new one. One change of the clock and one restart are enough. Such changes keep the time the last measurement gives them if that lies between the last contact with the server and the next start; otherwise they are placed in between, with their distances kept where they fit. So a change made with a clock that was set a day ahead, in an app that was then closed for three days, can count as a day later than it was made.

- **Changes of an older release**, also after going back to it, carry only the timestamp that release gave them. They are found in the log when the store opens, up to what the server acknowledged, and are corrected by today's clock error where the result fits between the last contact and the next start. Their order is kept. Changes made by that release while it was connected with a fast clock were stamped right already and can end up too early by the clock's error.

So of two offline edits to one field on two devices, the really later one wins, whichever is sent first, except where the third case applies.

The rewrite is safe because unacknowledged operations have never been shared: like rewriting unpushed git commits, no other replica can hold a reference to the old ids or timestamps. Because timestamps are part of the content hash, a corrected operation gets a new content-addressed id. Causal dependencies, materialized rows and the outbound queue follow in one database transaction, so an app that is killed at any moment finds either the old state or the new one. An operation that was sent but never acknowledged may be stored on the server, so it is corrected only when it is stamped beyond what the server accepts. Acknowledged operations are immutable forever and are never touched, also when the server has lost them since because its database was replaced by an older copy: other devices may hold them, and would count an increment twice if it came again under a second id. Such an operation is sent back as it was. If its timestamp lies beyond what the server accepts now, it waits, with the changes that follow it, until the server's time gets there. If the rewrite itself fails (e.g. a storage error, `CLOCK_REBASE_FAILED`), the session ends before anything is uploaded and is tried again; the changes stay pending.

`sync:clock-rebase` reports `rebasedCount` and `maxSkewMs` for DevTools and custom handling.

`.auto()` timestamp fields are data, filled in from the device's clock when the record is written. They are not corrected.

Stores that implement the sync contract by hand may omit `rebaseUnsyncedOperations` and `setClockReferenceOffset`. Sync then waits (`clock-error`) while the clock is fast.

Each open tab corrects its own operations. Two tabs that edited the same field offline can therefore lose the order between them when the clock of one was wrong for a time that cannot be known.

## When the server's clock was wrong

A sync server whose clock runs ahead accepts timestamps from the future and spreads them. Once its clock is right again those timestamps are in the log for good, and only a later one can replace the values they carry. So such a server goes on accepting timestamps **up to the newest one its log holds**, and says so in the handshake (`acceptsTimestampsThrough`). Devices go on working at once. Nobody can reach noticeably further into the future than the log already does, and the exception ends by itself when real time catches up.

Until then, changes to a value that carries a future timestamp are ordered by who had seen what, not by real time, so of two concurrent changes to it either may win.

What to do as the operator:

- Set the clock and keep it synchronized (NTP). Nothing else is needed for sync to go on.
- A device whose own clock is as far ahead as the server's was reports `clock-error` until its clock is set.
- A backup taken while the log holds future timestamps is refused on import (`INVALID_TIMESTAMP`) until real time has passed them. Take or keep one from before.
- When the clock was ahead by months, restoring a backup from before that and starting a new `historyEpoch` is the way to a log without such timestamps.

A server whose clock steps **back** refuses timestamps it would have accepted a moment before. The refusal (`INVALID_TIMESTAMP`) is retriable: the device keeps the change, reconnects, measures the clock again and corrects the change if needed. A change that really lies in the future is therefore pulled back at the next handshake, not sent again and again.

## Timestamp encoding

HLC timestamps serialize to a string that must sort lexicographically in exactly the same order as `HybridLogicalClock.compare`: a zero-padded 15-digit wall time, a zero-padded 5-digit logical counter, and the node id (`001712188800000:00042:node-abc` style). Stored version columns, fold states and the operation log rely on that property for every last-write-wins comparison, so both components are hard-bounded:

- **The logical counter is capped at 99,999** (`MAX_LOGICAL`, exported from `@korajs/core`). When an increment would exceed the cap, reachable when the physical clock is frozen behind the HLC (drift-freeze after a corrected fast clock) and every write increments the counter, the clock **carries into wall time** instead: wall time advances by 1ms and the counter resets to 0. Monotonicity and serialized ordering are both preserved. `receive()` rejects remote timestamps with non-integer or negative fields or a logical counter beyond the cap (`InvalidTimestampError`, code `INVALID_TIMESTAMP_FIELDS`) before adopting any state, and the sync server rejects such operations at ingest.
- **Wall time has a 15-digit horizon** (10^15 ms, roughly the year 33658). `serialize()` throws on values at or beyond it. Unreachable by honest clocks, this only guards against hand-built timestamps that would silently overflow the padded slot and corrupt lexicographic ordering.
