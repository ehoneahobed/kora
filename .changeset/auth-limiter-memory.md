---
'@korajs/auth': patch
'@korajs/core': patch
'@korajs/server': patch
---

The in-memory sign-in limiter uses a bounded amount of memory. Keys are forgotten once their window has passed, and at most 50,000 accounts and, separately, 50,000 client addresses are tracked one by one (a new third argument of `InMemoryRateLimiter`). Beyond that, the address seen longest ago makes room, while new accounts share a fixed set of budgets, so no account that still counts is dropped. An IPv6 address counts as its /64 on sign-in, sign-up and password routes. A custom `RateLimiter` sees address keys as `<action>:ip:<address>`, sign-up included (`signup:ip:...`, before the bare address). Sign-in refuses an email over 254 characters with `400` before counting it (sign-up already did).

The in-memory stores of OAuth sign-ins under way, device challenges and email send counts drop what has expired as new entries arrive.
