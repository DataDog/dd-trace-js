'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const id = require('../../src/id')
const { MAX_SIZE, OverflowError } = require('../../src/msgpack')

/**
 * @typedef {{
 *   version: number,
 *   coverages: {
 *     test_session_id: number,
 *     test_suite_id?: number,
 *     span_id?: number,
 *     files: { filename: string, bitmap?: Uint8Array }[]
 *   }[] }
 * } CoverageObject
 */

describe('coverage-ci-visibility', () => {
  let CoverageCIVisibilityEncoder
  let encoder
  let logger
  let formattedCoverage, formattedCoverage2, formattedCoverageTest

  beforeEach(() => {
    logger = {
      debug: sinon.stub(),
    }
    ;({ CoverageCIVisibilityEncoder } = proxyquire('../../src/encode/coverage-ci-visibility', {
      '../log': logger,
    }))
    encoder = new CoverageCIVisibilityEncoder()

    formattedCoverage = {
      sessionId: id('1'),
      suiteId: id('2'),
      files: [{
        filename: 'file.js',
        bitmap: Buffer.from([0, 0, 0, 0x40, 0x01, 0x60]),
      }],
    }
    formattedCoverage2 = {
      sessionId: id('3'),
      suiteId: id('4'),
      files: ['file2.js'],
    }
    formattedCoverageTest = {
      sessionId: id('5'),
      suiteId: id('6'),
      testId: id('7'),
      files: ['file3.js'],
    }
  })

  it('should encode a form', () => {
    encoder.encode(formattedCoverage)
    encoder.encode(formattedCoverage2)

    const form = encoder.makePayload()

    assert.match(form._data[0], /^--/)
    assertObjectContains(
      form._data,
      [
        'Content-Disposition: form-data; name="coverage1"; filename="coverage1.msgpack"\r\n',
        // TODO: The double line breaks seem to be a mistake
        'Content-Type: application/msgpack\r\n\r\n',
      ]
    )
    const decodedCoverages = /** @type {CoverageObject} */ (msgpack.decode(form._data[3]))

    assert.strictEqual(decodedCoverages.version, 2)
    assert.strictEqual(decodedCoverages.coverages.length, 2)
    assertObjectContains(decodedCoverages.coverages[0], { test_session_id: 1, test_suite_id: 2 })
    assert.strictEqual(decodedCoverages.coverages[0].files[0].filename, 'file.js')
    assert.strictEqual(Buffer.from(decodedCoverages.coverages[0].files[0].bitmap).toString('base64'), 'AAAAQAFg')

    assertObjectContains(decodedCoverages.coverages[1], { test_session_id: 3, test_suite_id: 4 })
    assert.deepStrictEqual(decodedCoverages.coverages[1].files[0], { filename: 'file2.js' })
  })

  it('should report its count', () => {
    assert.strictEqual(encoder.count(), 0)

    encoder.encode(formattedCoverage)

    assert.strictEqual(encoder.count(), 1)

    encoder.encode(formattedCoverage)

    assert.strictEqual(encoder.count(), 2)
  })

  it('should reset after making a payload', () => {
    encoder.encode(formattedCoverage)
    encoder.makePayload()

    assert.strictEqual(encoder.count(), 0)
  })

  it('drops the queued payload and logs when the chunk cap fires mid-encode', () => {
    logger.error = sinon.stub()
    // Coverage uses its own `_coverageBytes` chunk rather than the parent's
    // `_traceBytes`, so the cap throw skipped the `AgentEncoder.encode`
    // catch path entirely and escaped to the host process. The regression
    // pins that the local catch in `CoverageCIVisibilityEncoder.encode`
    // drops the queued payload instead of throwing.
    encoder.encode(formattedCoverage)
    assert.strictEqual(encoder.count(), 1)

    const originalReserve = encoder._coverageBytes.reserve.bind(encoder._coverageBytes)
    let triggered = false
    sinon.stub(encoder._coverageBytes, 'reserve').callsFake(function (size) {
      if (triggered) return originalReserve(size)
      triggered = true
      throw new OverflowError(MAX_SIZE + 1)
    })

    encoder.encode(formattedCoverage2)

    assert.strictEqual(encoder.count(), 0, 'queued payload must be dropped on overflow')
    sinon.assert.calledOnce(logger.error)
  })

  it('rethrows non-overflow encode errors', () => {
    sinon.stub(encoder._coverageBytes, 'reserve').throws(new Error('not an overflow'))

    assert.throws(() => encoder.encode(formattedCoverage), /not an overflow/)
  })

  it('should be able to make multiple payloads', () => {
    let form, decodedCoverages
    encoder.encode(formattedCoverage)
    form = encoder.makePayload()
    decodedCoverages = /** @type {CoverageObject} */ (msgpack.decode(form._data[3]))
    assert.strictEqual(decodedCoverages.version, 2)
    assert.strictEqual(decodedCoverages.coverages.length, 1)
    assertObjectContains(decodedCoverages.coverages[0], { test_session_id: 1, test_suite_id: 2 })

    encoder.encode(formattedCoverage2)
    form = encoder.makePayload()
    decodedCoverages = /** @type {CoverageObject} */ (msgpack.decode(form._data[3]))
    assert.strictEqual(decodedCoverages.version, 2)
    assert.strictEqual(decodedCoverages.coverages.length, 1)
    assertObjectContains(decodedCoverages.coverages[0], { test_session_id: 3, test_suite_id: 4 })
  })

  it('should be able to encode test coverages', () => {
    encoder.encode(formattedCoverageTest)

    const form = encoder.makePayload()

    assert.match(form._data[0], /^--/)
    assertObjectContains(
      form._data,
      [
        'Content-Disposition: form-data; name="coverage1"; filename="coverage1.msgpack"\r\n',
        'Content-Type: application/msgpack\r\n\r\n',
      ]
    )

    const decodedCoverages = /** @type {CoverageObject} */ (msgpack.decode(form._data[3]))

    assert.strictEqual(decodedCoverages.version, 2)
    assert.strictEqual(decodedCoverages.coverages.length, 1)
    assertObjectContains(decodedCoverages.coverages[0], { test_session_id: 5, test_suite_id: 6, span_id: 7 })
    assert.deepStrictEqual(decodedCoverages.coverages[0].files[0], { filename: 'file3.js' })
  })

  it('should be able to encode session executable line coverage', () => {
    encoder.encode({
      sessionId: id('8'),
      files: [{
        filename: 'file4.js',
        bitmap: Buffer.from([0x80]),
      }],
    })

    const form = encoder.makePayload()
    const decodedCoverages = /** @type {CoverageObject} */ (msgpack.decode(form._data[3]))

    assert.strictEqual(decodedCoverages.coverages.length, 1)
    assertObjectContains(decodedCoverages.coverages[0], { test_session_id: 8 })
    assert.ok(!('test_suite_id' in decodedCoverages.coverages[0]))
    assert.strictEqual(decodedCoverages.coverages[0].files[0].filename, 'file4.js')
    assert.strictEqual(Buffer.from(decodedCoverages.coverages[0].files[0].bitmap).toString('base64'), 'gA==')
  })

  it('flushes when the coverage buffer exceeds the soft limit', () => {
    const measureEncoder = new CoverageCIVisibilityEncoder()
    measureEncoder.encode(formattedCoverage)
    const encodedLength = Math.max(measureEncoder._coverageBytes.length, measureEncoder._stringBytes.length)

    const atLimitWriter = { flush: sinon.spy() }
    const atLimitEncoder = new CoverageCIVisibilityEncoder(atLimitWriter, encodedLength)
    atLimitEncoder.encode(formattedCoverage)
    sinon.assert.notCalled(atLimitWriter.flush)

    // A second encode pushes the accumulated payload past the soft limit.
    atLimitEncoder.encode(formattedCoverage2)
    sinon.assert.calledOnce(atLimitWriter.flush)

    const overLimitWriter = { flush: sinon.spy() }
    const overLimitEncoder = new CoverageCIVisibilityEncoder(overLimitWriter, encodedLength - 1)
    overLimitEncoder.encode(formattedCoverage)
    sinon.assert.calledOnce(overLimitWriter.flush)
  })

  it('does not pin previous _stringBytes buffers in the cache after a resize', () => {
    const initialBuffer = encoder._stringBytes.buffer
    const longSuffix = 'x'.repeat(80)
    const files = []
    for (let i = 0; i < 15000; i++) {
      files.push(`file_${i}_${longSuffix}.js`)
    }

    encoder.encode({
      sessionId: id('1'),
      suiteId: id('2'),
      files,
    })

    const finalBuffer = encoder._stringBytes.buffer
    assert.notStrictEqual(initialBuffer, finalBuffer, '_stringBytes must have resized for this test to be meaningful')
    for (const key of Object.keys(encoder._stringMap)) {
      assert.strictEqual(encoder._stringMap[key].buffer, finalBuffer.buffer)
    }
  })
})
