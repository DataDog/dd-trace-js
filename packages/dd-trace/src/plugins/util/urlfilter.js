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
function hasStatefulRegExp (filter) {
  if (filter instanceof RegExp) {
    return filter.global || filter.sticky
  }

  return Array.isArray(filter) && filter.some(hasStatefulRegExp)
}

const urlFilter = {
  getFilter (config, normalizeList) {
    if (typeof config.filter === 'function') {
      return config.filter
    } else if (config.hasOwnProperty('filter')) {
      log.error('Expected `filter` to be a function. Overriding filter property to default.')
    }

    let allowlist = config.allowlist || config.whitelist || /.*/
    let blocklist = config.blocklist || config.blacklist || []

    if (hasStatefulRegExp(allowlist) || hasStatefulRegExp(blocklist)) {
      log.error('Filter regular expressions cannot use the g or y flag. This filter will reject all inputs.')
      return () => false
    }

    if (normalizeList) {
      allowlist = normalizeList(allowlist)
      blocklist = normalizeList(blocklist)
    }

    return uri => applyFilter(allowlist, uri) && !applyFilter(blocklist, uri)
  },
}

module.exports = urlFilter
