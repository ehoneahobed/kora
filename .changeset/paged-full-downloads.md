---
"@korajs/server": minor
"@korajs/sync": minor
"@korajs/store": minor
"korajs": patch
---

Under access rules, a device's first download, and the full re-scope after a rules deploy or a large grant, is now sent in pages. It used to be built whole in memory and sent as one message. Once that message passed `maxBufferedBytes` (32 MiB) the server cut the device off at every attempt, so no new device could join, and a larger one exhausted the server's memory.

- **Bounded by bytes.** Pages and all other delivery batches hold at most `deliveryBatchBytes` of operations (new option, 1 MiB by default), besides the `batchSize` count. A larger single record goes alone. A page is read from the store only after the device stored the one before, with bulk reads instead of several queries per record.
- **Resumes.** A cut connection or a restarted server costs at most one page. If the user's grants or the rules change meanwhile, the download is planned anew.
- **Slow lines finish.** Batches and pages are as large as the device stores in about 5 seconds: 64 KiB to begin with, then up to `deliveryBatchBytes` on a fast line and down to one record on a slow one. Before, one that took longer than a client waits (62.5 s) started again for ever, and pages still under way were sent again and took the line for themselves. What is on its way is no longer sent twice. A single record too large for the line is named in the log (`session.record_too_large_for_line`). `ServerTransport` has a new optional method for this, `whenReceived`.
- **Takes turns.** At most `fullDownloads.maxConcurrent` paged downloads (4) run at once. `createSharedServer` takes `fullDownloads` for the whole process, with `maxPerStore` (2), and its runtimes take turns. A device keeps its turn at most 30 seconds while others wait. Ordinary sync never waits.
- **Whatever a record names.** A record that names one the device lacks (deleted, not the user's to read, or still to come) arrives all the same, in pages, in one batch, or with the stream: the server sends a hidden placeholder with nothing but the id first. Before, such a record could block a device for good while it said `synced`. The app sees what a device that was online all the time sees: the id in the field, and no record behind it.
- **The rest goes on.** A connected device that joins a large group keeps receiving its other groups while it waits and downloads.
- **Never "synced" half way.** While part of a download is still to come, `status` is `'syncing'`, and `initialSync.complete`, `activeViewComplete` and the offline completion stay false. `status` is also `'syncing'`, no longer `'synced'`, while `blockedFailure` is set.

Devices on 1.0.0-beta.15 get pages too, without an update. An updated device works with a beta.15 server as before.

Faults of record delivery under access rules that are fixed with it:

- A device stopped for good with `FOREIGN KEY constraint failed` when it was sent a record that named one it had no row for: a deleted one, one its user may not read, or one written later than the group that shows the record. Devices blocked this way go on by themselves when they connect to an updated server. In an app of an earlier version that stays open meanwhile, `getStatus().phase` says `blocked` until it is reloaded, though everything arrives; an updated client clears it.
- A device kept a group's records for good when the server was put back from a copy older than the user's only membership.
- A device whose line dropped while it stored a batch could no longer tell that its server was put back from a copy, and could miss records for good. It now stores the delivery anchor together with the watermark. This one needs the updated client.
- A device that lost a group while it was cut off right after receiving it kept the group's records.
- A record that moved from a group the user had just joined to one they already had could be missing on their device.
- A record that moved to a group the user joined right afterwards could stay on their device after they lost that group.
- A record that was deleted, and restored in another group, could show again on a device that lost that group during its download.
- A backup of a device could not be restored (`BACKUP_OPERATION_INVALID`), and `verifyLogIntegrity()` moved healthy rows to the quarantine, once the server had sent the device anything to bring a record into view (after a grant, a move between groups, a first download).
- Replacing a device's data with a backup failed with `FOREIGN KEY constraint failed` when a collection came before one it names in the schema.
- A record written on a device in the very moment it applied a change of its user's groups could be hidden on that device for good, while the server and every other device had it. An edit made in the moment its record left the view was refused instead of sent. An updated client prevents both; an updated server also brings the hidden record back on released clients.
- A record deleted on a device that had just lost its group came back into view there once the server refused the delete, and stayed. This one needs the updated client.
- A device whose line dropped while it applied a change of the read rules missed records for good when the server went back to the earlier rules (a deploy undone, a backup restored) before it connected again. This one needs the updated client.
- A record a device had made itself could stay on it after its user lost the group.
- A device kept a record it had written when the line dropped before the server's answer and its user lost the group while it was away. This one works with released clients too.
- A record shown from a direct read disappeared until the record itself arrived, when another record that names it came first. This one needs the updated client.
- A device's own unsent write to a group it left and joined again could disappear from that device.

Custom server stores can implement `readCollectionPage` and `getRecordFoldStates` for bulk reads. Without them, downloads are still sent in pages, but each page reads all matching records.

`saveDeliveryWatermark` of a custom sync persistence layer gets the delivery anchor as an optional fourth argument, to be stored in the same transaction. A layer that ignores it works as before.
