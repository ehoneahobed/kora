---
"@korajs/cli": patch
---

A yes/no flag is only ever a clear yes or no. `kora deploy --prod=no` deployed to production, because any value but `false` counted as a yes, and the same went for flags such as `--force` and `--yes` on every command. A value other than `true` or `false` now stops the command before it does anything.

`kora dev --no-sync` and `kora dev --no-watch` work again: both were ignored.
