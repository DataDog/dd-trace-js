'use strict'

const dc = require('dc-polyfill')

const { storage } = require('../../datadog-core')

const { getEnvironmentVariable } = require('../../dd-trace/src/config/helper')
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const { isError } = require('../../dd-trace/src/util')
const TracingPlugin = require('../../dd-trace/src/plugins/tracing')
const log = require('../../dd-trace/src/log')
const { setDataStreamsContext } = require('../../dd-trace/src/datastreams/context')
const {
  getTraceTree, clearTraceTree, didFunctionColdStart, isProactiveInitialization,
  isManagedInstancesMode, isProvisionedConcurrency,
} = require('../../dd-trace/src/lambda/cold-start')
const ColdStartTracer = require('./cold-start-tracer')
const TraceContextExtractor = require('./context/extractor')
const { injectAuthorizerSpan } = require('./context/http')
const SpanInferrer = require('./span-inferrer')
const { patchConsole, unpatchConsole } = require('./console-patcher')
const { extractDurableFunctionContext, extractDurableExecutionStatus } = require('./context/durable-function')
const { getInvocationTags } = require('./invocation-metadata')
const { tagObject } = require('./payload')
const { processAppsecRequest, processAppsecResponse } = require('./appsec')
const { getSpanPointerAttributes } = require('./span-pointers')
const { addLambdaTriggerTags } = require('./xray')
const { parseEventSource, extractTriggerTags, extractHTTPStatusCodeTag } = require('./trigger')

const legacyStorage = storage('legacy')

const invocationStartChannel = dc.channel('datadog:aws-lambda:invocation:start')
const invocationEndChannel = dc.channel('datadog:aws-lambda:invocation:end')
const appsecStartChannel = dc.channel('datadog:lambda:start-invocation')

class AwsLambdaPlugin extends TracingPlugin {
  /** @param {...object} args Plugin constructor arguments. */
  constructor (...args) {
    super(...args)
    this.addSub('datadog:aws-lambda:invocation:prepare', this.prepare)
  }

  /**
   * Subscribers publish synchronously; the instrumentation awaits this explicit preparation promise
   * before publishing span start. No invocation span is created during extraction.
   * @param {object} context Invocation channel context.
   */
  prepare (context) {
    const overrides = context.shimConfig ? context.shimConfig.userConfig : context.config
    const config = {
      traceExtractor: getHandlerConfig(context, 'traceExtractor', this.config.traceExtractor),
      decodeAuthorizerContext: getHandlerConfig(context,
        'decodeAuthorizerContext', this.config.decodeAuthorizerContext),
      // The shim falls back only for undefined; an explicit null stays disabled.
      dataStreamsEnabled: overrides?.dataStreamsEnabled === undefined
        ? this.config.dataStreamsEnabled
        : overrides.dataStreamsEnabled,
    }
    const extractor = new TraceContextExtractor(this.tracer, config)
    const apply = extracted => {
      context.stepFunctionContext = extracted.stepFunctionContext
      const merge = context.shimConfig
        ? context.config.mergeDatadogXrayTraces
        : context.config?.mergeXrayTraces ?? context.config?.mergeDatadogXrayTraces ?? this.config.mergeXrayTraces
      if (extracted.source === 'event' || merge) {
        context.parent = extracted.spanContext
        context.parentSource = extracted.source
      }
    }
    // Match the shim's stale-span cleanup before detaching the extraction scope.
    try {
      const activeSpan = this.tracer.scope().active()
      if (activeSpan && typeof activeSpan.finish === 'function') activeSpan.finish()
    } catch (error) {
      log.debug('Unable to finish stale Lambda span: %s', error)
    }
    try {
      let dataStreamsContext
      let extracted
      try {
        extracted = this.tracer.scope().activate(null, () => {
          try {
            return extractor.extract(context.event, context.context)
          } finally {
            if (config.dataStreamsEnabled && !config.traceExtractor) {
              dataStreamsContext = legacyStorage.getStore()?.dataStreamsContext
            }
          }
        })
      } finally {
        // Default shim extraction leaves its consume pathway in the caller's scope, even when it
        // throws. Custom fallback retains its separate async scope; preserve that source distinction.
        if (config.dataStreamsEnabled && !config.traceExtractor) setDataStreamsContext(dataStreamsContext)
      }
      if (config.traceExtractor) {
        context.preparation = extracted.then(apply).catch(error => {
          log.error('Unable to prepare Lambda trace context: %s', error)
        })
      } else {
        apply(extracted)
      }
    } catch (error) {
      log.error('Unable to prepare Lambda trace context: %s', error)
    }
  }

  /**
   * Starts the invocation span and publishes the invocation start boundary.
   *
   * Impending-timeout monitoring is deliberately not here: it belongs to
   * `packages/dd-trace/src/lambda/handler.js`, which decorates whatever span is active rather than
   * one it owns. That is what lets it work while the pre-migration shim still owns the span.
   *
   * @param {object} context Invocation channel context.
   * @returns {object} Trace store bound to the customer handler.
   */
  bindStart (context) {
    const functionName = context.context?.functionName ||
      getEnvironmentVariable('AWS_LAMBDA_FUNCTION_NAME')
    if (getHandlerConfig(context, 'createInferredSpan', this.config.createInferredSpan)) {
      const inferrer = new SpanInferrer(this.tracer, {
        service: getEnvironmentVariable('DD_SERVICE'),
        serviceMapping: this._tracerConfig.tracing.DD_SERVICE_MAPPING,
        serviceRepresentationEnabled: context.config?.serviceRepresentationEnabled ??
          this.config.serviceRepresentationEnabled,
        removeIntegrationServiceNamesEnabled:
          this._tracerConfig.tracing.DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED,
      })
      try {
        // The source listener gates inferred authorizer decoding with encodeAuthorizerContext.
        context.inferredSpan = this.tracer.scope().activate(null, () =>
          inferrer.createInferredSpan(context.event, context.context, context.parent,
            getHandlerConfig(context, 'encodeAuthorizerContext', this.config.encodeAuthorizerContext)))
      } catch (error) {
        log.debug('Unable to create Lambda inferred span: %s', error)
      }
    }
    let meta = {}
    try {
      meta = getInvocationTags(context.context, context.stepFunctionContext,
        context.shimConfig?.datadogLambdaVersion ?? context.config?.datadogLambdaVersion)
      if (context.context) {
        meta.cold_start = String(didFunctionColdStart())
        if (isProactiveInitialization()) meta.proactive_initialization = true
      }
      const eventSource = parseEventSource(context.event)
      context.triggerTags = extractTriggerTags(context.event, context.context, eventSource)
      Object.assign(meta, context.triggerTags)
      context.durableFunctionContext = extractDurableFunctionContext(context.event)
      const addSpanPointers = context.config?.addSpanPointers
      // The shim falls back only for undefined; an explicit null stays disabled.
      if (addSpanPointers === undefined ? this.config.addSpanPointers : addSpanPointers) {
        context.spanPointers = getSpanPointerAttributes(eventSource, context.event)
      }
    } catch (error) {
      log.debug('Unable to prepare Lambda invocation metadata: %s', error)
    }
    if (context.parent && (context.parentSource === 'event' || context.parentSource === 'xray')) {
      meta['_dd.parent_source'] = context.parentSource
    }
    const injectLogs = getHandlerConfig(context, 'injectLogContext',
      context.config?.logInjection ?? this.config.injectLogContext ?? this.config.logInjection)
    context.lambdaLogContext = injectLogs ? { active: true } : undefined
    // Reactivating a span restores its creation store, so include the shared marker before creating it.
    const span = legacyStorage.run({
      ...legacyStorage.getStore(),
      lambdaLogContext: context.lambdaLogContext,
    }, () => this.startSpan('aws.lambda', {
      childOf: context.inferredSpan?.span || context.parent || null,
      meta,
      kind: 'server',
      resource: functionName,
      service: resolveServiceName(functionName, this.config, context.config),
      type: 'serverless',
    }, context))

    context.lambdaSpan = span
    if (injectLogs) {
      try {
        patchConsole(console, getConsoleTraceContext)
      } catch (error) {
        log.debug('Unable to patch Lambda console: %s', error)
      }
    }
    const overrides = context.shimConfig ? context.shimConfig.userConfig : context.config
    const appsecEnabled = overrides?.appsecEnabled === undefined
      ? this.config.appsecEnabled
      : overrides.appsecEnabled
    // Core AppSec owns activation; explicit Lambda overrides retain their legacy precedence.
    if (appsecEnabled === undefined ? appsecStartChannel.hasSubscribers : appsecEnabled) {
      context.appsecEnabled = true
    }
    invocationStartChannel.publish(context)

    return context.currentStore
  }

  /** @param {{ appsecEnabled?: boolean, event: unknown, lambdaSpan?: object }} context Invocation channel context. */
  start (context) {
    if (context.appsecEnabled) processAppsecRequest(context.event, context.lambdaSpan)
  }

  /**
   * Tags handler failures on the invocation span.
   *
   * @param {{ error?: unknown, lambdaSpan?: object }} context Invocation channel context.
   */
  error (context) {
    // Match tracer.wrap(), which the shim uses: a rejected primitive is still rethrown, but only
    // Error-like values add exception tags. Inferred HTTP 5xx marking remains independent.
    const error = context.error
    if (isError(error)) {
      context.lambdaSpan?.addTags({
        [ERROR_TYPE]: error.name,
        [ERROR_MESSAGE]: error.message,
        [ERROR_STACK]: error.stack,
      })
    }
  }

  /**
   * Restores invocation scope when completion arrives through an externally invoked callback.
   *
   * @param {object} context Invocation channel context.
   * @returns {object} Invocation trace store.
   */
  bindAsyncStart (context) {
    return context.currentStore
  }

  /**
   * Publishes the completed invocation and finishes its span.
   *
   * @param {object} context Invocation channel context.
   */
  asyncStart (context) {
    try {
      const responseIs5xx = this.#endInvocation(context)
      context.onEndingInvocation?.(responseIs5xx)
      invocationEndChannel.publish(context)
      // Span.finish() is idempotent, so a span the impending-timeout monitor already finished when
      // it fired is left untouched here.
      // The shim's tracer.wrap finishes the invocation before onCompleteInvocation finishes its parent.
      context.lambdaSpan?.finish()
      if (context.deferTraceCompletion) {
        context.completeTrace = () => this.#completeTrace(context)
      } else {
        this.#completeTrace(context)
      }
    } catch (error) {
      // The shim catches onCompleteInvocation failures outside the listener and retries next invocation.
      // Keep that boundary here so an escaping listener error cannot disable the native plugin.
      if (error instanceof Error) log.debug('Failed to complete Lambda listener: %s', error)
    } finally {
      if (context.lambdaLogContext) context.lambdaLogContext.active = false
    }
  }

  /** @param {object} context Invocation channel context, after its span and metrics finish. */
  #completeTrace (context) {
    try {
      if (context.triggerTags) addLambdaTriggerTags(context.triggerTags)
    } catch (error) {
      log.debug('Unable to add Lambda trigger tags to X-Ray metadata: %s', error)
    }
    const inferred = context.inferredSpan
    let finishTime
    try {
      if (inferred) {
        if (context.error && !inferred.isAsync) inferred.span.setTag('error', context.error)
        finishTime = inferred.isAsync ? context.lambdaSpan._startTime : Date.now()
        inferred.span.finish(finishTime)
      }
    } catch (error) {
      log.debug('Unable to finish Lambda inferred span: %s', error)
    }
    if ((getHandlerConfig(context, 'encodeAuthorizerContext', this.config.encodeAuthorizerContext)) &&
        context.result?.principalId && context.result?.policyDocument) {
      try {
        const span = inferred?.span || context.lambdaSpan
        finishTime ??= span._startTime + span._duration
        injectAuthorizerSpan(this.tracer, context.result, span, context.event?.requestContext?.requestId, finishTime)
      } catch (error) {
        log.debug('Unable to inject Lambda authorizer context: %s', error)
      }
    }
  }

  /** @param {object} context Invocation channel context. */
  #endInvocation (context) {
    try {
      if (getHandlerConfig(context, 'captureLambdaPayload', this.config.captureLambdaPayload)) {
        const depth = getHandlerConfig(context,
          'captureLambdaPayloadMaxDepth', this.config.captureLambdaPayloadMaxDepth)
        tagObject(context.lambdaSpan, 'function.request', context.event, 0, depth)
        tagObject(context.lambdaSpan, 'function.response', context.result, 0, depth)
      }
    } catch (error) {
      log.debug('Unable to capture Lambda payload: %s', error)
    }
    const coldStartNodes = getTraceTree()
    if (coldStartNodes.length > 0) {
      if (this.config.coldStartTracing && !isManagedInstancesMode() && !isProvisionedConcurrency()) {
        const isColdStart = didFunctionColdStart() || isProactiveInitialization()
        const minDuration = context.config?.minColdStartTraceDuration
        const converter = new ColdStartTracer(this.tracer, {
          parentSpan: isColdStart ? context.inferredSpan?.span || context.lambdaSpan : context.lambdaSpan,
          lambdaFunctionName: context.context?.functionName,
          currentSpanStartTime: context.lambdaSpan._startTime,
          minDuration: minDuration === undefined ? this.config.minColdStartTraceDurationMs : minDuration,
          // The shim's skip-lib default is selected by the min-duration option's undefined guard.
          ignoreLibs: minDuration === undefined
            ? this.config.coldStartTraceSkipLib
            : context.config.coldStartTraceSkipLib === undefined ? '' : context.config.coldStartTraceSkipLib,
          isColdStart,
        })
        converter.trace(coldStartNodes)
      }
      clearTraceTree()
    }
    try {
      let status
      try {
        status = extractHTTPStatusCodeTag(context.triggerTags, context.result, context.isResponseStream)
        if (context.triggerTags) {
          context.triggerTags['http.status_code'] = status
          context.lambdaSpan.setTag('http.status_code', status)
          context.inferredSpan?.span.setTag('http.status_code', status)
        }
      } finally {
        // A failed status read or tag must still release the request's WAF context and report its metrics.
        if (context.appsecEnabled) {
          processAppsecResponse({
            span: context.lambdaSpan,
            event: context.event,
            result: context.result,
            statusCode: status,
            responseStream: context.isResponseStream,
          })
        }
      }
      // Preserve the source's inferred-span guard and its early return before Durable tagging.
      if (context.inferredSpan && status?.length === 3 && status.startsWith('5')) {
        this.addError(context.error, context.lambdaSpan)
        return true
      }
      if (context.durableFunctionContext) context.lambdaSpan.addTags(context.durableFunctionContext)
      const executionStatus = extractDurableExecutionStatus(context.event, context.result)
      if (executionStatus !== undefined) context.lambdaSpan.setTag('aws.durable.execution_status', executionStatus)
      if (context.spanPointers) {
        const root = context.inferredSpan?.span || context.lambdaSpan
        for (const pointer of context.spanPointers) {
          try {
            root.addSpanPointer(pointer.kind, pointer.direction, pointer.hash)
          } catch (error) {
            log.debug('Unable to add Lambda span pointer: %s', error)
          }
        }
      }
    } catch (error) {
      log.debug('Unable to tag completed Lambda invocation: %s', error)
    }
  }

  /** @param {object} config Plugin configuration. */
  configure (config) {
    if (config === false || config.enabled === false) unpatchConsole(console)
    return super.configure(config)
  }
}

/**
 * A shim-bound config has already applied source undefined-only defaults; retain explicit null values.
 * @param {{ config?: Record<string, unknown>, shimConfig?: object }} context Invocation context.
 * @param {keyof import('../../dd-trace/src/lambda/config').LambdaConfig} name Legacy option name.
 * @param {unknown} fallback Core plugin value used by native facade calls.
 */
function getHandlerConfig (context, name, fallback) {
  const value = context.config?.[name]
  return context.shimConfig ? value : value ?? fallback
}

/** Reads only active invocation state; it cannot retain an event or leak IDs into the next invocation. */
function getConsoleTraceContext () {
  const store = legacyStorage.getStore()
  return store?.lambdaLogContext?.active ? store.span?.context() : null
}

/**
 * Honors per-handler and plugin service overrides before applying datadog-lambda-js service defaults.
 *
 * Fallbacks ported from `datadog-lambda-js/src/trace/listener.ts:386-397`. The service-naming schema's
 * `identityService` would hand back dd-trace's `Config.service`, which inside a Lambda is
 * `normalizeService(AWS_LAMBDA_FUNCTION_NAME)` — lowercased. `DD_SERVICE` is read raw and trimmed
 * for the same reason. Customers key dashboards and monitors off this value.
 *
 * @param {string} functionName Lambda function name.
 * @param {{ service?: string, serviceRepresentationEnabled?: boolean }} pluginConfig Plugin-specific configuration.
 * @param {{ service?: string, serviceRepresentationEnabled?: boolean }} [handlerConfig] Per-handler overrides.
 */
function resolveServiceName (functionName, pluginConfig, handlerConfig) {
  const service = handlerConfig?.service ?? pluginConfig.service
  if (service) return service

  const envService = getEnvironmentVariable('DD_SERVICE')
  if (envService && envService.trim().length > 0) return envService.trim()

  const serviceRepresentationEnabled = handlerConfig?.serviceRepresentationEnabled ??
    pluginConfig.serviceRepresentationEnabled
  if (serviceRepresentationEnabled === false) return 'aws.lambda'

  return functionName || 'aws.lambda'
}

AwsLambdaPlugin.id = 'aws-lambda'
AwsLambdaPlugin.kind = 'server'
AwsLambdaPlugin.operation = 'invoke'
AwsLambdaPlugin.prefix = 'tracing:datadog:aws-lambda:invoke'
AwsLambdaPlugin.type = 'serverless'

module.exports = AwsLambdaPlugin
