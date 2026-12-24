---
'@korajs/cli': patch
---

The generated service worker opens the cached app when the server answers a page request with `431` or `5xx`, as it does with no network. Its console says which path answered what. Every other answer (a redirect, `401`, `404`) is passed on, and so are a failed download (`Content-Disposition: attachment`) and the server's own answer when nothing is cached.

**Check your sign-in callbacks, downloads and server-rendered pages.** One that fails with a `5xx`, as HTML or as JSON, now opens the app instead of its own error. The default `bypass` covers `/auth`; list any other such path: `koraServiceWorker({ bypass: ['/kora-sync', '/auth', '/__kora', '/health', '/oauth/callback', '/downloads'] })`.

Installed apps get this with the next deploy built with this version.
