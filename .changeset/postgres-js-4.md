---
"@korajs/server": patch
"@korajs/auth": patch
"@korajs/spaces": patch
"@korajs/cli": patch
---

The PostgreSQL driver moves from postgres.js 3.4.x to 4.x (`postgres` peer range `^4.3.0`; new apps from `create-kora-app` and `kora deploy` get `^4.3.0`). postgres.js 3.4.8 to 3.4.11 crash the process when PostgreSQL ends a connection in the middle of a transaction: an uncaught `TypeError: Cannot read properties of null (reading 'write')` (from `nextWrite` in the driver's `connection.js`) escapes every handler, and every transaction waiting on that client hangs forever. Ended connections are routine: `pg_terminate_backend`, a password change retiring old logins, a managed database's maintenance or failover. 4.x rejects those calls with the server's error and the pool reconnects. Regression tests end the connections of the Postgres server store and of `PostgresUserStore` while a call is held inside its transaction (a row lock, no timers) and other calls run beside it and check that nothing escapes and nothing hangs; they fail on 3.4.8 and 3.4.11.

`postgres` is a peer dependency: an app gets the fix only once its own `postgres` dependency is `^4.3.0` (`pnpm add postgres@^4.3.0`). postgres.js 4 is an ES module (`require('postgres')` returns the module, its function is `.default`) and needs Node.js 18 or later; Kora's own Postgres stores and drizzle-orm 0.45's postgres-js adapter work with it unchanged. Read postgres.js's [4.0 upgrade notes](https://github.com/porsager/postgres/releases/tag/v4.0.0) for code of your own that uses the client directly: `sql.array()` is removed, the server now types untyped parameters (`infer: false`), and a statement after its transaction has ended rejects.

`kora doctor --db` and its migration dry run load `postgres` with `import()` instead of `require`, so they read an app's postgres.js 4 on every supported Node.js (`require` of an ES module needs Node.js 20.19 or 22.12).
