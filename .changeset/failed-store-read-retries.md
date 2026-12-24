---
'@korajs/server': patch
---

A write received while the database cannot be read is no longer lost. A failed read of the stored record or operation was taken as "not there", so a scoped device's change could be refused for good (`SCOPE_VIOLATION`). The session now ends with a retriable error and the device sends the change again; a scoped write through `kora.apply` in a route throws instead of answering with a refusal. A download interrupted the same way starts over on the next push.
