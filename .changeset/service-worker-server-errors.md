---
'@korajs/cli': patch
---

The generated service worker opens the cached app when the server answers a page request with `431` or `5xx`, as it does with no network. Every other answer (a redirect, `401`, `404`) is passed on, and so is the server's own when nothing is cached. A server-rendered page that fails with a `5xx` now opens the app too; list its path in `bypass` to show its own error. Installed apps get this with the next deploy built with this version.
