// An ES module, since bundlers evaluate those before CommonJS ones: the hooks have to be in place before the packages
// the application imports next.
import { waitUntil } from 'cloudflare:workers'

import tracer from '../index.js'
import instrumentation from '../packages/datadog-instrumentations/src/cloudflare-workers.js'
import serverless from '../packages/dd-trace/src/serverless/cloudflare-workers.js'

serverless.setWaitUntil(waitUntil)
instrumentation.wrapGetBuiltinModule()

/**
 * Traces the requests of a Worker, and starts the tracer with the first one: Workers can't generate random values,
 * start timers or send anything before that.
 *
 * @template {{ fetch?: Function }} T
 * @param {T} handler The default export of the Worker.
 * @param {import('..').TracerOptions} [options]
 * @returns {T} The same handler.
 */
export function withDatadog (handler, options) {
  return instrumentation.wrapWorker(handler, () => tracer.init(options))
}
