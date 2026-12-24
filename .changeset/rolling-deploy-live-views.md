---
'@korajs/server': patch
---

A deploy that changes a merge rule while an instance on the old rules still runs no longer keeps a delete from a device with a scoped view. The old instance could rebuild the summary that decides who gets a delete by its own rules and mark it as up to date. A summary now counts only when it was built by the rules the record was folded with, and an instance leaves the collections a newer one re-planned to that one. Applies to the SQLite and PostgreSQL stores.
