# @korajs/react

## 1.0.0-beta.16

### Patch Changes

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

## 1.0.0-beta.15

### Minor Changes

- d8fbc4e: First-visit parity, stage S4a: `KoraProvider` (React, Vue, Svelte) renders its children before `app.ready`, and the SQLite WASM and the store runtime load after the first paint. New `waitForStorage` prop restores the old gate (the provider renders `fallback` until the store is open). Until the store opens, `useQuery` and its siblings return empty values (`useQueryState().ready` is `false`) and `app.<collection>.where(...)` returns a deferred query with the same descriptor and `queryKey` as the real one. Writes made through `useMutation` before the store opens are queued, saved to a small IndexedDB journal first, and applied in order once the store opens; a tab closed in between does not lose them, and the next visit applies what is left (per user, with Web Locks so two tabs never apply an entry twice). A direct `await app.todos.insert(...)` before `app.ready` still throws `AppNotReadyError`; writes that use atomic helpers, writes to a collection with a `t.secret()` field and every write when `sync.encryption` is enabled wait in memory only and are not journaled (the journal would hold them before the store's at-rest transform could run). Each journaled insert gets its record id and time when the user acts, so a replay after a crash never creates a second record. A store that fails to open rejects waiting and later hook writes with `WRITE_NOT_APPLIED` (saying whether the write was kept for the next start), and `close()` before the deferred start rejects them too. A recovered write that fails is retried at the next start when the cause is transient and reported with the new `journal:write-failed` event when it is not. Entries made by another user, or before anyone was signed in, wait for their owner. `await app.ready` keeps its meaning, and a connection requested with `autoConnect` or `app.sync.connect()` now starts in parallel with the store open.

  `korajs`'s `createApp` is a small shell that loads the runtime with a dynamic import after the first paint (or at once outside a browser). New `lite` entries (`@korajs/core/lite`, `@korajs/store/lite`, `@korajs/sync/lite`) hold the few modules the first paint needs so bundlers do not pull the runtime in with them; the packages declare `"sideEffects"` (the SQLite worker entry stays listed). The templates drop the startup `fallback`, call `app.sync?.connect()` without waiting for `ready`, and show their empty state only once `useQueryState().ready`; the offline-shell registration script is minified. `KoraAppLike` gains an optional `collections`, and `SyncTransport` an optional `warmUp(url)`.

  Access-rule validation no longer runs on the critical path of a production browser bundle: `defineSchema` validates `access` eagerly when the compiler is loaded (development builds of `korajs`, a server, the Kora runtime) and otherwise on the first read of `schema.access`, which the runtime forces while it opens, so a bad rule still surfaces as an `app.ready` rejection with the same error. `@korajs/core` exports `registerAccessCompiler` and `AccessNotLoadedError`; `@korajs/server` registers the compiler itself. The sync engine's query-subset reconnect is avoided at startup: the queries subscribed before the store opens are registered with the sync engine before it starts. `WriteOptions` gains internal `recordId`, `recordIds` and `writtenAt` (used by the journal). `bundle-budget` reports gzip per package. A write held in memory only raises the new `journal:memory-only` event. `sync.authClient` can be wrapped in the new `lazyAuthSync(() => import(...))` to keep the sign-in client out of the first paint, and `WriteOptions` no longer carries the journal's internal `recordId`, `recordIds` and `writtenAt` fields.

  The Vue, Svelte and Tauri sync templates load the sign-in client after the first paint, like the React ones. The K3 budget is a no-growth ratchet (CI compares head with the merge base measured on the same runner; the template adds 25.3 KB gzip, 22.5 KB brotli, the floor the first screen needs; ratchet 26,330 bytes). The absolute first-paint values (1.0 s on Slow 4G, 250 ms on broadband) are the nightly dedicated-host contract and are reported, not enforced, in CI.

  The write journal now identifies each write (`opKey`) and `@korajs/store` records it in a local table (`_kora_journal_applied`) in the same transaction as the write, exposed as `Store.hasJournalApplied` and `Store.forgetJournalApplied`, so a replay never applies a write twice or reverts a later edit. New events: `journal:discarded` (unsent writes thrown away by `deleteDatabase`) and `journal:write-expired` (raised with the count before unclaimed entries are removed). The sign-in client of every sync template loads behind an error boundary, so a failed chunk load leaves the app working. `lazyAuthSync` keeps its subscribers across a failed load. Listeners added before the app opened are told only when a status actually changed.

  `defineSchema` returns a lightweight schema synchronously; its full validation, access rules and the merge fold load with the runtime. Development builds, servers and tests validate at `defineSchema` as before; in a production browser build a schema error rejects `app.ready` (and `schema.access` before the runtime loaded throws the new `AccessNotLoadedError`). `@korajs/core` exports `finalizeSchema`. `createApp` validates its configuration (sync URL, encryption options, `store.workerUrl`, the schema) at the call in development builds and, in production builds, when the runtime loads: a bad option then rejects `app.ready` with the same `KoraError` and its fix. `@korajs/store/lite` splits `QueryError` out of the store's error module. Held journal writes (entries with no owner yet, or another user's) are reported through the held-writes contract (`sync.unassignedWrites`, `sync.assignHeld`, `sync.discardHeld`, `heldOperations`) and never expire. A runtime chunk that cannot be loaded is retried three times and then rejects `app.ready` with `RUNTIME_LOAD_FAILED`; the sign-in client chunk of the React, Vue and Svelte templates is retried the same way (`retryImport`).

  Review fixes: a failed chunk import (the lazy runtime, journal or recovery chunk after a deploy) recovers with one guarded page reload; `assignHeld` refuses a mismatched owner (`HELD_ASSIGN_USER_MISMATCH`, `NO_USER`, `NOT_READY`, `TARGET`); the journal claim runs in `BEGIN IMMEDIATE` (native SQLite too); CJS builds split the lite entries; the bundled server finalizes its schema explicitly; an unfinalized schema serializes with `unfinalized: true` instead of throwing. Fixed a race in which a query subscribing while `start()` was still reading the stored delivery watermarks saved 0 over them and left the offline status `data-incomplete` after a reload (`SyncEngine.watermarksPending`). New: the `journal:delete-blocked` event and `HeldNodeInfo.oldestWrittenAt`. CI runs the offline smoke test on the React, Vue and Svelte sync templates.

- 95f5a26: `useMutation` reports writes the sync server refuses. In React, Vue and Svelte, `useMutation(fn, { onRejected })` and a `rejected` state (`{ code, message, collection, recordId, operationId, operationIds, reverted, args }`) tell the component that made a write when the server permanently refuses it, even hours later after an offline period, so an app can show "this change was undone, and why" without listening to sync events. One `mutate()` call is one write: every operation it committed, including a delete's cascades and a whole `app.transaction()`; it is reported once. `reverted` is false only for the refusals the device keeps locally (`OUT_OF_UPLINK_SCOPE`, `NODE_ID_MISMATCH`, `SEQUENCE_CONFLICT`). Retriable rejections are not reported. A hook reports nothing after it unmounts, and tracks at most 500 unsynced writes; the app-level `sync:operation-rejected` event and `app.sync.getRejectedOperations()` still report every refusal. Tracking needs `<KoraProvider app={app}>`. Svelte's mutation also gains `subscribeRejected(fn)`.

  Two new sync events support it: `sync:operations-acknowledged` (`operationIds` the server stored) and `sync:operations-rewritten` (`reason`, `idMapping`: unsent operations re-authored under new ids by a clock rebase, a node-id rotation or a sequence renumbering).

- ea9f219: `app.offline.status()` and `app.offline.subscribe()` report whether a reload with no network would open the app with its data, and `useOfflineReady()` (React, Vue, Svelte `createOfflineReadyStore`) renders it. `data.state` is `complete` only on a durable completion mark, written in the same transaction as the delivery watermark of a fully applied final batch, cleared before a batch that narrows the view or removes records and by every watermark reset, and held back by a delivery-unit key while a unit that spans several transactions is open: a delivery that crashed or stalled mid-way is never `complete` after a reload. On the IndexedDB fallback a mark counts once a persisted snapshot holds it. Readiness changes reach other tabs through the new `kora-offline-meta-changed` bus message. The shell, files and sign-in components report `none`, zeros and `unknown` until their steps land, so no app reads `ready` yet. `offline` joins the reserved app property names.
- ab20522: `app.offline.keep(query, { files })` keeps data on the device on purpose: it returns a handle (`status`, `subscribe`, `whenComplete`) and `app.offline.release`, `hold` (reference counted, for components) and `list` complete the API. Pins are stored in the device database, widen the sync query views so `data.state` is judged over them, are limited to 64 (`OFFLINE_PIN_LIMIT`) and refuse `limit`, `offset` and `include`. Holds of a closed or killed tab are pruned by the other tabs. With `files: true` one elected tab fetches the referenced blobs in the background, verified by SHA-256, and reports `quota`, `unavailable`, `integrity` or `error` failures; persistent storage is requested in the background. `useOfflineKeep` is available in `@korajs/react`, `@korajs/vue` and `@korajs/svelte` (and `korajs/*`). Blob stores gain a `durable` flag.
- ab5e75b: Accepting a new version never loses a write on screen, and apps share one honest sync summary.

  - The offline shell's update (`koraServiceWorker()`) waits until no write is still committing before the new version takes over and the page reloads. It dispatches `kora:update-waiting` meanwhile. Before, tapping "Reload" during a sale's commit could lose the sale. The store exposes the count it waits on: `store.pendingWriteCount()` and `store.whenWritesSettled()`, published to the page as `__KORA_WRITES__`.
  - `summarizeSyncStatus()` (`@korajs/sync`, `korajs`) and `useSyncSummary()` (`@korajs/react`) summarize a sync status for an indicator: tone, title, one honest line of detail, pending writes, and `downloading` while the first download runs. Four Kora apps had each written their own version.

### Patch Changes

- 1ee2a13: `AuthBoundKoraProvider` no longer leaves rejections unhandled. A `resolveSyncState()` that rejects after a failed open, and a `close()` that rejects on unmount, are now logged with `console.error`. An initialization error that can't be shown, because the session ended meanwhile, is logged too instead of being dropped silently.
- 07a6222: Test only: every exported React hook is mounted against an app whose `getStore()` throws until ready, so a hook that asks for the store while rendering fails CI instead of breaking a read-through page.
- df7a430: Version gate, stage 4: form drafts. `useFormDraft(formKey, initial, { fields })` (React hook, Vue composable, Svelte store; `korajs/react`, `korajs/vue`, `korajs/svelte`) keeps what the user was typing across the reload a new build asks for. Opt-in per form: nothing is stored unless a form calls it, and only the listed `fields` are drafted (in `sessionStorage`, under `kora-draft:<db>:<formKey>`).

  - Never drafted, even when listed: a field bound to a password input (`type="password"`, or `autocomplete` `current-password` / `new-password` / `one-time-code` / `cc-*`; observed when the binding first sees the input and on every type change, not only at save, and once seen never drafted again in that form, so a "show password" toggle, even before the first keystroke, does not draft it), an input marked `data-kora-sensitive`, a `t.secret()` field of `collection` (nothing of such a form is drafted until the schema is known), and `sensitive` fields (a dotted path such as `answers.ssn` removes that nested value; sensitivity is otherwise per top-level field); `allowSensitive` overrides (discouraged). A `sensitive`, `allowSensitive` or `safe` entry that is not a listed field warns.
  - Fail closed: the control is resolved at or inside the bound element (a component whose ref lands on a wrapper is read through it; any password control inside makes the field secret). A listed field with no resolvable `<input>` / `<textarea>` / `<select>` (values set from code, wrappers without a control) is not drafted unless listed in `safe`. `describeFormDraftInput()` (core bindings) is the shared resolver.
  - When the app enables encryption (`app.encryption`), no draft is stored at all: no plaintext copy, the form is simply not restored. (Decision for the design's deferred question; a sealed draft store may come later.)
  - A restored draft is removed at once and rewritten only on the next change; `clear()` after a successful submit; `clearFormDrafts(app)` (from `korajs`) removes every draft of the database on sign-out or a user change (with `namespaceByAuthUser`, of every namespace of the base name), and a draft written under another known `userId` is removed, never restored. `userId: undefined` means the session is still loading: nothing is restored, consumed or saved until the user is known, then the draft is restored (keeping what was typed meanwhile). Pass `null` when signed out. Vue accepts a ref or getter, Svelte a store or getter (or `draft.setUser()`).
  - `app:before-build-reload` saves the latest values synchronously before `app.reloadForNewBuild()` reloads.

  Review round: a `userId` getter is followed (an account switch it reports resets the form and restores that user's draft; values are never stored under another user); the last known user is tracked across loading states (alice, loading, bob never carries Alice's input to Bob); fields typed while the session loads win over the restored draft; `clear()` and the automatic "back at the initial values" removal keep the stored draft while the user is unknown; `allowSensitive` overrides dotted sensitive paths (`answers` or `answers.ssn`); `clearFormDrafts(app)` takes the app as documented (or a database name); equality checks never throw on `bigint` or cyclic values (`formValuesEqual`); an ancestor gaining `data-kora-sensitive` is observed in every binding (React and Vue observe attributes React or Vue does not re-render for).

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

## 1.0.0-beta.14

### Patch Changes

- a0965d3: Rich-text controller never drops local edits. Saves write the full live Y.Doc instead of a base
  snapshot plus tracked deltas, so a stored change arriving during the save debounce no longer
  discards the waiting typing. A refused save keeps the edits in the document; the next edit or the
  new `retrySave()` saves them, and the first successful save clears `error`. Edits still waiting
  when the editor is destroyed are saved. New `hasUnsavedChanges` and `getUnsavedState()` (for a
  recovery copy) on the controller and on `useRichText` in React, Vue and Svelte. Saves run one at
  a time.
- Updated dependencies [afe97c6]
- Updated dependencies [99cedc4]
- Updated dependencies [8b7de83]
- Updated dependencies [4ec1bc5]
- Updated dependencies [44ddf65]
- Updated dependencies [a1e5765]
- Updated dependencies [a0965d3]
- Updated dependencies [88654fa]
  - @korajs/store@1.0.0-beta.14
  - @korajs/sync@1.0.0-beta.14
  - @korajs/core@1.0.0-beta.14

## 1.0.0-beta.13

### Major Changes

- **Breaking.** `useQuery` renders `[]` before its first local result and throws query errors to
  the nearest error boundary (`throwOnError: false` to opt out); `useQueryState` returns
  `{ data, error, ready }`.
- `useMutation`, `useSyncStatus` and `useRichText` keep stable identities (StrictMode-safe); the
  hooks are SSR-safe.
- `createKoraHooks<typeof app>()` gives typed `useCollection`, `useQuery` and `useMutation`.
- `AuthBoundKoraProvider` gains a `locked` state for encrypted apps.

See the [1.0.0-beta.13 release notes](https://github.com/ehoneahobed/kora/blob/main/docs/releases/v1.0.0-beta.13.md) and the [upgrade guide](https://github.com/ehoneahobed/kora/blob/main/docs/guide/upgrading-to-beta13.md) (servers first, then clients).

## 1.0.0-beta.12

### Minor Changes

- Add application-owned classified initialization errors and serialized retry.

## 1.0.0-beta.11

### Minor Changes

- Add `AuthBoundKoraProvider`, which serializes authenticated app replacement,
  closes the prior user's app before mounting the next, and prevents stale provider
  trees from crossing an auth-user boundary.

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
  - @korajs/store@1.0.0-beta.9
  - @korajs/sync@1.0.0-beta.9

## 1.0.0-beta.6

### Patch Changes

- Updated dependencies
  - @korajs/store@1.0.0-beta.6

## 1.0.0-beta.5

### Patch Changes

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
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/sync@1.0.0-beta.5
  - @korajs/store@1.0.0-beta.5
  - @korajs/core@1.0.0-beta.5

## 1.0.0-beta.0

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
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/store@1.0.0-beta.0
  - @korajs/core@1.0.0-beta.0
  - @korajs/sync@1.0.0-beta.0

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

- Updated dependencies [5d2afa8]
  - @korajs/sync@0.6.1

## 0.6.0

### Minor Changes

- Public beta 0.6.0: Vue 3 and Svelte 5 bindings with shared QueryStore, sync-status controller, and richtext controller; `@korajs/core/bindings` shared types; `@korajs/auth` org hooks and providers for React/Vue/Svelte; presence/collaboration hooks; CLI scaffolds; `korajs/vue` and `korajs/svelte` meta-package re-exports; Svelte component precompile and KoraProvider context bridge fix.

### Patch Changes

- Updated dependencies
  - @korajs/core@0.6.0
  - @korajs/store@0.6.0
  - @korajs/sync@0.6.0

## 0.5.0

### Minor Changes

- b909e5a: v0.5 internal beta: structured apply results and sync apply-failure events, audit trace export, benchmark gates in CI, release-gate script, and E2E fixture hardening (SQLite worker + local multi-tab Playwright project).

### Patch Changes

- Updated dependencies [b909e5a]
  - @korajs/core@0.5.0
  - @korajs/store@0.5.0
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
  - @korajs/store@0.4.0
  - @korajs/sync@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - @korajs/core@0.3.1
  - @korajs/sync@0.3.1
  - @korajs/store@0.3.1

## 0.3.0

### Patch Changes

- 6a05e88: Performance: Replace O(n²) topological sort with binary heap in @korajs/core (19x faster sync for large operation sets).

  New: @korajs/auth package with sessions, TOTP MFA, organizations, RBAC, passkeys, encrypted tokens, and E2E operation encryption (912 tests).

  New: Full Preact-based DevTools UI panel with sync timeline, conflict inspector, operation log, and network status.

  Docs: Comprehensive documentation refinement — added API references for merge, sync, auth, and devtools; added authentication guide; expanded sync configuration guide; updated all package descriptions.

- Updated dependencies [6a05e88]
  - @korajs/core@0.3.0
  - @korajs/store@0.3.0
  - @korajs/sync@0.3.0

## 0.1.2

### Patch Changes

- Fix template path resolution in create-kora-app and add package READMEs
- Updated dependencies
  - @korajs/core@0.1.2
  - @korajs/store@0.1.2
  - @korajs/sync@0.1.2

## 0.1.0

### Minor Changes

- Initial release

### Patch Changes

- Updated dependencies
  - @korajs/store@0.1.0
  - @korajs/core@0.1.0
  - @korajs/sync@0.1.0
