'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const ColdStartTracer = require('../src/cold-start-tracer')

function tree () {
  return [{
    id: 'handler',
    filename: '/var/task/handler.js',
    startTime: 1,
    endTime: 6,
    children: [
      { id: 'myChildModule', filename: '/opt/nodejs/node_modules/my-child-module.js', startTime: 2, endTime: 3 },
      { id: 'myCoreModule', filename: 'http', startTime: 4, endTime: 5 },
      { id: 'aws-sdk', filename: '/var/runtime/aws-sdk', startTime: 4, endTime: 5 },
    ],
  }]
}

function render (nodes, overrides = {}) {
  const calls = []
  const parent = { id: 'invocation' }
  const tracer = {
    startSpan (name, options) {
      const span = { id: calls.length, finish: end => { call.end = end } }
      const call = { name, options, span }
      calls.push(call)
      return span
    },
  }
  new ColdStartTracer(tracer, {
    parentSpan: parent,
    lambdaFunctionName: 'my-function-name',
    currentSpanStartTime: 500,
    minDuration: 1,
    ignoreLibs: '',
    isColdStart: true,
    ...overrides,
  }).trace(nodes)
  return { calls, parent }
}

describe('Lambda cold-start tree conversion', () => {
  it('preserves the source trace-tree spans, tags, explicit times and parents', () => {
    const { calls, parent } = render(tree())
    assert.deepStrictEqual(calls.map(c => c.name), [
      'aws.lambda.load', 'aws.lambda.require', 'aws.lambda.require_layer',
      'aws.lambda.require_core_module', 'aws.lambda.require_runtime',
    ])
    assert.deepStrictEqual(calls[0].options.tags, {
      service: 'aws.lambda',
      operation_name: 'aws.lambda.require',
      resource_names: 'my-function-name',
      'resource.name': 'my-function-name',
    })
    assert.strictEqual(calls[0].options.childOf, parent)
    assert.strictEqual(calls[0].options.startTime, 1)
    assert.strictEqual(calls[0].end, 6)
    for (const [index, node] of [tree()[0], ...tree()[0].children].entries()) {
      const call = calls[index + 1]
      assert.deepStrictEqual(call.options.tags, {
        service: 'aws.lambda',
        operation_name: call.name,
        resource_names: node.id,
        'resource.name': node.id,
        filename: node.filename,
      })
      assert.strictEqual(call.options.startTime, node.startTime)
      assert.strictEqual(call.end, node.endTime)
      assert.strictEqual(call.options.childOf, calls[index === 0 ? 0 : 1].span)
    }
  })

  it('preserves the source exact skip IDs and skips their entire subtrees', () => {
    const { calls } = render(tree(), { ignoreLibs: 'myChildModule,myCoreModule' })
    assert.deepStrictEqual(calls.map(c => c.name), ['aws.lambda.load', 'aws.lambda.require',
      'aws.lambda.require_runtime'])
    assert.strictEqual(render(tree(), { ignoreLibs: 'handler' }).calls.length, 1)
    assert.strictEqual(render(tree(), { ignoreLibs: ' handler' }).calls.length, 5)
  })

  it('preserves the source lazy-import behavior without a second load span', () => {
    const { calls, parent } = render(tree(), { isColdStart: false })
    assert.strictEqual(calls.length, 4)
    assert.strictEqual(calls[0].name, 'aws.lambda.require')
    assert.strictEqual(calls[0].options.childOf, parent)
  })

  for (const [duration, expected] of [[0, 0], [1, 1], [2, 2]]) {
    it(`preserves the source threshold boundary for duration ${duration}`, () => {
      const nodes = [{
        id: 'parent',
        filename: '/var/task/parent.js',
        startTime: 0,
        endTime: duration,
        children: [{ id: 'child', filename: 'http', startTime: 0, endTime: 1 }],
      }]
      assert.strictEqual(render(nodes, { isColdStart: false }).calls.length, expected)
    })
  }

  it('clips only the load span to invocation start and leaves module timestamps unchanged', () => {
    const { calls } = render(tree(), { currentSpanStartTime: 4 })
    assert.strictEqual(calls[0].end, 4)
    assert.strictEqual(calls[1].end, 6)
  })

  it('omits childOf for the source parentless case', () => {
    assert.strictEqual(Object.hasOwn(render(tree(), { parentSpan: undefined }).calls[0].options, 'childOf'), false)
  })
})
