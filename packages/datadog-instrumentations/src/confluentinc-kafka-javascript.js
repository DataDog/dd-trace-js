'use strict'

const shimmer = require('../../datadog-shimmer')

const log = require('../../dd-trace/src/log')
const {
  addHook,
  channel,
} = require('./helpers/instrument')
const { cloneMessages } = require('./helpers/kafka')

// Create channels for Confluent Kafka JavaScript
const channels = {
  producerStart: channel('apm:confluentinc-kafka-javascript:produce:start'),
  producerFinish: channel('apm:confluentinc-kafka-javascript:produce:finish'),
  producerError: channel('apm:confluentinc-kafka-javascript:produce:error'),
  producerCommit: channel('apm:confluentinc-kafka-javascript:produce:commit'),
  consumerStart: channel('apm:confluentinc-kafka-javascript:consume:start'),
  consumerFinish: channel('apm:confluentinc-kafka-javascript:consume:finish'),
  consumerError: channel('apm:confluentinc-kafka-javascript:consume:error'),
  consumerCommit: channel('apm:confluentinc-kafka-javascript:consume:commit'),

  // batch operations
  batchConsumerStart: channel('apm:confluentinc-kafka-javascript:consume-batch:start'),
  batchConsumerFinish: channel('apm:confluentinc-kafka-javascript:consume-batch:finish'),
  batchConsumerError: channel('apm:confluentinc-kafka-javascript:consume-batch:error'),
  batchConsumerCommit: channel('apm:confluentinc-kafka-javascript:consume-batch:commit'),
}

const disabledHeaderWeakSet = new WeakSet()

const EMPTY_CARRIER = Object.create(null)
/** @type {string[]} */
const NO_MERGEABLE_KEYS = []

/** @typedef {string | Buffer} NativeHeaderValue */
/** @typedef {Array<Record<string, NativeHeaderValue>>} NativeHeaders */
/** @typedef {Record<string, NativeHeaderValue | NativeHeaderValue[]>} NativeHeaderCarrier */

/** @type {NativeHeaders} */
const EMPTY_NATIVE_HEADERS = []

// we need to store the offset per partition per topic per cluster for the consumer to track offsets for DSM
const latestConsumerOffsets = new Map()

// librdkafka: the client is not connected (yet), so the lookup may succeed later.
const ERR__STATE = -172

/**
 * Cluster id per producer or consumer client; `null` while the lookup is in flight or when the
 * client has none to report.
 *
 * @type {WeakMap<object, string | null>}
 */
const clusterIds = new WeakMap()
/** @type {WeakMap<object, Promise<void>>} Running KafkaJS-compatible lookups, shared by concurrent connects. */
const clusterIdLookups = new WeakMap()
/** @type {WeakMap<object, number>} Cluster id lookups each client made that count towards the limit. */
const clusterIdLookupCounts = new WeakMap()
// A failed lookup is retried on a later produce, consume, send or run, so the pods of one service don't
// split into pathways with and without the id; bounded because a cluster may have no id to report.
const MAX_CLUSTER_ID_LOOKUPS = 3
// Longest wait for the lookup before a node-rdkafka client's `ready` event and `connect()` callback go out anyway.
const NATIVE_READY_HOLD_MS = 100

addHook({ name: '@confluentinc/kafka-javascript', versions: ['>=1.0.0'] }, (module) => {
  // Hook native module classes first
  instrumentBaseModule(module)

  // Then hook KafkaJS if it exists
  if (module.KafkaJS) {
    instrumentKafkaJS(module.KafkaJS)
  }

  return module
})

function instrumentBaseModule (module) {
  // Helper function to wrap producer classes
  function wrapProducerClass (ProducerClass, className) {
    return shimmer.wrap(module, className, function wrapProducer (Original) {
      return function wrappedProducer (...args) {
        const producer = new Original(...args)
        holdNativeReadyForClusterId(producer, channels.producerStart)

        // Hook the produce method
        if (typeof producer?.produce === 'function') {
          shimmer.wrap(producer, 'produce', function wrapProduce (produce) {
            return function wrappedProduce (topic, partition, message, key, timestamp, opaque, headers) {
              if (!channels.producerStart.hasSubscribers) {
                return produce.apply(this, arguments)
              }

              const brokers = this.globalConfig?.['bootstrap.servers']
              lookUpNativeClusterId(producer)
              const nativeHeaders = Array.isArray(headers) ? headers : EMPTY_NATIVE_HEADERS

              let carrier
              let forwardCallerHeaders = false
              let applicationValues = EMPTY_CARRIER
              let headerKeys = NO_MERGEABLE_KEYS
              if (nativeHeaders.length !== 0) {
                // `__proto__` is a legal Kafka header key and propagation never
                // writes it, so only the seeded carrier needs a null prototype.
                const candidateCarrier = Object.create(null)
                const candidateValues = Object.create(null)
                const candidateKeys = seedNativeHeaderCarrier(nativeHeaders, candidateCarrier, candidateValues)
                if (candidateKeys === undefined) {
                  forwardCallerHeaders = true
                } else if (candidateKeys.length !== 0) {
                  carrier = candidateCarrier
                  applicationValues = candidateValues
                  headerKeys = candidateKeys
                }
              }

              const ctx = {
                topic,
                messages: [{
                  key,
                  value: message,
                  headers: carrier,
                }],
                bootstrapServers: brokers,
                clusterId: getClusterId(producer),
              }

              return channels.producerStart.runStores(ctx, () => {
                try {
                  const producedHeaders = forwardCallerHeaders
                    ? nativeHeaders
                    : mergeNativeHeaders(
                      nativeHeaders, headerKeys, applicationValues, ctx.messages[0].headers ?? EMPTY_CARRIER
                    )
                  const result = produce.apply(this, [
                    topic, partition, message, key, timestamp, opaque, producedHeaders,
                  ])

                  ctx.result = result
                  channels.producerCommit.publish(ctx)
                  channels.producerFinish.publish(ctx)
                  return result
                } catch (error) {
                  ctx.error = error
                  channels.producerError.publish(ctx)
                  channels.producerFinish.publish(ctx)
                  throw error
                }
              })
            }
          })
        }

        return producer
      }
    })
  }

  // Helper function to wrap consumer classes
  function wrapConsumerClass (ConsumerClass, className) {
    return shimmer.wrap(module, className, function wrapConsumer (Original) {
      return function wrappedConsumer (...args) {
        const consumer = new Original(...args)
        const groupId = this.groupId || (args[0]?.['group.id'])
        holdNativeReadyForClusterId(consumer, channels.consumerStart)

        // Wrap the consume method
        if (typeof consumer?.consume === 'function') {
          shimmer.wrap(consumer, 'consume', function wrapConsume (consume) {
            return function wrappedConsume (numMessages, callback) {
              if (!channels.consumerStart.hasSubscribers) {
                return consume.apply(this, arguments)
              }

              if (!callback && typeof numMessages === 'function') {
                callback = numMessages
              }

              lookUpNativeClusterId(consumer)
              const ctx = {
                groupId,
                clusterId: getClusterId(consumer),
                bootstrapServers: this.globalConfig?.['bootstrap.servers'],
              }
              // Handle callback-based consumption
              if (typeof callback === 'function') {
                return consume.call(this, numMessages, function wrappedCallback (err, messages) {
                  // The lookup started on `ready` may have settled since `consume()` was called.
                  ctx.clusterId = getClusterId(consumer)
                  if (messages && messages.length > 0) {
                    for (const message of messages) {
                      ctx.topic = message?.topic
                      ctx.partition = message?.partition
                      ctx.message = message

                      // TODO: We should be using publish here instead of runStores but we need bindStart to be called
                      channels.consumerStart.runStores(ctx, () => {})
                      updateLatestOffset(message?.topic, message?.partition, message?.offset, groupId, ctx.clusterId)
                    }
                  }

                  if (err) {
                    ctx.error = err
                    channels.consumerError.publish(ctx)
                  }

                  try {
                    const result = callback.apply(this, arguments)
                    if (messages && messages.length > 0) {
                      channels.consumerFinish.publish(ctx)
                    }
                    return result
                  } catch (error) {
                    ctx.error = error
                    channels.consumerError.publish(ctx)
                    channels.consumerFinish.publish(ctx)
                    throw error
                  }
                })
              }

              // If no callback is provided, just pass through
              return consume.apply(this, arguments)
            }
          })

          // Wrap the commit method for handling offset commits
          if (consumer && typeof consumer.commit === 'function') {
            shimmer.wrap(consumer, 'commit', wrapCommit)
          }
        }

        return consumer
      }
    })
  }

  // Wrap Producer and KafkaProducer classes if they exist
  if (typeof module.Producer === 'function') {
    wrapProducerClass(module.Producer, 'Producer')
  }
  if (typeof module.KafkaProducer === 'function') {
    wrapProducerClass(module.KafkaProducer, 'KafkaProducer')
  }

  // Wrap Consumer and KafkaConsumer classes if they exist
  if (typeof module.Consumer === 'function') {
    wrapConsumerClass(module.Consumer, 'Consumer')
  }
  if (typeof module.KafkaConsumer === 'function') {
    wrapConsumerClass(module.KafkaConsumer, 'KafkaConsumer')
  }
}

function instrumentKafkaJS (kafkaJS) {
  // Hook the Kafka class if it exists
  if (typeof kafkaJS?.Kafka === 'function') {
    shimmer.wrap(kafkaJS, 'Kafka', function wrapKafka (OriginalKafka) {
      return function KafkaWrapper (options) {
        const kafka = new OriginalKafka(options)

        // Wrap the producer method if it exists
        if (typeof kafka?.producer === 'function') {
          shimmer.wrap(kafka, 'producer', function wrapProducerMethod (producerMethod) {
            return function wrappedProducerMethod (...args) {
              const producer = producerMethod.apply(this, args)
              const bootstrapServers = mergedBrokers(options, args[0])

              if (typeof producer?.connect === 'function') {
                shimmer.wrap(producer, 'connect', connect => wrapConnect(connect, producer))
              }

              // Wrap the send method of the producer
              if (producer && typeof producer.send === 'function') {
                shimmer.wrap(producer, 'send', function wrapSend (send) {
                  return function wrappedSend (payload) {
                    if (!channels.producerStart.hasSubscribers) {
                      return send.apply(this, arguments)
                    }

                    const disableHeaderInjection = disabledHeaderWeakSet.has(producer)
                    lookUpKafkaJsClusterId(producer)

                    // Hand the underlying client a shallow clone so neither
                    // injection nor the client's auto-fields (it sets
                    // `headers: null` on messages without headers) ever
                    // touch caller-owned objects. With injection disabled the
                    // clone must not seed `headers: {}` either: brokers that
                    // reject any header field cannot recover otherwise.
                    let outgoingPayload = payload
                    if (payload && Array.isArray(payload.messages)) {
                      outgoingPayload = {
                        ...payload,
                        messages: cloneMessages(payload.messages, !disableHeaderInjection),
                      }
                    }

                    const ctx = {
                      topic: outgoingPayload?.topic,
                      messages: outgoingPayload?.messages || [],
                      bootstrapServers,
                      clusterId: getClusterId(producer),
                      disableHeaderInjection,
                    }

                    return channels.producerStart.runStores(ctx, () => {
                      try {
                        const result = send.call(this, outgoingPayload)

                        result.then((res) => {
                          ctx.result = res
                          channels.producerCommit.publish(ctx)
                          channels.producerFinish.publish(ctx)
                        }, (error) => {
                          if (error) {
                            // KafkaJS-compat reports `ERR_UNKNOWN` for brokers
                            // <0.11 that cannot parse headers. Stop injecting
                            // for this producer; subsequent sends to the same
                            // broker succeed.
                            if (error.name === 'KafkaJSError' && error.type === 'ERR_UNKNOWN') {
                              disabledHeaderWeakSet.add(producer)
                              log.error(
                                // eslint-disable-next-line @stylistic/max-len
                                'Kafka Broker responded with UNKNOWN_SERVER_ERROR (-1). Please look at broker logs for more information. Tracer message header injection for Kafka is disabled.'
                              )
                            }
                            ctx.error = error
                            channels.producerError.publish(ctx)
                          }
                          channels.producerFinish.publish(ctx)
                        })

                        return result
                      } catch (error) {
                        ctx.error = error
                        channels.producerError.publish(ctx)
                        channels.producerFinish.publish(ctx)
                        throw error
                      }
                    })
                  }
                })
              }

              return producer
            }
          })
        }

        // Wrap the consumer method if it exists
        if (typeof kafka?.consumer === 'function') {
          shimmer.wrap(kafka, 'consumer', function wrapConsumerMethod (consumerMethod) {
            return function wrappedConsumerMethod (config) {
              const consumer = consumerMethod.apply(this, arguments)
              const groupId = getGroupId(config)
              const bootstrapServers = mergedBrokers(options, config)

              if (typeof consumer?.connect === 'function') {
                shimmer.wrap(consumer, 'connect', connect => wrapConnect(connect, consumer))
              }

              // Wrap the run method for handling message consumption
              if (typeof consumer?.run === 'function') {
                shimmer.wrap(consumer, 'run', function wrapRun (run) {
                  return function wrappedRun (options) {
                    if (!channels.consumerStart.hasSubscribers) {
                      return run.apply(this, arguments)
                    }

                    lookUpKafkaJsClusterId(consumer)
                    const eachMessage = options?.eachMessage
                    const eachBatch = options?.eachBatch
                    if (eachMessage) {
                      options.eachMessage = wrapKafkaCallback(
                        eachMessage,
                        {
                          startCh: channels.consumerStart,
                          commitCh: channels.consumerCommit,
                          finishCh: channels.consumerFinish,
                          errorCh: channels.consumerError,
                        },
                        (payload) => {
                          return {
                            topic: payload?.topic,
                            partition: payload?.partition,
                            offset: payload?.message?.offset,
                            message: payload?.message,
                            groupId,
                            clusterId: getClusterId(consumer),
                            bootstrapServers,
                          }
                        })
                    } else if (eachBatch) {
                      options.eachBatch = wrapKafkaCallback(
                        eachBatch,
                        {
                          startCh: channels.batchConsumerStart,
                          commitCh: channels.batchConsumerCommit,
                          finishCh: channels.batchConsumerFinish,
                          errorCh: channels.batchConsumerError,
                        },
                        (payload) => {
                          const { batch } = payload
                          return {
                            topic: batch?.topic,
                            partition: batch?.partition,
                            offset: batch?.messages[batch?.messages?.length - 1]?.offset,
                            messages: batch?.messages,
                            groupId,
                            clusterId: getClusterId(consumer),
                            bootstrapServers,
                          }
                        }
                      )
                    }

                    return run.apply(this, arguments)
                  }
                })
              }

              // Wrap the commit method for handling offset commits
              if (typeof consumer?.commitOffsets === 'function') {
                shimmer.wrap(consumer, 'commitOffsets', wrapCommit)
              }

              return consumer
            }
          })
        }

        return kafka
      }
    })
  }
}

function wrapCommit (commit) {
  return function wrappedCommit (options) {
    if (!channels.consumerCommit.hasSubscribers) {
      return commit.apply(this, arguments)
    }

    const result = commit.apply(this, arguments)
    channels.consumerCommit.publish(getLatestOffsets())
    latestConsumerOffsets.clear()
    return result
  }
}

function wrapKafkaCallback (callback, { startCh, commitCh, finishCh, errorCh }, getPayload) {
  return function wrappedKafkaCallback (payload) {
    const commitPayload = getPayload(payload)

    const ctx = {
      extractedArgs: commitPayload,
    }

    return startCh.runStores(ctx, () => {
      updateLatestOffset(
        commitPayload?.topic,
        commitPayload?.partition,
        commitPayload?.offset,
        commitPayload?.groupId,
        commitPayload?.clusterId
      )

      try {
        const result = callback.apply(this, arguments)

        if (result && typeof result.then === 'function') {
          return result
            .then((res) => {
              ctx.result = res
              finishCh.publish(ctx)
              return res
            })
            .catch((err) => {
              ctx.error = err
              errorCh.publish(ctx)
              finishCh.publish(ctx)
              throw err
            })
        }
        finishCh.publish(ctx)
        return result
      } catch (error) {
        ctx.error = error
        errorCh.publish(ctx)
        finishCh.publish(ctx)
        throw error
      }
    })
  }
}

function getGroupId (config) {
  if (!config) return ''
  if (config.kafkaJS?.groupId) return config.kafkaJS.groupId
  if (config?.groupId) return config.groupId
  if (config['group.id']) return config['group.id']
  return ''
}

function updateLatestOffset (topic, partition, offset, groupId, clusterId) {
  // Consumers of different clusters may read topics and partitions of the same name.
  const key = `${clusterId ?? ''}:${topic}:${partition}`
  latestConsumerOffsets.set(key, {
    topic,
    partition,
    offset,
    groupId,
    clusterId,
  })
}

/**
 * Delay the resolution of a KafkaJS-compatible `connect()` until the cluster id lookup settled, so
 * the first send or message already reports it. The lookup only reads the librdkafka metadata cache.
 *
 * @param {Function} connect
 * @param {object} client KafkaJS-compatible producer or consumer.
 * @returns {(...args: unknown[]) => unknown}
 */
function wrapConnect (connect, client) {
  return function wrappedConnect (...args) {
    const result = connect.apply(this, args)
    if (
      (!channels.producerStart.hasSubscribers && !channels.consumerStart.hasSubscribers) ||
      typeof result?.then !== 'function'
    ) {
      return result
    }
    return result.then((value) => {
      const lookup = lookUpKafkaJsClusterId(client)
      return lookup ? lookup.then(() => value) : value
    })
  }
}

/**
 * Start reading the cluster id of a connected KafkaJS-compatible client. `clusterId()` (>=1.11.0)
 * with a zero timeout answers from the librdkafka metadata cache, which connecting has filled, and
 * never contacts a broker. A failed lookup is retried on a later call, up to
 * `MAX_CLUSTER_ID_LOOKUPS`; one made before connecting doesn't count.
 *
 * @param {{ clusterId?: (options: { timeout: number }) => Promise<string> }} client KafkaJS-compatible
 *   producer or consumer.
 * @returns {Promise<void> | undefined} The lookup, when this call started it.
 */
function lookUpKafkaJsClusterId (client) {
  // A concurrent connect waits for the lookup the first one started.
  const running = clusterIdLookups.get(client)
  if (running) return running
  if (clusterIds.has(client)) return
  if (typeof client.clusterId !== 'function') {
    clusterIds.set(client, null)
    return
  }
  const count = startClusterIdLookup(client)
  // An async method: failures arrive as rejections.
  const lookup = client.clusterId({ timeout: 0 }).then((clusterId) => {
    settleClusterIdLookup(client, clusterId)
  }, (error) => {
    if (error?.code === ERR__STATE) clusterIdLookupCounts.set(client, count)
    settleClusterIdLookup(client)
  }).finally(() => {
    clusterIdLookups.delete(client)
  })
  clusterIdLookups.set(client, lookup)
  return lookup
}

/**
 * Count a lookup of the client and mark its cluster id as pending. Returns the number of counted
 * lookups before this one.
 *
 * @param {object} client Producer or consumer.
 */
function startClusterIdLookup (client) {
  const count = clusterIdLookupCounts.get(client) ?? 0
  clusterIdLookupCounts.set(client, count + 1)
  clusterIds.set(client, null)
  return count
}

/**
 * @param {object} client Producer or consumer.
 * @param {string} [clusterId] The answer of the lookup; none when it failed.
 */
function settleClusterIdLookup (client, clusterId) {
  if (clusterId) {
    clusterIds.set(client, clusterId)
  } else if ((clusterIdLookupCounts.get(client) ?? 0) < MAX_CLUSTER_ID_LOOKUPS) {
    clusterIds.delete(client)
  }
}

/**
 * @param {object} client Producer or consumer.
 * @returns {string | undefined} The cluster id, or `undefined` while it is unknown.
 */
function getClusterId (client) {
  return clusterIds.get(client) ?? undefined
}

/**
 * The brokers a producer or consumer connects to. The library merges its configuration over that of
 * the `Kafka` client, then lays the native configuration over the one converted from `kafkaJS`, so a
 * `bootstrap.servers` of either wins over any `kafkaJS.brokers`.
 *
 * @param {object} [options] `Kafka` constructor options.
 * @param {object} [config] Producer or consumer configuration.
 * @returns {string | undefined}
 */
function mergedBrokers (options, config) {
  return config?.['bootstrap.servers'] || options?.['bootstrap.servers'] ||
    kafkaJSBrokers(config) || kafkaJSBrokers(options)
}

/**
 * @param {object} [config]
 * @returns {string | undefined}
 */
function kafkaJSBrokers (config) {
  const brokers = config?.kafkaJS?.brokers
  return Array.isArray(brokers) && brokers.length > 0 ? brokers.join(',') : undefined
}

/**
 * Hold the `ready` event and the `connect()` callback of a node-rdkafka client until its cluster id
 * lookup, started on `ready`, settled, so what the app produces or consumes in either already
 * reports the id, as `connect()` of the KafkaJS-compatible API does. The library emits `ready`
 * and then calls the callback once connecting fetched metadata, and the lookup only reads the
 * librdkafka metadata cache that just filled; `NATIVE_READY_HOLD_MS` bounds the wait anyway.
 *
 * @param {{ emit?: Function, connect?: Function, clusterId?: Function }} client node-rdkafka producer or consumer.
 * @param {import('dc-polyfill').Channel} startCh Channel whose subscribers want the id.
 */
function holdNativeReadyForClusterId (client, startCh) {
  if (typeof client?.emit !== 'function' || typeof client.clusterId !== 'function') return

  /** @type {Array<() => void> | undefined} Held calls, in order, while a lookup started on `ready` runs. */
  let held

  shimmer.wrap(client, 'emit', function wrapEmit (emit) {
    return function wrappedEmit (event, ...args) {
      if (event !== 'ready') return emit.apply(this, arguments)
      if (held) {
        held.push(() => emit.call(this, event, ...args))
      } else {
        if (!startCh.hasSubscribers || clusterIds.has(client)) return emit.apply(this, arguments)
        const calls = held = []
        const release = () => {
          if (held !== calls) return
          held = undefined
          clearTimeout(timer)
          for (const call of calls) call()
        }
        const timer = setTimeout(release, NATIVE_READY_HOLD_MS)
        timer.unref?.()
        calls.push(() => emit.call(this, event, ...args))
        if (!lookUpNativeClusterId(client, release)) release()
      }
      return this.listenerCount?.('ready') > 0
    }
  })

  if (typeof client.connect !== 'function') return
  shimmer.wrap(client, 'connect', function wrapNativeConnect (connect) {
    return function wrappedNativeConnect (metadataOptions, callback) {
      if (typeof callback !== 'function') return connect.apply(this, arguments)
      return connect.call(this, metadataOptions, function heldCallback (...args) {
        if (held) {
          held.push(() => callback.apply(this, args))
        } else {
          return callback.apply(this, args)
        }
      })
    }
  })
}

/**
 * Start reading the cluster id of a connected node-rdkafka client. See `lookUpKafkaJsClusterId`;
 * `connect()` reports the client connected before it fetched metadata, so the lookup waits until
 * connecting finished. Returns whether a lookup started.
 *
 * @param {object} client node-rdkafka producer or consumer.
 * @param {() => void} [onSettled] Called once the lookup settled, possibly synchronously.
 */
function lookUpNativeClusterId (client, onSettled) {
  if (
    clusterIds.has(client) ||
    typeof client.clusterId !== 'function' ||
    !client.isConnected?.() ||
    client._isConnecting
  ) {
    return false
  }
  startClusterIdLookup(client)
  try {
    client.clusterId(0, (error, clusterId) => {
      settleClusterIdLookup(client, error ? undefined : clusterId)
      onSettled?.()
    })
  } catch {
    settleClusterIdLookup(client)
    return false
  }
  return true
}

function getLatestOffsets () {
  return [...latestConsumerOffsets.values()]
}

/**
 * `Producer::NodeProduce` reads the first *enumerable* own key of each entry and
 * validates the value itself. A `null` or `undefined` entry aborts the process
 * there, so those are the only entries we refuse to hand back to it.
 *
 * @param {NativeHeaders} headers Caller-owned.
 * @param {NativeHeaderCarrier} carrier
 * @param {NativeHeaderCarrier} applicationValues
 * @returns {string[] | undefined} `undefined` when the binding has to reject the
 *   array itself; empty when it cannot consume the array at all.
 * @see https://github.com/confluentinc/confluent-kafka-javascript/blob/v1.9.1/src/producer.cc
 */
function seedNativeHeaderCarrier (headers, carrier, applicationValues) {
  const keys = new Array(headers.length)
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]
    if (header === null || header === undefined) return NO_MERGEABLE_KEYS

    const key = Object.keys(header)[0]
    if (key === undefined) return

    keys[i] = key
    const value = header[key]
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) return

    if (i === 0) {
      carrier[key] = value
      applicationValues[key] = value
      continue
    }

    const previousValue = carrier[key]
    if (previousValue === undefined) {
      carrier[key] = value
    } else if (Array.isArray(previousValue)) {
      previousValue.push(value)
    } else {
      carrier[key] = [previousValue, value]
    }
    applicationValues[key] = carrier[key]
  }
  return keys
}

/**
 * @param {NativeHeaders} headers Caller-owned; surviving entries are forwarded
 *   by reference, never copied or mutated.
 * @param {string[]} headerKeys Parallel to `headers`.
 * @param {NativeHeaderCarrier} applicationValues Carrier contents before
 *   propagation ran.
 * @param {NativeHeaderCarrier} carrier
 */
function mergeNativeHeaders (headers, headerKeys, applicationValues, carrier) {
  const merged = []
  for (let i = 0; i < headerKeys.length; i++) {
    const key = headerKeys[i]
    if (carrier[key] === applicationValues[key]) {
      merged.push(headers[i])
    }
  }

  for (const key of Object.keys(carrier)) {
    if (carrier[key] !== applicationValues[key]) {
      merged.push({ [key]: carrier[key] })
    }
  }
  return merged
}
