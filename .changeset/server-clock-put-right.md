---
"@korajs/server": minor
"@korajs/sync": minor
---

A server whose clock ran ahead and was put right no longer stops its devices. It goes on accepting timestamps up to the newest one its log already holds, and announces that in the handshake (`acceptsTimestampsThrough`); devices go on at once instead of waiting until real time catches up. Custom `ServerStore`s can offer `getNewestTimestamp()` for this.

`INVALID_TIMESTAMP` is retriable. A server clock that stepped back while it checked a change used to refuse that change for good. The device now keeps it, reconnects, measures its clock again and corrects the change.
