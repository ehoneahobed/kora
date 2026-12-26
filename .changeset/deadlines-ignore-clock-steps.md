---
'@korajs/core': patch
'@korajs/store': patch
'@korajs/sync': patch
'korajs': patch
---

Setting a device's clock no longer ends or prolongs Kora's own waits. Backoffs, timeouts and ages (the full download's minimum interval, the check that another tab still answers, attachment requests, wrong-passphrase backoff, presence, connection quality) run on a clock that only moves forward. Writes that a closed tab left and that wait for a retry are retried after the clock was set back, not only once it catches up.
