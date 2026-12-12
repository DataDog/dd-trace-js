'use strict'

const log = require('../../log')

function applyFilter (filter, uri) {
  if (typeof filter === 'function') {
    return filter(uri)
  } else if (filter instanceof RegExp) {
    return filter.test(uri)
  } else if (Array.isArray(filter)) {
    return filter.some(filter => applyFilter(filter, uri))
  }

  return filter === uri
}

/**
 * @param {unknown} filter
 */
function normalizeRegExpFilter (filter) {
  if (filter instanceof RegExp && (filter.global || filter.sticky)) {
    return new RegExp(filter.source, filter.flags.replaceAll(/[gy]/g, ''))
  }

  if (Array.isArray(filter)) {
    return filter.map(normalizeRegExpFilter)
  }

  return filter
}

const urlFilter = {
  getFilter (config) {
    if (typeof config.filter === 'function') {
      return config.filter
    } else if (config.hasOwnProperty('filter')) {
      log.error('Expected `filter` to be a function. Overriding filter property to default.')
    }

    const allowlist = normalizeRegExpFilter(config.allowlist || config.whitelist || /.*/)
    const blocklist = normalizeRegExpFilter(config.blocklist || config.blacklist || [])

    return uri => applyFilter(allowlist, uri) && !applyFilter(blocklist, uri)
  },
}

module.exports = urlFilter
