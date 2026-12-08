'use strict'

const { isACFActive, storage } = require('../../datadog-core/src/storage')
const { createLegacyScope } = require('../../datadog-core/src/legacy-scope')

const legacyStorage = storage('legacy')

// TODO: refactor bind to use shimmer once the new internal tracer lands
class Scope {
  active () {
    const store = legacyStorage.getActivation()

    return store?.span ?? null
  }

  activate (span, callback) {
    if (typeof callback !== 'function') return callback

    const previous = legacyStorage.getHandle()
    const source = span ? legacyStorage.getCapturedScope(span._store) : legacyStorage.getActivation(previous)

    legacyStorage.enterWith(createLegacyScope(source, span))

    try {
      return callback()
    } catch (e) {
      if (span && typeof span.setTag === 'function') {
        span.setTag('error', e)
      }

      throw e
    } finally {
      if (isACFActive || previous === undefined) {
        legacyStorage.enterWith(previous)
      } else {
        legacyStorage.restoreHandle(previous)
      }
    }
  }

  bind (fn, span) {
    if (typeof fn !== 'function') return fn

    const scope = this
    const spanOrActive = this._spanOrActive(span)

    return function (...args) {
      return scope.activate(spanOrActive, () => {
        return fn.apply(this, args)
      })
    }
  }

  _spanOrActive (span) {
    return span === undefined ? this.active() : span
  }

  _isPromise (promise) {
    return promise && typeof promise.then === 'function'
  }
}

module.exports = Scope
