# @korajs/auth

## 1.0.0-beta.16

### Patch Changes

- db74fb6: The in-memory sign-in limiter uses a bounded amount of memory. Keys are forgotten once their window has passed, and at most 50,000 accounts and, separately, 50,000 client addresses are tracked one by one (a new third argument of `InMemoryRateLimiter`). Beyond that, the address seen longest ago makes room, while new accounts share a fixed set of budgets, so no account that still counts is dropped. An IPv6 address counts as its /64 on sign-in, sign-up and password routes. A custom `RateLimiter` sees address keys as `<action>:ip:<address>`, sign-up included (`signup:ip:...`, before the bare address). Sign-in refuses an email over 254 characters with `400` before counting it (sign-up already did).

  The in-memory stores of OAuth sign-ins under way, device challenges and email send counts drop what has expired as new entries arrive.

- 8c39318: A wrong device clock no longer signs the person out. A slow device did not notice that its access token had expired: the server refused it at start and the client ended the session. It now refreshes once first. A fast device that believes its refresh token has expired presents it to the server anyway. Without a connection the session is locked at most, never ended, and the credentials stay until the server has decided. A clock that stands before the last contact, after a flat battery for example, no longer locks an offline session: the client's own time never runs backwards, so setting the clock back gives no offline time back either. Custom `AuthTokenStorage`s take part by adding `getClock` and `setClock`. The client learns the server's time from each refreshed token and judges expiry by it.
- 7bbb7e9: The PostgreSQL driver moves from postgres.js 3.4.x to 4.x (`postgres` peer range `^4.3.0`; new apps from `create-kora-app` and `kora deploy` get `^4.3.0`). postgres.js 3.4.8 to 3.4.11 crash the process when PostgreSQL ends a connection in the middle of a transaction: an uncaught `TypeError: Cannot read properties of null (reading 'write')` (from `nextWrite` in the driver's `connection.js`) escapes every handler, and every transaction waiting on that client hangs forever. Ended connections are routine: `pg_terminate_backend`, a password change retiring old logins, a managed database's maintenance or failover. 4.x rejects those calls with the server's error and the pool reconnects. Regression tests end the connections of the Postgres server store and of `PostgresUserStore` while a call is held inside its transaction (a row lock, no timers) and other calls run beside it and check that nothing escapes and nothing hangs; they fail on 3.4.8 and 3.4.11.

  `postgres` is a peer dependency: an app gets the fix only once its own `postgres` dependency is `^4.3.0` (`pnpm add postgres@^4.3.0`). postgres.js 4 is an ES module (`require('postgres')` returns the module, its function is `.default`) and needs Node.js 18 or later; Kora's own Postgres stores and drizzle-orm 0.45's postgres-js adapter work with it unchanged. Read postgres.js's [4.0 upgrade notes](https://github.com/porsager/postgres/releases/tag/v4.0.0) for code of your own that uses the client directly: `sql.array()` is removed, the server now types untyped parameters (`infer: false`), and a statement after its transaction has ended rejects.

  `kora doctor --db` and its migration dry run load `postgres` with `import()` instead of `require`, so they read an app's postgres.js 4 on every supported Node.js (`require` of an ES module needs Node.js 20.19 or 22.12).

- Updated dependencies [db74fb6]
- Updated dependencies [38a67fe]
- Updated dependencies [8c39318]
- Updated dependencies [edd824c]
- Updated dependencies [dc280c0]
- Updated dependencies [8c39318]
  - @korajs/core@1.0.0-beta.16

## 1.0.0-beta.15

### Minor Changes

- 47ce413: **Breaking:** every `AdminApi` method now takes the acting admin's id first and checks it with `isAdmin`. `listUsers(adminId, query?)`, `getUserSessions(adminId, userId)` and `getStats(adminId)` used to skip that check, so they returned every user's email, sessions or counts to whoever could call them. Each call is now also audited, as `admin.user_list`, `admin.session_list` or `admin.stats`.

  `deleteUser` and `revokeUserSessions` no longer silently leave a user's tokens valid. When the user store has no token revocation store and no `revokeAllForUser` is configured, they throw `AdminRevocationUnavailableError` (`ADMIN_REVOCATION_UNAVAILABLE`) before deleting anything. The built-in user stores provide a revocation store.

  To upgrade, pass the admin's id as the first argument to `listUsers`, `getUserSessions` and `getStats`.

- 3b539f4: Password reset and change in `createKoraAuthServer`: `passwordReset: { url, send }` serves `POST /auth/password/forgot` and `/auth/password/reset`, and `POST /auth/password/change` is always served. A reset link is single-use, hashed at rest, kept in the user store's database, valid for an hour and only while the account keeps the address; asking for one answers the same for every address; resetting ends every session of the account. Changing a password keeps the calling device signed in with new tokens and ends every other session. The client gains `requestPasswordReset`, `resetPassword` and `changePassword` (also on `useAuth()` in React, Vue and Svelte).

  Breaking: `PasswordResetManager` is now `new PasswordResetManager(userStore, { url, send, ... })` with `request`, `reset` and `change`; its tokens are stored hashed. The previous options (`onResetRequested`, `exposeTokenForDevelopment`, `maxRequestsPerEmail`) and the `PasswordResetError`, `ResetTokenExpiredError`, `ResetTokenNotFoundError` and `ResetRateLimitedError` classes are removed.

  Also: `UserStore.update()` now writes the profile only (email, name, emailVerified), so an update made from an earlier copy cannot undo a password change; passwords change through `updatePassword` and the new `updatePasswordIf` (required by password reset; the built-in stores have it). Requests to `handleRequest` may carry `waitUntil`, for serverless hosts, so emails sent after the response still go out.

  Additive: `RateLimiter.consume` (atomic check-and-count; `InMemoryRateLimiter` has it and sign-in uses it), `MfaVerifier.removeForUser` (`TotpManager` has it), `IssueTokenOptions.issuedAtMs`, and `TokenManager`/`BuiltInAuthRoutes.revokeAllForUser(userId, at?)` returning the cut-off. Sessions completed at MFA verification are dated from the first factor, so a revocation after it covers them; a revocation also cancels a pending MFA sign-in.

- d8fbc4e: First-visit parity, stage S4a: `KoraProvider` (React, Vue, Svelte) renders its children before `app.ready`, and the SQLite WASM and the store runtime load after the first paint. New `waitForStorage` prop restores the old gate (the provider renders `fallback` until the store is open). Until the store opens, `useQuery` and its siblings return empty values (`useQueryState().ready` is `false`) and `app.<collection>.where(...)` returns a deferred query with the same descriptor and `queryKey` as the real one. Writes made through `useMutation` before the store opens are queued, saved to a small IndexedDB journal first, and applied in order once the store opens; a tab closed in between does not lose them, and the next visit applies what is left (per user, with Web Locks so two tabs never apply an entry twice). A direct `await app.todos.insert(...)` before `app.ready` still throws `AppNotReadyError`; writes that use atomic helpers, writes to a collection with a `t.secret()` field and every write when `sync.encryption` is enabled wait in memory only and are not journaled (the journal would hold them before the store's at-rest transform could run). Each journaled insert gets its record id and time when the user acts, so a replay after a crash never creates a second record. A store that fails to open rejects waiting and later hook writes with `WRITE_NOT_APPLIED` (saying whether the write was kept for the next start), and `close()` before the deferred start rejects them too. A recovered write that fails is retried at the next start when the cause is transient and reported with the new `journal:write-failed` event when it is not. Entries made by another user, or before anyone was signed in, wait for their owner. `await app.ready` keeps its meaning, and a connection requested with `autoConnect` or `app.sync.connect()` now starts in parallel with the store open.

  `korajs`'s `createApp` is a small shell that loads the runtime with a dynamic import after the first paint (or at once outside a browser). New `lite` entries (`@korajs/core/lite`, `@korajs/store/lite`, `@korajs/sync/lite`) hold the few modules the first paint needs so bundlers do not pull the runtime in with them; the packages declare `"sideEffects"` (the SQLite worker entry stays listed). The templates drop the startup `fallback`, call `app.sync?.connect()` without waiting for `ready`, and show their empty state only once `useQueryState().ready`; the offline-shell registration script is minified. `KoraAppLike` gains an optional `collections`, and `SyncTransport` an optional `warmUp(url)`.

  Access-rule validation no longer runs on the critical path of a production browser bundle: `defineSchema` validates `access` eagerly when the compiler is loaded (development builds of `korajs`, a server, the Kora runtime) and otherwise on the first read of `schema.access`, which the runtime forces while it opens, so a bad rule still surfaces as an `app.ready` rejection with the same error. `@korajs/core` exports `registerAccessCompiler` and `AccessNotLoadedError`; `@korajs/server` registers the compiler itself. The sync engine's query-subset reconnect is avoided at startup: the queries subscribed before the store opens are registered with the sync engine before it starts. `WriteOptions` gains internal `recordId`, `recordIds` and `writtenAt` (used by the journal). `bundle-budget` reports gzip per package. A write held in memory only raises the new `journal:memory-only` event. `sync.authClient` can be wrapped in the new `lazyAuthSync(() => import(...))` to keep the sign-in client out of the first paint, and `WriteOptions` no longer carries the journal's internal `recordId`, `recordIds` and `writtenAt` fields.

  The Vue, Svelte and Tauri sync templates load the sign-in client after the first paint, like the React ones. The K3 budget is a no-growth ratchet (CI compares head with the merge base measured on the same runner; the template adds 25.3 KB gzip, 22.5 KB brotli, the floor the first screen needs; ratchet 26,330 bytes). The absolute first-paint values (1.0 s on Slow 4G, 250 ms on broadband) are the nightly dedicated-host contract and are reported, not enforced, in CI.

  The write journal now identifies each write (`opKey`) and `@korajs/store` records it in a local table (`_kora_journal_applied`) in the same transaction as the write, exposed as `Store.hasJournalApplied` and `Store.forgetJournalApplied`, so a replay never applies a write twice or reverts a later edit. New events: `journal:discarded` (unsent writes thrown away by `deleteDatabase`) and `journal:write-expired` (raised with the count before unclaimed entries are removed). The sign-in client of every sync template loads behind an error boundary, so a failed chunk load leaves the app working. `lazyAuthSync` keeps its subscribers across a failed load. Listeners added before the app opened are told only when a status actually changed.

  `defineSchema` returns a lightweight schema synchronously; its full validation, access rules and the merge fold load with the runtime. Development builds, servers and tests validate at `defineSchema` as before; in a production browser build a schema error rejects `app.ready` (and `schema.access` before the runtime loaded throws the new `AccessNotLoadedError`). `@korajs/core` exports `finalizeSchema`. `createApp` validates its configuration (sync URL, encryption options, `store.workerUrl`, the schema) at the call in development builds and, in production builds, when the runtime loads: a bad option then rejects `app.ready` with the same `KoraError` and its fix. `@korajs/store/lite` splits `QueryError` out of the store's error module. Held journal writes (entries with no owner yet, or another user's) are reported through the held-writes contract (`sync.unassignedWrites`, `sync.assignHeld`, `sync.discardHeld`, `heldOperations`) and never expire. A runtime chunk that cannot be loaded is retried three times and then rejects `app.ready` with `RUNTIME_LOAD_FAILED`; the sign-in client chunk of the React, Vue and Svelte templates is retried the same way (`retryImport`).

  Review fixes: a failed chunk import (the lazy runtime, journal or recovery chunk after a deploy) recovers with one guarded page reload; `assignHeld` refuses a mismatched owner (`HELD_ASSIGN_USER_MISMATCH`, `NO_USER`, `NOT_READY`, `TARGET`); the journal claim runs in `BEGIN IMMEDIATE` (native SQLite too); CJS builds split the lite entries; the bundled server finalizes its schema explicitly; an unfinalized schema serializes with `unfinalized: true` instead of throwing. Fixed a race in which a query subscribing while `start()` was still reading the stored delivery watermarks saved 0 over them and left the offline status `data-incomplete` after a reload (`SyncEngine.watermarksPending`). New: the `journal:delete-blocked` event and `HeldNodeInfo.oldestWrittenAt`. CI runs the offline smoke test on the React, Vue and Svelte sync templates.

- 941c67e: Offline readiness knows whether the signed-in session survives an offline reload (A3). `AuthSyncBinding` gains `resolveOfflineRestore()`, which `createKoraAuthSync` implements from the stored tokens: restorable only with both tokens stored, on storage that survives a reload, with a refresh token that has not expired and an offline grace (`maxOfflineGraceMs`, measured from the stored refresh token's issue time) that has not run out. A wall clock set back reports `clock-rollback`, and a 30 second watchdog re-checks while the session is restorable. `AuthTokenStorage` gains an optional `durability` (`durable`, `session`, `memory`): the default `localStorage` store is durable, `createMemoryAuthTokenStorage` and `sessionStorage` are not, and a custom store that does not say is `unknown`, so `app.offline` is never `ready` on an assumption. `createAuthTokenStorage({ store, durability })` declares it.

  `createApp({ offline: { auth } })` declares restorability for apps with their own sign-in (a bare `sync.auth` token function cannot know). `app.offline.status().auth` is now `restorable`, `not-restorable`, `unknown`, `loading` or `n/a`, and `ready` flips off when the session's limit passes.

- 23e61d9: **Breaking (beta):** `RbacEngine.resolveScopes` and `OrgScopeResolver.resolve` return a directional `SyncGrant` (`{ downlinkScopes, uplinkScopes }`) instead of one scope map, and the RBAC sync scopes now work.

  Before, a read-only grant added a `__readonly: true` key to the scope filter. The sync server treats every scope key as a record filter, so viewers synced no records at all, and their writes were refused only by accident. `'*:read'` was also matched literally, so a role granted `todos:read` got no scope.

  Now each collection's directions follow the role's permissions: `<collection>:read` to download, `<collection>:write` to upload (wildcards count). A collection the role may read but not write is in `downlinkScopes` only, so the server sends its records and refuses writes to it. `createKoraAuthServer({ resolveScopes })` and `ExternalJwtProvider({ resolveScopes })` accept a `SyncGrant` and pass it to the server as `downlinkScopes` / `uplinkScopes`. The new `SyncGrant` type is exported from `@korajs/auth/server`.

  To migrate: return the grant from `resolveScopes` as is (`(await rbac.resolveScopes(userId, orgId, collections)) ?? {}`), and read `grant.downlinkScopes` where you read the old map.

- c4e3022: TOTP code checks are now atomic. Before, with a store that returns copies (any database-backed `TotpStore`), two requests with the same code both signed in, one recovery code worked twice, and wrong guesses sent in parallel were counted once, which weakened the lockout. Checks for one user now run one at a time in each process.

  `TotpStore` gains a required `saveIf(secret, expectedRevision)`: an atomic conditional update, for example `UPDATE ... WHERE user_id = ? AND revision = ?` that checks the affected row count. `TotpManager` makes every write conditional on it and retries on a fresh read, so the guarantee holds across server processes too. It refuses a store without `saveIf` with `TOTP_STORE_NOT_ATOMIC`. Store the new `revision` field as is. `InMemoryTotpStore` implements `saveIf` and now returns copies.

### Patch Changes

- 0c1f8f3: New guide, [Offline Readiness](https://korajs.dev/guide/offline-readiness): what Kora guarantees (a `ready` app opens offline, a write whose promise resolved is never lost) and what the app is responsible for, with `app.offline.status()`, `keep`, the app shell and `<OfflineBadge />`, offline sign-in, storage-loss reporting and durable writes on the IndexedDB fallback.

  Upgrade notes for `1.0.0-beta.15`:

  - Update `korajs`, `@korajs/auth` and `@korajs/cli` together. An older `@korajs/auth` cannot report offline sign-in (`auth-unknown`, never `ready`); an older `@korajs/cli` plugin publishes no shell status (`shell-none`).
  - A custom `AuthTokenStorage` that does not declare `durability` reads as `unknown` and is never `ready`. Pass `durability: 'durable'` to `createAuthTokenStorage` for a store that survives a restart, or declare `offline.auth`.
  - A custom `ContentAddressedBlobStore` that does not declare `durable` counts as not durable: a pin that keeps files reports `storage-non-durable`. Declare `readonly durable = true` on a store whose bytes survive a restart.
  - On the IndexedDB fallback a write can now reject with `WriteNotDurableError` (it used to resolve even when its snapshot failed). The write exists; do not retry it.
  - An app with a bare `sync.auth` token function reads `not-ready` until it declares `offline.auth`.

- fa1d9de: `createAppSigner(authSecretFromEnv(), purpose)` from `@korajs/auth/server` signs the small values an app hands out (share links, invitations, unsubscribe links) with the sign-in secret: tokens are signed with the current secret and accepted when signed with any secret still listed in `KORA_AUTH_SECRET_PREVIOUS`, so changing the secret doesn't break links already sent. Each purpose has its own key, and expiry is optional.
- fe14504: Email verification in `createKoraAuthServer({ emailVerification: { url, send } })`: a single-use link is sent at sign-up (unless `sendOnSignUp: false`) and on `POST /auth/email/send-verification`, and `POST /auth/email/verify` marks the address verified. Only a SHA-256 of each token is stored, in the SQLite or Postgres user store's database (`getEmailVerificationStore()`); a link verifies only the account it was sent for, opened while signed in to it (so whoever registered someone else's address cannot get the owner to verify it by clicking the email), and only while the account still has that address; it expires after 24 hours and ends the user's other links. Sending is limited to 3 emails per user per hour, counted atomically; delivery failures are reported; sign-up never waits for the email. Production refuses an in-memory verification store. Clients get `authClient.sendVerificationEmail()`, `authClient.verifyEmail(token)` and `currentUser.emailVerified`, also on `useAuth()` in React, Vue and Svelte. Sign-in is never blocked on verification; sharing, organization invitations and OAuth linking check `emailVerified`. `oauth.autoLinkVerifiedEmail` now also requires the existing account to have verified the address, and `AdminApi.updateUser` resets `emailVerified` when it changes the address (unless it sets `emailVerified` too).

  Breaking (experimental API): `EmailVerificationManager` is now `new EmailVerificationManager(userStore, { url, send, ... })` with `send(userId, reason)` and `verify(token, userId)`; it no longer returns tokens in responses, and `EmailVerificationStore` stores token hashes (`take`, `countSend`, `deleteForUser`, `deleteExpired`); `UserStore` gains an optional `markEmailVerifiedIfEmail`. `VerificationTokenExpiredError` and `VerificationTokenNotFoundError` are removed (results carry `VERIFICATION_TOKEN_EXPIRED` and `VERIFICATION_TOKEN_INVALID`).

- 5bc62cf: Change the sign-in secret without signing anyone out. `KORA_AUTH_SECRET` signs and the comma-separated secrets in `KORA_AUTH_SECRET_PREVIOUS` are still accepted; sessions move to the new secret at their next refresh. `createKoraAuthServer` reads both when `jwtSecret` is left out, and `authSecretFromEnv()` (from `@korajs/auth/server`) returns the same for apps that pass `jwtSecret`. Templates use it and list `KORA_AUTH_SECRET_PREVIOUS` in `.env.example`.
- eb7228e: `createKoraAuthSync` loads the stored session of an auth client nobody initialized. Sync waits while the client is `loading`, and only the auth provider (`@korajs/auth/react` and the other bindings) called `initialize()`, so an app that used the client directly (a desktop till, a plain script) stayed signed out of sync after every restart, with a valid session stored. Found on KoraPOS.
- ba4eaa7: Things apps had to work out for themselves now work out of the box, found by running Kora apps on Kora Cloud:

  - **File storage without code.** `createProductionServer` keeps the bytes behind `t.blob()` fields where the host says (`KORA_BLOB_STORE_URL`, or `KORA_BLOB_DIR`), and sweeps unused bytes daily. Set `blobStore` to choose a store in code, or `false` to keep none. An app that wires blob callbacks itself is unchanged.
  - **Unused-file sweeps never take a new upload.** `collectBlobGarbage` keeps unreferenced blobs written within the last day (`graceMs`), because a device uploads a blob before the record that points at it. This applies to stores that know write times: `FilesystemBlobStore` now does, and a re-upload refreshes it. `@korajs/store/blob-object` exports the server-side helpers (`toServerBlobCallbacks`, `collectBlobGarbage`).
  - **Settings declared in `.env.example`.** Tags in comments mark what production needs (`[required]`), credentials (`[secret]`) and local-only settings (`[development]`). `parseEnvExample` and `missingRequiredEnv` in `@korajs/core` read them, `kora doctor` reports them (`--production` fails on a missing required one), and templates ship a tagged file with the file-store settings.
  - **Testing access rules across users.** `new TestServer(schema, { auth: true })` and `new TestDevice({ user: 'alice', ... })` sign devices in, so access rules apply as in production, without assembling devices from internals.
  - **Quieter logs.** The Postgres auth stores no longer print "already exists, skipping" notices on every start.
  - **Generated `AGENTS.md`** covers file storage, settings, multi-user tests and deploying.

- 40a4b5d: `ExternalJwtProvider` with `jwtSecret` now accepts any standard HS256 token header: one with a `kid` (Supabase includes one), one without `typ`, or one with its keys in another order. It used to accept only the exact bytes of `{"alg":"HS256","typ":"JWT"}` and refused those tokens. `alg: "none"`, every other algorithm, `crit`, and a `typ` other than JWT or `at+jwt` are still refused. Kora's own tokens keep the exact check. Asymmetric keys still need `validateToken`.
- d2c7797: An org admin can no longer demote or remove another admin. `updateMemberRole` and `removeMember` now return `403` when anyone but the owner targets an admin, matching the existing rule that only the owner adds or promotes admins. Leaving an org yourself is still allowed.
- 23ccf36: `OrgProvider` now works under React StrictMode. StrictMode reruns effects on mount, and that rerun destroyed the org session while the context still held it, so `useOrg` stopped following `switchOrg`. Its double render also left behind a session that never removed its client listener. Org sessions are now shared per client and reference-counted, the same way `AuthProvider`'s are, and released shortly after the last provider unmounts.
- e9457a6: `OrgClient` now has a server route for every method it calls. A new `routeOrgRequest(orgRoutes, { method, path, userId, body })` dispatches each request `OrgClient` makes to its `OrgRoutes` handler, so one server route serves the whole client. The guide now shows that route, replacing an example whose paths did not match the client.

  `OrgRoutes` gains `getMyMembership` (which `switchOrg` reads) and `leaveOrg`. Before, `switchOrg` and `leaveOrg` always failed. `OrgClient` now encodes ids as path segments.

- 00d1a1f: `generateAuthenticationOptions` now asks for `userVerification: 'required'` by default, matching `verifyAuthenticationResponse`, which requires the User Verified flag by default. It used to ask for `'preferred'`, so a device that skipped verification was refused. A new `requireUserVerification` option keeps the two in step. Pass `false` to both to accept sign-ins without user verification.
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
- eef4aee: A directional `SyncGrant` carries `type: 'sync-grant'`, and `resolveScopes` results are recognised by that marker rather than by their key names. A plain scope map whose collections are named `downlinkScopes` and `uplinkScopes` is no longer mistaken for a directional grant.
- 8889cb2: `TauriAdapterError`, `TauriStoreNotOpenError`, `TauriDatabaseInUseError` and `AuthProviderError` now extend `KoraError`, keeping their names and fields. `TauriDatabaseInUseError` gains the code `TAURI_DATABASE_IN_USE`, and `AuthProviderError` the code `AUTH_PROVIDER_ERROR`. `AuthEvent`'s `user` is now the client's `AuthUser`, the type `AuthClient.currentUser` returns, instead of a stale duplicate. `@korajs/tauri` now ships a README.
- e0306ec: Webhook delivery now connects to the address it checked, so DNS rebinding can no longer redirect a delivery to an internal address. Each attempt resolves the endpoint's host once, refuses it if any answer is private, and sends the request to that exact address with Node's `https`. The certificate is still checked against the host name. Before, `fetch` resolved the host a second time.

  Two more address ranges are now refused as private:

  - `::/96`, IPv4-compatible addresses;
  - `64:ff9b::/96`, NAT64 addresses carrying a private IPv4 address.

  A new `transport` option sends to a given address on runtimes without `node:https`. A custom `fetch` still resolves on its own and isn't pinned.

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

- 7e3df2f: One default location for the template databases (F8, F10): every template, the Tauri one
  included, now uses `./.kora/kora-server.db` and `./.kora/kora-auth.db` in `server.ts`,
  `.env.example` and its README (the Tauri server used `./kora-server.db`, and two different
  auth paths). `createSqliteServerStore`, `createSqliteUserStore` and `createSqliteOAuthStores`
  create the directory of their database file, so these defaults work on a fresh checkout.
- Updated dependencies [99cedc4]
- Updated dependencies [4ec1bc5]
  - @korajs/core@1.0.0-beta.14

## 1.0.0-beta.13

### Major Changes

- **Breaking. Security:** the default sync provider derives scopes from verified identity
  (`scopeValues`, `resolveScopes`) instead of the client's handshake; one `authenticateAccess`
  check guards every route; device and user revocation take effect immediately across instances;
  refresh rotation is atomic and safe across tabs.
- OAuth state is bound to the browser and purpose (linking starts at
  `POST /auth/oauth/:provider/link/start`); invitations require the verified invited email; MFA is
  enforced at sign-in (`MfaRequiredError`, `verifyMfa`); reset tokens are never disclosed; sign-in
  timing and rate limiting no longer reveal accounts; webhooks are signed `t=…,v1=…` and refuse
  private targets; passkeys require user verification.
- Offline users stay signed in (`authenticated-offline`); network failures never destroy tokens.
- Persistent user and revocation stores are required in production (`allowInMemory` to opt out);
  custom `TokenRevocationStore` and `OrgStore` implementations have new methods.
- Security fixes are described in the [security advisory](https://github.com/ehoneahobed/kora/blob/main/docs/releases/security-advisory-beta13.md).

See the [1.0.0-beta.13 release notes](https://github.com/ehoneahobed/kora/blob/main/docs/releases/v1.0.0-beta.13.md) and the [upgrade guide](https://github.com/ehoneahobed/kora/blob/main/docs/guide/upgrading-to-beta13.md) (servers first, then clients).

## 1.0.0-beta.11

### Minor Changes

- Make `createKoraAuthSync()` expose explicit loading, signed-out, anonymous, and
  authenticated states. Signed-out synchronization now suspends by default;
  anonymous synchronization requires `anonymous: 'allow'`.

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

## 1.0.0-beta.5

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/core@1.0.0-beta.5

## 1.0.0-beta.0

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

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @korajs/core@1.0.0-beta.0

## 0.6.0

### Minor Changes

- Public beta 0.6.0: Vue 3 and Svelte 5 bindings with shared QueryStore, sync-status controller, and richtext controller; `@korajs/core/bindings` shared types; `@korajs/auth` org hooks and providers for React/Vue/Svelte; presence/collaboration hooks; CLI scaffolds; `korajs/vue` and `korajs/svelte` meta-package re-exports; Svelte component precompile and KoraProvider context bridge fix.

### Patch Changes

- Updated dependencies
  - @korajs/core@0.6.0

## 0.5.0

### Minor Changes

- b909e5a: v0.5 internal beta: structured apply results and sync apply-failure events, audit trace export, benchmark gates in CI, release-gate script, and E2E fixture hardening (SQLite worker + local multi-tab Playwright project).

### Patch Changes

- Updated dependencies [b909e5a]
  - @korajs/core@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [ff155cd]
  - @korajs/core@0.4.0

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

## 0.3.0

### Minor Changes

- 6a05e88: Performance: Replace O(n²) topological sort with binary heap in @korajs/core (19x faster sync for large operation sets).

  New: @korajs/auth package with sessions, TOTP MFA, organizations, RBAC, passkeys, encrypted tokens, and E2E operation encryption (912 tests).

  New: Full Preact-based DevTools UI panel with sync timeline, conflict inspector, operation log, and network status.

  Docs: Comprehensive documentation refinement — added API references for merge, sync, auth, and devtools; added authentication guide; expanded sync configuration guide; updated all package descriptions.

### Patch Changes

- Updated dependencies [6a05e88]
  - @korajs/core@0.3.0
