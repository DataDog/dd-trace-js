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
    let normalized
    for (let index = 0; index < filter.length; index++) {
      const entry = filter[index]
      const normalizedEntry = normalizeRegExpFilter(entry)
      if (!Object.is(normalizedEntry, entry)) {
        normalized ??= Array.prototype.slice.call(filter)
        normalized[index] = normalizedEntry
      }
    }
    return normalized ?? filter
  }

  return filter
}

const urlFilter = {
  getFilter (config, normalizeList) {
    if (typeof config.filter === 'function') {
      return config.filter
    } else if (config.hasOwnProperty('filter')) {
      log.error('Expected `filter` to be a function. Overriding filter property to default.')
    }

    let allowlist = normalizeRegExpFilter(config.allowlist || config.whitelist || /.*/)
    let blocklist = normalizeRegExpFilter(config.blocklist || config.blacklist || [])

    if (normalizeList) {
      allowlist = normalizeList(allowlist)
      blocklist = normalizeList(blocklist)
    }

    return uri => applyFilter(allowlist, uri) && !applyFilter(blocklist, uri)
  },
}

module.exports = urlFilter
