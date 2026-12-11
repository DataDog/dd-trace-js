'use strict'

const { pathToFileURL } = require('node:url')

const { major } = require('semver')

/**
 * @param {string} versionKey
 * @param {string} version
 */
function loadHono (versionKey, version) {
  const fixture = require(`../../../../../versions/hono@${versionKey}`)
  if (major(version) < 5) {
    return fixture.get()
  }

  // Hono 5's imports of its internal modules need to pass through the ESM loader.
  require('../../../../../register')
  return import(pathToFileURL(fixture.getPath()).href)
}

module.exports = loadHono
