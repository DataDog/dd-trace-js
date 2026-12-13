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

On Bun 1.4.6 or later (currently canary builds only), you can opt in to a Bun `onLoad` plugin that
instruments dependencies in `node_modules` instead of patching `require()`. Opt in by preloading one of these
entry points:

- `bun --preload dd-trace/bun` turns on the plugin and initializes the tracer.
- `bun --preload dd-trace/bun/register` only turns on the plugin, for applications that call
  `require('dd-trace').init()` themselves.

Both can also be listed under `preload` in `bunfig.toml`. The entry point must load before the tracer; one
that loads later only emits a warning, and the tracer keeps patching `require()`. Without the opt-in, or on
older Bun releases, the tracer keeps its previous behavior.

The plugin applies Orchestrion source rewriting and hands the modules of instrumented packages to the existing
instrumentation hooks:

- ESM files of instrumented packages load through an `import-in-the-middle` facade. The original module
  loads at the same path with a `?dd-trace-bun-original` query, which also appears in its `import.meta.url`.
- CommonJS files that an instrumentation targets are wrapped, so their exports reach the hooks once,
  whether `import` or `require()` loads them.
- Instrumented Node.js builtins are instrumented once when the tracer starts. Bun serves its own `ws` and
  `undici` for those bare specifiers; the tracer instruments the npm packages only when their files load,
  such as through a deep `undici/lib/...` path.

Hooks for files outside `node_modules`, such as the AWS Lambda handler, are not applied on these Bun releases.

**Using multiple Bun plugins:** If two `onLoad` plugins transform the same file, Bun uses the first one
that returns source code and skips the rest for that file. To let another plugin handle a dependency,
exclude it from Datadog instrumentation (for example, `DD_TRACE_DISABLED_INSTRUMENTATIONS=pino`).
Disabling tracing alone does not prevent `dd-trace` from transforming the file.

With `dd-trace/bun/register`, initialize the tracer before those dependencies load. If your entry point imports
them statically, prefer `bun --preload dd-trace/bun`. Put it before other preloads that import Node.js builtins:
Bun does not update named ESM exports on builtin modules that have already been imported.

Bun's load hook does not report the file format. The tracer looks for CommonJS `module`/`exports` references or
static ESM declarations in `.js`, `.cjs`, and `.mjs` files rather than inferring the format from `require()`,
`import()`, or package metadata. Untyped `.js` can use either format.
Mixed-mode or ambiguous sources (including files without recognizable format markers) fall through to Bun
unchanged.
The hook cannot distinguish a target imported as text from the same file loaded as code;
a text import of an instrumented file may therefore return its rewritten or wrapped source.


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
