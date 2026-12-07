'use strict'

const { dirname, resolve } = require('path')
const { readFileSync } = require('fs')
const { readFile } = require('fs/promises')
const { fileURLToPath } = require('node:url')
const { SourceMapConsumer } = require('../../../../../vendor/dist/source-map')

const cache = new Map()
let cacheTimer = null
let cacheTime = null

const self = module.exports = {
  async loadSourceMap (url, sourceMapURL) {
    if (sourceMapURL.startsWith('data:')) return loadInlineSourceMap(sourceMapURL)
    const path = getSourceMapPath(url, sourceMapURL)
    if (cache.has(path)) return cache.get(path)
    return cacheIt(path, JSON.parse(await readFile(path, 'utf8')))
  },

  loadSourceMapSync (url, sourceMapURL) {
    if (sourceMapURL.startsWith('data:')) return loadInlineSourceMap(sourceMapURL)
    const path = getSourceMapPath(url, sourceMapURL)
    if (cache.has(path)) return cache.get(path)
    return cacheIt(path, JSON.parse(readFileSync(path, 'utf8')))
  },

  async getGeneratedPosition (url, source, line, sourceMapURL) {
    return SourceMapConsumer.with(
      await self.loadSourceMap(url, sourceMapURL),
      null,
      (consumer) => consumer.generatedPositionFor({ source, line, column: 0 })
    )
  },

  async getOriginalPosition (url, line, column, sourceMapURL) {
    return SourceMapConsumer.with(
      await self.loadSourceMap(url, sourceMapURL),
      null,
      (consumer) => consumer.originalPositionFor({ line, column })
    )
  },
}

/**
 * @param {string} url - The file URL of the script
 * @param {string} sourceMapURL - The URL of the script's source map, relative to the script, or an absolute path
 */
function getSourceMapPath (url, sourceMapURL) {
  // The pathname of a file URL isn't a file path: it keeps percent-encoding, and on Windows it starts with `/C:/`
  return resolve(dirname(fileURLToPath(url)), decodeSourceMapURL(sourceMapURL))
}

/**
 * Compilers percent-encode some characters in the source map URL, such as spaces, but leave others, such as `#`, as
 * is. Parsing it as a URL would cut the file name short at such a character, so decode it as a path instead.
 *
 * @param {string} sourceMapURL - The URL of the script's source map
 */
function decodeSourceMapURL (sourceMapURL) {
  try {
    return decodeURIComponent(sourceMapURL)
  } catch {
    // A `%` that doesn't start an escape sequence is part of the file name
    return sourceMapURL
  }
}

function cacheIt (key, value) {
  cacheTime = Date.now()
  setCacheTTL()
  cache.set(key, value)
  return value
}

function setCacheTTL () {
  if (cacheTimer !== null) return

  cacheTimer = setTimeout(function () {
    cacheTimer = null
    if (Date.now() - cacheTime < 2500) {
      // If the last cache entry was added recently, keep the cache alive
      setCacheTTL()
    } else {
      // Optimize for app boot, where a lot of reads might happen
      // Clear cache a few seconds after it was last used
      cache.clear()
    }
  }, 5000).unref?.()
}

function loadInlineSourceMap (data) {
  data = data.slice(data.indexOf('base64,') + 7)
  return JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
}
