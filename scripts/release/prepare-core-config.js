'use strict'

const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

const { request } = require('../../packages/dd-trace/src/config/startup')
const WasmConfigResolver = require('../../packages/dd-trace/src/config/wasm-resolver')

const directory = resolve(__dirname, '../../packages/dd-trace/src/config')
const resolver = new WasmConfigResolver()
const source = readFileSync(resolve(directory, 'supported-configurations.json'), 'utf8')
const compiled = request(resolver, {
  operation: 'load_tracer_manifest',
  manifest: { kind: 'json', value: source },
})
if (compiled.status !== 'schema') {
  throw new Error('The core did not return a compiled schema')
}
