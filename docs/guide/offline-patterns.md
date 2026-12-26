---
title: Offline Patterns
description: "Designing for offline as the default state: durable write queues, sync status UX, connectivity changes, and convergence in Kora.js apps."
---

# Offline Patterns

Kora treats offline as the default state. Every code path works without a network connection. Connectivity is a bonus that enables sync, not a prerequisite for functionality.

This guide covers how Kora's offline-first architecture works and how to build UIs that embrace it.

## How It Works

When your app performs a mutation (insert, update, delete), Kora does three things:

1. **Writes to the local store.** The record and its operation are committed to the local database (SQLite WASM on OPFS, or IndexedDB) in one transaction before the call resolves. A write whose promise resolved is durable: on the IndexedDB fallback the call also waits for a snapshot that holds it, and rejects with `WriteNotDurableError` (the write exists; do not retry it) when that snapshot cannot be saved.

2. **Creates an operation.** Every mutation produces an immutable, content-addressed Operation that captures exactly what changed, with a sequence number reserved in the same commit.

3. **Queues the operation for sync.** The operation joins a persistent outbound queue. When a connection exists it is uploaded once it is durable on the device; it counts as synced only when the server acknowledged it.

There is no "offline mode" to enable. The app is always offline-capable.

## Opening the App Offline: the App Shell

Kora keeps your **data** on the device, but the browser also needs the app's **interface**
(HTML, JavaScript, CSS, the SQLite WASM) to open with no network. Every web template
created by `create-kora-app` ships a service worker for that, generated at build time by
the `koraServiceWorker()` Vite plugin:

<!-- docs-check-prelude
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
// Defined in the scaffolded vite.config.ts.
declare function crossOriginIsolation(): unknown
declare function sqliteWasmHotfix(): unknown
-->

```typescript
// vite.config.ts
import { koraServiceWorker } from '@korajs/cli/vite'

export default defineConfig({
  plugins: [react(), crossOriginIsolation(), sqliteWasmHotfix(), koraServiceWorker()],
})
```

- **Production builds only.** `vite build` writes `dist/sw.js` and registers it from
  `index.html`. In `vite dev` nothing is registered, and any stale Kora worker on the dev
  origin is removed.
- **Precache:** the built shell and every hashed asset, the sqlite WASM, the OPFS proxy and
  your `public/` files, in a cache versioned by their content (`kora-shell-<version>`).
  Old versions are deleted when a new one activates.
- **One build per active worker.** While a worker is active, the tab runs that worker's
  build, online and offline alike, until the user accepts an update (or every tab of the
  app is closed: the waiting worker then takes over at the next start). Without this, an
  online reload would run the new deploy and a later offline reload the old build, against
  a database the new build already migrated.
- **Navigations** are network first (4 s timeout, `navigationTimeoutMs`). A page of a Kora
  build (the plugin marks every built page with `<meta name="kora-shell">`) that is not
  byte-identical to one of the active worker's own pages belongs to a newer deploy: the
  worker serves its own copy of that page (or its shell, for client-side routes) instead.
  Other documents (server-rendered pages, file downloads) pass through. Offline, after
  the timeout, or when the server answers `431` or `5xx`, the worker's own copy or shell is
  served, and the worker's console says which path answered what. Every other answer (a redirect,
  `401`, `404`) is passed on, and so is a failed download (`Content-Disposition: attachment`). So
  a page your server renders itself that fails with a `5xx` also opens the app. List in `bypass`
  the paths whose own error people must see: a sign-in callback outside `/auth` (one that answers
  with JSON too), a payment return, server-rendered pages, downloads that answer a failure without
  that header.
- **The build's own files** (everything precached, including the unhashed `sqlite3.wasm`
  and `public/` files) are cache first, so the active build never mixes in a newer
  deploy's bytes. Other hashed assets are cache first; everything else (API calls, for
  example) is network first with a cache fallback.
- **Cached on first use:** large files most visits never need, such as a help guide's
  pictures, can be left out of the first download with `koraServiceWorker({ lazy:
  ['/guide/img'] })`. Each is cached the first time it is fetched and then opens offline
  too. A page linked as a folder (`/guide/`) opens its `index.html` offline.
- **Never cached:** the sync endpoint (`/kora-sync`), auth routes (`/auth`), and
  `/__kora`, `/health`. Change the list with `koraServiceWorker({ bypass: [...] })`.
- **Updates:** a new deploy installs in the background and waits. The page shows "A new
  version is available. Reload"; only when the user accepts does it activate and reload (into
  the new build), so one page never mixes old and new assets and an older build never runs
  after a newer one migrated the database. If an older build is ever opened against such a
  database anyway, the store refuses it (`store:schema-ahead`, see
  [Storage configuration](./storage-configuration.md#a-database-a-newer-build-migrated)). To use your own UI, pass
  `koraServiceWorker({ updatePrompt: false })` and handle the event:

<!-- docs-check-prelude
declare function showMyToast(options: { onReload: () => void }): void
-->

```typescript
window.addEventListener('kora:update-available', (event) => {
  event.preventDefault() // also suppresses the built-in prompt when updatePrompt is true
  showMyToast({ onReload: () => (event as CustomEvent<{ update: () => void }>).detail.update() })
})
```

The same event is dispatched when another tab running a newer build supersedes this one
(`detail.reason: 'build-superseded'`, `detail.update` reloads into the new build), so one
handler covers both. Tabs that stay open on the old build stop writing until they reload: see
[App updates and multiple tabs](./app-updates.md). The plugin also stamps the build id the
version gate uses (`<meta name="kora-build">`; `koraServiceWorker({ buildId: false })` opts out).

The production server's static headers are designed to work with it (see
[Production server](./production-server.md#static-files-and-the-offline-app-shell)).
The `tauri-react` template has no service worker: its interface is embedded in the
desktop binary and always opens offline.

### Knowing the shell is really there

A page cannot see whether the precache is complete: `navigator.serviceWorker.controller` is
`null` after a hard reload although offline reloads work, and a cache can be partly deleted
or evicted. So the worker answers for itself. The registration script asks the **active**
worker (`KORA_SW_STATUS`) at start, on `updatefound`, `controllerchange` and
`visibilitychange` (never on a timer), and the worker:

- checks every precached URL in `kora-shell-<version>`;
- when online and something is missing, refetches it past the HTTP cache and stores it **only
  if its SHA-256 equals the digest recorded at build time**. A mutable URL (`index.html`, the
  unhashed `sqlite3.wasm` copy, `manifest.webmanifest`) may already serve a newer deployment:
  those bytes are never written into this build's cache and the entry stays missing, so the
  shell reads `not-installed` until the newer worker installs and the user accepts it;
- compares the hashed scripts and styles the page runs with its own precache. A page that
  runs files the worker does not hold (a shift-reload online while an older worker is active)
  reads `other-build`: an offline reload would run the older build against a database this
  page may have migrated;
- records `misses`: same-origin requests it could not serve while the network failed, and
  cross-origin requests (a font CDN, analytics) that failed from a controlled page. Query
  strings are dropped and at most 50 are kept in memory.

The result is published as `globalThis.__KORA_SHELL__ = { v: 1, state, version, misses }`
(`state`: `installing`, `installed`, `not-installed`, `other-build` or `unsupported`) with a
`kora:shell` window event, and `app.offline.status().shell` reads it. A project built with an
older `@korajs/cli` publishes nothing, which reads as `shell-none`: update both packages.

Every template renders an `<OfflineBadge />` from `useOfflineReady()`: "Available offline"
(plus "may be cleared if unused" when the browser has not granted persistent storage),
"Preparing offline copy... 40%", or "Not available offline yet", with the first reason as its
tooltip. It is not rendered in `vite dev`. Delete the component and its one line in `App` to
remove it; the update prompt is separate and unchanged. See
[Offline readiness](/guide/offline-readiness) for the guarantees and
[the API reference](/api/offline).

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
import { useMutation, useQuery, useQueryState, useSyncStatus } from '@korajs/react'
const app = createApp({
  schema: defineSchema({
    version: 1,
    collections: { todos: { fields: { title: t.string(), completed: t.boolean().default(false) } } },
  }),
})
declare function showToast(message: string): void
-->

## Optimistic Mutations

All mutations in Kora are optimistic. When you call `app.todos.insert(...)`, the record appears in the local store and in any reactive queries immediately, before the operation syncs to the server.

```typescript
// No network round-trip: resolves once the local write committed
const todo = await app.todos.insert({
  title: 'Buy groceries',
})

// The record is immediately available
const found = await app.todos.findById(todo.id)
// found?.title === 'Buy groceries'
```

Reactive queries pick up the write right after it commits: subscribers are notified after the
commit, batched per microtask, and only when their result changed. With the opt-in
[instant updates](/guide/instant-updates) (`store: { instantUpdates: true }`) this tab's live
queries show the write in the same frame, before the commit. Check the measured latency on
your target devices with the store benchmarks; see `docs/benchmarks/baseline.md` in the repository.

This means your UI never waits for the network. Data is always local-first.

## The Operation Queue

When the device is offline, operations accumulate in a persistent outbound queue stored in the local database. The queue survives page refreshes, browser restarts, and device reboots.

When connectivity returns:

1. Kora reconnects to the sync server.
2. The client sends its version vector and its delivery watermark.
3. Queued operations of this device are sent to the server in causal order (dependencies before dependents).
4. The server resumes its delivery stream after the device's watermark, so the device receives exactly what it has not applied.
5. Incoming operations are folded into the local store per field (see [Conflict Resolution](/guide/conflict-resolution)); one the device cannot apply yet is quarantined and retried, never dropped.

The entire process is automatic. No developer intervention required.

## Reconnection Behavior

Kora manages reconnection automatically with exponential backoff:

| Attempt | Delay (before jitter) |
|---------|-----------------------|
| 1 | 1 second |
| 2 | 2 seconds |
| 3 | 4 seconds |
| 4 | 8 seconds |
| 5 | 16 seconds |
| 6+ | 30 seconds (max) |

The base delay is `min(initialDelay * 2^attempt, maxDelay)`, capped at a maximum of 30 seconds. A jitter of plus or minus 25% is applied to each delay so that many clients do not reconnect in lockstep. The backoff resets only after a connection stayed up for 10 seconds, and a reconnect counts only once the session reaches streaming. Dead connections are detected by heartbeats (about a minute of silence).

On each reconnection the handshake runs again. The protocol is resumable: if the connection drops during sync, delivery resumes from the device's watermark, not from the beginning.

## Monitoring Sync Status

Use `useSyncStatus` in React to track the current sync state:

```tsx
function SyncIndicator() {
  const status = useSyncStatus()

  return (
    <div>
      <span>{status.status}</span>
      {status.pendingOperations > 0 && (
        <span>{status.pendingOperations} changes pending</span>
      )}
    </div>
  )
}
```

### Sync States

| State | Meaning |
|-------|---------|
| `'connected'` | Session open; the initial exchange has not finished |
| `'reconnecting'` | Connection lost; reconnecting with backoff |
| `'syncing'` | Actively exchanging operations |
| `'synced'` | All local operations acknowledged by the server |
| `'offline'` | No connection to the sync server. Also a signed-in user whose access token ran out while the server can't be reached (`reason: 'auth-loading'`): sync resumes by itself |
| `'auth-required'` | Sync waits for someone to sign in |
| `'encryption-locked'` | Sync waits for `app.encryption.unlock()` (end-to-end encryption) |
| `'clock-error'` | The server refuses this device's timestamps and they cannot be corrected; sync checks again by itself. A wrong clock alone does not cause it: see `clockWarning` |
| `'error'` | Connection failed (will retry automatically) |
| `'schema-mismatch'` | Client and server schema versions are incompatible |

Besides `status` and `pendingOperations`, the status reports `heldOperations` (writes waiting for
another user, or unassigned writes), `localDurability` (`'degraded'` when local storage cannot
persist) and more; see [React Hooks](/guide/react-hooks#usesyncstatus).

## Designing UIs for Offline-First

Building offline-first UIs requires a shift in thinking. Here are the key patterns.

### No Network Spinners for Local Data

All data comes from the local store, so queries never wait for the network. The local query runs
right after a component mounts: the first render returns `[]` and the rows follow immediately. For
most lists that is invisible. Where an empty state would flash ("No todos yet"), wait for `ready`:

```tsx
function TodoList() {
  const { data: todos, ready } = useQueryState(app.todos.where({ completed: false }))
  if (!ready) return null
  if (todos.length === 0) return <p>No todos yet</p>
  return (
    <ul>
      {todos.map((todo) => (
        <li key={todo.id}>{todo.title}</li>
      ))}
    </ul>
  )
}
```

The other loading state is app startup: `<KoraProvider>` renders at once while the local database
opens, so show a skeleton until `useQueryState(...).ready` is true (or pass `waitForStorage` with a
`fallback` to hold the tree back instead).

### Show Sync Status, Not Connection Status

Users care about whether their data is saved, not whether a WebSocket is connected. `useSyncSummary()` frames the status that way, with the wording rules Kora's own apps use: offline is calm (`working` tone, "Everything is saved on this device"), nothing is called synced before the server confirms it, and the `attention` tone is kept for states someone must act on:

```tsx
import { useSyncSummary } from '@korajs/react'

function StatusBar() {
  const sync = useSyncSummary()
  // sync.tone: 'ok' | 'working' | 'attention'; sync.state: 'synced', 'offline', 'downloading', ...
  return <span className={`status ${sync.tone}`} title={sync.detail}>{sync.title}</span>
}
```

`sync.downloading` is true until the first download from the server has finished: show "Downloading…" then, never an empty state or a first-run setup, or a new device could create data that already exists. Outside React, `summarizeSyncStatus(app.sync.status)` from `korajs` returns the same summary.

### Let Users Keep Working

Never block user actions because the device is offline. Mutations always succeed locally:

```tsx
// GOOD: Works offline, operations queue automatically
function AddTodo() {
  const addTodo = useMutation(app.todos.insert)

  return (
    <button onClick={() => addTodo.mutate({ title: 'New task' })}>
      Add Task
    </button>
  )
}
```

If a particular action requires server confirmation (such as a payment), you can await the mutation and check sync status, but this should be the exception, not the rule.

### Handle Conflicts Gracefully

Concurrent edits merge automatically. For cases where you want to inform the user that a conflict was resolved, listen for merge events:

```typescript
app.on('merge:conflict', (event) => {
  // Show a non-blocking notification
  showToast(`"${event.trace.field}" was updated by another device`)
})
```

This is optional. By default, conflicts resolve silently and the UI updates to reflect the merged state. Separately, a write the server **refuses** (a constraint, a validator, an access rule) is reported with `sync:operation-rejected` and undone on its author; surface that one to the user. The component that made the write can show it directly: `useMutation(fn, { onRejected })` and its `rejected` state report a permanent refusal of that call's writes, even after a long offline period (see [React Hooks](/guide/react-hooks)).

## Offline-First Checklist

When building features, verify these offline behaviors:

- [ ] All CRUD operations work with no network connection
- [ ] Reactive queries update immediately on local mutations
- [ ] No loading spinners for data that comes from the local store
- [ ] The app starts and is usable before the sync connection is established
- [ ] The deployed build reopens with the network off (the app shell)
- [ ] Pending changes survive a page refresh
- [ ] When connectivity returns, changes sync without user intervention
- [ ] Conflicting edits from multiple devices merge cleanly
- [ ] The UI communicates sync state without alarming the user

## How Operations Survive Offline

Operations are durable by design:

1. **Content-addressed.** Each operation's ID is a hash of its content. Duplicate operations are automatically deduplicated.

2. **Causally ordered.** Each operation records which operations it depends on, forming a directed acyclic graph (DAG). This ensures operations are applied in the correct order even when they arrive out of sequence.

3. **Persisted locally.** The operation log is stored in the same local database as your data. It persists across page refreshes, app restarts, and device reboots.

4. **Idempotent sync.** Receiving the same operation twice is harmless. Content-addressing catches duplicates automatically. This means the sync protocol does not need exactly-once delivery: at-least-once is sufficient.

5. **Never dropped.** An operation the device cannot apply yet is quarantined durably and retried; one the server refuses is kept in the rejected list with its reason; and the device recovers its own writes from the server if its local log lost them.

As long as the browser's storage is intact, no operation is lost. Ask for persistent storage
(`store.persistence`, see [Storage Configuration](/guide/storage-configuration#durable-storage-persist))
so the browser does not evict it under storage pressure.

## Keeping a course, a project, a folder

`useOfflineReady()` judges what the app is showing. To promise that something stays available
(a course the user saved), call `useOfflineKeep(app.lessons.where({ courseId }), { files: true })`
in the component that offers it, or `app.offline.keep(...)` from an event handler for a
persistent pin. The records (and, with `files`, their attachments) are fetched in the background
and `useOfflineReady()` is `ready` only once they are all on the device. See
[Offline readiness](/api/offline#keeping-data-keep-release-hold) for limits and failure reasons.
