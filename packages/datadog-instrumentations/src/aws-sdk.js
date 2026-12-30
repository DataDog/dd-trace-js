'use strict'

const shimmer = require('../../datadog-shimmer')
const { channel, addHook } = require('./helpers/instrument')
const sendSonic = require('./nova-sonic')

const patchedClientConfigProtocols = new WeakSet()
const patchedCommandPrototypes = new WeakSet()
const patchedSmithyClients = new WeakSet()
const patchedKmsStacks = new WeakSet()
const kmsEndpointChannel = channel('apm:aws:kms:request:endpoint')
const sqsConsumerHandlerStart = channel('apm:aws:sqs:handler:start')

/** @type {import('node:async_hooks').AsyncLocalStorage<object> | undefined} */
let kmsRequestStorage
/** @type {ReturnType<typeof import('../../datadog-core').storage> | undefined} */
let kmsPeerStorage

// Resource identifiers that already match the channel-suffix slug. Anything
// else falls back to `'aws'`. Hoisted out of the per-call hot path so we
// don't allocate a fresh Array literal + run `.includes` on every AWS send.
const KNOWN_CHANNEL_SUFFIXES = new Set([
  'cloudwatchlogs',
  'dynamodb',
  'eventbridge',
  'kinesis',
  'lambda',
  'redshift',
  's3',
  'sfn',
  'sns',
  'sqs',
  'states',
  'stepfunctions',
  'bedrockruntime',
])

// Older SDK clients report EventBridge under its CloudWatch Events name or its `events` endpoint
// prefix; both share the EventBridge channels.
const CHANNEL_SUFFIX_ALIASES = new Map([
  ['cloudwatchevents', 'eventbridge'],
  ['events', 'eventbridge'],
])

/**
 * @typedef {object} ChannelBag
 * @property {ReturnType<typeof channel>} start
 * @property {ReturnType<typeof channel>} complete
 * @property {ReturnType<typeof channel>} region
 * @property {ReturnType<typeof channel>} responseStart
 * @property {ReturnType<typeof channel>} responseFinish
 * @property {ReturnType<typeof channel>} deserialize
 * @property {ReturnType<typeof channel>} streamedChunk
 */

/** @type {Map<string, ChannelBag>} */
const channelBags = new Map()

/**
 * Returns the cached set of diagnostic-channel handles for a given AWS
 * service slug. Each `channel(...)` call hashes the channel name into a
 * shared registry and allocates a per-call template-literal string; doing
 * that ~8 times per AWS send was a measurable per-request cost.
 *
 * @param {string} suffix
 * @returns {ChannelBag}
 */
function getChannelBag (suffix) {
  let bag = channelBags.get(suffix)
  if (bag === undefined) {
    bag = {
      start: channel(`apm:aws:request:start:${suffix}`),
      complete: channel(`apm:aws:request:complete:${suffix}`),
      region: channel(`apm:aws:request:region:${suffix}`),
      responseStart: channel(`apm:aws:response:start:${suffix}`),
      responseFinish: channel(`apm:aws:response:finish:${suffix}`),
      deserialize: channel(`apm:aws:response:deserialize:${suffix}`),
      streamedChunk: channel(`apm:aws:response:streamed-chunk:${suffix}`),
    }
    channelBags.set(suffix, bag)
  }
  return bag
}

/** @type {WeakMap<Function, string>} */
const clientNameCache = new WeakMap()

/**
 * @param {Function} clientCtor
 */
function getClientName (clientCtor) {
  let name = clientNameCache.get(clientCtor)
  if (name === undefined) {
    name = clientCtor.name.replace(/Client$/, '')
    clientNameCache.set(clientCtor, name)
  }
  return name
}

/** @type {WeakMap<Function, string>} */
const operationCache = new WeakMap()

/**
 * @param {Function} commandCtor
 */
function getOperationName (commandCtor) {
  let operation = operationCache.get(commandCtor)
  if (operation === undefined) {
    const commandName = commandCtor.name
    operation = `${commandName[0].toLowerCase()}${commandName.slice(1).replace(/Command$/, '')}`
    operationCache.set(commandCtor, operation)
  }
  return operation
}

function wrapRequest (send) {
  // V8 deopts both this function and `send.apply(this, arguments)` once
  // `arguments[0] = wrapCb(...)` materialises the arguments object on the
  // hot path. Pass the (at most one-arg) call site through explicitly --
  // `Request.send` only accepts an optional callback in both v2 and v3 SDKs.
  return function wrappedRequest (cb) {
    if (!this.service) return send.apply(this, arguments)

    const serviceIdentifier = this.service.serviceIdentifier
    const channelSuffix = getChannelSuffix(serviceIdentifier)
    const channels = getChannelBag(channelSuffix)
    if (!channels.start.hasSubscribers) return send.apply(this, arguments)

    const cbExists = typeof cb === 'function'
    const ctx = {
      serviceIdentifier,
      operation: this.operation,
      awsRegion: this.service.config && this.service.config.region,
      awsService: this.service.api && this.service.api.className,
      request: this,
      cbExists,
    }

    const trackKmsEndpoint = serviceIdentifier === 'kms' && kmsEndpointChannel.hasSubscribers
    if (trackKmsEndpoint) {
      // The SDK resolves the endpoint before signing and signs each retry before sending it.
      this.on('sign', () => {
        const hostname = this.httpRequest?.endpoint?.hostname
        if (hostname) kmsEndpointChannel.publish({ ctx, hostname })
      })
    }

    // AWS SDK v2 mixes in its own `SequentialExecutor` (no `once`), so stick
    // to `on('complete')`. The event fires exactly once per Request — even
    // across retries — so we don't get duplicate publishes.
    this.on('complete', response => {
      ctx.response = response
      channels.complete.publish(ctx)
    })

    if (cbExists) {
      const wrappedCb = wrapCb(cb, channels, ctx)
      return trackKmsEndpoint
        ? withKmsPeerScope(() => channels.start.runStores(ctx, send, this, wrappedCb))
        : channels.start.runStores(ctx, send, this, wrappedCb)
    }
    return trackKmsEndpoint
      ? withKmsPeerScope(() => channels.start.runStores(ctx, send, this))
      : channels.start.runStores(ctx, send, this)
  }
}

function wrapDeserialize (deserialize, headersCh, responseIndex = 0) {
  return function (...args) {
    const response = args[responseIndex]
    if (headersCh.hasSubscribers) {
      headersCh.publish({ headers: response.headers })
    }

    return deserialize.apply(this, args)
  }
}

function getKmsRequestStorage () {
  if (kmsRequestStorage === undefined) {
    const { AsyncLocalStorage } = require('node:async_hooks')
    kmsRequestStorage = new AsyncLocalStorage()
  }
  return kmsRequestStorage
}

/**
 * @template T
 * @param {() => T} runRequest
 * @returns {T}
 */
function withKmsPeerScope (runRequest) {
  kmsPeerStorage ??= require('../../datadog-core').storage('peerServerless')
  // Scope the start subscribers' enterWith as well as the SDK's asynchronous work.
  return kmsPeerStorage.run({}, runRequest)
}

function wrapSmithySend (send) {
  return function (command, ...args) {
    const cb = args.at(-1)
    const cbExists = typeof cb === 'function'
    const serviceIdentifier = this.config.serviceId.toLowerCase()
    const endpointStorage = serviceIdentifier === 'kms' && kmsEndpointChannel.hasSubscribers
      ? getKmsRequestStorage()
      : undefined
    if (endpointStorage && !patchedKmsStacks.has(this.middlewareStack)) {
      // Smithy can cache the resolved handler by command class. Read the context when the
      // middleware runs so each send (including retries) updates its own span.
      this.middlewareStack.add(next => args => {
        if (kmsEndpointChannel.hasSubscribers) {
          const ctx = endpointStorage.getStore()
          const hostname = args.request?.hostname
          if (ctx && hostname) kmsEndpointChannel.publish({ ctx, hostname })
        }
        return next(args)
      }, { name: 'datadogKmsEndpointMiddleware', step: 'finalizeRequest', priority: 'low', override: true })
      // Rebuild any Smithy handlers resolved before endpoint tracking was enabled.
      if (this.config.cacheMiddleware === true) delete this.handlers
      patchedKmsStacks.add(this.middlewareStack)
    }
    const channelSuffix = getChannelSuffix(serviceIdentifier)
    const channels = getChannelBag(channelSuffix)
    const clientName = getClientName(this.constructor)
    const operation = getOperationName(command.constructor)
    if (channelSuffix === 'bedrockruntime' && operation === 'invokeModelWithBidirectionalStream') {
      return sendSonic(send, this, command, args)
    }
    const request = {
      operation,
      params: command.input,
    }

    if (typeof command.deserialize === 'function') {
      const proto = Object.getPrototypeOf(command)
      // Wrap once per Command class via the prototype when `deserialize` is
      // inherited; fall back to per-instance wrap when a command shadows it
      // as an own property (rare in @aws-sdk v3).
      if (proto && proto.deserialize === command.deserialize) {
        if (!patchedCommandPrototypes.has(proto)) {
          shimmer.wrap(proto, 'deserialize', deserialize => wrapDeserialize(deserialize, channels.deserialize))
          patchedCommandPrototypes.add(proto)
        }
      } else {
        shimmer.wrap(command, 'deserialize', deserialize => wrapDeserialize(deserialize, channels.deserialize))
      }
    } else if (this.config?.protocol?.deserializeResponse && !patchedClientConfigProtocols.has(this.config.protocol)) {
      shimmer.wrap(
        this.config.protocol,
        'deserializeResponse',
        deserializeResponse => wrapDeserialize(deserializeResponse, channels.deserialize, 2)
      )

      patchedClientConfigProtocols.add(this.config.protocol)
    }

    const ctx = {
      serviceIdentifier,
      operation,
      awsService: clientName,
      request,
      cbExists,
    }

    const runRequest = () => {
      // Resolve region tags independently; send reports provider failures through its promise or callback.
      this.config.region().then(region => {
        ctx.region = region
        channels.region.publish(ctx)
      }, () => {})

      if (cbExists) {
        args[args.length - 1] = shimmer.wrapCallback(cb, cb => function (err, result) {
          addResponse(ctx, err, result)

          handleCompletion(result, ctx, channels)

          const responseCtx = { request, response: ctx.response }

          channels.responseStart.runStores(responseCtx, () => {
            cb.apply(this, arguments)

            channels.responseFinish.publish(responseCtx)
          })
        })
      }

      const sendResult = endpointStorage
        ? endpointStorage.run(ctx, send.bind(this), command, ...args)
        : send.call(this, command, ...args)
      if (cbExists) return sendResult

      return sendResult.then(
        result => {
          addResponse(ctx, null, result)
          handleCompletion(result, ctx, channels)
          return result
        },
        error => {
          addResponse(ctx, error)
          handleCompletion(null, ctx, channels)
          throw error
        }
      )
    }
    return endpointStorage
      ? withKmsPeerScope(() => channels.start.runStores(ctx, runRequest))
      : channels.start.runStores(ctx, runRequest)
  }
}

function handleCompletion (result, ctx, channels) {
  const streamable = result?.body ?? result?.stream
  const iterator = streamable?.[Symbol.asyncIterator]
  if (!iterator) {
    channels.complete.publish(ctx)
    return
  }

  shimmer.wrap(streamable, Symbol.asyncIterator, function (asyncIterator) {
    return function (...args) {
      const iterator = asyncIterator.apply(this, args)
      shimmer.wrap(iterator, 'next', function (next) {
        return function (...args) {
          return next.apply(this, args)
            .then(result => {
              const { done, value: chunk } = result
              channels.streamedChunk.publish({ ctx, chunk, done })

              if (done) {
                channels.complete.publish(ctx)
              }

              return result
            })
            .catch(err => {
              addResponse(ctx, err)
              channels.complete.publish(ctx)
              throw err
            })
        }
      })

      return iterator
    }
  })
}

function wrapCb (cb, channels, ctx) {
  // eslint-disable-next-line n/handle-callback-err
  return shimmer.wrapCallback(cb, cb => function wrappedCb (err, response) {
    ctx = { request: ctx.request, response }
    return channels.responseStart.runStores(ctx, () => {
      try {
        let result = cb.apply(this, arguments)
        if (result && result.then) {
          result = result.then(x => {
            channels.responseFinish.publish(ctx)
            return x
          }, e => {
            ctx.error = e
            channels.responseFinish.publish(ctx)
            throw e
          })
        } else {
          channels.responseFinish.publish(ctx)
        }
        return result
      } catch (e) {
        ctx.error = e
        channels.responseFinish.publish(ctx)
        throw e
      }
    })
  })
}

function addResponse (ctx, error, result) {
  const request = ctx.request
  const response = { request, error, ...result }

  if (result && result.$metadata) {
    response.requestId = result.$metadata.requestId
  }

  ctx.response = response
}

function getChannelSuffix (name) {
  // some resource identifiers have spaces between ex: bedrock runtime
  name = String(name).replaceAll(' ', '')
  if (KNOWN_CHANNEL_SUFFIXES.has(name)) return name
  return CHANNEL_SUFFIX_ALIASES.get(name) ?? 'aws'
}

/** @param {{ Client: Function }} smithy */
function patchSmithyClient (smithy) {
  const prototype = smithy.Client.prototype
  // Recent smithy-client releases re-export core/client. Loading both entry points must not
  // install two observers on the same send (and consume/charge every duplex event twice).
  if (!patchedSmithyClients.has(prototype)) {
    shimmer.wrap(prototype, 'send', wrapSmithySend)
    patchedSmithyClients.add(prototype)
  }
  return smithy
}

addHook({ name: '@smithy/smithy-client', versions: ['>=1.0.3'] }, patchSmithyClient)

addHook({ name: '@aws-sdk/smithy-client', versions: ['>=3'] }, patchSmithyClient)

addHook({ name: 'sqs-consumer', versions: ['^15.0.5'] }, sqsConsumer => {
  shimmer.wrap(sqsConsumer.Consumer.prototype, 'executeHandler', executeHandler => function (message) {
    if (!sqsConsumerHandlerStart.hasSubscribers) return executeHandler.call(this, message)

    return sqsConsumerHandlerStart.runStores({ message }, executeHandler, this, message)
  })
  return sqsConsumer
})

// `@aws-sdk/client-*` >= 3.1046.0 dropped `@smithy/smithy-client` and now
// extends from `@smithy/core/client` directly. The `Client.send` contract is
// unchanged, but the host module moved -- patch the new home so the v3 hooks
// keep firing.
addHook({
  name: '@smithy/core',
  file: 'dist-cjs/submodules/client/index.js',
  versions: ['>=3.24.0'],
}, patchSmithyClient)

addHook({ name: 'aws-sdk', versions: ['>=2.3.0'] }, AWS => {
  shimmer.wrap(AWS.config, 'setPromisesDependency', setPromisesDependency => {
    return function wrappedSetPromisesDependency (dep) {
      const result = setPromisesDependency.apply(this, arguments)
      shimmer.wrap(AWS.Request.prototype, 'promise', wrapRequest)
      return result
    }
  })
  return AWS
})

addHook({ name: 'aws-sdk', file: 'lib/core.js', versions: ['>=2.3.0'] }, AWS => {
  shimmer.wrap(AWS.Request.prototype, 'promise', wrapRequest)
  return AWS
})

// <2.1.35 has breaking changes for instrumentation
// https://github.com/aws/aws-sdk-js/pull/629
addHook({ name: 'aws-sdk', file: 'lib/core.js', versions: ['>=2.1.35'] }, AWS => {
  shimmer.wrap(AWS.Request.prototype, 'send', wrapRequest)
  return AWS
})
