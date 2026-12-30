import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import Module from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = Module.createRequire(import.meta.url)
const compile = Module.prototype._compile
const moduleRequire = Module.prototype.require
const extensions = { ...Module._extensions }
const expectPlugin = process.env.EXPECT_ORCHESTRION_PLUGIN === 'true'
const loadMode = process.env.LOAD_MODE

const tracer = require('dd-trace').init({ startupLogs: false })
tracer.init()
// Opting in after the tracer loaded must not add the plugin next to require-in-the-middle.
if (process.env.LATE_REGISTER === 'true') {
  require('dd-trace/bun/register')
  // The warning prints on a later tick, and this fixture exits synchronously.
  await new Promise(resolve => setImmediate(resolve))
}
const ddRoot = dirname(require.resolve('dd-trace'))
const loader = require.resolve(`${ddRoot}/packages/datadog-instrumentations/src/helpers/bun/loader.js`)
assert.strictEqual(Boolean(require.cache[loader]), expectPlugin)
// Bun never calls `_compile`, so the tracer leaves it alone on every Bun release.
assert.strictEqual(Module.prototype._compile, compile)
// The plugin replaces require-in-the-middle.
assert.strictEqual(Module.prototype.require === moduleRequire, expectPlugin)
assert.deepStrictEqual({ ...Module._extensions }, extensions)

if (expectPlugin) await checkFormats()

// eslint-disable-next-line no-console
console.log('ok')
process.exit(0)

async function checkFormats () {
  const ddRequire = Module.createRequire(`${ddRoot}/index.js`)
  const { tracingChannel } = ddRequire('dc-polyfill')
  let starts = 0
  const subscriber = { start () { starts++ } }
  tracingChannel('orchestrion:ai:getTracer').subscribe(subscriber)
  tracingChannel('orchestrion:@langchain/core:Embeddings_embedQuery').subscribe(subscriber)

  for (const [label, type, extension, esm] of [
    ['cjs', 'module', 'cjs', false],
    ['mjs', 'commonjs', 'mjs', true],
    ['typed-cjs', 'commonjs', 'js', false],
    ['typed-esm', 'module', 'js', true],
    ['untyped-cjs', undefined, 'js', false],
    ['untyped-esm', undefined, 'js', true],
    ['cjs-in-module', 'module', 'js', false],
    ['esm-in-commonjs', 'commonjs', 'js', true],
  ]) {
    // AI SDK has .js and .mjs targets; use the LangChain descriptor for .cjs.
    const cjs = extension === 'cjs'
    const name = cjs ? '@langchain/core' : 'ai'
    const root = resolve(label, 'node_modules', name)
    const path = `${root}/dist/${cjs ? 'embeddings' : 'index'}.${extension}`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${root}/package.json`, JSON.stringify({ name, version: cjs ? '1.0.0' : '6.0.0', type }))
    const fn = cjs
      ? 'class Embeddings { async embedQuery () { return "tracer" } }\n' +
        'async function getTracer () { return new Embeddings().embedQuery() }'
      // The ai shimmer hook wraps the returned tracer.
      : 'function getTracer () { return { name: "tracer", startActiveSpan () {} } }'
    writeFileSync(path, esm
      ? `${fn}\nexport default getTracer; export { getTracer };`
      : `${fn}\nmodule.exports = getTracer; module.exports.getTracer = getTracer;`)

    const first = loadMode === 'require' ? require(path) : await import(pathToFileURL(path).href)
    assert.strictEqual(typeof first, loadMode === 'require' && !esm ? 'function' : 'object', label)

    const loaded = require(path)
    const namespace = await import(pathToFileURL(path).href)
    assert.strictEqual(typeof loaded, esm ? 'object' : 'function', label)
    assert.strictEqual(namespace.default, esm ? loaded.default : loaded, label)
    assert.strictEqual(namespace.getTracer, loaded.getTracer, label)
    const before = starts
    assert.strictEqual(getName(await loaded.getTracer()), 'tracer', label)
    assert.strictEqual(getName(await namespace.default()), 'tracer', label)
    assert.strictEqual(starts - before, 2, label)
  }

  // A subsequent onLoad sees only files for which the tracer declined to return source.
  const fallthroughs = []
  globalThis.Bun.plugin({
    name: 'fallthrough-observer',
    setup ({ onLoad }) {
      onLoad({ filter: /[/\\]fallthrough[/\\].+\.[cm]?js$/ }, ({ path }) => {
        fallthroughs.push(path)
      })
    },
  })

  // An explicit .mjs target gets a facade even when it only has side effects.
  const sideEffect = resolve('fallthrough/node_modules/graphql/execution/execute.mjs')
  mkdirSync(dirname(sideEffect), { recursive: true })
  writeFileSync(sideEffect, 'globalThis.bunOrchestrionProbe++')
  globalThis.bunOrchestrionProbe = 0
  const url = pathToFileURL(sideEffect).href
  const first = loadMode === 'require' ? require(sideEffect) : await import(url)
  const second = loadMode === 'require' ? await import(url) : require(sideEffect)
  assert.deepStrictEqual(Object.keys(first), [])
  assert.deepStrictEqual(Object.keys(second), [])
  assert.strictEqual(globalThis.bunOrchestrionProbe, 1)
  assert.deepStrictEqual(fallthroughs, [])
  delete globalThis.bunOrchestrionProbe

  for (const [file, source] of [
    ['unrelated/index.cjs', 'module.exports = 42'],
    // This target has no package version, so rewrite() will return the source unchanged.
    ['@supabase/postgrest-js/dist/index.mjs', 'export function getTracer () { return "tracer" }'],
    // Bun accepts this sloppy script, but it cannot be parsed as an ES module.
    ['graphql/execution/execute.js', 'with ({ marker: 42 }) { globalThis.bunOrchestrionProbe = marker }'],
  ]) {
    const path = resolve('fallthrough/node_modules', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
    const before = fallthroughs.length
    const value = loadMode === 'require' ? require(path) : await import(pathToFileURL(path).href)
    assert.strictEqual(fallthroughs.length, before + 1, file)
    if (file.endsWith('.cjs')) {
      assert.strictEqual(loadMode === 'require' ? value : value.default, 42)
    } else if (file.startsWith('@supabase/')) {
      assert.strictEqual(value.getTracer(), 'tracer')
    } else {
      assert.strictEqual(globalThis.bunOrchestrionProbe, 42, file)
      delete globalThis.bunOrchestrionProbe
    }
  }
}

/**
 * @param {string | { name: string }} value
 */
function getName (value) {
  return typeof value === 'string' ? value : value.name
}
