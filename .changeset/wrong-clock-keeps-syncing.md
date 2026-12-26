---
"@korajs/sync": minor
"@korajs/core": minor
"korajs": minor
"@korajs/cli": patch
---

A device whose clock is wrong keeps syncing, and the app can tell the person.

A clock more than 60 seconds fast used to stop sync (`clock-error`) until somebody set it right, and sometimes until real time caught up with writes already sent. Such a device now stamps new writes by the server's time and corrects the times of unsent ones before they upload, so nothing leaves it stamped in the future.

`status.clockWarning` is new: `'fast'`, `'slow'` (more than 10 minutes behind) or `null`, with the amount in `status.clockSkewMs`. The `sync:clock-skew` event has a new severity, `'fast-corrected'`. The time a handshake spends on the network no longer counts as skew.

**What to change:** an app that shows a clock message on `status === 'clock-error'` should show it on `clockWarning`. `clock-error` remains for custom stores that cannot re-stamp, for a device that agrees with timestamps its server holds from the server's future, and for one that refuses corrected timestamps twice in a row; sync then checks again by itself.

A remote operation set aside because it looked far in the future is now released as soon as a new measurement shows that it was the clock, not the operation. It used to wait for the next start.

A server that refuses the credentials (`AUTH_FAILED`) is now answered with one forced token refresh before sync asks for a sign-in: a slow device does not notice that its token expired.
