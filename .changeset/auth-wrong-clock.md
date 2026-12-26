---
"@korajs/auth": patch
---

A wrong device clock no longer signs the person out. A slow device did not notice that its access token had expired: the server refused it at start and the client ended the session. It now refreshes once first. A fast device that believes its refresh token has expired presents it to the server anyway, and ends the session by itself only when the server cannot be reached. The client learns the server's time from each refreshed token and judges expiry by it.
