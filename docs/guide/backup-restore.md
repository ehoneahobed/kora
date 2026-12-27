---
title: Backup and Restore
description: "Back up and restore Kora.js sync server data: backup commands, storage format, scheduling, and recovery workflows for offline-first apps."
---

# Backup and Restore

Kora supports two backup paths:

- **Local app backups** for a client database, using `app.exportBackup()` and `app.importBackup()`.
- **Sync server backups** for all synced operations on the server, using the `kora backup` CLI.

Use local app backups for user-controlled export/import, desktop app data portability, or support workflows. Use sync server backups for production operations, disaster recovery, and environment migration.

<!-- docs-check-prelude
import { createApp, defineSchema, t } from 'korajs'
const app = createApp({
  schema: defineSchema({
    version: 1,
    collections: { projects: { fields: { name: t.string() } }, todos: { fields: { title: t.string() } } },
  }),
})
declare const oldBackup: Uint8Array
-->

## Local App Backups

Every Kora app exposes backup methods after `app.ready` resolves:

```typescript
await app.ready

const backup = await app.exportBackup()
```

`backup` is a `Uint8Array` (format version 2) containing the operation log and metadata needed to restore the local store.

### Download a Backup in the Browser

```typescript
async function downloadBackup() {
  await app.ready
  const data = await app.exportBackup()
  const blob = new Blob([new Uint8Array(data)], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)

  const link = document.createElement('a')
  link.href = url
  link.download = `kora-backup-${Date.now()}.kora`
  link.click()

  URL.revokeObjectURL(url)
}
```

### Restore a Local Backup

```typescript
async function restoreBackup(file: File) {
  await app.ready
  const data = new Uint8Array(await file.arrayBuffer())

  const result = await app.importBackup(data, {
    merge: true,
    onProgress(progress) {
      console.log(progress.phase, progress.progress)
    },
  })

  console.log(`Restored ${result.operationsRestored} operations`)
}
```

Use `merge: true` when you want to import without deleting existing local data. Use `merge: false` (the default) when you want the backup to replace the local store.

A restore never copies the exporting device's identity. A backup holds the operation log
(every operation in canonical form, deletions included), the materialized rows (deleted
rows included), the version vector and the operations the sync server refused for good. It
does not hold the device's node id, sync credentials or sync progress, so restoring a backup
made on another device does not turn this device into a clone of it.

- **Merge** (`merge: true`) applies every operation of the backup exactly like an
  operation received from sync: duplicates are skipped by id, concurrent edits merge per
  field, and the version vector only moves forward. Sync keeps running.
- **Replace** (default) replaces the local data with the backup's. This device keeps its
  node id, its sync credentials and the users its writes belong to, and its own sequence
  numbers never move backwards. Sync is paused during the restore and resumes afterwards,
  re-downloading everything in scope from the server. Live queries re-run with the restored
  data.
  - With sync configured, writes made on this device that the sync server has not
    acknowledged are kept: they are applied again on top of the backup, so a restore never
    discards writes that exist nowhere else (`result.unsyncedWritesKept` counts them).
  - In a local-only app (no `sync`), replace is exact by default. Pass
    `keepUnsyncedWrites: true` to keep the writes made since the backup was taken.

A backup also carries the device's **compacted history**. Compaction folds operations
the server acknowledged into per-record base states and removes them from the log; the
backup holds those base states (and the compacted sequence prefixes), so restoring a
compacted device's backup on another device keeps every record and field, in merge and
replace mode, with or without a connection (manifest flags `includesFoldState` and
`compacted`). A format-2 file without these sections (written by a pre-release build) is rebuilt
on top of its rows instead (see `store.getSnapshotRecords()` in the
[conflict-resolution guide](/guide/conflict-resolution#what-changed-from-beta-12)).

A merge-mode restore never applies the server's own decisions from a file: operations of `kora:`
nodes and of the device's known server authorities are skipped (`result.serverOperationsSkipped`);
they arrive from the sync server.

The result reports failures instead of throwing for a file it cannot restore:
`result.success` is false and `result.errorCode` says why (`BACKUP_CHECKSUM_MISMATCH`,
`BACKUP_SCHEMA_NEWER` for a backup written by a newer schema version, or
`BACKUP_OPERATION_INVALID` for a version-1 file with an unrecoverable operation).

### Backups made by beta.12 and earlier

Backups written by Kora 1.0.0-beta.12 and earlier use format version 1, whose restore
corrupted operation timestamps and copied the exporting device's identity. Since beta.14,
`app.importBackup` converts such a file before restoring it (`result.convertedFromVersion` is
`1`); beta.13 refused it with `BACKUP_FORMAT_OUTDATED`. The conversion drops the device
identity the old file carried and recovers timestamps a previous version-1 restore had damaged.

If an operation cannot be recovered, the import is refused (`BACKUP_OPERATION_INVALID`) rather
than silently restoring less than the file holds. To restore without such operations, convert
explicitly and import the result:

```typescript
import { convertBackupV1 } from 'korajs'

const converted = await convertBackupV1(oldBackup, { dropUnrecoverable: true })
await app.importBackup(converted)
```

A database already damaged by a version-1 restore is repaired when the app opens: the store
checks its operation log on every open, rewrites timestamps it can recover, and moves rows it
cannot read to a quarantine table (`store:log-integrity` reports both). Call
`app.getStore().verifyLogIntegrity()` for a full report.

### Export Selected Collections

```typescript
const backup = await app.exportBackup({
  collections: ['projects', 'todos'],
  includeRecords: true,
  onProgress(progress) {
    console.log(progress.message)
  },
})
```

## Sync Server Backups

Two commands back up a server's data, and they hold different things:

- `kora backup create` asks the running server for its Kora data: the operation log and encryption key records. It needs no database access, but leaves out the app's other tables (such as sign-in users) and its files.
- `kora export` reads the whole PostgreSQL database with `pg_dump` and the files in `KORA_BLOB_DIR`, into one `.tar`. Use it to move an app to another host (`kora import <file>`, see [below](#restore-a-whole-app-on-your-own-machine)) or to Kora Cloud (`kora import <file> --platform kora-cloud`, see [Moving an existing app to Kora Cloud](./deployment.md#moving-an-existing-app-to-kora-cloud)).

For synced apps, back up the server operation log with the CLI:

```bash
kora backup create --url http://localhost:3001 --out ./backup.kora
```

If the server has `KORA_BACKUP_TOKEN` or `KORA_ADMIN_TOKEN` configured, pass the token explicitly or expose it in your shell:

```bash
kora backup create --url https://sync.example.com --token "$KORA_BACKUP_TOKEN"
```

Restore it later:

```bash
kora backup restore ./backup.kora --url http://localhost:3001
```

Merge with existing server data instead of replacing it:

```bash
kora backup restore ./backup.kora --url http://localhost:3001 --merge
```

Inspect a backup file before restoring:

```bash
kora backup info ./backup.kora
```

The CLI talks to the sync server backup endpoints of `createProductionServer`:

- `POST /__kora/backup/export`
- `POST /__kora/backup/import?merge=true|false` (bodies above `maxBackupBytes`, 256 MiB by default, are refused)

Your sync server must be running and reachable from the machine running the CLI.
Production servers must protect backup endpoints with `KORA_BACKUP_TOKEN` or `KORA_ADMIN_TOKEN`
(`operationalAuth.backupToken` / `adminToken`): with `NODE_ENV=production` and neither set, the
backup endpoints are disabled (403). Imported operations go through the same ingest
validation as uploads.

A backup file carries a SHA-256 checksum of its content. A damaged or truncated file (an upload
cut short, say) is refused before anything changes, with `BACKUP_CHECKSUM_MISMATCH` (HTTP 400 on
the import endpoint), so a replace-mode restore never empties the server for a bad file. On SQLite
and Postgres a replace-mode restore clears the materialized records in the same transaction that
replaces the operation log, so a crash part-way never leaves behind records the restore removed. A Postgres
backup's version vector is computed from the operations it exported, so it never claims an
operation committed while the export ran.

A server backup also carries the users' end-to-end encryption key records (section
`encryption_keys`, wrapped keyrings only). A restore reconciles them record by record:

- **Replace mode** (`--merge` not given): the backup's record replaces the one the server holds
  for the same user and keyring, whatever its revision, so the server holds the keys its restored
  history was written under.
- **Merge mode**: a record the server lacks is added. A record of the same ring is advanced to the
  backup's when the backup's revision is newer and keeps every key the stored one has; a stored
  record that is as new or newer, or belongs to another ring (created after a loss), is kept.
- Records the backup does not name are kept in both modes.

The server cannot verify a key record (only a holder of the ring's master key can), and it does
not need to: every device authenticates a record before using it, refuses a revision older than
the one it accepted (and uploads its newer one again), and refuses a record its keys do not
authenticate. A rolled-back or forged record in a backup can delay a device; it cannot make one
adopt a key. A backup with a malformed key record is refused whole
(`BACKUP_INVALID_KEY_RECORD`). If you back up the server database by other means, include the
`kora_encryption_keys` table: without it, encrypted history waits for a device that holds the
keyring (see [Sync Encryption](/guide/sync-encryption#lost-key-records-and-forked-keyrings)).

After a server is restored from an older backup, connected devices notice that the server holds
fewer of their operations than it had acknowledged and re-upload them
(`sync:local-node`, `server-behind`), and devices whose delivery watermark is now ahead of the
server resync from the start.

This holds however the server was restored: `kora backup restore`, a
`pg_restore` of a database dump, PostgreSQL point-in-time recovery, or a copy of a SQLite file or a
disk snapshot. Each delivery batch carries a *delivery anchor*, the id of the newest operation at
or below the device's new watermark, and the device reports it when it reconnects. If the server
holds a different operation there (it was restored, then written past the device's position
again), it resyncs that device from the start instead of resuming above writes the device never
received. Operations the device already has are skipped by id, so the resync costs bandwidth, not
correctness. A device or server from before anchors behaves as it did. With access rules, a replace-mode restore also ends every live session
(retriable `ACCESS_RULES_CHANGED`) so each device reconnects and is re-scoped under the restored
memberships; on another server instance this happens at its next delivery poll. If you restore by
calling `store.importBackup(...)` yourself, call `revalidateAccessSessions()` afterwards, on the `createProductionServer` handle or your `KoraSyncServer`, so those sessions end at once instead of at the next delivery poll (`deliveryPollIntervalMs`, 2 s by default).

### Name the history: `historyEpoch`

What is described above works with nothing to configure, and it has two gaps. A device can't tell
that the server was restored when the log happens to hold the same operation at its position again,
so it can miss a write made after the restore. And the server gets back only what its author sends
again: writes of a device that is gone for good stay on the devices that had received them.

Declaring a history epoch closes the first, and lets you close the second. It is any string that names the history the database holds:

```typescript
import { createProductionServer, createSqliteServerStore } from '@korajs/server'

const historyEpoch = process.env.KORA_HISTORY_EPOCH

createProductionServer({
  store: createSqliteServerStore({ filename: './server.db' }),
  syncOptions: historyEpoch ? { historyEpoch } : {},
})
```

Give it a new value (a random id will do) each time the database is replaced by another copy of
itself, before the server starts on that copy. Keep it the same otherwise: across restarts, and on
every instance. Store it outside the database, or the restore brings the old value back.

A device that last synced under another epoch, whatever its position looks like:

1. keeps everything it holds, unsent writes included, and stays usable;
2. receives the whole history again from the start;
3. asks the server which of the operations it had stored are missing, and sends its own back under
   their original ids, oldest first, and other devices' too if you
   [allow that](#take-back-other-devices-writes);
4. then sends its own unsent writes.

Until a device has confirmed the new epoch the server refuses its uploads (`REBASE_REQUIRED`). If
the connection drops, or the database is restored again, the device starts over from step 2 and
nothing is stored twice. The server judges what is sent back like any upload: a revoked device stays
refused, and scopes, access rules and `validateOperation` apply to the device that sends it.

The device emits `sync:history-rebase` when it starts and when it is done, with what was sent back,
what was refused (each is also in `app.sync.getRejectedOperations()`), and what it still shows but
could not send:

| `reason` | Why |
|----------|-----|
| `server-authored` | The server wrote it (`getKoraContext()`, a derived effect). No device may upload one: run the job again. |
| `author-only` | It was written under another node, and the server is not [taking back other devices' writes](#take-back-other-devices-writes). Its author sends it back when it reconnects. If that is this device under an earlier account, see [below](#devices-added-again). |
| `out-of-scope` | The device may read it but not write it. A device that may write it sends it back. |
| `encrypted` | Another device's operation under end-to-end encryption. The server can't check it, so only its author can send it back. |
| `counts-twice` | This device wrote it under an earlier account, and a copy could count twice elsewhere. See [below](#devices-added-again). |

`compactedNodeIds` names devices whose lost operations this device had already compacted out of its
log: their records are intact here but can't be sent back. Compaction pauses while a recovery is
under way.

#### Devices added again

A restored server no longer knows accounts and devices that joined after the backup. Such a device
is added again under a new account, and so under a new node id. What it wrote before stays with the
earlier account (`status.heldNodes`), also what the server had taken and lost, until the app
decides whose it is. Work the app gives to the new account goes to the server like this:

- What no server ever took goes as the new account's. So does what was first sent after the restore
  and never arrived.
- What the old server had taken may be on other devices too, under its first id. The server refuses
  that id from the new account, because after the restore nothing proves whose it was. So the device
  sends a copy, with the time the change was made. A copy that inserts, deletes or sets a value
  changes nothing on a device that holds the first.
- A copy of an increment would count again there, on any version of Kora. The same goes for a change
  of a `merge('counter')` field, `op.append` and `op.remove` on a list with `merge('lww')`, and a
  change of a field with your own resolver. These are not sent. The device keeps them, and reports
  each as `counts-twice`: in `unrecovered` of the `sync:local-node` event with the action
  `retired-repaired`, and in `app.getSyncEngine()?.getHistoryEpoch()?.report`, which lasts until the
  next epoch. An update that sets a value and changes a counter together is held back whole. The
  report lists 500 changes at most; `unrecoveredCount` counts all of them.

To get those back as well, [take back other devices' writes](#take-back-other-devices-writes) in the
restore, or afterwards with another new epoch: then everything goes back under its first id.

#### Take back other devices' writes

Every device holds the writes it received from others. To recover those of devices that are lost,
or slow to return, let the others send them back for a limited time after the restore:

```typescript
import { createProductionServer, createSqliteServerStore } from '@korajs/server'

createProductionServer({
  store: createSqliteServerStore({ filename: './server.db' }),
  syncOptions: {
    historyEpoch: 'restored-2026-12-24',
    // A time by which your devices have reconnected.
    acceptResuppliedHistory: { until: new Date('2026-12-31T00:00:00Z') },
  },
})
```

This is off by default, and always ends, because nothing proves who wrote a returned operation. The
server checks that its content matches its id, that the session offered it and that it is missing,
and judges it by the rights of the session that sends it. Even so, until that time a signed-in user
could store a write of their own under another device's node id. It can't stop that device from
writing: one numbered more than 1,000,000 above what the device had sent itself is refused
(`IMPLAUSIBLE_SEQUENCE`).

- Set it together with the new epoch. A device recovers once per epoch, so to allow it later, change
  the epoch again.
- A write one session may not send back (its rights, or `validateOperation`) is not held against its
  author, which is judged on its own when it returns. So `validateOperation` can see such a write
  once for each device.

Good to know:

- The first time you declare an epoch, every device does steps 2 and 3 once.
- Once you declare an epoch, keep declaring one, also when you roll the server back. A device that is
  still recovering when the epoch disappears keeps its whole operation log (compaction stays off)
  until a server names an epoch again.
- Update the apps first, then change the epoch. Clients from before history epochs sync as they
  always did, with the gaps above.
- Lost operations count against `maxOpsPerMinute`. A device with more than that sends the rest when
  the budget refills, before it sends newer writes.
- A device from before history epochs is told how far it had sent its writes itself, not what others
  sent back, so it still sends the rest. The database remembers this; a file from
  `kora backup create` does not. If you take one while other devices are sending writes back and
  later restore it, such a device may leave out writes numbered below one of those.
- `acceptResuppliedHistory` needs a store with `reserveNodeForAuthor`, `getAuthorThrough` and
  `advanceAuthorThrough`. The built-in stores have them.

## Restore a Whole App on Your Own Machine

A bundle from `kora export`, or a backup downloaded from Kora Cloud (project **Backups**, **Download**), holds an app's whole PostgreSQL database and its files. `kora import` without `--platform` loads it into your own database: on a laptop, a server, or any other host. Nothing ties it to Kora Cloud.

You need Docker (or any PostgreSQL 16 or newer) and PostgreSQL's client tools (`pg_restore` and `psql`, the same major version as the server or newer).

1. Start an empty database. A `compose.yaml` beside the bundle:

   ```yaml
   services:
     postgres:
       image: postgres:16
       environment:
         POSTGRES_USER: kora
         POSTGRES_PASSWORD: kora
         POSTGRES_DB: app
       ports:
         - "127.0.0.1:5433:5432"
       volumes:
         - pgdata:/var/lib/postgresql/data
   volumes:
     pgdata: {}
   ```

   ```bash
   docker compose up -d --wait
   ```

   The image restarts once after setting up a new database; if the next step can't connect, wait a few seconds and run it again.

2. Load the bundle:

   ```bash
   kora import my-app-backup-2026-11-12.tar \
     --database-url postgresql://kora:kora@127.0.0.1:5433/app \
     --blob-dir ./blobs
   ```

   It reads the whole bundle first and checks it: the database dump against its checksum, every file against its name. It refuses a database that already holds tables, restores the dump in one transaction, and compares every table's row count with the counts the bundle recorded. Files go into the folder last. A damaged bundle restores nothing.

3. Start the app with that database and folder, as you would in production: `DATABASE_URL=postgresql://kora:kora@127.0.0.1:5433/app KORA_BLOB_DIR=./blobs` plus its other settings (`KORA_AUTH_SECRET`, and so on; the app's `.env.example` lists them). Point its devices at it with `VITE_SYNC_URL`.

`DATABASE_URL` and `KORA_BLOB_DIR` are read from the environment when the flags are left out. A bundle without files needs no `--blob-dir`.

## Recommended Practice

- Store server backups outside the application host.
- Test restores regularly against a staging server.
- Keep a backup before running schema migrations or changing sync scopes.
- If sync encryption is enabled, the server's backup holds only ciphertext and the users' wrapped keyrings: keep the passphrases (or recovery keys) safe, because nothing can decrypt the data without them.
- Treat backup files as sensitive data. They can contain application records and operation history.
