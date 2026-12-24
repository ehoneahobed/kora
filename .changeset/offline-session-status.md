---
"@korajs/sync": patch
---

A signed-in device that has been offline for longer than its access token lasts now reports `offline`, not `auth-required`. Before, `useSyncSummary` showed "Sign in to sync" after about 15 minutes without a connection, although the user was still signed in and sync resumed by itself. `getStatus().reason` is still `auth-loading` while sync waits for the session or a fresh token.
