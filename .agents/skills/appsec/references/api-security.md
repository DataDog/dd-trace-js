# API Security

Code: `src/appsec/api_security/` (`sampler.js`, `normalized-route/`) and `src/telemetry/endpoints.js`.

## Rules

- Normalized routes follow RFC-1103 as amended by RFC-1125. When the served route is uncertain, omit
  `_dd.appsec.normalized_route` rather than guess, and never change `http.route`.
- Gate per-request work behind `DD_API_SECURITY_ENABLED`.
- Cache parsed routes by the raw route string in the shared 4096-entry LRU.
- Use the library's matcher (path-to-regexp `match()`), not a copy of its private regex.
- The sampler checks `wasSampled` first.

## Pitfalls

- Express `mergeParams: false`: `app.use('/orgs{/:orgId}', router)` with `router.get('/users/:userId')` must still
  render `/orgs/{orgId}/users/{userId}`. Keep each mount layer's match, because `req.params` drops `orgId`.
- Express restores `req.url`, `req.params`, and `req.baseUrl` before an error handler runs, so match against
  `req.originalUrl`.
- `router.get('')` must not throw.
- A nested router with a different `caseSensitive` is a known limitation.
- Fastify: require `request.routeOptions`. A 404 fallback must not emit `/{param1}`, and
  `prefixTrailingSlash: 'both'` must keep the tag.
- A second router overwriting the route must not leave a stale tag.
- Route options recorded only while AppSec is on miss routes registered before remote-config activation.
- Response schemas must survive `clone()`, mutation after serialization, and 304 responses.

## Tests

Unit-test each parse and render helper with RFC edge cases (`'/posts{/draft}'`, `'/users{/:"user-id"}'`,
`'/a//b'`). Plugin specs cover nested routers, error handlers, and the served route. Route and endpoint changes
usually need a paired system-tests PR.
