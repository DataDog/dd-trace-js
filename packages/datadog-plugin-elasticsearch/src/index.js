'use strict'

const DatabasePlugin = require('../../dd-trace/src/plugins/database')

class ElasticsearchPlugin extends DatabasePlugin {
  static id = 'elasticsearch'

  #urlTag
  #methodTag
  #bodyTag
  #paramsTag

  constructor (...args) {
    super(...args)

    // Per-instance because `system` differs on the OpenSearchPlugin subclass.
    const { system } = this
    this.#urlTag = `${system}.url`
    this.#methodTag = `${system}.method`
    this.#bodyTag = `${system}.body`
    this.#paramsTag = `${system}.params`
  }

  bindStart (ctx) {
    const { params } = ctx

    const meta = {
      'db.type': this.system,
      [this.#urlTag]: params.path,
      [this.#methodTag]: params.method,
      [this.#bodyTag]: getBody(params.body || params.bulkBody),
    }

    const queryString = params.querystring || params.query
    if (queryString) {
      meta[this.#paramsTag] = JSON.stringify(queryString)
    }

    this.startSpan(this.operationName(), {
      service: this.serviceName({ pluginConfig: this.config }),
      resource: `${params.method} ${quantizePath(params.path)}`,
      type: 'elasticsearch',
      kind: 'client',
      meta,
    }, ctx)

    return ctx.currentStore
  }

  bindFinish (ctx) {
    const { params } = ctx

    const span = this.activeSpan
    this.config.hooks.query(span, params)
    super.finish(ctx)

    return ctx.parentStore
  }
}

function getBody (body) {
  return body && JSON.stringify(body)
}

const DIGITS_PATTERN = /[0-9]+/g

// The path segment after these endpoints is a per-request ID (document, scroll, async search or task ID) that would
// otherwise make resource names unbounded. Index names never start with `_`, and an index named `scroll` is not
// matched because the scroll endpoint is only recognized as `_search/scroll`.
const ID_ENDPOINT_PATTERN =
  /\/(?:_doc|_update|_create|_source|_explain|_termvectors|_search\/scroll|_async_search|_tasks)\/[^/]/

/**
 * @param {string} path
 */
function quantizePath (path) {
  if (!path) return path

  // `search` avoids allocating a match array on this per-request path.
  const index = path.search(ID_ENDPOINT_PATTERN)
  if (index === -1) return path.replaceAll(DIGITS_PATTERN, '?')

  let idStart = path.indexOf('/', index + 1) + 1
  if (path.startsWith('_search/scroll/', index + 1)) idStart += 7
  const idEnd = path.indexOf('/', idStart)
  const quantized = path.slice(0, idStart).replaceAll(DIGITS_PATTERN, '?') + '?'

  return idEnd === -1 ? quantized : quantized + quantizePath(path.slice(idEnd))
}

module.exports = ElasticsearchPlugin
