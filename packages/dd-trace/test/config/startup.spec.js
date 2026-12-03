'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

const proxyquire = require('proxyquire').noCallThru().noPreserveCache()
const sinon = require('sinon')

const { DD_MAJOR } = require('../../../../version')
const { loadAsBundled } = require('../helpers/load-as-bundled')

const artifact = JSON.stringify({ major: 7, bindings: [], catalog: {} })
const layers = [{ origin: 'env_var', entries: [{ name: 'DD_ENV', value: 'production' }] }]

/**
 * @param {typeof readFileSync | (() => string)} readFileSync
 * @param {() => object} [loadBinding]
 * @param {boolean} [isServerless]
 */
function startup (readFileSync, loadBinding, isServerless = false) {
  return proxyquire('../../src/config/startup', {
    'node:fs': { readFileSync },
    '../serverless': { IS_SERVERLESS: isServerless },
    './config-core.node': loadBinding
      ? { get JsConfigResolver () { return loadBinding().JsConfigResolver } }
      : null,
  })
}

describe('resolve startup configuration', () => {
  it('resolves the inline manifest when bundled as ESM', () => {
    const { resolveInitialConfig } = loadAsBundled(resolve(__dirname, '../../src/config/startup.js'))
    const snapshot = resolveInitialConfig({ environment: { DD_ENV: 'bundled' } }, DD_MAJOR)

    assert.deepStrictEqual(snapshot.settings[0].resolved.value, { kind: 'string', value: 'bundled' })
  })

  for (const [name, value] of [
    ['DD_TRACE_ENABLED', 'false'],
    ['OTEL_SDK_DISABLED', 'true'],
    ['OTEL_TRACES_EXPORTER', ' NONE, ,none '],
  ]) {
    it(`selects the no-op tracer for ${name} without loading full defaults`, () => {
      const loadTable = sinon.spy(() => {
        throw new Error('tracer selection loaded the full configuration table')
      })
      const defaults = Object.defineProperty({}, 'defaults', { get: loadTable })
      const restoreEnv = sinon.stub(process, 'env').value({ [name]: value })
      try {
        const helper = proxyquire('../../src/config/helper', {
          './defaults': defaults,
          '../serverless': { IS_SERVERLESS: true },
        })
        const Tracer = proxyquire('../../src/index', { './config/helper': helper })
        assert.strictEqual(Tracer.name, 'NoopProxy')
        sinon.assert.notCalled(loadTable)
      } finally {
        restoreEnv.restore()
      }
    })
  }

  it('resolves explicit logger bootstrap values in read order', () => {
    const request = sinon.spy(/** @param {Buffer} input */ input => {
      const { lookup: name, environment } = JSON.parse(input.toString())
      const value = environment[name]
      const encoded = name === 'DD_TRACE_DEBUG'
        ? { kind: 'boolean', value: value === 'true' }
        : { kind: 'string', value }
      return Buffer.from(JSON.stringify({
        status: 'complete', settings: [{ name, resolved: { value: encoded } }], diagnostics: [], sources: [],
      }))
    })
    const prepared = JSON.stringify({
      major: DD_MAJOR,
      bindings: [],
      catalog: {
        settings: {
          DD_TRACE_LOG_LEVEL: { kind: 'string', aliases: ['OTEL_LOG_LEVEL'] },
          DD_TRACE_DEBUG: { kind: 'boolean' },
        },
        env_aliases: { OTEL_LOG_LEVEL: 'DD_TRACE_LOG_LEVEL' },
      },
    })
    const resolver = startup(() => prepared, () => ({
      JsConfigResolver: class {
        request = request
      },
    }), true)
    /** @type {{ DD_TRACE_LOG_LEVEL: string, DD_TRACE_DEBUG?: string, OTEL_LOG_LEVEL?: string }} */
    const env = { DD_TRACE_LOG_LEVEL: 'info', DD_TRACE_DEBUG: 'true' }
    const restoreEnv = sinon.stub(process, 'env').value(env)
    try {
      const helper = proxyquire('../../src/config/helper', {
        './startup': resolver,
        '../serverless': { IS_SERVERLESS: true },
      })
      const configure = sinon.spy()
      const log = proxyquire('../../src/log', {
        '../config/helper': helper,
        '../config/defaults': { defaults: { logLevel: 'debug', DD_TRACE_DEBUG: false } },
        './writer': { configure },
      })

      sinon.assert.calledTwice(request)
      assert.strictEqual(log.configure({}), true)
      env.DD_TRACE_DEBUG = 'false'
      assert.strictEqual(log.configure({ logLevel: 'warn' }), false)
      delete env.DD_TRACE_DEBUG
      env.OTEL_LOG_LEVEL = 'debug'
      assert.strictEqual(log.configure({ logLevel: 'warn' }), true)
      env.OTEL_LOG_LEVEL = 'DEBUG'
      assert.strictEqual(log.configure({ logLevel: 'warn' }), false)
      sinon.assert.calledWithExactly(configure.firstCall, true, 'info', undefined)
      sinon.assert.calledWithExactly(configure.secondCall, true, 'info', undefined)
      sinon.assert.calledWithExactly(configure.thirdCall, false, 'warn', undefined)
      const calls = request.args.map(([input]) => JSON.parse(input.toString()))
      assert.ok(calls.every(call => call.operation === 'resolve_startup'))
      assert.strictEqual(calls[0].manifest.kind, 'path')
      assert.ok(calls.slice(1).every(call => call.manifest === undefined))
      assert.deepStrictEqual(calls.map(call => ({ name: call.lookup, value: call.environment[call.lookup] })), [
        { name: 'DD_TRACE_LOG_LEVEL', value: 'info' },
        { name: 'DD_TRACE_DEBUG', value: 'true' },
        { name: 'DD_TRACE_LOG_LEVEL', value: 'info' },
        { name: 'DD_TRACE_DEBUG', value: 'false' },
        { name: 'OTEL_LOG_LEVEL', value: 'debug' },
        { name: 'OTEL_LOG_LEVEL', value: 'DEBUG' },
      ])
    } finally {
      restoreEnv.restore()
    }
  })

  it('decodes prepared map defaults with ordinary JavaScript keys', () => {
    const prepared = JSON.stringify({
      major: DD_MAJOR,
      bindings: [],
      defaults: {
        OTEL_EXPORTER_OTLP_HEADERS: {
          kind: 'map',
          value: { ['__proto__']: 'excluded', 'x-tenant': 'example' },
        },
      },
      catalog: {
        settings: {
          OTEL_EXPORTER_OTLP_HEADERS: { property: 'OTEL_EXPORTER_OTLP_HEADERS', kind: 'map', sensitive: true },
        },
        properties: {},
      },
    })
    const resolver = startup(() => prepared)
    const { defaults } = proxyquire('../../src/config/defaults', { './startup': resolver })
    const headers = defaults.OTEL_EXPORTER_OTLP_HEADERS

    assert.strictEqual(Object.hasOwn(headers, '__proto__'), false)
    assert.deepStrictEqual(headers, { 'x-tenant': 'example' })
    assert.notStrictEqual(headers, resolver.getCoreArtifacts(DD_MAJOR).config.defaults.OTEL_EXPORTER_OTLP_HEADERS.value)
  })

  it('reports an unreadable prepared asset', () => {
    const { resolveStartup } = startup(() => '{')
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    sinon.assert.calledOnceWithMatch(debug, 'Cannot load the prepared configuration manifest: %s')
  })

  it('rejects a native binding without a resolver factory', () => {
    const manifest = JSON.stringify({ version: '2', supportedConfigurations: { DD_ENV: [{ type: 'string' }] } })
    const prepared = JSON.stringify({ ...JSON.parse(artifact), manifest })
    const { resolveStartup } = startup(() => prepared, () => ({}))
    const debug = sinon.spy()
    const snapshot = resolveStartup(layers, 7, undefined, { debug })
    assert.deepStrictEqual(snapshot.settings[0].resolved.value, { kind: 'string', value: 'production' })
    sinon.assert.calledOnceWithExactly(
      debug, 'Cannot use the native configuration resolver: %s', 'The native configuration binding has no resolver')
  })

  it('keeps a diagnostic when the resolver returns the wrong reply to a Stable Config request', () => {
    const { readStableConfig } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request () {
          return Buffer.from(JSON.stringify({ status: 'complete' }))
        }
      },
    }))
    assert.deepStrictEqual(readStableConfig(DD_MAJOR, () => ({})), {
      names: new Set(),
      warnings: ['Error reading Stable Config: The core returned an unexpected Stable Config reply'],
    })
  })

  it('sends successive inputs to one retained schema', () => {
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({
      status: 'complete', settings: [], sources: [], diagnostics: [],
    })))
    const { resolveStartup } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request = request
      },
    }))
    const log = { debug: sinon.spy() }
    const fleet = [{ ...layers[0], origin: 'fleet_stable_config' }]
    resolveStartup(layers, 7, undefined, log)
    resolveStartup(fleet, 7, undefined, log)

    const [initialize, resolve] = request.args.map(([input]) => JSON.parse(input))
    assert.strictEqual(initialize.operation, 'initialize')
    assert.deepStrictEqual(initialize.inputs, { layers, skip_defaults: true, report_sources: true })
    assert.strictEqual(initialize.manifest.kind, 'path')
    assert.deepStrictEqual(resolve, {
      version: 1,
      operation: 'resolve',
      resolved_only: true,
      settings_by_property: true,
      report_to_host: true,
      inputs: { layers: fleet, skip_defaults: true, report_sources: true },
    })
  })

  it('reports a manifest error', () => {
    const { resolveStartup } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request () {
          return Buffer.from(JSON.stringify({ status: 'error', message: 'manifest unavailable' }))
        }
      },
    }))
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    sinon.assert.calledOnceWithExactly(
      debug,
      'Cannot use the configuration resolver: %s',
      'manifest unavailable',
    )
  })

  it('delivers configuration warnings through the supplied logger', () => {
    const { resolveStartup } = require('../../src/config/startup')
    const log = { debug: sinon.spy(), warn: sinon.spy() }
    const layers = [{ origin: 'remote_config', entries: [{ name: 'DD_TRACE_SAMPLE_RATE', value: 'unparseable' }] }]
    const result = resolveStartup(layers, DD_MAJOR, undefined, log)

    assert.strictEqual(result.status, 'complete')
    sinon.assert.calledOnceWithExactly(log.warn,
      "Invalid DECIMAL input: 'unparseable' for DD_TRACE_SAMPLE_RATE (source: remote_config), picked default")
  })

  it('reports an addon load error and resolves with WebAssembly', () => {
    const { resolveStartup } = startup(readFileSync, () => {
      throw new Error('cannot load addon')
    })
    const debug = sinon.spy()
    const result = resolveStartup(layers, DD_MAJOR, undefined, { debug })
    assert.deepStrictEqual(result.settings[0].resolved?.value, { kind: 'string', value: 'production' })
    sinon.assert.calledOnceWithExactly(debug, 'Cannot use the native configuration resolver: %s', 'cannot load addon')
  })

  it('retries resolver construction after a failure', () => {
    const construct = sinon.stub()
    construct.onFirstCall().throws(new Error('constructor failed'))
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({
      status: 'complete', settings: [], sources: [], diagnostics: [],
    })))
    class JsConfigResolver {
      request = request

      constructor () {
        construct()
      }
    }
    const { resolveStartup } = startup(() => artifact, () => ({ JsConfigResolver }))
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }).status, 'complete')
    sinon.assert.calledOnceWithExactly(debug, 'Cannot initialize the configuration resolver: %s', 'constructor failed')
    sinon.assert.calledTwice(construct)
    sinon.assert.calledOnce(request)
  })

  it('decodes a JSON transform input and reports a continuation error', () => {
    const transform = sinon.stub().returns({ parsed: true })
    const debug = sinon.spy()
    const { resolveStartup } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        /**
         * @param {Buffer} input
         */
        request (input) {
          const { operation } = JSON.parse(input.toString())
          if (operation === 'resume') {
            return Buffer.from(JSON.stringify({ status: 'error', message: 'incompatible host transform result' }))
          }
          const value = { kind: 'json', value: '{"key":"value"}' }
          return Buffer.from(JSON.stringify({
            status: 'pending',
            requests: [{ slot: 0, key: 'DD_ENV', origin: 'env_var', value }],
          }))
        }
      },
    }))
    assert.strictEqual(resolveStartup(layers, 7, transform, { debug }), undefined)
    sinon.assert.calledOnceWithExactly(transform, 'DD_ENV', { key: 'value' }, 'env_var', false, undefined)
    sinon.assert.calledOnceWithMatch(debug, 'Cannot finish configuration resolution: %s')
  })
})
