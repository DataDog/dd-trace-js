'use strict'

const log = require('../../../../dd-trace/src/log')
const { registeredBuiltinNames } = require('../register')
const { bundlerLoadChannel } = require('./commonjs')

/**
 * Patch shared builtin objects before their ESM namespaces are first loaded.
 * Bun does not refresh named exports on namespaces that already exist.
 */
function instrument () {
  const bunProcess = /** @type {typeof process & { getBuiltinModule(name: string): unknown }} */ (process)
  for (const name of registeredBuiltinNames) {
    let exports
    try {
      // Bypass Bun plugins and exclude Bun's bare-only builtins, such as ws and undici.
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Only called on supported Bun versions.
      exports = bunProcess.getBuiltinModule(`node:${name}`)
    } catch {
      continue
    }
    if (exports === undefined) continue

    // Builtin hooks match their version ranges against the Node.js version, as require-in-the-middle does.
    const payload = { package: name, path: name, version: process.version, module: exports }
    bundlerLoadChannel.publish(payload)
    if (payload.module !== exports) {
      log.debug('Could not replace the exports of the Bun builtin %s', name)
    }
  }
}

module.exports = { instrument }
