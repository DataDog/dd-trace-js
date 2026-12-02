'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')

const proxyquire = require('proxyquire').noCallThru().noPreserveCache()
const sinon = require('sinon')

const { DD_MAJOR } = require('../../../../version')
const prepareManifest = require('../../src/config/prepare-core-manifest')

const artifact = JSON.stringify({ major: 7, bindings: [] })
const layers = [{ origin: 'env_var', entries: [{ name: 'DD_ENV', value: 'production' }] }]

/**
 * @param {() => string} readFileSync
 * @param {() => object} [loadBinding]
 */
function startup (readFileSync, loadBinding) {
  return proxyquire('../../src/config/startup', {
    'node:fs': { readFileSync },
    './config-core.node': loadBinding
      ? { get JsConfigResolver () { return loadBinding().JsConfigResolver } }
      : null,
  })
}

describe('resolve startup configuration', () => {
  for (const [name, value] of [
    ['DD_TRACE_ENABLED', 'false'],
    ['OTEL_SDK_DISABLED', 'true'],
    ['OTEL_TRACES_EXPORTER', ' NONE, ,none '],
  ]) {
    it(`selects the no-op tracer for ${name} without loading full defaults`, () => {
      const loadTable = sinon.spy(() => {
        throw new Error('tracer selection loaded the full configuration table')
      })
      const defaults = Object.defineProperty({}, 'configurationsTable', { get: loadTable })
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
    const source = JSON.parse(readFileSync(require.resolve('../../src/config/supported-configurations.json'), 'utf8'))
    const { bootstrap } = prepareManifest(source, DD_MAJOR)
    const request = sinon.spy(/** @param {Buffer} input */ input => {
      const [{ entries: [{ name, value }] }] = JSON.parse(input.toString()).inputs.layers
      const encoded = name === 'DD_TRACE_DEBUG'
        ? { kind: 'boolean', value: value === 'true' }
        : { kind: 'string', value }
      return Buffer.from(JSON.stringify({
        status: 'complete', settings: [{ name, resolved: { value: encoded } }], diagnostics: [], sources: [],
      }))
    })
    const prepared = JSON.stringify({ major: DD_MAJOR, bindings: [], bootstrap })
    const resolver = startup(() => prepared, () => ({
      JsConfigResolver: class {
        request = request
      },
    }))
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

      sinon.assert.notCalled(request)
      assert.strictEqual(log.configure({}, 'bootstrap'), true)
      env.DD_TRACE_DEBUG = 'false'
      assert.strictEqual(log.configure({ logLevel: 'warn' }, 'bootstrap'), false)
      delete env.DD_TRACE_DEBUG
      env.OTEL_LOG_LEVEL = 'debug'
      assert.strictEqual(log.configure({ logLevel: 'warn' }, 'bootstrap'), true)
      env.OTEL_LOG_LEVEL = 'DEBUG'
      assert.strictEqual(log.configure({ logLevel: 'warn' }, 'bootstrap'), false)
      sinon.assert.calledWithExactly(configure.firstCall, true, 'info', undefined)
      sinon.assert.calledWithExactly(configure.secondCall, true, 'info', undefined)
      sinon.assert.calledWithExactly(configure.thirdCall, false, 'warn', undefined)
      const calls = request.args.map(([input]) => JSON.parse(input.toString()))
      assert.deepStrictEqual(calls.map(call => call.operation), [
        'initialize', 'resolve', 'resolve', 'resolve', 'resolve',
      ])
      assert.deepStrictEqual(calls.map(call => call.inputs.layers[0].entries[0]), [
        { name: 'DD_TRACE_LOG_LEVEL', value: 'info' },
        { name: 'DD_TRACE_DEBUG', value: 'true' },
        { name: 'DD_TRACE_DEBUG', value: 'false' },
        { name: 'DD_TRACE_LOG_LEVEL', value: 'debug' },
        { name: 'DD_TRACE_LOG_LEVEL', value: 'DEBUG' },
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
    })
    const resolver = startup(() => prepared)
    const { defaults } = proxyquire('../../src/config/defaults', { './startup': resolver })
    const headers = defaults.OTEL_EXPORTER_OTLP_HEADERS

    assert.strictEqual(Object.hasOwn(headers, '__proto__'), false)
    assert.deepStrictEqual(headers, { 'x-tenant': 'example' })
    assert.notStrictEqual(headers, resolver.getCoreArtifacts(DD_MAJOR).config.defaults.OTEL_EXPORTER_OTLP_HEADERS.value)
  })

  it('uses the tracer fallback when the prepared asset is absent', () => {
    const { resolveStartup } = startup(() => {
      throw Object.assign(new Error('file missing'), { code: 'ENOENT' })
    })
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    sinon.assert.notCalled(debug)
  })

  it('reports an unreadable prepared asset', () => {
    const { resolveStartup } = startup(() => '{')
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    sinon.assert.calledOnceWithMatch(debug, 'Cannot load the prepared configuration manifest: %s')
  })

  it('uses the tracer fallback when the platform has no native addon', () => {
    const { hasStartupResolver, readStableSources, resolveStartup } = startup(() => artifact)
    const log = { debug: sinon.spy() }
    assert.strictEqual(resolveStartup(layers, 7, undefined, log), undefined)
    assert.strictEqual(hasStartupResolver(7, log), false)
    assert.strictEqual(resolveStartup(layers, 7, undefined, log), undefined)
    assert.strictEqual(readStableSources({}), undefined)
    sinon.assert.notCalled(log.debug)
  })

  it('rejects a native binding without a resolver factory', () => {
    const { hasStartupResolver } = startup(() => artifact, () => ({}))
    const debug = sinon.spy()
    assert.strictEqual(hasStartupResolver(7, { debug }), false)
    sinon.assert.calledOnceWithExactly(
      debug, 'Cannot use the native configuration resolver: %s', 'The native configuration binding has no resolver')
  })

  it('keeps a diagnostic when the resolver returns the wrong reply to a Stable Config request', () => {
    const { readStableSources } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request () {
          return Buffer.from(JSON.stringify({ status: 'complete' }))
        }
      },
    }))
    assert.deepStrictEqual(readStableSources({}), {
      localEntries: {},
      fleetEntries: {},
      warnings: ['Error reading Stable Config: The core returned an unexpected Stable Config reply'],
    })
  })

  it('sends successive inputs to one retained schema', () => {
    const request = sinon.stub().returns(Buffer.from(JSON.stringify({
      status: 'complete', settings: [], sources: [], diagnostics: [],
    })))
    const { createStartupSession } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request = request
      },
    }))
    const resolve = createStartupSession(7, { debug: sinon.spy() })
    resolve(layers[0], () => {})
    resolve({ ...layers[0], origin: 'fleet_stable_config' }, () => {})

    const [initialize, processEnv, fleet] = request.args.map(([input]) => JSON.parse(input))
    assert.strictEqual(initialize.operation, 'initialize')
    assert.deepStrictEqual(initialize.inputs, { skip_defaults: true })
    assert.strictEqual(initialize.manifest.kind, 'path')
    assert.deepStrictEqual(processEnv, {
      version: 1,
      operation: 'resolve',
      resolved_only: true,
      inputs: { layers, skip_defaults: true, report_sources: true },
    })
    assert.strictEqual(fleet.inputs.layers[0].origin, 'fleet_stable_config')
  })

  it('uses the tracer fallback when the retained schema cannot be opened', () => {
    const { createStartupSession } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request () {
          return Buffer.from(JSON.stringify({ status: 'error', message: 'manifest unavailable' }))
        }
      },
    }))
    const debug = sinon.spy()
    assert.strictEqual(createStartupSession(7, { debug }), undefined)
    sinon.assert.calledOnceWithExactly(
      debug,
      'Cannot use the native configuration resolver: %s',
      'manifest unavailable',
    )
  })

  it('reports an addon load error and uses the tracer fallback', () => {
    const { resolveStartup } = startup(() => artifact, () => {
      throw new Error('cannot load addon')
    })
    const debug = sinon.spy()
    assert.strictEqual(resolveStartup(layers, 7, undefined, { debug }), undefined)
    sinon.assert.calledOnceWithExactly(debug, 'Cannot use the native configuration resolver: %s', 'cannot load addon')
  })

  it('uses the tracer fallback after construction fails and retries the cached factory', () => {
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
    const { createStartupSession } = startup(() => artifact, () => ({ JsConfigResolver }))
    const debug = sinon.spy()
    assert.strictEqual(createStartupSession(7, { debug }), undefined)
    assert.strictEqual(typeof createStartupSession(7, { debug }), 'function')
    sinon.assert.calledOnceWithExactly(debug, 'Cannot use the native configuration resolver: %s', 'constructor failed')
    sinon.assert.calledTwice(construct)
    sinon.assert.calledOnce(request)
  })

  it('leaves programmatic options to the tracer when a host transform is required', () => {
    const { resolveStartup } = startup(() => artifact, () => ({
      JsConfigResolver: class {
        request () {
          return Buffer.from(JSON.stringify({
            status: 'pending',
            requests: [{ slot: 0, key: 'DD_ENV', origin: 'code', value: { kind: 'string', value: 'production' } }],
          }))
        }
      },
    }))
    const options = [{ origin: 'code', entries: [{ name: 'env', value: { kind: 'string', value: 'production' } }] }]
    assert.strictEqual(resolveStartup(options, 7, undefined, { debug: sinon.spy() }, {}), undefined)
  })

  it('decodes a JSON transform input and reports a native continuation error', () => {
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
    sinon.assert.calledOnceWithExactly(transform, 'DD_ENV', { key: 'value' }, 'env_var')
    sinon.assert.calledOnceWithMatch(debug, 'Cannot finish native configuration resolution: %s')
  })
})
