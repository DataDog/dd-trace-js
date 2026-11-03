# Testing serverless integrations

Use the real local entry point:

- Azure Functions: launch Core Tools and assert through `FakeAgent`.
- Azure triggers and Durable Functions: copy emulator, readiness, and fixture setup from the current serverless
  workflow.
- For automatic Lambda hooks, follow `packages/dd-trace/src/lambda/index.js` to
  `packages/dd-trace/src/lambda/runtime/patch.js` and `packages/dd-trace/src/lambda/handler.js`.
- For explicit wrapping, follow `packages/dd-trace/src/lambda/facade.js` through `packages/dd-trace/src/lambda/wrap.js`
  and `packages/datadog-instrumentations/src/aws-lambda.js` to `packages/datadog-plugin-aws-lambda/src/index.js`.
  Verify both span owners through `packages/dd-trace/test/lambda/composition.spec.js`.

Cover only lifecycle forms the supported runtime exposes: success, thrown/rejected errors, supported sync/callback
forms, disabled instrumentation, child parenting, carrier extraction, batch-link cardinality, HTTP/AppSec behavior,
and one finish per started span. Use fake timers for timeout boundaries.

For plugin-backed paths, assert the naming-schema result, `serverless` span type, service, low-cardinality resource,
platform tags, parentage, and links. An inferred proxy can be the trace root.

Use the fixture command in `.github/workflows/serverless.yml`. For Lambda, run `npm run test:lambda`.

Use deployed verification only when a provider behavior cannot be reproduced locally. Record runtime/version,
region, probe id, trace query, expected parentage, timeout, and cleanup; confirm the trace reaches Datadog.
