import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import Module from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = Module.createRequire(import.meta.url)
const tracerRequire = Module.createRequire(require.resolve('dd-trace'))
const { channel } = tracerRequire('dc-polyfill')
const requireFirst = process.env.LOAD_MODE === 'require'

// Each case is a body-parser copy whose lib/read.js the body-parser instrumentation wraps. The wrapper replaces
// the `next` argument, so `read()` returning another function shows that the hook ran on these exports.
const cases = {
  'early-return': [
    "'use strict'",
    'module.exports = function read (req, res, next) { return next }',
    'module.exports.strict = (function () { return this === undefined })()',
    'if (module.exports.strict) return',
    'module.exports.after = true',
  ],
  alias: [
    'exports = module.exports = function read (req, res, next) { return next }',
    'exports.aliased = true',
  ],
  shebang: [
    '#!/usr/bin/env node',
    "module.exports = function read (req, res, next) { return next }; module.exports.stack = new Error('line').stack",
  ],
  // UMD has no top-level export assignment.
  umd: [
    '(function (root, factory) {',
    "  if (typeof module === 'object' && module.exports) module.exports = factory()",
    '})(this, function () { return function read (req, res, next) { return next } })',
  ],
  throws: [
    'module.exports = function read (req, res, next) { return next }',
    "const error = new Error('original')",
    "error.code = 'ORIGINAL'",
    'throw error',
  ],
}

let dispatches = 0
const bundlerLoad = channel('dd-trace:bundler:load')
bundlerLoad.subscribe(({ path }) => {
  if (path === 'body-parser/lib/read.js') dispatches++
})

const earlyReturn = await load('early-return')
assert.strictEqual(earlyReturn.strict, true)
assert.ok(!('after' in earlyReturn))

const alias = await load('alias')
assert.strictEqual(alias.aliased, true)

const shebang = await load('shebang')
// The wrapper keeps the original line numbers.
assert.match(shebang.stack, /read\.js:2:/)

await load('umd')

const throws = getPath('throws')
const beforeThrows = dispatches
await assert.rejects(requireFirst ? async () => require(throws) : import(pathToFileURL(throws).href), {
  code: 'ORIGINAL',
  message: 'original',
})
// A module that throws is not handed to any hook.
assert.strictEqual(dispatches, beforeThrows)

// eslint-disable-next-line no-console
console.log('ok')

/**
 * @param {keyof typeof cases} name
 */
function getPath (name) {
  const root = resolve(`commonjs-${process.env.LOAD_MODE}`, name, 'node_modules', 'body-parser')
  mkdirSync(`${root}/lib`, { recursive: true })
  writeFileSync(`${root}/package.json`, JSON.stringify({ name: 'body-parser', version: '2.0.0' }))
  writeFileSync(`${root}/lib/read.js`, cases[name].join('\n'))
  return `${root}/lib/read.js`
}

/**
 * @param {keyof typeof cases} name
 */
async function load (name) {
  const path = getPath(name)
  const before = dispatches
  let namespace
  let exports
  if (requireFirst) {
    exports = require(path)
    namespace = await import(pathToFileURL(path).href)
  } else {
    namespace = await import(pathToFileURL(path).href)
    exports = require(path)
  }
  assert.strictEqual(namespace.default, exports, name)
  const next = () => {}
  assert.notStrictEqual(exports(undefined, undefined, next), next, `Expected the hook to wrap ${name}`)
  // Bun loads the file once, so the hook runs once whichever loads it first.
  assert.strictEqual(dispatches, before + 1, name)
  return exports
}
