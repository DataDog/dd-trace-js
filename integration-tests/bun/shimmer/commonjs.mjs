import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import Module from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = Module.createRequire(import.meta.url)
const tracerRequire = Module.createRequire(require.resolve('dd-trace'))
const { channel } = tracerRequire('dc-polyfill')
const loadMode = process.env.LOAD_MODE
const requireFirst = loadMode === 'require'
const staticImport = loadMode === 'static-import'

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
await assert.rejects(
  requireFirst
    ? async () => require(throws)
    : staticImport
      ? import(writeImporter(throws, 'throws'))
      : import(pathToFileURL(throws).href),
  {
    code: 'ORIGINAL',
    message: 'original',
  }
)
// A module that throws is not handed to any hook.
assert.strictEqual(dispatches, beforeThrows)

if (staticImport) {
  await checkStaticNamedExport()
}

// eslint-disable-next-line no-console
console.log('ok')

/**
 * @param {keyof typeof cases} name
 */
function getPath (name) {
  const root = resolve(`commonjs-${loadMode}`, name, 'node_modules', 'body-parser')
  mkdirSync(`${root}/lib`, { recursive: true })
  writeFileSync(`${root}/package.json`, JSON.stringify({ name: 'body-parser', version: '2.0.0' }))
  writeFileSync(`${root}/lib/read.js`, cases[name].join('\n'))
  return `${root}/lib/read.js`
}

/**
 * @param {string} targetPath
 * @param {string} name
 * @param {string[]} [named]
 */
function writeImporter (targetPath, name, named = []) {
  const importer = resolve(`commonjs-${loadMode}`, `${name}-importer.mjs`)
  const specifier = JSON.stringify(pathToFileURL(targetPath).href)
  const namedClause = named.length ? `, { ${named.join(', ')} }` : ''
  const namedExports = named.length ? `export { ${named.join(', ')} }\n` : ''
  writeFileSync(importer, `import def${namedClause} from ${specifier}\nexport default def\n${namedExports}`)
  return pathToFileURL(importer).href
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
  } else if (staticImport) {
    const named = name === 'alias' ? ['aliased'] : []
    namespace = await import(writeImporter(path, name, named))
    exports = require(path)
    if (name === 'alias') assert.strictEqual(namespace.aliased, true)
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

/**
 * Verify that a static named import receives a function wrapped in place on `exports` by a hook.
 */
async function checkStaticNamedExport () {
  const root = resolve(`commonjs-${loadMode}`, 'named-export', 'node_modules', 'pino-pretty')
  mkdirSync(`${root}/lib`, { recursive: true })
  writeFileSync(`${root}/package.json`, JSON.stringify({ name: 'pino-pretty', version: '10.0.0' }))
  const target = `${root}/lib/utils.js`
  writeFileSync(target, 'exports.prettifyObject = function prettifyObject (input) { return input.input }\n')

  const pinoLog = channel('apm:pino:log')
  let sawLog = false
  const subscriber = {
    publish (message) {
      sawLog = true
      message.message = `wrapped:${message.message}`
    },
  }
  pinoLog.subscribe(subscriber.publish)
  try {
    const before = dispatches
    const { prettifyObject } = await import(writeImporter(target, 'named-export', ['prettifyObject']))
    const required = require(target)
    assert.strictEqual(prettifyObject, required.prettifyObject)
    assert.strictEqual(prettifyObject({ input: 'hello' }), 'wrapped:hello')
    assert.strictEqual(sawLog, true)
    assert.strictEqual(dispatches, before)
  } finally {
    pinoLog.unsubscribe(subscriber.publish)
  }
}
