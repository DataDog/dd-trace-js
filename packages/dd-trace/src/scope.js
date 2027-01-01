'use strict'

const { storage } = require('../../datadog-core')
const { IS_CLOUDFLARE_WORKERS } = require('../../datadog-core/src/cloudflare-workers')

const legacyStorage = storage('legacy')

// TODO: refactor bind to use shimmer once the new internal tracer lands
class Scope {
  active () {
    const store = legacyStorage.getStore()

    return store?.span ?? null
  }

  activate (span, callback) {
    if (typeof callback !== 'function') return callback

    const oldStore = legacyStorage.getStore()
    const newStore = span ? legacyStorage.getStore(span._store) : oldStore

    const store = { ...newStore, span }

    // What the callback awaits has to keep the span. `enterWith()` is enough for that on Node.js, and cheaper than the
    // `run()` that Cloudflare Workers need.
    if (!IS_CLOUDFLARE_WORKERS) legacyStorage.enterWith(store)

    try {
      return IS_CLOUDFLARE_WORKERS ? legacyStorage.run(store, callback) : callback()
    } catch (e) {
      if (span && typeof span.setTag === 'function') {
        span.setTag('error', e)
      }

      throw e
    } finally {
      legacyStorage.enterWith(oldStore)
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
