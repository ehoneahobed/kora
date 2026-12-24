---
'@korajs/server': patch
---

Opening a new Postgres store no longer hangs or fails when two instances do it at once (a deploy where the old and new versions overlap), or with a pool of two connections. The delivery stream's composite indexes were built with `CREATE INDEX CONCURRENTLY` on the store's own pool while `setSchema` ran. Such a build waits for every transaction that was open when it started, the setup transaction included, while setup waited for the connection the build was using: with two connections neither ever finished. Between two instances, Postgres could also abort one side as a deadlock. A new database now gets these indexes with its tables, in the same locked transaction. On an existing database the concurrent build starts only after the schema is set up, and a repeated `setSchema` interrupts a build still running and starts it over afterwards, so it never waits for one.
