---
"@korajs/core": minor
"@korajs/store": minor
---

Changes made after a restart are no longer lost when the device's clock is behind.

The store's clock started from the device's time at every open. With that time behind the last change (a flat battery, a clock put right, a time correction), new updates were stamped before the values they replaced, and last-write-wins dropped them without an error. The clock now starts after the newest timestamp the database holds, from this device or any other, and a write is always stamped after the version of the record it changes. The database keeps that newest timestamp as it goes, so a large log is not read at start; the first open after this upgrade reads it once.

`HybridLogicalClock` gains `restore`, `resetTo`, `currentWallTime` and `getReferenceOffset`. With a known offset to the server, a fast device stamps its writes by the server's time. The unsynced operations of a device that ran fast are all re-stamped, also ones sent before but beyond what a server accepts.
