'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

require('../../../setup/core')
const {
  CoverageFileEncoder,
  decodeCoverageFiles,
} = require('../../../../src/ci-visibility/exporters/test-worker/coverage-files')
const { CoverageCIVisibilityEncoder } = require('../../../../src/encode/coverage-ci-visibility')
const id = require('../../../../src/id')

function createRecords () {
  return [
    {
      sessionId: '1',
      testId: '2',
      files: [{ filename: 'a.js', bitmap: Buffer.from([0x80]) }, { filename: 'b.js', bitmap: Buffer.from([1, 2]) }],
    },
    {
      sessionId: '1',
      testId: '3',
      files: [
        { filename: 'a.js', bitmap: Buffer.from([0x80]) },
        { filename: 'b.js', bitmap: Buffer.from([1]) },
        { filename: 'c.js' },
        'd.js',
      ],
    },
    {
      sessionId: '1',
      shared: 'init',
      files: [{ filename: 'b.js', bitmap: Buffer.from([1, 2]) }, { filename: 'a.js', bitmap: Buffer.from([0x80]) }],
    },
  ]
}

// The records of createRecords as a test worker sent them before entries were numbered.
const recordsSentInFull = [
  {
    sessionId: '1',
    testId: '2',
    files: [{ filename: 'a.js', bitmap: 'gA==' }, { filename: 'b.js', bitmap: 'AQI=' }],
  },
  {
    sessionId: '1',
    testId: '3',
    files: [{ filename: 'a.js', bitmap: 'gA==' }, { filename: 'b.js', bitmap: 'AQ==' }, { filename: 'c.js' }, 'd.js'],
  },
  {
    sessionId: '1',
    shared: 'init',
    files: [{ filename: 'b.js', bitmap: 'AQI=' }, { filename: 'a.js', bitmap: 'gA==' }],
  },
]

/**
 * Encodes the records as a test worker does, and parses them as the main process does.
 *
 * @param {CoverageFileEncoder} encoder
 * @param {Array<{ files: Array<string | number | { filename: string, bitmap?: Uint8Array | string }> }>} records
 */
function sendToMainProcess (encoder, records) {
  for (const record of records) encoder.encode(record.files)
  return JSON.parse(JSON.stringify(records))
}

/**
 * Encodes the records the way the Jest plugin's main process does, and returns the msgpack bytes.
 *
 * @param {Array<{ sessionId: string, testId?: string, shared?: string, files: object[] }>} coverages
 */
function encodeForIntake (coverages) {
  const encoder = new CoverageCIVisibilityEncoder({ flush () {} })
  for (const coverage of coverages) {
    const formattedCoverage = { sessionId: id(coverage.sessionId), files: coverage.files }
    if (coverage.testId) formattedCoverage.testId = id(coverage.testId)
    if (coverage.shared) formattedCoverage.shared = coverage.shared
    encoder.encode(formattedCoverage)
  }
  return encoder.makePayload()._data[3]
}

describe('coverage files of test workers', () => {
  it('sends each entry already in the payload as its number', () => {
    const sent = sendToMainProcess(new CoverageFileEncoder(), createRecords())

    assert.deepStrictEqual(sent.map(record => record.files), [
      [{ filename: 'a.js', bitmap: 'gA==' }, { filename: 'b.js', bitmap: 'AQI=' }],
      [0, { filename: 'b.js', bitmap: 'AQ==' }, { filename: 'c.js' }, 'd.js'],
      [1, 0],
    ])
  })

  it('puts back every entry sent as a number', () => {
    const sent = sendToMainProcess(new CoverageFileEncoder(), createRecords())

    assert.deepStrictEqual(decodeCoverageFiles(sent), recordsSentInFull)
  })

  it('numbers the entries again after a reset', () => {
    const encoder = new CoverageFileEncoder()
    sendToMainProcess(encoder, createRecords())
    encoder.reset()

    const sent = sendToMainProcess(encoder, createRecords())

    assert.deepStrictEqual(sent[0].files, recordsSentInFull[0].files)
    assert.deepStrictEqual(decodeCoverageFiles(sent), recordsSentInFull)
  })

  it('gives the main process the same intake bytes as entries sent in full', () => {
    const sent = sendToMainProcess(new CoverageFileEncoder(), createRecords())

    assert.deepStrictEqual(encodeForIntake(decodeCoverageFiles(sent)), encodeForIntake(recordsSentInFull))
  })
})
