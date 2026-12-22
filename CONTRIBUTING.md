# Contributing to dd-trace-js

Please reach out before starting work on any major code changes.
This will ensure we avoid duplicating work, or that your code can't be merged due to a rapidly changing
base. If you would like support for a module that is not listed, [contact support][1] to share a request.

## Keep changes small and incremental

Changes should be incremental and understandable. As much as possible, large-scale efforts should be broken up into many PRs over time for better reviewability. If a feature would require more changes to be "complete" it's fine to land partial changes if they are not wired up to anything yet, so long as tests are included which at least prove those parts work in isolation.

There are great benefits to taking a measured and iterative approach to improvement. When working on code in fewer places there is far less risk of running into merge conflicts or incompatibilities with other systems. Keeping contributions small makes them easy to review which makes that much quicker to land. Additionally, keeping things small and iterative makes it easier for other teams to review and understand what the code does.

## Be descriptive

Sometimes code can be self-documenting, but often it can't. That is especially true to someone reviewing code they haven't worked on. Be conscious of writing code in a self-describing way and leave comments anywhere that self-description fails. This goes a long way towards making even complex code coherent to one not already familiar with it.

Try to write code in a way the describes the intent when read. For example, verbs can be used for function and method names to communicate that they are used to do some specific action. In doing so it becomes clear when referenced by name elsewhere that it is a function and what the function is meant to do. If a function can not be described with a simple verb it's probably too complex or does too many things.

## Give your code space

Very dense code is hard to read. It helps to make use of empty lines to separate logical groupings of statements. Long lines should be split up into multiple lines to make them more readable. Complex objects or arrays should generally be split over several lines. Sometimes it's a good idea to assign a variable only to immediately use it in a call as it can be more descriptive than just using the expression in place. It's not always clear what an argument is for if it doesn't visibly have a name somehow. Remember, lines are free, our time is not.

## Avoid large refactors

Large refactors should generally be avoided in favour of iterative approaches. For example, rather than rewriting how every plugin works, one might make a special-case plugin that works a bit different for their particular use-case. If several dozen files need to change to add a feature we've probably done something wrong.

Sometimes new patterns or new ideas emerge which would be a substantial improvement over the existing state. It can be tempting to want to go all-in on a new way to do something, but the code churn can be hard to manage. It's best to introduce such new things incrementally and advocate for their adoption gradually through the rest of the codebase. As old systems are gradually phased out, the infrastructure which supports them can be deleted or relegated to lazy-loading only if and when that specific part of the system needs to be used.

## Test everything

It's very difficult to know if a change is valid unless there are tests to prove it. As an extension of that, it's also difficult to know the _use_ of that code is valid if the way it is integrated is not properly tested. For this reason we generally favour integration tests over unit tests. If an API is expected to be used in different places or in different ways then it should generally include unit tests too for each unique scenario, however great care should be taken to ensure unit tests are actually testing the _logic_ and not just testing the _mocks_. It's a very common mistake to write a unit test that abstracts away the actual use of the interface so much that it doesn't actually test how that interface works in real-world scenarios. Remember to test how it handles failures, how it operates under heavy load, and how it impacts usability of what its purpose is.

## Don't forget benchmarks

Observability products tend to have quite a bit of their behavior running in app code hot paths. It's important we extensively benchmark anything we expect to have heavy use to ensure it performs well and we don't cause any significant regressions through future changes. Measuring once at the time of writing is insufficient--a graph with just one data point is not going to tell you much of anything.

## Always consider backportability

We always backport changes from `master` to older versions to avoid release lines drifting apart and to prevent merge conflicts. We should be diligent about keeping breaking changes to a minimum and ensuring we don't use language or runtime features which are too new. This way we can generally be confident that a change can be backported.

**Breaking changes must be guarded by version checks** so they can land in `master` and be safely backported to older versions. Check the major version of the dd-trace package using the `version.js` module in the root of the project:

```js
const { DD_MAJOR } = require('./version')
if (DD_MAJOR >= 6) {
  // New behavior for v6+
} else {
  // Old behavior for v5 and earlier
}
```

To reduce the surface area of a breaking change, the breaking aspects could be placed behind a flag which is disabled by default or isolated to a function. In the next major the change would then be just to change the default of the flag or to start or stop calling the isolated function. By isolating the breaking logic it also becomes easier to delete later when it's no longer relevant on any release line.

Currently we do not have CI to test PRs for mergeability to past release lines, but we intend to expand our CI to include that in the future. For the time being, it's recommended when developing locally to try to cherry-pick your changes onto the previous vN.x branches to see if the tests pass there too.

## Respect semantic versioning

This library follows the semantic versioning standard, but there are some subtleties left under-specified so this section is meant to clarify exactly how we interpret the meaning of semver. Additionally, it exists to communicate that we also use semver labels on all PRs to indicate which type of release the change should land in. Outside contributions should be evaluated and a semver label selected by the relevant team.

### semver-patch

If the change is a bug or security fix, it should be labelled as semver-patch. These changes should generally not alter existing behavior in any way other than to correct the specific issue.

### semver-minor

Any addition of new functionality should be labelled as semver-minor and should not change any existing behavior either in how any existing API works or in changing the contents or value of any existing data being reported except in purely additive cases where all existing data retains its prior state. Such changes may include new configuration options which when used will change behavior, or may include the addition of new data being captured such as a new instrumentation, but should not impact the current operating design of any existing features.

### semver-major

In the event that some existing functionality _does_ need to change, as much as possible the non-breaking aspects of that change should be made in a semver-minor PR and the actually breaking aspects should be done via a follow-up PR with only the specific aspects which are breaking. Remember to [always consider backportability](#always-consider-backportability).

## Indicate intended release targets

When writing changes that should only land on the next major release line (master) and not on any current stable release line, add the `only-land-on-next` label. This tells our [branch-diff](https://github.com/bengl/branch-diff) tooling to exclude those PRs when preparing a release proposal for a stable line.

For outside contributions we will have the relevant team add this label when they review and determine the intended release target.

## Ensure all tests are green

We follow an all-green policy which means that for any PR to be merged _all_ tests must be passing. If a test is flaky or failing consistently the owner of that test should make it a priority to fix that test and unblock other teams from landing changes. For outside contributors there are currently several tests which will always fail as full CI permission is required. For these PRs our current process is for the relevant team to copy the PR and resubmit it to run tests as a user with full CI permission.

Eventually we plan to look into putting these permission-required tests behind a label which team members can add to their PRs at creation to run the full CI and can add to outside contributor PRs to trigger the CI from their own user credentials. If the label is not present there will be another action which checks the label is present. Rather than showing a bunch of confusing failures to new contributors it would just show a single job failure which indicates an additional label is required, and we can name it in a way that makes it clear that it's not the responsibility of the outside contributor to add it. Something like `approve-full-ci` is one possible choice there.

## Search before creating

Always search the codebase first before creating new code to avoid duplicates. Check for existing utilities, helpers, or patterns that solve similar problems. Reuse existing code when possible rather than reinventing solutions.

## Pull Request Titles

PR titles must follow the [Conventional Commits](https://www.conventionalcommits.org/) format:

```
type(scope): description
```

The `scope` is optional. Valid types are:

| Type | When to use |
|------|-------------|
| `feat` | A new feature |
| `fix` | A bug fix |
| `docs` | Documentation changes only |
| `style` | Formatting, missing semicolons, etc. (no logic change) |
| `refactor` | Code change that neither fixes a bug nor adds a feature |
| `perf` | A code change that improves performance |
| `test` | Adding or updating tests |
| `bench` | Adding or updating benchmarks (e.g. under `benchmark/sirun/`) |
| `build` | Changes to build system or external dependencies |
| `ci` | Changes to CI configuration files and scripts |
| `chore` | Other changes that don't modify src or test files |
| `revert` | Reverts a previous commit |

Revert PRs must embed the original commit's type so the semver impact can be
determined automatically: `revert: <type>(<scope>)?: <description>`.

Examples:

```
feat(appsec): add new WAF rule
fix: handle cross section things
docs: update contributing guidelines
chore(deps): bump express to v5
revert: fix(redis): handle connection timeout
```

## Sign your commits

All commits in a pull request must be signed. We require commit signing to ensure the authenticity and integrity of contributions to the project.

**Datadog employees:** We recommend using the [sign-pull-request tool](https://datadoghq.atlassian.net/wiki/spaces/SECENG/pages/5371593157/Easily+sign+commits+with+sign-pull-request+tool) for easy signing of commits.

You can also sign your commits manually using one of the following methods:

- [Signing commits with GPG](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits)
- [Signing commits with SSH](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#ssh-commit-signature-verification)
- [Signing commits with 1Password](https://developer.1password.com/docs/ssh/git-commit-signing/)

If you have already created commits without signing them, you can sign them retroactively by using an interactive rebase:

```sh
git rebase --exec 'git commit --amend --no-edit -n -S' -i <base-branch>
```

## Development Requirements

Since this project supports multiple Node.js versions, using a version manager
such as [nvm](https://github.com/creationix/nvm) is recommended. If you're
unsure which version of Node.js to use, just use the latest version, which
should always work.

We use [Bun](https://bun.com/), pinned in `devDependencies.bun` in `package.json`, for installing
dependencies and the per-plugin sandbox installs. Run-scripts (`test:*`, `lint`, …) go through
`npm`. To install dependencies, run this in the project directory:

```sh
bun install --frozen-lockfile
```

Install Bun before running this command. CI uses the pinned version, and npm scripts use the local
Bun dependency after installation.

### Supply-chain hardening

`bun install` (and the plugin sandbox install under `versions/`) waits **three days** before
considering a freshly-published npm version. The window is set in `bunfig.toml` /
`versions/bunfig.toml` via `minimumReleaseAge = 259200` and is meant to widen the gap in which
a freshly-published compromised release gets caught and pulled from the registry before it lands
in our installs. The Datadog-owned packages listed in `minimumReleaseAgeExcludes` bypass
the wait because our publishing pipeline is their trust boundary. An exact `name@version` entry
bypasses the wait only for that reviewed release.

All floating installs must use this policy, including temporary fixtures and tool downloads.
Load the root `bunfig.toml` explicitly when installing in another directory. `bun x` does not accept
`--config`; pass `--minimum-release-age` read from the root config instead. Exact version pins and
frozen lockfiles may bypass the age check.

`trustedDependencies` in `package.json` is a separate, intentionally smaller boundary. It permits
lifecycle scripts only for Bun and the native packages that need to build during install; it does not
inherit the broader list of internal packages whose release age is trusted.

CI runs `bun install --frozen-lockfile` (see `.github/actions/install/action.yml`); a `bun.lock`
that disagrees with `package.json` fails the install step. If you change `package.json`, rerun
`bun install` locally and commit the regenerated `bun.lock` in the same PR. Dependabot uses its
Bun ecosystem for every internal Bun workspace, so its PRs update each manifest and lockfile together.
Its five-day cooldown applies to version updates but not security updates; a security PR can
therefore lock a freshly-published fix, and frozen CI installs that reviewed lock without resolving
against the registry.

If a real advisory drops and the patched version is still inside the three-day window:

1. Pull the package's release notes and confirm the version is the advisory's fixed one.
2. Run `bun update <pkg>@<exact-version> --minimum-release-age=0` locally to bypass the wait
    for that one resolve, then commit the regenerated `bun.lock`.
3. In the PR description, link the advisory and call out that the override was deliberate. Keep
    `minimumReleaseAge` unchanged in `bunfig.toml` so the default cooldown remains in force.

For a reviewed release that must be installed without a committed lockfile, add `name@exact-version`
to `minimumReleaseAgeExcludes` in `bunfig.toml` and explain why in the same commit. Include required
matching versions of its transitive packages. Use a package-name entry only when its publishing
pipeline is the trust boundary.

## Coding Standards

### File Naming and Import Conventions

Use **kebab-case** for file names (e.g., `my-module.js`, not `myModule.js`).

Organize imports in the following order (each group separated by an empty line):

1. Node.js core modules first (sorted alphabetically) - always prefix with `node:`
2. Third-party modules (sorted alphabetically)
3. Internal imports (sorted by path proximity first - closest first - then alphabetically)

Example:

```js
const fs = require('node:fs')
const path = require('node:path')

const express = require('express')
const lodash = require('lodash')

const { myConf } = require('./config')
const { foo } = require('./helper')
const log = require('../log')
```

### Node.js Version Compatibility

Follow the ECMAScript standard and Node.js APIs supported by **Node.js 18.0.0**. Never use features or APIs only supported in newer versions unless explicitly required. If newer APIs are needed, guard them with version checks using the `version.js` module located in the root of the project:

```js
const { NODE_MAJOR } = require('./version')
if (NODE_MAJOR >= 20) {
  // Use Node.js 20+ API
}
```

### Performance Considerations

This tracer runs in application hot paths, so performance is critical:

- **Avoid `async/await` and promises** in production code (they add overhead). Use callbacks or synchronous patterns instead. Async/await is acceptable in test files and worker threads.
- **Minimize memory allocations** in frequently-called code paths
- **Prefer imperative loops over functional array methods** (`for-of`, `for`, `while` instead of `map()`, `forEach()`, `filter()`) to avoid closure overhead and intermediate arrays
- Avoid creating unnecessary objects, closures, or arrays
- Reuse objects and buffers where possible

Example of preferred loop style:

```js
// ❌ Avoid - creates closure overhead
items.forEach(item => {
  process(item)
})

// ✅ Prefer - no closure overhead
for (const item of items) {
  process(item)
}

// ❌ Avoid - loops over data multiple times, creates intermediate array, adds closure overhead
const result = items
  .filter(item => item.active)
  .map(item => item.value)

// ✅ Prefer - single loop, no intermediate array
const result = []
for (const item of items) {
  if (item.active) {
    result.push(item.value)
  }
}
```

### Error Handling

The tracer should never crash user applications. Catch errors and log them with `log.error()` or `log.warn()` as appropriate. Resume normal operation if possible, or disable the plugin/subsystem if not.

### Logging and Debugging

Use the `log` module (located at `packages/dd-trace/src/log/index.js`) for all logging:

```js
const log = require('../log')

log.debug('Debug message with value: %s', someValue)
log.info('Info message')
log.warn('Warning with data: %o', objectValue)
log.error('Error reading file %s', filepath, err)
```

**Important:** Use printf-style formatting (`%s`, `%d`, `%o`) instead of template strings to avoid unnecessary string concatenation when logging is disabled.

For expensive computations in the log message itself, use a callback function:

```js
// Callback is only executed if debug logging is enabled
log.debug(() => `Processed data: ${expensive.computation()}`)
```

When logging errors, pass the error object as the last argument after the format string:

```js
log.error('Error processing request', err)
// or with additional context:
log.error('Error reading file %s', filename, err)
```

To enable debug logging when running tests or applications:

```sh
# Run application with debug logging
DD_TRACE_DEBUG=true node your-app.js

# Run a specific test suite with debug logging
DD_TRACE_DEBUG=true npm run test:debugger
```

### JSDoc

Document all APIs with TypeScript-compatible JSDoc to ensure proper types without using TypeScript. This enables type checking and IDE autocompletion while maintaining the JavaScript codebase. Use TypeScript type syntax in JSDoc annotations (e.g., `@param {string}`, `@returns {Promise<void>}`).

Never use the type `any` - be specific.

## Adding New Configuration Options

To add a new configuration option:

1. **Add the default value** in `packages/dd-trace/src/config/defaults.js`
2. **Map the environment variable** in `packages/dd-trace/src/config/index.js` (add to destructuring in `#applyEnvironment()` method)
3. **Add TypeScript definitions** in `index.d.ts`
4. **Add to telemetry name mapping** (if applicable) in `packages/dd-trace/src/telemetry/telemetry.js`
5. **Update supported configurations** in `packages/dd-trace/src/config/supported-configurations.json`
6. **Document programmatic options** as described in the
    [configuration checklist](AGENTS.md#cross-cutting-configuration-changes)
7. **Add tests** in `packages/dd-trace/test/config/index.spec.js`

**Naming Convention:** Size/time-based config options should have unit suffixes (e.g., `timeoutMs`, `maxBytes`, `intervalSeconds`).

## Adding a Plugin

Plugins are modular code components in `packages/datadog-plugin-*/` directories that integrate with specific third-party libraries and frameworks. They subscribe to diagnostic channels to receive instrumentation events and handle APM tracing logic, feature-specific logic, and more.

To create a new plugin for a third-party package, follow these steps:

1. `mkdir -p packages/datadog-plugin-<plugin-name>/src`
2. Copy an `index.js` file from another plugin to use as a starting point: `cp packages/datadog-plugin-kafkajs/src/index.js packages/datadog-plugin-<plugin-name>/src`
3. Edit index.js as appropriate for your plugin
4. `mkdir -p packages/datadog-plugin-<plugin-name>/test`
5. Create an packages/datadog-plugin-<plugin-name>/test/index.spec.js file and add the necessary tests. See other plugin tests for inspiration to file structure.
6. Edit index.spec.js as appropriate for your new plugin
7. Add entries to the following files for your new plugin:
  - `packages/dd-trace/src/plugins/index.js`
  - `index.d.ts`
  - `docs/test.ts`
  - `docs/API.md`
  - `.github/workflows/apm-integrations.yml` (see [Adding a Plugin Test to CI](#adding-a-plugin-test-to-ci))

## Testing

### Prerequisites

The `pg-native` package requires `pg_config` to be in your `$PATH` to be able to install.
Please refer to [the "Install" section](https://github.com/brianc/node-postgres/tree/master/packages/pg-native#install) of the `pg-native` documentation for how to ensure your environment is configured correctly.

### Running Individual Tests

When developing, it's often faster to run individual test files rather than entire test suites.
To target specific tests, use the `--grep` flag with mocha to match test names:

```sh
npm run test:debugger -- --grep "test name pattern"
npm run test:appsec -- --grep "specific test"
```

**This project uses mocha for testing.**

### Test Assertions

Use the Node.js core `assert` library for assertions in tests. Import from `node:assert/strict` to ensure all assertions use strict equality without type coercion:

```js
const assert = require('node:assert/strict')

assert.equal(actual, expected)
assert.deepEqual(actualObject, expectedObject)
```

For asserting that an object contains certain properties (deeply), use `assertObjectContains` from `integration-tests/helpers/index.js`:

```js
const { assertObjectContains } = require('../helpers')

// Assert an object contains specific properties (actual object can have more)
assertObjectContains(response, {
  status: 200,
  body: { user: { name: 'Alice' } }
})
```

This helper performs partial deep equality checking and provides better error messages than individual assertions.

### Time-Based Testing

**Never rely on actual time passing in unit tests.** Tests that use `setTimeout()`, `setInterval()`, or `Date.now()` should use [sinon's fake timers](https://sinonjs.org/concepts/fake-timers/) to mock time. This makes tests:
- Run instantly instead of waiting for real time
- Deterministic and reliable (no timing-related flakiness)
- Easier to reason about

Example:

```js
const sinon = require('sinon')

describe('my test', () => {
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers()
  })

  afterEach(() => {
    clock.restore()
  })

  it('should handle timeout', () => {
    let called = false
    setTimeout(() => { called = true }, 1000)

    clock.tick(1000) // Instantly advance time by 1 second
    assert.equal(called, true)
  })
})
```

Use `clock.tick(ms)` to advance time, `clock.restore()` to restore real timers, and `clock.reset()` to reset fake time to 0.

### Test Coverage

Coverage is measured with nyc. To check coverage for your changes, use the `:ci` variant of the test scripts:

```sh
# Run tests with coverage for specific components
npm run test:debugger:ci
npm run test:appsec:ci
npm run test:llmobs:sdk:ci
npm run test:lambda:ci
```

**Coverage Philosophy:** Given the nature of this library (instrumenting third-party code, hooking into runtime internals), unit tests can become overly complex when everything needs to be mocked. Integration tests that run in sandboxes don't count towards nyc's coverage metrics, so coverage numbers may look low even when code is well-tested. **Don't add redundant unit tests solely to improve coverage numbers.**

### Plugin Tests

Before running _plugin_ tests, the supporting docker containers need to be running. You _can_ attempt to start all of them using docker-compose, but that's a drain on your system, and not all the images will even run at all on AMD64 devices.

> **Note**
> The `aerospike`, `couchbase`, `grpc` and `oracledb` instrumentations rely on
> native modules that do not compile on ARM64 devices (for example M1/M2 Mac)
> - their tests cannot be run locally on these devices.

Instead, you can follow this procedure for the plugin you want to run tests for:

1. Check the CI config in `.github/workflows/*.yml` to see what the appropriate values for the `SERVICES` and `PLUGINS` environment variables are for the plugin you're trying to test (noting that not all plugins require `SERVICES`). For example, for the `amqplib` plugin, the `SERVICES` value is `rabbitmq`, and the `PLUGINS` value is `amqplib`.
2. Run the appropriate docker-compose command to start the required services. For example, for the `amqplib` plugin, you would run: `docker compose up -d rabbitmq`.
3. Run `npm run services`, with the environment variables set above. This will install any versions of the library to be tested against into the `versions` directory, and check that the appropriate services are running prior to running the test.
4. Now, you can run `npm run test:plugins` with the environment variables set above to run the tests for the plugin you're interested in.

To wrap that all up into a simple few lines of shell commands, here is all of the above, for the `amqplib` plugin:

```sh
# These are exported for simplicity, but you can also just set them inline.
export SERVICES="rabbitmq" # retrieved from .github/workflows/apm-integrations.yml
export PLUGINS="amqplib" # retrieved from .github/workflows/apm-integrations.yml

docker compose up -d $SERVICES
npm run services

npm run test:plugins # This one actually runs the tests. Can be run many times.
```

You can also run the tests for multiple plugins at once by separating them with a pipe (`|`) delimiter. For example, to run the tests for the `amqplib` and `pino` plugins:

```sh
PLUGINS="amqplib|pino" npm run test:plugins
```

The necessary shell commands for the setup can also be executed at once with `npm run env`.

### Other Unit Tests

There are several types of unit tests, for various types of components. The
following commands may be useful:

```sh
# Tracer core tests (i.e. testing `packages/dd-trace`)
$ npm run test:trace:core
# "Core" library tests (i.e. testing `packages/datadog-core`
$ npm run test:core
# Instrumentations tests (i.e. testing `packages/datadog-instrumentations`
$ npm run test:instrumentations
```

Several other components have test commands as well. See `package.json` for
details.

### Integration Tests

When running integration tests, some packages are installed from npm into temporary sandboxes.
If running locally without an internet connection, set `OFFLINE=true` to make the sandbox install
pass `--prefer-offline` to `bun add`, which serves matching versions from bun's local cache instead
of fetching from npm.

The `bun-runtime` job in `.github/workflows/platform.yml` pins the runtime separately from the
Bun version used to install dependencies. To run the same integration tests locally, set
`DD_TEST_BUN` to the absolute path of that runtime:

```sh
DD_TEST_BUN=/path/to/bun npm run test:integration:bun
```

Without `DD_TEST_BUN`, tests use the local `devDependencies.bun` binary. Sandbox installs and
the older-runtime fallback test always use that binary.

### Adding a Plugin Test to CI

The plugin tests run on pull requests in Github Actions. Each plugin test suite has its own Github job, so adding a new suite to CI
requires adding a new job to the Github Actions config. The file containing these configs is ``.github/workflows/apm-integrations.yml``.
You can copypaste and modify an existing plugin job configuration in this file to create a new job config.

### Linting

We use [ESLint](https://eslint.org) to make sure that new code
conforms to our coding standards.

Linting requires Node.js 22.13 or later. To run the linter, use:

```sh
npm run lint
```

This also checks that the `LICENSE-3rdparty.csv` file is up-to-date, and checks
dependencies for vulnerabilities.

### Benchmarks

Our microbenchmarks live in `benchmark/sirun`. Each directory in there
corresponds to a specific benchmark test and its variants, which are used to
track regressions and improvements over time.

In addition to those, when two or more approaches must be compared, please write
a benchmark in the `benchmark/index.js` module so that we can keep track of the
most efficient algorithm. To run your benchmark, use:

```sh
npm run bench
```

[1]: https://docs.datadoghq.com/help

## Working with Configurations

`packages/dd-trace/src/config/supported-configurations.json` is the source of truth for tracer configuration metadata.

When you add a new configuration here, the config system can usually derive:

- default values
- env var parsing
- `tracer.init({...})` option mapping
- generated config types
- config telemetry

## What A Developer Needs To Know

Each entry defines:

- the canonical env var name
- the runtime type
- the default value
- the programmatic option path
- optional aliases, validation, and transforms

Minimal example:

```json
"DD_AGENT_HOST": [{
  "implementation": "E",
  "type": "string",
  "configurationNames": ["hostname"],
  "default": "127.0.0.1",
  "aliases": ["DD_TRACE_AGENT_HOSTNAME"]
}]
```

Important fields:

- `type`: parser to use for environment variables. Common values are `string`, `boolean`, `int`, `decimal`, `array`, `map`, `json`.
- `default`: parsed into the runtime type. `null` means `undefined` at runtime.
- `namespace` sets the internal path to `<namespace>.<canonical environment name>`.
- `internalPropertyName` sets the internal path when `namespace` is absent.
- `configurationNames` lists the programmatic options. Its first entry supplies the path when both fields are absent.
- `transform`: extra conversion after parsing. This applies to both env vars and programmatic options.
- `allowed`: whitelist of accepted values.
- `aliases`: old or alternate env var names.
- `deprecated`: emits a deprecation warning when used.
- `description`: developer-facing note in the JSON.
- `implementation`: metadata only in the current flow.

## Runtime Flow

```mermaid
flowchart LR
  A["supported-configurations.json"] --> B["defaults.js<br/>build defaults + lookup tables"]
  A --> C["helper.js<br/>aliases + deprecations"]
  A --> D["generate-config-types.js<br/>generated-config-types.d.ts"]
  B --> E["config/index.js"]
  C --> E
  E --> F["Config singleton"]
  E --> G["Config telemetry"]
  H["remote_config.js"] --> E
```

Load order in `config/index.js`:

1. defaults
2. local stable config
3. env vars
4. fleet stable config
5. `tracer.init({...})` options
6. calculated values

## Examples That Matter

### Simple boolean

```json
"DD_RUNTIME_METRICS_ENABLED": [{
  "type": "boolean",
  "namespace": "runtimeMetrics",
  "configurationNames": ["runtimeMetrics.enabled", "runtimeMetrics"],
  "default": "false"
}]
```

Both of these work:

```js
tracer.init({ runtimeMetrics: true })
```

```js
tracer.init({
  runtimeMetrics: {
    enabled: true
  }
})
```

Result:

```js
config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED === true
```

### Decimal with transform

```json
"DD_TRACE_SAMPLE_RATE": [{
  "type": "decimal",
  "namespace": "sampling",
  "configurationNames": ["sampleRate"],
  "default": null,
  "transform": "sampleRate"
}]
```

The `sampleRate` transform validates and clamps the value to the supported `0..1` range.

### Array with transform

```json
"DD_TRACE_HEADER_TAGS": [{
  "type": "array",
  "namespace": "tracing",
  "configurationNames": ["headerTags"],
  "default": "",
  "transform": "stripColonWhitespace"
}]
```

This matters because the transform is reused for both input styles:

```bash
DD_TRACE_HEADER_TAGS="x-user-id : user.id, x-team : team"
```

```js
tracer.init({
  headerTags: ['x-user-id : user.id', 'x-team : team']
})
```

Both become:

```js
config.tracing.DD_TRACE_HEADER_TAGS
// ['x-user-id:user.id', 'x-team:team']
```

### JSON with nested output

```json
"DD_TRACE_SAMPLING_RULES": [{
  "type": "json",
  "namespace": "sampling",
  "configurationNames": ["samplingRules"],
  "default": "[]",
  "transform": "toCamelCase"
}]
```

```bash
DD_TRACE_SAMPLING_RULES='[{"sample_rate":0.5,"service":"api"}]'
```

Result:

```js
config.sampling.DD_TRACE_SAMPLING_RULES
// [{ sampleRate: 0.5, service: 'api' }]
```

### Internal property path

```json
"DD_API_KEY": [{
  "type": "string",
  "default": null,
  "internalPropertyName": "apiKey"
}]
```

Result:

```js
config.apiKey
```

## Nested Properties

Dot notation creates nested objects on the config singleton.

```json
"DD_API_SECURITY_ENABLED": [{
  "type": "boolean",
  "configurationNames": [
    "appsec.apiSecurity.enabled",
    "experimental.appsec.apiSecurity.enabled"
  ],
  "default": "true"
}]
```

```js
tracer.init({
  appsec: {
    apiSecurity: {
      enabled: true
    }
  }
})
```

Result:

```js
config.appsec.apiSecurity.enabled === true
```

## Telemetry And Remote Config

Config telemetry is handled automatically by the standard config flow.

If your config is defined in `supported-configurations.json` and goes through the normal parsing/application path, telemetry usually works without extra code. Telemetry records the canonical name, the normalized value, and the origin such as `default`, `env_var`, `code`, `remote_config`, or `calculated`.

Remote config is not a separate system. `packages/dd-trace/src/config/remote_config.js` translates remote field names into local option names and then applies them through `config.setRemoteConfig(...)`. After that, the normal pipeline runs again: apply options, recompute calculated values, and update telemetry.

## Adding A New Configuration

Use this checklist:

1. Add the new entry to `packages/dd-trace/src/config/supported-configurations.json`.
2. Pick the correct `type` and `default`.
3. Add `configurationNames` if the setting should be exposed via `tracer.init({...})`. Add the documentation to `index.d.ts`.
4. Use `internalPropertyName` if the runtime property path should differ.
5. Add `transform` or `allowed` only if the raw parsed value is not enough.
6. Add `aliases` or `deprecated` only for compatibility.
7. Regenerate types if needed.
8. Add tests for env vars, programmatic options, and edge cases.

## Mental Model

Think of `supported-configurations.json` as the schema for one config singleton.

You describe the input shape once, and the runtime uses that to build defaults, parse env vars, map programmatic options, generate types, and emit telemetry.
