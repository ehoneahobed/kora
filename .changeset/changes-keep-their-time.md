---
"@korajs/store": minor
"@korajs/sync": minor
"@korajs/core": minor
"korajs": minor
---

A change made offline keeps the time it was made at, whatever the device's clock said and whatever day it is sent.

One unsent change stamped in the future used to move the whole queue to the moment of sending, so an old offline price could beat a newer one from another device, and `createdAt` of records made over a weekend said Monday. The store now notes when each unsent change was made and corrects it by the measured error of the clock. This works for slow clocks as for fast ones, across restarts and sleep, and for all people who share a device. Where the clock was changed several times between two connections, the time stays within what is known; see the clock integrity guide.

The outbound queue follows the operation log in the same transaction. A device that was killed between the two (in this release's prereleases or earlier ones) repairs its queue when it opens.

A write that a server acknowledged once never gets another id, also when that server was put back from an older copy and asks for it again. Until now a clock correction or a new node id could send it a second time under a new id, and devices that held the first applied its increments twice.

More than 32,766 unsent changes no longer fail with "too many SQL variables", and a queue step that fails no longer reads as synced. Includes over large result sets are read in parts for the same reason.
