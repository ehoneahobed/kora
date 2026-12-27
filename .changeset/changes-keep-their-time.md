---
"@korajs/store": minor
"@korajs/sync": minor
"@korajs/core": minor
"korajs": minor
---

A change made offline keeps the time it was made at, whatever the device's clock said and whatever day it is sent.

One unsent change stamped in the future used to move the whole queue to the moment of sending, so an old offline price could beat a newer one from another device, and `createdAt` of records made over a weekend said Monday. The store now notes when each unsent change was made and corrects it by the measured error of the clock. This works for slow clocks as for fast ones, across restarts and sleep, and for all people who share a device. Where the clock was changed several times between two connections, the time stays within what is known; see the clock integrity guide.

The outbound queue follows the operation log in the same transaction. A device that was killed between the two (in this release's prereleases or earlier ones) repairs its queue when it opens.

A write that a server acknowledged once is never sent under another id where that could count twice, also when that server was put back from an older copy and asks for it again. Until now a clock correction or a new node id could do so, and devices that held the first applied its increments twice.

When a server is put back and a device is added again under another account, what the server had taken from the earlier account and lost is sent again. A change that only sets a value goes as a copy; an increment is reported instead (`counts-twice`, in `unrecovered` of the `sync:local-node` event and in the report of the history epoch), or goes back as it was where the server takes back other devices' writes. This includes accounts of the device that had sent everything before: until now their writes were reported as another device's.

A queue storage of your own can keep the server's history epoch beside its sent flag (`markSent(operations, epochs)` and `loadSentEpochs()`, both optional). Without it, an increment that was sent before a restart and never answered is reported after a restore, rather than sent again.

Unsent changes of an earlier release are corrected as well, also those that never reached the queue and those made after going back to that release for a while.

While such a write waits for the server's clock, the status says so: `reason` and `waitsUntil` beside `clock-error`, shown by the React templates and `summarizeSyncStatus`.

More than 32,766 unsent changes no longer fail with "too many SQL variables", and a queue step that fails no longer reads as synced. Includes over large result sets are read in parts for the same reason.
