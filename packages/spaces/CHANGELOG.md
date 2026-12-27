# @korajs/spaces

## 1.0.0-beta.16

### Patch Changes

- 7bbb7e9: The PostgreSQL driver moves from postgres.js 3.4.x to 4.x (`postgres` peer range `^4.3.0`; new apps from `create-kora-app` and `kora deploy` get `^4.3.0`). postgres.js 3.4.8 to 3.4.11 crash the process when PostgreSQL ends a connection in the middle of a transaction: an uncaught `TypeError: Cannot read properties of null (reading 'write')` (from `nextWrite` in the driver's `connection.js`) escapes every handler, and every transaction waiting on that client hangs forever. Ended connections are routine: `pg_terminate_backend`, a password change retiring old logins, a managed database's maintenance or failover. 4.x rejects those calls with the server's error and the pool reconnects. Regression tests end the connections of the Postgres server store and of `PostgresUserStore` while a call is held inside its transaction (a row lock, no timers) and other calls run beside it and check that nothing escapes and nothing hangs; they fail on 3.4.8 and 3.4.11.

  `postgres` is a peer dependency: an app gets the fix only once its own `postgres` dependency is `^4.3.0` (`pnpm add postgres@^4.3.0`). postgres.js 4 is an ES module (`require('postgres')` returns the module, its function is `.default`) and needs Node.js 18 or later; Kora's own Postgres stores and drizzle-orm 0.45's postgres-js adapter work with it unchanged. Read postgres.js's [4.0 upgrade notes](https://github.com/porsager/postgres/releases/tag/v4.0.0) for code of your own that uses the client directly: `sql.array()` is removed, the server now types untyped parameters (`infer: false`), and a statement after its transaction has ended rejects.

  `kora doctor --db` and its migration dry run load `postgres` with `import()` instead of `require`, so they read an app's postgres.js 4 on every supported Node.js (`require` of an ES module needs Node.js 20.19 or 22.12).

- Updated dependencies [db74fb6]
- Updated dependencies [38a67fe]
- Updated dependencies [8c39318]
- Updated dependencies [edd824c]
- Updated dependencies [db74fb6]
- Updated dependencies [db74fb6]
- Updated dependencies [dc280c0]
- Updated dependencies [6ae036c]
- Updated dependencies [be35b21]
- Updated dependencies [76f009a]
- Updated dependencies [0888720]
- Updated dependencies [7bbb7e9]
- Updated dependencies [db74fb6]
- Updated dependencies [383f1b0]
- Updated dependencies [38a67fe]
- Updated dependencies [1451557]
- Updated dependencies [96a48e4]
- Updated dependencies [6ae036c]
- Updated dependencies [8c39318]
  - @korajs/core@1.0.0-beta.16
  - @korajs/server@1.0.0-beta.16
  - @korajs/react@1.0.0-beta.16

## 1.0.0-beta.15

### Minor Changes

- 8411be3: Access rules can require a real membership: `member(field, minRole, { grants: false })` and `memberOfKey(field, minRole, { grants: false })` hold only through a row of the memberships collection or ownership of the group record, never through a capability grant (`AuthContext.accessGrants`, such as a share link), whatever role the grant names. Evaluation, the compiled download scope and history gating all honor it, so a group reached only through a grant never enters such a rule's scope; a user holding both is judged on the membership's role. `defineSchema` refuses a non-boolean `grants` and leaves the default out of the resolved rule, so the read-rules key of existing schemas is unchanged (turning `grants` off changes it, and devices are re-scoped once). `MembershipView.roleOf` and `groupKeys` take an optional `{ grants: false }` for `custom()` checks; without it they count grants as before. On the server, grant-derived intervals now carry `source: 'grant'` (never stored, reconciled or reported by `roleOf`). `@korajs/spaces` declares `space_members` and `space_invitations` with `{ grants: false }`: a share-link holder receives the space's records, not its member list or its invitations (the read rules change, so each device of an app using the kit is re-scoped once after the upgrade).
- 96be917: Spaces no longer tell someone who can't manage a space whether it exists or who is in it. Inviting, changing a role, removing a member and transferring now check the caller's authority before anything else. Everyone without it gets `FORBIDDEN`, whether the space is missing, live or deleted, and whatever the target. Before, they could get `SPACE_NOT_SYNCED`, `SPACE_NOT_FOUND`, `NOT_A_MEMBER`, `ROLE_CHANGED` or `CANNOT_CHANGE_OWNER`.

  **Behaviour change:** the creator of a space created offline that hasn't reached the server yet now gets `FORBIDDEN` instead of `SPACE_NOT_SYNCED` when inviting, because the server can't tell them apart from a stranger. The message says to retry once the space has synced. A manager of a deleted space still gets `SPACE_NOT_FOUND`.

### Patch Changes

- 34b477d: Access rules are no longer behind a flag: a schema that declares `access` is enforced by the sync server, and the built-in stores install it with no option. `experimentalAccessRules` (server) and `accessRulesEnforced` (`store.setSchema`) are deprecated and have no effect; the server option logs a warning. A store without a membership index (a custom store lacking `getMembershipIntervals` or `getAccessIndexState`) is refused for an access schema (`ACCESS_RULES_UNSUPPORTED_STORE`) instead of serving it unchecked, and a session for which the rules are not in force (it started before the schema declared them, or the store is rebuilding its membership index) is refused retriably (`ACCESS_RULES_CHANGED`) on every path (messages, relays, deliveries, Yjs, presence, blobs) and reconnects under them; a write it had in flight is not refused for good.

  A replace-mode backup restore (and any rebuild that opens memberships at sequence 0, such as a newly indexed group collection) now starts a new membership index generation, bound into the rules key the server announces, so every device is re-scoped in full at its next handshake. Before, a device that was away during a revoke kept the group's records after a restore, and a device granted while away could miss the records created before its watermark.

  `server.access.roleOf` and `tx.roleOf` return `proof`, the value to store as evidence that a role held (`since` repeats across restores). `@korajs/spaces` records it on invitations, so an invitation pending at an index rebuild stops working. Server stores may implement `isAccessIndexReady()` and `accessIndexGeneration()` (the built-in ones do): sessions are refused while any instance rebuilds the index (a schema install, a transform change or a restore; the rebuilds are counted, a failure part-way keeps access rules out of force until one succeeds, and `roleOf` throws a retriable `ACCESS_INDEX_NOT_READY` meanwhile), and sessions compiled before a rebuild are ended (at their next message, or by `server.revalidateAccessSessions()`, which runs on every delivery poll and after `/__kora/backup/import`).

- 22f5d75: `useMembers`, `useInvitations` and `useMyRole` no longer throw "Store not initialized" when they render before the store opens. With first-visit read-through the tree renders before `app.ready`, and these hooks called `app.getStore()` while rendering, which broke the page (an error boundary) on a hard load of a collaborators panel. They now use the app's pre-ready collection accessors and the schema, which the app now exposes as `app.schema`. `schema` joins the reserved app properties, so a collection named `schema` is reached through `app.collections.schema`.
- a1261fa: New package: `@korajs/spaces`, sharing on top of access rules (experimental, with `experimentalAccessRules`). `spacesCollections({ roles, ownerRole, manageRole, groups })` adds the access configuration and three collections (members, pending invitations, server-only invitation secrets); `spacesRoutes` serves invite, re-send, revoke, describe, accept, decline, change role, remove, leave and transfer, each one `kora.transaction`; `transferSpace` is the operator's transfer; `koraAuthIdentity` identifies callers with `@korajs/auth`; `createSpaces` is the client (`accept` resolves once the device holds the membership); `useMembers`, `useInvitations` and `useMyRole` read the local store. Invitation tokens are stored as hashes, bound to the verified invited address, and stop working when re-sent or when the inviter's role or the space's owner changes. Invitation limits (pending per space, per inviter and address, per inviter, requests per user) are on by default. Guide: `docs/guide/sharing.md`.
- Updated dependencies [24f5531]
- Updated dependencies [6c72c04]
- Updated dependencies [4ddcff5]
- Updated dependencies [6fd998a]
- Updated dependencies [946dd42]
- Updated dependencies [8667762]
- Updated dependencies [5a2e9df]
- Updated dependencies [962db5d]
- Updated dependencies [003d7bf]
- Updated dependencies [2a267d4]
- Updated dependencies [0b461fa]
- Updated dependencies [047b788]
- Updated dependencies [8411be3]
- Updated dependencies [34b477d]
- Updated dependencies [033ba2e]
- Updated dependencies [1ee2a13]
- Updated dependencies [15c563b]
- Updated dependencies [a5c61ff]
- Updated dependencies [28ec1ef]
- Updated dependencies [9263bef]
- Updated dependencies [714ebd2]
- Updated dependencies [2072a33]
- Updated dependencies [eed5c87]
- Updated dependencies [b91b0ee]
- Updated dependencies [12ad88c]
- Updated dependencies [d6ec116]
- Updated dependencies [0c98891]
- Updated dependencies [5a17942]
- Updated dependencies [1b3be4a]
- Updated dependencies [ba4eaa7]
- Updated dependencies [180923d]
- Updated dependencies [b8f9e6f]
- Updated dependencies [d8fbc4e]
- Updated dependencies [f16c664]
- Updated dependencies [ed1877a]
- Updated dependencies [16ed395]
- Updated dependencies [9fb66f0]
- Updated dependencies [622e628]
- Updated dependencies [07a6222]
- Updated dependencies [ae1e0a9]
- Updated dependencies [ebf38cd]
- Updated dependencies [9afd6a0]
- Updated dependencies [d45441e]
- Updated dependencies [4d5f2a2]
- Updated dependencies [3caff5e]
- Updated dependencies [82c9f65]
- Updated dependencies [4e4ff72]
- Updated dependencies [95f5a26]
- Updated dependencies [39c24c6]
- Updated dependencies [dec63c6]
- Updated dependencies [ea9f219]
- Updated dependencies [941c67e]
- Updated dependencies [ab20522]
- Updated dependencies [2b9b8b5]
- Updated dependencies [3d1816b]
- Updated dependencies [0173675]
- Updated dependencies [89cb4c4]
- Updated dependencies [166c2a5]
- Updated dependencies [aa834a9]
- Updated dependencies [fdebfac]
- Updated dependencies [80787fa]
- Updated dependencies [85479ed]
- Updated dependencies [35d91bd]
- Updated dependencies [7cac53f]
- Updated dependencies [e9bba9b]
- Updated dependencies [2b294b4]
- Updated dependencies [5b80d54]
- Updated dependencies [fef8dc8]
- Updated dependencies [f51b43c]
- Updated dependencies [7775735]
- Updated dependencies [678e2ff]
- Updated dependencies [e3b41ec]
- Updated dependencies [f03e493]
- Updated dependencies [87e09ca]
- Updated dependencies [b7175a5]
- Updated dependencies [d1c0f8a]
- Updated dependencies [528f576]
- Updated dependencies [c893d28]
- Updated dependencies [8c56d93]
- Updated dependencies [0b461fa]
- Updated dependencies [e531fa1]
- Updated dependencies [2c44930]
- Updated dependencies [e6d7372]
- Updated dependencies [b378fb9]
- Updated dependencies [4f1cbb0]
- Updated dependencies [22f5d75]
- Updated dependencies [a9726dc]
- Updated dependencies [8816154]
- Updated dependencies [1c9dbe0]
- Updated dependencies [76c76e7]
- Updated dependencies [ab5e75b]
- Updated dependencies [0388bd7]
- Updated dependencies [68cbb70]
- Updated dependencies [df7a430]
- Updated dependencies [b7f964a]
- Updated dependencies [6a38edf]
- Updated dependencies [d93d324]
- Updated dependencies [2ebe545]
- Updated dependencies [ed0efbf]
  - @korajs/core@1.0.0-beta.15
  - @korajs/server@1.0.0-beta.15
  - @korajs/react@1.0.0-beta.15
