'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const directory = resolve(__dirname, '../../src/config')
const addon = join(directory, 'config-core.node')

function exerciseConfig () {
  const assert = require('node:assert/strict')
  const { writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  const Module = require('node:module')

  const directory = process.argv[1]
  const load = Module._load
  Module._load = function (name, parent, isMain) {
    if (parent?.filename.startsWith(directory) && name === '@datadog/libdatadog-extras') {
      assert.fail('The direct configuration path loaded libdatadog-extras')
    }
    return load(name, parent, isMain)
  }
  const wasm = process.argv[2] === 'wasm'
  const Resolver = wasm
    ? require(join(directory, 'wasm-resolver'))
    : require(join(directory, 'config-core.node')).JsConfigResolver
  const request = Resolver.prototype.request
  const handle = new Resolver()
  if (!wasm) {
    assert.throws(() => handle.request('not a buffer'))
    assert.throws(() => handle.request(Buffer.from(new SharedArrayBuffer(16))), /unshared request Buffer/)
    assert.throws(() => Reflect.apply(request, {}, [Buffer.from('{}')]))
  }
  assert.strictEqual(JSON.parse(handle.request(Buffer.from('{'))).status, 'error')

  const fixedParsing = JSON.parse(handle.request(Buffer.from(JSON.stringify({
    version: 1,
    operation: 'resolve_once',
    policy: { numbers: 'native' },
    manifest: {
      kind: 'json',
      value: JSON.stringify({
        version: '2',
        supportedConfigurations: {
          DD_TEST_INTEGER: [{ type: 'int' }],
          DD_TEST_LIST: [{ type: 'array', parse: { preserveEmptyItems: true } }],
          OTEL_TEST_HEADERS: [{ type: 'map', parse: { mapSyntax: 'colon' } }],
        },
      }),
    },
    inputs: {
      layers: [{
        origin: 'env_var',
        entries: [
          { name: 'DD_TEST_INTEGER', value: '0x10' },
          { name: 'DD_TEST_LIST', value: 'first,,last' },
          { name: 'OTEL_TEST_HEADERS', value: 'key=some%20value' },
        ],
      }],
    },
  }))))
  assert.strictEqual(fixedParsing.status, 'complete')
  const values = Object.fromEntries(fixedParsing.settings.map(({ name, resolved }) => [name, resolved?.value.value]))
  assert.strictEqual(values.DD_TEST_INTEGER, 16)
  assert.deepStrictEqual(values.DD_TEST_LIST.map(({ value }) => value), ['first', 'last'])
  assert.deepStrictEqual(values.OTEL_TEST_HEADERS, { key: 'some value' })

  const calls = []
  Resolver.prototype.request = function (body) {
    const output = request.call(this, body)
    const { operation, manifest, lookup, stable_config: stableInput } = JSON.parse(body)
    const { status, names, entries, stable_config: stableOutput, telemetry } = JSON.parse(output)
    assert.strictEqual(stableInput, undefined)
    assert.strictEqual(stableOutput, undefined)
    calls.push({ operation, status, manifest, lookup, names, entries, telemetry, resolver: this })
    return output
  }

  let sawDeprecation = false
  const emitWarning = process.emitWarning
  process.emitWarning = function (warning, ...args) {
    if (String(warning).includes('DD_APPSEC_COLLECT_ALL_HEADERS')) {
      sawDeprecation = true
      writeFileSync(process.env.DD_TEST_FLEET_CONFIG_PATH, 'apm_configuration_default:\n  DD_TRACE_SAMPLE_RATE: 0.1\n')
      const { getValueFromEnvSources } = require(join(directory, 'helper'))
      assert.strictEqual(getValueFromEnvSources('DD_TRACE_SAMPLE_RATE'), 0.8)
      return
    }
    return emitWarning.call(this, warning, ...args)
  }
  const getConfig = require(directory)
  const config = getConfig({ service: 'code-service', flushInterval: 'invalid' })
  assert.strictEqual(config.service, 'code-service')
  assert.strictEqual(config.getOrigin('service'), 'code')
  assert.strictEqual(config.getOrigin('flushInterval'), 'default')
  assert.strictEqual(sawDeprecation, true)
  assert.strictEqual(config.env, 'environment')
  assert.strictEqual(config.getOrigin('env'), 'env_var')
  assert.strictEqual(config.sampleRate, 0.8)
  assert.deepStrictEqual(config.testOptimization.DD_CODE_COVERAGE_FLAGS, ['type:unit-tests', 'jvm-21'])
  assert.strictEqual(config.getOrigin('sampleRate'), 'fleet_stable_config')
  assert.strictEqual(config.logLevel, 'warn')
  assert.strictEqual(config.appsec.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML, 'host template')
  assert.strictEqual(getConfig(), config)

  const stable = calls.filter(({ operation }) => operation === 'read_stable_config')
  assert.strictEqual(stable.length, 1)
  assert.strictEqual(stable[0].status, 'stable_config_ready')
  assert.ok(stable[0].names.includes('DD_VERSION'))
  assert.ok(stable[0].names.includes('DD_TRACE_SAMPLE_RATE'))
  assert.strictEqual(stable[0].entries, undefined)
  assert.strictEqual(new Set(calls.map(call => call.resolver)).size, 1)
  assert.strictEqual(calls.filter(({ operation, lookup }) => operation === 'resolve_startup' && !lookup).length, 1)
  assert.deepStrictEqual(calls.flatMap(({ manifest }) => manifest ? [manifest] : []), [{
    kind: 'path',
    value: join(directory, 'supported-configurations.json'),
  }])
  assert.ok(calls.some(({ status }) => status === 'pending'))
  assert.ok(calls.some(({ operation }) => operation === 'resume'))
  assert.ok(calls.some(({ operation, status }) => operation === 'continue_startup' && status === 'complete'))
  const serviceRecords = calls.flatMap(({ telemetry }) => telemetry ?? []).filter(record =>
    record.name === 'DD_SERVICE' && record.origin === 'code' && record.value === 'code-service')
  assert.strictEqual(serviceRecords.length, 1)
  const records = calls.flatMap(({ telemetry }) => telemetry ?? [])
  assert.ok(records.some(record => record.name === 'DD_VERSION' && record.config_id === 'local-policy'))
  assert.ok(records.some(record => record.name === 'DD_TRACE_SAMPLE_RATE' && record.config_id === 'fleet-policy'))
}

function exerciseProgrammaticOptions () {
  const assert = require('node:assert/strict')
  const { join } = require('node:path')

  const directory = process.argv[1]
  const Resolver = process.argv[2] === 'wasm'
    ? require(join(directory, 'wasm-resolver'))
    : require(join(directory, 'config-core.node')).JsConfigResolver
  const request = Resolver.prototype.request
  const invalidName = process.argv[3] === 'invalid' ? '\uD800' : undefined
  let completed = false
  let rejected = false
  let portableBatches = 0
  const transported = {}
  Resolver.prototype.request = function (body) {
    const output = request.call(this, body)
    const { operation, options } = JSON.parse(body)
    if (operation === 'continue_startup') {
      for (const { name, value } of options ?? []) transported[name] = value
      if (options?.some(({ name }) => ['service', 'sampleRate', 'logInjection'].includes(name))) {
        portableBatches++
      }
      const { status, sources, telemetry } = JSON.parse(output)
      assert.ok(!sources?.some(source => source.name === 'DD_API_KEY'))
      assert.ok(!telemetry?.some(record => record.name === 'DD_API_KEY'))
      completed ||= status === 'complete'
      rejected ||= status === 'error' && options?.[0]?.name === invalidName
    }
    return output
  }

  let reads = 0
  let inject = ['b3']
  const service = '\\uD800 🚀 \uD800 x \uDC00'
  const getConfig = require(directory)
  const config = getConfig({
    tags: {
      get team () {
        inject = ['tracecontext']
        return 'apm'
      },
    },
    tracePropagationStyle: {
      get inject () {
        reads++
        return inject
      },
    },
    ...(invalidName && { [invalidName]: true }),
    service,
    sampleRate: 0.75,
    logInjection: true,
  })
  assert.strictEqual(reads, 1)
  assert.deepStrictEqual(config.tracePropagationStyle.inject, ['tracecontext'])
  assert.strictEqual(config.service, service)
  assert.strictEqual(config.sampleRate, 0.75)
  assert.strictEqual(config.logInjection, true)
  assert.strictEqual(transported.service, service)
  assert.strictEqual(transported.sampleRate, 0.75)
  assert.strictEqual(transported.logInjection, true)
  assert.strictEqual(portableBatches, 1)
  assert.strictEqual(config.DD_API_KEY, 'startup-placeholder')
  assert.strictEqual(config.getOrigin('DD_API_KEY'), 'env_var')
  assert.strictEqual(completed, true)
  assert.strictEqual(rejected, false)
}

describe('direct libdatadog configuration', () => {
  it('skips configuration loading in a Jest worker', () => {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict')
      const { join } = require('node:path')
      const directory = process.argv[1]
      globalThis.jest = {}
      assert.strictEqual(require(join(directory, '../../../..')).constructor.name, 'NoopProxy')
      assert.strictEqual(join(directory, 'helper.js') in require.cache, false)
    `, directory], { encoding: 'utf8', env: {} })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('keeps the tracer inactive when Node disables both transports', () => {
    const result = spawnSync(process.execPath, [
      '--jitless',
      '--no-addons',
      '-p',
      'require(process.argv[1]).constructor.name',
      resolve(directory, '../../../..'),
    ], { encoding: 'utf8', env: { DD_TRACE_ENABLED: 'false' } })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(result.stdout.trim(), 'NoopProxy')
  })

  it('keeps the tracer inactive when loading the first configuration fails', () => {
    const check = `
      const assert = require('node:assert/strict')
      const { join } = require('node:path')
      const directory = process.argv[1]
      const filename = require.resolve(join(directory, 'wasm-resolver.js'))
      const Resolver = require(filename)
      let attempts = 0
      require.cache[filename].exports = class extends Resolver {
        constructor () {
          if (++attempts === 1) throw new Error('resolver initialization failed')
          super()
        }
      }
      if (process.argv[2] === 'defaults') require(join(directory, 'defaults.js'))
      assert.strictEqual(require(join(directory, '../../../..')).constructor.name, 'NoopProxy')
      assert.strictEqual(attempts, 1)
    `
    for (const first of ['tracer', 'defaults']) {
      const result = spawnSync(process.execPath, ['--no-addons', '-e', check, directory, first], {
        encoding: 'utf8', env: { DD_TRACE_ENABLED: 'false' },
      })
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
    }
  })

  it('handles a missing resolver during tracer selection', () => {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict')
      const Module = require('node:module')
      const { join } = require('node:path')
      const directory = process.argv[1]
      const load = Module._load
      Module._load = function (name, ...args) {
        if (name === join(directory, 'config-core.node') || name === './config-core-wasm.json') {
          throw Object.assign(new Error('resolver missing'), { code: 'MODULE_NOT_FOUND' })
        }
        return Reflect.apply(load, this, [name, ...args])
      }
      const { getValueFromEnvSources } = require(directory + '/helper')
      assert.strictEqual(getValueFromEnvSources('DD_TRACE_ENABLED', true), undefined)
      assert.strictEqual(require(join(directory, '../../../..')).constructor.name, 'NoopProxy')
    `, directory], { encoding: 'utf8', env: { DD_TRACE_ENABLED: 'false' } })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('applies programmatic options in order and preserves JS strings', function () {
    const wasm = process.env.NODE_OPTIONS?.includes('--no-addons') || !existsSync(addon)
    if (wasm && !existsSync(join(directory, 'config-core-wasm.json'))) {
      // Requires either a native addon or the portable artifact.
      this.skip()
      return
    }
    const flags = wasm ? ['--no-addons'] : []
    const args = [...flags, '-e', `(${exerciseProgrammaticOptions})()`, directory, wasm ? 'wasm' : 'native']
    for (const suffix of [[], ['invalid']]) {
      const result = spawnSync(process.execPath, [...args, ...suffix], {
        encoding: 'utf8',
        env: { DD_API_KEY: 'startup-placeholder', NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
      })
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
    }
  })

  it('uses the portable Rust resolver when Node permissions are enabled', function () {
    if (!process.allowedNodeEnvironmentFlags.has('--permission') ||
        !existsSync(join(directory, 'config-core-wasm.json'))) {
      // Requires a portable artifact and Node's permission model.
      this.skip()
      return
    }
    const result = spawnSync(process.execPath, [
      '--permission',
      '--allow-addons',
      `--allow-fs-read=${directory}`,
      '-e',
      `
        const assert = require('node:assert/strict')
        const { resolveInitialConfig } = require(process.argv[1])
        const Resolver = require(process.argv[2])
        const request = Resolver.prototype.request
        let usedWasm = false
        Resolver.prototype.request = function (input) {
          usedWasm = true
          return request.call(this, input)
        }
        const snapshot = resolveInitialConfig({
          environment: { DD_ENV: 'permission-mode' },
          reportInvalid: false,
        })
        assert.strictEqual(usedWasm, true)
        assert.deepStrictEqual(snapshot.settings[0].resolved.value, { kind: 'string', value: 'permission-mode' })
      `,
      join(directory, 'startup.js'),
      join(directory, 'wasm-resolver.js'),
    ], { encoding: 'utf8' })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('resolves the real manifest and Stable Config files through getConfig', function () {
    const wasm = process.env.NODE_OPTIONS?.includes('--no-addons') || !existsSync(addon)
    if (wasm && !existsSync(join(directory, 'config-core-wasm.json'))) {
      // Requires either a native addon or the portable artifact.
      this.skip()
      return
    }
    const fixture = mkdtempSync(join(tmpdir(), 'dd-trace-direct-core-'))
    try {
      const local = join(fixture, 'local.yaml')
      const fleet = join(fixture, 'fleet.yaml')
      const template = join(fixture, 'template.html')
      writeFileSync(local, `
config_id: local-policy
apm_configuration_default:
  DD_ENV: local
rules:
  - selectors:
    - origin: language
      matches: [nodejs]
      operator: equals
    configuration:
      DD_VERSION: 1.2.3
`)
      writeFileSync(fleet, `
config_id: fleet-policy
apm_configuration_default:
  DD_SERVICE: fleet
  DD_TRACE_SAMPLE_RATE: '0.8'
  DD_TRACE_LOG_LEVEL: rejected
`)
      writeFileSync(template, 'host template')
      const flags = wasm ? ['--no-addons'] : []
      const args = [...flags, '-e', `(${exerciseConfig})()`, directory, wasm ? 'wasm' : 'native']
      const result = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        env: {
          DD_ENV: 'environment',
          DD_SERVICE: 'environment',
          DD_TRACE_SAMPLE_RATE: '0.4',
          DD_CODE_COVERAGE_FLAGS: ' type:unit-tests, ,jvm-21, ',
          OTEL_LOG_LEVEL: 'warn',
          DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML: template,
          DD_APPSEC_COLLECT_ALL_HEADERS: 'false',
          DD_TEST_LOCAL_CONFIG_PATH: local,
          DD_TEST_FLEET_CONFIG_PATH: fleet,
          NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        },
      })
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })
})
