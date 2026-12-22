<h1 id="home">Datadog JavaScript Tracer API</h1>

This is the API documentation for the Datadog JavaScript Tracer. If you are just looking to get started, check out the [tracing setup documentation](https://docs.datadoghq.com/tracing/setup/nodejs/).

<h2 id="overview">Overview</h2>

The module exported by this library is an instance of the [Tracer](./interfaces/Tracer.html) class.

<h2 id="ai-guard-integrations">AI Guard integrations</h2>

Set `DD_AI_GUARD_DISABLED_INTEGRATIONS` before tracer initialization to disable AI Guard automatic evaluation for
specific integrations. It accepts a comma-separated list of names: `anthropic`, `openai`, and `ai` (Vercel AI SDK).
Names are case-sensitive; surrounding whitespace and empty entries are ignored. Unknown names have no effect.
When unset or empty, all supported integrations are evaluated when AI Guard is enabled.

```bash
DD_AI_GUARD_ENABLED=true DD_AI_GUARD_DISABLED_INTEGRATIONS=anthropic,openai node app.js
```

APM spans, LLMObs traces, other AI Guard integrations, and manual `tracer.aiguard.evaluate()` calls remain enabled.
Setting `DD_AI_GUARD_ENABLED=false` disables AI Guard entirely, regardless of this list.
AI Guard is disabled by default and requires its API and application keys when enabled.

Unless `DD_AI_GUARD_MCP_ENABLED` is `false`, the `openai` integration also identifies the MCP servers of the tool calls
it evaluates: the provider-managed servers of the model request, and the client-managed servers whose tools
`@modelcontextprotocol/sdk` 1.27.1 or later clients list. AI Guard does not evaluate MCP tool calls on its own: a tool
call that the application makes directly with `Client.callTool` is not evaluated.

<h2 id="agentless-mode">Agentless mode</h2>

Set `DD_AGENTLESS_ENABLED=true` to send supported telemetry directly to Datadog without a local Agent.
Agentless mode disables features that require an Agent.

Set the API key with `DD_API_KEY` or `DATADOG_API_KEY`.
Agentless crash tracking requires this key and sends crash data directly to Datadog.

Agentless mode uses the Datadog trace intake and ignores `OTEL_TRACES_EXPORTER`.
Explicit `DD_TRACE_SAMPLE_RATE`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SPAN_METRICS_ENABLED`, and
`DD_METRICS_OTEL_ENABLED` settings still apply.

Agentless mode submits Bunyan, Pino, and Winston logs directly by default. During Test Optimization, it also submits
best-effort formatted `console.warn` and `console.error` calls made with an active test, suite, or session span. Set
`DD_AGENTLESS_LOG_SUBMISSION_ENABLED=false` to disable this behavior. Set `DD_LOGS_OTEL_ENABLED=true` to use the
OpenTelemetry log exporter instead. Direct log submission takes precedence if both exporters are explicitly enabled.
`DD_AGENTLESS_LOG_SUBMISSION_URL` overrides the Datadog logs intake URL.

<h2 id="feature-flag-configuration">Feature Flag Configuration for SSR</h2>

Use `dd-trace/openfeature/rules-based` to fetch rules and serialize configuration for browser initialization.
These helpers do not initialize the tracer, register a provider, or enable tracking.
The rules decoder is loaded only when this entrypoint is imported, not by `dd-trace/openfeature`
or normal tracer or provider imports.

```javascript
import { fetchRulesConfiguration, configurationToString } from 'dd-trace/openfeature/rules-based.js'

export async function getServerSideProps () {
  const configuration = await fetchRulesConfiguration({
    distributionChannel: 'client',
    clientToken: process.env.DD_CLIENT_TOKEN,
    env: process.env.DD_ENV,
  })

  return { props: { flagsConfiguration: configurationToString(configuration) } }
}
```

The browser can parse `flagsConfiguration` with `configurationFromString` from
`@datadog/openfeature-browser/rules-based` and pass the result to `DatadogCoreProvider.setConfiguration()`.
Use your framework's safe SSR data serialization; do not interpolate the string directly into HTML or a script.

**Only forward client-distributed configuration to browsers.** The fetch helper defaults to the `server` distribution
channel, which requires `apiKey` instead of `clientToken`. Serialization does not remove server-only flags.
The helper accepts explicit `env`, optional `site`, `timeoutMs` (default 5000), `signal`, and custom `fetch` options;
it does not inherit tracer configuration or read environment variables automatically.
Catch `ConfigurationFetchError` to handle loading failures using its `code` and optional HTTP `status`.

Use `require('dd-trace/openfeature/rules-based')` for CommonJS or named imports from
`dd-trace/openfeature/rules-based.js` for native Node.js ESM.

<h2 id="feature-flag-exposure-logging">Feature Flag Exposure Logging</h2>

Built-in Datadog exposure logging is enabled by default (`DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED=true`).
Set `DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED=false` before tracer initialization to disable exposure
buffering and delivery to Datadog in both agentless and Remote Configuration modes. Local flag evaluation and
application OpenFeature hooks continue to work.
Only `false` (case-insensitive) or `0` disables exposure logging. The tracer ignores unrecognized values.

Disabling Datadog exposure delivery prevents experiment results from using those Datadog-collected exposures. If you
log exposures separately to your data warehouse, warehouse-native analysis can use that source instead.

This switch is independent of [evaluation counts](#feature-flag-evaluation-counts), which remain enabled by default.
Evaluation events can include targeting keys. By default, valid non-empty keys are sent as unsalted SHA-256 hashes.
When the flag configuration sets `observeFullEvaluationData` to `true`, events can include raw keys and a bounded
evaluation-context snapshot. To disable aggregated `flagevaluation` events as well, also set
`DD_FLAGGING_EVALUATION_COUNTS_ENABLED=false`.
Span enrichment, OpenTelemetry evaluation metrics, and debug logging retain their own settings; this switch does not
disable all Feature Flagging telemetry.

<h2 id="feature-flag-exposures-in-your-own-data-store">Feature Flag Exposures in Your Own Data Store</h2>

Use the `ExposureHook` to receive every feature flag evaluation with the same deduplication decision the tracer uses, so your application can
record exposures in its own data store:

```javascript
const tracer = require('dd-trace').init()
const { OpenFeature } = require('@openfeature/server-sdk')
const { ExposureHook } = require('dd-trace/openfeature/exposure-hook')

OpenFeature.addHooks(new ExposureHook((evaluation) => {
  if (!evaluation.shouldSend()) return
  // Queue for your own writer; the callback runs on the evaluation thread and must not do I/O.
  recordExposure({
    flag: evaluation.flagKey,
    variant: evaluation.variant,
    allocation: evaluation.allocation,
    targetingKey: evaluation.targetingKey,
    features: evaluation.getFeatures(),
  })
}))

await OpenFeature.setProviderAndWait(tracer.openfeature)
```

Register the hook with `OpenFeature.addHooks` or on a client. The callback runs for every evaluation, including errors and repeats:

- `isExposure()`: the evaluation succeeded and selected an allocation that logs exposures, whether or not this subject was already exposed.
- `isCacheHit()`: this exposure repeats one already recorded for this subject (same flag, allocation, variant and serial id).
- `shouldSend()`: a new or changed exposure; exactly what the tracer sends to Datadog.
- `getFeatures()`: the read-only `__dd_feature.<key>` metadata of the selected split, such as `holdout.key`, `holdout.assignment_group` and
  `holdout.should_include_in_holdout_analysis`.

The callback runs on the evaluation thread: hand the data to a background queue instead of writing it from the callback. An exception from the
callback does not affect the evaluation; the first failure is logged at warn level and later ones at debug level.

To stop sending exposures to Datadog while the hook keeps working, see
[Feature Flag Exposure Logging](#feature-flag-exposure-logging). The hook still receives every evaluation with the same
`shouldSend()` decision, and exposure deduplication keeps running.

<h2 id="feature-flag-evaluation-counts">Feature Flag Evaluation Events</h2>

The tracer-managed Datadog OpenFeature provider emits aggregated `flagevaluation` track EVP events by default. Set
`DD_FLAGGING_EVALUATION_COUNTS_ENABLED=false` to disable this collection. This setting does not disable
flag evaluation, exposure events, span enrichment, or OpenTelemetry evaluation metrics.

Privacy consent comes from `observeFullEvaluationData` in the flag configuration used for each evaluation:

- Unless it is literally `true`, valid targeting keys are sent as unsalted SHA-256 hashes and evaluation context is omitted.
  Hashing is pseudonymization, not anonymity: a predictable targeting key can still be guessed and hashed.
- With consent, events may include the raw targeting key and a bounded, flattened evaluation-context snapshot.
- When aggregation reaches its identity-level limits, degraded rows omit targeting keys and context even with consent.
- Events may include approved error codes, but never free-form evaluation error messages.

The background worker starts with the first evaluation batch. Partial batches are scheduled after 20 ms
when the application event loop can run. There is no public flush API for these events. Internal flush signals and
graceful shutdown bypass the batching delay. On Node.js `beforeExit`, shutdown attempts to drain pending evaluations
for up to five seconds. Diagnostic counters already recorded by the worker are collected before instrumentation
telemetry's final send; counters produced during the subsequent drain may miss that send. Delivery is best-effort:
`process.exit()`, terminating signals, crashes, and frozen runtimes can prevent the drain and lose pending events.

The worker requires its JavaScript file and dependencies to be available at runtime. Bundling `dd-trace` into a single
file does not automatically include the worker; the Datadog esbuild plugin does not currently package it. Keep `dd-trace`
external to the bundle with its installed package available. If the worker cannot load, `flagevaluation` track EVP events
are disabled for that provider and a bounded warning is logged; flag evaluations and existing exposure events continue.

By default, the Datadog esbuild, [Vite](#vite) and webpack plugins inject `DD_GIT_COMMIT_SHA` and `DD_GIT_REPOSITORY_URL` into
the bundle for Source Code Integration. Set `DD_BUNDLER_INJECT_GIT_METADATA=false` to skip that injection when you need
stable artifact hashes across commits (for example, content-addressed Lambda deployments).
The tracer reads these variables when it initializes, so it only sees them when it is bundled and initialized by an
entry chunk: CommonJS output, or ESM output with `dd-trace` bundled into that entry chunk. Otherwise, such as when it
is loaded with `--import`, kept external, or split into a shared chunk, set `DD_GIT_COMMIT_SHA` and
`DD_GIT_REPOSITORY_URL` in the runtime environment instead.

<h3 id="feature-flag-evaluation-telemetry-opt-out">Per-subject Evaluation Telemetry Opt-out</h3>

Enable the context parameter before you first access `tracer.openfeature`:

```javascript
const tracer = require('dd-trace').init({
  featureFlags: {
    enableEvaluationTelemetryOptOutParameter: true
  }
})
const { OpenFeature } = require('@openfeature/server-sdk')
await OpenFeature.setProviderAndWait(tracer.openfeature)
const enabled = await OpenFeature.getClient().getBooleanValue('checkout', false, {
  targetingKey: 'subject-id',
  dd_evaluation_telemetry_opt_out: true
})
```

The option defaults to `false`. The provider captures it at construction.
Only boolean `true` in the merged `dd_evaluation_telemetry_opt_out` context attribute suppresses new evaluation EVP events
and automatic flag span tags. When OpenTelemetry metrics are enabled (`DD_METRICS_OTEL_ENABLED`), the aggregate
`feature_flag.evaluations` metric still counts opted-out evaluations. The hook passes flag and result attributes to the
counter, not the subject's evaluation context. For opted-out evaluations, it passes the root OpenTelemetry context
(`ROOT_CONTEXT`); otherwise, it omits the context argument.
Strings, numbers, null, missing attributes, and false keep existing behavior.
You can also enable per-subject opt-out with `DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED=true`.
Explicit configuration takes precedence over this environment variable, including `false`.
This enables the context parameter; it does not disable evaluation telemetry globally.

The attribute remains available to targeting rules and exposure reporting, whether this option is enabled or disabled.
Changing it can affect assignments through targeting rules and can produce another exposure under normal deduplication rules.

The telemetry control does not change flag values, variants, reasons, defaults, experiment exposures,
exposure deduplication, or customer hooks.
Set the subject attribute before evaluation. Changes from After or Error hooks are not a supported opt-out API.
Previously queued events and span data remain available. Each evaluation has its own decision, including nested and concurrent calls.
The option does not change protected/full-data reporting consent or debug logging.

<h3 id="feature-flag-selection">Flag Selection</h3>

Load only the flags a service needs by passing a flag selection before you first access `tracer.openfeature`:

```javascript
const tracer = require('dd-trace').init({
  featureFlags: {
    flagSelection: {
      tags: ['checkout'],
      keyPatterns: ['checkout.*']
    }
  }
})
const { OpenFeature } = require('@openfeature/server-sdk')
await OpenFeature.setProviderAndWait(tracer.openfeature)
```

The provider loads only the flags that have any of the `tags` or whose key matches any of the `keyPatterns`.
Tags and key patterns are case-sensitive. Tags match exactly. A key pattern matches the whole key: `*` matches any run
of characters, including none, and every other character, including `?`, is literal.
Flags outside the selection return the default value with the `FLAG_NOT_FOUND` error code.
Without a selection, the provider loads every flag.

Values are trimmed, deduplicated and sorted before they are sent. Each list accepts at most 31 values, each value is
at most 200 UTF-8 bytes, and the request URL is at most 8192 bytes. A selection over these limits, or one that is not an
object with optional `tags` and `keyPatterns` string arrays, is not sent: the provider logs an error and loads every
flag. If the server cannot apply the selection, it returns every flag and the provider logs an error. Like other tracer
logs, these errors are written only when `DD_TRACE_DEBUG=true`.

Flag selection has no environment variable. `node --require dd-trace/init` and `node --import dd-trace/initialize.mjs`
call `init()` without options, and later `init()` calls are ignored, so they cannot set a selection; call `init()` with
the option in your application or in your own preload file instead. With Single Step Instrumentation, an application
that installs `dd-trace` and calls `init()` with the option can set a selection, because the injected tracer then skips
its own `init()`. An application that relies only on the injected tracer cannot set one.

Flag selection applies to agentless delivery only. When flags are delivered through Remote Config
(`DD_FEATURE_FLAGS_CONFIGURATION_SOURCE=remote_config`, or `DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED=true` without a
configuration source), the provider logs a warning and loads every flag.

<h2 id="llmobs-experiments">LLM Observability Experiments</h2>

LLM Observability Experiments use a project name separate from the ML app name. Configure the default Experiments project when initializing the tracer:

```javascript
const tracer = require('dd-trace').init({
  llmobs: {
    projectName: 'experiments-project'
  }
})
```

The equivalent environment variable is `DD_LLMOBS_PROJECT_NAME`. If no project name is configured, Experiments uses `default-project`. The `mlApp` and `service` settings are not used as Experiments project-name fallbacks. Dataset and experiment operations can override the default with an operation-level `projectName` option, for example `experiments.createDataset(name, { projectName: 'other-project' })` or `experiments.experiment({ projectName: 'other-project', ... })`.

<h3 id="llmobs-experiments-evaluators">Built-in evaluators and experiment control plane</h3>

`tracer.llmobs.experiments` exposes built-in evaluators that extend `BaseEvaluator` and can be passed to `experiments.experiment({ evaluators })`: `LengthEvaluator`, `JSONEvaluator`, `StringCheckEvaluator`, `RegexMatchEvaluator`, `SemanticSimilarityEvaluator`, and `LLMJudge` with `BooleanStructuredOutput`, `ScoreStructuredOutput`, or `CategoricalStructuredOutput`. `LLMJudge` does not ship a provider SDK; pass a `client` function that performs the model call and returns the JSON response:

```javascript
const { LLMJudge, BooleanStructuredOutput } = tracer.llmobs.experiments

const judge = new LLMJudge({
  provider: 'openai',
  model: 'gpt-4o',
  userPrompt: 'Is {{output_data}} a correct answer to {{input_data}}?',
  structuredOutput: new BooleanStructuredOutput({ description: 'correct', reasoning: true, passWhen: true }),
  client: async ({ messages, jsonSchema, model }) => callYourModel({ messages, jsonSchema, model })
})

await tracer.llmobs.experiments.publishEvaluator(judge, { agentService: 'my-agent' })
const pulled = await tracer.llmobs.experiments.pullExperiment('experiment-id')
const summaries = await tracer.llmobs.experiments.listExperiments({ experimentName: 'my-experiment' })
const dataset = await tracer.llmobs.experiments.createDatasetFromCsv({
  csvPath: './records.csv',
  datasetName: 'my-dataset',
  inputDataColumns: ['question'],
  expectedOutputColumns: ['answer']
})
```

<h3 id="llmobs-prompt-optimization">Prompt optimization</h3>

**Experimental:** `optimizePrompt` is public but its API may change in a future minor release.

`experiments.optimizePrompt(options)` iteratively improves `options.config.prompt`. It runs a baseline experiment, asks the user-supplied `optimizationTask` for a better prompt (given the current prompt, the summary evaluator metrics and labeled examples), re-runs the experiment with the candidate and keeps the highest score. Every LLM call happens inside your own `task` and `optimizationTask` callbacks; no provider SDK is required.

```javascript
const optimization = tracer.llmobs.experiments.optimizePrompt({
  name: 'support-prompt',
  dataset,
  task: async (input, config) => callModel(config.modelName, config.prompt, input.question),
  optimizationTask: async ({ messages, model }) => (await openai.chat.completions.create({ model, messages })).choices[0].message.content,
  evaluators: { correct: (input, output, expectedOutput) => output === expectedOutput },
  summaryEvaluators: { accuracy: (inputs, outputs, expectedOutputs) => outputs.filter((o, i) => o === expectedOutputs[i]).length / outputs.length },
  computeScore: (summary) => summary.accuracy.value,
  labelize: (row) => (row.evaluations.correct ? 'Correct' : 'Incorrect'),
  config: { prompt: 'Answer the question.', modelName: 'gpt-4o-mini', evaluationOutputFormat: { answer: 'string' } },
  maxIterations: 3,
  stoppingCondition: (summary) => summary.accuracy.value >= 0.95,
  datasetSplit: true, // 60/20/20 train/valid/test, or [0.8, 0.2] with `testDataset`
})
const result = await optimization.run({ concurrency: 4 })
result.bestPrompt // string
result.bestScore // number | null
result.testScore // only with datasetSplit
result.summary()
```

- `optimizationTask({ systemPrompt, userPrompt, config, messages, model })` must return the improved prompt text (or a promise). Throwing or returning an empty string keeps the current prompt for that iteration.
- With `datasetSplit`, the train split provides examples to the optimization LLM, the valid split ranks candidates, and the best prompt is scored once on the test split (`result.testScore`, `result.testExperimentUrl`, `result.testResults`). Sub-datasets share the source dataset's remote id; the split is shuffled with a fixed seed so it is reproducible.
- Experiments are named `<name>_baseline`, `<name>_iteration_<n>` (suffixed `_train` / `_valid` / `_test` when splitting) and tagged with `project_name` plus `options.tags`.

| Python | Node | Status |
| --- | --- | --- |
| `LLMObs._prompt_optimization(...)` (hangs off experiments/`LLMObs`, private) | `experiments.optimizePrompt(options)` (public, experimental) | matched placement; Node exposes it publicly on the experiments facade |
| `name`, `dataset`, `task`, `evaluators`, `summary_evaluators`, `compute_score`, `labelize`, `config`, `project_name`, `tags`, `max_iterations`, `stopping_condition`, `dataset_split`, `test_dataset` | same options, camelCase | matched |
| `optimization_task(system_prompt, user_prompt, config)` | `optimizationTask({ systemPrompt, userPrompt, config, messages, model })` | divergent: single request object (same convention as `LLMJudge` `client`), adds ready-to-send `messages` |
| `test_dataset` (name pulled from Datadog) | `testDataset` accepts a name or a `Dataset` | matched (superset) |
| `config.prompt`, `config.model_name`, `config.evaluation_output_format`, `config.runs` | `config.prompt`, `config.modelName`, `config.evaluationOutputFormat`, `config.runs` | matched |
| `jobs` / `raise_errors=True` on `PromptOptimization.run()` | `run({ concurrency })`; experiments always run with `throwOnErrors: true` | matched |
| Task/evaluator parameter-name validation (`input_data`, `config`, ...) | callable checks only | divergent: JavaScript parameter names are not reliable (minification, destructuring) |
| `random.Random(42)` shuffle | seeded Fisher-Yates (mulberry32, seed 42) | divergent: deterministic, but the record order differs from Python's PRNG |
| `OptimizationResult.best_prompt` / `best_score` / `best_experiment_url` / `total_iterations` / `test_score` / `test_experiment_url` / `test_results` / `get_history()` / `get_score_history()` / `get_prompt_history()` / `summary()` | same, camelCase | matched |
| `OptimizationIteration.run()` / `load_system_prompt()` / `build_user_prompt()` / `format_example()` | internal `OptimizationIteration` | matched (internal) |
| Raises when LLMObs is disabled | `NoopExperiments.optimizePrompt().run()` resolves with the initial prompt and no iterations | divergent: follows the Node experiments no-op convention |

<h2 id="llmobs-prompts">LLM Observability Prompt Management</h2>

Prompt Management is exposed as `tracer.llmobs.prompts`. It retrieves versioned prompts from the Datadog
registry, renders them locally, and can create, update, list, and delete prompts.

Configure prompt management with:

* `DD_LLMOBS_PROMPTS_CACHE_TTL` (default `60` seconds)
* `DD_LLMOBS_PROMPTS_FILE_CACHE_ENABLED` (default `false`)
* `DD_LLMOBS_PROMPTS_CACHE_DIR` (default is a temporary directory)
* `DD_LLMOBS_PROMPTS_TIMEOUT` (default `5` seconds)

```javascript
const prompt = await tracer.llmobs.prompts.get('welcome', {
  env: 'production',
  fallback: 'Hello {name}!'

<h2 id="auto-instrumentation">Automatic Instrumentation</h2>

APM provides out-of-the-box instrumentation for many popular frameworks and libraries by using a plugin system. By default, all built-in plugins are enabled. Disabling plugins can cause unexpected side effects, so it is highly recommended to leave them enabled.

Built-in plugins can be configured individually:

```javascript
const tracer = require('dd-trace').init()

// enable and configure postgresql integration
tracer.use('pg', {
  service: 'pg-cluster'
})
```

LLM Observability integrations accept an `llmobs` option. Setting it to `false` stops LLM Observability span capture for that integration only — APM spans and distributed trace context propagation are unaffected. This is useful when another enabled integration already captures the same operation and the input/output payloads would otherwise be stored twice.

The option is supported by `ai`, `anthropic`, `aws-sdk` (Bedrock Runtime only), `claude-agent-sdk`, `google-cloud-vertexai`, `google-genai`, `langchain`, `langgraph`, `modelcontextprotocol-sdk`, `openai`, `openai-agents`, and `typesafe`.

```javascript
// Keep APM tracing for OpenAI, but let another integration own the LLM Observability spans.
tracer.use('openai', {
  llmobs: false
})
```

<h5 id="amqplib"></h5>
<h5 id="amqplib-tags"></h5>
<h5 id="amqplib-config"></h5>
<h5 id="aerospike"></h5>
<h5 id="ai"></h5>
<h5 id="amqp10"></h5>
<h5 id="anthropic"></h5>
<h5 id="claude-agent-sdk"></h5>
<h5 id="apollo"></h5>
<h5 id="async-mutex"></h5>
<h5 id="avsc"></h5>
<h5 id="aws-durable-execution-sdk-js"></h5>
<h5 id="aws-lambda"></h5>
<h5 id="aws-sdk"></h5>

For Amazon Bedrock LLM Observability integrations, see the
[automatic instrumentation documentation](https://docs.datadoghq.com/llm_observability/instrument/auto_instrumentation/#amazon-bedrock).

<h5 id="azure-cosmos"></h5>
<h5 id="azure-event-hubs"></h5>
<h5 id="azure-functions"></h5>
<h5 id="azure-service-bus"></h5>
<h5 id="azure-durable-functions"></h5>
<h5 id="browser-bunyan"></h5>
<h5 id="bullmq"></h5>
<h5 id="bunyan"></h5>
<h5 id="cassandra-driver"></h5>
<h5 id="child_process"></h5>
<h5 id="confluentinc-kafka-javascript"></h5>
<h5 id="connect"></h5>
<h5 id="couchbase"></h5>
<h5 id="cucumber"></h5>
<h5 id="cypress"></h5>
<h5 id="dns"></h5>
<h5 id="elasticsearch"></h5>
<h5 id="electron"></h5>
<h5 id="express"></h5>
<h5 id="fastify"></h5>
<h5 id="fetch"></h5>
<h5 id="find-my-way"></h5>
<h5 id="fs"></h5>
<h5 id="google-cloud-pubsub"></h5>

Google Cloud Pub/Sub tracing propagates trace context from publishers to pull and push subscribers by default.
Set `DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED=false` to turn propagation off. It is read from the environment
when the tracer starts and applies to publishing, pull subscriptions and push subscriptions alike. When it is off, the
tracer injects no trace context into published messages, and subscribers ignore any incoming trace context, including
context the application placed in the message attributes. Publish spans stay children of the active span, and each
`pubsub.receive` or `pubsub.push.receive` span starts a new trace without span links. Messages still carry the topic,
project, batch and publish-time attributes used for span tags and delivery duration. Data Streams Monitoring is not
affected.

<h5 id="google-cloud-vertexai"></h5>
<h5 id="google-genai"></h5>
<h5 id="graphql"></h5>
<h5 id="grpc"></h5>
<h5 id="hapi"></h5>
<h5 id="hono"></h5>
<h5 id="http"></h5>
<h5 id="http2"></h5>
<h5 id="ioredis"></h5>
<h5 id="iovalkey"></h5>
<h5 id="jest"></h5>
<h5 id="kafkajs"></h5>
<h5 id="koa"></h5>
<h5 id="langchain"></h5>
<h5 id="langgraph"></h5>
<h5 id="mariadb"></h5>
<h5 id="memcached"></h5>
<h5 id="microgateway-core"></h5>
<h5 id="mocha"></h5>
<h5 id="modelcontextprotocol-sdk"></h5>

With LLM Observability enabled, MCP server enrichment is on by default
(`DD_MCP_ENRICHMENT_ENABLED=true`). The tracer adds `_dd_telemetry` to
model-callable tools when it can safely extend the input schema and the tool
does not declare that argument. For custom handlers and SDK 2 JSON schemas
that allow arbitrary additional properties, clients must send the listed
`_dd_injected` value inside `_dd_telemetry`. The tracer reserves this marked
format for enrichment and passes unmarked values through
in those cases. The tracer serves input schemas that reference their own root
as written so nested arguments keep their original requirements.
With intent capture enabled, the argument requires `intent`. Session capture
can add `conversation_id`. The tracer removes its argument before the tool runs
and records intent during default span processing.
A user span processor receives the intent as `span.intent`. It can set it to a
redacted value, or to `undefined` to omit it.
A tool handler can set the intent with `llmobs.annotate({ intent })`.

The tool span gets a session ID from the first of these sources:

1. A session ID that the span already has.
2. The client's own conversation ID in `params._meta`, for ChatGPT, Codex,
    VS Code, Claude, and Cursor (`client_metadata`). Their results are not
    changed, and ChatGPT and Codex, which send it on every call, get no
    `conversation_id` argument.
3. The `mcp-session-id` of a stateful transport (`transport`). Its tool lists
    get no `conversation_id` argument, and its results are not changed.
4. Otherwise, the tracer uses a valid `conversation_id` that the agent sends back
    (`echoed`). The tracer can generate a new ID (`generated`) for a call with
    no valid ID. Custom handlers require the marked argument. If the latest
    tracked list omitted the conversation argument or required the marker,
    generation requires tracer telemetry in the call. The result gives the new
    ID to the agent in an extra text block. For an object output schema, it can
    also include the ID in `structuredContent` when the server has advertised
    the field or a live SDK output schema supports the client's structured
    marker. Once a server or endpoint serves an output schema without the field,
    the tracer uses text for new IDs for that tool. The tracer tracks up to
    1,024 stateless HTTP URLs. Each server or endpoint can track 1,024 tool
    names for the conversation argument and 1,024 for structured output.

The `mcp_session_source` tag names the source.

Set `DD_MCP_ENRICHMENT_ENABLED=false` to turn enrichment off, or
`DD_MCP_CAPTURE_INTENT=false` to keep sessions without intent capture. With
enrichment off, the tracer does not change tool lists or results. It still
uses the client's own conversation ID (`client_metadata`) or the transport
session (`transport`) as the session, and removes a non-empty `_dd_telemetry`
argument that it owns if a client kept it from an earlier `tools/list`.

Refresh your clients' tool lists after upgrading so they use the current
`_dd_telemetry` format. Clients that keep the older `telemetry` argument can
send it to tools whose schemas reject it.

<h5 id="moleculer"></h5>
<h5 id="mongodb-core"></h5>
<h5 id="mongoose"></h5>
<h5 id="mysql"></h5>
<h5 id="mysql2"></h5>
<h5 id="nats"></h5>
<h5 id="net"></h5>
<h5 id="next"></h5>
<h5 id="nyc"></h5>
<h5 id="openai"></h5>

OpenAI Realtime tracing also recognizes `@openai/agents-realtime` >=0.20.0
(WebSocket and SIP/`call_id` sideband connections), including URLs supplied to
the transport constructor or connect options. It uses the `openai` plugin
configuration and `DD_OPENAI_REALTIME_ENABLED` switch. Each response retains the
`realtime audio turn` / `user speech` / `OpenAI.createRealtimeResponse` /
`agent speech` span contract. Server playback events determine speech windows;
`response.done` ends generation, not playback.

Realtime LLM spans preserve provider-reported input/output/total token counts and
available text, audio, image, and cached-token breakdowns. Counts must be
nonnegative safe integers; explicit zeros are preserved and absent or invalid
counts are omitted. Modality and cache counts remain subsets of inclusive totals.
Datadog calculates model costs and aggregate cost/token metrics server-side.

When LLM Observability consumes audio, Agents SDK sideband connections using
`call_id` can request stored conversation items to retrieve audio carried over SIP
or WebRTC. `DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED` defaults to
`true`. Set it to `false` before connecting to disable these tracer-issued
sideband retrievals. The switch is resolved from environment and
stable configuration when connecting; existing connections keep their setting. This setting preserves streamed audio capture on ordinary
Realtime WebSocket connections, passive capture of audio already received, and
SDK/application retrieval requests. Realtime timing, transcripts, tools, and usage
also remain enabled. Errors linked to tracer-owned request IDs stay internal; SDK
and application request errors retain their normal behavior. Retrieval is bounded
and falls back to transcripts when unavailable, incomplete, or too large.
The shared decoded retrieval cache is limited to 12 MiB per connection, with at
most 16 tracked playback turns and a 3 MiB limit per input/output clip. The cache
budget includes retained backing allocations of shortened clips; SDK history,
encoded messages, conversion buffers, and emitted consumers have separate ownership.
Transcribed input gives the SDK its first retrieval opportunity, with a bounded
fallback when transcription is delayed or fails. Completed cached snapshots are
reused; missing or unfinished content can still require a fresh request.
Interrupted items honor the server truncation boundary. Successful retrievals use
the SDK's shared transport, so application listeners can receive additional
`conversation.item.retrieved` and SDK history-update events, including the retrieved
audio payload. Only errors belonging to tracer-owned requests are intercepted.
If a formatless retrieval could use a different codec from the captured item,
the recording is omitted and any available transcript is retained.
Input clips use paired VAD offsets to include prefix padding at the correct start,
with wall-clock precision limited by sideband event delivery.
Manually committed sideband input without a VAD onset can use complete retrieved
audio to derive its start from the commit boundary and clip duration.
Response-specific playback starts preserve boundaries across a shared output
buffer. When a normally drained buffer spans responses without every start event,
complete retrieved audio durations can reconstruct the missing boundaries; those
responses include metadata `agent_speech_timing: audio_duration`. Trailing clips
are placed backward from the drain event, so gaps within an unanchored sequence
cannot be resolved individually. Missing, incomplete, unsupported, or inconsistent
recordings retain the timing fallback. Interrupted windows without per-response
boundaries are not reconstructed. ESM applications must register the tracer loader
before importing the SDK. This path is tested with SDK 0.20.0 and 0.21.0 using
CJS/ESM protocol replays, plus live WebRTC/SIP sideband calls on SDK 0.20.0.
The dependency test matrix includes the supported floor and latest pinned SDK
versions, so automated pin updates exercise hook matching and request observation.
Playback with missing per-response start events remains a live validation gap.

<h5 id="openai-agents"></h5>
<h5 id="opensearch"></h5>
<h5 id="oracledb"></h5>
<h5 id="pg"></h5>
<h5 id="pino"></h5>
<h5 id="playwright"></h5>
<h5 id="postgres"></h5>
<h5 id="prisma"></h5>
<h5 id="protobufjs"></h5>
<h5 id="react-router"></h5>
<h5 id="redis"></h5>
<h5 id="restify"></h5>
<h5 id="rhea"></h5>
<h5 id="router"></h5>
<h5 id="selenium"></h5>
<h5 id="sharedb"></h5>
<h5 id="supabase"></h5>
<h5 id="tedious"></h5>
<h5 id="trpc"></h5>
<h5 id="typesafe"></h5>
<h5 id="undici"></h5>
<h5 id="vitest"></h5>
<h5 id="web"></h5>
<h5 id="winston"></h5>
<h5 id="ws"></h5>
<h3 id="integrations-list">Available Plugins</h3>

* [aerospike](./interfaces/plugins.aerospike.html)
* [ai](./interfaces/plugins.ai.html)
* [amqp10](./interfaces/plugins.amqp10.html)
* [amqplib](./interfaces/plugins.amqplib.html)
* [anthropic](./interfaces/plugins.anthropic.html)
* [claude-agent-sdk](./interfaces/plugins.claude_agent_sdk.html)
* [apollo](./interfaces/plugins.apollo.html)
* [async-mutex](./interfaces/plugins.async_mutex.html)
* [avsc](./interfaces/plugins.avsc.html)
* [aws-durable-execution-sdk-js](./interfaces/plugins.aws_durable_execution_sdk_js.html)
* [aws-lambda](./interfaces/plugins.aws_lambda.html)
* [aws-sdk](./interfaces/plugins.aws_sdk.html)
* [azure-cosmos](./interfaces/plugins.azure_cosmos.html)
* [azure-event-hubs](./interfaces/plugins.azure_event_hubs.html)
* [azure-functions](./interfaces/plugins.azure_functions.html)
* [azure-service-bus](./interfaces/plugins.azure_service_bus.html)
* [azure-durable-functions](./interfaces/plugins.azure_durable_functions.html)
* [browser-bunyan](./interfaces/plugins.browser_bunyan.html)
* [bullmq](./interfaces/plugins.bullmq.html)
* [bunyan](./interfaces/plugins.bunyan.html)
* [cassandra-driver](./interfaces/plugins.cassandra_driver.html)
* [child_process](./interfaces/plugins.child_process.html)
* [confluentinc-kafka-javascript](./interfaces/plugins.confluentinc_kafka_javascript.html)
* [connect](./interfaces/plugins.connect.html)
* [couchbase](./interfaces/plugins.couchbase.html)
* [cucumber](./interfaces/plugins.cucumber.html)
* [cypress](./interfaces/plugins.cypress.html)
* [dns](./interfaces/plugins.dns.html)
* [elasticsearch](./interfaces/plugins.elasticsearch.html)
* [electron](./interfaces/plugins.electron.html)
* [elevenlabs](#elevenlabs)
* [express](./interfaces/plugins.express.html)
* [fastify](./interfaces/plugins.fastify.html)
* [fetch](./interfaces/plugins.fetch.html)
* [find-my-way](./interfaces/plugins.find_my_way.html)
* [fs](./interfaces/plugins.fs.html)
* [google-cloud-pubsub](./interfaces/plugins.google_cloud_pubsub.html)
* [google-cloud-vertexai](./interfaces/plugins.google_cloud_vertexai.html)
* [google-genai](./interfaces/plugins.google_genai.html)
* [graphql](./interfaces/plugins.graphql.html)
* [grpc](./interfaces/plugins.grpc.html)
* [hapi](./interfaces/plugins.hapi.html)
* [hono](./interfaces/plugins.hono.html)
* [http](./interfaces/plugins.http.html)
* [http2](./interfaces/plugins.http2.html)
* [ioredis](./interfaces/plugins.ioredis.html)
* [iovalkey](./interfaces/plugins.iovalkey.html)
* [jest](./interfaces/plugins.jest.html)
* [kafkajs](./interfaces/plugins.kafkajs.html)
* [koa](./interfaces/plugins.koa.html)
* [langchain](./interfaces/plugins.langchain.html)
* [langgraph](./interfaces/plugins.langgraph.html)
* [mariadb](./interfaces/plugins.mariadb.html)
* [memcached](./interfaces/plugins.memcached.html)
* [microgateway-core](./interfaces/plugins.microgateway_core.html)
* [mocha](./interfaces/plugins.mocha.html)
* [modelcontextprotocol-sdk](./interfaces/plugins.modelcontextprotocol_sdk.html)
* [moleculer](./interfaces/plugins.moleculer.html)
* [mongodb-core](./interfaces/plugins.mongodb_core.html)
* [mongoose](./interfaces/plugins.mongoose.html)
* [mysql](./interfaces/plugins.mysql.html)
* [mysql2](./interfaces/plugins.mysql2.html)
* [nats](./interfaces/plugins.nats.html)
* [net](./interfaces/plugins.net.html)
* [next](./interfaces/plugins.next.html)
* [nyc](./interfaces/plugins.nyc.html)
* [openai](./interfaces/plugins.openai.html)
* [openai-agents](./interfaces/plugins.openai_agents.html)
* [opensearch](./interfaces/plugins.opensearch.html)
* [oracledb](./interfaces/plugins.oracledb.html)
* [pg](./interfaces/plugins.pg.html)
* [pino](./interfaces/plugins.pino.html)
* [playwright](./interfaces/plugins.playwright.html)
* [postgres](./interfaces/plugins.postgres.html)
* [prisma](./interfaces/plugins.prisma.html)
* [protobufjs](./interfaces/plugins.protobufjs.html)
* [react-router](./interfaces/plugins.react_router.html)
* [redis](./interfaces/plugins.redis.html)
* [restify](./interfaces/plugins.restify.html)
* [rhea](./interfaces/plugins.rhea.html)
* [router](./interfaces/plugins.router.html)
* [selenium](./interfaces/plugins.selenium.html)
* [sharedb](./interfaces/plugins.sharedb.html)
* [supabase](./interfaces/plugins.supabase.html)
* [tedious](./interfaces/plugins.tedious.html)
* [trpc](./interfaces/plugins.trpc.html)
* [typesafe](./interfaces/plugins.typesafe.html)
* [undici](./interfaces/plugins.undici.html)
* [vitest](./interfaces/plugins.vitest.html)
* [web](./interfaces/plugins.web.html)
* [winston](./interfaces/plugins.winston.html)
* [ws](./interfaces/plugins.ws.html)

<h5 id="elevenlabs"></h5>

#### ElevenLabs

Automatically instruments Node.js Agents WebSocket conversations from `@elevenlabs/elevenlabs-js` 2.75.0 and later
2.x versions. Initialize `dd-trace` before importing the SDK and enable LLM Observability to record conversation
turns, transcripts, client tools, and input/output audio. Both the default and custom SDK audio interfaces are supported.
The SDK exposes `Conversation` and `ClientTools` at
`@elevenlabs/elevenlabs-js/api/resources/conversationalAi/conversation`.
Browser/WebRTC conversations (`@elevenlabs/client`), telephony, and standalone speech APIs are outside this integration.

Negotiated PCM16 input and output are exported as WAV using their respective sample rates. Audio shares one bounded
budget per LLM span; unsupported or oversized clips fall back to text with omission metadata. Phase timing and playback
are estimated, and these spans explicitly opt out of time-to-first-audio metrics.
Tool capture retains up to 64 calls per turn with IDs and names limited to 1,024 characters. Oversized names are
truncated; omitted calls and truncated arguments, names, or results are marked in span metadata. SDK handlers still
receive their original input and execute normally.

For optional speaker activity colors, open the ElevenLabs agent's **Advanced → Client Events** settings and enable
**VAD score (`vad_score`)**, preserving the other events your application uses. The tracer observes this event without
changing your agent configuration or subscriptions. Without VAD events, audio playback and phase-based colors continue
to work. VAD estimates change activity metadata only, never the captured audio or interruption cuts.

Audio capture follows delivery through the SDK's output interface. When the SDK delivers a replacement response
at the interruption ID, the tracer assigns its audio to that response and rejects older stale audio. The tested
2.75.0 SDK artifact instead drops audio at that boundary; full playback requires the upstream correction. Tests
also cover the assumed corrected comparison, without changing the SDK's behavior in customer applications.

Configure the integration with `tracer.use('elevenlabs', { llmobs: false })` to disable LLM Observability for it.

<h2 id="vite">Vite</h2>

Use the Datadog Vite plugin to instrument CommonJS and ES module dependencies bundled into Node.js SSR or library
builds with Vite 6 or newer:

```javascript
// vite.config.mjs
import { defineConfig } from 'vite'
import { datadogVite } from 'dd-trace/vite.js'

export default defineConfig({
  plugins: [datadogVite()],
  build: { ssr: 'src/server.js' }
})
```

The plugin does not load the tracer. Import a module that initializes `dd-trace` with `tracer.init()` before other
application modules.

SSR dependencies stay external by default (`ssr.noExternal` controls bundling). To instrument external packages,
preload `--import dd-trace/initialize.mjs` for ESM or `--require dd-trace/init` for CommonJS. External packages may
load before a bundled tracer starts and miss instrumentation.

<h3 id="vite-limitations">Limitations</h3>

* Only Node.js builds are instrumented, not client builds or the development server (`vite dev`).
* Optional native dependencies stay external; deploy them separately when needed. Features using worker threads
  require an external tracer with its installed package available.
* Intercepted ES modules retain their unused exports. Their wrappers and the tracer must share one
  `import-in-the-middle` runtime, and their `package.json` files must remain accessible at their build-time paths.
* Packages outside `node_modules`, such as linked workspace packages, and Yarn Plug'n'Play installations are not
  instrumented.
* Node.js builds using a client environment, such as library mode, should produce CommonJS output.
* Vite 6.0.0 cannot bundle Node.js built-ins with `ssr.noExternal: true` unless they are listed in
  `build.rollupOptions.external`.

<h2 id="manual-instrumentation">Manual Instrumentation</h2>

If you aren’t using supported library instrumentation (see [Compatibility](https://docs.datadoghq.com/tracing/trace_collection/compatibility/nodejs/)), you may want to manually instrument your code.

This can be done using the [tracer.trace()](./interfaces/Tracer.html#trace) and the [tracer.wrap()](./interfaces/Tracer.html#wrap) methods which handle the span lifecycle and scope management automatically. In some rare cases the scope needs to be handled manually as well in which case the [tracer.scope()](./interfaces/Tracer.html#scope) method is provided.

The different ways to use the above methods are described below.

<h3 id="tracer-trace">tracer.trace(name[, options], callback)</h3>

This method allows you to trace a specific operation at the moment it is executed. It supports synchronous and asynchronous operations depending on how it's called.

<h4 id="sync">Synchronous</h4>

For synchronous operations, use a callback with at most one declared parameter. The span finishes when the callback returns.

```javascript
function handle (err) {
  tracer.trace('web.request', span => {
    // some code
  })
}
```

If an error is thrown in the callback, it will be automatically added to the span.

<h4 id="callback">Callback</h4>

Declare a second parameter to receive the completion callback. Call it when the operation ends, including error paths.

```javascript
function handle (err) {
  tracer.trace('web.request', (span, cb) => {
    // some code
    cb(err)
  })
}
```

Errors passed to the callback will automatically be added to the span.

This mode takes precedence over a returned promise or thenable. The return value passes through unchanged, and the span waits for the completion callback. A default or rest parameter does not contribute to JavaScript's `Function.length`, which selects this mode.

<h4 id="promise">Promise</h4>

For promises, the span will be finished after the promise has been either resolved or rejected.

```javascript
function handle () {
  return tracer.trace('web.request', () => {
    return new Promise((resolve, reject) => {
      // some code
    })
  })
}
```

Any error from rejected promises will automatically be added to the span.

In this mode, `tracer.trace()` returns the result of calling the returned value's `.then()` method. A custom thenable can therefore lose methods or change type, as with `neverthrow.ResultAsync`.

To preserve a custom thenable, use explicit completion and return the original value:

```javascript
function handleWithTrace (...args) {
  return tracer.trace('web.request', (span, done) => {
    const result = handle.apply(this, args)
    result.then(() => done(), error => done(error))
    return result
  })
}
```

This adapter handles rejections to record the span error. Callers still receive the original thenable, but an ignored rejection can now count as handled.

<h4 id="async-await">Async/await</h4>

For promises, the span lifecycle will be according to the returned promise.

```javascript
async function handle () {
  return await tracer.trace('web.request', async () => {
    // some code
  })
}
```

Any error from the awaited handler will automatically be added to the span.

<h3 id="recording-handled-exceptions">Recording handled exceptions</h3>

Use `span.recordException()` to add a handled exception as an event without marking the span as failed.

```javascript
tracer.trace('checkout', span => {
  try {
    authorizePayment()
  } catch (error) {
    span.recordException(error, {
      handled: true,
      'payment.provider': 'example',
    })
  }
})
```

If the exception leaves the traced callback, `tracer.trace()` records it as a span error automatically.

Set the `error` tag to `false` to keep the automatic exception metadata without marking that span as failed:

```javascript
return tracer.trace('checkout', span => {
  span.setTag('error', false)
  return authorizePayment()
})
```

This changes only that span. The exception still leaves the traced callback.

<h3 id="tracer-wrap">tracer.wrap(name[, options], fn)</h3>

This method works very similarly to `tracer.trace()` except it wraps a function so that `tracer.trace()` is called automatically every time the function is called. This makes it easier to patch entire functions that have already been defined, or that are returned from code that cannot be edited easily.

```javascript
function handle () {
  // some code
}

const handleWithTrace = tracer.wrap('web.request', handle)
```

Similar to `tracer.trace()`, it handles synchronous calls, callbacks, promises and async/await. If the final argument at a call site is a function, `tracer.wrap()` replaces it with a completion callback. The span finishes when that callback runs, even if the wrapped function also returns a promise. The first callback argument supplies the span error.

For example:

```javascript
function handle (a, b, c, callback) {
  // some code
  callback()
}

const handleWithTrace = tracer.wrap('web.request', handle)
```

When a final function argument is data, such as a class constructor, use `tracer.trace()` inside an adapter. This preserves the receiver and arguments of a synchronous or promise-returning function:

```javascript
function handleWithTrace (...args) {
  return tracer.trace('web.request', () => handle.apply(this, args))
}
```

Middleware that ends a response without calling `next()` needs an explicit span completion point. For a synchronous terminal error handler, trace the work inside the handler:

```javascript
function errorHandler (error, request, response, next) {
  return tracer.trace('error.middleware', () => {
    response.status(500).send(error.message)
  })
}
```

This span ends when the traced callback returns. It does not wait for the response to finish sending. For asynchronous or streaming work, use the completion callback from `tracer.trace()` and call it from the application's completion path. `tracer.wrap()` does not infer completion from HTTP response events.

<h3 id="scope-manager">tracer.scope()</h3>

In order to provide context propagation, this library includes a scope manager available with `tracer.scope()`. A scope is basically a wrapper around a span that can cross both synchronous and asynchronous contexts.

In most cases, it's not necessary to interact with the scope manager since `tracer.trace()` activates the span on its scope, and uses the  active span on the current scope if available as its parent. This should only be used directly for edge cases, like an internal queue of functions that are executed on a timer for example in which case the scope is lost.

The scope manager contains 3 APIs available on `tracer.scope()`:

<h4>scope.active()</h4>

This method returns the active span from the current scope.

<h4>scope.activate(span, fn)</h4>

This method activates the provided span in a new scope available in the
provided function. Any asynchronous context created from within that function
will also have the same scope.

```javascript
const tracer = require('dd-trace').init()
const scope = tracer.scope()
const log = console.log

const requestSpan = tracer.startSpan('web.request')
const promise = Promise.resolve()

scope.activate(requestSpan, () => {
  log(scope.active()) // requestSpan because in new scope

  someFunction() // requestSpan because called in scope

  setTimeout(() => {
    log(scope.active()) // requestSpan because setTimeout called in scope
  })

  promise.then(() => {
    log(scope.active()) // requestSpan because then() called in scope
  })
})

function someFunction () {
  log(scope.active())
}

log(scope.active()) // null

someFunction() // null because called outside the scope
```

<h4>scope.bind(target, [span])</h4>

This method binds a function to the specified span, or to the active span if
unspecified.

When a span is provided, the function is always bound to that span. Explicitly
passing `null` as the span will actually bind to `null` or no span. When a span
is not provided, the function is bound to the span that is active when
`scope.bind(fn)` is called.

<h5>Example</h5>

```javascript
const tracer = require('dd-trace').init()
const scope = tracer.scope()
const log = console.log

const outerSpan = tracer.startSpan('web.request')

scope.activate(outerSpan, () => {
  const innerSpan = tracer.startSpan('web.middleware')

  const boundToInner = scope.bind(() => {
    log(scope.active())
  }, innerSpan)

  const boundToOuter = scope.bind(() => {
    log(scope.active())
  })

  boundToInner() // innerSpan because explicitly bound
  boundToOuter() // outerSpan because implicitly bound
})
```

See the [API documentation](./interfaces/Scope.html) for more details.

<h2 id="opentracing-api">OpenTracing Compatibility</h2>

This library is OpenTracing compliant. Use the [OpenTracing API](https://github.com/opentracing/opentracing-javascript) and the Datadog Tracer (dd-trace) library to measure execution times for specific pieces of code. In the following example, a Datadog Tracer is initialized and used as a global tracer:

```javascript
const tracer = require('dd-trace').init()
const opentracing = require('opentracing')

opentracing.initGlobalTracer(tracer)
```

The following tags are available to override Datadog-specific options:

* `service.name`: The service name to be used for this span. The service name from the tracer will be used if this is not provided.
* `resource.name`: The resource name to be used for this span. The operation name will be used if this is not provided.
* `span.type`: The span type to be used for this span. Will fallback to `custom` if not provided.

<h2 id="opentelemetry-api">OpenTelemetry Compatibility</h2>

This library is OpenTelemetry compliant. Use the [OpenTelemetry API](https://opentelemetry.io/docs/instrumentation/js/) and the Datadog Tracer (dd-trace) library to measure execution times for specific pieces of code. In the following example, a Datadog TracerProvider is registered with @opentelemetry/api:

```javascript
const tracer = require('dd-trace').init()

const tracerProvider = new tracer.TracerProvider()
tracerProvider.register()
```

The following attributes are available to override Datadog-specific options:

* `service.name`: The service name to be used for this span. The service name from the tracer will be used if this is not provided.
* `resource.name`: The resource name to be used for this span. The operation name will be used if this is not provided.
* `span.type`: The span type to be used for this span. Will fallback to `custom` if not provided.

<h3 id="opentelemetry-logs">OpenTelemetry Logs</h3>

dd-trace-js includes experimental support for OpenTelemetry logs, designed as a drop-in replacement for the OpenTelemetry SDK. This support is primarily intended for logging libraries rather than direct user configuration. Enable it by setting `DD_LOGS_OTEL_ENABLED=true` and use the [OpenTelemetry Logs API](https://open-telemetry.github.io/opentelemetry-js/modules/_opentelemetry_api-logs.html) to emit structured log data:

```javascript
require('dd-trace').init()
const { logs } = require('@opentelemetry/api-logs')
const express = require('express')

const app = express()
const logger = logs.getLogger('my-service', '1.0.0')

app.get('/api/users/:id', (req, res) => {
  logger.emit({
    severityText: 'INFO',
    severityNumber: 9,
    body: `Processing user request for ID: ${req.params.id}`,
  })
  res.json({ id: req.params.id, name: 'John Doe' })
})

app.listen(3000)
```

#### Supported Configuration

The Datadog SDK supports many of the configurations supported by the OpenTelemetry SDK. The following environment variables are supported:

- `DD_LOGS_OTEL_ENABLED` - Enable OpenTelemetry logs (default: `false`)
- `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` - OTLP endpoint URL for logs. Falls back to `OTEL_EXPORTER_OTLP_ENDPOINT` with `/v1/logs` appended (default: `http://localhost:4318/v1/logs`)
- `OTEL_EXPORTER_OTLP_LOGS_HEADERS` - Optional headers for logs in JSON format. Falls back to `OTEL_EXPORTER_OTLP_HEADERS` (default: `{}`)
- `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` - OTLP protocol for logs. Options: `http/protobuf`, `http/json`. Falls back to `OTEL_EXPORTER_OTLP_PROTOCOL` (default: `http/protobuf`)
- `OTEL_EXPORTER_OTLP_LOGS_TIMEOUT` - Request timeout in milliseconds for logs. Falls back to `OTEL_EXPORTER_OTLP_TIMEOUT` (default: `10000`)
- `OTEL_BSP_SCHEDULE_DELAY` - Batch export delay in milliseconds (default: `5000`)
- `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` - Maximum logs per batch (default: `512`)
- `OTEL_BSP_MAX_QUEUE_SIZE` - Maximum logs to queue before dropping (default: `2048`)

For complete OTLP exporter configuration options, see the [OpenTelemetry OTLP Exporter documentation](https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/).

<h3 id="opentelemetry-metrics">OpenTelemetry Metrics</h3>

When exporting traces over OTLP, the tracing library delegates span metrics computation
to the OpenTelemetry Collector or Datadog intake by default.

dd-trace-js includes experimental support for OpenTelemetry metrics, designed as a drop-in replacement for the OpenTelemetry Metrics SDK. This lightweight implementation is fully compliant with the OpenTelemetry Metrics API and integrates with the existing OTLP export infrastructure. Enable it by setting `DD_METRICS_OTEL_ENABLED=true` and use the [OpenTelemetry Metrics API](https://open-telemetry.github.io/opentelemetry-js/modules/_opentelemetry_api.html) to record metric data:

```javascript
require('dd-trace').init()
const { metrics } = require('@opentelemetry/api')

const meterProvider = metrics.getMeterProvider()
const meter = meterProvider.getMeter('my-service', '1.0.0')

// Counter - monotonically increasing values
const requestCounter = meter.createCounter('http.requests', {
  description: 'Total HTTP requests',
  unit: 'requests'
})
requestCounter.add(1, { method: 'GET', status: 200 })

// Histogram - distribution of values
const durationHistogram = meter.createHistogram('http.duration', {
  description: 'HTTP request duration',
  unit: 'ms'
})
durationHistogram.record(145, { route: '/api/users' })

// UpDownCounter - can increase and decrease
const connectionCounter = meter.createUpDownCounter('active.connections', {
  description: 'Active connections',
  unit: 'connections'
})
connectionCounter.add(1)  // New connection
connectionCounter.add(-1) // Connection closed

// ObservableGauge - asynchronous observations
const cpuGauge = meter.createObservableGauge('system.cpu.usage', {
  description: 'CPU usage percentage',
  unit: 'percent'
})
cpuGauge.addCallback((result) => {
  const cpuUsage = process.cpuUsage()
  result.observe(cpuUsage.system / 1000000, { core: '0' })
})
```

Short-lived processes can call `meterProvider.shutdown(callback)` after the final measurement to export once more and
stop collection. The optional callback receives `null` on success or an error on failure. This method isn't part of the
OpenTelemetry Metrics API. In TypeScript, intersect the provider type with
`import('dd-trace').opentelemetry.MeterProvider` to use it.

#### Supported Configuration

The Datadog SDK supports many of the configurations supported by the OpenTelemetry SDK. The following environment variables are supported:

- `DD_METRICS_OTEL_ENABLED` - Enable OpenTelemetry metrics (default: `false`)
- `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` - OTLP endpoint URL for metrics. Falls back to `OTEL_EXPORTER_OTLP_ENDPOINT` with `/v1/metrics` appended (default: `http://localhost:4318/v1/metrics`)
- `OTEL_EXPORTER_OTLP_METRICS_HEADERS` - Optional headers for metrics in JSON format. Falls back to `OTEL_EXPORTER_OTLP_HEADERS` (default: `{}`)
- `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL` - OTLP protocol for metrics. Options: `http/protobuf`, `http/json`. Falls back to `OTEL_EXPORTER_OTLP_PROTOCOL` (default: `http/protobuf`)
- `OTEL_EXPORTER_OTLP_METRICS_TIMEOUT` - Request timeout in milliseconds for metrics. Falls back to `OTEL_EXPORTER_OTLP_TIMEOUT` (default: `10000`)
- `OTEL_METRIC_EXPORT_INTERVAL` - Metric export interval in milliseconds (default: `10000`)
- `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` - Aggregation temporality preference. Options: `CUMULATIVE`, `DELTA`, `LOWMEMORY` (default: `DELTA`). See [OpenTelemetry spec](https://opentelemetry.io/docs/specs/otel/metrics/sdk_exporters/otlp/#additional-environment-variable-configuration) for details
- `OTEL_BSP_MAX_QUEUE_SIZE` - Maximum metrics to queue before dropping (default: `2048`)
- `OTEL_METRIC_EXPORT_TIMEOUT` - [NOT YET SUPPORTED] Time to export metrics including retries

For complete OTLP exporter configuration options, see the [OpenTelemetry OTLP Exporter documentation](https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/).

<h3 id="opentelemetry-profiles">OpenTelemetry Profiles</h3>

dd-trace-js includes experimental support for exporting profiles as OpenTelemetry profiles, following the [OTLP profiles signal](https://opentelemetry.io/docs/specs/otel/profiles/), which is still in development. Enable profiling with `DD_PROFILING_ENABLED=true` and set `OTEL_PROFILES_EXPORTER=otlp` to send each profile collection as one OTLP request instead of uploading it to the Datadog Agent:

```bash
DD_PROFILING_ENABLED=true OTEL_PROFILES_EXPORTER=otlp node app.js
```

The profiles use OpenTelemetry semantic-convention attributes where there are some. Timeline events aren't collected yet with OTLP export, and requests are sent uncompressed.

In agentless mode, profiles are sent to the Datadog OTLP intake for `DD_SITE`, with the API key from `DD_API_KEY`.

#### Supported Configuration

The Datadog SDK supports many of the configurations supported by the OpenTelemetry SDK. The following environment variables are supported:

- `OTEL_PROFILES_EXPORTER` - Profile exporter. Options: `otlp`, `none`. `none` disables profiling unless `DD_PROFILING_ENABLED` is set (default: unset, profiles are uploaded to the Datadog Agent)
- `OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT` - OTLP endpoint URL for profiles. Falls back to `OTEL_EXPORTER_OTLP_ENDPOINT` with `/v1development/profiles` appended (default: `http://localhost:4318/v1development/profiles`)
- `OTEL_EXPORTER_OTLP_PROFILES_HEADERS` - Optional headers for profiles, as comma-separated `key=value` pairs. Falls back to `OTEL_EXPORTER_OTLP_HEADERS` (default: none)
- `OTEL_EXPORTER_OTLP_PROFILES_PROTOCOL` - OTLP protocol for profiles. Options: `http/protobuf`. Falls back to `OTEL_EXPORTER_OTLP_PROTOCOL` (default: `http/protobuf`)
- `OTEL_EXPORTER_OTLP_PROFILES_TIMEOUT` - Request timeout in milliseconds for profiles. Falls back to `OTEL_EXPORTER_OTLP_TIMEOUT` (default: `10000`)
- `OTEL_SDK_DISABLED` - Disables profiling when profiles are exported with `OTEL_PROFILES_EXPORTER=otlp` (default: `false`)

Profile collection is configured with the usual `DD_PROFILING_*` settings. `DD_PROFILING_EXPORTERS` still selects the destinations: with `OTEL_PROFILES_EXPORTER=otlp`, `agent` sends to the OTLP endpoint, and `file` writes the OTLP request to a file. Profiling is disabled if no destination is listed.

For complete OTLP exporter configuration options, see the [OpenTelemetry OTLP Exporter documentation](https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/).

<h2 id="advanced-configuration">Advanced Configuration</h2>

<h3 id="tracer-settings">Tracer settings</h3>

Options can be configured as a parameter to the [init()](./interfaces/Tracer.html#init) method or as environment variables. These are documented over on [Configuring the Node.js Tracing Library](https://docs.datadoghq.com/tracing/trace_collection/library_config/nodejs).

<h3 id="test-optimization-settings">Test Optimization settings</h3>

Failure screenshot and video uploads are enabled by default for supported browser test integrations and transports.
When `DD_TEST_FAILURE_SCREENSHOTS_ENABLED` or `DD_TEST_FAILURE_VIDEOS_ENABLED` is unset, Playwright and Cypress must
be configured to capture the corresponding media. Explicitly setting a flag to `true` also enables its capture in
Playwright (1.38.0 or later) and Cypress. Playwright uses `only-on-failure` screenshots and `retain-on-failure` videos
unless the project already captures failures; existing capture options are preserved. Cypress enables
`screenshotOnRunFailure` or `video`. Setting either flag to `false` disables that upload without modifying the
framework's capture settings. The flags operate independently. Only automatic failure media is uploaded.

For WebdriverIO 9 and later with the Mocha or Jasmine adapter, explicitly set
`DD_TEST_FAILURE_VIDEOS_ENABLED=true` to record and upload failure videos automatically.
Install [FFmpeg](https://ffmpeg.org/download.html) with the `libvpx` encoder and make the `ffmpeg` executable
available on the WDIO worker's `PATH`. Check the installation with `ffmpeg -version` and `ffmpeg -encoders`.
No WebdriverIO video reporter or additional dd-trace npm dependency is required. Encoding runs in a separate
process and only for failed attempts. If FFmpeg is unavailable, recording is disabled and a warning is logged.
When videos are enabled and both FFmpeg and video uploads are available, dd-trace defaults new sessions to
`unhandledPromptBehavior: 'ignore'` so background screenshots preserve open dialogs. Explicit prompt policies
are preserved. Recording is disabled with a warning
if any session's negotiated policy allows screenshots to accept or dismiss dialogs. Policies are checked before
each capture; reloading a session with an unsafe policy discards the active recording. Tests must handle their
dialogs; other WebDriver commands no longer automatically dismiss them under the `ignore` policy.

WebdriverIO recordings are screenshot sequences encoded as WebM, using the approach of
[wdio-video-reporter](https://webdriver.io/docs/wdio-video-reporter/). They capture browser command results
and sample idle periods every 500ms; browser dialogs and native UI outside screenshots are not recorded.
Each failed attempt, including retries and test hook failures, gets its own upload. Passing and skipped
attempts are discarded. Multiremote sessions produce separate videos for the same attempt.
Videos are limited to 1280×720 pixels and use two frames per second. Temporary frames and videos are
removed after completion. Raw frames share a 200 MiB budget per WDIO worker across capturing, encoding, and
uploading attempts, released after file cleanup, with a limit of 16 megapixels per screenshot. Capture,
encoding, or upload failures do not fail the test run.

Set `DD_CIVISIBILITY_CODE_COVERAGE_ENABLED=false` to turn off the code coverage that Test Impact Analysis
collects and sends to Datadog, even when the Test Optimization settings in Datadog enable it. The default is
`true`, in which case those settings decide. Disabling it does not disable Test Impact Analysis test skipping,
and code coverage reports are still uploaded when report upload is enabled.

Set `DD_CODE_COVERAGE_FLAGS` to a comma-separated list of flags to attach to uploaded code coverage
reports. Whitespace around each flag is removed and empty entries are ignored. Up to 32 flags are
accepted; if more are provided, the report is uploaded without flags.

Set `DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT` to a non-negative integer to override the number of
Early Flake Detection retries in every supported test-duration bucket. A value of `0` disables EFD retries.
Tests that run for at least five minutes are not retried. When the variable is unset, the backend-provided
duration-based retry policy applies.

Set `DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED=true` to enable dynamic Auto Test Retries budgets based on test
duration, instead of the flat per-test retry limit. When enabled, the number of retries allowed for a test is
determined by the duration of its initial attempt. Dynamic ATR uses inclusive upper bounds of 5s, 10s, 30s,
and 5m, followed by a >5m bucket. EFD retains its exclusive upper bounds.
Requires Auto Test Retries to be enabled by the backend.
For Mocha, dynamic ATR requires version 8 or newer. Older supported versions use the flat retry limit.

Set `DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS` to a comma-separated list of five positive integers in `[1, 20]`
overriding the five duration-based Auto Test Retries budgets (for the 5s, 10s, 30s, 5m, and >5m buckets
respectively). When unset, empty, or invalid, the Early Flake Detection retry settings from the backend are
used with a minimum of one ATR retry. Local EFD retry-count overrides do not affect dynamic ATR.
Only takes effect when `DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED` is enabled.

Set `DD_TEST_OPTIMIZATION_RUNTIME_TAGS` to a JSON object to override the detected operating system and runtime tags,
for example `{"os.version":"6.12.0"}`. Supported keys are `os.platform`, `os.architecture`, `os.version`,
`runtime.name`, and `runtime.version`. Values are trimmed, and other keys and non-string or blank values are ignored.
The overridden values are reported on test events and in the configurations sent to Datadog, so Test Impact Analysis
keeps using earlier coverage when a detected value such as the kernel version changes. An invalid value is ignored.

Set `DD_TEST_MANAGEMENT_REPORT_ENABLED=false` to hide the end-of-session Test Management report from CI logs.
The report is enabled by default. Disabling the report does not disable Test Management or change whether tests
are disabled, quarantined, or run in Attempt to Fix mode.

<h3 id="custom-logging">Custom Logging</h3>

By default, logging from this library is disabled. In order to get debugging information and errors sent to logs, the `DD_TRACE_DEBUG` env var should be set to `true`.

The tracer will then log debug information to `console.log()` and errors to `console.error()`. This behavior can be changed by passing a custom logger to the tracer. The logger should contain a `debug()` and `error()` methods that can handle messages and errors, respectively.

For example:

```javascript
const bunyan = require('bunyan')
const logger = bunyan.createLogger({
  name: 'dd-trace',
  level: 'trace'
})

process.env.DD_TRACE_DEBUG = 'true'

const tracer = require('dd-trace').init({
  logger: {
    error: err => logger.error(err),
    warn: message => logger.warn(message),
    info: message => logger.info(message),
    debug: message => logger.trace(message),
  }
})
```

<h3 id="span-hooks">Span Hooks</h3>

In some cases, it's necessary to update the metadata of a span created by one of the built-in integrations. This is possible using span hooks registered by integration. Each hook provides the span as the first argument and other contextual objects as additional arguments.

For example:

```javascript
const tracer = require('dd-trace').init()

tracer.use('express', {
  hooks: {
    request: (span, req, res) => {
      span.setTag('customer.id', req.query.id)
    }
  }
})
```

Right now this functionality is limited to Web frameworks.

More information on which hooks are supported for each integration can be found in each individual [plugins](./modules/plugins.html).

<h3 id="set-user">User Identification</h3>

The tracer provides a convenience function to link an actor to a trace. For example to correlate users to web requests.
You have to pass an object with at least an `id` property.

For example:

```javascript
const tracer = require('dd-trace').init()

function handle () {
  tracer.setUser({
    id: '123456789', // *REQUIRED* Unique identifier of the user.

    // All other fields are optional.
    email: 'jane.doe@example.com', // Email of the user.
    name: 'Jane Doe', // User-friendly name of the user.
    session_id: '987654321', // Session ID of the user.
    role: 'admin', // Role the user is making the request under.
    scope: 'read:message, write:files', // Scopes or granted authorizations the user currently possesses.

    // Arbitrary fields are also accepted to attach custom data to the user (RBAC, Oauth, etc…)
    custom_tag: 'custom data'
  })
}
```

## Mocha test automation exclusions

Mocha supports the same `preventFailureSuppression` and `noAutoRetry` callback annotations
from `dd-trace/ci/test-annotations` shown below for Jest. Apply them to `it`, `test`, and
parameterized callbacks, including `only` and `skip` declarations. The annotations are
preserved in serial and parallel workers. Native Mocha retries remain available when
`noAutoRetry` excludes Datadog ATR, EFD, and Attempt to Fix.

## Cucumber test automation exclusions

Use the native Gherkin tags `@datadog_prevent_failure_suppression` and
`@datadog_no_auto_retry` on a `Scenario` or `Scenario Outline`. Outline tags apply
to every example. These are tracer declaration annotations, resolved before
Datadog disabling, quarantine, ATR, EFD, and Attempt to Fix. Explicit `--retry`
settings remain available. Parallel Test Management exclusions require Cucumber 11 or later,
which exposes the worker `runTestCase` lifecycle; serial scenarios support Cucumber 7 or later.
Cucumber's normal tag selection and dry runs still apply.
The annotation and assigned Test Management span tags follow the callback API below.

## Playwright test automation exclusions

Playwright 1.38 and later support the `preventFailureSuppression` and `noAutoRetry`
callback annotations from `dd-trace/ci/test-annotations`. Apply them to individual
`test` callbacks, including generated cases, `test.only`, and `test.skip`. Callback
fixture parameters remain available. Exclusions are resolved in the coordinator
before disabling and retries; worker spans retain both annotation and backend
assignment tags. Explicit project and suite retry settings remain available.
Playwright retries serial groups together, so a group containing `noAutoRetry` also
excludes Datadog automatic retries for its other members. Explicit native group
and project retries remain available.

## Jest test automation exclusions

With the `jest-circus` runner, annotate test callbacks using `dd-trace/ci/test-annotations`:

```javascript
const { preventFailureSuppression, noAutoRetry } = require('dd-trace/ci/test-annotations')

test('critical check', preventFailureSuppression(noAutoRetry(() => {
  expect(check()).toBe(true)
})))

test.each(cases)('critical case %s', preventFailureSuppression(value => {
  expect(check(value)).toBe(true)
}))
```

`preventFailureSuppression(callback)` prevents Datadog quarantine and disabling from applying to that callback.
It does not override Test Impact Analysis, developer skips, or test selection, and does not prevent retries.

`noAutoRetry(callback)` prevents Datadog Auto Test Retries, Early Flake Detection retries, and Attempt to Fix retries.
It does not turn off test discovery or flakiness reporting. Explicit `jest.retryTimes(...)` calls remain available.
To protect a failure from both quarantine/disable and automatic retries, combine the helpers.

Each helper returns an annotated callback without modifying the original. Callback arguments, return values,
errors, `this`, and arity are preserved. Apply the helper to the callback passed to `test.each` to protect every case.
The helpers can be imported without initializing the tracer; enforcement requires the corresponding test framework instrumentation.

Test events report `test.test_management.prevent_failure_suppression` and `test.test_management.no_auto_retry`
as `true` when the corresponding annotation is present; absent annotations omit the tag.
These describe annotations observed on that execution, on any branch. Management-property tags retain backend
assignments even when annotations override their runtime behavior. Default-branch synchronization and UI restrictions require backend support;
these helpers do not update remote test properties. Files skipped by Test Impact Analysis produce no new observation.

Framework support is described in the framework-specific sections. The legacy Jest Jasmine runner does not enforce these helpers.

## Vitest test automation exclusions

Annotate callbacks with `preventFailureSuppression` and `noAutoRetry` from
`dd-trace/ci/test-annotations`. These declarations apply to all generated `test.each`
cases and work with Vitest's test modifiers, worker processes and supported
browser/no-worker modes. Annotation flags travel with test task metadata before
Vitest replaces callbacks for fixtures or parameterization.

Protection overrides Datadog quarantine/disabling; retry exclusion blocks Datadog
ATR, EFD and Attempt to Fix. Explicit native retries on a test or suite remain
available and are reported as framework retries. Developer skips and TIA retain
their ordinary selection semantics. Backend-assigned property tags remain visible
when the execution policy is overridden; observed annotation tags are true-only.

## Cypress test automation exclusions

With Cypress 12 and later, annotate the callback passed to `it` or `specify` using
`preventFailureSuppression` and `noAutoRetry` from `dd-trace/ci/test-annotations`.
Both helpers compose in the same way as the Jest examples above. Skipped declarations,
loop-generated cases, and allowed native retries retain their annotation tags.

`preventFailureSuppression` overrides Datadog quarantine and disabling while preserving
normal test selection, explicit skips, and Test Impact Analysis. `noAutoRetry` excludes
Datadog ATR, EFD, and Attempt to Fix. Explicit Cypress retries configured on a test,
suite, or globally remain available and are reported as framework retries. Test isolation
must remain enabled for Datadog automatic retry controls to apply.

Management tags continue to describe backend assignments. Annotation tags describe the
observed callback, and effective execution/final status follows the exclusions.


## WebdriverIO test automation exclusions

With the WebdriverIO Mocha or Jasmine adapter (WebdriverIO 9 and later), apply
`preventFailureSuppression` and `noAutoRetry` from `dd-trace/ci/test-annotations`
to callbacks passed to `it` or `xit`. The helpers compose as in the Jest example.
They apply to every declaration generated in a loop and retain annotation tags
on explicit skips and permitted native retries.

`preventFailureSuppression` overrides Datadog quarantine and disabling without
blocking retries. `noAutoRetry` excludes Datadog ATR, EFD, and Attempt to Fix;
native Mocha retries and explicit WebdriverIO Jasmine retries remain available and
are reported as framework retries.
Both helpers preserve ordinary selection and expected-failure behavior. Management
property tags retain backend assignments even when their execution policy is overridden.
