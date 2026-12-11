'use strict'

const { createRequire } = require('node:module')
const { join } = require('node:path')

const { tracingChannel } = require('dc-polyfill')

const shimmer = require('../../datadog-shimmer')
const log = require('../../dd-trace/src/log')
const { addHook, channel, getHooks } = require('./helpers/instrument')

for (const hook of getHooks('@modelcontextprotocol/sdk').values()) {
  addHook(hook, exports => exports)
}

const serverRequestCh = tracingChannel('apm:mcp:server:request')
const clientRequestInjectCh = channel('apm:mcp:client:request:inject')
const serverToolRegisteredCh = channel('apm:mcp:server:tool:registered')

const DISTRIBUTED_TRACE_META_KEY = '_dd_trace_context'
const TRACED_METHOD_PREFIX = /^(?:tools|resources|prompts)\//
const NON_TELEMETRY_PROPERTY_TYPES = new Set(['array', 'boolean', 'integer', 'number', 'string'])
const NON_TELEMETRY_ZOD_V3_TYPES = new Set(['ZodArray', 'ZodBoolean', 'ZodNumber', 'ZodString'])
const SDK1_INPUT_SCHEMA_OPTIONS = { strictUnions: true, pipeStrategy: 'input' }
const TELEMETRY_OWNERSHIP_SCHEMA_KEYS = new Set([
  '$comment', '$defs', '$id', '$schema', 'additionalProperties', 'default', 'definitions', 'deprecated',
  'description', 'examples', 'properties', 'readOnly', 'required', 'title', 'type', 'writeOnly',
])

// Maps Protocol instance → Map<requestId, ctx>. Shares the ctx object between
// _onrequest (span start, in the correct HTTP async context), the SDK request
// handler wrapper (result/error capture), and the SDK cleanup path (span finish).
const pendingContexts = new WeakMap()
const wrappedAbortControllerMaps = new WeakSet()
const wrappedRequestHandlerMaps = new WeakSet()
const wrappedRequestHandlers = new WeakSet()
const managedToolHandlers = new WeakMap()

function trackManagedToolHandlers (mcpServer, projectInputSchema) {
  const server = mcpServer.server
  if (!mcpServer._toolHandlersInitialized || managedToolHandlers.has(server)) return

  const list = server._requestHandlers?.get('tools/list')
  const call = server._requestHandlers?.get('tools/call')
  managedToolHandlers.set(server, { list, call, getTool: getManagedTool.bind(null, mcpServer, projectInputSchema) })
}

function getManagedTool (mcpServer, projectInputSchema, name, listedSchema, forSession = false) {
  const tools = mcpServer._registeredTools
  if (typeof name !== 'string' || !tools || !Object.hasOwn(tools, name)) return
  const tool = tools[name]
  if (!tool.enabled) return
  const { inputSchema, _meta } = tool
  if (!inputSchema) return { _meta }

  const sdk2 = typeof mcpServer.toolInputSchemaJson === 'function'
  if (sdk2 && inputSchema._zod?.def?.type !== 'object') {
    const schema = listedSchema ?? mcpServer.toolInputSchemaJson(name)
    if (schema?.type !== 'object') return
    const additional = schema.additionalProperties
    // An application can own a null or object value with the same shape as cached tracer telemetry.
    if (additional !== false) {
      const type = additional?.$ref === undefined ? additional?.type : undefined
      const excludesTelemetry = Array.isArray(type)
        ? type.length > 0 && type.every(member => NON_TELEMETRY_PROPERTY_TYPES.has(member))
        : NON_TELEMETRY_PROPERTY_TYPES.has(type)
      if (!excludesTelemetry) return
    }
    for (const key of Object.keys(schema)) {
      if (!TELEMETRY_OWNERSHIP_SCHEMA_KEYS.has(key)) return
    }
    return { properties: schema.properties, _meta, schema }
  }

  const properties = inputSchema.shape
  if (!properties || acceptsTelemetryInZodCatchall(inputSchema)) return
  if (!forSession) return { properties, _meta }

  const schema = sdk2 ? mcpServer.toolInputSchemaJson(name) : projectInputSchema?.(inputSchema)
  return { properties, _meta, schema: schema ?? false }
}

function acceptsTelemetryInZodCatchall (schema) {
  const zodV4 = schema._zod?.def
  if (zodV4) {
    if (zodV4.catchall === undefined) return false
    const catchall = zodV4.catchall._zod?.def
    return catchall?.type !== 'never' && (catchall?.coerce || !NON_TELEMETRY_PROPERTY_TYPES.has(catchall?.type))
  }

  const zodV3 = schema._def
  const catchall = zodV3?.catchall?._def
  if (catchall?.typeName === 'ZodNever') return zodV3.unknownKeys === 'passthrough'
  return catchall?.coerce || !NON_TELEMETRY_ZOD_V3_TYPES.has(catchall?.typeName)
}

/**
 * @param {{ _requestHandlers?: ReadonlyMap<string, object> }} server
 * @param {'tools/list' | 'tools/call'} method
 */
function managedToolResolver (server, method) {
  const handlers = managedToolHandlers.get(server)
  const requestHandlers = server._requestHandlers
  if (handlers?.call && requestHandlers?.get('tools/call') === handlers.call &&
      (method === 'tools/call' || (handlers.list && requestHandlers.get('tools/list') === handlers.list))) {
    return handlers.getTool
  }
}

function addTraceContextToRequest (request, traceContext) {
  return {
    ...request,
    params: {
      ...request.params,
      _meta: {
        ...request.params?._meta,
        [DISTRIBUTED_TRACE_META_KEY]: traceContext,
      },
    },
  }
}

function getPendingContext (protocol, requestId) {
  return pendingContexts.get(protocol)?.get(requestId)
}

function finishServerRequest (protocol, requestId) {
  const pending = pendingContexts.get(protocol)
  const ctx = pending?.get(requestId)
  if (!ctx) return

  pending.delete(requestId)
  serverRequestCh.asyncEnd.publish(ctx)
}

/**
 * Plugins can replace the request a handler gets and the result the SDK sends. A failing transform keeps the result.
 *
 * @param {{ request: object, transformResult?: (result: unknown) => unknown }} ctx
 * @param {Function} handler
 * @param {object} thisArg
 * @param {unknown[]} args
 */
function callRequestHandler (ctx, handler, thisArg, args) {
  const result = args[0] === ctx.request
    ? handler.apply(thisArg, args)
    : handler.call(thisArg, ctx.request, ...Array.prototype.slice.call(args, 1))
  const { transformResult } = ctx
  if (!transformResult) return result

  return Promise.resolve(result).then(value => {
    try {
      return transformResult(value)
    } catch {
      return value
    }
  })
}

function wrapRequestHandler (protocol, handler) {
  if (wrappedRequestHandlers.has(handler)) return handler

  const wrappedHandler = function requestHandlerWithTrace (request, extra) {
    const ctx = getPendingContext(protocol, extra?.requestId)
    if (!ctx) return handler.apply(this, arguments)

    let result
    try {
      result = callRequestHandler(ctx, handler, this, arguments)
    } catch (err) {
      ctx.error = err
      throw err
    }

    if (result && typeof result.then === 'function') {
      result.then(result => {
        ctx.result = result
      }, err => {
        ctx.error = err
      })
      return result
    }

    ctx.result = result
    return result
  }

  wrappedRequestHandlers.add(wrappedHandler)
  return wrappedHandler
}

function wrapRequestHandlers (protocol) {
  const handlers = protocol._requestHandlers
  if (!handlers || wrappedRequestHandlerMaps.has(handlers)) return

  wrappedRequestHandlerMaps.add(handlers)
  shimmer.wrap(handlers, 'set', function (original) {
    return function setRequestHandlerWithTrace (method, handler) {
      if (typeof handler === 'function') {
        return original.call(this, method, wrapRequestHandler(protocol, handler))
      }

      return original.apply(this, arguments)
    }
  })
}

function wrapAbortControllers (protocol) {
  const controllers = protocol._requestHandlerAbortControllers
  if (!controllers || wrappedAbortControllerMaps.has(controllers)) return

  wrappedAbortControllerMaps.add(controllers)
  shimmer.wrap(controllers, 'delete', function (original) {
    return function deleteAbortControllerWithTrace (requestId) {
      finishServerRequest(protocol, requestId)
      return original.apply(this, arguments)
    }
  })
  shimmer.wrap(controllers, 'clear', function (original) {
    return function clearAbortControllersWithTrace () {
      for (const requestId of this.keys()) {
        finishServerRequest(protocol, requestId)
      }
      return original.apply(this, arguments)
    }
  })
}

function wrapProtocol (Protocol) {
  // Inject trace context into MCP request metadata so out-of-process MCP servers
  // can parent server spans to the client operation span.
  shimmer.wrap(Protocol.prototype, 'request', function (original) {
    return function requestWithTraceContext (request, resultSchema, options) {
      if (!clientRequestInjectCh.hasSubscribers || !TRACED_METHOD_PREFIX.test(request?.method)) {
        return original.apply(this, arguments)
      }

      const ctx = {}
      clientRequestInjectCh.publish(ctx)

      if (!ctx.traceContext) {
        return original.apply(this, arguments)
      }

      return original.call(this, addTraceContextToRequest(request, ctx.traceContext), resultSchema, options)
    }
  })

  // Start spans in _onrequest — this runs inside the express POST /mcp handler's
  // async context, so ALS correctly parents server spans under the HTTP span.
  shimmer.wrap(Protocol.prototype, '_onrequest', function (original) {
    return function _onrequestWithTrace (request, extra) {
      if (!serverRequestCh.hasSubscribers || !TRACED_METHOD_PREFIX.test(request.method)) {
        return original.call(this, request, extra)
      }

      wrapAbortControllers(this)
      const ctx = { request, extra, server: this, managedToolResolver }
      serverRequestCh.start.runStores(ctx, () => {
        let pending = pendingContexts.get(this)
        if (!pending) {
          pending = new Map()
          pendingContexts.set(this, pending)
        }
        pending.set(request.id, ctx)

        try {
          original.call(this, request, extra)
        } catch (err) {
          ctx.error = err
          finishServerRequest(this, request.id)
          throw err
        } finally {
          // runStores restores only the APM store. `end` lets the LLM Obs plugin restore its own store. The handler
          // keeps the server span because the SDK schedules it before `_onrequest` returns.
          serverRequestCh.end.publish(ctx)
        }

        // The SDK registers an AbortController only when it actually dispatches a handler.
        // If none was registered (MethodNotFound path), no handler will run and our
        // SDK cleanup hook will never fire — finish the span immediately.
        if (!this._requestHandlerAbortControllers?.has(request.id)) {
          ctx.error = { name: 'McpError', message: 'Method not found' }
          finishServerRequest(this, request.id)
        }
      })
    }
  })

  // The SDK's handler closure Zod-parses the request, stripping the JSON-RPC `id`.
  // Use `extra.requestId` (the SDK's fullExtra field) to correlate with the pending ctx.
  shimmer.wrap(Protocol.prototype, 'setRequestHandler', function (original) {
    return function setRequestHandlerWithTrace () {
      wrapRequestHandlers(this)
      return original.apply(this, arguments)
    }
  })

  return Protocol
}

function wrapMcpServer (McpServer, moduleBaseDir) {
  let inputSchemas
  let toJsonSchema

  function projectInputSchema (schema) {
    inputSchemas ??= new WeakMap()
    const cached = inputSchemas.get(schema)
    if (cached !== undefined) return cached

    let projected = false
    try {
      if (toJsonSchema === undefined) {
        const requireSdk = createRequire(join(moduleBaseDir, 'dist/cjs/server/mcp.js'))
        toJsonSchema = requireSdk('./zod-json-schema-compat.js').toJsonSchemaCompat
      }
      projected = toJsonSchema(schema, SDK1_INPUT_SCHEMA_OPTIONS)
    } catch (error) {
      log.debug('Unable to project MCP tool input schema: %s', error)
    }
    inputSchemas.set(schema, projected)
    return projected
  }

  shimmer.wrap(McpServer.prototype, 'setToolRequestHandlers', function (original) {
    return function setToolRequestHandlersWithTrace () {
      const result = original.apply(this, arguments)
      trackManagedToolHandlers(this, moduleBaseDir && projectInputSchema)
      return result
    }
  })

  // Both public registration methods (tool/registerTool) delegate here — one hook covers both.
  // Publishes to serverToolRegisteredCh so tracing.js can build a WeakMap of tool → name
  // for O(1) lookup in McpServerToolCallPlugin (executeToolHandler receives the tool object,
  // not the name string).
  shimmer.wrap(McpServer.prototype, '_createRegisteredTool', function (original) {
    return function (name) {
      const result = original.apply(this, arguments)
      if (serverToolRegisteredCh.hasSubscribers) {
        const tool = this._registeredTools?.[name]
        if (tool) {
          serverToolRegisteredCh.publish({ tool, name })
          shimmer.wrap(tool, 'update', function (update) {
            return function updateWithTrace (updates) {
              const result = update.apply(this, arguments)
              if (updates && Object.hasOwn(updates, 'name')) {
                serverToolRegisteredCh.publish({ tool, name: updates.name || undefined })
              }
              return result
            }
          })
        }
      }
      return result
    }
  })

  return McpServer
}

addHook({
  name: '@modelcontextprotocol/sdk',
  versions: ['>=1.27.1'],
  file: 'dist/cjs/shared/protocol.js',
}, exports => {
  wrapProtocol(exports.Protocol)
  return exports
})

addHook({
  name: '@modelcontextprotocol/sdk',
  versions: ['>=1.27.1'],
  file: 'dist/esm/shared/protocol.js',
}, exports => {
  wrapProtocol(exports.Protocol)
  return exports
})

function wrapMcpServerExports (exports, version, isIitm, meta) {
  wrapMcpServer(exports.McpServer, meta?.moduleBaseDir)
  return exports
}

addHook({
  name: '@modelcontextprotocol/sdk',
  versions: ['>=1.27.1'],
  file: 'dist/cjs/server/mcp.js',
}, wrapMcpServerExports)

addHook({
  name: '@modelcontextprotocol/sdk',
  versions: ['>=1.27.1'],
  file: 'dist/esm/server/mcp.js',
}, wrapMcpServerExports)

module.exports = { addTraceContextToRequest, callRequestHandler, managedToolResolver, trackManagedToolHandlers }
