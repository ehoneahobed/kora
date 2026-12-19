---
"@korajs/sync": patch
---

A schema-version refusal or a fast-clock block at the handshake now shows in `useSyncStatus` / `useSyncSummary` (and the Vue and Svelte bindings) as `schema-mismatch` or `clock-error`. The engine announced each (`sync:schema-mismatch`, `sync:clock-skew`) before entering its blocked state, so a status read on the event still said "syncing", and a new device's first download showed "Downloading" forever instead of "Update needed" or "Check the clock". The engine now blocks first, then announces.
