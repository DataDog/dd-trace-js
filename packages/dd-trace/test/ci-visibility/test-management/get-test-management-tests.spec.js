'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { promisify } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')

require('../../setup/core')

const {
  buildCacheKey,
  getApiRequestCacheScope,
  getCachePath,
  getLockPath,
} = require('../../../src/ci-visibility/requests/fs-cache')
const {
  getTestManagementTests,
  parseTestManagementTestsResponse,
} = require('../../../src/ci-visibility/test-management/get-test-management-tests')
const getConfig = require('../../../src/config')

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
  const effectiveCommitMessage = params.commitHeadMessage || params.commitMessage
  const parts = [
    ...getApiRequestCacheScope({
      url: params.url,
      isEvpProxy: params.isEvpProxy,
      evpProxyPrefix: params.evpProxyPrefix,
    }),
    effectiveSha, params.repositoryUrl, params.branch, effectiveCommitMessage,
  ]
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

  it('keeps unscoped and different module responses in separate cache entries', async () => {
    const cases = [
      [DEFAULT_PARAMS, TEST_MGMT_RESPONSE.data.attributes.modules],
      [{ ...DEFAULT_PARAMS, testManagementModule: 'vitest' }, { vitest: { suites: {} } }],
      [{ ...DEFAULT_PARAMS, testManagementModule: 'mocha' }, { mocha: { suites: {} } }],
    ]
    const getTests = promisify(getTestManagementTests)
    const requests = nock(BASE_URL)

    try {
      for (const [params, modules] of cases) {
        cleanup(params)
        requests
          .post('/api/v2/test/libraries/test-management/tests',
            body => body.data.attributes.module === params.testManagementModule)
          .reply(200, JSON.stringify({ data: { attributes: { modules } } }))
        assert.deepStrictEqual(await getTests(params), modules)
      }

      requests.done()
      for (const [params, modules] of cases) {
        assert.deepStrictEqual(await getTests(params), modules)
      }
    } finally {
      for (const [params] of cases) cleanup(params)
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
    ['null test entry', { jest: { suites: { 'suite1.spec.js': { tests: { 'test one': null } } } } }],
    ['non-object test properties', {
      jest: { suites: { 'suite1.spec.js': { tests: { 'test one': { properties: null } } } } },
    }],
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

  it('isolates cached test management tests by URL, API key, commit message, and rejects missing API key', (done) => {
    const scope1 = nock(BASE_URL)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(TEST_MGMT_RESPONSE))

    getTestManagementTests(DEFAULT_PARAMS, (err) => {
      assert.strictEqual(err, null)
      assert.ok(scope1.isDone())

      const otherMsgParams = { ...DEFAULT_PARAMS, commitMessage: 'different commit message' }
      const msgScope = nock(BASE_URL)
        .post('/api/v2/test/libraries/test-management/tests')
        .reply(200, JSON.stringify({ data: { attributes: { modules: {} } } }))

      getTestManagementTests(otherMsgParams, (err, msgTests) => {
        assert.strictEqual(err, null)
        assert.deepStrictEqual(msgTests, {})
        assert.ok(msgScope.isDone())
        cleanup(otherMsgParams)

        const otherUrlParams = { ...DEFAULT_PARAMS, url: 'http://127.0.0.1:9126' }
        const urlScope = nock(otherUrlParams.url)
          .post('/api/v2/test/libraries/test-management/tests')
          .reply(200, JSON.stringify({ data: { attributes: { modules: {} } } }))

        getTestManagementTests(otherUrlParams, (err, urlTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(urlTests, {})
          assert.ok(urlScope.isDone())
          cleanup(otherUrlParams)

          getConfig().DD_API_KEY = 'other-api-key'
          const otherKeyScope = nock(BASE_URL)
            .post('/api/v2/test/libraries/test-management/tests')
            .reply(200, JSON.stringify({ data: { attributes: { modules: {} } } }))

          getTestManagementTests(DEFAULT_PARAMS, (err, keyTests) => {
            assert.strictEqual(err, null)
            assert.deepStrictEqual(keyTests, {})
            assert.ok(otherKeyScope.isDone())
            cleanup(DEFAULT_PARAMS)

            getConfig().DD_API_KEY = undefined
            getTestManagementTests(DEFAULT_PARAMS, (missingKeyErr) => {
              assert.strictEqual(
                missingKeyErr.message,
                'Test management tests were not fetched because Datadog API key is not defined.'
              )
              done()
            })
          })
        })
      })
    })
  })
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
