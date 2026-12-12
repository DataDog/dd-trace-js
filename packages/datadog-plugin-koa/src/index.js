'use strict'

const { channel } = require('dc-polyfill')

const RouterPlugin = require('../../datadog-plugin-router/src')
const web = require('../../dd-trace/src/plugins/util/web')

/** @typedef {import('../../..').plugins.KoaContext} KoaContext */

const contextChannel = channel('apm:koa:request:context')

class KoaPlugin extends RouterPlugin {
  static id = 'koa'

  /** @type {WeakMap<KoaContext['res'], KoaContext>} */
  #contexts = new WeakMap()
  #captureEnabled = false

  /** @param {{ res: KoaContext['res'], koaContext: KoaContext }} event */
  #captureContext = ({ res, koaContext }) => {
    this.#contexts.set(res, koaContext)
  }

  constructor (...args) {
    super(...args)

    this.addSub('apm:koa:request:handle', ({ req }) => {
      this.setFramework(req, 'koa', this.config)
    })

    this.addSub('apm:koa:request:route', ({ req, route }) => {
      web.setRoute(req, route)
    })
  }

  /** @param {boolean | (import('../../..').plugins.koa & { enabled: boolean })} config */
  configure (config) {
    const options = /** @type {import('../../..').plugins.koa & { enabled?: boolean }} */ (config)
    const request = options.hooks?.request
    const capture = options.enabled === true && typeof request === 'function'

    if (capture) {
      const contexts = this.#contexts
      super.configure({
        ...options,
        hooks: {
          /**
           * @param {import('../../..').Span} span
           * @param {import('node:http').IncomingMessage} req
           * @param {import('node:http').ServerResponse} res
           */
          request (span, req, res) {
            return Reflect.apply(request, this, [span, req, res, contexts.get(res)])
          },
        },
      })
    } else {
      super.configure(config)
    }

    if (capture !== this.#captureEnabled) {
      this.#captureEnabled = capture
      if (capture) {
        contextChannel.subscribe(this.#captureContext)
      } else {
        contextChannel.unsubscribe(this.#captureContext)
      }
    }
  }
}

module.exports = KoaPlugin
