---
"@korajs/cli": patch
---

A yes/no flag is only ever a clear yes or no. `kora deploy --prod=no` deployed to production, because any value but `false` counted as a yes, and the same went for flags such as `--force`, `--merge` and `--yes` on every command. An answer other than `true` or `false`, or a yes and a no together, now stops the command before it does anything.

A flag may stand anywhere: `kora backup --merge restore` no longer drops `--merge`, and `--dryRun` is read as `--dry-run` instead of being ignored.

`kora dev --no-sync` and `kora dev --no-watch` work again: both were ignored.
