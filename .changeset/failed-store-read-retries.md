---
'@korajs/server': patch
---

A write received while the database cannot be read is no longer lost. A failed read of the stored record or operation was taken as "not there", so a scoped device's change could be refused for good (`SCOPE_VIOLATION`). The session now ends with a retriable error and the device sends the change again; a scoped write through `kora.apply` in a route throws instead of answering with a refusal. A download interrupted the same way is tried again by the server, with a growing wait, so a device that was already up to date is no longer left waiting for its end (and holding its own uploads) until something else changes. The same goes for a file reference whose manifest cannot be read, and a client without a delivery stream is asked to reconnect when a change could not be relayed to it.
