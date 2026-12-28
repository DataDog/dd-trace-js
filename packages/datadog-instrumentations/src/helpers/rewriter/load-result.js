'use strict'

const { getScaRewriteTarget } = require('./sca/targets')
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
  if (!target && !getScaRewriteTarget(url)) return result

  rewrite ??= require('./index').rewrite
  const original = result.source
  const source = rewrite(original, url, format, target)
  return source === original ? result : { ...result, source }
}

module.exports = rewriteLoadResult
