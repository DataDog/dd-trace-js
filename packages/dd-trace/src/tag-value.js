'use strict'

const log = require('./log')

/** @type {Set<string> | undefined} */
let warnedKeys

/**
 * @param {unknown} value
 * @param {string} key
 */
function stringifyTagValue (value, key) {
  const text = String(value)
  if (text === '[object Object]' && typeof value !== 'string') {
    warnedKeys ??= new Set()
    if (!warnedKeys.has(key)) {
      warnedKeys.add(key)
      log.warn('Tag "%s" was converted to "[object Object]". Pass a string or use a meaningful string conversion.', key)
    }
  }
  return text
}

module.exports = stringifyTagValue
