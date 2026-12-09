'use strict'

const { dirname, resolve } = require('path')
const { readFileSync } = require('fs')
const { readFile } = require('fs/promises')
const { fileURLToPath } = require('node:url')
const { SourceMapConsumer } = require('../../../../../vendor/dist/source-map')

// Distinct references can resolve to the same literal path and have different decoded fallbacks.
const cache = new Map()
let cacheTimer = null
let cacheTime = null

const self = module.exports = {
  decodePath,

  async loadSourceMap (url, sourceMapURL) {
    if (sourceMapURL.startsWith('data:')) {
      return loadInlineSourceMap(sourceMapURL)
    }
    // The pathname of a file URL isn't a file path: it keeps percent-encoding, and on Windows it starts with `/C:/`
    const dir = dirname(fileURLToPath(url))
    const path = resolve(dir, sourceMapURL)
    if (cache.has(path)) {
      return cache.get(path)
    }
    // Key the fallback by reference, not literal path: `a%2Fb/../x.map` and `x.map` resolve to the same literal
    // path but decode to different files.
    const fallbackKey = `${dir}\0${sourceMapURL}`
    if (cache.has(fallbackKey)) {
      return cache.get(fallbackKey)
    }
    let data
    try {
      data = await readFile(path, 'utf8')
    } catch (error) {
      const fallback = getSourceMapFallbackPath(dir, sourceMapURL, path, error)
      const map = cache.has(fallback)
        ? cache.get(fallback)
        : cacheIt(fallback, JSON.parse(await readFile(fallback, 'utf8')))
      cache.set(fallbackKey, map)
      return map
    }
    return cacheIt(path, JSON.parse(data))
  },

  loadSourceMapSync (url, sourceMapURL) {
    if (sourceMapURL.startsWith('data:')) {
      return loadInlineSourceMap(sourceMapURL)
    }
    const dir = dirname(fileURLToPath(url))
    const path = resolve(dir, sourceMapURL)
    if (cache.has(path)) {
      return cache.get(path)
    }
    const fallbackKey = `${dir}\0${sourceMapURL}`
    if (cache.has(fallbackKey)) {
      return cache.get(fallbackKey)
    }
    let data
    try {
      data = readFileSync(path, 'utf8')
    } catch (error) {
      const fallback = getSourceMapFallbackPath(dir, sourceMapURL, path, error)
      const map = cache.has(fallback)
        ? cache.get(fallback)
        : cacheIt(fallback, JSON.parse(readFileSync(fallback, 'utf8')))
      cache.set(fallbackKey, map)
      return map
    }
    return cacheIt(path, JSON.parse(data))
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
 * @param {string} dir - The directory containing the script
 * @param {string} sourceMapURL - The original source map reference
 * @param {string} path - The resolved literal path
 * @param {Error & { code?: string }} error - The error from reading the literal path
 */
function getSourceMapFallbackPath (dir, sourceMapURL, path, error) {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'ENAMETOOLONG') {
    throw error
  }
  // Compilers percent-encode some characters in the source map URL, such as spaces, but leave others, such as `#`, as
  // is. Parsing it as a URL would cut the file name short at such a character, so decode it as a path instead.
  const decoded = decodePath(sourceMapURL)
  if (decoded === sourceMapURL) {
    throw error
  }
  const fallback = resolve(dir, decoded)
  if (fallback === path) {
    throw error
  }
  return fallback
}

/**
 * Decode the percent-encoding in a path or URL, keeping it as is when a `%` doesn't start an escape sequence.
 *
 * @param {string} path - The path or URL to decode
 */
function decodePath (path) {
  try {
    return decodeURIComponent(path)
  } catch {
    // A `%` that doesn't start an escape sequence is part of the file name
    return path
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
