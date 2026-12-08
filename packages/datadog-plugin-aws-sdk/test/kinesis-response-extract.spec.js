'use strict'

const assert = require('node:assert/strict')
const { Buffer } = require('node:buffer')

const { afterEach, describe, it } = require('mocha')
const sinon = require('sinon')

const log = require('../../dd-trace/src/log')
const Kinesis = require('../src/services/kinesis')

/**
 * @param {(format: string, carrier: unknown) => unknown} [extract]
 */
function buildPlugin (extract = () => 'extracted-ctx') {
  const tracer = { extract }
  return new Kinesis(tracer, {})
}

describe('Kinesis plugin responseExtract', () => {
  afterEach(() => {
    sinon.restore()
  })

  it('extracts trace context from a JSON record with _datadog', () => {
    const errorStub = sinon.stub(log, 'error')
    const datadog = { 'x-datadog-trace-id': '123', 'x-datadog-parent-id': '456' }
    const plugin = buildPlugin((format, carrier) => {
      assert.strictEqual(format, 'text_map')
      assert.deepStrictEqual(carrier, datadog)
      return 'parent-span-context'
    })

    const result = plugin.responseExtract(
      {},
      'getRecords',
      { Records: [{ Data: Buffer.from(JSON.stringify({ _datadog: datadog })) }] }
    )

    assert.deepStrictEqual(result, {
      maybeChildOf: 'parent-span-context',
      parsedAttributes: datadog,
    })
    assert.strictEqual(errorStub.called, false)
  })

  it('returns undefined without logging an error for non-JSON payloads', () => {
    const errorStub = sinon.stub(log, 'error')
    const plugin = buildPlugin()

    const result = plugin.responseExtract(
      {},
      'getRecords',
      { Records: [{ Data: Buffer.from('not-json-binary-payload') }] }
    )
    const malformed = plugin.responseExtract(
      {},
      'getRecords',
      { Records: [{ Data: Buffer.from('{not valid json') }] }
    )

    assert.strictEqual(result, undefined)
    assert.strictEqual(malformed, undefined)
    assert.strictEqual(errorStub.called, false)
  })

  it('returns undefined without logging an error for JSON primitives or missing Data', () => {
    const errorStub = sinon.stub(log, 'error')
    const plugin = buildPlugin()

    assert.strictEqual(
      plugin.responseExtract({}, 'getRecords', { Records: [{ Data: Buffer.from('null') }] }),
      undefined
    )
    assert.strictEqual(
      plugin.responseExtract({}, 'getRecords', { Records: [{ Data: Buffer.from('42') }] }),
      undefined
    )
    assert.strictEqual(
      plugin.responseExtract({}, 'getRecords', { Records: [{}] }),
      undefined
    )
    assert.strictEqual(errorStub.called, false)
  })

  it('logs an error if tracer.extract throws', () => {
    const err = new Error('extract boom')
    const errorStub = sinon.stub(log, 'error')
    const plugin = buildPlugin(() => { throw err })

    const result = plugin.responseExtract(
      {},
      'getRecords',
      { Records: [{ Data: Buffer.from(JSON.stringify({ _datadog: { a: '1' } })) }] }
    )

    assert.strictEqual(result, undefined)
    assert.strictEqual(errorStub.calledOnceWithExactly('Kinesis error extracting response', err), true)
  })
})
