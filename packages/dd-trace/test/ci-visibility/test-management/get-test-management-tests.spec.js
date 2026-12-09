'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { promisify } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')

require('../../setup/core')

const {
  getTestManagementTests,
  parseTestManagementTestsResponse,
} = require('../../../src/ci-visibility/test-management/get-test-management-tests')
const getConfig = require('../../../src/config')
const {
  buildCacheKey,
  getCachePath,
  getLockPath,
} = require('../../../src/ci-visibility/requests/fs-cache')

const BASE_URL = 'http://localhost:8126'

const DEFAULT_PARAMS = {
  url: BASE_URL,
  isEvpProxy: false,
  evpProxyPrefix: '',
  isGzipCompatible: false,
  repositoryUrl: 'https://github.com/example/repo',
  commitMessage: 'fix tests',
  sha: 'abc123',
  commitHeadSha: '',
  commitHeadMessage: '',
  branch: 'main',
}

const TEST_MGMT_RESPONSE = {
  data: {
    attributes: {
      modules: {
        jest: {
          suites: {
            'suite1.spec.js': {
              tests: {
                'test one': { properties: { disabled: true } },
              },
            },
          },
        },
      },
    },
  },
}

function cacheKeyForParams (params) {
  const effectiveSha = params.commitHeadSha || params.sha
  const parts = [effectiveSha, params.repositoryUrl, params.branch]
  if (params.testManagementModule !== undefined) parts.push(params.testManagementModule)
  return buildCacheKey('test-mgmt', parts)
}

function cleanup (params) {
  const key = cacheKeyForParams(params)
  try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
  try { fs.unlinkSync(getLockPath(key)) } catch { /* ignore */ }
}

describe('get-test-management-tests', () => {
  beforeEach(() => {
    process.env.DD_API_KEY = 'test-api-key'
    getConfig().DD_API_KEY = 'test-api-key'
    process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = 'true'
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = true
    cleanup(DEFAULT_PARAMS)
  })

  afterEach(() => {
    delete process.env.DD_API_KEY
    getConfig().DD_API_KEY = undefined
    delete process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = false
    cleanup(DEFAULT_PARAMS)
    nock.cleanAll()
  })

  it('should fetch from API and return test management tests', (done) => {
    nock(BASE_URL)
      .post('/api/v2/test/libraries/test-management/tests', body => !Object.hasOwn(body.data.attributes, 'module'))
      .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

    getTestManagementTests(DEFAULT_PARAMS, (err, tests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(tests, TEST_MGMT_RESPONSE.data.attributes.modules)
      done()
    })
  })

  it('does not fetch test management tests without an API key', (done) => {
    getConfig().DD_API_KEY = undefined

    getTestManagementTests(DEFAULT_PARAMS, (error) => {
      assert.strictEqual(
        error.message,
        'Test management tests were not fetched because Datadog API key is not defined.'
      )
      done()
    })
  })

  it('should return cached data on second call without hitting API', (done) => {
    const scope = nock(BASE_URL)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

    getTestManagementTests(DEFAULT_PARAMS, (err, firstResult) => {
      assert.strictEqual(err, null)
      assert.ok(scope.isDone())

      const secondScope = nock(BASE_URL)
        .post('/api/v2/test/libraries/test-management/tests')
        .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

      getTestManagementTests(DEFAULT_PARAMS, (err, secondResult) => {
        assert.strictEqual(err, null)
        assert.deepStrictEqual(secondResult, firstResult)
        assert.strictEqual(secondScope.isDone(), false, 'API should NOT have been called on cache hit')
        done()
      })
    })
  })

  it('keeps module-scoped and unscoped responses in separate cache entries', async () => {
    const params = { ...DEFAULT_PARAMS, testManagementModule: 'vitest' }
    const vitestModules = { vitest: { suites: {} } }
    const getTests = promisify(getTestManagementTests)
    const path = '/api/v2/test/libraries/test-management/tests'

    cleanup(params)
    try {
      const requests = nock(BASE_URL)
        .post(path, body => !Object.hasOwn(body.data.attributes, 'module'))
        .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))
        .post(path, body => body.data.attributes.module === 'vitest')
        .reply(200, JSON.stringify({ data: { attributes: { modules: vitestModules } } }))

      assert.deepStrictEqual(await getTests(DEFAULT_PARAMS), TEST_MGMT_RESPONSE.data.attributes.modules)
      assert.deepStrictEqual(await getTests(params), vitestModules)
      requests.done()
      assert.deepStrictEqual(await getTests(DEFAULT_PARAMS), TEST_MGMT_RESPONSE.data.attributes.modules)
      assert.deepStrictEqual(await getTests(params), vitestModules)
    } finally {
      cleanup(params)
    }
  })

  it('should write cache and clean up lock after successful fetch', (done) => {
    nock(BASE_URL)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

    getTestManagementTests(DEFAULT_PARAMS, (err) => {
      assert.strictEqual(err, null)

      const key = cacheKeyForParams(DEFAULT_PARAMS)
      assert.ok(fs.existsSync(getCachePath(key)), 'cache file should exist')
      assert.strictEqual(fs.existsSync(getLockPath(key)), false, 'lock should be cleaned up')
      done()
    })
  })

  for (const [label, invalidData] of [
    ['a primitive', 'corrupt'],
    ['an array', []],
    ['non-object module', { jest: 'invalid' }],
    ['non-object suites', { jest: { suites: [] } }],
  ]) {
    it(`treats invalid cached test management tests (${label}) as a miss and falls back to the API`, (done) => {
      const key = cacheKeyForParams(DEFAULT_PARAMS)
      fs.writeFileSync(getCachePath(key), JSON.stringify({ timestamp: Date.now(), data: invalidData }), 'utf8')

      const scope = nock(BASE_URL)
        .post('/api/v2/test/libraries/test-management/tests')
        .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

      getTestManagementTests(DEFAULT_PARAMS, (err, tests) => {
        try {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(tests, TEST_MGMT_RESPONSE.data.attributes.modules)
          assert.strictEqual(scope.isDone(), true)
          done()
        } catch (assertErr) {
          done(assertErr)
        }
      })
    })
  }
})

describe('parseTestManagementTestsResponse', () => {
  it('returns modules from a raw backend response', () => {
    assert.deepStrictEqual(
      parseTestManagementTestsResponse(JSON.stringify(TEST_MGMT_RESPONSE)),
      TEST_MGMT_RESPONSE.data.attributes.modules
    )
  })

  it('validates test management tests response shape when requested', () => {
    assert.deepStrictEqual(
      parseTestManagementTestsResponse(JSON.stringify(TEST_MGMT_RESPONSE), { validateRequiredFields: true }),
      TEST_MGMT_RESPONSE.data.attributes.modules
    )
    assert.throws(
      () => parseTestManagementTestsResponse(
        JSON.stringify({ data: { attributes: {} } }),
        { validateRequiredFields: true }
      ),
      /Invalid test management tests response: missing modules/
    )
    assert.throws(
      () => parseTestManagementTestsResponse(
        JSON.stringify({ data: { attributes: { modules: { jest: {} } } } }),
        { validateRequiredFields: true }
      ),
      /Invalid test management tests response: module suites must be objects/
    )
  })
})
