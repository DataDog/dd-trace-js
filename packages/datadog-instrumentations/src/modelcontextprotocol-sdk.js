'use strict'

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

// Published when Client.listTools resolves, before the caller gets the tools.
const listToolsResultCh = channel('dd-trace:mcp:listTools:result')

const DISTRIBUTED_TRACE_META_KEY = '_dd_trace_context'
const TRACED_METHOD_PREFIX = /^(?:tools|resources|prompts)\//
const NON_TELEMETRY_PROPERTY_TYPES = new Set(['array', 'boolean', 'integer', 'number', 'string'])
const NON_TELEMETRY_ZOD_V3_TYPES = new Set(['ZodArray', 'ZodBoolean', 'ZodNumber', 'ZodString'])
const SDK_VERSIONS = ['>=1.27.1']

// The client transport classes, with the transport type that subscribers get.
const TRANSPORT_EXPORTS = [
  ['client/stdio.js', 'StdioClientTransport', 'stdio'],
  ['client/sse.js', 'SSEClientTransport', 'sse'],
  ['client/streamableHttp.js', 'StreamableHTTPClientTransport', 'streamable_http'],
  ['client/websocket.js', 'WebSocketClientTransport', 'websocket'],
]

// The CommonJS and ESM builds load different classes, so each build adds its own entries.
const transportClasses = new Map()

// Maps Protocol instance → Map<requestId, ctx>. Shares the ctx object between
// _onrequest (span start, in the correct HTTP async context), the SDK request
// handler wrapper (result/error capture), and the SDK cleanup path (span finish).
const pendingContexts = new WeakMap()
const wrappedAbortControllerMaps = new WeakSet()
const wrappedRequestHandlerMaps = new WeakSet()
const wrappedRequestHandlers = new WeakSet()
const trackedToolServers = new WeakSet()
const managedToolHandlers = new WeakMap()

function trackManagedToolHandlers (mcpServer) {
  const server = mcpServer.server
  if (!mcpServer._toolHandlersInitialized || trackedToolServers.has(server)) return
  trackedToolServers.add(server)

  const handlers = server._requestHandlers
  const call = handlers?.get('tools/call')
  if (call) {
    // The low-level server can outlive the managed call handler and its tool registry.
    managedToolHandlers.set(call, {
      list: handlers.get('tools/list'),
      getTool: getManagedTool.bind(null, mcpServer),
    })
  }
}

function getManagedTool (mcpServer, name, listedSchema, argumentName) {
  const tools = mcpServer._registeredTools
  if (typeof name !== 'string' || !tools || !Object.hasOwn(tools, name)) return
  const tool = tools[name]
  if (!tool.enabled) return
  const { inputSchema, _meta } = tool
  if (!inputSchema) return { _meta }

  const sdk2 = typeof mcpServer.toolInputSchemaJson === 'function'
  if (sdk2 && inputSchema._zod?.def?.type !== 'object') {
    const schema = listedSchema ?? mcpServer.toolInputSchemaJson(name)
    if (schema?.type !== 'object' || schema.$ref !== undefined) return
    if (schema.properties && Object.hasOwn(schema.properties, argumentName)) return

    const patterns = schema.patternProperties
    if (patterns !== undefined) {
      if (listedSchema !== undefined) return
      try {
        for (const pattern of Object.keys(patterns)) {
          if (new RegExp(pattern, 'u').test(argumentName)) return
        }
      } catch (error) {
        log.debug('Could not check an MCP tool input pattern: %s', error.name)
        return
      }
    }

    const additional = schema.additionalProperties
    if (additional === undefined || additional === true || (
      additional && typeof additional === 'object' && !Array.isArray(additional) &&
      Object.getOwnPropertyNames(additional).length === 0
    )) {
      return { _meta, marked: true }
    }

    // An application can own a null or object value with the same shape as cached tracer telemetry.
    if (additional !== false) {
      const forCall = listedSchema === undefined
      if (!forCall && additional?.nullable === true) {
        return
      }
      const type = additional?.$ref === undefined ? additional?.type : undefined
      const excludesTelemetry = Array.isArray(type)
        ? type.length > 0 && type.every(member => (
          NON_TELEMETRY_PROPERTY_TYPES.has(member) || (forCall && member === 'null')
        ))
        : NON_TELEMETRY_PROPERTY_TYPES.has(type) || (forCall && type === 'null')
      if (!excludesTelemetry) return
    }
    // An SDK validator can coerce null to the scalar type of an additional property.
    return { _meta, preserveNull: additional !== false }
  }

  const properties = inputSchema.shape
  if (!properties || Object.hasOwn(properties, argumentName) || acceptsTelemetryInZodCatchall(inputSchema)) return
  return { _meta }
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
 * A replaced SDK handler returns null. A low-level Server has no SDK-managed handlers to replace.
 *
 * @param {{ _requestHandlers?: ReadonlyMap<string, object> }} server
 * @param {'tools/list' | 'tools/call'} method
 * @param {Function} [requestHandler] The handler selected by the SDK before deferred dispatch.
 */
function managedToolResolver (server, method, requestHandler) {
  const requestHandlers = server._requestHandlers
  const call = method === 'tools/call' && requestHandler ? requestHandler : requestHandlers?.get('tools/call')
  const handlers = managedToolHandlers.get(call)
  if (handlers &&
      (method === 'tools/call' || (handlers.list && requestHandlers.get('tools/list') === handlers.list))) {
    return handlers.getTool
  }
  return trackedToolServers.has(server) ? null : undefined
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

function wrapMcpServer (exports) {
  const { McpServer } = exports

  shimmer.wrap(McpServer.prototype, 'setToolRequestHandlers', function (original) {
    return function setToolRequestHandlersWithTrace () {
      const result = original.apply(this, arguments)
      trackManagedToolHandlers(this)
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

  return exports
}

/**
 * Reads the raw values that identify the server of a client transport: the stdio command and
 * arguments, or the URL of a remote transport, which can hold user information that subscribers
 * must drop. It never reads headers, request options, environment or working directory.
 *
 * @param {object} transport
 * @returns {{ type: string, command?: unknown, args?: unknown, url?: unknown }}
 */
function describeTransport (transport) {
  for (const [Transport, type] of transportClasses) {
    if (!(transport instanceof Transport)) continue

    if (type === 'stdio') {
      const params = transport._serverParams
      return { type, command: params?.command, args: params?.args }
    }
    return { type, url: transport._url }
  }
  return { type: 'unknown' }
}

// Shimmer, not Orchestrion: the transport values must come from this file. To read them on the
// Orchestrion channel of Client_listTools, this file must subscribe to that channel itself. That
// subscriber keeps the channel active in every process, also when no subscriber listens to
// listToolsResultCh. With no subscriber, this wrapper only checks hasSubscribers.
/**
 * @param {Function} listTools
 */
function wrapListTools (listTools) {
  return function listToolsWithResult () {
    const transport = this.transport
    // Without a transport, the SDK rejects the call, and no later call can use the tools.
    if (!listToolsResultCh.hasSubscribers || !transport) return listTools.apply(this, arguments)

    const result = listTools.apply(this, arguments)
    if (typeof result?.then !== 'function') return result

    // The caller gets the tools after the subscribers, so a model request built from them can link to this client.
    return result.then(listed => {
      if (listToolsResultCh.hasSubscribers) {
        listToolsResultCh.publish({
          transport,
          transportInfo: describeTransport(transport),
          tools: listed.tools,
        })
      }
      return listed
    })
  }
}

/**
 * @param {Function|undefined} Client
 */
function wrapClient (Client) {
  const prototype = Client?.prototype
  if (typeof prototype?.listTools === 'function') shimmer.wrap(prototype, 'listTools', wrapListTools)
  return Client
}

/**
 * @param {unknown} Transport
 * @param {string} type
 */
function captureTransport (Transport, type) {
  if (typeof Transport === 'function') transportClasses.set(Transport, type)
}

/**
 * @param {string} file
 * @param {(exports: Record<string, unknown>) => unknown} hook
 */
function addSdkHook (file, hook) {
  addHook({ name: '@modelcontextprotocol/sdk', versions: SDK_VERSIONS, file }, hook)
}

// The CommonJS and ESM builds have the same files, and each build loads its own classes.
for (const build of ['cjs', 'esm']) {
  addSdkHook(`dist/${build}/shared/protocol.js`, exports => {
    wrapProtocol(exports.Protocol)
    return exports
  })

  addSdkHook(`dist/${build}/server/mcp.js`, wrapMcpServer)

  addSdkHook(`dist/${build}/client/index.js`, exports => {
    wrapClient(/** @type {Function|undefined} */ (exports.Client))
    return exports
  })

  for (const [file, exportName, type] of TRANSPORT_EXPORTS) {
    addSdkHook(`dist/${build}/${file}`, exports => {
      captureTransport(exports[exportName], type)
      return exports
    })
  }
}

module.exports = {
  addTraceContextToRequest,
  callRequestHandler,
  captureTransport,
  managedToolResolver,
  trackManagedToolHandlers,
  wrapClient,
}
