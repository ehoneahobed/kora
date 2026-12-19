---
"@korajs/sync": patch
---

The sync status seen by `useSyncStatus` / `useSyncSummary` (and the Vue and Svelte bindings) now follows every engine state change. A schema-version refusal at the handshake emits its event before the engine enters its blocked state, so a status read on that event still said "syncing" and an app's first download showed "Downloading" forever instead of "Update needed". State transitions now notify status listeners, and the status controller follows the engine's change signal as well as its events.
