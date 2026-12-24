---
'@korajs/auth': patch
---

The in-memory sign-in limiter uses a bounded amount of memory. Keys are forgotten once their window has passed, and at most 50,000 are tracked one by one (a new third argument of `InMemoryRateLimiter`); beyond that, new keys share a fixed set of budgets, so no key that still counts is dropped to make room. Sign-in refuses an email over 254 characters with `400` before counting it (sign-up already did).

The in-memory stores of OAuth sign-ins under way, device challenges and email send counts drop what has expired as new entries arrive.
