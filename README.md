# `dd-trace`: Node.js APM Tracer Library

[![npm v6](https://img.shields.io/npm/v/dd-trace/latest?color=blue&label=dd-trace%40v6&logo=npm)](https://www.npmjs.com/package/dd-trace)
[![codecov](https://codecov.io/gh/DataDog/dd-trace-js/branch/master/graph/badge.svg)](https://codecov.io/gh/DataDog/dd-trace-js)

<img align="right" src="https://user-images.githubusercontent.com/551402/208212084-1d0c07e2-4135-4c61-b2da-8f2fddbc66ed.png" alt="Bits the dog  JavaScript" width="200px"/>

`dd-trace` is an npm package that you can install in your Node.js application to capture APM (Application Performance Monitoring) data. In Datadog terminology this library is called a Tracer. This data is then sent off to a process which collects and aggregates the data, called an Agent. Finally the data is sent off to the Datadog servers where it's stored and made available for querying in a myriad of ways, such as displaying in a dashboard or triggering alerts.

![Tracer, Agent, Datadog relationship diagram](./docs/relationship.png)


## Documentation

Most of the documentation for `dd-trace` is available on these webpages:

- [Tracing Node.js Applications](https://docs.datadoghq.com/tracing/languages/nodejs/) - most project documentation, including setup instructions
- [Configuring the Node.js Tracing Library](https://docs.datadoghq.com/tracing/trace_collection/library_config/nodejs) - environment variables and config options
- [API Documentation](https://datadog.github.io/dd-trace-js) - method signatures, plugin list, and some usage examples
- [APM Terms and Concepts](https://docs.datadoghq.com/tracing/visualization/) - a glossary of concepts applicable across all languages


## Version Release Lines and Maintenance

| Release Line                                             | Latest Version                                                                                         | Node.js  | [SSI](https://docs.datadoghq.com/tracing/trace_collection/automatic_instrumentation/single-step-apm/?tab=linuxhostorvm) | [K8s Injection](https://docs.datadoghq.com/tracing/trace_collection/library_injection_local/?tab=kubernetes) |Status          |Initial Release | End of Life |
| :---:                                                    | :---:                                                                                                  | :---:    | :---:  | :---:  | :---:           | :---:          | :---:       |
| [`v1`](https://github.com/DataDog/dd-trace-js/tree/v1.x) | ![npm v1](https://img.shields.io/npm/v/dd-trace/legacy-v1?color=white&label=%20&style=flat-square)     | `>= v12` | NO | NO | **EOL** | 2021-07-13     | 2022-02-25  |
| [`v2`](https://github.com/DataDog/dd-trace-js/tree/v2.x) | ![npm v2](https://img.shields.io/npm/v/dd-trace/latest-node12?color=white&label=%20&style=flat-square) | `>= v12` | NO | NO | **EOL** | 2022-01-28     | 2023-08-15  |
| [`v3`](https://github.com/DataDog/dd-trace-js/tree/v3.x) | ![npm v3](https://img.shields.io/npm/v/dd-trace/latest-node14?color=white&label=%20&style=flat-square) | `>= v14` | NO | YES | **EOL** | 2022-08-15     | 2024-05-15  |
| [`v4`](https://github.com/DataDog/dd-trace-js/tree/v4.x) | ![npm v4](https://img.shields.io/npm/v/dd-trace/latest-node16?color=white&label=%20&style=flat-square) | `>= v16` | YES | YES | **EOL**     | 2023-05-12     | 2025-01-11     |
| [`v5`](https://github.com/DataDog/dd-trace-js/tree/v5.x) | ![npm v5](https://img.shields.io/npm/v/dd-trace/latest-node18?color=white&label=%20&style=flat-square)  | `>= v18` | YES | YES | **Maintenance** | 2024-01-11     | 2027-07-02     |
| [`v6`](https://github.com/DataDog/dd-trace-js/tree/v6.x) | ![npm v6](https://img.shields.io/npm/v/dd-trace/latest?color=white&label=%20&style=flat-square)         | `>= v22` | YES | YES | **Current**     | 2026-07-02     | Unknown     |

* EOL = End-of-life
* SSI = Single-Step Install

We currently maintain two release lines: `v6` (current) and `v5` (maintenance).

For any new projects it is recommended to use the `v6` release line:

```sh
$ npm install dd-trace
$ yarn add dd-trace
```

Existing projects on `v5` may continue to use it during its maintenance window by pinning the major version:

```sh
$ npm install dd-trace@5
$ yarn add dd-trace@5
```

Older EOL release lines are no longer maintained, but can still be pinned if needed:

```sh
$ npm install dd-trace@4 # or whatever version you need
$ yarn add dd-trace@4 # or whatever version you need
```

Any backwards-breaking functionality that is introduced into the library will result in an increase of the major version of the library and therefore a new release line.
Such releases are kept to a minimum to reduce the pain of upgrading the library.

When a new release line is introduced the previous release line then enters maintenance mode where it will receive updates for the next year.
Once that year is up the release line enters End of Life and will not receive new updates.
The library also follows the Node.js LTS lifecycle wherein new release lines drop compatibility with Node.js versions that reach end-of-life (with the maintenance release line still receiving updates for a year).

For more information about library versioning and compatibility, see the [Node.js Compatibility Requirements](https://docs.datadoghq.com/tracing/trace_collection/compatibility/nodejs/#releases) page.

Changes associated with each individual release are documented on the [GitHub Releases](https://github.com/DataDog/dd-trace-js/releases) screen.


## Development and Contribution

Please read the [CONTRIBUTING.md](https://github.com/DataDog/dd-trace-js/blob/master/CONTRIBUTING.md) document before contributing to this open source project.


## ECMAScript Modules (ESM) Support

ESM support requires an _additional_ command line argument when starting the Node.js process.
For more information, see the [section on ESM support](https://docs.datadoghq.com/tracing/trace_collection/automatic_instrumentation/dd_libraries/nodejs/#esm-applications-only-import-the-loader) in the Node.js tracer documentation.

### Experimental Bun ESM/CJS instrumentation

On Bun 1.5.0 or later, you can enable automatic tracing for supported dependencies loaded with `import` or `require()`:

```sh
bun --preload dd-trace/bun app.js
```

This initializes the tracer before your application starts. If your application calls `require('dd-trace').init()`
itself, use `dd-trace/bun/register` instead and initialize the tracer before loading any dependencies you want to trace.
If your entry point uses static imports, use `dd-trace/bun` so tracing starts before those imports run.

You can also add either entry point to `preload` in `bunfig.toml`. List it before other preloads.

**Known limitations:**

- Automatic dependency tracing is limited to packages in `node_modules`. Files outside it, such as AWS Lambda
  handlers, are not automatically instrumented.
- If another Bun plugin needs to transform the same dependency, exclude it from Datadog instrumentation
  (for example, `DD_TRACE_DISABLED_INSTRUMENTATIONS=pino`). Disabling tracing alone is not sufficient.
- Instrumented ESM files may include `?dd-trace-bun-original` in `import.meta.url`. If you import an instrumented
  file as text, its contents may differ from the original source.


### Bun build plugin

With Bun 1.5.0 or later, use `dd-trace/bun/plugin` to instrument dependencies during `Bun.build()`.
Import `dd-trace/bun/init` first in the application entry point to start tracing and instrument builtins:

```js
// app.js
import 'dd-trace/bun/init'
import express from 'express'
```

```js
// build.js
import ddTracePlugin from 'dd-trace/bun/plugin'

await Bun.build({
  entrypoints: ['./app.js'],
  target: 'bun',
  plugins: [ddTracePlugin()],
  compile: { aot: true, outfile: './server' },
})
```

Run `bun build.js` to build the executable. Set `aot: false` for a regular executable, or replace `compile` with
`outdir: './dist'` for a JavaScript bundle. Use the build plugin without the `dd-trace/bun` runtime preload.
The plugin instruments supported CommonJS and ESM dependencies in `node_modules`, including source rewrites.
With `minify: true` or `minify.identifiers: true`, it enables `minify.keepNames` by default to preserve
span names derived from constructors, such as AWS operations and LangChain resources.
Explicitly setting `minify.keepNames: false` opts out and emits a build warning.
Dependencies marked `external` are outside the build and won't be automatically instrumented.
To leave a package to another build plugin, set `DD_TRACE_DISABLED_INSTRUMENTATIONS` at build time
(for example, `DD_TRACE_DISABLED_INSTRUMENTATIONS=hono bun build.js`).

## Serverless / Lambda

Note that there is a separate Lambda project, [datadog-lambda-js](https://github.com/DataDog/datadog-lambda-js), that is responsible for enabling metrics and distributed tracing when your application runs on Lambda.
That project does depend on the `dd-trace` package but also adds a lot of Lambda-related niceties.
If you find any issues specific to Lambda integrations then the issues may get solved quicker if they're added to that repository.
That said, even if your application runs on Lambda, any core instrumentation issues not related to Lambda itself may be better served by opening an issue in this repository.
Regardless of where you open the issue, someone at Datadog will try to help.


## Bundling

If you would like to trace your bundled application then please read this page on [bundling and dd-trace](https://docs.datadoghq.com/tracing/trace_collection/automatic_instrumentation/dd_libraries/nodejs/#bundling). It includes information on how to use our ESBuild plugin and includes caveats for other bundlers.

Next.js 15.5 or newer applications that use Turbopack can wrap their existing configuration:

```javascript
const { withDatadogTurbopack } = require('dd-trace/next')

const nextConfig = { reactStrictMode: true }

module.exports = withDatadogTurbopack(nextConfig)
```

Preload `dd-trace/init` before the application loads. The wrapper instruments CommonJS dependencies and supported
source-rewrite targets in Node.js bundles.

The wrapper does not instrument client or edge bundles. It also excludes generic ESM export replacement, linked
workspaces, Prisma clients outside `node_modules`, and Yarn Plug'n'Play packages.

For Node.js applications built with Vite 6 or newer, use `datadogVite` from `dd-trace/vite.js`.
See the [Vite setup and limitations](https://datadoghq.dev/dd-trace-js/#vite).

## Security Vulnerabilities

Please refer to the [SECURITY.md](https://github.com/DataDog/dd-trace-js/blob/master/SECURITY.md) document if you have found a security issue.


## Datadog With OpenTelemetery

Please refer to the [Node.js Custom Instrumentation using OpenTelemetry API](https://docs.datadoghq.com/tracing/trace_collection/custom_instrumentation/nodejs/otel/) document. It includes information on how to use the OpenTelemetry API with dd-trace-js.
