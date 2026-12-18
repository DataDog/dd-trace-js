'use strict'

// Ported from datadog-lambda-js e9cf0369; explicit timestamps and parent edges preserve its tree.

/** @typedef {import('../../dd-trace/src/lambda/cold-start').RequireNode} RequireNode */
/** @typedef {import('../../dd-trace/src/opentracing/span')} Span */

class ColdStartTracer {
  #tracer
  #config
  #ignoreLibs

  /**
   * @param {import('../../dd-trace/src/tracer')} tracer Core tracer.
   * @param {object} config Source cold-start settings.
   * @param {Span|undefined} config.parentSpan Source-selected inferred or invocation span.
   * @param {string|undefined} config.lambdaFunctionName Function resource name.
   * @param {number} config.currentSpanStartTime Invocation start, in milliseconds.
   * @param {number} config.minDuration Minimum module duration, in milliseconds.
   * @param {string} config.ignoreLibs Comma-separated exact require IDs.
   * @param {boolean} config.isColdStart Cold or proactive first invocation.
   */
  constructor (tracer, config) {
    this.#tracer = tracer
    this.#config = config
    this.#ignoreLibs = config.ignoreLibs.split(',')
  }

  /** @param {RequireNode[]} roots Completed module-load roots. */
  trace (roots) {
    // Span creation can itself require modules; convert only the roots captured before conversion.
    roots = [...roots]
    const startTime = roots[0]?.startTime
    const endTime = Math.min(roots.at(-1)?.endTime, this.#config.currentSpanStartTime)
    let parent = this.#config.parentSpan
    if (this.#config.isColdStart) {
      const options = {
        tags: {
          service: 'aws.lambda',
          operation_name: 'aws.lambda.require',
          resource_names: this.#config.lambdaFunctionName,
          'resource.name': this.#config.lambdaFunctionName,
        },
        startTime,
      }
      if (parent) options.childOf = parent
      parent = this.#tracer.startSpan('aws.lambda.load', options)
      parent.finish(endTime)
    }
    for (const node of roots) this.#traceTree(node, parent)
  }

  /**
   * @param {RequireNode} node Completed module load.
   * @param {Span|undefined} parent Source tree parent.
   */
  #traceTree (node, parent) {
    const duration = node.endTime - node.startTime
    if (duration < this.#config.minDuration || this.#ignoreLibs.includes(node.id)) return
    const name = node.filename.startsWith('/opt/')
      ? 'aws.lambda.require_layer'
      : node.filename.startsWith('/var/runtime/')
        ? 'aws.lambda.require_runtime'
        : node.filename.includes('/') ? 'aws.lambda.require' : 'aws.lambda.require_core_module'
    const options = {
      tags: {
        service: 'aws.lambda',
        operation_name: name,
        resource_names: node.id,
        'resource.name': node.id,
        filename: node.filename,
      },
      startTime: node.startTime,
    }
    if (parent) options.childOf = parent
    const span = this.#tracer.startSpan(name, options)
    if (duration > this.#config.minDuration && node.children) {
      for (const child of node.children) this.#traceTree(child, span)
    }
    span.finish(node.endTime)
  }
}

module.exports = ColdStartTracer
