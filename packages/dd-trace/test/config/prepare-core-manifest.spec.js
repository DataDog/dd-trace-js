'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')

const applyConfigOverrides = require('../../../../scripts/release/apply-config-overrides')
const prepareManifest = require('../../src/config/prepare-core-manifest')
const { request } = require('../../src/config/startup')
const WasmConfigResolver = require('../../src/config/wasm-resolver')

const sourcePath = require.resolve('../../src/config/supported-configurations.json')

function prepare (major) {
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
  applyConfigOverrides(source.supportedConfigurations, major)
  return prepareManifest(source)
}

describe('prepare the libdatadog configuration manifest', () => {
  it('applies the major-specific defaults and names before compiling', () => {
    const v5 = prepare(5).manifest.supportedConfigurations
    const v6 = prepare(6).manifest.supportedConfigurations
    const v7 = prepare(7).manifest.supportedConfigurations
    assert.strictEqual(v5.DD_TRACE_STARTUP_LOGS[0].default, 'false')
    assert.strictEqual(v6.DD_TRACE_ELECTRON_ENABLED[0].default, 'true')
    assert.strictEqual(v7.DD_TRACE_ELECTRON_ENABLED[0].default, 'false')
    assert.ok(v5.DD_IAST_SECURITY_CONTROLS_CONFIGURATION[0].configurationNames
      .includes('experimental.iast.securityControlsConfiguration'))
    assert.ok(!v6.DD_IAST_SECURITY_CONTROLS_CONFIGURATION[0].configurationNames
      ?.includes('experimental.iast.securityControlsConfiguration'))
  })

  it('can apply the legacy release overlay repeatedly', () => {
    const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
    applyConfigOverrides(source.supportedConfigurations, 5)
    const effective = structuredClone(source)
    applyConfigOverrides(source.supportedConfigurations, 5)
    assert.deepStrictEqual(source, effective)
    const [securityControls] = source.supportedConfigurations.DD_IAST_SECURITY_CONTROLS_CONFIGURATION
    assert.deepStrictEqual(securityControls.configurationNames, [
      'iast.securityControlsConfiguration',
      'experimental.iast.securityControlsConfiguration',
    ])
  })

  it('preserves regexp validation for the IAST sampling default', () => {
    const { manifest } = prepare(6)
    const [rule] = manifest.supportedConfigurations.DD_IAST_REQUEST_SAMPLING
    assert.strictEqual(rule.default, '30')
    assert.strictEqual(rule.transform, undefined)
    assert.deepStrictEqual(rule.allowed, { pattern: '100|[1-9]?\\d', validateDefault: true, syntax: 'ecma_script' })
  })

  it('binds each host transformer with its input type', () => {
    const { manifest, hostTransforms } = prepare(6)
    const [rule] = manifest.supportedConfigurations.DD_SPAN_SAMPLING_RULES_FILE
    const binding = hostTransforms.find(({ name }) => name === rule.transform)
    assert.strictEqual(binding.input, rule.type)
    assert.strictEqual(binding.output, 'host')
    assert.strictEqual(binding.name, 'readFilePath')
    assert.strictEqual(new Set(hostTransforms.map(({ slot }) => slot)).size, hostTransforms.length)
    assert.strictEqual(manifest.supportedConfigurations.DD_TRACE_SAMPLE_RATE[0].transform, 'sampleRate')
  })

  it('rejects JavaScript regexp syntax that the core cannot evaluate', () => {
    const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
    const allowed = '(?=prod)[a-z]+'
    source.supportedConfigurations.DD_ENV[0].allowed = allowed
    const { manifest, hostTransforms } = prepareManifest(source)
    const resolver = new WasmConfigResolver()
    assert.throws(() => request(resolver, {
      operation: 'compile',
      manifest: { kind: 'json', value: JSON.stringify(manifest) },
      host_transforms: hostTransforms,
    }), /could not compile allowed regexp for DD_ENV/)
  })

  it('prepares the packaged manifest without a local native binding', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'dd-trace-prepare-config-'))
    const root = resolve(__dirname, '../../../..')
    const script = 'scripts/release/prepare-core-config.js'
    const applyOverrides = 'scripts/release/apply-config-overrides.js'
    const configDirectory = 'packages/dd-trace/src/config'
    const files = [
      'package.json',
      script,
      applyOverrides,
      'scripts/release/config-overrides-v5.json',
      'scripts/release/config-overrides-v7.json',
      'version.js',
      ...['prepare-core-manifest.js', 'startup.js', 'supported-configurations.json',
        'wasm-resolver.js']
        .map(name => join(configDirectory, name)),
    ]
    try {
      for (const file of files) {
        const target = join(fixture, file)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(join(root, file), target)
      }

      const asset = join(configDirectory, 'config-core-wasm.json')
      const runPrepack = () => {
        const options = { cwd: fixture, encoding: 'utf8' }
        const overrides = spawnSync(process.execPath, [applyOverrides], options)
        assert.strictEqual(overrides.status, 0, overrides.stderr)
        return spawnSync(process.execPath, [script], options)
      }
      const missing = runPrepack()
      assert.strictEqual(missing.status, 1)
      assert.match(missing.stderr, /Cannot find module '\.\/config-core-wasm\.json'/)
      copyFileSync(join(root, asset), join(fixture, asset))
      const packagedManifestPath = join(fixture, configDirectory, 'supported-configurations.json')
      const source = JSON.parse(readFileSync(packagedManifestPath, 'utf8'))
      source.supportedConfigurations.DD_TRACE_FLUSH_INTERVAL[0].default = '-0'
      writeFileSync(packagedManifestPath, JSON.stringify(source))
      const withoutAddon = runPrepack()
      assert.strictEqual(withoutAddon.status, 0, withoutAddon.stderr)
      const metadata = JSON.parse(readFileSync(join(fixture, configDirectory, 'core-config-transforms.json'), 'utf8'))
      assert.deepStrictEqual(metadata.defaults.DD_TRACE_ENABLED, { kind: 'boolean', value: true })
      assert.deepStrictEqual(metadata.defaults.DD_TRACE_FLUSH_INTERVAL, { kind: 'number', value: '-0' })
      assert.strictEqual(Object.hasOwn(metadata, 'major'), false)
      const manifestPath = join(fixture, configDirectory, 'supported-configurations.prepared.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.strictEqual(manifest.version, '2')

      const packagePath = join(fixture, 'package.json')
      const release = JSON.parse(readFileSync(packagePath, 'utf8'))
      release.version = '5.126.0'
      writeFileSync(packagePath, JSON.stringify(release))
      const packagedManifestPath = join(fixture, configDirectory, 'supported-configurations.json')
      copyFileSync(sourcePath, packagedManifestPath)
      const legacy = runPrepack()
      assert.strictEqual(legacy.status, 0, legacy.stderr)
      const legacySource = JSON.parse(readFileSync(packagedManifestPath, 'utf8'))
      assert.strictEqual(legacySource.supportedConfigurations.DD_TRACE_STARTUP_LOGS[0].default, 'false')
      assert.ok(legacySource.supportedConfigurations.DD_PROFILING_EXPERIMENTAL_CPU_ENABLED)

      const project = () => spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict')
        const { projectEnvironment } = require('./${configDirectory}/startup')
        assert.deepStrictEqual(projectEnvironment({ DD_PROFILING_EXPERIMENTAL_CPU_ENABLED: 'true' }, true), {
          DD_PROFILING_CPU_ENABLED: 'true',
        })
      `], { cwd: fixture, encoding: 'utf8' })
      const fileBacked = project()
      assert.strictEqual(fileBacked.status, 0, fileBacked.stderr)

      rmSync(join(fixture, configDirectory, 'core-config-transforms.json'))
      const inline = project()
      assert.strictEqual(inline.status, 0, inline.stderr)

      writeFileSync(join(fixture, asset), JSON.stringify({ module: Buffer.from('invalid').toString('base64') }))
      const brokenWasm = runPrepack()
      assert.strictEqual(brokenWasm.status, 1)
      assert.match(brokenWasm.stderr, /WebAssembly\.Module/)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })
})
