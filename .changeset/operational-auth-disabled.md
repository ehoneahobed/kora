---
'@korajs/server': minor
---

`operationalAuth: { mode: 'disabled' }` gives a production server no operational endpoint at all. Every path under `/__kora` (dashboard, status, events, metrics, insights, backups) answers `404` before any token is looked at, for every method, spelling and WebSocket upgrade, and the host's `KORA_ADMIN_TOKEN`, `KORA_METRICS_TOKEN`, `KORA_BACKUP_TOKEN` and `KORA_INSIGHTS_TOKEN` are not read. Use it when nobody outside the app, the hosting platform included, may read its data in bulk. A token or `allowPublic` beside it throws `InvalidServerConfigError`, so it cannot be half on. `/health` stays.
