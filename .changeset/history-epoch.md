---
"@korajs/core": minor
"@korajs/store": minor
"@korajs/sync": minor
"@korajs/server": minor
"@korajs/devtools": minor
"@korajs/test": minor
"korajs": minor
---

History epochs: a sync server can name the history its database holds (`syncOptions.historyEpoch`), with a new value whenever the database is replaced by an older backup. A device that last synced under another value receives everything again from the start, whatever its delivery position and anchor say, and sends back every operation of its own that the replacement lost, before it uploads its unsent writes. Until it confirms the new epoch its uploads are refused (`REBASE_REQUIRED`). What the server refuses is listed in `app.sync.getRejectedOperations()`, and `sync:history-rebase` reports what was sent back and what could not be. Compaction pauses until the recovery is done.

With `acceptResuppliedHistory: { until }`, devices also send back, until that time, lost operations they had received from others, so the writes of devices that never return are recovered. It is off by default because nothing proves who wrote a returned operation; the server takes only what it was offered and lacks, and nothing numbered implausibly far above what the author had sent (`HISTORY_NOT_ACCEPTED`, `IMPLAUSIBLE_SEQUENCE`). Devices from before this release still send back all of their own. A custom server store needs `reserveNodeForAuthor`, `getAuthorThrough` and `advanceAuthorThrough` for it.

Without a `historyEpoch`, and between older clients and servers, nothing changes.
