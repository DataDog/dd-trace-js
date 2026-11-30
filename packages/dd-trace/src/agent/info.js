'use strict'

const request = require('../exporters/common/request')

const CACHE_TTL_MS = 60_000 // 1 minute

let cachedUrl = null
let cachedData = null
let cachedTimestamp = 0
let cachedLookup

module.exports = {
  fetchAgentInfo,
  clearCache, // For testing purposes only
}

/**
 * Fetches agent information from the /info endpoint
 * @param {URL} url - The agent URL
 * @param {Function} callback - Callback function with signature (err, agentInfo)
 * @param {{ deadline?: number, keepProcessAlive?: boolean, signal?: AbortSignal, path?: string, retry?: boolean,
 *   agent?: import('node:http').Agent, lookup?: import('node:net').LookupFunction,
 *   headers?: import('node:http').OutgoingHttpHeaders }} [options]
 * Request finalization and routing options
 * @param {Function} [makeRequest] - Request implementation
 */
function fetchAgentInfo (url, callback, options = {}, makeRequest = request) {
  const urlKey = JSON.stringify([url.href, options.path ?? '/info'])

  if (cachedUrl !== null && (cachedUrl !== urlKey || cachedLookup !== options.lookup)) {
    // A path or lookup can select a different receiver for the same Agent URL.
    clearCache()
  } else if (cachedData !== null && (Date.now() - cachedTimestamp) < CACHE_TTL_MS) {
    // Return cached result if still valid
    return process.nextTick(callback, null, cachedData)
  }

  options.path ??= '/info'
  options.url = url
  makeRequest('', options, (err, res) => {
    if (err) {
      return callback(err)
    }

    try {
      cachedData = JSON.parse(res)
    } catch (e) {
      return callback(e)
    }

    cachedUrl = urlKey
    cachedLookup = options.lookup
    cachedTimestamp = Date.now()

    callback(null, cachedData)
  })
}

function clearCache () {
  cachedUrl = null
  cachedData = null
  cachedTimestamp = 0
  cachedLookup = undefined
}
