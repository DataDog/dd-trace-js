---
name: appsec
description: |
  AppSec-owned code in dd-trace-js: WAF, RASP, blocking, API Security, IAST, and AI Guard. Use when changing,
  testing, or reviewing `packages/dd-trace/src/appsec/` or `packages/dd-trace/src/aiguard/`, or when a task
  mentions libddwaf, a WAF subcontext, normalized routes, taint tracking, or `AIGuardAbortError`.
---

# AppSec

Read the reference for the product you are changing:

- API Security, normalized routes, endpoint collection: [api-security](references/api-security.md)
- IAST and native taint tracking: [iast](references/iast.md)
- AI Guard: [ai-guard](references/ai-guard.md)
- Commands and what to assert: [testing](references/testing.md)

## Rules

- **The disabled path is free.** Check `hasSubscribers` before building a payload, gate per-request work behind
  the product's flag, and don't subscribe or wrap while the product is off.
- **No per-request waste.** Parse once and cache by the raw input. Avoid clones and `Object.keys` scans, and give
  every limit constant a stated origin.
- **Fail open.** A WAF, RASP, IAST, or AI Guard failure never reaches the application, and the application's own
  error is preserved. Intentional blocking errors (`AIGuardAbortError`, `DatadogRaspAbortError`) are the only
  exceptions.
- **Own properties only** when walking user payloads.
- **Decisions stay in the product.** Instrumentation publishes data and exposes an `abortController`. Logic lives in
  `appsec/` or `aiguard/`.
- **Supported versions only.** Name a rare case as a known limitation in the PR instead of adding code for it.
- `req` in the WAF path can be a plain object (Lambda), so guard HTTP-specific access. Read the request through
  `store.js#getActiveRequest()`.
- `ASM_FEATURES` one-click works only while `DD_APPSEC_ENABLED` is unset. RASP and API Security can still activate on
  one-click when their env vars are enabled; only IAST is strictly startup-only.
- **Obfuscate sensitive evidence.** Test that sensitive values are absent from reported WAF/RASP event evidence while
  detection and blocking still work.

## WAF and RASP Pitfalls

- A subcontext stored on an instrumentation context must be released with `waf.disposeSubContext` on every
  terminal path, the request-error channel included.
- For stateless subcontexts (no `state`), return before creating a subcontext when no address in the data is in
  `knownAddresses` (the set can be empty after remote config removes rules); stateful checks may still need response
  inputs.
- Each libddwaf v2 subcontext deduplicates on its own. Splitting one evaluation in two can report an attribute twice,
  and `reporter.js` keeps the last value.
- A reused subcontext keeps partial rule matches. Reset outgoing headers and response inputs, and correlate
  hops through async context, not by URL or arrival order.
- SSRF redirects are evaluated when headers arrive. Resolve a relative `Location` against the URL the request
  evaluation used.
- Libraries wrap `DatadogRaspAbortError` in `cause` or ORM-specific own properties (e.g. Sequelize `parent`, TypeORM
  `driverError`); walk both to find it.
- Block only the inbound request and its clones, never a request object the app built (`NextRequest`). Check
  `res.headersSent` first.
- A rejected remote-config payload must be dropped. A kept one has caused an OOM.
- Standalone ASM stamps `_dd.apm.enabled = 0` on every exported span. Telemetry never sends empty tag values.

## Review

Compare `master` and the branch on the same input. Check against the RFC or the upstream source, the WAF context
lifecycle, who gets blocked, and the disabled path. Note whether a paired `DataDog/system-tests` PR is needed.

PR titles: `feat|fix|perf|test(appsec)`, `fix|perf(standalone)`, `feat|fix|perf(iast)`, `feat|fix|perf(aiguard)`.
Labels: one `semver-*` plus `appsec`, `asm-waf`, `asm-iast`, or `ai-guard`.
