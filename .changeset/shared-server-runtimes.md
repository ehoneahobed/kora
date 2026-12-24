---
'@korajs/server': minor
---

`createSharedServer` hosts several independent runtimes in one process, behind one port, each with its own store, auth provider, routes and connections, chosen by an exact match on the request's one `Host` header. Unknown, malformed, repeated, IP and punycode hosts all get one identical `421`; forwarding headers are ignored; WebSocket upgrades follow the same rule. `/health` and the readiness path answer only on the platform hosts and on hosts nobody claimed, and say nothing about the entries. The operational endpoints do not exist on it.

One runtime can be drained (new work refused with a `503` and your code, work under way finished, sockets closed with a retriable error, a bounded wait), closed and opened again while the others serve. A failure inside one, its database going away included, stays inside it. A close, or a stop or second drain with a shorter limit, cuts a running drain short.

`KoraSyncServer.drain({ timeoutMs })` does the same for a sync server you host yourself, before `stop()`; an optional `signal` ends its wait early. Log entries have an optional `runtime` field.
