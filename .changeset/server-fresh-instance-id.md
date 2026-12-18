---
"@korajs/server": patch
---

A server restored from a backup no longer reuses operation sequence numbers it handed out after that backup. The server's instance id (the last part of its `kora:server:<deploymentId>:<instanceId>` node id) used to live in the database (SQLite kept `1`, Postgres a counter), so a restored database gave the restarted server an id it had already used, and it counted that node's sequences up again from the restored version vector. Devices and peers that held the lost operations refused the new ones with `SequenceConflictError`. Every start now draws a fresh random instance id that is never stored, on SQLite as already on Postgres. Operations authored under earlier ids stay authoritative (every `kora:server:` id is). If you configure `instanceId` yourself, change it whenever you restore the database from a backup.
