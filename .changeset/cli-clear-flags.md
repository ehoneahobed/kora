---
"@korajs/cli": patch
---

A yes/no flag is only ever a clear yes or no. `kora deploy --prod=no` deployed to production, because any value but `false` counted as a yes, and the same went for flags such as `--force`, `--merge` and `--yes` on every command. An answer other than `true` or `false`, or a yes and a no together, now stops the command before it does anything.

A flag may stand anywhere on the line, and never takes a command's own word for its value: `kora deploy rollback --confirm <id>` rolled back to the newest deployment instead of the one named. A word straight after an option the command doesn't have, as in `kora deploy rollback --tail 5`, stops the command, which names the option. Such options used to be ignored, so a script that passes one now has to leave it out: `kora dev --host 0.0.0.0`, for example, never reached Vite. `--dryRun` is read as `--dry-run` instead of being ignored.

`kora dev --no-sync` and `kora dev --no-watch` work again: both were ignored.
