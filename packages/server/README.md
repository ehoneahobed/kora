# @korajs/server

The self-hosted sync server for Kora.js: stores every operation, folds records exactly as devices
do, enforces scopes, access rules, constraints and your validators, and relays changes between
devices over WebSocket or HTTP long-polling. SQLite and Postgres stores are built in.

## Install

```bash
pnpm add @korajs/server@beta
```

## Quick start

<!-- docs-check: standalone -->
```typescript
import { createProductionServer, createSqliteServerStore } from '@korajs/server'
import { defineSchema, t } from 'korajs'

const schema = defineSchema({ version: 1, collections: { todos: { fields: { title: t.string() } } } })

const store = createSqliteServerStore({ filename: './kora-server.db' })
await store.setSchema(schema)

const server = createProductionServer({
  store,
  staticDir: './dist', // the built app, served with an offline app shell
  syncPath: '/kora-sync',
  syncOptions: { schemaVersion: schema.version },
  operationalAuth: { adminToken: process.env.KORA_ADMIN_TOKEN },
})

console.log(`Listening on ${await server.start()}`) // PORT, default 3001
```

For production use Postgres (`await createPostgresServerStore({ connectionString })`), an auth
provider (`createKoraAuthServer().auth` from `@korajs/auth/server`, or your own
`TokenAuthProvider`), and the operational tokens. The server reads the settings a host sets when
the app passes none: `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN`,
`KORA_INSIGHTS_TOKEN`, `KORA_TRUST_PROXY`, `KORA_ALLOWED_ORIGINS`, and `KORA_BLOB_STORE_URL` or
`KORA_BLOB_DIR` for the bytes behind `t.blob()` fields.

<!-- docs-check: standalone -->
```typescript
import { createPostgresServerStore, createProductionServer, TokenAuthProvider } from '@korajs/server'

declare function verifyToken(token: string): Promise<{ id: string } | null>

const server = createProductionServer({
  store: await createPostgresServerStore({ connectionString: process.env.DATABASE_URL ?? '' }),
  syncOptions: {
    auth: new TokenAuthProvider({
      validate: async (token) => {
        const user = await verifyToken(token)
        // The grant decides what this session may read and write.
        return user ? { userId: user.id, scopes: { todos: { userId: user.id } } } : null
      },
    }),
  },
})
```

`operationalAuth: { mode: 'disabled' }` serves no operational endpoint at all, whatever tokens the
host sets. `createSharedServer` hosts several independent runtimes, each with its own store, users and
host name, in one process: see
[Several apps in one process](https://korajs.dev/guide/production-server#shared-server).

## Stores

| Store | Use |
|-------|-----|
| `createSqliteServerStore({ filename })` | One server process |
| `await createPostgresServerStore({ connectionString })` | Production, several instances |
| `new MemoryServerStore()` | Tests |

`store.setSchema(schema)` creates one table per collection and enables scope, constraint and
relation checks; `queryCollection`, `findRecord` and `countCollection` read them. Server-side
writes go through `server.kora.apply(...)`, the same pipeline as sync.

## Testing

The store parity suite runs against Memory and SQLite, and against Postgres when `DATABASE_URL` is
set:

```bash
DATABASE_URL="postgres://user:pass@localhost:5432/kora_test" pnpm --filter @korajs/server test -- tests/integration/server-store-parity.test.ts
```

## Documentation

[Production Server](https://korajs.dev/guide/production-server),
[Access Rules](https://korajs.dev/guide/access-rules),
[Server-side Validation](https://korajs.dev/guide/server-side-validation) and the
[Server API reference](https://korajs.dev/api/server).

## License

MIT
