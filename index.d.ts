import { ClientRequest, IncomingMessage, OutgoingMessage, ServerResponse } from "http";
import { LookupFunction } from 'net';
import * as opentracing from "opentracing";
import * as otel from "@opentelemetry/api";

declare const baseEvaluatorBrand: unique symbol
declare const baseSummaryEvaluatorBrand: unique symbol

declare const EvaluatorContext: {
  new (options: {
    inputData: tracer.llmobs.JSONType
    outputData: tracer.llmobs.JSONType
    expectedOutput?: tracer.llmobs.JSONType
    metadata?: Record<string, tracer.llmobs.JSONType>
    spanId?: string
    traceId?: string
  }): tracer.llmobs.EvaluatorContext
}

declare const SummaryEvaluatorContext: {
  new (options: {
    inputs: tracer.llmobs.JSONType[]
    outputs: tracer.llmobs.JSONType[]
    expectedOutputs: tracer.llmobs.JSONType[]
    evaluationResults: Record<string, tracer.llmobs.JSONType[]>
    metadata?: Array<Record<string, tracer.llmobs.JSONType>>
  }): tracer.llmobs.SummaryEvaluatorContext
}

declare const EvaluatorResult: {
  new (value: tracer.llmobs.JSONType, options?: tracer.llmobs.EvaluatorResultOptions): tracer.llmobs.EvaluatorResult
}

declare const MultiEvaluatorResult: {
  new (values: Record<string, tracer.llmobs.JSONType | tracer.llmobs.EvaluatorResult>, prefix?: boolean): tracer.llmobs.MultiEvaluatorResult
}

declare const BaseEvaluator: {
  new (name?: string): tracer.llmobs.BaseEvaluator
}

declare const BaseSummaryEvaluator: {
  new (name?: string): tracer.llmobs.BaseSummaryEvaluator
}

declare const RemoteEvaluatorError: {
  new (message: string, options?: {
    status?: string
    backendError?: Record<string, tracer.llmobs.JSONType>
  }): tracer.llmobs.RemoteEvaluatorError
}

declare const RemoteEvaluator: {
  new (options: {
    evalName: string
    transformFn?: (context: tracer.llmobs.EvaluatorContext) => Record<string, tracer.llmobs.JSONType>
  }): tracer.llmobs.RemoteEvaluator
}

declare const LengthEvaluator: {
  new (options: tracer.llmobs.LengthEvaluatorOptions): tracer.llmobs.BaseEvaluator
}

declare const JSONEvaluator: {
  new (options?: tracer.llmobs.JSONEvaluatorOptions): tracer.llmobs.BaseEvaluator
}

declare const StringCheckEvaluator: {
  new (options?: tracer.llmobs.StringCheckEvaluatorOptions): tracer.llmobs.BaseEvaluator
}

declare const RegexMatchEvaluator: {
  new (options: tracer.llmobs.RegexMatchEvaluatorOptions): tracer.llmobs.BaseEvaluator
}

declare const SemanticSimilarityEvaluator: {
  new (options: tracer.llmobs.SemanticSimilarityEvaluatorOptions): tracer.llmobs.BaseEvaluator
}

declare const LLMJudge: {
  new (options: tracer.llmobs.LLMJudgeOptions): tracer.llmobs.LLMJudge
}

declare const BooleanStructuredOutput: {
  new (options?: tracer.llmobs.BooleanStructuredOutputOptions): tracer.llmobs.StructuredOutput
}

declare const ScoreStructuredOutput: {
  new (options: tracer.llmobs.ScoreStructuredOutputOptions): tracer.llmobs.StructuredOutput
}

declare const CategoricalStructuredOutput: {
  new (options: tracer.llmobs.CategoricalStructuredOutputOptions): tracer.llmobs.StructuredOutput
}


/**
 * Tracer is the entry-point of the Datadog tracing implementation.
 */
interface Tracer extends opentracing.Tracer {
  /**
   * Add tracer as a named export
   */
  tracer: Tracer;

  /**
   * For compatibility with NodeNext + esModuleInterop: false
   */
  default: Tracer;

  /**
   * Starts and returns a new Span representing a logical unit of work.
   *
   * The returned span is not activated on the current scope. Spans created
   * while it is open — via {@link Tracer.trace} or auto-instrumentation — only
   * nest under it when it is the active span, so wrap the work in
   * {@link Scope.activate} (or use {@link Tracer.trace}) when child spans
   * should descend from it.
   * @param {string} name The name of the operation.
   * @param {tracer.SpanOptions} [options] Options for the newly created span.
   * @returns {Span} A new Span object.
   */
  startSpan (name: string, options?: tracer.SpanOptions): tracer.Span;

  /**
   * Injects the given SpanContext instance for cross-process propagation
   * within `carrier`
   * @param  {SpanContext} spanContext The SpanContext to inject into the
   *         carrier object. As a convenience, a Span instance may be passed
   *         in instead (in which case its .context() is used for the
   *         inject()).
   * @param  {string} format The format of the carrier.
   * @param  {any} carrier The carrier object.
   */
  inject (spanContext: tracer.SpanContext | tracer.Span, format: string, carrier: any): void;

  /**
   * Returns a SpanContext instance extracted from `carrier` in the given
   * `format`.
   * @param  {string} format The format of the carrier.
   * @param  {any} carrier The carrier object.
   * @return {SpanContext}
   *         The extracted SpanContext, or null if no such SpanContext could
   *         be found in `carrier`
   */
  extract (format: string, carrier: any): tracer.SpanContext | null;

  /**
   * Initializes the tracer. This should be called before importing other libraries.
   */
  init (options?: tracer.TracerOptions): this;

  /**
   * Sets the URL for the trace agent. This should only be called _after_
   * init() is called, only in cases where the URL needs to be set after
   * initialization.
   */
  setUrl (url: string): this;

  /**
   * Enable and optionally configure a plugin.
   * @param plugin The name of a built-in plugin.
   * @param config Configuration options. Can also be `false` to disable the plugin.
   */
  use<P extends tracer.PluginName> (plugin: P, config?: tracer.PluginOptions[P] | boolean): this;

  /**
   * Returns a reference to the current scope.
   */
  scope (): tracer.Scope;

  /**
   * Instruments a function by automatically creating a span activated on its
   * scope.
   *
   * The span will automatically be finished when one of these conditions is
   * met:
   *
   * * The function declares a second parameter, in which case the span finishes
   * when the supplied completion callback is called. This takes precedence over
   * a returned promise, and the return value passes through unchanged.
   * * Otherwise, the function returns a promise, in which case the span finishes
   * when the promise is resolved or rejected.
   * * The function doesn't accept a callback and doesn't return a promise, in
   * which case the span will finish at the end of the function execution.
   */
  trace<T> (name: string, fn: (span: tracer.Span) => T): T;
  trace<T> (name: string, fn: (span: tracer.Span, done: (error?: Error) => void) => T): T;
  trace<T> (name: string, options: tracer.TraceOptions & tracer.SpanOptions, fn: (span?: tracer.Span, done?: (error?: Error) => void) => T): T;

  /**
   * Wrap a function to automatically create a span activated on its
   * scope when it's called.
   *
   * The span will automatically be finished when one of these conditions is
   * met:
   *
   * * The final argument at a call site is a function, in which case it is
   * replaced with a completion callback. The span finishes when that callback
   * is called, even if the wrapped function also returns a promise.
   * * Otherwise, the function returns a promise, in which case the span finishes
   * when the promise is resolved or rejected.
   * * The function doesn't accept a callback and doesn't return a promise, in
   * which case the span will finish at the end of the function execution.
   */
  wrap<T = (...args: any[]) => any> (name: string, fn: T): T;
  wrap<T = (...args: any[]) => any> (name: string, options: tracer.TraceOptions & tracer.SpanOptions, fn: T): T;
  wrap<T = (...args: any[]) => any> (name: string, options: (...args: any[]) => tracer.TraceOptions & tracer.SpanOptions, fn: T): T;

  /**
   * Returns an HTML string containing <meta> tags that should be included in
   * the <head> of a document to enable correlating the current trace with the
   * RUM view. Otherwise, it is not possible to associate the trace used to
   * generate the initial HTML document with a given RUM view. The resulting
   * HTML document should not be cached as the meta tags are time-sensitive
   * and are associated with a specific user.
   *
   * Note that this feature is currently not supported by the backend and
   * using it will have no effect.
   */
  getRumData (): string;

  /**
   * Links an authenticated user to the current trace.
   * @param {User} user Properties of the authenticated user. Accepts custom fields.
   * @returns {Tracer} The Tracer instance for chaining.
   */
  setUser (user: tracer.User): Tracer;

  appsec: tracer.Appsec;

  /**
   * Profiling API for attaching custom labels to profiler samples.
   */
  profiling: tracer.Profiling;

  TracerProvider: tracer.opentelemetry.TracerProvider;

  dogstatsd: tracer.DogStatsD;

  /**
   * Data Streams manual checkpointer API.
   */
  dataStreamsCheckpointer: tracer.DataStreamsCheckpointer;

  /**
   * LLM Observability SDK
   */
  llmobs: tracer.llmobs.LLMObs;

  /**
   * OpenFeature Provider with agentless and Agent Remote Config delivery.
   *
   * Agentless delivery is enabled by default and starts when the provider is first accessed. The default agentless
   * endpoint requires DD_API_KEY. Without it, provider initialization fails at once. A custom agentless base URL
   * and Remote Config delivery do not need the key.
   *
   * @env DD_FEATURE_FLAGS_ENABLED
   * @env DD_FEATURE_FLAGS_CONFIGURATION_SOURCE
   * @env DD_FLAGGING_EVALUATION_COUNTS_ENABLED
   * @env DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED
   */
  openfeature: tracer.OpenFeatureProvider;

  /**
   * AI Guard SDK
   */
  aiguard: tracer.aiguard.AIGuard;

  /**
   * @experimental
   *
   * Set a baggage item and return the new context.
   *
   * @see https://opentelemetry.io/docs/specs/otel/baggage/api/#set-value
   *
   * ----
   *
   * Provide same functionality as OpenTelemetry Baggage:
   * https://opentelemetry.io/docs/concepts/signals/baggage/
   *
   * Since the equivalent of OTel Context is implicit in dd-trace-js,
   * these APIs act on the currently active baggage
   *
   * Work with storage('baggage'), therefore do not follow the same continuity as other APIs.
   */
  setBaggageItem (key: string, value: string, metadata?: object): Record<string, string>;
  /**
   * @experimental
   *
   * Returns a specific baggage item from the current context.
   *
   * @see https://opentelemetry.io/docs/specs/otel/baggage/api/#get-value
   */
  getBaggageItem (key: string): string | undefined;
  /**
   * @experimental
   *
   * Returns all baggage items from the current context.
   *
   * @see https://opentelemetry.io/docs/specs/otel/baggage/api/#get-all-values
   */
  getAllBaggageItems (): Record<string, string>;
  /**
   * @experimental
   *
   * Removes a specific baggage item from the current context and returns the new context.
   *
   * @see https://opentelemetry.io/docs/specs/otel/baggage/api/#remove-value
   */
  removeBaggageItem (key: string): Record<string, string>;

  /**
   * @experimental
   *
   * Removes all baggage items from the current context and returns the new context.
   *
   * @see https://opentelemetry.io/docs/specs/otel/baggage/api/#clear-baggage-in-the-context
   */
  removeAllBaggageItems (): Record<string, string>;
}

// Left out of the namespace, so it doesn't need to be exported for Tracer.
// Only include plugins here that can be either disabled or configured.
/** @hidden */
interface Plugins {
  "aerospike": tracer.plugins.aerospike;
  "ai": tracer.plugins.ai;
  "amqp10": tracer.plugins.amqp10;
  "amqplib": tracer.plugins.amqplib;
  "anthropic": tracer.plugins.anthropic;
  "claude-agent-sdk": tracer.plugins.claude_agent_sdk;
  "apollo": tracer.plugins.apollo;
  "async-mutex": tracer.plugins.async_mutex;
  "avsc": tracer.plugins.avsc;
  "aws-durable-execution-sdk-js": tracer.plugins.aws_durable_execution_sdk_js;
  "aws-lambda": tracer.plugins.aws_lambda;
  "aws-sdk": tracer.plugins.aws_sdk;
  "azure-cosmos": tracer.plugins.azure_cosmos;
  "azure-event-hubs": tracer.plugins.azure_event_hubs;
  "azure-functions": tracer.plugins.azure_functions;
  "azure-service-bus": tracer.plugins.azure_service_bus;
  "azure-durable-functions": tracer.plugins.azure_durable_functions
  "browser-bunyan": tracer.plugins.browser_bunyan;
  "bullmq": tracer.plugins.bullmq;
  "bunyan": tracer.plugins.bunyan;
  "cassandra-driver": tracer.plugins.cassandra_driver;
  "child_process": tracer.plugins.child_process;
  "confluentinc-kafka-javascript": tracer.plugins.confluentinc_kafka_javascript;
  "connect": tracer.plugins.connect;
  "couchbase": tracer.plugins.couchbase;
  "cucumber": tracer.plugins.cucumber;
  "cypress": tracer.plugins.cypress;
  "dns": tracer.plugins.dns;
  "elasticsearch": tracer.plugins.elasticsearch;
  "electron": tracer.plugins.electron;
  "elevenlabs": tracer.plugins.elevenlabs;
  "express": tracer.plugins.express;
  "fastify": tracer.plugins.fastify;
  "fetch": tracer.plugins.fetch;
  "find-my-way": tracer.plugins.find_my_way;
  "fs": tracer.plugins.fs;
  "google-cloud-pubsub": tracer.plugins.google_cloud_pubsub;
  "google-cloud-vertexai": tracer.plugins.google_cloud_vertexai;
  "google-genai": tracer.plugins.google_genai;
  "graphql": tracer.plugins.graphql;
  "grpc": tracer.plugins.grpc;
  "hapi": tracer.plugins.hapi;
  "hono": tracer.plugins.hono;
  "http": tracer.plugins.http;
  "http2": tracer.plugins.http2;
  "ioredis": tracer.plugins.ioredis;
  "iovalkey": tracer.plugins.iovalkey;
  "jest": tracer.plugins.jest;
  "kafkajs": tracer.plugins.kafkajs;
  "koa": tracer.plugins.koa;
  "langchain": tracer.plugins.langchain;
  "langgraph": tracer.plugins.langgraph;
  "mariadb": tracer.plugins.mariadb;
  "memcached": tracer.plugins.memcached;
  "microgateway-core": tracer.plugins.microgateway_core;
  "mocha": tracer.plugins.mocha;
  "modelcontextprotocol-sdk": tracer.plugins.modelcontextprotocol_sdk;
  "moleculer": tracer.plugins.moleculer;
  "mongodb-core": tracer.plugins.mongodb_core;
  "mongoose": tracer.plugins.mongoose;
  "mysql": tracer.plugins.mysql;
  "mysql2": tracer.plugins.mysql2;
  "nats": tracer.plugins.nats;
  "net": tracer.plugins.net;
  "next": tracer.plugins.next;
  "nyc": tracer.plugins.nyc;
  "openai": tracer.plugins.openai;
  "openai-agents": tracer.plugins.openai_agents;
  "opensearch": tracer.plugins.opensearch;
  "oracledb": tracer.plugins.oracledb;
  "playwright": tracer.plugins.playwright;
  "pg": tracer.plugins.pg;
  "pino": tracer.plugins.pino;
  "postgres": tracer.plugins.postgres;
  "prisma": tracer.plugins.prisma;
  "protobufjs": tracer.plugins.protobufjs;
  "react-router": tracer.plugins.react_router;
  "redis": tracer.plugins.redis;
  "restify": tracer.plugins.restify;
  "rhea": tracer.plugins.rhea;
  "router": tracer.plugins.router;
  "selenium": tracer.plugins.selenium;
  "sharedb": tracer.plugins.sharedb;
  "supabase": tracer.plugins.supabase;
  "tedious": tracer.plugins.tedious;
  "trpc": tracer.plugins.trpc;
  "typesafe": tracer.plugins.typesafe;
  "undici": tracer.plugins.undici;
  "vitest": tracer.plugins.vitest;
  "web": tracer.plugins.web;
  "winston": tracer.plugins.winston;
  "ws": tracer.plugins.ws;
}

declare namespace tracer {
  export interface PluginOptions extends Plugins {}
  export type PluginName = keyof PluginOptions;

  export type SpanOptions = Omit<opentracing.SpanOptions, 'childOf'> & {
  /**
   * Set childOf to 'null' to create a root span without a parent, even when a parent span
   * exists in the current async context. If 'undefined' the parent will be inferred from the
   * existing async context.
   */
    childOf?: opentracing.Span | opentracing.SpanContext | null;
    /**
     * Optional name of the integration that crated this span.
     */
    integrationName?: string;
  };
  export { Tracer };

  export interface TraceOptions extends Analyzable {
    /**
     * The resource you are tracing. The resource name must not be longer than
     * 5000 characters.
     */
    resource?: string,

    /**
     * The service you are tracing. The service name must not be longer than
     * 100 characters.
     */
    service?: string,

    /**
     * The type of request.
     */
    type?: string

    /**
     * An array of span links
     */
    links?: { context: SpanContext, attributes?: Object }[]
  }

  export interface Exception {
    message: string;
    name?: string;
    stack?: string;
  }

  export type SpanEventAttributeValue =
    string | number | boolean | Array<string> | Array<number> | Array<boolean>;
  export type SpanEventAttributes = Record<string, SpanEventAttributeValue>;

  /**
   * Span represents a logical unit of work as part of a broader Trace.
   * Examples of span might include remote procedure calls or a in-process
   * function calls to sub-components. A Trace has a single, top-level "root"
   * Span that in turn may have zero or more child Spans, which in turn may
   * have children.
   */
  export interface Span extends opentracing.Span {
    context (): SpanContext;

    /**
     * Records an exception as a span event without marking the span as failed.
     *
     * @param exception The exception to record.
     * @param attributes Additional attributes for the exception event.
     */
    recordException (exception: Exception, attributes?: SpanEventAttributes): void;

    /**
     * Adds a single link to the span.
     *
     * Links added after the creation will not affect the sampling decision.
     * It is preferred span links be added at span creation.
     *
     * @param link the link to add.
     */
    addLink (link: { context: SpanContext, attributes?: Object }): void;

    /**
     * Adds multiple links to the span.
     *
     * Links added after the creation will not affect the sampling decision.
     * It is preferred span links be added at span creation.
     *
     * @param links the links to add.
     */
    addLinks (links: { context: SpanContext, attributes?: Object }[]): void;
  }

  /**
   * SpanContext represents Span state that must propagate to descendant Spans
   * and across process boundaries.
   *
   * SpanContext is logically divided into two pieces: the user-level "Baggage"
   * (see setBaggageItem and getBaggageItem) that propagates across Span
   * boundaries and any Tracer-implementation-specific fields that are needed to
   * identify or otherwise contextualize the associated Span instance (e.g., a
   * <trace_id, span_id, sampled> tuple).
   */
  export interface SpanContext extends opentracing.SpanContext {
    /**
     * Returns the string representation of the internal trace ID.
     */
    toTraceId (): string;

    /**
     * Returns the string representation of the internal span ID.
     */
    toSpanId (): string;

    /**
     * Returns the string representation used for DBM integration.
     */
    toTraceparent (): string;
  }

  /**
   * Sampling rule to configure on the priority sampler.
   */
  export interface SamplingRule {
    /**
     * Sampling rate for this rule. A range between 0 and 1 representing the percent of traces sampled.
     */
    sampleRate: number

    /**
     * Service on which to apply this rule. The rule will apply to all services if not provided.
     */
    service?: string | RegExp

    /**
     * Operation name on which to apply this rule. The rule will apply to all operation names if not provided.
     */
    name?: string | RegExp

    /**
     * Resource name on which to apply this rule. The rule will apply to all resource names if not provided.
     */
    resource?: string | RegExp

    /**
     * Span tags on which to apply this rule, keyed by tag name. Each value is a glob pattern or regular
     * expression, and the rule only applies when every entry matches the span's tags.
     */
    tags?: { [key: string]: string | RegExp }

    /**
     * Maximum number of traces matching this rule to sample per second.
     */
    maxPerSecond?: number

    /**
     * When `true`, a trace chunk rejected by this rule is fully dropped:
     * it is excluded from client-side stats and never sent to the Agent.
     * @default false
     */
    discard?: boolean
  }

  /**
   * Span sampling rules to ingest single spans where the enclosing trace is dropped
   */
  export interface SpanSamplingRule {
    /**
     * Sampling rate for this rule. Will default to 1.0 (always) if not provided.
     */
    sampleRate?: number

    /**
     * Maximum number of spans matching a span sampling rule to be allowed per second.
     */
    maxPerSecond?: number

    /**
     * Service name or pattern on which to apply this rule. The rule will apply to all services if not provided.
     */
    service?: string

    /**
     * Operation name or pattern on which to apply this rule. The rule will apply to all operation names if not provided.
     */
    name?: string
  }

  /**
   * Selection and priority order of context propagation injection and extraction mechanisms.
   */
  export interface PropagationStyle {
    /**
     * Selection of context propagation injection mechanisms.
     * @env DD_TRACE_PROPAGATION_STYLE, DD_TRACE_PROPAGATION_STYLE_INJECT
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    inject: string[],

    /**
     * Selection and priority order of context propagation extraction mechanisms.
     * @env DD_TRACE_PROPAGATION_STYLE, DD_TRACE_PROPAGATION_STYLE_EXTRACT
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    extract: string[]
  }

  /**
   * List of options available to the tracer.
   */
  export interface TracerOptions {
    /**
     * Used to disable APM Tracing when using standalone products
     * @default true
     * @env DD_APM_TRACING_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    apmTracingEnabled?: boolean

    /**
     * List of baggage tag keys to be included in the baggage.
     * @default ['user.id', 'session.id', 'account.id']
     * @env DD_TRACE_BAGGAGE_TAG_KEYS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    baggageTagKeys?: string[];

    /**
     * Whether to enable trace ID injection in log records to be able to correlate
     * traces with logs.
     * @default false
     * @env DD_LOGS_INJECTION
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    logInjection?: boolean,

    /**
     * Whether to enable startup logs.
     * @default false
     * @env DD_TRACE_STARTUP_LOGS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    startupLogs?: boolean,

    /**
     * The service name to be used for this program. If not set, the service name
     * will attempted to be inferred from package.json
     * @env DD_SERVICE, OTEL_SERVICE_NAME
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    service?: string;

    /**
     * Provide service name mappings for each plugin.
     * @env DD_SERVICE_MAPPING
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    serviceMapping?: { [key: string]: string };

    /**
     * The url of the trace agent that the tracer will submit to.
     * Takes priority over hostname and port, if set.
     * @env DD_TRACE_AGENT_URL
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    url?: string;

    /**
     * The address of the trace agent that the tracer will submit to.
     * @default '127.0.0.1'
     * @env DD_AGENT_HOST
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    hostname?: string;

    /**
     * The port of the trace agent that the tracer will submit to.
     * @default 8126
     * @env DD_TRACE_AGENT_PORT
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    port?: number | string;

    /**
     * Whether to enable profiling.
     * @env DD_PROFILING_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    profiling?: boolean

    /**
     * Options specific for the Dogstatsd agent.
     */
    dogstatsd?: {
      /**
       * The hostname of the Dogstatsd agent that the metrics will submitted to.
       * @env DD_DOGSTATSD_HOST
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      hostname?: string

      /**
       * The port of the Dogstatsd agent that the metrics will submitted to.
       * @default 8125
       * @env DD_DOGSTATSD_PORT
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      port?: number
    };

    /**
     * Set an application’s environment e.g. prod, pre-prod, stage.
     * @env DD_ENV
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    env?: string;

    /**
     * The version number of the application. If not set, the version
     * will attempted to be inferred from package.json.
     * @env DD_VERSION
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    version?: string;

    /**
     * Controls the ingestion sample rate (between 0 and 1) between the agent and the backend.
     * @env DD_TRACE_SAMPLE_RATE
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    sampleRate?: number;

    /**
     * Global rate limit that is applied on the global sample rate and all rules,
     * and controls the ingestion rate limit between the agent and the backend.
     * Defaults to deferring the decision to the agent.
     * @env DD_TRACE_RATE_LIMIT
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    rateLimit?: number,

    /**
     * Sampling rules to apply to priority sampling. Each rule matches against a trace's
     * `service`, `name`, `resource`, and `tags`, and applies the rule's `sampleRate`. Use a
     * `sampleRate` of `0` to drop matching traces (for example to filter out unwanted resources).
     * Specify `"discard": true` to fully drop it from stats as well.
     * If not specified, will defer to global sampling rate for all spans.
     * @default []
     * @env DD_TRACE_SAMPLING_RULES
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    samplingRules?: SamplingRule[]

    /**
     * Span sampling rules that take effect when the enclosing trace is dropped, to ingest single spans
     * @default []
     * @env DD_SPAN_SAMPLING_RULES, DD_SPAN_SAMPLING_RULES_FILE
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    spanSamplingRules?: SpanSamplingRule[]

    /**
     * Interval in milliseconds at which the tracer will submit traces to the agent.
     * @default 2000
     * @env DD_TRACE_FLUSH_INTERVAL
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    flushInterval?: number;

    /**
     *  Number of spans before partially exporting a trace. This prevents keeping all the spans in memory for very large traces.
     * @default 1000
     * @env DD_TRACE_PARTIAL_FLUSH_MIN_SPANS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    flushMinSpans?: number;

    /**
     * Whether to enable runtime metrics, or an object specifying whether to enable specific metric types.
     * @default false
     */
    runtimeMetrics?: boolean | {

      /**
       * @env DD_RUNTIME_METRICS_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enabled?: boolean,

      /**
       * @env DD_RUNTIME_METRICS_GC_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      gc?: boolean,

      /**
       * @env DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      eventLoop?: boolean,

      /**
       * Whether to use native metrics. When set to false, forces the JS implementation
       * @default true
       * @env DD_RUNTIME_METRICS_NATIVE
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      native?: boolean
    }

    /**
     * Whether to add an auto-generated `runtime-id` tag to metrics.
     * @default false
     * @env DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    runtimeMetricsRuntimeId?: boolean

    /**
     * Custom function for DNS lookups when sending requests to the agent.
     * @default dns.lookup()
     */
    lookup?: LookupFunction

    /**
     * Protocol version to use for requests to the agent. The version configured must be supported by the agent version installed or all traces will be dropped.
     * @default 0.4
     * @env DD_TRACE_AGENT_PROTOCOL_VERSION
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    protocolVersion?: string

    /**
     * Whether to enable inferred proxy services.
     * @default false
     * @env DD_TRACE_INFERRED_PROXY_SERVICES_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    inferredProxyServicesEnabled?: boolean

    /**
     * The site to use for the trace.
     * @default 'datadoghq.com'
     * @env DD_SITE
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    site?: string;

    /**
     * Feature Flags configuration.
     */
    featureFlags?: {
      /**
       * Allow boolean true in dd_evaluation_telemetry_opt_out to suppress evaluation events and span tags.
       * With OpenTelemetry metrics enabled, feature_flag.evaluations still counts opted-out evaluations (root context).
       * The attribute remains available to targeting rules and exposure reporting.
       * Enabling this option does not change exposure events or flag evaluation results.
       * Captured when the provider is constructed.
       * Explicit configuration takes precedence over the environment variable, including false.
       * @default false
       * @env DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED
       */
      enableEvaluationTelemetryOptOutParameter?: boolean

      /**
       * Loads only the flags that have any of these tags or whose key matches any of these key patterns,
       * instead of every flag. Each list accepts at most 31 values of at most 200 UTF-8 bytes each.
       * A selection that cannot be sent is dropped with an error log, and every flag is loaded.
       * Programmatic only, with no environment variable, so `dd-trace/init` cannot set it.
       * Captured when `tracer.openfeature` is first accessed. Agentless delivery only.
       */
      flagSelection?: {
        /**
         * Flag tags, such as `checkout`, matched exactly and case-sensitively.
         */
        tags?: string[]
        /**
         * Flag key patterns, such as `checkout.*`, matched case-sensitively against the whole key.
         * `*` matches any run of characters, including none; every other character, including `?`, is literal.
         */
        keyPatterns?: string[]
      }
    }

    /**
     * Experimental features can be enabled individually using key / value pairs.
     * @default {}
     */
    experimental?: {

      /**
       * Whether to write traces to log output or agentless, rather than send to an agent
       * @env DD_TRACE_EXPERIMENTAL_EXPORTER
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      exporter?: 'log' | 'agent' | 'datadog' | 'electron'

      /**
       * Whether to enable the experimental `getRumData` method.
       * @default false
       * @env DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enableGetRumData?: boolean

      aiguard?: {
        /**
         * Set to `true` to enable the SDK.
         * @env DD_AI_GUARD_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        enabled?: boolean,
        /**
         * Whether to request blocking mode when evaluating prompts via auto-instrumentation.
         * When `true`, AI Guard will block requests that violate security policies.
         * When `false`, AI Guard evaluates but never blocks (monitor-only mode).
         * @default true
         * @env DD_AI_GUARD_BLOCK
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        block?: boolean,
        /**
         * URL of the AI Guard REST API.
         * @env DD_AI_GUARD_ENDPOINT
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        endpoint?: string,
        /**
         * Timeout used in calls to the AI Guard REST API in milliseconds (default 5000)
         * @env DD_AI_GUARD_TIMEOUT
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        timeout?: number,
        /**
         * Maximum number of conversational messages allowed to be set in the meta-struct
         * @env DD_AI_GUARD_MAX_MESSAGES_LENGTH
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        maxMessagesLength?: number,
        /**
         * Whether AI Guard applies backend-provided sensitive-data redaction replacements.
         * @default true
         * @env DD_AI_GUARD_REDACTION_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        redactionEnabled?: boolean,
        /**
         * Whether the AI Guard OpenAI integration identifies the MCP servers of the tool calls it evaluates,
         * and adds them to those evaluations: the provider-managed servers of the model request, and the
         * client-managed servers whose tools `@modelcontextprotocol/sdk` 1.27.1 or later clients list.
         * When `false`, MCP tool calls are evaluated as ordinary tool calls.
         * @default true
         * @env DD_AI_GUARD_MCP_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        mcpEnabled?: boolean,
        /**
         * Max size of the content property set in the meta-struct
         * @env DD_AI_GUARD_MAX_CONTENT_SIZE
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        maxContentSize?: number
      }

      /**
       * Configuration for Feature Flagging & Experimentation.
       */
      flaggingProvider?: {
        /**
         * Legacy feature flagging provider switch.
         * When the stable Feature Flags configuration is unset, true selects Agent Remote Config and false disables
         * the provider.
         *
         * @default false
         * @env DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        enabled?: boolean
        /**
         * Timeout in milliseconds for OpenFeature provider initialization.
         * If configuration is not received within this time, initialization fails. It fails at once when the agentless
         * configuration source cannot start, such as the default endpoint without DD_API_KEY. A pending initialization
         * keeps the process alive until it succeeds or fails.
         * Can be configured via DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS environment variable.
         *
         * @default 30000
         * @env DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        initializationTimeoutMs?: number
        /**
         * Configuration for span enrichment with feature flag evaluation data.
         */
        spanEnrichment?: {
          /**
           * Whether to enable span enrichment with feature flag data.
           * When enabled, feature flag evaluation metadata is attached to APM spans.
           * Can be configured via DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED environment variable.
           *
           * @default false
           * @env DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED
           * Programmatic configuration takes precedence over the environment variables listed above.
           */
          enabled?: boolean
        }
      }
    };

    /**
     * Whether to load all built-in plugins.
     * @deprecated To deactivate plugins, use the specific DD_TRACE_<INTEGRATION>_ENABLED environment variables.
     * @default true
     */
    plugins?: boolean;

    /**
     * Custom logger to be used by the tracer (if debug = true),
     * should support error(), warn(), info(), and debug() methods
     * see https://datadog.github.io/dd-trace-js/#custom-logging
     */
    logger?: {
      error: (err: Error | string) => void;
      warn: (message: string) => void;
      info: (message: string) => void;
      debug: (message: string) => void;
    };

    /**
     * Global tags that should be assigned to every span.
     * @env DD_TAGS, OTEL_RESOURCE_ATTRIBUTES
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    tags?: { [key: string]: any };

    /**
     * Whether to report the hostname of the service host. This is used when the agent is deployed on a different host and cannot determine the hostname automatically.
     * @default false
     * @env DD_TRACE_REPORT_HOSTNAME
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    reportHostname?: boolean

    /**
     * A string representing the minimum tracer log level to use when debug logging is enabled
     * @default 'debug'
     * @env DD_TRACE_LOG_LEVEL, OTEL_LOG_LEVEL
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    logLevel?: 'debug' | 'info' | 'warn' | 'error'

    /**
     * Enables DBM to APM link using tag injection.
     *
     * - `disabled`: No SQL comment is injected (default).
     * - `service`: Injects a SQL comment with service-level tags (database name, service, environment,
     *   host, tracer service, tracer version). Enables DBM–APM correlation without full trace linking.
     * - `full`: Same as `service`, plus a W3C `traceparent` for full distributed trace correlation.
     * - `dynamic_service`: Same as `service`, but also automatically injects the propagation hash
     *   (`ddsh`) when process tags are enabled (`DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED=true`).
     *   This is a convenience shorthand for `service` + `DD_DBM_INJECT_SQL_BASEHASH=true`.
     *
     * @default 'disabled'
     * @env DD_DBM_PROPAGATION_MODE
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    dbmPropagationMode?: 'disabled' | 'service' | 'full' | 'dynamic_service'

    /**
     * Whether to enable Data Streams Monitoring.
     * Can also be enabled via the DD_DATA_STREAMS_ENABLED environment variable.
     * When not provided, the value of DD_DATA_STREAMS_ENABLED is used.
     * @default false
     * @env DD_DATA_STREAMS_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    dsmEnabled?: boolean

    /**
     * Configuration for Database Monitoring (DBM).
     */
    dbm?: {
      /**
       * Controls whether to inject the SQL base hash (propagation hash) in DBM SQL comments.
       * This option requires DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED=true to take effect.
       * The propagation hash enables correlation between traces and database operations.
       * @default false
       * @env DD_DBM_INJECT_SQL_BASEHASH
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      injectSqlBaseHash?: boolean
    }

    /**
     * Configuration of the AppSec protection. Can be a boolean as an alias to `appsec.enabled`.
     */
    appsec?: boolean | {
      /**
       * Whether to enable AppSec.
       * @default false
       * @env DD_APPSEC_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enabled?: boolean,

      /**
       * Specifies a path to a custom rules file.
       * @env DD_APPSEC_RULES
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      rules?: string,

      /**
       * Controls the maximum amount of traces sampled by AppSec attacks, per second.
       * @default 100
       * @env DD_APPSEC_TRACE_RATE_LIMIT
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      rateLimit?: number,

      /**
       * Controls the maximum amount of time in microseconds the WAF is allowed to run synchronously for.
       * @default 5000
       * @env DD_APPSEC_WAF_TIMEOUT
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      wafTimeout?: number,

      /**
       * Specifies a regex that will redact sensitive data by its key in attack reports.
       * @env DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      obfuscatorKeyRegex?: string,

      /**
       * Specifies a regex that will redact sensitive data by its value in attack reports.
       * @env DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      obfuscatorValueRegex?: string,

      /**
       * Specifies a path to a custom blocking template html file.
       * @env DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      blockedTemplateHtml?: string,

      /**
       * Specifies a path to a custom blocking template json file.
       * @env DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      blockedTemplateJson?: string,

      /**
       * Specifies a path to a custom blocking template json file for graphql requests
       * @env DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      blockedTemplateGraphql?: string,

      /**
       * Controls the automated user event tracking configuration
       */
      eventTracking?: {
        /**
         * Controls the automated user tracking mode for user IDs and logins collections. Possible values:
         * *  'anonymous': will hash user IDs and user logins before collecting them
         * *  'anon': alias for 'anonymous'
         * *  'safe': deprecated alias for 'anonymous'
         *
         * *  'identification': will collect user IDs and logins without redaction
         * *  'ident': alias for 'identification'
         * *  'extended': deprecated alias for 'identification'
         *
         * *  'disabled': will not collect user IDs and logins
         *
         * Unknown values will be considered as 'disabled'
         * @default 'identification'
         * @env DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        mode?:
          'anonymous' | 'anon' | 'safe' |
          'identification' | 'ident' | 'extended' |
          'disabled'
      },
      /**
       * Configuration for Api Security
       */
      apiSecurity?: {
        /** Whether to enable Api Security.
         * @default true
         * @env DD_API_SECURITY_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        enabled?: boolean,

        /** Whether to enable endpoint collection for API Security.
         * @default true
         * @env DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        endpointCollectionEnabled?: boolean,

        /** Maximum number of endpoints that can be serialized per message.
         * @default 300
         * @env DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        endpointCollectionMessageLimit?: number,
      },
      /**
       * Configuration for RASP
       */
      rasp?: {
        /** Whether to enable RASP.
         * @default false
         * @env DD_APPSEC_RASP_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        enabled?: boolean,
      },
      /**
       * Configuration for stack trace reporting
       */
      stackTrace?: {
        /** Whether to enable stack trace reporting.
         * @default true
         * @env DD_APPSEC_STACK_TRACE_ENABLED
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        enabled?: boolean,

        /** Specifies the maximum number of stack traces to be reported.
         * @default 2
         * @env DD_APPSEC_MAX_STACK_TRACES
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        maxStackTraces?: number,

        /** Specifies the maximum depth of a stack trace to be reported.
         * @default 32
         * @env DD_APPSEC_MAX_STACK_TRACE_DEPTH
         * Programmatic configuration takes precedence over the environment variables listed above.
         */
        maxDepth?: number,
      },
    }

    /**
     * Configuration for Code Origin for Spans.
     */
    codeOriginForSpans?: {
      /**
       * Whether to enable Code Origin for Spans.
       * @default true
       * @env DD_CODE_ORIGIN_FOR_SPANS_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enabled?: boolean

      experimental?: {
        exit_spans?: {
          /**
           * Whether to attach code origin data to exit spans.
           * @default false
           * @env DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED
           * Programmatic configuration takes precedence over the environment variables listed above.
           */
          enabled?: boolean
        }
      }
    }

    /**
     * Configuration of the IAST. Can be a boolean as an alias to `iast.enabled`.
     */
    iast?: boolean | IastOptions

    /**
     * Configuration of ASM Remote Configuration
     */
    remoteConfig?: {
      /**
       * Specifies the remote configuration polling interval in seconds
       * @default 5
       * @env DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      pollInterval?: number,
    }

    /**
     * Whether to enable client IP collection from relevant IP headers
     * @default false
     * @env DD_TRACE_CLIENT_IP_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    clientIpEnabled?: boolean

    /**
     * Custom header name to source the http.client_ip tag from.
     * @env DD_TRACE_CLIENT_IP_HEADER
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    clientIpHeader?: string,

    /**
     * The selection and priority order of context propagation injection and extraction mechanisms.
     * @env DD_TRACE_PROPAGATION_STYLE, DD_TRACE_PROPAGATION_STYLE_INJECT, DD_TRACE_PROPAGATION_STYLE_EXTRACT
     * Also configurable via OTEL_PROPAGATORS when DD-specific propagation vars are not set.
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    tracePropagationStyle?: string[] | PropagationStyle

    /**
     * Cloud payload report as tags
     */
    cloudPayloadTagging?: {
      /**
       *  Additional JSONPath queries to replace with `redacted` in request payloads
       *  Undefined or invalid JSONPath queries disable the feature for requests.
       * @env DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      request?: string,
      /**
       *  Additional JSONPath queries to replace with `redacted` in response payloads
       *  Undefined or invalid JSONPath queries disable the feature for responses.
       * @env DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      response?: string,
      /**
       *  Maximum depth of payload traversal for tags
       * @env DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      maxDepth?: number
    }

    /**
     * Configuration enabling LLM Observability. Enablement is superseded by the DD_LLMOBS_ENABLED environment variable.
     * @env DD_LLMOBS_ENABLED
     * The environment variable listed above takes precedence over programmatic configuration.
     */
    llmobs?: llmobs.LLMObsEnableOptions

    /**
     * Configuration for Dynamic Instrumentation (Live Debugging).
     */
    dynamicInstrumentation?: {
      /**
       * Whether to enable Dynamic Instrumentation.
       * @default false
       * @env DD_DYNAMIC_INSTRUMENTATION_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enabled?: boolean

      /**
       * Path to a custom probes configuration file.
       * @env DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      probeFile?: string

      /**
       * Timeout in milliseconds for capturing variable values.
       * @default 15
       * @env DD_DYNAMIC_INSTRUMENTATION_CAPTURE_TIMEOUT_MS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      captureTimeoutMs?: number

      /**
       * Time budget in milliseconds for evaluating a probe's condition, log message template and capture expressions.
       * An evaluation that exceeds the budget is reported as an evaluation error and the probe is not evaluated again
       * for a while.
       * @default 50
       * @env DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      evaluationTimeoutMs?: number

      /**
       * Interval in seconds between uploads of probe data.
       * @default 1
       * @env DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      uploadIntervalSeconds?: number

      /**
       * List of identifier names to redact in captured data.
       * These are added to the built-in default list, which always applies.
       * See {@link https://github.com/DataDog/dd-trace-js/blob/master/packages/dd-trace/src/debugger/devtools_client/snapshot/redaction.js | redaction.js}
       * for the default identifiers.
       * To avoid redacting some of those built-in identifiers, use
       * {@link redactionExcludedIdentifiers}.
       * @default []
       * @env DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      redactedIdentifiers?: string[]

      /**
       * List of identifier names to exclude from redaction.
       * Use this to avoid redacting some of the built-in identifiers (see
       * {@link redactedIdentifiers}).
       * @default []
       * @env DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      redactionExcludedIdentifiers?: string[]
    }

    /**
     * Maximum size in bytes for serialized baggage items.
     * @default 8192
     * @env DD_TRACE_BAGGAGE_MAX_BYTES
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    baggageMaxBytes?: number

    /**
     * Maximum number of baggage items allowed on a context.
     * @default 64
     * @env DD_TRACE_BAGGAGE_MAX_ITEMS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    baggageMaxItems?: number

    /**
     * Header tags (key-value pairs comma separated) to extract and attach to spans.
     * TODO: In the next major version, this will become an object.
     * @env DD_TRACE_HEADER_TAGS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    headerTags?: string[]

    /**
     * Whether to use Datadog legacy baggage extraction and injection behavior.
     * @default true
     * @env DD_TRACE_LEGACY_BAGGAGE_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    legacyBaggageEnabled?: boolean

    /**
     * Whether middleware spans should be created.
     * @default true
     * @env DD_TRACE_MIDDLEWARE_TRACING_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    middlewareTracingEnabled?: boolean

    /**
     * Whether to enable OpenAI log collection.
     * @default false
     * @env DD_OPENAI_LOGS_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    openAiLogsEnabled?: boolean

    /**
     * Peer service name remapping rules.
     * @env DD_TRACE_PEER_SERVICE_MAPPING
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    peerServiceMapping?: { [key: string]: string }

    /**
     * Controls the naming schema version used for spans.
     * @default 'v0'
     * @env DD_TRACE_SPAN_ATTRIBUTE_SCHEMA
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    spanAttributeSchema?: 'v0' | 'v1'

    /**
     * Whether to compute peer.service tags automatically.
     * @default false
     * @env DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    spanComputePeerService?: boolean

    /**
     * Whether to remove integration names from service names under the active schema.
     * @default false
     * @env DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    spanRemoveIntegrationFromService?: boolean

    /**
     * Whether to enable client-side stats computation.
     * @default false
     * @env DD_TRACE_STATS_COMPUTATION_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    stats?: boolean

    /**
     * Whether to generate 128-bit trace IDs.
     * @default true
     * @env DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    traceId128BitGenerationEnabled?: boolean

    /**
     * Whether to include the high 64 bits of 128-bit trace IDs in logs.
     * @default true
     * @env DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    traceId128BitLoggingEnabled?: boolean

    /**
     * Whether websocket message spans should be created.
     * @default true
     * @env DD_TRACE_WEBSOCKET_MESSAGES_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    traceWebsocketMessagesEnabled?: boolean

    /**
     * Whether websocket message spans should inherit sampling decisions.
     * @default true
     * @env DD_TRACE_WEBSOCKET_MESSAGES_INHERIT_SAMPLING
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    traceWebsocketMessagesInheritSampling?: boolean

    /**
     * Whether websocket message spans should start separate traces.
     * @default true
     * @env DD_TRACE_WEBSOCKET_MESSAGES_SEPARATE_TRACES
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    traceWebsocketMessagesSeparateTraces?: boolean

  }

  /**
   * User object that can be passed to `tracer.setUser()`.
   */
  export interface User {
    /**
     * Unique identifier of the user.
     * Mandatory.
     */
    id: string,

    /**
     * Email of the user.
     */
    email?: string,

    /**
     * User-friendly name of the user.
     */
    name?: string,

    /**
     * Session ID of the user.
     */
    session_id?: string,

    /**
     * Role the user is making the request under.
     */
    role?: string,

    /**
     * Scopes or granted authorizations the user currently possesses.
     * The value could come from the scope associated with an OAuth2
     * Access Token or an attribute value in a SAML 2 Assertion.
     */
    scope?: string,

    /**
     * Custom fields to attach to the user (RBAC, Oauth, etc...).
     */
    [key: string]: string | undefined
  }

  export interface DogStatsD {
    /**
     * Increments a metric by the specified value, optionally specifying tags.
     * @param stat The dot-separated metric name.
     * @param value The amount to increment the stat by.
     * @param tags Tags to pass along, such as `{ foo: 'bar' }`. Values are combined with config.tags.
     */
    increment(stat: string, value?: number, tags?: Record<string, string|number> | string[]): void

    /**
     * Decrements a metric by the specified value, optionally specifying tags.
     * @param stat The dot-separated metric name.
     * @param value The amount to decrement the stat by.
     * @param tags Tags to pass along, such as `{ foo: 'bar' }`. Values are combined with config.tags.
     */
    decrement(stat: string, value?: number, tags?: Record<string, string|number> | string[]): void

    /**
     * Sets a distribution value, optionally specifying tags.
     * @param stat The dot-separated metric name.
     * @param value The amount to increment the stat by.
     * @param tags Tags to pass along, such as `{ foo: 'bar' }`. Values are combined with config.tags.
     */
    distribution(stat: string, value?: number, tags?: Record<string, string|number> | string[]): void

    /**
     * Sets a gauge value, optionally specifying tags.
     * @param stat The dot-separated metric name.
     * @param value The amount to increment the stat by.
     * @param tags Tags to pass along, such as `{ foo: 'bar' }`. Values are combined with config.tags.
     */
    gauge(stat: string, value?: number, tags?: Record<string, string|number> | string[]): void

    /**
     * Sets a histogram value, optionally specifying tags.
     * @param stat The dot-separated metric name.
     * @param value The amount to increment the stat by.
     * @param tags Tags to pass along, such as `{ foo: 'bar' }`. Values are combined with config.tags.
     */
    histogram(stat: string, value?: number, tags?: Record<string, string|number> | string[]): void

    /**
     * Forces any unsent metrics to be sent
     *
     * @beta This method is experimental and could be removed in future versions.
     */
    flush(): void
  }

  /**
   * Manual Data Streams Monitoring checkpointer API.
   */
  export interface DataStreamsCheckpointer {
    /**
     * Sets a produce checkpoint and injects the DSM context into the provided carrier.
     * @param type The streaming technology (e.g., kafka, kinesis, sns).
     * @param target The target of data (topic, exchange, stream name).
     * @param carrier The carrier object to inject DSM context into.
     */
    setProduceCheckpoint (type: string, target: string, carrier: any): void;

    /**
     * Sets a consume checkpoint and extracts DSM context from the provided carrier.
     * @param type The streaming technology (e.g., kafka, kinesis, sns).
     * @param source The source of data (topic, exchange, stream name).
     * @param carrier The carrier object to extract DSM context from.
     * @param manualCheckpoint Whether this checkpoint was manually set. Defaults to true.
     * @returns The DSM context associated with the current pathway.
     */
    setConsumeCheckpoint (type: string, source: string, carrier: any, manualCheckpoint?: boolean): any;

    /**
     * Records a transaction ID at a named checkpoint without pathway propagation.
     * Tags the active span (or the provided span) with dsm.transaction.id and dsm.transaction.checkpoint.
     * @param transactionId The unique transaction identifier (truncated to 255 UTF-8 bytes).
     * @param checkpointName The logical checkpoint name (stable 1-byte ID per process lifetime).
     * @param span The span to tag. Defaults to the currently active span.
     */
    trackTransaction(transactionId: string, checkpointName: string, span?: Span | null): void;
  }

  export interface EventTrackingV2 {
    /**
     * Links a successful login event to the current trace. Will link the passed user to the current trace with Appsec.setUser() internally.
     * @param {string} login The login key (username, email...) used by the user to authenticate.
     * @param {User} user Properties of the authenticated user. Accepts custom fields. Can be null.
     * @param {any} metadata Custom fields to link to the login success event.
     */
    trackUserLoginSuccess(login: string, user?: User | null, metadata?: any): void;

    /**
     * Links a successful login event to the current trace. Will link the passed user to the current trace with Appsec.setUser() internally.
     * @param {string} login The login key (username, email...) used by the user to authenticate.
     * @param {string} userId Identifier of the authenticated user.
     * @param {any} metadata Custom fields to link to the login success event.
     */
    trackUserLoginSuccess(login: string, userId: string, metadata?: any): void;

    /**
     * Links a failed login event to the current trace.
     * @param {string} login The login key (username, email...) used by the user to authenticate.
     * @param {boolean} exists If the user exists.
     * @param {any} metadata Custom fields to link to the login failure event.
     */
    trackUserLoginFailure(login: string, exists: boolean, metadata?: any): void;

    /**
     * Links a failed login event to the current trace.
     * @param {string} login The login key (username, email...) used by the user to authenticate.
     * @param {any} metadata Custom fields to link to the login failure event.
     */
    trackUserLoginFailure(login: string, metadata?: any): void;
  }

  export interface Profiling {
    /**
     * Declares the set of custom label keys that will be used with
     * {@link runWithLabels}. This is used for profile upload metadata
     * (so the Datadog UI knows which keys to index for filtering) and
     * for pprof serialization optimization.
     *
     * @param keys Custom label key names.
     */
    setCustomLabelKeys(keys: Iterable<string>): void;

    /**
     * Runs a function with custom profiling labels attached to all wall profiler
     * samples taken during its execution. Labels are key-value pairs that appear
     * in the pprof output and can be used to filter flame graphs in the Datadog UI.
     *
     * Requires AsyncContextFrame (ACF) to be enabled. Supports nesting: inner
     * calls merge labels with outer calls, with inner values taking precedence.
     *
     * When profiling is not enabled or ACF is not active, the function is still
     * called but labels are silently dropped.
     *
     * @param labels Custom labels to attach to profiler samples.
     * @param fn Function to execute with the labels.
     * @returns The return value of fn.
     */
    runWithLabels<T>(labels: Record<string, string | number>, fn: () => T): T;
  }

  export interface Appsec {
    /**
     * Links a successful login event to the current trace. Will link the passed user to the current trace with Appsec.setUser() internally.
     * @param {User} user Properties of the authenticated user. Accepts custom fields.
     * @param {[key: string]: string} metadata Custom fields to link to the login success event.
     *
     * @beta This method is in beta and could change in future versions.
     *
     * @deprecated In favor of eventTrackingV2.trackUserLoginSuccess
     */
    trackUserLoginSuccessEvent(user: User, metadata?: { [key: string]: string }): void

    /**
     * Links a failed login event to the current trace.
     * @param {string} userId The user id of the attempted login.
     * @param {boolean} exists If the user id exists.
     * @param {[key: string]: string} metadata Custom fields to link to the login failure event.
     *
     * @beta This method is in beta and could change in future versions.
     *
     * @deprecated In favor of eventTrackingV2.trackUserLoginFailure
     */
    trackUserLoginFailureEvent(userId: string, exists: boolean, metadata?: { [key: string]: string }): void

    /**
     * Links a custom event to the current trace.
     * @param {string} eventName The name of the event.
     * @param {[key: string]: string} metadata Custom fields to link to the event.
     *
     * @beta This method is in beta and could change in future versions.
     */
    trackCustomEvent(eventName: string, metadata?: { [key: string]: string }): void

    /**
     * Checks if the passed user should be blocked according to AppSec rules.
     * If no user is linked to the current trace, will link the passed user to it.
     * @param {User} user Properties of the authenticated user. Accepts custom fields.
     * @return {boolean} Indicates whether the user should be blocked.
     *
     * @beta This method is in beta and could change in the future
     */
    isUserBlocked(user: User): boolean

    /**
     * Sends a "blocked" template response based on the request accept header and ends the response.
     * **You should stop processing the request after calling this function!**
     * @param {IncomingMessage} req Can be passed to force which request to act on. Optional.
     * @param {OutgoingMessage} res Can be passed to force which response to act on. Optional.
     * @return {boolean} Indicates if the action was successful.
     *
     * @beta This method is in beta and could change in the future
     */
    blockRequest(req?: IncomingMessage, res?: OutgoingMessage): boolean

    /**
     * Links an authenticated user to the current trace.
     * @param {User} user Properties of the authenticated user. Accepts custom fields.
     *
     * @beta This method is in beta and could change in the future
     */
    setUser(user: User): void

    eventTrackingV2: EventTrackingV2
  }

  /**
   * Flagging Provider (OpenFeature-compatible).
   *
   * Wraps @datadog/openfeature-node-server with agentless and Agent Remote Config delivery.
   * Implements the OpenFeature Provider interface for flag evaluation.
   */
  export interface OpenFeatureProvider {
    /**
     * Metadata about this provider.
     */
    metadata: { name: string; [key: string]: any };

    /**
     * Resolves a boolean flag value.
     *
     * @param flagKey The key of the flag to evaluate
     * @param defaultValue The default value to return if evaluation fails
     * @param context Evaluation context (e.g., user attributes)
     * @param logger Optional logger instance
     * @returns Promise resolving to evaluation result with value and reason
     */
    resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: object, logger: object): Promise<{ value: boolean; reason?: string; [key: string]: any }>;

    /**
     * Resolves a string flag value.
     *
     * @param flagKey The key of the flag to evaluate
     * @param defaultValue The default value to return if evaluation fails
     * @param context Evaluation context (e.g., user attributes)
     * @param logger Optional logger instance
     * @returns Promise resolving to evaluation result with value and reason
     */
    resolveStringEvaluation(flagKey: string, defaultValue: string, context: object, logger: object): Promise<{ value: string; reason?: string; [key: string]: any }>;

    /**
     * Resolves a number flag value.
     *
     * @param flagKey The key of the flag to evaluate
     * @param defaultValue The default value to return if evaluation fails
     * @param context Evaluation context (e.g., user attributes)
     * @param logger Optional logger instance
     * @returns Promise resolving to evaluation result with value and reason
     */
    resolveNumberEvaluation(flagKey: string, defaultValue: number, context: object, logger: object): Promise<{ value: number; reason?: string; [key: string]: any }>;

    /**
     * Resolves an object flag value.
     *
     * @param flagKey The key of the flag to evaluate
     * @param defaultValue The default value to return if evaluation fails
     * @param context Evaluation context (e.g., user attributes)
     * @param logger Optional logger instance
     * @returns Promise resolving to evaluation result with value and reason
     */
    resolveObjectEvaluation<T = any>(flagKey: string, defaultValue: T, context: object, logger: object): Promise<{ value: T; reason?: string; [key: string]: any }>;
  }

  export namespace aiguard {

    /**
     * Represents a tool call made by an AI assistant in an agentic workflow.
     */
    export interface ToolCall {
      /**
       * Unique identifier for this specific tool call instance used to correlate the call with its response.
       */
      id: string;
      /**
       * Details about the function being invoked.
       */
      function: {
        /**
         * The name of the tool/function to be called.
         */
        name: string;
        /**
         * String containing the arguments to pass to the tool.
         */
        arguments: string;
      };
      /**
       * Set when the tool call runs an MCP tool: references an entry of the `mcpServers` evaluate option of the
       * same request. Ordinary tool calls omit it.
       */
      mcp?: {
        /**
         * The `id` of the MCP server entry of the tool, in the `mcpServers` of the same request.
         */
        server_id: string;
      };
    }

    /**
     * An MCP server referenced by the `mcp.server_id` of tool calls, sent in the `mcpServers` evaluate option.
     * The SDK sends these values to AI Guard and stores them on the AI Guard span as given, without redaction:
     * remove any credential before passing them.
     */
    export interface McpServer {
      /**
       * Server ID that the tool calls of the same request reference with `mcp.server_id`. Any ID that is unique in
       * the request works, for example `mcp_1` or a hash: the ID only joins the tool calls of one request to their
       * entry and does not identify the server across requests. Policies identify the server from its `url`,
       * `command` or `name`.
       */
      id: string;
      /**
       * Who runs the MCP client: `client` when the application runs it, `provider` when the model provider runs it.
       */
      managed_by: 'client' | 'provider';
      /**
       * Transport of the server.
       */
      transport: 'streamable_http' | 'sse' | 'stdio' | 'in_process' | 'unknown';
      /**
       * Configured name or alias of the server.
       */
      name?: string;
      /**
       * Server URL, serialized with the WHATWG URL Standard: scheme, host, port and path. Never pass the user
       * information, query or fragment: many MCP providers put the API key there. For example,
       * `https://u:p@mcp.example.com/mcp?token=t#f` is passed as `https://mcp.example.com/mcp`. Some providers also
       * put the key in the path, as in `https://mcp.example.com/s/<key>/mcp`: then leave out `url` and identify the
       * server by its `name`.
       */
      url?: string;
      /**
       * Program name of a stdio server command: the last path segment of the configured executable, in lowercase and
       * without a `.exe` or `.cmd` suffix. For example, `/Users/alice/.nvm/versions/node/v22.1.0/bin/npx` and
       * `C:\Program Files\nodejs\npx.cmd` are passed as `npx`. Never pass the full path, which can contain the
       * user name.
       */
      command?: string;
      /**
       * Package or module that a stdio server runs, for example `@acme/docs` for `npx -y @acme/docs`. Leave out
       * other arguments, credentials and environment values, which can contain paths, tokens or secrets.
       */
      args?: string[];
      /**
       * The tools that the tool calls of the request call: the function name that the model uses, mapped to the
       * original MCP tool name.
       */
      tools: { [functionName: string]: string };
    }

    /**
     * A structured content part in an AI Guard message.
     */
    export interface ContentPart {
      type: string;
      text?: string;
      image_url?: { url: string };
    }

    /**
     * A conversational message whose content is represented by structured parts.
     */
    export interface ContentPartsMessage {
      role: string;
      content: ContentPart[];
      tool_call_id?: string;
      tool_calls?: ToolCall[];
    }

    /**
     * A standard conversational message exchanged with a Large Language Model (LLM).
     */
    export interface TextMessage {
      /**
       * The role of the message sender in the conversation (e.g.: 'system', 'user', 'assistant').
       */
      role: string;
      /**
       * The textual content of the message.
       */
      content: string;
    }

    /**
     * A message from an AI assistant containing only textual content.
     */
    export interface AssistantTextMessage {
      /**
       * The role identifier, always set to 'assistant'
       */
      role: "assistant";
      /**
       * The textual response content from the assistant.
       */
      content: string;
      /**
       * Explicitly excluded when content is present to maintain type safety.
       */
      tool_calls?: never;
    }

    /**
     * A message from an AI assistant that initiates one or more tool calls.
     */
    export interface AssistantToolCallMessage {
      /**
       * The role identifier, always set to 'assistant'
       */
      role: "assistant";
      /**
       * Array of tool calls that the assistant wants to execute.
       */
      tool_calls: ToolCall[];
      /**
       * Explicitly excluded when tool calls are present to maintain type safety.
       */
      content?: never;
    }

    /**
     * A message containing the result of a tool invocation.
     */
    export interface ToolMessage {
      /**
       * The role identifier, always set to 'tool' for tool execution results.
       */
      role: "tool";
      /**
       * The unique identifier linking this result to the original tool call.
       * Must correspond to a ToolCall.id from a previous AssistantToolCallMessage.
       */
      tool_call_id: string;
      /**
       * The output returned by the tool execution.
       */
      content: string;
    }

    export type Message =
      | TextMessage
      | ContentPartsMessage
      | AssistantTextMessage
      | AssistantToolCallMessage
      | ToolMessage;

    /**
     * A sensitive data replacement the AI Guard service determined for the evaluated conversation.
     */
    export interface RedactionReplacement {
      /**
       * Location of the replaced value within the evaluated conversation (e.g. `messages[0].content`).
       */
      path: string;
      /**
       * The value that replaces the sensitive data found at `path`.
       */
      replacement: string;
    }

    /**
     * The result returned by AI Guard after evaluating a conversation.
     */
    export interface Evaluation {
      /**
       * The security action determined by AI Guard:
       * - 'ALLOW': The conversation is safe to proceed
       * - 'DENY': The current conversation exchange should be blocked
       * - 'ABORT': The full workflow should be terminated immediately
       */
      action: 'ALLOW' | 'DENY' | 'ABORT';
      /**
       * Human-readable explanation for why this action was chosen.
       */
      reason: string;
      /**
       * List of tags associated with the evaluation (e.g. indirect-prompt-injection)
       */
      tags: string[];
      /**
       * Dictionary of tag probabilities (e.g. { indirect-prompt-injection: 0.2, jailbreak-attempt: 0.8 })
       */
      tagProbabilities: { [key: string]: number }
      /**
       * Sensitive Data Scanner findings from the evaluation.
       */
      sds: Object[];
      /**
       * The evaluated conversation, redacted when required by the AI Guard service.
       * This may contain sensitive data when redaction is disabled or no replacement was applied.
       */
      messages: Message[];
      /**
       * The replacements the AI Guard service determined for the evaluated conversation, reported whether or not
       * the tracer applied them. Empty when the service determined no replacement.
       */
      redactionReplacements: RedactionReplacement[];
    }

    /**
     * Error thrown when AI Guard evaluation determines that a conversation should be blocked
     * and the client is configured to enforce blocking mode.
     */
    export interface AIGuardAbortError extends Error {
      /**
       * Human-readable explanation from AI Guard describing why the conversation was blocked.
       */
      reason: string;
      /**
       * List of tags associated with the evaluation (e.g. indirect-prompt-injection)
       */
      tags: string[];
      /**
       * Dictionary of tag probabilities (e.g. { indirect-prompt-injection: 0.2, jailbreak-attempt: 0.8 })
       */
      tagProbabilities: { [key: string]: number }
      /**
       * Sensitive Data Scanner findings from the evaluation.
       */
      sds: Object[];
    }

    /**
     * Error thrown when the AI Guard SDK encounters communication failures or API errors while attempting to
     * evaluate conversations.
     */
    export interface AIGuardClientError extends Error {
      /**
       * Detailed error information returned by the AI Guard API, formatted according to the JSON:API error
       * specification.
       */
      errors?: unknown[];
      /**
       * The underlying error that caused the communication failure, such as network timeouts, connection refused,
       * or JSON parsing errors.
       */
      cause?: Error;
    }

    /**
     * AI Guard security client for evaluating AI conversations.
     */
    export interface AIGuard {
      /**
       * Evaluates a conversation thread.
       *
       * @param messages - Array of conversation messages
       * @param opts - Optional configuration object:
       *   - `block`: When true, throws an exception if evaluation result is not 'ALLOW'
       *              and the AI Guard service has blocking mode enabled (default: false).
       *   - `tags`: Custom tags to set on the AI Guard span. Keys are set verbatim. Keys equal to
       *             `ai_guard` or starting with `ai_guard.` are reserved and ignored. Entries with an
       *             empty key, a key longer than 200 characters, a string value longer than 25000
       *             characters, or a value that is not a string, finite number or boolean are dropped.
       *   - `mcpServers`: The MCP servers that the `mcp.server_id` of the tool calls reference. Sent with the
       *                   messages and reported on the AI Guard span; omitted when empty. The entries are sent
       *                   and stored as given and are not redacted: remove any credential from them first.
       * @returns Promise resolving to an Evaluation with the security decision and reasoning.
       *          The promise rejects with AIGuardAbortError when `opts.block` is true and the evaluation result would block the request.
       *          The promise rejects with AIGuardClientError when communication with the AI Guard service fails.
       */
      evaluate (
        messages: Message[],
        opts?: {
          block?: boolean,
          tags?: { [key: string]: string | number | boolean },
          mcpServers?: McpServer[],
        }
      ): Promise<Evaluation>;
    }
  }

  /** @hidden */
  type anyObject = {
    [key: string]: any;
  };

  /** @hidden */
  interface TransportRequestParams {
    method: string;
    path: string;
    body?: anyObject;
    bulkBody?: anyObject;
    querystring?: anyObject;
  }

  /**
   * The Datadog Scope Manager. This is used for context propagation.
   */
  export interface Scope {
    /**
     * Get the current active span or null if there is none.
     *
     * @returns {Span} The active span.
     */
    active (): Span | null;

    /**
     * Activate a span in the scope of a function.
     *
     * @param {Span} span The span to activate.
     * @param {Function} fn Function that will have the span activated on its scope.
     * @returns The return value of the provided function.
     */
    activate<T> (span: Span, fn: ((...args: any[]) => T)): T;

    /**
     * Binds a target to the provided span, or the active span if omitted.
     *
     * @param {Function|Promise} fn Target that will have the span activated on its scope.
     * @param {Span} [span=scope.active()] The span to activate.
     * @returns The bound target.
     */
    bind<T extends (...args: any[]) => void> (fn: T, span?: Span | null): T;
    bind<V, T extends (...args: any[]) => V> (fn: T, span?: Span | null): T;
    bind<T> (fn: Promise<T>, span?: Span | null): Promise<T>;
  }

  /** @hidden */
  interface Analyzable {
    /**
     * Whether to measure the span. Can also be set to a key-value pair with span
     * names as keys and booleans as values for more granular control.
     */
    measured?: boolean | { [key: string]: boolean };
  }

  export namespace plugins {
    /** @hidden */
    interface Integration {
      /**
       * The service name to be used for this plugin.
       */
      service?: string | any;

      /** Whether to enable the plugin.
       * @default true
       */
      enabled?: boolean;
    }

    /** @hidden */
    interface Instrumentation extends Integration, Analyzable {}

    /** @hidden */
    interface LLMObsIntegration extends Integration {
      /**
       * Whether to capture LLM Observability spans for this integration. When set to `false`,
       * the integration keeps emitting APM spans and propagating trace context, but no LLM
       * Observability spans and no basic `gen_ai.*` APM tags are produced. Useful when another
       * integration already captures the same operation and the payloads would otherwise be
       * stored twice.
       * @default true
       */
      llmobs?: boolean;
    }

    /** @hidden */
    interface DatabaseInstrumentation extends Instrumentation {
      /**
       * Truncate the resource name (e.g. the query) to the given length.
       * When set to `true`, truncates to 5000 characters (matching the
       * Datadog agent's default). When set to a number, truncates to that
       * many characters. This can help prevent large queries from blocking
       * the event loop during trace encoding.
       *
       * @default false
       */
      truncate?: boolean | number;
    }

    /** @hidden */
    interface Http extends Instrumentation {
      /**
       * List of URLs/paths that should be instrumented.
       *
       * Note that when used for an http client the entry represents a full
       * outbound URL (`https://example.org/api/foo`) but when used as a
       * server the entry represents an inbound path (`/api/foo`).
       *
       * @default /^.*$/
       */
      allowlist?: string | RegExp | ((urlOrPath: string) => boolean) | (string | RegExp | ((urlOrPath: string) => boolean))[];

      /**
       * List of URLs/paths that should not be instrumented. Takes precedence over
       * allowlist if a URL matches an entry in both.
       *
       * Note that when used for an http client the entry represents a full
       * outbound URL (`https://example.org/api/foo`) but when used as a
       * server the entry represents an inbound path (`/api/foo`).
       *
       * @default []
       */
      blocklist?: string | RegExp | ((urlOrPath: string) => boolean) | (string | RegExp | ((urlOrPath: string) => boolean))[];

      /**
       * Custom filter function used to decide whether a URL/path is allowed.
       * When provided, this takes precedence over allowlist/blocklist configuration.
       * If not provided, allowlist/blocklist logic will be used instead.
       *
       * @param urlOrPath - The URL or path to filter
       * @returns true to instrument the request, false to skip it
       */
      filter?: (urlOrPath: string) => boolean;

      /**
       * An array of headers to include in the span metadata.
       *
       * @default []
       */
      headers?: string[];

      /**
       * Callback function to determine if there was an error. It should take a
       * status code as its only parameter and return `true` for success or `false`
       * for errors.
       *
       * @default code => code < 500
       */
      validateStatus?: (code: number) => boolean;

      /**
       * Enable injection of tracing headers into requests signed with AWS IAM headers.
       * Disable this if you get AWS signature errors (HTTP 403).
       *
       * @default false
       */
      enablePropagationWithAmazonHeaders?: boolean;
    }

    /** @hidden */
    interface HttpServer extends Http {
      /**
       * Callback function to determine if there was an error. It should take a
       * status code as its only parameter and return `true` for success or `false`
       * for errors.
       *
       * @default code => code < 500
       */
      validateStatus?: (code: number) => boolean;

      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the request span finishes.
         */
        request?: (span?: Span, req?: IncomingMessage, res?: ServerResponse) => any;
      };

      /**
       * Whether to enable instrumentation of <plugin>.middleware spans
       *
       * @default true
       */
      middleware?: boolean;

      /**
       * Whether (or how) to obfuscate querystring values in `http.url`.
       *
       * - `true`: obfuscate all values
       * - `false`: disable obfuscation
       * - `string`: regex string used to obfuscate matching values (empty string disables)
       * - `RegExp`: regex used to obfuscate matching values
       */
      queryStringObfuscation?: boolean | string | RegExp;

      /**
       * Whether to enable resource renaming when the framework route is unavailable.
       */
      resourceRenamingEnabled?: boolean;
    }

    /** @hidden */
    interface HttpClient extends Http {
      /**
       * Use the remote endpoint host as the service name instead of the default.
       *
       * @default false
       */
      splitByDomain?: boolean;

      /**
       * Callback function to determine if there was an error. It should take a
       * status code as its only parameter and return `true` for success or `false`
       * for errors.
       *
       * @default code => code < 400 || code >= 500
       */
      validateStatus?: (code: number) => boolean;

      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the request span finishes.
         */
        request?: (span?: Span, req?: ClientRequest, res?: IncomingMessage) => any;
      };

      /**
       * List of urls to which propagation headers should not be injected
       */
      propagationBlocklist?: string | RegExp | ((url: string) => boolean) | (string | RegExp | ((url: string) => boolean))[];
    }

    /** @hidden */
    interface Http2Client extends Http {
      /**
       * Use the remote endpoint host as the service name instead of the default.
       *
       * @default false
       */
      splitByDomain?: boolean;

      /**
       * Callback function to determine if there was an error. It should take a
       * status code as its only parameter and return `true` for success or `false`
       * for errors.
       *
       * @default code => code < 400 || code >= 500
       */
      validateStatus?: (code: number) => boolean;
    }

    /** @hidden */
    interface Http2Server extends Http {
      /**
       * Callback function to determine if there was an error. It should take a
       * status code as its only parameter and return `true` for success or `false`
       * for errors.
       *
       * @default code => code < 500
       */
      validateStatus?: (code: number) => boolean;
      /**
       * Whether (or how) to obfuscate querystring values in `http.url`.
       *
       * - `true`: obfuscate all values
       * - `false`: disable obfuscation
       * - `string`: regex string used to obfuscate matching values (empty string disables)
       * - `RegExp`: regex used to obfuscate matching values
       */
      queryStringObfuscation?: boolean | string | RegExp;

      /**
       * Whether to enable resource renaming when the framework route is unavailable.
       */
      resourceRenamingEnabled?: boolean;
    }

    /** @hidden */
    interface Grpc extends Instrumentation {
      /**
       * An array of metadata entries to record. Can also be a callback that returns
       * the key/value pairs to record. For example, using
       * `variables => variables` would record all variables.
       */
      metadata?: string[] | ((variables: { [key: string]: any }) => { [key: string]: any });
    }

    /** @hidden */
    interface Moleculer extends Instrumentation {
      /**
       * Whether to include context meta as tags.
       *
       * @default false
       */
      meta?: boolean;
    }

    /** @hidden */
    interface Prisma extends DatabaseInstrumentation {}

    /** @hidden */
    interface PrismaClient extends Prisma {}

    /** @hidden */
    interface PrismaEngine extends Prisma {}

    /**
     * This plugin automatically instruments the
     * [aerospike](https://github.com/aerospike/aerospike-client-nodejs) for module versions >= v3.16.2.
     */
    interface aerospike extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [Vercel AI SDK](https://ai-sdk.dev/docs/introduction) module.
     */
    interface ai extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [amqp10](https://github.com/noodlefrenzy/node-amqp10) module.
     */
    interface amqp10 extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [amqplib](https://github.com/squaremo/amqp.node) module.
     */
    interface amqplib extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [anthropic](https://www.npmjs.com/package/@anthropic-ai/sdk) module.
     */
    interface anthropic extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [@anthropic-ai/claude-agent-sdk](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) module.
     */
    interface claude_agent_sdk extends Instrumentation, LLMObsIntegration {}

    /**
     * Currently this plugin automatically instruments
     * [@apollo/gateway](https://github.com/apollographql/federation) for module versions >= v2.3.0.
     * This module uses graphql operations to service requests & thus generates graphql spans.
     * We recommend disabling the graphql plugin if you only want to trace @apollo/gateway
     */
    interface apollo extends Instrumentation {
      /**
       * Whether to include the source of the operation within the query as a tag
       * on every span. This may contain sensitive information and should only be
       * enabled if sensitive data is always sent as variables and not in the
       * query text.
       *
       * @default false
       */
      source?: boolean;

      /**
       * Whether to enable signature calculation for the resource name. This can
       * be disabled if your apollo/gateway operations always have a name. Note that when
       * disabled all queries will need to be named for this to work properly.
       *
       * @default true
       */
      signature?: boolean;

      /**
       * An object of optional callbacks to be executed during the respective
       * phase of an Apollo Gateway operation. Undefined callbacks default to a
       * noop function.
       *
       * @default {}
       */
      hooks?: {
        request?: (span?: Span, ctx?: any) => void;
        validate?: (span?: Span, ctx?: any) => void;
        plan?: (span?: Span, ctx?: any) => void;
        execute?: (span?: Span, ctx?: any) => void;
        fetch?: (span?: Span, ctx?: any) => void;
        postprocessing?: (span?: Span, ctx?: any) => void;
      };
    }

    /**
     * This plugin automatically instruments the
     * [async-mutex](https://github.com/DirtyHairy/async-mutex) module.
     */
    interface async_mutex extends Instrumentation {}

    /**
     * This plugin automatically patches the [avsc](https://github.com/mtth/avsc) module
     * to collect avro message schemas when Datastreams Monitoring is enabled.
     */
    interface avsc extends Integration {}

    /**
     * This plugin automatically instruments the
     * [aws-durable-execution-sdk-js](https://github.com/aws/aws-durable-execution-sdk-js) module.
     */
    interface aws_durable_execution_sdk_js extends Integration {}

    /** Configuration for AWS Lambda invocation instrumentation in Lambda runtimes. */
    interface aws_lambda extends Instrumentation {
      /** @default true @env DD_TRACE_AWS_SERVICE_REPRESENTATION_ENABLED */
      serviceRepresentationEnabled?: boolean;
      /** @default true @env DD_ENHANCED_METRICS */
      enhancedMetrics?: boolean;
      /** @default false @env DD_CAPTURE_LAMBDA_PAYLOAD */
      captureLambdaPayload?: boolean;
      /** @default 10 @env DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH */
      captureLambdaPayloadMaxDepth?: number;
      /** @default true @env DD_TRACE_MANAGED_SERVICES */
      createInferredSpan?: boolean;
      /** @default false @env DD_MERGE_XRAY_TRACES */
      mergeXrayTraces?: boolean;
      /** @default true @env DD_ENCODE_AUTHORIZER_CONTEXT */
      encodeAuthorizerContext?: boolean;
      /** @default true @env DD_DECODE_AUTHORIZER_CONTEXT */
      decodeAuthorizerContext?: boolean;
      /** @default true @env DD_COLD_START_TRACING */
      coldStartTracing?: boolean;
      /** @default 3 @env DD_MIN_COLD_START_DURATION */
      minColdStartTraceDurationMs?: number;
      /** @default './opentracing/tracer' @env DD_COLD_START_TRACE_SKIP_LIB */
      coldStartTraceSkipLib?: string;
      /** @default false @env DD_FLUSH_TO_LOG */
      logForwarding?: boolean;
      /** Defaults to true in AWS GovCloud regions. @env DD_LAMBDA_FIPS_MODE */
      fipsMode?: boolean;
      /** @env DD_KMS_API_KEY */
      apiKeyKms?: string;
      /** @env DD_API_KEY_SECRET_ARN */
      apiKeySecretArn?: string;
      /** @default true @env DD_TRACE_AWS_ADD_SPAN_POINTERS */
      addSpanPointers?: boolean;
      /** @default false @env DD_DATA_STREAMS_ENABLED */
      dataStreamsEnabled?: boolean;
      /** Force a second wrapper even when the handler carries the shared wrapped marker. */
      forceWrap?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [aws-sdk](https://github.com/aws/aws-sdk-js) module.
     */
    interface aws_sdk extends Instrumentation, LLMObsIntegration {
      /**
       * The service name to be used for this plugin. When a function is used it is called with the AWS
       * request parameters (e.g. `{ TableName }` for DynamoDB, `{ Bucket }` for S3) and its return value
       * is used as the service name. Returning a nullish value falls back to the default service name, so
       * individual resources can be mapped without renaming every call to the service.
       */
      service?: string | ((params: anyObject) => string | undefined | null);

      /**
       * Whether to inject all messages during batch AWS SQS, Kinesis, and SNS send operations. Normal
       * behavior is to inject the first message in batch send operations.
       * @default false
       */
      batchPropagationEnabled?: boolean;

      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the aws span finishes.
         */
        request?: (span?: Span, response?: anyObject) => any;
      };

      /**
       * Configuration for individual services to enable/disable them. Message
       * queue services can also configure the producer and consumer individually
       * by passing an object with a `producer` and `consumer` properties. The
       * list of valid service keys is in the service-specific section of
       * https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/Config.html
       */
      [key: string]: boolean | Object | undefined;
    }

    /**
     * This plugin automatically instruments the
     * @azure/cosmos module
     */
    interface azure_cosmos extends Integration {}

    /**
     * This plugin automatically instruments the
     * @azure/event-hubs module
     */
    interface azure_event_hubs extends Integration {}

    /**
     * This plugin automatically instruments the
     * @azure/functions module.
    */
    interface azure_functions extends Instrumentation {
      /**
       * Whether to enable resource renaming when the framework route is unavailable.
       */
      resourceRenamingEnabled?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * @azure/service-bus module
     */
    interface azure_service_bus extends Integration {}

    /**
     * This plugin automatically instruments the
     * durable-functions module
     */
      interface azure_durable_functions extends Integration {}

    /**
     * This plugin patches the [browser-bunyan](https://github.com/philmander/browser-bunyan)
     * to automatically inject trace identifiers in log records when the
     * {@link TracerOptions.logInjection | logInjection} option is enabled
     * on the tracer.
     */
    interface browser_bunyan extends Integration {}

    /**
     * This plugin automatically instruments the
     * [bullmq](https://www.npmjs.com/package/bullmq) message queue library.
     */
    interface bullmq extends Instrumentation {
      /**
       * Filter applied to BullMQ producer operations (`Queue.add`, `Queue.addBulk`,
       * `FlowProducer.add`). Return `false` to skip span creation, trace context
       * injection, and DSM checkpoint handling for the matching job. Consumer-side
       * (`Worker`) instrumentation is unaffected.
       *
       * @param job.name - The BullMQ job name.
       * @param job.data - The BullMQ job data.
       * @param job.opts - The BullMQ job options.
       * @param job.queueName - The name of the queue the job is being added to.
       * @returns true to instrument the producer operation, false to skip it.
       */
      producerFilter?: (job: { name?: string; data?: unknown; opts?: unknown; queueName?: string }) => boolean;
    }

    /**
     * This plugin patches the [bunyan](https://github.com/trentm/node-bunyan)
     * to automatically inject trace identifiers in log records when the
     * {@link TracerOptions.logInjection | logInjection} option is enabled
     * on the tracer.
     */
    interface bunyan extends Integration {}

    /**
     * This plugin automatically instruments the
     * [cassandra-driver](https://github.com/datastax/nodejs-driver) module.
     */
    interface cassandra_driver extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [child_process](https://nodejs.org/api/child_process.html) module.
     */
    interface child_process extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [confluentinc-kafka-javascript](https://github.com/confluentinc/confluent-kafka-js) module.
     */
    interface confluentinc_kafka_javascript extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [connect](https://github.com/senchalabs/connect) module.
     */
    interface connect extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [couchbase](https://www.npmjs.com/package/couchbase) module.
     */
    interface couchbase extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [cucumber](https://www.npmjs.com/package/@cucumber/cucumber) module.
     */
    interface cucumber extends Integration {}

    /**
     * This plugin automatically instruments the
     * [cypress](https://github.com/cypress-io/cypress) module.
     */
    interface cypress extends Integration {}

    /**
     * This plugin automatically instruments the
     * [dns](https://nodejs.org/api/dns.html) module.
     */
    interface dns extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [elasticsearch](https://github.com/elastic/elasticsearch-js) module.
     */
    interface elasticsearch extends Instrumentation {
      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the query span finishes.
         */
        query?: (span?: Span, params?: TransportRequestParams) => any;
      };
    }

    /**
     * This plugin automatically instruments the
     * [electron](https://github.com/electron/electron) module.
     */
    interface electron extends Instrumentation {
      /**
       * Whether to enable instrumentation of ipc spans
       *
       * @default true
       */
      ipc?: boolean;

      /**
       * Whether to enable instrumentation of net spans
       *
       * @default true
       */
      net?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [@elevenlabs/elevenlabs-js](https://www.npmjs.com/package/@elevenlabs/elevenlabs-js) module.
     */
    interface elevenlabs extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [express](http://expressjs.com/) module.
     */
    interface express extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [fastify](https://www.fastify.io/) module.
     */
    interface fastify extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [fetch](https://nodejs.org/api/globals.html#fetch) global.
     */
    interface fetch extends HttpClient {}

    /**
     * This plugin patches the [find-my-way](https://github.com/delvedor/find-my-way) router.
     */
    interface find_my_way extends Integration {}

    /**
     * This plugin automatically instruments Node.js core fs operations.
     */
    interface fs extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [@google-cloud/pubsub](https://github.com/googleapis/nodejs-pubsub) module.
     */
    interface google_cloud_pubsub extends Integration {}

    /**
     * This plugin automatically instruments the
     * [@google-cloud/vertexai](https://github.com/googleapis/nodejs-vertexai) module.
    */
  interface google_cloud_vertexai extends Integration, LLMObsIntegration {}

  /**
    * This plugin automatically instruments the
    * [@google-genai](https://github.com/googleapis/js-genai) module.
    */
  interface google_genai extends Integration, LLMObsIntegration {}

  /** @hidden */
  interface ExecutionArgs {
    schema: any,
    document: any,
    rootValue?: any,
    contextValue?: any,
    variableValues?: any,
    operationName?: string,
    fieldResolver?: any,
    typeResolver?: any,
    }

    /** Context object passed to the `hooks.resolve` callback for each instrumented field. */
    interface FieldContext {
      /** The field name being resolved */
      fieldName: string;
      /** The dot-separated field path (e.g. `'user.address.city'`) */
      path: string;
      /** The error from the resolver, or `null` if it succeeded */
      error: Error | null;
      /** The value returned by the resolver (sync resolvers only; `undefined` for async) */
      result: unknown;
    }

    /**
     * This plugin automatically instruments the
     * [graphql](https://github.com/graphql/graphql-js) module.
     *
     * It also instruments [mercurius](https://github.com/mercurius-js/mercurius)
     * (the Fastify GraphQL adapter): every request through `app.graphql` /
     * `reply.graphql` opens a top-level `graphql.request` span that parents the
     * `graphql.parse`/`graphql.validate`/`graphql.execute` spans and carries the
     * request text. This span is produced even when mercurius serves the query
     * from its JIT-compiled path, where `graphql.execute` does not run.
     *
     * The `graphql` integration uses the operation name as the span resource name.
     * If no operation name is set, the resource name will always be just `query`,
     * `mutation` or `subscription`.
     *
     * For example:
     *
     * ```graphql
     * # good, the resource name will be `query HelloWorld`
     * query HelloWorld {
     *   hello
     *   world
     * }
     *
     * # bad, the resource name will be `query`
     * {
     *   hello
     *   world
     * }
     * ```
     */
    interface graphql extends Instrumentation {
      /**
       * The maximum depth of fields/resolvers to instrument. Set to `0` to only
       * instrument the operation or to `-1` to instrument all fields/resolvers.
       * Counts selection-set nesting (named fields) only; list indices do not
       * count toward the limit, regardless of `collapse`.
       *
       * @default -1
       * @env DD_TRACE_GRAPHQL_DEPTH
       */
      depth?: number;

      /**
       * Whether to include the source of the operation within the query as a tag
       * on every span. This may contain sensitive information and should only be
       * enabled if sensitive data is always sent as variables and not in the
       * query text.
       *
       * @default false
       */
      source?: boolean;

      /**
       * An array of variable names to record. Can also be a callback that returns
       * the key/value pairs to record. For example, using
       * `variables => variables` would record all variables. The environment
       * variable only accepts the array form (comma-separated variable names).
       *
       * @env DD_TRACE_GRAPHQL_VARIABLES
       */
      variables?: string[] | ((variables: { [key: string]: any }) => { [key: string]: any });

      /**
       * Whether to collapse list items into a single element. (i.e. single
       * `users.*.name` span instead of `users.0.name`, `users.1.name`, etc)
       *
       * @default true
       * @env DD_TRACE_GRAPHQL_COLLAPSE
       */
      collapse?: boolean;

      /**
       * An array of error `extensions` keys to attach to the span error event
       * for each GraphQL error.
       *
       * @env DD_TRACE_GRAPHQL_ERROR_EXTENSIONS
       */
      errorExtensions?: string[];

      /**
       * Whether to enable signature calculation for the resource name. This can
       * be disabled if your GraphQL operations always have a name. Note that when
       * disabled all queries will need to be named for this to work properly.
       *
       * @default true
       */
      signature?: boolean;

      /**
       * An object of optional callbacks to be executed during the respective
       * phase of a GraphQL operation. Undefined callbacks default to a noop
       * function.
       *
       * @default {}
       */
      hooks?: {
        execute?: (span?: Span, args?: ExecutionArgs, res?: any) => void;
        validate?: (span?: Span, document?: any, errors?: any) => void;
        parse?: (span?: Span, source?: any, document?: any) => void;
        resolve?: (span?: Span, field?: FieldContext) => void;
      }
    }

    /**
     * This plugin automatically instruments the
     * [grpc](https://github.com/grpc/grpc-node) module.
     */
    interface grpc extends Grpc {
      /**
       * Configuration for gRPC clients.
       */
      client?: Grpc,

      /**
       * Configuration for gRPC servers.
       */
      server?: Grpc
    }

    /**
     * This plugin automatically instruments the
     * [hapi](https://hapijs.com/) module.
     */
    interface hapi extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [hono](https://hono.dev/) module.
     */
    interface hono extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [http](https://nodejs.org/api/http.html) module.
     *
     * By default any option set at the root will apply to both clients and
     * servers. To configure only one or the other, use the `client` and `server`
     * options.
     */
    interface http extends HttpClient, HttpServer {
      /**
       * Configuration for HTTP clients.
       */
      client?: HttpClient | boolean,

      /**
       * Configuration for HTTP servers.
       */
      server?: HttpServer | boolean

      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the request span finishes.
         */
        request?: (
          span?: Span,
          req?: IncomingMessage | ClientRequest,
          res?: ServerResponse | IncomingMessage
        ) => any;
      };
    }

    /**
     * This plugin automatically instruments the
     * [http2](https://nodejs.org/api/http2.html) module.
     *
     * By default any option set at the root will apply to both clients and
     * servers. To configure only one or the other, use the `client` and `server`
     * options.
     */
    interface http2 extends Http2Client, Http2Server {
      /**
       * Configuration for HTTP clients.
       */
      client?: Http2Client | boolean,

      /**
       * Configuration for HTTP servers.
       */
      server?: Http2Server | boolean
    }

    /**
     * This plugin automatically instruments the
     * [ioredis](https://github.com/luin/ioredis) module.
     */
    interface ioredis extends Instrumentation {
      /**
       * List of commands that should be instrumented. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default /^.*$/
       */
      allowlist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * List of commands that should not be instrumented. Takes precedence over
       * allowlist if a command matches an entry in both. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default []
       */
      blocklist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * Custom filter function used to decide whether a Redis command should be instrumented.
       * When provided, this takes precedence over allowlist/blocklist configuration.
       * If not provided, allowlist/blocklist logic will be used instead.
       *
       * @param command - The upper-case Redis command name to filter, for example 'XREAD'
       * @returns true to instrument the command, false to skip it
       */
      filter?: (command: string) => boolean;

      /**
       * Whether to use a different service name for each Redis instance based
       * on the configured connection name of the client.
       *
       * @default false
       */
      splitByInstance?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [iovalkey](https://github.com/valkey-io/iovalkey) module.
     */
    interface iovalkey extends Instrumentation {
      /**
       * List of commands that should be instrumented. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default /^.*$/
       */
      allowlist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * List of commands that should not be instrumented. Takes precedence over
       * allowlist if a command matches an entry in both. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default []
       */
      blocklist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * Custom filter function used to decide whether a Valkey command should be instrumented.
       * When provided, this takes precedence over allowlist/blocklist configuration.
       * If not provided, allowlist/blocklist logic will be used instead.
       *
       * @param command - The upper-case Valkey command name to filter, for example 'XREAD'
       * @returns true to instrument the command, false to skip it
       */
      filter?: (command: string) => boolean;

      /**
       * Whether to use a different service name for each Redis instance based
       * on the configured connection name of the client.
       *
       * @default false
       */
      splitByInstance?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [jest](https://github.com/jestjs/jest) module.
     */
    interface jest extends Integration {}

    /**
     * This plugin automatically instruments the
     * [koa](https://koajs.com/) module.
     */
    interface koa extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [kafkajs](https://kafka.js.org/) module.
     */
    interface kafkajs extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [langchain](https://js.langchain.com/) module
     */
    interface langchain extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [langgraph](https://www.npmjs.com/package/@langchain/langgraph) library.
     */
    interface langgraph extends Instrumentation, LLMObsIntegration {}

      /**
     * This plugin automatically instruments the
     * [ldapjs](https://github.com/ldapjs/node-ldapjs/) module.
     */
    interface ldapjs extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [mariadb](https://github.com/mariadb-corporation/mariadb-connector-nodejs) module.
     */
    interface mariadb extends mysql {}

    /**
     * This plugin automatically instruments the
     * [memcached](https://github.com/3rd-Eden/memcached) module.
     */
    interface memcached extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [microgateway-core](https://github.com/apigee/microgateway-core) module.
     */
    interface microgateway_core extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [mocha](https://mochajs.org/) module.
     */
    interface mocha extends Integration {}

    /**
     * This plugin automatically instruments the
     * [modelcontextprotocol-sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk) library.
     */
    interface modelcontextprotocol_sdk extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [moleculer](https://moleculer.services/) module.
     */

    interface moleculer extends Moleculer {
      /**
       * Configuration for Moleculer clients. Set to false to disable client
       * instrumentation.
       */
      client?: boolean | Moleculer;

      /**
       * Configuration for Moleculer servers. Set to false to disable server
       * instrumentation.
       */
      server?: boolean | Moleculer;
    }

    /**
     * This plugin automatically instruments the
     * [mongodb-core](https://github.com/mongodb-js/mongodb-core) module.
     */
    interface mongodb_core extends Instrumentation {
      /**
       * Whether to enable mongo heartbeats spans.
       *
       * @default true
       */
      heartbeatEnabled?: boolean;

      /**
       * How to mask primitive query values in the `mongodb.query` tag and the
       * resource name (when `queryInResourceName` is also enabled). Keys,
       * operator names, and array / pipeline shape are preserved so the masked
       * query is still a usable query signature.
       *
       * - `'types'`: replace each primitive leaf with its `typeof` name
       *   (`'string'`, `'number'`, `'boolean'`, `'bigint'`, `'object'`,
       *   `'null'`). Keeps the same redaction guarantee as `'redact'` but
       *   preserves the value types so the rendered query can still be used
       *   to design indexes.
       * - `'redact'`: replace each primitive leaf with `'?'`. Strictest masking.
       * - `'none'`: do not mask. Values land verbatim on the span.
       *
       * @default 'none'
       */
      obfuscateQuery?: 'none' | 'types' | 'redact';

      /**
       * Whether to include the query contents in the resource name.
       */
      queryInResourceName?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [mongoose](https://mongoosejs.com/) module.
     */
    interface mongoose extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [mysql](https://github.com/mysqljs/mysql) module.
     */
    interface mysql extends Instrumentation {
      service?: string | ((params: any) => string);
    }

    /**
     * This plugin automatically instruments the
     * [mysql2](https://github.com/sidorares/node-mysql2) module.
     */
    interface mysql2 extends mysql {}

    /**
     * This plugin automatically instruments the
     * [@nats-io/transport-node](https://github.com/nats-io/nats.js) and
     * [@nats-io/nats-core](https://github.com/nats-io/nats.js) modules.
     */
    interface nats extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [net](https://nodejs.org/api/net.html) module.
     */
    interface net extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [next](https://nextjs.org/) module.
     */
    interface next extends Instrumentation {
      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just before the request span finishes.
         */
        request?: (span?: Span, req?: IncomingMessage, res?: ServerResponse) => any;
      };
    }

    /**
     * This plugin integrates with [nyc](https://github.com/istanbuljs/nyc) for CI visibility.
     */
    interface nyc extends Integration {}

    /**
     * This plugin automatically instruments the
     * [openai](https://platform.openai.com/docs/api-reference?lang=node.js) module.
     *
     * Note that for logs to work you'll need to set the `DD_API_KEY` environment variable.
     * @env DD_API_KEY
     * You'll also need to adjust any firewall settings to allow the tracer to communicate
     * with `http-intake.logs.datadoghq.com`.
     *
     * Note that for metrics to work you'll need to enable
     * [DogStatsD](https://docs.datadoghq.com/developers/dogstatsd/?tab=hostagent#setup)
     * in the agent.
     */
    interface openai extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [@openai/agents](https://www.npmjs.com/package/@openai/agents) library.
     */
    interface openai_agents extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [opensearch](https://github.com/opensearch-project/opensearch-js) module.
     */
    interface opensearch extends elasticsearch {}

    /**
     * This plugin automatically instruments the
     * [oracledb](https://github.com/oracle/node-oracledb) module.
     */
    interface oracledb extends Instrumentation {
      /**
       * The service name to be used for this plugin. If a function is used, it will be passed the connection parameters and its return value will be used as the service name.
       */
      service?: string | ((params: any) => string);
    }

    /**
    * This plugin automatically instruments the
    * [playwright](https://github.com/microsoft/playwright) module.
    */
    interface playwright extends Integration {}

    /**
     * This plugin automatically instruments the
     * [pg](https://node-postgres.com/) module.
     */
    interface pg extends DatabaseInstrumentation {
      /**
       * The service name to be used for this plugin. If a function is used, it will be passed the connection parameters and its return value will be used as the service name.
       */
      service?: string | ((params: any) => string);
      /**
       * The database monitoring propagation mode to be used for this plugin.
       */
      dbmPropagationMode?: string;
      /**
       * Appends the SQL comment propagation to the query string. Prepends the comment if `false`. For long query strings, the appended propagation comment might be truncated, causing loss of correlation between the query and trace.
       */
      appendComment?: boolean;
    }

    /**
     * This plugin patches the [pino](http://getpino.io)
     * to automatically inject trace identifiers in log records when the
     * {@link TracerOptions.logInjection | logInjection} option is enabled
     * on the tracer.
     */
    interface pino extends Integration {}

    /**
     * This plugin automatically instruments the
     * [Postgres.js](https://github.com/porsager/postgres) module.
     */
    interface postgres extends DatabaseInstrumentation {
      /**
       * The service name to be used for this plugin.
       */
      service?: string;
      /**
       * The database monitoring propagation mode to be used for this plugin.
       */
      dbmPropagationMode?: TracerOptions['dbmPropagationMode'];
      /**
       * Appends the SQL comment propagation to the query string. Prepends the comment if `false`. For long query strings, the appended propagation comment might be truncated, causing loss of correlation between the query and trace.
       */
      appendComment?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [@prisma/client](https://www.prisma.io/docs/orm/prisma-client) module.
     */
    interface prisma extends PrismaClient, PrismaEngine {
      /**
       * Configuration for prisma client. Set to `false` to skip `prisma.client` spans.
       */
      client?: PrismaClient | boolean,

      /**
       * Configuration for Prisma engine. Set to `false` to skip `prisma.engine` spans.
       */
      engine?: PrismaEngine | boolean
    }

    /**
     * This plugin automatically patches the [protobufjs](https://protobufjs.github.io/protobuf.js/)
     * to collect protobuf message schemas when Datastreams Monitoring is enabled.
     */
    interface protobufjs extends Integration {}

    /**
     * This plugin automatically instruments
     * [React Router](https://reactrouter.com/) Framework Mode via the
     * ServerInstrumentation API (`createRequestHandler`), tagging Express/http
     * spans with parameterized routes and creating loader/action child spans.
     *
     * Requires `react-router` >= 7.9.5 (stable `instrumentations` in >= 7.15).
     * Configure request span options on `http` or the host framework integration.
     */
    interface react_router extends Pick<Instrumentation, 'enabled' | 'measured'> {}

    /**
     * This plugin automatically instruments the
     * [redis](https://github.com/NodeRedis/node_redis) module.
     */
    interface redis extends Instrumentation {
      /**
       * List of commands that should be instrumented. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default /^.*$/
       */
      allowlist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * List of commands that should not be instrumented. Takes precedence over
       * allowlist if a command matches an entry in both. String entries match
       * case-insensitively. Regular expressions and functions receive the
       * upper-case command name, for example 'XREAD'.
       *
       * @default []
       */
      blocklist?: string | RegExp | ((command: string) => boolean) | (string | RegExp | ((command: string) => boolean))[];

      /**
       * Custom filter function used to decide whether a Redis command should be instrumented.
       * When provided, this takes precedence over allowlist/blocklist configuration.
       * If not provided, allowlist/blocklist logic will be used instead.
       *
       * @param command - The upper-case Redis command name to filter, for example 'XREAD'
       * @returns true to instrument the command, false to skip it
       */
      filter?: (command: string) => boolean;

      /**
       * Whether to use a different service name for each Redis instance based
       * on the configured connection name of the client.
       *
       * @default false
       */
      splitByInstance?: boolean;
    }

    /**
     * This plugin automatically instruments the
     * [restify](http://restify.com/) module.
     */
    interface restify extends HttpServer {}

    /**
     * This plugin automatically instruments the
     * [rhea](https://github.com/amqp/rhea) module.
     */
    interface rhea extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [router](https://github.com/pillarjs/router) module.
     */
    interface router extends Integration {
      /**
       * Whether to enable instrumentation of router.middleware spans.
       * When set to `false`, middleware spans are suppressed but route
       * tracking (resource name, `http.route` tag) is still performed.
       *
       * @default true
       */
      middleware?: boolean;
    }

    /**
    * This plugin automatically instruments the
    * [selenium-webdriver](https://www.npmjs.com/package/selenium-webdriver) module.
    */
    interface selenium extends Integration {}

    /**
     * This plugin automatically instruments the
     * [sharedb](https://github.com/share/sharedb) module.
     */
    interface sharedb extends Integration {
      /**
       * Hooks to run before spans are finished.
       */
      hooks?: {
        /**
         * Hook to execute just when the span is created.
         */
        receive?: (span?: Span, request?: any) => any;

        /**
         * Hook to execute just when the span is finished.
         */
        reply?: (span?: Span, request?: any, response?: any) => any;
      };
    }

    /**
     * This plugin automatically instruments the
     * [Supabase JavaScript client](https://github.com/supabase/supabase-js).
     */
    interface supabase extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [tedious](https://github.com/tediousjs/tedious/) module.
     */
    interface tedious extends Instrumentation {}

    /**
     * Traces tRPC server queries and mutations. Express requests with one resolved procedure
     * use its route as the HTTP resource; batches retain the Express mount route.
     */
    interface trpc extends Instrumentation {}

    /**
     * This plugin automatically instruments the
     * [@typesafe-ai/sdk](https://www.npmjs.com/package/@typesafe-ai/sdk) module.
     */
    interface typesafe extends Instrumentation, LLMObsIntegration {}

    /**
     * This plugin automatically instruments the
     * [undici](https://github.com/nodejs/undici) module.
     */
    interface undici extends HttpClient {}

    /**
     * This plugin automatically instruments the
     * [vitest](https://github.com/vitest-dev/vitest) module.
     */
    interface vitest extends Integration {}

    /**
     * This plugin implements shared web request instrumentation helpers.
     */
    interface web extends HttpServer {}

    /**
     * This plugin patches the [winston](https://github.com/winstonjs/winston)
     * to automatically inject trace identifiers in log records when the
     * {@link TracerOptions.logInjection | logInjection} option is enabled
     * on the tracer.
     */
    interface winston extends Integration {}

    /**
     * This plugin automatically instruments the
     * [ws](https://github.com/websockets/ws) module.
     */
    interface ws extends Instrumentation {
      /**
       * Controls whether websocket messages should be traced.
       * This is also configurable via `DD_TRACE_WEBSOCKET_MESSAGES_ENABLED`.
       * @env DD_TRACE_WEBSOCKET_MESSAGES_ENABLED
       */
      traceWebsocketMessagesEnabled?: boolean;
    }
  }

  export namespace opentelemetry {
    export interface MeterProvider {
      shutdown(callback?: (error: Error | null) => void): void;
    }

    /**
     * A registry for creating named {@link Tracer}s.
     */
    export interface TracerProvider extends otel.TracerProvider {
      /**
       * Construct a new TracerProvider to register with @opentelemetry/api
       *
       * @param config Configuration object for the TracerProvider
       * @returns TracerProvider A TracerProvider instance
       */
      new(config?: Record<string, unknown>): TracerProvider;

      /**
       * Returns a Tracer, creating one if one with the given name and version is
       * not already created.
       *
       * @param name The name of the tracer or instrumentation library.
       * @param version The version of the tracer or instrumentation library.
       * @param options The options of the tracer or instrumentation library.
       * @returns Tracer A Tracer with the given name and version
       */
      getTracer(name: string, version?: string, options?: any): Tracer;

      /**
       * Register this tracer provider with @opentelemetry/api
       */
      register(): void;
    }

    /**
     * Tracer provides an interface for creating {@link Span}s.
     */
    export interface Tracer extends otel.Tracer {
      /**
       * Starts a new {@link Span}. Start the span without setting it on context.
       *
       * This method do NOT modify the current Context.
       *
       * @param name The name of the span
       * @param [options] SpanOptions used for span creation
       * @param [context] Context to use to extract parent
       * @returns Span The newly created span
       * @example
       *     const span = tracer.startSpan('op');
       *     span.setAttribute('key', 'value');
       *     span.end();
       */
      startSpan(name: string, options?: SpanOptions, context?: Context): Span;

      /**
       * Starts a new {@link Span} and calls the given function passing it the
       * created span as first argument.
       * Additionally the new span gets set in context and this context is activated
       * for the duration of the function call.
       *
       * @param name The name of the span
       * @param [options] SpanOptions used for span creation
       * @param [context] Context to use to extract parent
       * @param fn function called in the context of the span and receives the newly created span as an argument
       * @returns return value of fn
       * @example
       *     const something = tracer.startActiveSpan('op', span => {
       *       try {
       *         do some work
       *         span.setStatus({code: SpanStatusCode.OK});
       *         return something;
       *       } catch (err) {
       *         span.setStatus({
       *           code: SpanStatusCode.ERROR,
       *           message: err.message,
       *         });
       *         throw err;
       *       } finally {
       *         span.end();
       *       }
       *     });
       *
       * @example
       *     const span = tracer.startActiveSpan('op', span => {
       *       try {
       *         do some work
       *         return span;
       *       } catch (err) {
       *         span.setStatus({
       *           code: SpanStatusCode.ERROR,
       *           message: err.message,
       *         });
       *         throw err;
       *       }
       *     });
       *     do some more work
       *     span.end();
       */
      startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, context: otel.Context, fn: F): ReturnType<F>;
      startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>;
      startActiveSpan<F extends (span: Span) => unknown>(name: string, fn: F): ReturnType<F>;
    }

    /**
     * An interface that represents a span. A span represents a single operation
     * within a trace. Examples of span might include remote procedure calls or a
     * in-process function calls to sub-components. A Trace has a single, top-level
     * "root" Span that in turn may have zero or more child Spans, which in turn
     * may have children.
     *
     * Spans are created by the {@link Tracer.startSpan} method.
     */
    export interface Span extends otel.Span {
      /**
       * Returns the {@link SpanContext} object associated with this Span.
       *
       * Get an immutable, serializable identifier for this span that can be used
       * to create new child spans. Returned SpanContext is usable even after the
       * span ends.
       *
       * @returns the SpanContext object associated with this Span.
       */
      spanContext(): SpanContext;

      /**
       * Sets an attribute to the span.
       *
       * Sets a single Attribute with the key and value passed as arguments.
       *
       * @param key the key for this attribute.
       * @param value the value for this attribute. Setting a value null or
       *              undefined is invalid and will result in undefined behavior.
       */
      setAttribute(key: string, value: SpanAttributeValue): this;

      /**
       * Sets attributes to the span.
       *
       * @param attributes the attributes that will be added.
       *                   null or undefined attribute values
       *                   are invalid and will result in undefined behavior.
       */
      setAttributes(attributes: SpanAttributes): this;

      /**
       * Adds an event to the Span.
       *
       * @param name the name of the event.
       * @param [attributesOrStartTime] the attributes that will be added; these are
       *     associated with this event. Can be also a start time
       *     if type is {@link TimeInput} and 3rd param is undefined
       * @param [startTime] start time of the event.
       */
      addEvent(name: string, attributesOrStartTime?: SpanAttributes | TimeInput, startTime?: TimeInput): this;

      /**
       * Sets a status to the span. If used, this will override the default Span
       * status. Default is {@link otel.SpanStatusCode.UNSET}. SetStatus overrides the value
       * of previous calls to SetStatus on the Span.
       *
       * @param status the SpanStatus to set.
       */
      setStatus(status: SpanStatus): this;

      /**
       * Updates the Span name.
       *
       * This will override the name provided via {@link Tracer.startSpan}.
       *
       * Upon this update, any sampling behavior based on Span name will depend on
       * the implementation.
       *
       * @param name the Span name.
       */
      updateName(name: string): this;

      /**
       * Marks the end of Span execution.
       *
       * Call to End of a Span MUST not have any effects on child spans. Those may
       * still be running and can be ended later.
       *
       * Do not return `this`. The Span generally should not be used after it
       * is ended so chaining is not desired in this context.
       *
       * @param [endTime] the time to set as Span's end time. If not provided,
       *     use the current time as the span's end time.
       */
      end(endTime?: TimeInput): void;

      /**
       * Returns the flag whether this span will be recorded.
       *
       * @returns true if this Span is active and recording information like events
       *     with the `AddEvent` operation and attributes using `setAttributes`.
       */
      isRecording(): boolean;

      /**
       * Sets exception as a span event
       * @param exception the exception the only accepted values are string or Error
       * @param [time] the time to set as Span's event time. If not provided,
       *     use the current time.
       */
      recordException(exception: Exception, time?: TimeInput): void;

      /**
       * Adds a single link to the span.
       *
       * Links added after the creation will not affect the sampling decision.
       * It is preferred span links be added at span creation.
       *
       * @param link the link to add.
       */
      addLink(link: otel.Link): this;

      /**
       * Adds multiple links to the span.
       *
       * Links added after the creation will not affect the sampling decision.
       * It is preferred span links be added at span creation.
       *
       * @param links the links to add.
       */
      addLinks(links: otel.Link[]): this;
    }

    /**
     * A SpanContext represents the portion of a {@link Span} which must be
     * serialized and propagated along side of a {@link otel.Baggage}.
     */
    export interface SpanContext extends otel.SpanContext {
      /**
       * The ID of the trace that this span belongs to. It is worldwide unique
       * with practically sufficient probability by being made as 16 randomly
       * generated bytes, encoded as a 32 lowercase hex characters corresponding to
       * 128 bits.
       */
      traceId: string;

      /**
       * The ID of the Span. It is globally unique with practically sufficient
       * probability by being made as 8 randomly generated bytes, encoded as a 16
       * lowercase hex characters corresponding to 64 bits.
       */
      spanId: string;

      /**
       * Only true if the SpanContext was propagated from a remote parent.
       */
      isRemote?: boolean;

      /**
       * Trace flags to propagate.
       *
       * It is represented as 1 byte (bitmap). Bit to represent whether trace is
       * sampled or not. When set, the least significant bit documents that the
       * caller may have recorded trace data. A caller who does not record trace
       * data out-of-band leaves this flag unset.
       *
       * see {@link otel.TraceFlags} for valid flag values.
       */
      traceFlags: number;

      /**
       * Tracing-system-specific info to propagate.
       *
       * The tracestate field value is a `list` as defined below. The `list` is a
       * series of `list-members` separated by commas `,`, and a list-member is a
       * key/value pair separated by an equals sign `=`. Spaces and horizontal tabs
       * surrounding `list-members` are ignored. There can be a maximum of 32
       * `list-members` in a `list`.
       * More Info: https://www.w3.org/TR/trace-context/#tracestate-header
       *
       * Examples:
       *     Single tracing system (generic format):
       *         tracestate: rojo=00f067aa0ba902b7
       *     Multiple tracing systems (with different formatting):
       *         tracestate: rojo=00f067aa0ba902b7,congo=t61rcWkgMzE
       */
      traceState?: TraceState;
    }

    export type Context = otel.Context;
    export type Exception = otel.Exception;
    export type SpanAttributes = otel.SpanAttributes;
    export type SpanAttributeValue = otel.SpanAttributeValue;
    export type SpanOptions = otel.SpanOptions;
    export type SpanStatus = otel.SpanStatus;
    export type TimeInput = otel.TimeInput;
    export type TraceState = otel.TraceState;
  }

  /**
   * Iast configuration used in `tracer` and `tracer.experimental` options
   */
  interface IastOptions {
    /**
     * Whether to enable IAST.
     * @default false
     * @env DD_IAST_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    enabled?: boolean,

    /**
     * Controls the percentage of requests that iast will analyze
     * @default 30
     * @env DD_IAST_REQUEST_SAMPLING
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    requestSampling?: number,

    /**
     * Controls how many request can be analyzing code vulnerabilities at the same time
     * @default 2
     * @env DD_IAST_MAX_CONCURRENT_REQUESTS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    maxConcurrentRequests?: number,

    /**
     * Controls how many code vulnerabilities can be detected in the same request
     * @default 2
     * @env DD_IAST_MAX_CONTEXT_OPERATIONS
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    maxContextOperations?: number,

    /**
     * Defines the number of rows to taint in data coming from databases
     * @default 1
     * @env DD_IAST_DB_ROWS_TO_TAINT
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    dbRowsToTaint?: number,

    /**
     * Whether to enable vulnerability deduplication
     * @env DD_IAST_DEDUPLICATION_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    deduplicationEnabled?: boolean,

    /**
     * Whether to enable vulnerability redaction
     * @default true
     * @env DD_IAST_REDACTION_ENABLED
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    redactionEnabled?: boolean,

    /**
     * Specifies a regex that will redact sensitive source names in vulnerability reports.
     * @env DD_IAST_REDACTION_NAME_PATTERN
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    redactionNamePattern?: string,

    /**
     * Specifies a regex that will redact sensitive source values in vulnerability reports.
     * @env DD_IAST_REDACTION_VALUE_PATTERN
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    redactionValuePattern?: string,

    /**
     * Specifies the verbosity of the sent telemetry. Default 'INFORMATION'
     * @env DD_IAST_TELEMETRY_VERBOSITY
     * Programmatic configuration takes precedence over the environment variables listed above.
     */
    telemetryVerbosity?: string,

    /**
     * Configuration for stack trace reporting
     */
    stackTrace?: {
      /** Whether to enable stack trace reporting.
       * @default true
       * @env DD_IAST_STACK_TRACE_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      enabled?: boolean,
    }
  }

  export namespace llmobs {
    export interface LLMObs {

      /**
       * Whether or not LLM Observability is enabled.
       */
      enabled: boolean,

      /**
       * Datasets & Experiments API. Requires LLM Observability to be enabled and
       * `DD_API_KEY` / `DD_APP_KEY` to be set.
       */
      experiments: Experiments,

      /** Prompt Management API. */
      prompts: Prompts,

      /**
       * Enable LLM Observability tracing.
       *
       * @deprecated Enabling LLM Observability via `llmobs.enable()` is deprecated and will be removed in dd-trace@7.0.0. Please instantiate LLM Observability via DD_LLMOBS_ENABLED or `tracer.init({ llmobs: ...options })`.
       */
      enable (options: LLMObsRuntimeEnableOptions): void,

      /**
       * Disable LLM Observability tracing.
       *
       * @deprecated Disabling LLM Observability via `llmobs.disable()` is deprecated and will be removed in dd-trace@7.0.0. Set DD_LLMOBS_ENABLED=false to disable LLM Observability.
       */
      disable (): void,

      /**
       * Instruments a function by automatically creating a span activated on its
       * scope.
       *
       * The span will automatically be finished when one of these conditions is
       * met:
       *
       * * The function returns a promise, in which case the span will finish when
       * the promise is resolved or rejected.
       * * The function takes a callback as its second parameter, in which case the
       * span will finish when that callback is called.
       * * The function doesn't accept a callback and doesn't return a promise, in
       * which case the span will finish at the end of the function execution.
       * @param fn The function to instrument.
       * @param options Optional LLM Observability span options.
       * @returns The return value of the function.
       */
      trace<T> (options: LLMObsNamedSpanOptions, fn: (span: tracer.Span, done: (error?: Error) => void) => T): T

      /**
       * Wrap a function to automatically create a span activated on its
       * scope when it's called.
       *
       * The span will automatically be finished when one of these conditions is
       * met:
       *
       * * The function returns a promise, in which case the span will finish when
       * the promise is resolved or rejected.
       * * The function takes a callback as its last parameter, in which case the
       * span will finish when that callback is called.
       * * The function doesn't accept a callback and doesn't return a promise, in
       * which case the span will finish at the end of the function execution.
       * @param fn The function to instrument.
       * @param options Optional LLM Observability span options.
       * @returns A new function that wraps the provided function with span creation.
       */
      wrap<T = (...args: any[]) => any> (options: LLMObsNamelessSpanOptions, fn: T): T

      /**
       * Decorate a function in a javascript runtime that supports function decorators.
       * Note that this is **not** supported in the Node.js runtime, but is in TypeScript.
       *
       * In TypeScript, this decorator is only supported in contexts where general TypeScript
       * function decorators are supported.
       *
       * @param options Optional LLM Observability span options.
       */
      decorate (options: llmobs.LLMObsNamelessSpanOptions): any

      /**
       * Returns a representation of a span to export its span and trace IDs.
       * If no span is provided, the current LLMObs-type span will be used.
       * @param span Optional span to export.
       * @returns An object containing the span and trace IDs.
       */
      exportSpan (span?: tracer.Span): llmobs.ExportedLLMObsSpan


      /**
       * Sets inputs, outputs, tags, metadata, and metrics as provided for a given LLM Observability span.
       * Note that with the exception of tags and agent, this method will override any existing values for the provided fields.
       * Agent fields update earlier agent annotations one top-level field at a time.
       *
       * For example:
       * ```javascript
       * llmobs.trace({ kind: 'llm', name: 'myLLM', modelName: 'gpt-4o', modelProvider: 'openai' }, () => {
       *  llmobs.annotate({
       *    inputData: [{ content: 'system prompt', role: 'system' }, { content: 'user prompt', role: 'user' }],
       *    outputData: { content: 'response', role: 'ai' },
       *    metadata: { temperature: 0.7 },
       *    tags: { host: 'localhost' },
       *    metrics: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
       *    toolDefinitions: [
       *      {
       *        name: 'get_weather',
       *        description: 'Returns the current weather for a given location.',
       *        schema: { type: 'object', properties: { location: { type: 'string' } }, required: ['location'] },
       *        version: '1.0.0'
       *      },
       *      { name: 'get_time' }
       *    ]
       *  })
       * })
       * ```
       *
       * @param span The span to annotate (defaults to the current LLM Observability span if not provided)
       * @param options An object containing the inputs, outputs, tags, metadata, tool definitions, metrics, and agent to set on the span.
       */
      annotate (options: llmobs.AnnotationOptions): void
      annotate (span: tracer.Span | undefined, options: llmobs.AnnotationOptions): void

      /**
       * Register a processor to be called on each LLMObs span.
       *
       * This can be used to modify the span before it is sent to LLMObs. For example, you can modify the input/output.
       * You can also return `null` to omit the span entirely from being sent to LLM Observability.
       *
       * Otherwise, if the return value from the processor is not an instance of `LLMObservabilitySpan`, the span will be dropped.
       *
       * To deregister the processor, call `llmobs.deregisterProcessor()`
       * @param processor A function that will be called for each span.
       * @throws {Error} If a processor is already registered.
       */
      registerProcessor (processor: ((span: LLMObservabilitySpan) => LLMObservabilitySpan | null)): void

      /**
       * Deregister a processor.
       */
      deregisterProcessor (): void

      /**
       * Submits a custom evaluation metric for a given span ID and trace ID.
       * @param spanContext The span context of the span to submit the evaluation metric for.
       * @param options An object containing the label, metric type, value, and tags of the evaluation metric.
       */
      submitEvaluation (spanContext: llmobs.ExportedLLMObsSpan, options: llmobs.EvaluationOptions): void

      /**
       * Submits end-user feedback for a span, trace, session, or customer-defined entity.
       * Exactly one target must be provided in the options.
       * @param options An object containing the label, metric type, value, submitter and target of the feedback.
       */
      submitFeedback (options: llmobs.FeedbackOptions): void


      /**
       * Annotates all spans, including auto-instrumented spans, with the provided tags created in the context of the callback function.
       * @param options The annotation context options.
       * @param fn The callback over which to apply the annotation context options.
       * @returns The result of the function.
       */
      annotationContext<T> (options: llmobs.AnnotationContextOptions, fn: () => T): T

      /**
       * Execute a function within a routing context, directing all LLMObs spans to a specific Datadog organization.
       * @param options The routing context options containing the target API key and optional site.
       * @param fn The callback over which to apply the routing context.
       * @returns The result of the function.
       */
      routingContext<T> (options: llmobs.RoutingContextOptions, fn: () => T): T

      /**
       * Flushes any remaining spans and evaluation metrics to LLM Observability.
       */
      flush (): void
    }

    interface Prompts {
      /** Resolve an exact, environment-targeted, or latest managed prompt. */
      getPrompt (promptId: string, options?: GetPromptOptions): Promise<ManagedPrompt>
      /** Refresh the prompt selected by the current environment. */
      refreshPrompt (promptId: string): Promise<ManagedPrompt | undefined>
      /** Clear the in-memory and/or persistent prompt caches. */
      clearPromptCache (options?: ClearPromptCacheOptions): void
      /** Create a text or chat prompt and its first version. */
      createPrompt (
        promptId: string,
        template: string | PromptTemplateItem[],
        options?: CreatePromptOptions
      ): Promise<PromptResponse>
      /** Add a text or chat version to an existing prompt. */
      createPromptVersion (
        promptId: string,
        template: string | PromptTemplateItem[],
        options?: CreatePromptVersionOptions
      ): Promise<PromptVersionResponse>
      /** Update prompt metadata. */
      updatePrompt (promptId: string, options: UpdatePromptOptions): Promise<PromptResponse>
      /** Update prompt-version metadata or environment assignments. */
      updatePromptVersion (
        promptId: string,
        version: number,
        options: UpdatePromptVersionOptions
      ): Promise<PromptVersionResponse>
      /** Delete a prompt. */
      deletePrompt (promptId: string): Promise<DeletedPromptResponse>
      /** List prompts. */
      listPrompts (): Promise<PromptResponse[]>
      /** List versions for a prompt. */
      listPromptVersions (promptId: string): Promise<PromptVersionResponse[]>
    }

    interface PromptTemplateMessage {
      role: string,
      content: string
    }

    /** Provider fields on expanded messages; authored templates remain text-only. */
    interface FormattedPromptMessage extends PromptTemplateMessage {
      // The inherited content type stays string for compatibility; tool-only payloads can omit it or contain null.
      tool_calls?: PromptToolCall[] | null,
      tool_results?: PromptToolResult[] | null,
      tool_call_id?: string | null
    }

    interface PromptToolCall {
      id?: string | null,
      type?: string | null,
      tool_id?: string | null,
      name?: string | null,
      arguments?: unknown,
      function?: {
        name: string,
        arguments: string
      } | null
    }

    interface PromptToolResult {
      id?: string | null,
      type?: string | null,
      tool_id?: string | null,
      name?: string | null,
      result?: unknown
    }

    interface PromptMessagePlaceholder {
      type: 'placeholder',
      name: string
    }

    type PromptTemplateItem = PromptTemplateMessage | PromptMessagePlaceholder

    type PromptFallbackValue =
      | string
      | PromptTemplateItem[]
      | { template: string | PromptTemplateItem[], version?: string, config?: Record<string, JSONType> }
    type PromptFallback = PromptFallbackValue | (() => PromptFallbackValue)

    interface GetPromptOptions {
      version?: number,
      fallback?: PromptFallback,
      targetingKey?: string,
      attributes?: Record<string, string | number | boolean>
    }

    interface ClearPromptCacheOptions {
      hot?: boolean,
      warm?: boolean
    }

    interface CreatePromptOptions {
      title?: string,
      description?: string,
      userVersion?: string,
      envIds?: string[],
      config?: Record<string, JSONType>
    }

    interface CreatePromptVersionOptions {
      description?: string,
      userVersion?: string,
      envIds?: string[],
      config?: Record<string, JSONType>
    }

    interface UpdatePromptOptions {
      title?: string,
      description?: string
    }

    interface UpdatePromptVersionOptions {
      description?: string,
      envIds?: string[]
    }

    // Preserve released output types; placeholder entries and null/omitted tool content are not fully described here.
    interface ManagedPrompt {
      readonly id: string,
      readonly version: string,
      readonly source: 'registry' | 'cache' | 'fallback' | 'ff' | 'resolve',
      readonly template: string | ReadonlyArray<Readonly<PromptTemplateMessage>>,
      readonly config: Readonly<Record<string, ReadonlyJSONType>>,
      readonly promptUuid?: string,
      readonly promptVersionUuid?: string,
      format (variables?: Record<string, unknown>): string | FormattedPromptMessage[]
      toAnnotation (variables?: Record<string, unknown>): Prompt
    }

    interface PromptResponse {
      id?: string,
      prompt_id?: string,
      title?: string,
      description?: string,
      created_at?: string,
      source?: string,
      num_versions?: number,
      in_registry?: boolean,
      created_from?: string,
      author?: string,
      ml_app?: string,
      ml_apps?: string[],
      last_version_created_at?: string,
      extracted_from?: string,
      config?: Record<string, JSONType>
    }

    interface PromptVersionResponse {
      id?: string,
      prompt_uuid?: string,
      prompt_id?: string,
      template?: string | PromptTemplateMessage[],
      version?: number,
      user_version?: string,
      created_at?: string,
      version_created_at?: string,
      author?: string,
      description?: string,
      ml_app?: string,
      config?: Record<string, JSONType>
    }

    interface DeletedPromptResponse {
      id?: string,
      prompt_id?: string,
      deleted_at?: string
    }

    /** JSON-serializable value accepted by LLMObs Experiments. */
    type JSONType = string | number | boolean | null | JSONType[] | { [key: string]: JSONType }

    type ReadonlyJSONType = string | number | boolean | null | ReadonlyArray<ReadonlyJSONType> | { readonly [key: string]: ReadonlyJSONType }

    /** Context passed to a record-level class evaluator. */
    interface EvaluatorContext {
      inputData: JSONType
      outputData: JSONType
      expectedOutput?: JSONType
      metadata: Record<string, JSONType>
      spanId?: string
      traceId?: string
    }

    /** Context passed to a summary class evaluator. */
    interface SummaryEvaluatorContext {
      inputs: JSONType[]
      outputs: JSONType[]
      expectedOutputs: JSONType[]
      evaluationResults: Record<string, JSONType[]>
      metadata: Array<Record<string, JSONType>>
    }

    interface EvaluatorResultOptions {
      reasoning?: string
      assessment?: 'pass' | 'fail'
      metadata?: Record<string, JSONType>
      tags?: Record<string, JSONType>
    }

    /** A metric value with optional evaluation details. */
    interface EvaluatorResult {
      value: JSONType
      reasoning?: string
      assessment?: 'pass' | 'fail'
      metadata?: Record<string, JSONType>
      tags?: Record<string, JSONType>
    }

    /** A result that emits several named metrics from one evaluator invocation. */
    interface MultiEvaluatorResult {
      values: Record<string, JSONType | EvaluatorResult>
      prefix: boolean
    }

    /** Error returned by a managed evaluator configured in Datadog. */
    interface RemoteEvaluatorError extends Error {
      status: string
      backendError: Record<string, JSONType>
    }

    /** Evaluator that references an LLM-as-a-judge evaluator configured in Datadog. */
    interface RemoteEvaluator extends BaseEvaluator {}
    interface ExperimentSummaryEvaluation extends EvaluatorResultOptions {
      value: any
      error: string | null
    }

    /** Base class for reusable synchronous or asynchronous record-level evaluators. */
    interface BaseEvaluator {
      readonly [baseEvaluatorBrand]: never
      name: string
      evaluate (context: EvaluatorContext): JSONType | EvaluatorResult | MultiEvaluatorResult | Promise<JSONType | EvaluatorResult | MultiEvaluatorResult>
    }

    /** Transforms the output (or expected output) before a built-in evaluator inspects it. */
    type EvaluatorOutputExtractor = (output: JSONType) => JSONType

    interface BuiltinEvaluatorOptions {
      /** Metric label. Defaults to the class name. */
      name?: string
    }

    interface LengthEvaluatorOptions extends BuiltinEvaluatorOptions {
      /** Inclusive minimum length. At least one of `minLength`/`maxLength` is required. */
      minLength?: number
      /** Inclusive maximum length. */
      maxLength?: number
      /** Unit to count. Default `'characters'`. */
      countType?: 'characters' | 'words' | 'lines'
      outputExtractor?: EvaluatorOutputExtractor
    }

    interface JSONEvaluatorOptions extends BuiltinEvaluatorOptions {
      /** Top-level keys that must be present in the parsed JSON object. */
      requiredKeys?: string[]
      outputExtractor?: EvaluatorOutputExtractor
    }

    interface StringCheckEvaluatorOptions extends BuiltinEvaluatorOptions {
      /** Comparison between output and expected output. Default `'eq'`. */
      operation?: 'eq' | 'ne' | 'contains' | 'icontains'
      /** Default `true`. Ignored for `icontains`. */
      caseSensitive?: boolean
      /** Trim both sides before comparing. Default `false`. */
      stripWhitespace?: boolean
      outputExtractor?: EvaluatorOutputExtractor
      expectedOutputExtractor?: EvaluatorOutputExtractor
    }

    interface RegexMatchEvaluatorOptions extends BuiltinEvaluatorOptions {
      pattern: string | RegExp
      /** `'search'` anywhere (default), `'match'` anchored at start, `'fullmatch'` whole string. */
      matchMode?: 'search' | 'match' | 'fullmatch'
      /** RegExp flags, e.g. `'i'`. */
      flags?: string
      outputExtractor?: EvaluatorOutputExtractor
    }

    interface SemanticSimilarityEvaluatorOptions extends BuiltinEvaluatorOptions {
      /** Returns the embedding vector for a text (sync or async). */
      embeddingFn: (text: string) => number[] | Promise<number[]>
      /** Normalized cosine similarity in [0, 1] at or above which the row passes. Default 0.7. */
      threshold?: number
    }

    interface StructuredOutputOptions {
      /** Ask the judge for a `reasoning` field alongside the label. Default `false`. */
      reasoning?: boolean
      reasoningDescription?: string
    }

    interface BooleanStructuredOutputOptions extends StructuredOutputOptions {
      description?: string
      /** Value that counts as `'pass'`. */
      passWhen?: boolean
    }

    interface ScoreStructuredOutputOptions extends StructuredOutputOptions {
      description: string
      minScore: number
      maxScore: number
      /** Scores below this fail. */
      minThreshold?: number
      /** Scores above this fail. */
      maxThreshold?: number
    }

    interface CategoricalStructuredOutputOptions extends StructuredOutputOptions {
      /** Category label -> description map. */
      categories: Record<string, string>
      /** Categories that count as `'pass'`. */
      passValues?: string[]
    }

    /** Structured-output definition used by `LLMJudge` to build the JSON schema and assess responses. */
    interface StructuredOutput {
      readonly label: string
      readonly reasoning: boolean
      toJsonSchema (): Record<string, JSONType>
    }

    type LLMJudgeProvider = 'openai' | 'anthropic' | 'azure_openai' | 'vertexai' | 'bedrock'

    /** Request handed to the user-supplied `LLMJudge` client. */
    interface LLMJudgeClientRequest {
      provider: LLMJudgeProvider | null
      model: string
      /** Rendered system (optional) and user prompts. */
      messages: Array<{ role: 'system' | 'user', content: string }>
      /** JSON schema the response must satisfy, or `null` when no structured output is configured. */
      jsonSchema: Record<string, JSONType> | null
      modelParams: Record<string, JSONType> | null
    }

    /**
     * Performs the judge LLM call (dd-trace-py `LLMClient`). With a structured output it must return the JSON text;
     * without one, the raw response is used as the metric value.
     */
    type LLMJudgeClient = (request: LLMJudgeClientRequest) => string | Promise<string>

    interface LLMJudgeOptions extends BuiltinEvaluatorOptions {
      /**
       * Prompt template. `{{input_data}}`, `{{output_data}}`, `{{expected_output}}`, `{{span_id}}`,
       * `{{trace_id}}` and `{{metadata.key}}` placeholders are rendered from the evaluator context.
       */
      userPrompt: string
      /** Performs the LLM request. No provider SDK is bundled. */
      client: LLMJudgeClient
      /** Model identifier forwarded to `client`; required to evaluate or publish. */
      model?: string
      systemPrompt?: string
      /** Structured output definition or raw JSON schema. */
      structuredOutput?: StructuredOutput | Record<string, JSONType>
      /** Forwarded to `client`; required for `experiments.publishEvaluator()`. */
      provider?: LLMJudgeProvider
      modelParams?: Record<string, JSONType>
    }

    interface LLMJudge extends BaseEvaluator {
      userPrompt: string
      systemPrompt: string | null
      model: string | null
      provider: LLMJudgeProvider | null
      modelParams: Record<string, JSONType> | null
    }

    /** Base class for reusable synchronous or asynchronous summary evaluators. */
    interface BaseSummaryEvaluator {
      readonly [baseSummaryEvaluatorBrand]: never
      name: string
      evaluate (context: SummaryEvaluatorContext): JSONType | EvaluatorResult | MultiEvaluatorResult | Promise<JSONType | EvaluatorResult | MultiEvaluatorResult>
    }

    /**
     * A task run over each dataset record during an experiment.
     */
    type ExperimentTask = (
      input: JSONType,
      config: Record<string, JSONType>,
      metadata?: Record<string, JSONType>
    ) => JSONType | Promise<JSONType>

    /** Scores a single task output. */
    type ExperimentEvaluatorFunction = (
      input: JSONType,
      output: JSONType,
      expectedOutput: JSONType
    ) => JSONType | EvaluatorResult | MultiEvaluatorResult | Promise<JSONType | EvaluatorResult | MultiEvaluatorResult>

    type ExperimentEvaluator = ExperimentEvaluatorFunction | BaseEvaluator

    /** Scores all rows in an experiment run and emits a summary metric. */
    type ExperimentSummaryEvaluatorFunction = (
      inputs: JSONType[],
      outputs: JSONType[],
      expectedOutputs: JSONType[],
      evaluatorResults: Record<string, JSONType[]>,
      metadata?: Array<Record<string, JSONType>>
    ) => JSONType | EvaluatorResult | MultiEvaluatorResult | Promise<JSONType | EvaluatorResult | MultiEvaluatorResult>

    type ExperimentSummaryEvaluator = ExperimentSummaryEvaluatorFunction | BaseSummaryEvaluator

    interface DatasetRecord {
      id: string | null
      input: JSONType
      expectedOutput: JSONType
      metadata: Record<string, JSONType>
      tags: string[]
    }

    interface DatasetRecordNew {
      id?: string
      inputData: JSONType
      expectedOutput?: JSONType
      metadata?: Record<string, JSONType>
      tags?: string[]
    }

    interface CreateDatasetOptions {
      /** Override the configured project for this dataset. */
      projectName?: string
      description?: string
      records?: DatasetRecordNew[]
    }

    interface ExperimentOptions {
      name: string
      dataset: Dataset
      task: ExperimentTask
      /** Override the configured project for this experiment. */
      projectName?: string
      /** Evaluators keyed by metric label, or named functions or class instances. */
      evaluators?: Record<string, ExperimentEvaluator> | ExperimentEvaluator[]
      /** Summary evaluators keyed by metric label, or named functions or class instances. */
      summaryEvaluators?: Record<string, ExperimentSummaryEvaluator> | ExperimentSummaryEvaluator[]
      description?: string
      config?: Record<string, JSONType>
      tags?: Record<string, string>
      /** Number of full experiment runs to execute. Default 1. */
      runs?: number
    }

    interface ExperimentRunOptions {
      /** Maximum retries for task and evaluator failures. Default 0. */
      maxRetries?: number
      /** Delay before a retry, in milliseconds. Default 100 * (attempt + 1). */
      retryDelay?: (attempt: number) => number
      /** Reject on the first task/evaluator error instead of capturing it. Default false. */
      throwOnErrors?: boolean
      /** Maximum number of task/evaluator executions to process concurrently. Default 10. */
      concurrency?: number
    }

    interface PullDatasetOptions {
      /** Override the configured project for this dataset pull. */
      projectName?: string
      /** Dataset version to pull. Defaults to latest. */
      version?: number
      /** Wait until at least this many records are readable (absorbs write lag). */
      expectedRecordCount?: number
      /** Maximum total time to wait, in ms. Default 30000. */
      maxWaitMs?: number
      /** Filter records by these tags. */
      tags?: string[]
    }

    interface ExperimentResultRow {
      index: number
      spanId: string
      traceId: string
      startNs: number
      durationNs: number
      input: JSONType
      output: JSONType
      expectedOutput: JSONType
      readonly isError: boolean
      errorType: string | null
      errorMessage: string | null
      evaluations: Record<string, JSONType>
      evaluationErrors: Record<string, string>
      /** Only set on rows pulled with `experiments.pullExperiment()`. */
      evaluationDetails?: Record<string, ExperimentEvaluationDetail>
    }

    /** Full evaluation metric for a pulled experiment row. */
    interface ExperimentEvaluationDetail {
      value: JSONType
      /** Metric type: `boolean`, `score`, `categorical` or `json`. */
      type: string
      reasoning: string | null
      assessment: string | null
      status: string | null
      error: JSONType
    }

    /** Experiment metadata returned by `listExperiments()` / `pullExperiment()`. */
    interface ExperimentSummary {
      id: string
      name: string
      /** Logical experiment name as returned by the backend. */
      experiment: string
      projectId: string
      datasetId: string
      datasetVersion: number
      description: string
      config: Record<string, JSONType>
      runCount: number
      /** `key:value` metadata tags parsed into an object, e.g. `{ project_name: 'my-project' }`. */
      tags: Record<string, string | string[]>
      parentExperimentId: string | null
      aggregateData: Record<string, JSONType> | null
      status: string | null
      error: string | null
      createdAt: string | null
      updatedAt: string | null
    }

    interface PulledExperiment extends ExperimentSummary {
      /** Project name from the experiment tags, or the configured project. */
      projectName: string
      url: string | null
      /** Rows and evaluations reconstructed from the experiment's span events. */
      result: ExperimentResult
    }

    interface ListExperimentsOptions {
      experimentName?: string
      /** Metadata filter, e.g. `{ tags: ['git.commit.sha:abc'] }`. */
      metadataFilter?: Record<string, JSONType>
      parentExperimentIds?: string[]
      /** Defaults to the configured project. */
      projectName?: string
      /** Page size (1-5000). Default 100. */
      pageLimit?: number
      /** Stop after this many experiments. Default: all pages. */
      maxResults?: number
    }

    interface PublishEvaluatorOptions {
      /** Agent service (ML app) the evaluator is attached to. Defaults to the configured `mlApp` / `service`. */
      agentService?: string
      /** @deprecated Use `agentService`. */
      mlApp?: string
      /** Overrides the evaluator's name. */
      evalName?: string
      /** Maps prompt template variables to span fields, e.g. `{ question: 'input_data' }`. */
      variableMapping?: Record<string, string>
    }

    interface CreateDatasetFromCsvOptions {
      csvPath: string
      datasetName: string
      /** CSV columns that make up each record's input object. */
      inputDataColumns: string[]
      expectedOutputColumns?: string[]
      metadataColumns?: string[]
      /** Single-character delimiter. Default `,`. */
      csvDelimiter?: string
      description?: string
      projectName?: string
      /** Skip duplicate rows server-side. Default `true`. */
      deduplicate?: boolean
      /** Column used as the record id. */
      idColumn?: string
    }

    interface ExperimentRun {
      runId: string
      /** 1-based run iteration. */
      runIteration: number
      /** Whether this run had a task, row-evaluator, or summary-evaluator error. */
      hasError: boolean
      rows: ExperimentResultRow[]
      summaryEvaluations: Record<string, ExperimentSummaryEvaluation>
    }

    interface ExperimentResult {
      experimentId: string
      /** Rows from the first run, kept as a compatibility alias. */
      rows: ExperimentResultRow[]
      /** Summary evaluator results from the first run, kept as a compatibility alias. */
      summaryEvaluations: Record<string, ExperimentSummaryEvaluation>
      /** All experiment runs. */
      runs: ExperimentRun[]
      /** Dashboard URL for the experiment. */
      url: string
    }

    type ExternalExperimentTimestamp = number | string | Date

    interface StartExperimentDatasetOptions {
      /** Existing dataset id. When omitted, a placeholder dataset is created. */
      id?: string
      /** Dataset version to associate with the experiment. */
      version?: number
      /** Placeholder dataset name. Defaults to `<experiment name> dataset`. */
      name?: string
      /** Placeholder dataset description. */
      description?: string
    }

    interface StartExperimentOptions {
      name: string
      description?: string
      /** Override the configured project name for this external experiment. */
      projectName?: string
      dataset?: StartExperimentDatasetOptions
      config?: Record<string, JSONType>
      metadata?: Record<string, JSONType>
      tags?: Record<string, string>
    }

    interface ExternalExperimentSpanInput {
      name?: string
      input?: JSONType
      output?: JSONType
      expectedOutput?: JSONType
      metadata?: Record<string, JSONType>
      tags?: Record<string, string>
      startedAt?: ExternalExperimentTimestamp
      completedAt?: ExternalExperimentTimestamp
      durationMs?: number
      error?: string | Error | { type?: string, name?: string, message?: string, stack?: string }
      datasetRecordId?: string
      runId?: string
      runIteration?: number
    }

    interface ExternalExperimentSpan {
      experimentId: string
      spanId: string
      traceId: string
      url: string | null
    }

    interface ExternalExperimentMetric {
      label: string
      value?: JSONType
      error?: string | Error
      timestamp?: ExternalExperimentTimestamp
      tags?: Record<string, string>
      source?: string
    }

    interface ExternalExperimentCloseOptions {
      status?: string
      error?: string | Error
    }

    interface ExternalExperiment {
      experimentId (): string
      name (): string
      url (): string | null
      submitSpan (input?: ExternalExperimentSpanInput): Promise<ExternalExperimentSpan>
      submitEvaluationMetrics (
        span: { experimentId?: string, spanId: string, traceId: string },
        metrics: ExternalExperimentMetric[]
      ): Promise<void>
      close (options?: ExternalExperimentCloseOptions): Promise<void>
    }

    interface DatasetPushResult {
      /** Number of records from this push that were confirmed with a record id. */
      pushedCount: number
      /** Number of records attempted in this push. */
      totalCount: number
    }

    interface Dataset {
      addRecord (
        input: JSONType,
        expectedOutput?: JSONType,
        metadata?: Record<string, JSONType>,
        tags?: string[]
      ): Dataset
      /** Add multiple records to the dataset. */
      addRecords (records: DatasetRecordNew[]): Dataset
      /** Update fields on an existing dataset record. */
      update (index: number, fields: {
        input?: JSONType
        expectedOutput?: JSONType
        metadata?: Record<string, JSONType>
      }): Dataset
      /** Delete an existing dataset record. */
      delete (index: number): Dataset
      /** Add tags to a dataset record. */
      addTags (index: number, tags: string[]): Dataset
      /** Remove tags from a dataset record. */
      removeTags (index: number, tags: string[]): Dataset
      /** Replace all tags on a dataset record. */
      replaceTags (index: number, tags: string[]): Dataset
      /** Creates the dataset remotely if needed and pushes any unpushed records. */
      push (): Promise<DatasetPushResult>
      name (): string
      description (): string
      id (): string | null
      projectId (): string | null
      /** Project associated with the client used to create or pull this dataset. */
      projectName (): string | null | undefined
      version (): number | null
      latestVersion (): number | null
      records (): DatasetRecord[]
      /** Return the tags used to filter this dataset. */
      filterTags (): string[]
      /** Dashboard URL for the dataset, or null until pushed. */
      url (): string | null
    }

    interface Experiment {
      name (): string
      experimentId (): string | null
      url (): string | null
      run (options?: ExperimentRunOptions): Promise<ExperimentResult>
    }

    /** Configuration passed to every prompt optimization experiment. */
    interface PromptOptimizationConfig {
      /** Initial prompt; replaced by the candidate prompt on each iteration. */
      prompt: string
      /** Model the task runs against; forwarded to the optimization LLM as context. */
      modelName?: string
      /** Output structure the optimized prompt must enforce. */
      evaluationOutputFormat?: JSONType
      /** Number of runs per experiment. */
      runs?: number
      [key: string]: JSONType | undefined
    }

    /** Argument passed to `PromptOptimizationOptions.optimizationTask`. */
    interface OptimizationTaskRequest {
      systemPrompt: string
      userPrompt: string
      config: PromptOptimizationConfig
      /** `systemPrompt` and `userPrompt` as chat messages, ready for a chat completion call. */
      messages: Array<{ role: 'system' | 'user', content: string }>
      /** `config.modelName` when set. */
      model: string | null
    }

    type OptimizationTask = (request: OptimizationTaskRequest) => string | Promise<string>

    type SummaryEvaluations = Record<string, { value: any, error: string | null }>

    interface PromptOptimizationOptions {
      name: string
      dataset: Dataset
      /** Task under optimization; receives the current prompt as `config.prompt`. */
      task: ExperimentTask
      /** Calls the LLM that rewrites the prompt and returns the improved prompt text. */
      optimizationTask: OptimizationTask
      evaluators: Record<string, ExperimentEvaluator> | ExperimentEvaluator[]
      summaryEvaluators: Record<string, ExperimentSummaryEvaluator> | ExperimentSummaryEvaluator[]
      /** Reduces summary evaluations to the scalar being maximized. */
      computeScore: (summaryEvaluations: SummaryEvaluations) => number | null | undefined
      config: PromptOptimizationConfig
      /** Maps a result row to a label used to pick representative examples. */
      labelize?: (row: ExperimentResultRow) => string | null | undefined
      /** Stops after the iteration whose summary evaluations satisfy it. */
      stoppingCondition?: (summaryEvaluations: SummaryEvaluations) => boolean
      /** Number of optimization iterations after the baseline. Default 5. */
      maxIterations?: number
      /** Defaults to the dataset project, then the configured project. */
      projectName?: string
      tags?: Record<string, string>
      /**
       * `true` splits 60/20/20 (or 80/20 with `testDataset`); an array gives explicit
       * `[train, valid, test]` or `[train, valid]` ratios.
       */
      datasetSplit?: boolean | number[]
      /** Held-out dataset (or name to pull) scored once with the best prompt. */
      testDataset?: string | Dataset
    }

    interface PromptOptimizationRunOptions {
      /** Forwarded to each experiment run. */
      concurrency?: number
    }

    interface OptimizationIterationData {
      /** 0 for the baseline, then 1..maxIterations. */
      iteration: number
      prompt: string
      /** Scored experiment (the validation experiment when splitting). */
      results: ExperimentResult
      score: number | null
      experimentUrl: string | null
      summaryEvaluations: SummaryEvaluations
      /** Only set when dataset splitting is enabled. */
      trainExperimentUrl?: string | null
    }

    interface OptimizationResult {
      readonly name: string
      readonly initialPrompt: string
      readonly iterations: OptimizationIterationData[]
      readonly bestIteration: number
      readonly bestPrompt: string
      readonly bestScore: number | null
      readonly bestExperimentUrl: string | null
      /** Iterations run, including the baseline. */
      readonly totalIterations: number
      /** Only set when dataset splitting is enabled. */
      readonly testScore: number | null
      readonly testExperimentUrl: string | null
      readonly testResults: ExperimentResult | null
      getHistory (): OptimizationIterationData[]
      getScoreHistory (): Array<number | null>
      getPromptHistory (): string[]
      summary (): string
    }

    interface PromptOptimization {
      readonly name: string
      run (options?: PromptOptimizationRunOptions): Promise<OptimizationResult>
    }

    interface Experiments {
      BaseEvaluator: typeof BaseEvaluator
      BaseSummaryEvaluator: typeof BaseSummaryEvaluator
      EvaluatorContext: typeof EvaluatorContext
      SummaryEvaluatorContext: typeof SummaryEvaluatorContext
      EvaluatorResult: typeof EvaluatorResult
      MultiEvaluatorResult: typeof MultiEvaluatorResult
      RemoteEvaluator: typeof RemoteEvaluator
      RemoteEvaluatorError: typeof RemoteEvaluatorError
      LLMJudge: typeof LLMJudge
      BooleanStructuredOutput: typeof BooleanStructuredOutput
      ScoreStructuredOutput: typeof ScoreStructuredOutput
      CategoricalStructuredOutput: typeof CategoricalStructuredOutput
      StringCheckEvaluator: typeof StringCheckEvaluator
      RegexMatchEvaluator: typeof RegexMatchEvaluator
      LengthEvaluator: typeof LengthEvaluator
      JSONEvaluator: typeof JSONEvaluator
      SemanticSimilarityEvaluator: typeof SemanticSimilarityEvaluator
      /** Create a local dataset buffer; pushed on the first experiment run. */
      createDataset (name: string, description?: string): Dataset
      createDataset (name: string, options?: CreateDatasetOptions): Dataset
      /** Pull an existing dataset (with records) by name. */
      pullDataset (name: string, options?: PullDatasetOptions): Promise<Dataset>
      /** Build an experiment to run over a dataset. */
      experiment (options: ExperimentOptions): Experiment
      /** Start an externally-driven experiment. */
      startExperiment (options: StartExperimentOptions): Promise<ExternalExperiment>
      /** Publish an `LLMJudge` as a custom evaluator configuration (published disabled). */
      publishEvaluator (evaluator: LLMJudge, options?: PublishEvaluatorOptions): Promise<{ uiUrl: string | null }>
      /** Fetch an existing experiment's metadata plus its rows and evaluations. */
      pullExperiment (experimentId: string): Promise<PulledExperiment>
      /** List experiments in a project. */
      listExperiments (options?: ListExperimentsOptions): Promise<ExperimentSummary[]>
      /** Create a dataset from a CSV file and bulk-upload its rows. */
      createDatasetFromCsv (options: CreateDatasetFromCsvOptions): Promise<Dataset>
      /**
       * Build a prompt optimization that iteratively improves `config.prompt` via experiments.
       * @experimental The API may change in a future minor release.
       */
      optimizePrompt (options: PromptOptimizationOptions): PromptOptimization
    }

    interface LLMObservabilitySpan {
      /**
       * The span kind
       */
      kind: spanKind,

      /**
       * The input content associated with the span.
       */
      input: { content: JSONType, role?: string }[]

      /**
       * The output content associated with the span.
       */
      output: { content: JSONType, role?: string }[]

      /**
       * The expected output associated with an experiment span.
       * Delete this property or set it to `undefined` to omit the expected output.
       */
      expectedOutput?: JSONType

      /**
       * The intent that the agent gave for an MCP server tool call.
       * Set it to a redacted value to redact it, or to `undefined` to omit it.
       */
      intent?: string

      /**
       * Get a tag from the span.
       * @param key The key of the tag to get.
       * @returns The value of the tag, or `undefined` if the tag does not exist.
       */
      getTag (key: string): string | undefined
    }

    interface EvaluationOptions {
      /**
       * The name of the evaluation metric
       */
      label: string,

      /**
       * The type of evaluation metric, one of 'categorical', 'score', or 'boolean'
       */
      metricType: 'categorical' | 'score' | 'boolean' | 'json',

      /**
       * The value of the evaluation metric.
       * Must be string for 'categorical' metrics, number for 'score' metrics, boolean for 'boolean' metrics and a JSON object for 'json' metrics.
       */
      value: string | number | boolean | { [key: string]: any },

      /**
       * An object of string key-value pairs to tag the evaluation metric with.
       */
      tags?: { [key: string]: any },

      /**
       * The name of the ML application
       */
      mlApp?: string,

      /**
       * The timestamp in milliseconds when the evaluation metric result was generated.
       */
      timestampMs?: number

      /**
       * Reasoning for the evaluation result.
       */
      reasoning?: string,

      /**
       * Whether the evaluation passed or failed. Valid values are pass and fail.
       */
      assessment?: 'pass' | 'fail',

      /**
       * Arbitrary JSON data associated with the evaluation.
       */
      metadata?: { [key: string]: any }
    }

    interface FeedbackSubmitter {
      /**
       * The identifier of the end user who submitted the feedback.
       */
      id: string,

      /**
       * The type of submitter, e.g. 'user'.
       */
      type?: string
    }

    interface FeedbackOptions {
      /**
       * The name of the feedback metric
       */
      label: string,

      /**
       * The type of feedback metric, one of 'categorical', 'score', 'boolean', 'json' or 'text'
       */
      metricType: 'categorical' | 'score' | 'boolean' | 'json' | 'text',

      /**
       * The value of the feedback metric.
       * Must be string for 'categorical' and 'text' metrics, number for 'score' metrics, boolean for 'boolean' metrics and a JSON object for 'json' metrics.
       */
      value: string | number | boolean | { [key: string]: any },

      /**
       * Who submitted the feedback.
       */
      submitter: llmobs.FeedbackSubmitter,

      /**
       * The span context of the span to attach the feedback to, as returned by `llmobs.exportSpan()`.
       * Exactly one of `span`, `spanId`, `traceId`, `sessionId` or `feedbackJoinKey` must be provided.
       */
      span?: llmobs.ExportedLLMObsSpan,

      /**
       * The ID of the span to attach the feedback to.
       */
      spanId?: string,

      /**
       * The ID of the trace to attach the feedback to.
       */
      traceId?: string,

      /**
       * The ID of the session to attach the feedback to.
       */
      sessionId?: string,

      /**
       * A customer-defined key to attach the feedback to.
       */
      feedbackJoinKey?: string,

      /**
       * An object of string key-value pairs to tag the feedback with.
       * A `null` or `undefined` value is sent as the string `"null"` or `"undefined"`.
       */
      tags?: { [key: string]: string | null | undefined },

      /**
       * The name of the ML application
       */
      mlApp?: string,

      /**
       * The timestamp in milliseconds when the feedback was generated.
       */
      timestampMs?: number,

      /**
       * Reasoning for the feedback.
       */
      reasoning?: string,

      /**
       * Whether the feedback passed or failed. Valid values are pass and fail.
       */
      assessment?: 'pass' | 'fail'
    }

    interface Document {
      /**
       * Document text
       */
      text?: string,

      /**
       * Document name
       */
      name?: string,

      /**
       * Document ID
       */
      id?: string,

      /**
       * Score of the document retrieval as a source of ground truth
       */
      score?: number
    }

    /**
     * Represents a single LLM chat model message
     */
    interface Message {
      /**
       * Content of the message.
       */
      content: string,

      /**
       * Role of the message (ie system, user, ai)
       */
      role?: string,

      /**
       * Tool calls of the message
       */
      toolCalls?: ToolCall[],

      /**
       * Audio segments attached to the message (e.g. speech input/output)
       */
      audioParts?: AudioPart[],

      /**
       * Images attached to the message (e.g. vision input, generated output)
       */
      imageParts?: ImagePart[],
    }

    /**
     * Represents an audio segment attached to an LLM chat model message.
     */
    interface AudioPart {
      /**
       * The MIME type of the audio (e.g. "audio/wav", "audio/mpeg")
       */
      mimeType: string,

      /**
       * The audio content as a base64-encoded string
       */
      content: string,
    }

    /**
     * Represents an image attached to an LLM chat model message, carrying exactly
     * one of inline `content` or an `attachmentKey`. Supplying neither or both is
     * rejected by the tagger, and the union keeps both shapes from type-checking.
     */
    type ImagePart = {
      /**
       * The MIME type of the image (e.g. "image/png", "image/jpeg")
       */
      mimeType: string,

      /**
       * The image content as a base64-encoded string
       */
      content: string,

      /**
       * Explicitly excluded when inline content is present to maintain type safety.
       */
      attachmentKey?: never,
    } | {
      /**
       * The MIME type of the image (e.g. "image/png", "image/jpeg")
       */
      mimeType: string,

      /**
       * Key of an already-uploaded image, in place of inline content
       */
      attachmentKey: string,

      /**
       * Explicitly excluded when an attachment key is present to maintain type safety.
       */
      content?: never,
    }

    /**
     * Represents a single tool call for an LLM chat model message
     */
    interface ToolCall {
      /**
       * Name of the tool
       */
      name?: string,

      /**
       * Arguments passed to the tool
       */
      arguments?: { [key: string]: any },

      /**
       * The tool ID
       */
      toolId?: string,

      /**
       * The tool type
       */
      type?: string
    }

    /**
     * A Prompt object that represents the prompt template used for an LLM call.
     * Used to power LLM Observability prompts and hallucination evaluations.
     */
    interface Prompt {
      /**
       * Version of the prompt
       */
      version?: string,


      /**
       * The id of the prompt set by the user. Should be unique per mlApp.
       */
      id?: string,

      /**
       * An object of string key-value pairs that will be used to render the prompt
       */
      variables?: Record<string, string>,

      /**
       * List of tags to add to the prompt run.
       */
      tags?: Record<string, string>,


      /**
       * A list of variable key names that contains query information
       */
      queryVariables?: string[],

      /**
       * A list of variable key names that contain ground truth context information.
       */
      contextVariables?: string[],

      /**
       * A template string or chat message template list.
       */
      template?: string | Message[]

      /** Internal Datadog prompt identity. */
      promptUuid?: string,

      /** Internal Datadog prompt-version identity. */
      promptVersionUuid?: string
    }

    interface ToolDefinition {
      name : string,
      description? : string,
      schema? : {[key : string] : any}
      version? : string
    }

    interface AgentToolParameter {
      type?: string,
      required?: boolean
    }

    /**
     * A plain JSON Schema object with `type: 'object'`, which is how it is told apart from a parameter map.
     * Schema-library objects (for example Zod schemas) must be converted first, for example with
     * `z.toJSONSchema()`, or they are dropped.
     */
    interface AgentToolJsonSchema {
      type: 'object',
      properties: { [param: string]: { type?: string, [key: string]: unknown } },
      required?: string[]
    }

    interface AgentTool {
      name: string,
      description?: string,
      /**
       * Parameters as `{ [param]: { type, required } }`, or a JSON Schema object, which is flattened to the
       * same shape.
       */
      parameters?: { [param: string]: AgentToolParameter } | AgentToolJsonSchema
    }

    /**
     * Inference parameters reported in an agent manifest. Keys are accepted in snake_case or camelCase and
     * reported in snake_case. Other keys are dropped, since provider-specific settings can carry secrets.
     */
    interface AgentModelSettings {
      frequency_penalty?: number,
      frequencyPenalty?: number,
      logit_bias?: { [token: string]: number },
      logitBias?: { [token: string]: number },
      logprobs?: boolean,
      max_tokens?: number,
      maxTokens?: number,
      parallel_tool_calls?: boolean,
      parallelToolCalls?: boolean,
      presence_penalty?: number,
      presencePenalty?: number,
      seed?: number,
      stop_sequences?: string[],
      stopSequences?: string[],
      temperature?: number,
      timeout?: number,
      tool_choice?: string,
      toolChoice?: string,
      top_k?: number,
      topK?: number,
      top_logprobs?: number,
      topLogprobs?: number,
      top_p?: number,
      topP?: number
    }

    /**
     * Declares the agent an `agent` span represents. `version` is set as an `agent_version` tag on the agent
     * span and its child spans within the same process. The other fields are reported as the agent's manifest.
     * Only applies to `agent` spans. Unreportable values are dropped with a warning, and unset values
     * (`undefined`, `null`, `''`, `[]`) leave what an earlier annotation declared in place.
     */
    interface Agent {
      /** The version of the agent. Must not contain a comma. */
      version?: string,
      /** The agent's name. Defaults to the agent span's name. */
      name?: string,
      /** The system instructions the agent runs with. */
      instructions?: string,
      /** The model the agent is configured to call. */
      model?: string,
      /** Inference parameters. Replaces the settings an earlier annotation declared as a whole. */
      modelSettings?: AgentModelSettings,
      /** The tools the agent can call. Replaces tools declared by an earlier annotation. */
      tools?: AgentTool[]
    }

    /**
     * Annotation options for LLM Observability spans.
     */
    interface AnnotationOptions {
      /**
       * A single input string, object, or a list of objects based on the span kind:
       * 1. LLM spans: accepts a string, or an object of the form {content: "...", role: "..."}, or a list of objects with the same signature.
       * 2. Embedding spans: accepts a string, list of strings, or an object of the form {text: "...", ...}, or a list of objects with the same signature.
       * 3. Other: any JSON serializable type
       */
      inputData?: string | Message | Message[] | Document | Document[] | { [key: string]: any },

      /**
       * A single output string, object, or a list of objects based on the span kind:
       * 1. LLM spans: accepts a string, or an object of the form {content: "...", role: "..."}, or a list of objects with the same signature.
       * 2. Retrieval spans: An object containing any of the key value pairs {name: str, id: str, text: str, source: number} or a list of dictionaries with the same signature.
       * 3. Other: any JSON serializable type
       */
      outputData?: string | Message | Message[] | Document | Document[] | { [key: string]: any },

      /**
       * Object of JSON serializable key-value metadata pairs relevant to the input/output operation described by the LLM Observability span.
       */
      metadata?: { [key: string]: any },

      /**
       * Object of JSON serializable key-value metrics (number) pairs, such as `{input,output,total}Tokens`
       */
      metrics?: { [key: string]: number },

      /**
       * Object of JSON serializable key-value tag pairs to set or update on the LLM Observability span regarding the span's context.
       */
      tags?: { [key: string]: any },

      /**
       * List of tag keys to propagate to LLM Observability cost and token metrics emitted from this span.
       * Each key must already be present in `tags` from this call or from a previous annotation on the
       * same span.
       */
      costTags?: string[],

      /**
       * A Prompt object that represents the prompt used for an LLM call. Only used on `llm` spans.
       */
      prompt?: Prompt,
      /**
       * A list of ToolDefinition object that represents the tools available to the LLM for this span
       * Each definition requires a `name` and optionally accepts `description`, `schema`, and `version`.
       * */
      toolDefinitions?: ToolDefinition[],

      /**
       * Declares the agent this span represents. Only used on `agent` spans.
       */
      agent?: Agent,

      /**
       * The intent that the agent gave for an MCP server tool call.
       * Used on MCP server tool spans. Other span kinds store it but do not show it.
       */
      intent?: string
    }

    interface AnnotationContextOptions {
      /**
       * Dictionary of JSON serializable key-value tag pairs to set or update on the LLMObs span regarding the span's context.
       */
      tags?: { [key: string]: any },

      /**
       * List of tag keys to propagate to LLM Observability cost and token metrics emitted from each span
       * in the context.
       * Each key must already be present in `tags` on the span when it starts.
       */
      costTags?: string[],

      /**
       * Set to override the span name for any spans annotated within the returned context.
       */
      name?: string,

      /**
       * A Prompt object that represents the prompt used for an LLM call. Only used on `llm` spans.
       */
      prompt?: Prompt,

      /**
       * Declares the agent running in this context, read when the context is entered. The version and manifest
       * are reported on every `agent` span in the context, nested ones included. Use `annotate` on a nested agent
       * span to declare its own agent.
       */
      agent?: Agent,
    }

    interface RoutingContextOptions {
      /**
       * The Datadog API key for the target organization.
       */
      ddApiKey: string,

      /**
       * The Datadog site for the target organization (e.g., 'datadoghq.eu').
       */
      ddSite?: string,
    }

    /**
     * An object containing the span ID and trace ID of interest
     */
    interface ExportedLLMObsSpan {
      /**
       * Trace ID associated with the span of interest
       */
      traceId: string,

      /**
       * Span ID associated with the span of interest
       */
      spanId: string,
    }

    interface LLMObsSpanOptions extends SpanOptions {
      /**
       * LLM Observability span kind. One of `agent`, `workflow`, `task`, `tool`, `retrieval`, `embedding`, or `llm`.
       */
      kind: llmobs.spanKind,

      /**
       * The ID of the underlying user session. Required for tracking sessions.
       */
      sessionId?: string,

      /**
       * The name of the ML application that the agent is orchestrating.
       * If not provided, the default value will be set to mlApp provided during initialization, or `DD_LLMOBS_ML_APP`.
       * @env DD_LLMOBS_ML_APP
       */
      mlApp?: string,

      /**
       * The name of the invoked LLM or embedding model. Only used on `llm` and `embedding` spans.
       */
      modelName?: string,

      /**
       * The name of the invoked LLM or embedding model provider. Only used on `llm` and `embedding` spans.
       * If not provided for LLM or embedding spans, a default value of 'custom' will be set.
       */
      modelProvider?: string,

      /**
       * The version of the agent, set as an `agent_version` tag on the agent span and its child spans within the
       * same process. Must not contain a comma. Only used on `agent` spans, and wins over a version declared by an
       * enclosing `annotationContext`.
       */
      version?: string,
    }

    interface LLMObsNamedSpanOptions extends LLMObsSpanOptions {
      /**
       * The name of the traced operation. This is a required option.
       */
      name: string,
    }

    interface LLMObsNamelessSpanOptions extends LLMObsSpanOptions {
      /**
       * The name of the traced operation.
       */
      name?: string,
    }

    /**
     * Options for enabling LLM Observability tracing.
     */
    interface LLMObsEnableOptions {
      /**
       * The name of the LLM Observability project used for experiments.
       * @env DD_LLMOBS_PROJECT_NAME
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      projectName?: string,

      /**
       * The name of your ML application.
       * @env DD_LLMOBS_ML_APP
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      mlApp?: string,

      /**
       * Set to `true` to disable sending data that requires a Datadog Agent.
       * @env DD_LLMOBS_AGENTLESS_ENABLED
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      agentlessEnabled?: boolean,

      /**
       * The proportion of LLM Observability traces to sample, between `0` and `1` (inclusive).
       * The decision is computed once per trace, propagated across services, and recorded on every
       * span; spans are always sent and the decision is honored at ingestion time. Defaults to `1`.
       * @env DD_LLMOBS_SAMPLE_RATE
       * Programmatic configuration takes precedence over the environment variables listed above.
       */
      sampleRate?: number,
    }

    /** Options accepted by the deprecated runtime `llmobs.enable()` method. */
    type LLMObsRuntimeEnableOptions = Omit<LLMObsEnableOptions, 'projectName'>

    /** @hidden */
    type spanKind = 'agent' | 'workflow' | 'task' | 'tool' | 'retrieval' | 'embedding' | 'llm'
  }
}

/**
 * Singleton returned by the module. It has to be initialized before it will
 * start tracing. If not initialized, or initialized and disabled, it will use
 * a no-op implementation.
 */
declare const tracer: Tracer;

export = tracer;
