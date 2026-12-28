'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const sinon = require('sinon')

const istanbul = require('../../../../vendor/dist/istanbul-lib-coverage')
const { addCoverageBackfillUntestedFiles } = require('../../../datadog-instrumentations/src/jest/coverage-backfill')

/**
 * @param {sinon.SinonStub[]} transforms
 * @param {string[]} [files]
 */
async function backfill (transforms, files = [__filename]) {
  const coverageMap = istanbul.createCoverageMap()
  const coverageData = istanbul.createFileCoverage(__filename).data
  const dependencies = {
    '@jest/transform': { createScriptTransformer: async config => config },
    'istanbul-lib-coverage': istanbul,
    'istanbul-lib-instrument': { readInitialCoverage: code => code === 'instrumented' && { coverageData } },
  }
  await addCoverageBackfillUntestedFiles({
    coverageMap,
    rootDir: __dirname,
    coverageBackfillFiles: files,
    testContexts: transforms.map(transformSourceAsync => ({ config: { transformSourceAsync } })),
    getCoverageBackfillRequire: () => name => dependencies[name],
  })
  return coverageMap.files()
}

describe('Jest coverage backfill', () => {
  it('processes files in parallel and stops at the first matching project per file', async () => {
    const other = require.resolve('../../../datadog-instrumentations/src/jest/coverage-backfill')
    const first = sinon.stub().resolves({ code: '' })
    first.withArgs(__filename).resolves({ code: 'instrumented' })
    const code = `var coverageData = ${JSON.stringify(istanbul.createFileCoverage(other))}`
    const second = sinon.stub().resolves({ code })
    const last = sinon.stub().resolves({ code: 'instrumented' })

    const files = await backfill([first, second, last], [other, __filename])

    assert.deepStrictEqual(files, [other, __filename])
    sinon.assert.calledTwice(first)
    assert.deepStrictEqual(second.args.map(([file]) => file), [other])
    assert.ok(first.secondCall.calledBefore(second.firstCall))
    sinon.assert.notCalled(last)
  })

  it('falls through synchronous throws, rejections and missing coverage', async () => {
    const throws = sinon.stub().throws()
    const rejects = sinon.stub().rejects()
    const missing = sinon.stub().resolves({ code: 'plain' })
    const succeeds = sinon.stub().resolves({ code: 'instrumented' })

    assert.deepStrictEqual(await backfill([throws, rejects, missing, succeeds]), [__filename])
    sinon.assert.callOrder(throws, rejects, missing, succeeds)
  })

  it('leaves the map empty when no project supplies coverage', async () => {
    const files = await backfill([sinon.stub().resolves({ code: 'plain' }), sinon.stub().rejects()])
    assert.deepStrictEqual(files, [])
  })
})
