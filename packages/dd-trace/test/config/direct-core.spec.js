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
  const { JsConfigResolver } = require(join(directory, 'config-core.node'))
  const request = JsConfigResolver.prototype.request
  const handle = new JsConfigResolver()
  assert.throws(() => handle.request('not a buffer'))
  assert.throws(() => handle.request(Buffer.from(new SharedArrayBuffer(16))), /unshared request Buffer/)
  assert.throws(() => Reflect.apply(request, {}, [Buffer.from('{}')]))
  assert.strictEqual(JSON.parse(handle.request(Buffer.from('{'))).status, 'error')

  const calls = []
  JsConfigResolver.prototype.request = function (body) {
    const output = request.call(this, body)
    const { operation, manifest } = JSON.parse(body)
    const { status, entries, telemetry } = JSON.parse(output)
    calls.push({ operation, status, manifest, entries, telemetry })
    return output
  }

  let sawDeprecation = false
  const emitWarning = process.emitWarning
  process.emitWarning = function (warning, ...args) {
    if (String(warning).includes('DD_APPSEC_COLLECT_ALL_HEADERS')) {
      sawDeprecation = true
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
  assert.strictEqual(config.getOrigin('sampleRate'), 'fleet_stable_config')
  assert.strictEqual(config.logLevel, 'warn')
  assert.strictEqual(config.appsec.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML, 'host template')
  assert.strictEqual(getConfig(), config)

  const stable = calls.find(({ operation }) => operation === 'read_stable_config')
  assert.strictEqual(stable?.status, 'stable_config')
  assert.ok(stable.entries.some(entry => entry.name === 'DD_VERSION' && entry.config_id === 'local-policy'))
  assert.ok(stable.entries.some(entry => entry.name === 'DD_TRACE_SAMPLE_RATE' && entry.config_id === 'fleet-policy'))
  assert.strictEqual(calls.filter(({ operation }) => operation === 'resolve_startup').length, 1)
  assert.ok(calls.some(({ manifest }) => manifest?.kind === 'path' &&
    manifest.value === join(directory, 'supported-configurations.prepared.json')))
  assert.ok(calls.some(({ status }) => status === 'pending'))
  assert.ok(calls.some(({ operation }) => operation === 'resume'))
  assert.ok(calls.some(({ operation, status }) => operation === 'continue_startup' && status === 'complete'))
  assert.ok(calls.some(({ telemetry }) => telemetry?.some(record =>
    record.name === 'DD_SERVICE' && record.origin === 'code' && record.value?.value === 'code-service')))
}

function exerciseProgrammaticOptions () {
  const assert = require('node:assert/strict')
  const { join } = require('node:path')

  const directory = process.argv[1]
  const { JsConfigResolver } = require(join(directory, 'config-core.node'))
  const request = JsConfigResolver.prototype.request
  const invalidName = process.argv[2] === 'invalid' ? '\uD800' : undefined
  let completed = false
  let rejected = false
  JsConfigResolver.prototype.request = function (body) {
    const output = request.call(this, body)
    const { operation, options } = JSON.parse(body)
    if (operation === 'continue_startup') {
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
  const service = '🚀'.slice(0, 1)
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
  })
  assert.strictEqual(reads, 1)
  assert.deepStrictEqual(config.tracePropagationStyle.inject, ['tracecontext'])
  assert.strictEqual(config.service, service)
  assert.strictEqual(config.DD_API_KEY, 'startup-placeholder')
  assert.strictEqual(config.getOrigin('DD_API_KEY'), 'env_var')
  assert.strictEqual(completed, invalidName === undefined)
  assert.strictEqual(rejected, invalidName !== undefined)
}

describe('direct libdatadog configuration', () => {
  it('applies programmatic options in order and preserves JS strings', function () {
    if (!existsSync(addon)) {
      // Requires the local addon to check the native continuation.
      this.skip()
      return
    }
    const args = ['-e', `(${exerciseProgrammaticOptions})()`, directory]
    for (const suffix of [[], ['invalid']]) {
      const result = spawnSync(process.execPath, [...args, ...suffix], {
        encoding: 'utf8',
        env: { DD_API_KEY: 'startup-placeholder', NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
      })
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
    }
  })

  it('uses the existing resolver when Node permissions are enabled', function () {
    if (!process.allowedNodeEnvironmentFlags.has('--permission') || !existsSync(addon)) {
      // Both the local addon and Node's permission model are needed to exercise this guard.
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
        assert.strictEqual(typeof require(process.argv[1]).JsConfigResolver, 'function')
        assert.strictEqual(require(process.argv[2]).openResolver(), undefined)
      `,
      addon,
      join(directory, 'startup.js'),
    ], { encoding: 'utf8' })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('resolves the real manifest and Stable Config files through getConfig', function () {
    if (!existsSync(addon)) {
      // The proof of concept requires a locally built platform artifact.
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
      const result = spawnSync(process.execPath, ['-e', `(${exerciseConfig})()`, directory], {
        encoding: 'utf8',
        env: {
          DD_ENV: 'environment',
          DD_SERVICE: 'environment',
          DD_TRACE_SAMPLE_RATE: '0.4',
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
