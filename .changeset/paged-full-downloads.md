---
"@korajs/server": minor
"@korajs/sync": minor
"@korajs/store": minor
"korajs": patch
---

Under access rules, a device's first download, and the full re-scope after a rules deploy or a large grant, is now sent in pages. It used to be built whole in memory and sent as one message. Once that message passed `maxBufferedBytes` (32 MiB) the server cut the device off at every attempt, so no new device could join, and a larger one exhausted the server's memory.

- **Bounded by bytes.** Pages and all other delivery batches hold at most `deliveryBatchBytes` of operations (new option, 1 MiB by default), besides the `batchSize` count. A larger single record goes alone. A page is read from the store only after the device stored the one before, with bulk reads instead of several queries per record.
- **Resumes.** A cut connection or a restarted server costs at most one page. If the user's grants or the rules change meanwhile, the download is planned anew.
- **Takes turns.** At most `fullDownloads.maxConcurrent` paged downloads (4) run at once. `createSharedServer` takes `fullDownloads` for the whole process, with `maxPerStore` (2), and its runtimes take turns. Ordinary sync never waits.
- **Follows relations.** A record is sent after the records it names, also when they are in the same collection, have no access rules, or changed during the download. A record that names a deleted one, or one the user may not read, is left out and logged as `rescope.records_left_out`. Before, such records could block a new device for good.
- **Never "synced" half way.** While part of a download is still to come, `status` is `'syncing'`, and `initialSync.complete`, `activeViewComplete` and the offline completion stay false.

Devices on 1.0.0-beta.15 get pages too, without an update. An updated device works with a beta.15 server as before.

Faults of record delivery under access rules that are fixed with it:

- A device that read the log from the start again (a new one, or one whose server was put back from an older copy) stopped for good with `FOREIGN KEY constraint failed` when a record named one written later: the record came early, with the group that shows it, and its parent did not. The same happened to a connected device behind on a group it just joined. Devices blocked this way go on by themselves when they connect to an updated server. In an app of an earlier version that stays open meanwhile, `getStatus().phase` says `blocked` until it is reloaded, though everything arrives; an updated client clears it.
- A device kept a group's records for good when the server was put back from a copy older than the user's only membership.
- A device whose line dropped while it stored a batch could no longer tell that its server was put back from a copy, and could miss records for good. It now stores the delivery anchor together with the watermark. This one needs the updated client.
- A device that lost a group while it was cut off right after receiving it kept the group's records.
- A record that moved from a group the user had just joined to one they already had could be missing on their device.
- A record that moved to a group the user joined right afterwards could stay on their device after they lost that group.
- A device's own unsent write to a group it left and joined again could disappear from that device.

Custom server stores can implement `readCollectionPage` and `getRecordFoldStates` for bulk reads. Without them, downloads are still sent in pages, but each page reads all matching records.

`saveDeliveryWatermark` of a custom sync persistence layer gets the delivery anchor as an optional fourth argument, to be stored in the same transaction. A layer that ignores it works as before.
