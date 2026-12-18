'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const { describe, it } = require('mocha')

const { OpenFeature, ProviderStatus } = require('@openfeature/server-sdk')
const precomputedHelpers = require('../../../../openfeature')
const {
  configurationToString,
  ConfigurationFetchError,
  fetchRulesConfiguration,
  fetchPrecomputedConfiguration,
  configurationFromString,
  DatadogCoreProvider,
  getPrecomputedContext,
  precomputeConfiguration,
} = require('../../../../openfeature/rules-based')
// Shared portable-wire fixture from openfeature-js-client's browser interoperability tests.
const fixture = require('./fixtures/rules-wire.json')

const repoRoot = path.resolve(__dirname, '../../../..')
const bytes = Buffer.from(fixture.rules.response, 'base64')

describe('standalone OpenFeature configuration helpers', () => {
  for (const distributionChannel of ['client', 'server']) {
    it(`fetches ${distributionChannel} rules and round-trips portable configuration`, async () => {
      let requests = 0
      const options = distributionChannel === 'client'
        ? { distributionChannel, clientToken: 'test-client-token' }
        : { apiKey: 'test-api-key' }
      const configuration = await fetchRulesConfiguration({
        ...options,
        env: 'production',
        fetch: async (url, request) => {
          requests++
          const endpoint = new URL(url)
          assert.strictEqual(endpoint.pathname, `/api/v2/feature-flagging/config/rules-based/${distributionChannel}`)
          assert.strictEqual(endpoint.searchParams.get('dd_env'), 'production')
          assert.strictEqual(request.headers.Accept, 'application/protobuf')
          assert.strictEqual(request.headers['dd-client-token'], options.clientToken)
          assert.strictEqual(request.headers['dd-api-key'], options.apiKey)
          assert.strictEqual(request.redirect, 'manual')
          return new Response(bytes, {
            headers: { 'Content-Type': 'application/protobuf', ETag: fixture.rules.etag },
          })
        },
      })

      const wire = configurationToString(configuration)
      assert.strictEqual(typeof wire, 'string')
      const restored = configurationFromString(wire)
      const expected = configurationFromString(JSON.stringify(fixture))
      assert.deepStrictEqual(restored.rules.response, expected.rules.response)
      assert.strictEqual(restored.rules.etag, fixture.rules.etag)
      assert.strictEqual(restored.rules.fetchedAt, configuration.rules.fetchedAt)
      assert.strictEqual(requests, 1)
    })
  }

  it('serializes the configuration from the browser SDK wire fixture', () => {
    const configuration = configurationFromString(JSON.stringify(fixture))
    assert.deepStrictEqual(configurationFromString(configurationToString(configuration)), configuration)
  })

  it('registers offline, evaluates per request, and retains the snapshot on invalid replacement', async () => {
    const configuration = configurationFromString(JSON.stringify(fixture))
    const provider = new DatadogCoreProvider({ configuration })
    OpenFeature.setProvider('building-blocks', provider)
    try {
      const client = OpenFeature.getClient('building-blocks')
      assert.strictEqual(client.providerStatus, ProviderStatus.READY)
      assert.deepStrictEqual(provider.hooks, [])
      const context = { targetingKey: 'subject', country: 'US' }
      const before = await client.getBooleanDetails('test-flag', false, context)
      assert.strictEqual(before.errorCode, undefined)
      assert.throws(() => provider.setConfiguration({}), TypeError)
      assert.strictEqual(client.providerStatus, ProviderStatus.READY)
      const after = await client.getBooleanDetails('test-flag', false, context)
      assert.strictEqual(after.value, before.value)
      assert.strictEqual(after.variant, before.variant)
      const precomputed = precomputeConfiguration(configuration, context)
      const wire = precomputedHelpers.configurationToString(precomputed)
      const restored = precomputedHelpers.configurationFromString(wire)
      assert.deepStrictEqual(precomputedHelpers.getPrecomputedContext(restored), context)
      assert.deepStrictEqual(getPrecomputedContext(restored), context)
      provider.setConfiguration(restored)
      const local = await client.getBooleanDetails('test-flag', false, context)
      assert.strictEqual(local.value, before.value)
      assert.strictEqual(local.errorCode, undefined)
      const other = await client.getBooleanDetails('test-flag', false, { ...context, targetingKey: 'other' })
      assert.strictEqual(other.errorCode, 'INVALID_CONTEXT')
    } finally {
      await OpenFeature.clearProviders()
    }
  })

  for (const { name, response, code, status } of [
    { name: 'HTTP failure', response: () => new Response(null, { status: 403 }), code: 'http', status: 403 },
    {
      name: 'invalid protobuf',
      response: () => new Response(new Uint8Array([255]), { headers: { 'Content-Type': 'application/protobuf' } }),
      code: 'decode',
      status: undefined,
    },
  ]) {
    it(`preserves typed errors for ${name}`, async () => {
      await assert.rejects(fetchRulesConfiguration({
        distributionChannel: 'client',
        clientToken: 'test-token',
        env: 'test',
        fetch: async () => response(),
      }), error => {
        assert.ok(error instanceof ConfigurationFetchError)
        assert.strictEqual(error.code, code)
        assert.strictEqual(error.status, status)
        return true
      })
    })
  }

  it('rejects incompatible credentials without fetching', async () => {
    await assert.rejects(fetchRulesConfiguration({
      clientToken: 'test-token',
      env: 'test',
      fetch: async () => assert.fail('Invalid options must not make a request'),
    }), { name: 'ConfigurationFetchError', code: 'invalid_options' })
  })

  for (const { name, options, code, status } of [
    { name: 'invalid options', options: {}, code: 'invalid_options', status: undefined },
    {
      name: 'HTTP failure',
      options: {
        distributionChannel: 'client',
        clientToken: 'test-token',
        env: 'test',
        context: {},
        fetch: async () => new Response(null, { status: 403 }),
      },
      code: 'http',
      status: 403,
    },
  ]) {
    it(`preserves the rules-based error identity for precomputed ${name}`, async () => {
      await assert.rejects(fetchPrecomputedConfiguration(options), error => {
        assert.ok(error instanceof ConfigurationFetchError)
        assert.strictEqual(error.code, code)
        assert.strictEqual(error.status, status)
        return true
      })
    })
  }

  for (const format of ['commonjs', 'module']) {
    for (const entry of ['openfeature.js', 'openfeature/rules-based.js']) {
      it(`loads ${entry} as ${format} with isolated dependencies`, () => {
        const entrypoint = path.join(repoRoot, entry)
        const isRulesBased = entry === 'openfeature/rules-based.js'
        const load = format === 'module'
          ? `import * as helpers from ${JSON.stringify(pathToFileURL(entrypoint).href)};
            import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`
          : `const helpers = require(${JSON.stringify(entrypoint)});`
        const result = spawnSync(process.execPath, [`--input-type=${format}`, '-e', `
        ${load}
        const assert = require('node:assert/strict')
        for (const name of ${JSON.stringify([
          'configurationFromString', 'configurationToString', 'ConfigurationFetchError',
          'getPrecomputedContext', 'fetchPrecomputedConfiguration',
        ])}) assert.strictEqual(typeof helpers[name], 'function', name)
        for (const name of ${JSON.stringify([
          'fetchRulesConfiguration', 'configurationFromRulesBinary', 'DatadogCoreProvider',
          'ConfigurationPrecomputeError', 'precomputeConfiguration',
          'createDatadogExposureLoggingHook', 'createDatadogEvaluationLoggingHook', 'composeDatadogTrackingHooks',
        ])}) assert.strictEqual(typeof helpers[name], ${JSON.stringify(isRulesBased ? 'function' : 'undefined')}, name)
        const rulesBundle = require.resolve(${JSON.stringify(
          path.join(repoRoot, 'vendor/dist/@datadog/openfeature-node-server/rules-based')
        )})
        assert.strictEqual(require.cache[rulesBundle] !== undefined, ${isRulesBased})
        const defaultBundle = require.resolve(${JSON.stringify(
          path.join(repoRoot, 'vendor/dist/@datadog/openfeature-node-server')
        )})
        assert.strictEqual(require.cache[defaultBundle] !== undefined, ${!isRulesBased})
        assert.strictEqual(globalThis[Symbol.for('dd-trace')], undefined)
        const loaded = Object.keys(require.cache).map(file => file.replaceAll('\\\\', '/'))
        assert.ok(!loaded.some(file =>
          file.includes('packages/dd-trace/src') || file.includes('node_modules/@openfeature/')))
      `], { cwd: repoRoot, encoding: 'utf8', timeout: 5000 })
        assert.ifError(result.error)
        assert.strictEqual(result.status, 0, result.stderr)
      })
    }
  }
})
