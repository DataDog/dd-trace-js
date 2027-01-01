'use strict'

const { IS_CLOUDFLARE_WORKERS } = require('../../datadog-core/src/cloudflare-workers')
const { DogStatsDClient } = require('../../dd-trace/src/dogstatsd')
const NoopDogStatsDClient = require('../../dd-trace/src/noop/dogstatsd')
const { ExternalLogger, NoopExternalLogger } = require('../../dd-trace/src/external-logger/src')

const FLUSH_INTERVAL = 10 * 1000

let metrics = null
let logger = null
let interval = null

module.exports.init = function (tracerConfig) {
  if (IS_CLOUDFLARE_WORKERS) {
    // Workers only send traces. The timers of these clients wouldn't work there either: they end with the request that
    // started them, and can't start while a module loads, which is when code that is imported on demand gets here.
    return { metrics: new NoopDogStatsDClient(), logger: new NoopExternalLogger() }
  }

  const tags = tracerConfig?.resource.DD_TAGS
  metrics = tracerConfig && tracerConfig.dogstatsd
    ? new DogStatsDClient({
      host: tracerConfig.dogstatsd.DD_DOGSTATSD_HOST,
      port: tracerConfig.dogstatsd.DD_DOGSTATSD_PORT,
      tags: [
        `service:${tags.service}`,
        `env:${tags.env}`,
        `version:${tags.version}`,
      ],
      lookup: tracerConfig.lookup,
    })
    : new NoopDogStatsDClient()

  logger = tracerConfig && tracerConfig.DD_API_KEY
    ? new ExternalLogger({
      ddsource: 'openai',
      hostname: tracerConfig.agent.DD_AGENT_HOST,
      service: tracerConfig.resource.DD_SERVICE,
      apiKey: tracerConfig.DD_API_KEY,
      interval: FLUSH_INTERVAL,
    })
    : new NoopExternalLogger()

  interval = setInterval(() => {
    metrics.flush()
  }, FLUSH_INTERVAL)
  interval.unref?.()

  return { metrics, logger }
}

module.exports.shutdown = function () {
  clearInterval(interval)
  metrics = null
  logger = null
  interval = null
}
