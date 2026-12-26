---
"@korajs/auth": patch
---

A wrong device clock no longer signs the person out. A slow device did not notice that its access token had expired: the server refused it at start and the client ended the session. It now refreshes once first. A fast device that believes its refresh token has expired presents it to the server anyway. Without a connection the session is locked at most, never ended, and the credentials stay until the server has decided. A clock that stands before the last contact, after a flat battery for example, no longer locks an offline session: the client's own time never runs backwards, so setting the clock back gives no offline time back either. Custom `AuthTokenStorage`s take part by adding `getClock` and `setClock`. The client learns the server's time from each refreshed token and judges expiry by it.
