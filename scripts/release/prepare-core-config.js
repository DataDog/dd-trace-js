'use strict'

const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')

const prepareManifest = require('../../packages/dd-trace/src/config/prepare-core-manifest')
const { request } = require('../../packages/dd-trace/src/config/startup')
const WasmConfigResolver = require('../../packages/dd-trace/src/config/wasm-resolver')
const { DD_MAJOR } = require('../../version')

const directory = resolve(__dirname, '../../packages/dd-trace/src/config')
const resolver = new WasmConfigResolver()
const source = JSON.parse(readFileSync(resolve(directory, 'supported-configurations.json'), 'utf8'))
const { manifest, hostTransforms } = prepareManifest(source, DD_MAJOR)

const manifestPath = resolve(directory, 'supported-configurations.prepared.json')
writeFileSync(manifestPath, JSON.stringify(manifest))
const compiled = request(resolver, {
  operation: 'compile',
  manifest: { kind: 'path', value: manifestPath },
  host_transforms: hostTransforms,
})
if (compiled.status !== 'schema') {
  throw new Error('The core did not return a compiled schema')
}
const { defaults, hostDefaults } = compileDefaults()
writeFileSync(resolve(directory, 'core-config-transforms.json'), JSON.stringify({
  major: DD_MAJOR,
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
