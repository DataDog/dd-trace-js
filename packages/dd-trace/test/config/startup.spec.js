'use strict'

const assert = require('node:assert/strict')
const { resolve } = require('node:path')

const proxyquire = require('proxyquire').noCallThru().noPreserveCache()
const sinon = require('sinon')

const { loadAsBundled } = require('../helpers/load-as-bundled')

const schema = Buffer.from(JSON.stringify({ status: 'schema', catalog: {} }))
const layers = [{ origin: 'env_var', entries: [{ name: 'DD_ENV', value: 'production' }] }]

/**
 * @param {() => object} [loadBinding]
 * @param {boolean} [isServerless]
 */
function startup (loadBinding, isServerless = false) {
  return proxyquire('../../src/config/startup', {
    '../serverless': { IS_SERVERLESS: isServerless },
    './config-core.node': loadBinding
      ? { get JsConfigResolver () { return loadBinding().JsConfigResolver } }
      : null,
  })
}

describe('resolve startup configuration', () => {
  it('resolves the inline manifest when bundled as ESM', () => {
    const { resolveInitialConfig } = loadAsBundled(resolve(__dirname, '../../src/config/startup.js'))
    const snapshot = resolveInitialConfig({ environment: { DD_ENV: 'bundled' } })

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
    const compiled = Buffer.from(JSON.stringify({
      status: 'schema',
      catalog: {
        settings: {
          DD_TRACE_LOG_LEVEL: { kind: 'string', aliases: ['OTEL_LOG_LEVEL'] },
          DD_TRACE_DEBUG: { kind: 'boolean' },
        },
        env_aliases: { OTEL_LOG_LEVEL: 'DD_TRACE_LOG_LEVEL' },
      },
    }))
    const request = sinon.spy(/** @param {Buffer} input */ input => {
      const { operation, lookup: name, environment } = JSON.parse(input.toString())
      if (operation === 'load_tracer_manifest') return compiled
      const value = environment[name]
      const encoded = name === 'DD_TRACE_DEBUG'
        ? { kind: 'boolean', value: value === 'true' }
        : { kind: 'string', value }
      return Buffer.from(JSON.stringify({
        status: 'complete', settings: [{ name, resolved: { value: encoded } }], diagnostics: [], sources: [],
      }))
    })
    const resolver = startup(() => ({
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

      sinon.assert.callCount(request, 3)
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
      const [load, ...calls] = request.args.map(([input]) => JSON.parse(input.toString()))
      assert.strictEqual(load.operation, 'load_tracer_manifest')
      assert.strictEqual(load.manifest.kind, 'path')
      assert.ok(calls.every(call => call.operation === 'resolve_startup'))
      assert.ok(calls.every(call => call.manifest === undefined))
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

  it('decodes map defaults with ordinary JavaScript keys', () => {
    const compiled = Buffer.from(JSON.stringify({
      status: 'schema',
      catalog: {
        settings: {
          OTEL_EXPORTER_OTLP_HEADERS: { property: 'OTEL_EXPORTER_OTLP_HEADERS', kind: 'map', sensitive: true },
        },
        properties: {},
      },
    }))
    const resolved = { value: { kind: 'map', value: { ['__proto__']: 'excluded', 'x-tenant': 'example' } } }
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({
      status: 'complete', settings: [{ property: 'OTEL_EXPORTER_OTLP_HEADERS', resolved }],
    })))
    request.onFirstCall().returns(compiled)
    const resolver = startup(() => ({ JsConfigResolver: class { request = request } }))
    const helper = proxyquire('../../src/config/helper', { './startup': resolver })
    const { defaults } = proxyquire('../../src/config/defaults', { './helper': helper, './startup': resolver })
    const headers = defaults.OTEL_EXPORTER_OTLP_HEADERS

    assert.strictEqual(Object.hasOwn(headers, '__proto__'), false)
    assert.deepStrictEqual(headers, { 'x-tenant': 'example' })
  })

  it('rejects a native binding without a resolver factory', () => {
    const { resolveStartup } = startup(() => ({}))
    const debug = sinon.spy()
    const snapshot = resolveStartup(layers, undefined, { debug })
    assert.deepStrictEqual(snapshot.settings[0].resolved.value, { kind: 'string', value: 'production' })
    sinon.assert.calledOnceWithExactly(
      debug, 'Cannot use the native configuration resolver: %s', 'The native configuration binding has no resolver')
  })

  it('keeps a diagnostic when the resolver returns the wrong reply to a Stable Config request', () => {
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({ status: 'complete' })))
    request.onFirstCall().returns(schema)
    const { readStableConfig } = startup(() => ({
      JsConfigResolver: class {
        request = request
      },
    }))
    assert.deepStrictEqual(readStableConfig(() => ({})), {
      names: new Set(),
      warnings: ['Error reading Stable Config: The core returned an unexpected Stable Config reply'],
    })
  })

  it('sends successive inputs to one retained schema', () => {
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({
      status: 'complete', settings: [], sources: [], diagnostics: [],
    })))
    request.onFirstCall().returns(schema)
    const { resolveStartup } = startup(() => ({
      JsConfigResolver: class {
        request = request
      },
    }))
    const log = { debug: sinon.spy() }
    const fleet = [{ ...layers[0], origin: 'fleet_stable_config' }]
    resolveStartup(layers, undefined, log)
    resolveStartup(fleet, undefined, log)

    const [load, first, resolve] = request.args.map(([input]) => JSON.parse(input))
    assert.strictEqual(load.operation, 'load_tracer_manifest')
    assert.strictEqual(load.manifest.kind, 'path')
    assert.strictEqual(first.operation, 'resolve')
    assert.deepStrictEqual(first.inputs, { layers, skip_defaults: true, report_sources: true })
    assert.deepStrictEqual(resolve, {
      version: 1,
      operation: 'resolve',
      resolved_only: true,
      settings_by_property: true,
      report_to_host: true,
      inputs: { layers: fleet, skip_defaults: true, report_sources: true },
    })
  })

  for (const [reply, message] of [
    [{ status: 'error', message: 'manifest unavailable' }, 'manifest unavailable'],
    [{ status: 'complete' }, 'The core returned an unexpected schema reply'],
  ]) {
    it(`rejects a ${reply.status} manifest reply`, () => {
      const { resolveStartup } = startup(() => ({
        JsConfigResolver: class {
          request () {
            return Buffer.from(JSON.stringify(reply))
          }
        },
      }))
      const debug = sinon.spy()
      assert.strictEqual(resolveStartup(layers, undefined, { debug }), undefined)
      sinon.assert.calledOnceWithExactly(debug, 'Cannot initialize the configuration resolver: %s', message)
    })
  }

  it('delivers configuration warnings through the supplied logger', () => {
    const { resolveStartup } = require('../../src/config/startup')
    const log = { debug: sinon.spy(), warn: sinon.spy() }
    const layers = [{ origin: 'remote_config', entries: [{ name: 'DD_TRACE_SAMPLE_RATE', value: 'unparseable' }] }]
    const result = resolveStartup(layers, undefined, log)

    assert.strictEqual(result.status, 'complete')
    sinon.assert.calledOnceWithExactly(log.warn,
      "Invalid DECIMAL input: 'unparseable' for DD_TRACE_SAMPLE_RATE (source: remote_config), picked default")
  })

  it('reports an addon load error and resolves with WebAssembly', () => {
    const { resolveStartup } = startup(() => {
      throw new Error('cannot load addon')
    })
    const debug = sinon.spy()
    const result = resolveStartup(layers, undefined, { debug })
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
    request.onFirstCall().returns(schema)
    const { resolveStartup } = startup(() => ({ JsConfigResolver }))
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, undefined, { debug }), undefined)
    assert.strictEqual(resolveStartup(layers, undefined, { debug }).status, 'complete')
    sinon.assert.calledOnceWithExactly(debug, 'Cannot initialize the configuration resolver: %s', 'constructor failed')
    sinon.assert.calledTwice(construct)
    sinon.assert.calledTwice(request)
  })

  it('decodes a JSON transform input and reports a continuation error', () => {
    const transform = sinon.stub().returns({ parsed: true })
    const debug = sinon.spy()
    const { resolveStartup } = startup(() => ({
      JsConfigResolver: class {
        /**
         * @param {Buffer} input
         * @param {import('../../src/config/startup').HostCallback} host
         */
        request (input, host) {
          const { operation } = JSON.parse(input.toString())
          if (operation === 'load_tracer_manifest') return schema
          const value = { kind: 'json', value: '{"key":"value"}' }
          host(Buffer.from(JSON.stringify({
            status: 'pending',
            requests: [{ slot: 0, key: 'DD_ENV', origin: 'env_var', value }],
          })))
          return Buffer.from(JSON.stringify({ status: 'error', message: 'incompatible host transform result' }))
        }
      },
    }))
    assert.strictEqual(resolveStartup(layers, transform, { debug }), undefined)
    sinon.assert.calledOnceWithExactly(transform, 'DD_ENV', { key: 'value' }, 'env_var', false, undefined)
    sinon.assert.calledOnceWithExactly(
      debug,
      'Cannot use the configuration resolver: %s',
      'incompatible host transform result',
    )
  })
})
