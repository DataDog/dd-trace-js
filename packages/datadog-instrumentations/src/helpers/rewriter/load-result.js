'use strict'

const { getRewriteTarget } = require('./targets')

/** @type {typeof import('./index.js').rewrite | undefined} */
let rewrite

/**
 * @param {import('node:module').LoadFnOutput} result
 * @param {string} url
 * @param {import('node:module').LoadHookContext} context
 */
function rewriteLoadResult (result, url, context) {
  const format = result.format || context.format
  // CommonJS source is rewritten by Module._compile.
  if (format !== 'module' || !result.source || !url.startsWith('file:')) return result

  const target = getRewriteTarget(url)
  if (!target) return result

  rewrite ??= require('./index').rewrite
  result.source = rewrite(result.source, url, format, target)
  return result
}

module.exports = rewriteLoadResult
