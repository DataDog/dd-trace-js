'use strict'

const assert = require('node:assert/strict')
const Module = require('node:module')
const { dirname, resolve, sep } = require('node:path')

/** @param {string} conversationPath */
module.exports = function stubHttpClient (conversationPath) {
  const clientPath = resolve(dirname(conversationPath), '../../../../Client.js')
  assert.equal(require.cache[clientPath], undefined, 'Stub the HTTP client before loading the SDK')
  const sdkPrefix = `${dirname(clientPath)}${sep}`
  const cached = new Set(Object.keys(require.cache))

  // Conversation eagerly imports the entire HTTP SDK. These WebSocket fixtures supply their own client.
  const stub = new Module(clientPath)
  stub.filename = clientPath
  stub.loaded = true
  stub.exports = {
    ElevenLabsClient: class {
      constructor () {
        assert.fail('WebSocket fixtures must not construct the HTTP client')
      }
    },
  }
  require.cache[clientPath] = stub

  return () => {
    // Conversation's cached exports also retain the stubbed client.
    for (const filename of Object.keys(require.cache)) {
      if (filename.startsWith(sdkPrefix) && !cached.has(filename)) delete require.cache[filename]
    }
  }
}
