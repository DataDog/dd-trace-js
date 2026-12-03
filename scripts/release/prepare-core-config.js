'use strict'

const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')

const prepareManifest = require('../../packages/dd-trace/src/config/prepare-core-manifest')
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
const { manifest, hostTransforms } = prepareManifest(source)

const manifestPath = resolve(directory, 'supported-configurations.prepared.json')
const prepared = JSON.stringify(manifest)
const compiled = request(resolver, {
  operation: 'compile',
  manifest: { kind: 'json', value: prepared },
  host_transforms: hostTransforms,
})
if (compiled.status !== 'schema') {
  throw new Error('The core did not return a compiled schema')
}
const { defaults, hostDefaults } = compileDefaults()
if (major < 7) writeFileSync(sourcePath, JSON.stringify(source, null, 2) + '\n')
writeFileSync(manifestPath, prepared)
writeFileSync(resolve(directory, 'core-config-transforms.json'), JSON.stringify({
  bindings: hostTransforms,
  catalog: compiled.catalog,
  defaults,
  hostDefaults,
}))

function compileDefaults () {
  let snapshot = request(resolver, {
    operation: 'resolve',
    inputs: {},
  })
  const hostDefaults = Object.create(null)
  if (snapshot.status === 'pending') {
    const outcomes = snapshot.requests.map(({ key, value }) => {
      hostDefaults[key] = value
      return { status: 'reject' }
    })
    snapshot = request(resolver, { operation: 'resume', outcomes })
  }
  if (snapshot.status !== 'complete') {
    throw new Error('Unfinished startup default resolution')
  }
  const defaults = Object.create(null)
  for (const { name, resolved } of snapshot.settings) {
    if (!Object.hasOwn(hostDefaults, name)) {
      const value = resolved?.value
      defaults[name] = value?.kind === 'number' && Object.is(value.value, -0)
        ? { kind: 'number', value: '-0' }
        : value ?? null
    }
  }
  return { defaults, hostDefaults }
}
