# AI Guard

Code: `src/aiguard/`. Integrations in `integrations/` use the `beforeResult` / `onResult` intercept contract. Blocking
needs both `DD_AI_GUARD_BLOCK` and the server's `is_blocking_enabled`. The WAF rules in `SKILL.md` don't apply here;
the production rules do.

## Rules

- Keep the fast path: check `hasSubscribers` on both tracing and intercept channels (e.g. `interceptChannel`,
  `messagesInterceptChannel`, `modelInterceptChannel`) and wrap only when AI Guard is subscribed.
- Skip clones when redaction is off.
- Before adding a framework integration, check whether the framework already calls a supported SDK (for example
  the Vercel AI SDK).
- Options use `DD_AI_GUARD_`, never `DD_AIGUARD_`.
- Duplication between integrations is accepted. Don't add a shared helper layer.

## Pitfalls

- `parse`, `asResponse`, and `withResponse` can each be consumed. Cache the evaluation so it runs and finishes the
  span exactly once, even when only one of them is used. Never leave a rejection the app can't observe.
- Normalize every message part the provider supports: nested images, documents, tool calls, refusals, search
  results. An unknown part must not become `[object Object]`. Vercel AI v7 legacy images carry `mediaType: 'image'`,
  which a `startsWith('image/')` check drops.
- Keep the text next to tool calls in responses, streams, and history.
- Streams are evaluated only with `DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED`. Fail open if cloning fails, don't
  retain the whole stream, and snapshot the arguments before a deferred evaluation.
- MCP server identity keeps canonicalized remote URLs (scheme, host, non-default port, URL path; no userinfo, query,
  fragment, or `file:`) and, for stdio, the lowercase program name (without executable filesystem path or `.exe`/`.cmd`)
  plus only safe package-runner package IDs (versions allowed, e.g. `@scope/pkg@1.2.3`) or `python -m <module>` —
  never other args, filesystem paths, tokens, or secrets.

## Tests

Cover `await`, `parse`, `asResponse`, `withResponse` with `response.text()`, and streaming, on each supported SDK
major. Integration tests use the mocks in `integration-tests/aiguard/`.
