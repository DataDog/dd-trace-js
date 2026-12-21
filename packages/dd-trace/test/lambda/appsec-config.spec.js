'use strict'

const assert = require('node:assert/strict')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const { getConfigFresh } = require('../helpers/config')
const agent = require('../plugins/agent')
const sourceDefaults = require('./fixtures/shim-config.json')
const { assertExactlyOneLambdaSpan } = require('./helpers')

const originalEnv = process.env
const context = {
  functionName: 'appsec-config-test',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:appsec-config-test',
  awsRequestId: 'request',
  getRemainingTimeInMillis: () => 30000,
}
const start = dc.channel('datadog:lambda:start-invocation')
const end = dc.channel('datadog:lambda:end-invocation')

function event (attack = true) {
  return {
    version: '2.0',
    rawQueryString: '',
    rawPath: '/test',
    routeKey: 'GET /test',
    headers: { host: 'example.com', 'user-agent': attack ? 'Arachni/v1.0' : 'customer' },
    queryStringParameters: attack ? { id: "1' OR 1=1; --" } : { id: '1' },
    requestContext: { domainName: 'example.com', http: { method: 'GET', sourceIp: '1.2.3.4' } },
  }
}

describe('Lambda AppSec resolved activation', () => {
  const subscriptions = []
  let tracer, facade, traces, waf, reporter

  beforeEach(() => {
    process.env = { ...originalEnv, AWS_LAMBDA_FUNCTION_NAME: context.functionName }
    delete process.env.DD_APPSEC_ENABLED
    delete process.env._X_AMZN_TRACE_ID
    traces = []
  })

  afterEach(async () => {
    for (const [channel, subscriber] of subscriptions.splice(0)) channel.unsubscribe(subscriber)
    sinon.restore()
    require('../../src/appsec').disable()
    await agent.close({ ritmReset: false })
    process.env = originalEnv
  })

  function subscribe (channel, subscriber) {
    channel.subscribe(subscriber)
    subscriptions.push([channel, subscriber])
  }

  /**
   * @param {boolean | { enabled: boolean } | undefined} appsec
   * @param {boolean} [spyWaf]
   */
  async function initialize (appsec, spyWaf = true) {
    tracer = await agent.load(['aws-lambda', 'dns'], [{}, {}], {
      appsec, experimental: { exporter: 'agent' },
    })
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    waf = require('../../src/appsec/waf')
    reporter = require('../../src/appsec/reporter')
    if (spyWaf) {
      sinon.spy(waf, 'run')
      sinon.spy(waf, 'disposeContext')
    }
    sinon.spy(reporter, 'finishRequest')
  }

  for (const useShim of [false, true]) {
    for (const [name, appsec, env, wrapper, plugin, enabled, inspect] of [
      ['boolean option', true, undefined, undefined, undefined, true, true],
      ['object option', { enabled: true }, undefined, undefined, undefined, true, true],
      ['boolean disabled', false, undefined, undefined, undefined, false, false],
      ['object disabled', { enabled: false }, undefined, undefined, undefined, false, false],
      ['unconfigured', undefined, undefined, undefined, undefined, false, false],
      ['environment true', undefined, 'true', undefined, undefined, true, true],
      ['environment one', undefined, '1', undefined, undefined, true, true],
      ['environment false', undefined, 'false', undefined, undefined, false, false],
      ['option overrides false environment', true, 'false', undefined, undefined, true, true],
      ['option overrides true environment', false, 'true', undefined, undefined, false, false],
      ['wrapper disabled', true, undefined, false, undefined, true, false],
      ['wrapper enabled', true, undefined, true, undefined, true, true],
      ['plugin disabled', true, undefined, undefined, false, true, false],
      ['wrapper overrides disabled plugin', true, undefined, true, false, true, true],
      ['wrapper disables enabled plugin', true, undefined, false, true, true, false],
      ['wrapper cannot activate core AppSec', false, undefined, true, undefined, false, false],
    ]) {
      it(`uses resolved subscriptions and Lambda overrides: ${name}, shim=${useShim}`, async () => {
        if (env !== undefined) process.env.DD_APPSEC_ENABLED = env
        await initialize(appsec)
        assert.strictEqual(start.hasSubscribers, enabled)
        assert.strictEqual(end.hasSubscribers, enabled)
        if (plugin !== undefined) tracer.use('aws-lambda', { appsecEnabled: plugin })
        const requests = []
        const responses = []
        // Observe only when core subscribers already exist, so observation cannot activate the path.
        if (enabled) {
          subscribe(start, packet => requests.push(packet))
          subscribe(end, packet => responses.push(packet))
        }
        const result = { statusCode: 200 }
        const config = { injectLogContext: false }
        if (wrapper !== undefined) config.appsecEnabled = wrapper
        const handler = sinon.stub().returns(result)
        const binding = useShim
          ? {
              defaultConfig: { ...sourceDefaults },
              datadogLambdaVersion: '12.144.0',
              getEnvValue: (key, fallback) => process.env[key] ?? fallback,
            }
          : undefined
        const wrapped = facade.wrap(handler, config, binding)
        assert.strictEqual(await wrapped(event(), { ...context }), result)
        sinon.assert.calledOnce(handler)
        const invocation = assertExactlyOneLambdaSpan(traces)
        assert.strictEqual(requests.length, inspect ? 1 : 0)
        assert.strictEqual(responses.length, inspect ? 1 : 0)
        assert.strictEqual(waf.run.called, inspect)
        assert.strictEqual(waf.disposeContext.callCount, inspect ? 1 : 0)
        assert.strictEqual(reporter.finishRequest.callCount, inspect ? 1 : 0)
        if (inspect) {
          assert.strictEqual(invocation.meta['appsec.event'], 'true')
          assert.strictEqual(typeof invocation.metrics['_dd.appsec.waf.duration'], 'number')
          assert.strictEqual(responses[0].span, requests[0].span)
          sinon.assert.calledOnceWithExactly(waf.disposeContext, waf.run.firstCall.args[1])
        } else {
          assert.strictEqual(invocation.metrics['_dd.appsec.enabled'], undefined)
        }
      })
    }
  }

  for (const useShim of [false, true]) {
    it(`follows live AppSec subscriptions and current parent graphs, shim=${useShim}`, async () => {
      await initialize(false, false)
      const appsec = require('../../src/appsec')
      const lookup = require('node:util').promisify(require('node:dns').lookup)
      const spans = []
      const finished = new Set()
      subscribe(dc.channel('dd-trace:span:start'), ({ span }) => {
        assert.strictEqual(finished.has(span.context()._parentId?.toString(10)), false)
        spans.push(span)
      })
      subscribe(dc.channel('dd-trace:span:finish'), span => finished.add(span.context().toSpanId()))
      let call = 0
      const result = { statusCode: 200 }
      const wrapped = facade.wrap(() => tracer.trace('customer', async () => {
        await lookup('localhost', { family: 4 })
        return result
      }), {
        injectLogContext: false,
        createInferredSpan: true,
        traceExtractor: async () => ({
          traceId: String(8000 + call), parentId: String(9000 + call++), sampleMode: 2, source: 'event',
        }),
      }, useShim
        ? {
            defaultConfig: { ...sourceDefaults },
            datadogLambdaVersion: '12.144.0',
            getEnvValue: (key, fallback) => process.env[key] ?? fallback,
          }
        : undefined)
      for (const [index, enabled] of [false, true, false, true].entries()) {
        if (enabled) appsec.enable(getConfigFresh({ appsec: true }))
        else appsec.disable()
        // WAF enable/disable replaces its exported methods, so observe the current implementation.
        const dispose = sinon.spy(waf, 'disposeContext')
        traces.length = 0
        spans.length = 0
        assert.strictEqual(await wrapped(event(index === 1), { ...context }), result)
        const invocation = assertExactlyOneLambdaSpan(traces)
        const all = traces.flat()
        const inferred = all.find(span => span.name === 'aws.httpapi')
        const child = all.find(span => span.name === 'customer')
        const dns = all.filter(span => span.name === 'dns.lookup')
        assert.strictEqual(invocation.trace_id.toString(10), String(8000 + index))
        assert.strictEqual(inferred.parent_id.toString(10), String(9000 + index))
        assert.strictEqual(invocation.parent_id.toString(10), inferred.span_id.toString(10))
        assert.strictEqual(child.parent_id.toString(10), invocation.span_id.toString(10))
        assert.strictEqual(dns.length, 1)
        assert.strictEqual(dns[0].parent_id.toString(10), child.span_id.toString(10))
        for (const span of spans) assert.notStrictEqual(span._duration, undefined)
        assert.strictEqual(dispose.callCount, enabled ? 1 : 0)
        assert.strictEqual(reporter.finishRequest.callCount, index < 1 ? 0 : index < 3 ? 1 : 2)
        dispose.restore()
        assert.strictEqual(invocation.meta['appsec.event'], index === 1 ? 'true' : undefined)
      }
    })
  }
})
