'use strict'

const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')

const { request } = require('../../packages/dd-trace/src/config/startup')
const WasmConfigResolver = require('../../packages/dd-trace/src/config/wasm-resolver')
const { version } = require('../../package.json')

const applyMajorOverrides = require('./major-overrides')

const directory = resolve(__dirname, '../../packages/dd-trace/src/config')
const resolver = new WasmConfigResolver()
const major = Number(version.split('.', 1)[0])
const sourcePath = resolve(directory, 'supported-configurations.json')
const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
applyMajorOverrides(source, major)
const compiled = request(resolver, {
  operation: 'load_tracer_manifest',
  manifest: { kind: 'json', value: JSON.stringify(source) },
})
if (compiled.status !== 'schema') {
  throw new Error('The core did not return a compiled schema')
}
if (major < 7) writeFileSync(sourcePath, JSON.stringify(source, null, 2) + '\n')
