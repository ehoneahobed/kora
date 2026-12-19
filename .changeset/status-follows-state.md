---
"@korajs/sync": patch
---

A schema-version refusal at the handshake now shows as `schema-mismatch` in `useSyncStatus` / `useSyncSummary` (and the Vue and Svelte bindings). The engine emitted `sync:schema-mismatch` before entering its blocked state, so a status read on that event still said "syncing", and a new device's first download showed "Downloading" forever instead of "Update needed". The engine now blocks first, then emits.
