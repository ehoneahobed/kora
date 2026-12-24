---
"@korajs/server": patch
---

When handling a sync message fails with an error that isn't Kora's own, such as a database error, the device is told only that the server failed. The same holds when `validateOperation` throws. It used to receive the raw message in both cases, which could hold SQL and its values. The full error is still in the server's log.
