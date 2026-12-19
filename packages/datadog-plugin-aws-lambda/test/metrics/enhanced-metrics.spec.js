'use strict'

const assert = require('node:assert/strict')

const { afterEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noCallThru()
const sinon = require('sinon')

function load (cold = true, proactive = false) {
  return proxyquire('../../src/metrics/enhanced-metrics', {
    '../../../dd-trace/src/lambda/cold-start': {
      didFunctionColdStart: () => cold,
      isProactiveInitialization: () => proactive,
    },
  })
}

describe('Lambda enhanced metric source contracts', () => {
  afterEach(() => sinon.restore())

  for (const major of [18, 20, 22, 24, 26]) {
    it(`preserves the shipped Node ${major} runtime tag`, () => {
      sinon.stub(process, 'version').value(`v${major}.1.0`)
      assert.strictEqual(load().getRuntimeTag(), `runtime:nodejs${major}.x`)
    })
  }

  it('returns null for an unrecognized runtime', () => {
    sinon.stub(process, 'version').value('v6.2.3')
    assert.strictEqual(load().getRuntimeTag(), null)
  })

  const context = {
    invokedFunctionArn: 'arn:aws:lambda:us-east-1:123497598159:function:my-test-lambda',
    memoryLimitInMB: '128',
  }
  it('preserves the exact source context/version/runtime tag order', () => {
    sinon.stub(process, 'version').value('v20.19.0')
    assert.deepStrictEqual(load().getEnhancedMetricTags(context, 'X.X.X'), [
      'region:us-east-1', 'account_id:123497598159', 'functionname:my-test-lambda',
      'resource:my-test-lambda', 'memorysize:128', 'cold_start:true', 'datadog_lambda:vX.X.X', 'runtime:nodejs20.x',
    ])
  })

  it('retains local context tags without an ARN', () => {
    sinon.stub(process, 'version').value('v20.19.0')
    assert.deepStrictEqual(load().getEnhancedMetricTags({ functionName: 'local', memoryLimitInMB: '128' }, 'X'), [
      'functionname:local', 'memorysize:128', 'cold_start:true', 'datadog_lambda:vX', 'runtime:nodejs20.x',
    ])
  })

  it('retains proactive tags in source order and resets them for warm state', () => {
    sinon.stub(process, 'version').value('v20.19.0')
    assert.deepStrictEqual(load(false, true).getEnhancedMetricTags(undefined, 'X'), [
      'cold_start:false', 'proactive_initialization:true', 'datadog_lambda:vX', 'runtime:nodejs20.x',
    ])
    assert.deepStrictEqual(load(false).getEnhancedMetricTags(undefined, 'X'), [
      'cold_start:false', 'datadog_lambda:vX', 'runtime:nodejs20.x',
    ])
  })

  it('uses the same ARN alias and executed-version behavior as invocation helpers', () => {
    const tags = load().getEnhancedMetricTags({
      ...context,
      invokedFunctionArn: context.invokedFunctionArn + ':production',
      functionVersion: '7',
    }, 'X')
    assert.ok(tags.includes('resource:my-test-lambda:production'))
    assert.ok(tags.includes('executedversion:7'))
  })

  it('does not invent a shim version when the private caller supplies none', () => {
    assert.strictEqual(load().getEnhancedMetricTags().some(tag => tag.startsWith('datadog_lambda:')), false)
  })

  for (const [method, args, name, value] of [
    ['incrementInvocationsMetric', [], 'invocations', 1],
    ['incrementErrorsMetric', [], 'errors', 1],
    ['incrementBatchItemFailureMetric', [3], 'batch_item_failures', 3],
  ]) {
    it(`sends ${name} with forceAsync and the complete tag set`, () => {
      const sendDistributionMetric = sinon.spy()
      const helper = load()
      helper[method]({ sendDistributionMetric }, ...args, context, 'X')
      sinon.assert.calledOnceWithExactly(sendDistributionMetric,
        `aws.lambda.enhanced.${name}`, value, true, ...helper.getEnhancedMetricTags(context, 'X'))
    })
  }
})
