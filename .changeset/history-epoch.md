---
"@korajs/core": minor
"@korajs/store": minor
"@korajs/sync": minor
"@korajs/server": minor
"@korajs/devtools": minor
"@korajs/test": minor
"korajs": minor
---

History epochs: a sync server can name the history its database holds (`syncOptions.historyEpoch`), with a new value whenever the database is replaced by an older backup. A device that last synced under another value receives everything again from the start, whatever its delivery position and anchor say, and sends back every operation the replacement lost, including ones written by devices that never return, before it uploads its own unsent writes. Until it confirms the new epoch its uploads are refused (`REBASE_REQUIRED`). What the server refuses is listed in `app.sync.getRejectedOperations()`, and `sync:history-rebase` reports what was sent back and what could not be. Compaction pauses until the recovery is done. `acceptResuppliedHistory: false` limits it to each device's own operations. A custom server store that claims nodes should implement `reserveNodeForAuthor`. Without a `historyEpoch`, and between older clients and servers, nothing changes.
