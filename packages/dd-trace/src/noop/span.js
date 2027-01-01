'use strict'

const id = require('../id')
const NoopSpanContext = require('./span_context')

class NoopSpan {
  #context
  #parent

  constructor (tracer, parent) {
    this._noopTracer = tracer
    this.#parent = parent
  }

  // Created on first use. The no-op tracer creates its span while dd-trace loads, when Cloudflare Workers don't allow
  // generating the random ID of a context yet.
  context () {
    this.#context ??= this._createContext(this.#parent)
    return this.#context
  }

  tracer () { return this._noopTracer }
  setOperationName (name) { return this }
  setBaggageItem (key, value) { return this }
  getBaggageItem (key) {}
  getAllBaggageItems () {}
  removeBaggageItem (key) { return this }
  removeAllBaggageItems () { return this }
  setTag (key, value) { return this }
  addTags (keyValueMap) { return this }
  addLink (link) { return this }
  addLinks (links) { return this }
  addSpanPointer (ptrKind, ptrDir, ptrHash) { return this }
  /**
   * @param {import('../../../../index').Exception} exception
   * @param {import('../../../../index').SpanEventAttributes} [attributes]
   */
  recordException (exception, attributes) {}
  log () { return this }
  logEvent () {}
  finish (finishTime) {}

  _createContext (parent) {
    const spanId = id()

    return parent
      ? new NoopSpanContext({
        noop: this,
        traceId: parent._traceId,
        spanId,
        parentId: parent._spanId,
        baggageItems: { ...parent._baggageItems },
      })
      : new NoopSpanContext({
        noop: this,
        traceId: spanId,
        spanId,
      })
  }
}

module.exports = NoopSpan
