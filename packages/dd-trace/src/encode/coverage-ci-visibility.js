'use strict'
const { MsgpackChunk, MAX_SIZE: MAX_CHUNK_SIZE } = require('../msgpack')

const {
  distributionMetric,
  TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
  TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT,
} = require('../ci-visibility/telemetry')
const log = require('../log')
const FormData = require('../exporters/common/form-data')
const { AgentEncoder } = require('./0.4')

const COVERAGE_PAYLOAD_VERSION = 2
const COVERAGE_KEYS_LENGTH = 2
// Writers flush on a timer, so without a size limit a short test run sends all of its coverage at exit, in one
// request the run waits for.
const SOFT_LIMIT = 1024 * 1024 // 1 MiB

function getBitmapBuffer (bitmap) {
  if (!bitmap) return
  if (Buffer.isBuffer(bitmap)) return bitmap
  // Test workers send bitmaps as base64.
  if (typeof bitmap === 'string') return Buffer.from(bitmap, 'base64')
  if (ArrayBuffer.isView(bitmap)) {
    return Buffer.from(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength)
  }
  if (bitmap.type === 'Buffer' && Array.isArray(bitmap.data)) {
    return Buffer.from(bitmap.data)
  }
}

class CoverageCIVisibilityEncoder extends AgentEncoder {
  #writer
  // Serialization time in milliseconds -> number of queued records that took it. With per-test coverage there is a
  // record per test, so the times are reported once per payload rather than with a telemetry call per record.
  #serializationMsCounts = new Map()

  constructor (writer) {
    super(...arguments)
    this.#writer = writer
    this._coverageBytes = new MsgpackChunk()
    this.form = new FormData()
    this._coveragesCount = 0
    this.reset()
  }

  count () {
    return this._coveragesCount
  }

  encode (coverage) {
    const startTime = Date.now()

    this._coveragesCount++
    try {
      this.encodeCodeCoverage(this._coverageBytes, coverage)
    } catch (error) {
      if (error.code !== 'ERR_MSGPACK_CHUNK_OVERFLOW') throw error
      // The coverage payload hit the chunk cap. `_coverageBytes` may
      // hold a partial entry and a stale `coverages` array prefix. Drop
      // the whole queued payload so the next encode starts from a clean
      // state; the parent `AgentEncoder` does the equivalent for its own
      // bytes / string cache via the inherited `_reset()`.
      const dropped = this._coveragesCount
      this.reset()
      log.error(
        'Coverage encoder reset after exceeding the %d byte chunk cap; dropped %d coverage(s)',
        MAX_CHUNK_SIZE,
        dropped
      )
      return
    }

    const serializationMs = Date.now() - startTime
    this.#serializationMsCounts.set(serializationMs, (this.#serializationMsCounts.get(serializationMs) ?? 0) + 1)

    if (this._coverageBytes.length > SOFT_LIMIT) {
      this.#writer.flush()
    }
  }

  encodeCodeCoverage (bytes, coverage) {
    let keysLength = 2
    if (coverage.suiteId) keysLength++
    if (coverage.testId) keysLength++
    if (coverage.shared) keysLength++
    if (coverage.parser) keysLength++

    bytes.writeMapPrefix(keysLength)
    this._encodeString(bytes, 'test_session_id')
    this._encodeId(bytes, coverage.sessionId)
    if (coverage.suiteId) {
      this._encodeString(bytes, 'test_suite_id')
      this._encodeId(bytes, coverage.suiteId)
    }
    if (coverage.testId) {
      this._encodeString(bytes, 'span_id')
      this._encodeId(bytes, coverage.testId)
    }
    // Which part of the process-wide record that belongs to no test: 'init', 'suiteSetup' or 'unowned'.
    if (coverage.shared) {
      this._encodeString(bytes, 'shared')
      this._encodeString(bytes, coverage.shared)
    }
    // The parser the producing process instruments with, or its parent's for code the parent instrumented for it:
    // 'oxc-binding', 'oxc-parser', 'meriyah', or 'none' while neither has parsed anything for it.
    if (coverage.parser) {
      this._encodeString(bytes, 'parser')
      this._encodeString(bytes, coverage.parser)
    }
    this._encodeString(bytes, 'files')
    bytes.writeArrayPrefix(coverage.files)
    for (const file of coverage.files) {
      const filename = typeof file === 'string' ? file : file.filename
      const bitmap = getBitmapBuffer(file.bitmap)
      bytes.writeMapPrefix(bitmap ? 2 : 1)
      this._encodeString(bytes, 'filename')
      this._encodeString(bytes, filename)
      if (bitmap) {
        this._encodeString(bytes, 'bitmap')
        bytes.writeBin(bitmap)
      }
    }
  }

  reset () {
    // A payload ends here whether it was sent or dropped, so each record's time is reported exactly once.
    this.#reportSerializationTimes()
    this._reset()
    if (this._coverageBytes) {
      this._coverageBytes.reset()
    }
    this._coveragesCount = 0
    this._encodePayloadStart(this._coverageBytes)
  }

  #reportSerializationTimes () {
    for (const [serializationMs, count] of this.#serializationMsCounts) {
      distributionMetric(
        TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
        { endpoint: 'code_coverage' },
        serializationMs,
        count
      )
    }
    this.#serializationMsCounts.clear()
  }

  _encodePayloadStart (bytes) {
    const payload = {
      version: COVERAGE_PAYLOAD_VERSION,
    }
    bytes.writeMapPrefix(COVERAGE_KEYS_LENGTH)
    this._encodeString(bytes, 'version')
    bytes.writeInteger(payload.version)
    this._encodeString(bytes, 'coverages')
    // Get offset of the coverages list to update the length of the array when calling `makePayload`
    this._coveragesOffset = bytes.length
    bytes.reserve(5)
  }

  makePayload () {
    distributionMetric(TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT, { endpoint: 'code_coverage' }, this._coveragesCount)
    const bytes = this._coverageBytes

    const coveragesOffset = this._coveragesOffset
    const coveragesCount = this._coveragesCount

    // update with number of coverages
    bytes.buffer[coveragesOffset] = 0xDD
    bytes.buffer[coveragesOffset + 1] = coveragesCount >> 24
    bytes.buffer[coveragesOffset + 2] = coveragesCount >> 16
    bytes.buffer[coveragesOffset + 3] = coveragesCount >> 8
    bytes.buffer[coveragesOffset + 4] = coveragesCount

    const traceSize = bytes.length
    const buffer = Buffer.allocUnsafe(traceSize)

    bytes.buffer.copy(buffer, 0, 0, bytes.length)

    this.form.append(
      'coverage1',
      buffer,
      {
        filename: 'coverage1.msgpack',
        contentType: 'application/msgpack',
      }
    )
    this.form.append(
      'event',
      // The intake requires a populated dictionary here. Simply having {} is not valid.
      // We use dummy: true but any other key/value pair would be valid.
      JSON.stringify({ dummy: true }),
      { filename: 'event.json', contentType: 'application/json' }
    )

    const form = this.form

    this.form = new FormData()
    this.reset()

    return form
  }
}

module.exports = { CoverageCIVisibilityEncoder }
