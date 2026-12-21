import assert from 'node:assert/strict'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const tracerRequire = createRequire(require.resolve('dd-trace'))
const scenario = process.argv[2]
let attempts = 0

function fail () {
  attempts++
  throw new Error('instrumentation failure')
}

/**
 * @param {string} name
 * @param {string} version
 * @param {string} file
 * @param {string} source
 */
function fixture (name, version, file, source) {
  const root = resolve(scenario, 'node_modules', name)
  const path = resolve(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${root}/package.json`, JSON.stringify({ name, version }))
  writeFileSync(path, source)
  return path
}

switch (scenario) {
  case 'prisma': {
    const { channel } = tracerRequire('dc-polyfill')
    let clients = 0
    channel('apm:prisma:helper:init').subscribe(() => { clients++ })
    for (const [name, version, expected] of [
      ['app', '6.19.0', 0],
      [`prisma-client-${'a'.repeat(64)}`, '6.0.0', 0],
      [`prisma-client-${'b'.repeat(64)}`, '6.1.0', 1],
    ]) {
      const root = resolve(scenario, name)
      mkdirSync(`${root}/runtime`, { recursive: true })
      writeFileSync(`${root}/package.json`, JSON.stringify({ name, version }))
      writeFileSync(`${root}/index.js`, "module.exports = require('./runtime/library.js').getPrismaClient({})")
      writeFileSync(`${root}/runtime/library.js`, 'exports.getPrismaClient = () => class { _engine = {} }')
      const Client = require(root)
      const client = new Client()
      assert.strictEqual(clients, expected)
      assert.strictEqual(Boolean(client._engine.tracingHelper), expected === 1)
    }
    break
  }
  case 'directory': {
    const root = resolve('middleware-service/node_modules/hono')
    cpSync(resolve('node_modules/hono'), root, { recursive: true })
    const { channel } = tracerRequire('dc-polyfill')
    let routes = 0
    channel('apm:hono:request:route').subscribe(() => { routes++ })
    const { Hono } = await import(pathToFileURL(`${root}/dist/index.js`).href)
    const app = new Hono()
    app.get('/ok', context => context.text('ok'))
    const response = await app.request('/ok', {}, { incoming: {} })
    assert.strictEqual(await response.text(), 'ok')
    assert.strictEqual(routes, 1)
    break
  }
  case 'facade': {
    tracerRequire('./packages/datadog-instrumentations/src/helpers/bun/esm').createFacade = fail
    const path = fixture('hono', '4.8.1', 'dist/hono.js', 'export class Hono { fetch () { return 42 } }')
    const { Hono } = await import(pathToFileURL(path).href)
    assert.strictEqual(attempts, 1)
    assert.strictEqual(new Hono().fetch(), 42)
    break
  }
  case 'rewrite': {
    tracerRequire('./vendor/dist/@apm-js-collab/code-transformer').create = fail
    const path = fixture('graphql', '16.9.0', 'execution/execute.mjs', 'export function execute () { return 42 }')
    const { execute } = await import(pathToFileURL(path).href)
    assert.strictEqual(attempts, 1)
    assert.strictEqual(execute(), 42)
    break
  }
  case 'hook': {
    // The Hono hook reads the constructor while wrapping the package's exports.
    globalThis.failHook = fail
    const path = fixture('hono', '4.8.1', 'dist/cjs/hono.js',
      'module.exports = { get Hono () { return globalThis.failHook() }, value: 42 }')
    assert.strictEqual(require(path).value, 42)
    assert.strictEqual(attempts, 1)
    break
  }
  case 'application': {
    const error = new Error('application failure')
    globalThis.applicationError = error
    const source = 'module.exports = {}; throw globalThis.applicationError'
    const cjs = fixture('body-parser', '2.0.0', 'lib/read.js', source)
    const esm = fixture('hono', '4.8.1', 'dist/hono.js', 'export class Hono {}; throw globalThis.applicationError')
    assert.throws(() => require(cjs), cause => cause === error)
    await assert.rejects(import(pathToFileURL(esm).href), cause => cause === error)
    break
  }
  default:
    throw new Error(`Unknown scenario: ${scenario}`)
}

// eslint-disable-next-line no-console
console.log('ok')
