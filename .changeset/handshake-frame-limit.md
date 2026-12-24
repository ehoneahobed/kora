---
'@korajs/server': minor
---

Until a client's handshake is accepted, a WebSocket message may be at most `maxHandshakeBytes` (new in `syncOptions`, 1 MiB by default, never above `maxMessageBytes`); before, it was `maxMessageBytes` (32 MiB). A larger one closes the connection with 1009 before it is held whole or parsed, and logs `session.handshake_too_large`. Accepted clients keep the full `maxMessageBytes`.

A handshake carries about 46 bytes for every device that ever wrote to the data the client holds, plus its scope and live query views: ten thousand devices take about 550 KiB. If your app has more than about 15,000 devices writing to one shared data set, raise it.

A custom `ServerTransport` may implement the new optional `handshakeAccepted()`.
