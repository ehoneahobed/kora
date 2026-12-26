---
"@korajs/sync": minor
"korajs": minor
---

Sync no longer stays offline while the line is fine.

- `connect()` right after `disconnect()` could overtake it, or join the attempt that `disconnect()` had just cancelled. Either way the app stayed offline until the line dropped and came back. The last call now decides.
- An attempt that failed before there was a connection to lose raised no event, and nothing tried again. Sync now looks at the engine's state after every change and every attempt: while sync is wanted, it is connected, connecting, or has a retry scheduled.
- A retry loop that had been stopped could take the next retry request and drop it.
- While waiting for a refreshed token, sync followed the auth events its own attempts caused, over and over without a pause. It now backs off.
- A server that never answers the handshake is given up after 60 seconds, then after twice as long each time (up to 8 minutes), and `disconnect()` ends a WebSocket still connecting at once.
- A write made in the moment sync was disconnecting could block every upload of the next connection until that one ended.
- `disconnect()` now also holds across sign-in events, and a signed-out app waits for a sign-in instead of trying again and again.

A `connect()` or `retryNow()` that fails still rejects; the retries go on without it. `SyncEngine` gains `isTransitioning()`, `isAuthRejected()` and `onAttemptSettled()` for custom retry policies.
