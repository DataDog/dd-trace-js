'use strict'

const request = require('../exporters/common/request')

const CACHE_TTL_MS = 60_000 // 1 minute

let cachedUrl = null
let cachedData = null
let cachedTimestamp = 0

module.exports = {
  fetchAgentInfo,
  clearCache, // For testing purposes only
}

/**
 * Fetches agent information from the /info endpoint
 * @param {URL} url - The agent URL
 * @param {Function} callback - Callback function with signature (err, agentInfo)
 * @param {{ deadline?: number, keepProcessAlive?: boolean, signal?: AbortSignal, path?: string, retry?: boolean,
 *   agent?: import('node:http').Agent }} [options]
 * Request finalization and routing options
 * @param {Function} [makeRequest] - Request implementation
 */
function fetchAgentInfo (url, callback, options = {}, makeRequest = request) {
  const urlKey = JSON.stringify([url.href, options.path ?? '/info'])

  if (cachedUrl !== null && cachedUrl !== urlKey) {
    // Different consumers may query different paths on the same Agent URL.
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

    let info
    try {
      info = JSON.parse(res)
    } catch (e) {
      return callback(e)
    }

    // A non-document response cannot establish that the Agent lacks a capability.
    if (info === null || typeof info !== 'object' || Array.isArray(info)) {
      return callback(new TypeError('Expected an object from Agent /info'))
    }

    cachedData = info
    cachedUrl = urlKey
    cachedTimestamp = Date.now()

    callback(null, cachedData)
  })
}

function clearCache () {
  cachedUrl = null
  cachedData = null
  cachedTimestamp = 0
}
