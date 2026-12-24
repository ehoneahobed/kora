---
'@korajs/server': patch
---

A failed store or auth call with a long error message no longer stops the server. The session was closed with that message as the WebSocket close reason, which may hold 123 bytes: `ws` threw on a longer one (a Postgres error quotes its whole query), the rejection was handled by nobody, and Node ended the process. The reason is now cut to fit. A session revalidation pass that fails as a whole is logged instead of being an unhandled rejection.
