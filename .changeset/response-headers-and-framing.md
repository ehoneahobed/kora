---
'@korajs/server': minor
---

`responseHeaders` adds headers to every HTTP answer of `createProductionServer`, and of each entry of `createSharedServer`: static files, the app shell, routes and errors. Names and values are checked when the server is created, and the headers the server itself depends on (content, caching, cookies, CORS, COOP and COEP) are refused. A header one of your routes sets wins on that route, for framing whichever of the two framing headers it uses; a route's own policy that says nothing about framing keeps the server's framing rule.

**Behavior change: pages can no longer be framed by other origins by default.** Every HTTP answer now carries `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`. If another site shows your app in an `<iframe>` (an embedded form or widget, a portal, a website builder's or online editor's preview), name it:

```ts
createProductionServer({
  store,
  responseHeaders: {
    'Content-Security-Policy': "frame-ancestors 'self' https://partner.example",
  },
})
```

or allow every site with `responseHeaders: { 'X-Frame-Options': null }`. Apps opened directly, installed apps, native shells that load the page as their top document, and frames on your own origin are not affected. A proxy in front that already sends either header will send it twice: browsers apply both policies.
