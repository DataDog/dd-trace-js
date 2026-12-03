'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')

const applyConfigOverrides = require('../../../../scripts/release/apply-config-overrides')
const { request } = require('../../src/config/startup')
const WasmConfigResolver = require('../../src/config/wasm-resolver')

const sourcePath = require.resolve('../../src/config/supported-configurations.json')

function prepare (major) {
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
  applyConfigOverrides(source.supportedConfigurations, major)
  return source
}

function compile (resolver, source) {
  return request(resolver, {
    operation: 'load_tracer_manifest',
    manifest: { kind: 'json', value: JSON.stringify(source) },
  })
}

describe('prepare the libdatadog configuration manifest', () => {
  it('applies the major-specific defaults and names before compiling', () => {
    const v5 = prepare(5).supportedConfigurations
    const v6 = prepare(6).supportedConfigurations
    const v7 = prepare(7).supportedConfigurations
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
    const { version, supportedConfigurations } = prepare(6)
    const [rule] = supportedConfigurations.DD_IAST_REQUEST_SAMPLING
    const resolver = new WasmConfigResolver()
    const source = { version, supportedConfigurations: { DD_IAST_REQUEST_SAMPLING: [rule] } }
    const { catalog } = compile(resolver, source)
    assert.strictEqual(catalog.settings.DD_IAST_REQUEST_SAMPLING.transform, undefined)
    const defaults = () => request(resolver, { operation: 'resolve', inputs: {} }).settings[0].resolved
    assert.deepStrictEqual(defaults().value, { kind: 'number', value: 30 })
    rule.default = '101'
    compile(resolver, source)
    assert.strictEqual(defaults(), null)
  })

  it('binds each host transformer with its input type', () => {
    const resolver = new WasmConfigResolver()
    const { catalog } = compile(resolver, prepare(6))
    assert.strictEqual(catalog.settings.DD_SPAN_SAMPLING_RULES_FILE.transform, 'readFilePath')
    const pending = request(resolver, {
      operation: 'resolve_startup',
      environment: { DD_SPAN_SAMPLING_RULES_FILE: 'rules.json', DD_TRACE_SAMPLE_RATE: '0.5' },
      skip_defaults: true,
    })
    assert.deepStrictEqual(pending.requests.map(({ key, value }) => ({ key, value })), [
      { key: 'DD_SPAN_SAMPLING_RULES_FILE', value: { kind: 'string', value: 'rules.json' } },
    ])
  })

  it('rejects JavaScript regexp syntax that the core cannot evaluate', () => {
    const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
    const allowed = '(?=prod)[a-z]+'
    source.supportedConfigurations.DD_ENV[0].allowed = allowed
    const resolver = new WasmConfigResolver()
    assert.throws(() => compile(resolver, source), /could not compile allowed regexp for DD_ENV/)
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
      ...['startup.js', 'supported-configurations.json', 'wasm-resolver.js']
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
      const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
      source.supportedConfigurations.DD_TRACE_FLUSH_INTERVAL[0].default = '-0'
      writeFileSync(packagedManifestPath, JSON.stringify(source))
      const withoutAddon = runPrepack()
      assert.strictEqual(withoutAddon.status, 0, withoutAddon.stderr)

      const packagePath = join(fixture, 'package.json')
      const release = JSON.parse(readFileSync(packagePath, 'utf8'))
      release.version = '5.126.0'
      writeFileSync(packagePath, JSON.stringify(release))
      writeFileSync(packagedManifestPath, JSON.stringify(source))
      const legacy = runPrepack()
      assert.strictEqual(legacy.status, 0, legacy.stderr)
      const legacySource = JSON.parse(readFileSync(packagedManifestPath, 'utf8'))
      assert.strictEqual(legacySource.supportedConfigurations.DD_TRACE_STARTUP_LOGS[0].default, 'false')
      assert.ok(legacySource.supportedConfigurations.DD_PROFILING_EXPERIMENTAL_CPU_ENABLED)

      const loader = require.resolve('../helpers/load-as-bundled')
      const project = (bundled) => spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict')
        const path = require('node:path').resolve('${configDirectory}/startup.js')
        const { loadAsBundled } = require(${JSON.stringify(loader)})
        const { projectEnvironment, resolveStartup, decodeValue } = ${bundled} ? loadAsBundled(path) : require(path)
        assert.deepStrictEqual(projectEnvironment({ DD_PROFILING_EXPERIMENTAL_CPU_ENABLED: 'true' }, true), {
          DD_PROFILING_CPU_ENABLED: 'true',
        })
        const snapshot = resolveStartup(undefined, (_, value) => value)
        const { resolved } = snapshot.settings.find(({ name }) => name === 'DD_TRACE_FLUSH_INTERVAL')
        assert.strictEqual(decodeValue(resolved.value, snapshot.hostValues), -0)
      `], { cwd: fixture, encoding: 'utf8' })
      const fileBacked = project(false)
      assert.strictEqual(fileBacked.status, 0, fileBacked.stderr)

      const inline = project(true)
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
