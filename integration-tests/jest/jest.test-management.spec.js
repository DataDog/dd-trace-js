'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { execSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { inspect } = require('node:util')

const satisfies = require('semifies')

const {
  assertObjectContains,
  createParallelIt,
  sandboxCwd,
  useSandbox,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
} = require('../helpers')
const {
  TEST_SUITE,
  TEST_STATUS,
  TEST_SOURCE_FILE,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_NAME,
  TEST_RETRY_REASON,
  TEST_SESSION_NAME,
  DD_TEST_IS_USER_PROVIDED_SERVICE,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_IS_MODIFIED,
  TEST_RETRY_REASON_TYPES,
  DD_CAPABILITIES_IMPACTED_TESTS,
  TEST_FINAL_STATUS,
  GIT_COMMIT_SHA,
  GIT_REPOSITORY_URL,
  ITR_CORRELATION_ID,
  TEST_PARAMETERS,
} = require('../../packages/dd-trace/src/plugins/util/test')
const { TELEMETRY_COVERAGE_UPLOAD } = require('../../packages/dd-trace/src/ci-visibility/telemetry')
const { ERROR_MESSAGE } = require('../../packages/dd-trace/src/constants')
const { getBabelDependencies } = require('./babel-dependencies')
const { oldest: oldestJestVersion } = require('./versions')

const runTestsCommand = 'node ./ci-visibility/run-jest.js'

const requestedJestVersion = process.env.JEST_VERSION || 'latest'
const JEST_VERSION = requestedJestVersion === 'oldest' ? oldestJestVersion : requestedJestVersion
const supportsImportedGlobals = JEST_VERSION === 'latest' || satisfies(JEST_VERSION, '>=26.0.0')
const supportsConcurrentSnapshots = JEST_VERSION === 'latest' || satisfies(JEST_VERSION, '>=28.0.0')

const DEFAULT_CONCURRENCY = 2
const mochaIt = global.it
const scenarioContext = new AsyncLocalStorage()
let outputDirId = 0

function getScenario () {
  const store = scenarioContext.getStore()
  if (!store) {
    throw new Error('Test scenario context is not active')
  }
  return store
}

const receiver = new Proxy({}, {
  get (_target, prop) {
    if (prop === 'then') return undefined
    const current = getScenario().receiver
    const value = current[prop]
    return typeof value === 'function' ? value.bind(current) : value
  },
})

/**
 * @param {string} command
 * @param {import('node:child_process').ExecOptions} options
 */
function execTest (command, options) {
  return getScenario().run(command, options)
}

/**
 * @param {string} cwd
 * @param {string} prefix
 */
function getUniqueOutputDir (cwd, prefix) {
  return path.join(cwd, 'node_modules', '.cache', `${prefix}-${++outputDirId}`)
}

/**
 * @param {import('mocha').TestFunction} baseIt
 * @param {{
 *   concurrency?: number,
 *   setup?: (receiver: import('../ci-visibility-intake').FakeCiVisIntake) => void | Promise<void>
 * }} [options]
 */
function createScenarioIt (baseIt, { concurrency = DEFAULT_CONCURRENCY, setup } = {}) {
  const register = createParallelIt(baseIt, { concurrency, withReceiver: true })

  const scenarioIt = (name, fn) => register(name, async (currentReceiver, run) => {
    if (setup) {
      await setup(currentReceiver)
    }
    await scenarioContext.run({ receiver: currentReceiver, run }, () => {
      if (fn.length > 0) {
        return new Promise((resolve, reject) => {
          fn(error => (error ? reject(error) : resolve()))
        })
      }
      return fn()
    })
  })
  scenarioIt.skip = baseIt.skip.bind(baseIt)
  return scenarioIt
}

/**
 * @param {ReturnType<typeof createScenarioIt>} suiteIt
 */
function getOnlyLatestIt (suiteIt) {
  return JEST_VERSION === 'latest' ? suiteIt : suiteIt.skip
}

// Jest resets the snapshot state of retried tests since 24.9.0
/**
 * @param {ReturnType<typeof createScenarioIt>} suiteIt
 */
function getItIfRetriesResetSnapshots (suiteIt) {
  return JEST_VERSION === 'latest' || satisfies(JEST_VERSION, '>=24.9.0') ? suiteIt : suiteIt.skip
}

// TODO: add ESM tests
describe(`jest@${JEST_VERSION} commonJS`, () => {
  const it = createScenarioIt(mochaIt)
  const onlyLatestIt = getOnlyLatestIt(it)
  let cwd
  useSandbox([
    `jest@${JEST_VERSION}`,
    `babel-jest@${JEST_VERSION}`,
    // jest-circus is not included in older versions of jest
    JEST_VERSION !== 'latest' ? `jest-circus@${JEST_VERSION}` : '',
    ...getBabelDependencies(JEST_VERSION),
    'jest-image-snapshot',
  ].filter(Boolean), true)

  before(function () {
    cwd = sandboxCwd()
  })

  context('lage', () => {
    it('uses the Lage package name as the test session name', async () => {
      receiver.setInfoResponse({ endpoints: ['/evp_proxy/v4'] })
      receiver.setKnownTests({
        jest: {
          'ci-visibility/test/ci-visibility-test.js': ['ci visibility can report tests'],
        },
      })
      receiver.setSettings({
        early_flake_detection: {
          enabled: false,
        },
        known_tests_enabled: true,
      })

      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const metadataDicts = payloads.flatMap(({ payload }) => payload.metadata)
          metadataDicts.forEach(metadata => {
            assert.strictEqual(metadata.test_levels[TEST_SESSION_NAME], 'my-lage-package')
          })
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisEvpProxyConfig(receiver.port),
            DD_ENABLE_LAGE_PACKAGE_NAME: 'true',
            LAGE_PACKAGE_NAME: 'my-lage-package',
            TESTS_TO_RUN: 'test/ci-visibility-test',
          },
        }
      )

      const [[exitCode]] = await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])

      assert.strictEqual(exitCode, 0)
    })

    it('updates the test session name across repeated jest.runCLI calls in the same process', async () => {
      receiver.setInfoResponse({ endpoints: ['/evp_proxy/v4'] })
      receiver.setKnownTests({
        jest: {
          'ci-visibility/test/ci-visibility-test.js': ['ci visibility can report tests'],
          'ci-visibility/test/ci-visibility-test-2.js': ['ci visibility 2 can report tests 2'],
        },
      })
      receiver.setSettings({
        early_flake_detection: {
          enabled: false,
        },
        known_tests_enabled: true,
      })

      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const metadataDicts = payloads.flatMap(({ payload }) => payload.metadata)

          assert.ok(
            metadataDicts.some(metadata => metadata.test_levels?.[TEST_SESSION_NAME] === 'my-lage-package-a'),
            `Got: ${inspect(metadataDicts)}`
          )
          assert.ok(
            metadataDicts.some(metadata => metadata.test_levels?.[TEST_SESSION_NAME] === 'my-lage-package-b'),
            `Got: ${inspect(metadataDicts)}`
          )
        })

      const childProcess = execTest(
        'node ./ci-visibility/run-jest-lage-multi.js',
        {
          cwd,
          env: {
            ...getCiVisEvpProxyConfig(receiver.port),
            DD_ENABLE_LAGE_PACKAGE_NAME: 'true',
            LAGE_PACKAGE_NAME: 'my-initial-lage-package',
          },
        }
      )

      const [[exitCode]] = await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])

      assert.strictEqual(exitCode, 0)
    })

    it('clears test optimization policies when a later settings request fails', async () => {
      const itrCorrelationId = '4321'
      receiver.setInfoResponse({ endpoints: ['/evp_proxy/v4'] })
      receiver.setItrCorrelationId(itrCorrelationId)
      receiver.setKnownTests({
        jest: {
          'ci-visibility/test/ci-visibility-test.js': ['ci visibility can report tests'],
          'ci-visibility/test/ci-visibility-test-2.js': ['ci visibility 2 can report tests 2'],
        },
      })
      receiver.setSettings({
        early_flake_detection: {
          enabled: true,
        },
        flaky_test_retries_enabled: true,
        itr_enabled: true,
        known_tests_enabled: true,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 2,
        },
        tests_skipping: true,
      })
      receiver.setSettingsResponseStatusCodes([200, 404])

      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testSessions = []
          const testSuites = []
          for (const event of events) {
            if (event.type === 'test_session_end') {
              testSessions.push(event.content)
            } else if (event.type === 'test_suite_end') {
              testSuites.push(event.content)
            }
          }
          const [firstSession, secondSession] = testSessions
          const [firstSuite, secondSuite] = testSuites

          assert.ok(firstSession, inspect(testSessions))
          assert.ok(secondSession, inspect(testSessions))
          assert.ok(firstSuite, inspect(testSuites))
          assert.ok(secondSuite, inspect(testSuites))
          assert.strictEqual(firstSession.meta[TEST_EARLY_FLAKE_ENABLED], 'true')
          assert.strictEqual(firstSession.meta[TEST_MANAGEMENT_ENABLED], 'true')
          assert.strictEqual(firstSuite[ITR_CORRELATION_ID], itrCorrelationId)
          assert.ok(!(TEST_EARLY_FLAKE_ENABLED in secondSession.meta), inspect(secondSession.meta))
          assert.ok(!(TEST_EARLY_FLAKE_ABORT_REASON in secondSession.meta), inspect(secondSession.meta))
          assert.ok(!(TEST_MANAGEMENT_ENABLED in secondSession.meta), inspect(secondSession.meta))
          assert.ok(!(ITR_CORRELATION_ID in secondSuite), inspect(secondSuite))
        })

      const childProcess = execTest(
        'node ./ci-visibility/run-jest-lage-multi.js',
        {
          cwd,
          env: {
            ...getCiVisEvpProxyConfig(receiver.port),
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
            DD_ENABLE_LAGE_PACKAGE_NAME: 'true',
            LAGE_PACKAGE_NAME: 'my-initial-lage-package',
          },
        }
      )

      const [[exitCode]] = await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])

      assert.strictEqual(exitCode, 0)
    })
  })

  it('sets _dd.test.is_user_provided_service to true if DD_SERVICE is used', async () => {
    const eventsPromise = receiver
      .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
        const events = payloads.flatMap(({ payload }) => payload.events)
        const tests = events.filter(event => event.type === 'test').map(event => event.content)
        tests.forEach(test => {
          assert.strictEqual(test.meta[DD_TEST_IS_USER_PROVIDED_SERVICE], 'true')
        })
      })

    const childProcess = execTest(
      runTestsCommand,
      {
        cwd,
        env: {
          ...getCiVisEvpProxyConfig(receiver.port),
          TESTS_TO_RUN: 'test/ci-visibility-test',
          DD_SERVICE: 'my-service',
        },
      }
    )

    await Promise.all([once(childProcess, 'exit'), eventsPromise])
  })

  context('test automation exclusions', () => {
    const preventFailureSuppressionTag = 'test.test_management.prevent_failure_suppression'
    const noAutoRetryTag = 'test.test_management.no_auto_retry'

    const setProperties = (file, names, properties) => {
      receiver.setTestManagementTests({
        jest: {
          suites: {
            [`ci-visibility/test-management/${file}.js`]: {
              tests: Object.fromEntries(names.map(name => [name, { properties }])),
            },
          },
        },
      })
    }

    const runExclusions = async (file, expectedExit, check, extraEnv = {}) => {
      const eventsPromise = receiver.gatherPayloadsMaxTimeout(
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          assert.ok(tests.length > 0)
          for (const test of tests) {
            assert.strictEqual(test.meta['test.test_management.must_fail'], undefined)
          }
          check(tests, events)
        }
      )
      const childProcess = execTest(runTestsCommand, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TESTS_TO_RUN: `test-management/${file}`,
          SHOULD_CHECK_RESULTS: '1',
          DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
          ...extraEnv,
        },
      })
      let output = ''
      childProcess.stderr.on('data', chunk => { output += chunk })
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise]).catch(error => {
        error.message += `\nJest output:\n${output}`
        throw error
      })
      assert.strictEqual(exitCode, expectedExit, output)
    }

    for (const annotated of [false, true]) {
      it(`supports non-extensible custom environments (annotated=${annotated})`, async () => {
        const env = {
          CUSTOM_TEST_ENVIRONMENT: './ci-visibility/jest-environment-dynamic-atr-duration.js',
          DYNAMIC_ATR_PREVENT_EXTENSIONS: '1',
          EXCLUSIONS_ANNOTATED_ENVIRONMENT: annotated ? '1' : '0',
        }
        // Establish the native environment contract before checking the traced run.
        const nativeProcess = execTest(runTestsCommand, {
          cwd,
          env: {
            ...process.env,
            ...env,
            NODE_OPTIONS: '',
            TESTS_TO_RUN: 'test-management/test-exclusions-environment',
            SHOULD_CHECK_RESULTS: '1',
          },
        })
        const [nativeExitCode] = await once(nativeProcess, 'exit')
        assert.strictEqual(nativeExitCode, 0)
        await runExclusions('test-exclusions-environment', 0, spans => {
          assert.strictEqual(spans.length, 1)
          assert.strictEqual(spans[0].meta[TEST_STATUS], 'pass')
          assert.strictEqual(spans[0].meta[noAutoRetryTag], annotated ? 'true' : undefined)
        }, env)
      })
    }

    for (const policy of ['retries', 'quarantine', 'disable']) {
      for (const serialFirst of [false, true]) {
        it(`scopes concurrent annotations by declaration (policy=${policy}, serialFirst=${serialFirst})`, async () => {
          receiver.setSettings({
            flaky_test_retries_enabled: policy === 'retries',
            test_management: { enabled: true },
          })
          const properties = policy === 'quarantine'
            ? { quarantined: true }
            : policy === 'disable' ? { disabled: true } : {}
          setProperties('test-concurrent-annotation-collision', ['same name'], properties)
          await runExclusions('test-concurrent-annotation-collision', 0, spans => {
            const tag = policy === 'retries' ? noAutoRetryTag : preventFailureSuppressionTag
            const concurrent = spans.filter(span => span.meta[tag] === 'true')
            const serial = spans.filter(span => span.meta[tag] === undefined)
            assert.strictEqual(concurrent.length, 1)
            assert.strictEqual(concurrent[0].meta[TEST_STATUS], 'pass')
            assert.strictEqual(serial.length, policy === 'retries' ? 3 : 1)
            assert.deepStrictEqual(serial.map(span => span.meta[TEST_STATUS]).sort(),
              policy === 'retries' ? ['fail', 'fail', 'pass'] : policy === 'quarantine' ? ['fail'] : ['skip'])
            if (policy === 'quarantine') {
              assert.strictEqual(serial[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            }
            if (policy === 'disable') {
              assert.strictEqual(serial[0].meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            }
          }, {
            EXCLUSIONS_COLLISION_POLICY: policy,
            EXCLUSIONS_SERIAL_FIRST: serialFirst ? '1' : '0',
          })
        })
      }
    }

    it('overrides quarantine and disable without reversing developer skips', async () => {
      receiver.setSettings({ test_management: { enabled: true } })
      const file = 'test-exclusions-policy'
      const names = ['protected disabled', 'protected quarantined', 'protected both',
        'protected case 1', 'protected case 2', 'protected done']
      const tests = Object.fromEntries(names.map(name => [name, { properties: { disabled: true, quarantined: true } }]))
      tests['ordinary disabled'] = { properties: { disabled: true } }
      tests['ordinary quarantined'] = { properties: { quarantined: true } }
      receiver.setTestManagementTests({
        jest: {
          suites: {
            [`ci-visibility/test-management/${file}.js`]: { tests },
          },
        },
      })
      await runExclusions(file, 1, (spans, events) => {
        assert.strictEqual(spans.length, 9)
        for (const name of names) {
          const span = spans.find(span => span.meta[TEST_NAME] === name)
          assert.ok(span, name)
          assert.strictEqual(span.meta[TEST_STATUS], 'fail', name)
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail', name)
          assert.strictEqual(span.meta[preventFailureSuppressionTag], 'true', name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true', name)
        }
        assert.strictEqual(spans.find(span => span.meta[TEST_NAME] === 'ordinary disabled').meta[TEST_STATUS], 'skip')
        const quarantined = spans.find(span => span.meta[TEST_NAME] === 'ordinary quarantined')
        assert.strictEqual(quarantined.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
        assert.strictEqual(quarantined.meta[preventFailureSuppressionTag], undefined)
        const skipped = spans.find(span => span.meta[TEST_NAME] === 'developer skipped')
        assert.strictEqual(skipped.meta[TEST_STATUS], 'skip')
        assert.strictEqual(skipped.meta[preventFailureSuppressionTag], 'true')
        for (const event of events.filter(event => event.type.endsWith('_end'))) {
          assert.strictEqual(event.content.meta[TEST_STATUS], 'fail', event.type)
        }
      })
    })

    for (const feature of ['ATR', 'dynamic ATR', 'EFD', 'Attempt to Fix']) {
      it(`blocks ${feature} retries and keeps unannotated behavior`, async () => {
        const file = 'test-exclusions-retries'
        const names = ['excluded', 'control', 'must fail still retries', 'excluded case 1', 'excluded case 2',
          'excluded template 1', 'excluded template 2']
        receiver.setSettings({
          flaky_test_retries_enabled: feature.endsWith('ATR'),
          known_tests_enabled: feature === 'EFD',
          early_flake_detection: { enabled: feature === 'EFD', slow_test_retries: { '5s': 2 } },
          test_management: { enabled: feature === 'Attempt to Fix', attempt_to_fix_retries: 2 },
        })
        if (feature === 'EFD') {
          receiver.setKnownTests({ jest: { 'other.js': ['known test'] } })
        }
        if (feature === 'Attempt to Fix') setProperties(file, names, { attempt_to_fix: true })
        await runExclusions(file, 1, spans => {
          const expectedTotalSpans = feature === 'Attempt to Fix' ? 7 : 11
          assert.strictEqual(spans.length, expectedTotalSpans, JSON.stringify(spans.map(span => ({
            name: span.meta[TEST_NAME], retry: span.meta[TEST_RETRY_REASON], excluded: span.meta[noAutoRetryTag],
          }))))
          for (const name of names) {
            const attempts = spans.filter(span => span.meta[TEST_NAME] === name)
            const excluded = name.startsWith('excluded')
            const expectedAttempts = excluded || feature === 'Attempt to Fix' ? 1 : 3
            assert.strictEqual(attempts.length, expectedAttempts, name)
            for (const span of attempts) {
              assert.strictEqual(span.meta[TEST_STATUS], 'fail', name)
              assert.strictEqual(span.meta[noAutoRetryTag], excluded ? 'true' : undefined, name)
              if (excluded) {
                assert.strictEqual(span.meta[TEST_IS_RETRY], undefined, name)
                assert.strictEqual(span.meta[TEST_HAS_FAILED_ALL_RETRIES], undefined, name)
                assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX],
                  feature === 'Attempt to Fix' ? 'true' : undefined, name)
                assert.strictEqual(span.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined, name)
                assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail', name)
                if (feature === 'EFD') assert.strictEqual(span.meta[TEST_IS_NEW], 'true', name)
              } else if (feature === 'Attempt to Fix') {
                assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true', name)
                assert.strictEqual(span.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false', name)
                assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail', name)
              }
            }
          }
        }, feature === 'dynamic ATR'
          ? {
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
            }
          : {})
      })
    }

    it('resolves disabling and quarantine after excluding Attempt to Fix', async () => {
      const file = 'test-exclusions-management'
      receiver.setSettings({
        flaky_test_retries_enabled: true,
        test_management: { enabled: true, attempt_to_fix_retries: 2 },
      })
      receiver.setTestManagementTests({
        jest: {
          suites: {
            [`ci-visibility/test-management/${file}.js`]: {
              tests: {
                'excluded disabled': { properties: { disabled: true, attempt_to_fix: true } },
                'excluded quarantined': { properties: { quarantined: true, attempt_to_fix: true } },
                'protected passing': { properties: { disabled: true, quarantined: true } },
              },
            },
          },
        },
      })
      await runExclusions(file, 0, (spans, events) => {
        assert.strictEqual(spans.length, 3)
        for (const span of spans) {
          const name = span.meta[TEST_NAME]
          const excluded = name.startsWith('excluded')
          assert.strictEqual(span.meta[TEST_STATUS],
            name === 'excluded disabled' ? 'skip' : name === 'excluded quarantined' ? 'fail' : 'pass', name)
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], excluded ? 'skip' : 'pass', name)
          assert.strictEqual(span.meta[noAutoRetryTag], excluded ? 'true' : undefined, name)
          assert.strictEqual(span.meta[preventFailureSuppressionTag], excluded ? undefined : 'true', name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], excluded ? 'true' : undefined, name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_DISABLED],
            name === 'excluded quarantined' ? undefined : 'true', name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_QUARANTINED],
            name === 'excluded disabled' ? undefined : 'true', name)
          assert.strictEqual(span.meta[TEST_IS_RETRY], undefined, name)
          assert.strictEqual(span.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined, name)
        }
        for (const event of events.filter(event => event.type.endsWith('_end'))) {
          assert.strictEqual(event.content.meta[TEST_STATUS], 'pass', event.type)
        }
      })
    })

    it('preserves protected failures across worker processes', async () => {
      receiver.setSettings({ test_management: { enabled: true } })
      const names = ['protected disabled', 'protected quarantined', 'protected both',
        'protected case 1', 'protected case 2', 'protected done', 'ordinary disabled', 'ordinary quarantined']
      const tests = Object.fromEntries(names.map(name => [name, { properties: { disabled: true, quarantined: true } }]))
      receiver.setTestManagementTests({
        jest: {
          suites: {
            'ci-visibility/test-management/test-exclusions-policy.js': { tests },
            'ci-visibility/test-management/test-exclusions-worker.js': { tests },
          },
        },
      })
      await runExclusions('test-exclusions-(policy|worker)', 1, (spans, events) => {
        assert.strictEqual(spans.length, 18)
        assert.strictEqual(new Set(spans.map(span => span.meta[TEST_SUITE])).size, 2)
        for (const span of spans.filter(span => span.meta[TEST_NAME].startsWith('protected'))) {
          assert.strictEqual(span.meta[preventFailureSuppressionTag], 'true')
          assert.strictEqual(span.meta[TEST_STATUS], 'fail')
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail')
        }
        const session = events.find(event => event.type === 'test_session_end')
        assert.ok(session)
        assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
      }, { RUN_IN_PARALLEL: '1' })
    })

    it('observes annotation removal on a second run without stale policy', async () => {
      receiver.setSettings({ test_management: { enabled: true }, flaky_test_retries_enabled: true })
      setProperties('test-exclusions-removal', ['annotation removal'], { disabled: true, quarantined: true })
      await runExclusions('test-exclusions-removal', 0, spans => {
        assert.strictEqual(spans.length, 2)
        const protectedSpan = spans.find(span => span.meta[preventFailureSuppressionTag] === 'true')
        const removedSpan = spans.find(span => span.meta[preventFailureSuppressionTag] === undefined)
        assert.ok(protectedSpan)
        assert.ok(removedSpan)
        assert.strictEqual(protectedSpan.meta[TEST_STATUS], 'fail')
        assert.strictEqual(protectedSpan.meta[noAutoRetryTag], 'true')
        assert.strictEqual(removedSpan.meta[TEST_STATUS], 'skip')
        assert.strictEqual(removedSpan.meta[noAutoRetryTag], undefined)
      }, { RUN_JEST_TWICE: '1' })
    })

    it('resets annotation observations before repeated runCLI reconciliation', async () => {
      receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 2 } })
      setProperties('test-exclusions-repeated', ['annotation removal'], { quarantined: true, attempt_to_fix: true })
      await runExclusions('test-exclusions-repeated', 1, (spans, events) => {
        assert.strictEqual(spans.length, 2)
        assert.strictEqual(spans.filter(span => span.meta[noAutoRetryTag] === 'true').length, 1)
        const restoredSpan = spans.find(span => span.meta[noAutoRetryTag] === undefined)
        assert.ok(restoredSpan)
        assert.strictEqual(restoredSpan.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
        assert.strictEqual(restoredSpan.meta[TEST_FINAL_STATUS], 'fail')
        const sessions = events.filter(event => event.type === 'test_session_end')
        assert.strictEqual(sessions.length, 2)
        assert.strictEqual(sessions[0].content.meta[TEST_STATUS], 'pass')
        assert.strictEqual(sessions[1].content.meta[TEST_STATUS], 'fail')
      }, { RUN_JEST_TWICE: '1' })
    })

    it('preserves only/skip modifiers and parameterized done callbacks', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
      setProperties('test-exclusions-modifiers', ['selected 1', 'selected 2', 'skipped 1', 'skipped 2'],
        { disabled: true, quarantined: true })
      await runExclusions('test-exclusions-modifiers', 1, spans => {
        assert.strictEqual(spans.length, 6)
        for (const span of spans) {
          const name = span.meta[TEST_NAME]
          const status = name.startsWith('selected') ? 'fail' : name.startsWith('skipped') ? 'skip' : 'pass'
          assert.strictEqual(span.meta[TEST_STATUS], status, name)
          const expectedAnnotation = !name.startsWith('ordinary') ? 'true' : undefined
          assert.strictEqual(span.meta[preventFailureSuppressionTag], expectedAnnotation, name)
        }
      })
    })

    const importedEachIt = supportsImportedGlobals ? it : it.skip
    importedEachIt('preserves serial each annotations with injectGlobals disabled', async () => {
      const file = 'test-exclusions-imported'
      receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
      setProperties(file, ['selected 1', 'selected 2', 'skipped 1', 'skipped 2'],
        { disabled: true, quarantined: true })
      await runExclusions(file, 1, spans => {
        assert.strictEqual(spans.length, 6)
        for (const span of spans) {
          const name = span.meta[TEST_NAME]
          assert.strictEqual(span.meta[TEST_STATUS],
            name.startsWith('selected') ? 'fail' : name.startsWith('skipped') ? 'skip' : 'pass', name)
          assert.strictEqual(span.meta[preventFailureSuppressionTag],
            name.startsWith('ordinary') ? undefined : 'true', name)
          if (name.startsWith('selected')) assert.strictEqual(span.meta[noAutoRetryTag], 'true', name)
        }
      }, { DO_NOT_INJECT_GLOBALS: '1' })
    })

    // test.failing.each was added in Jest 29 (jestjs/jest#13142).
    const failingExclusionsIt = JEST_VERSION === 'latest' || Number(JEST_VERSION.split('.')[0]) >= 29 ? it : it.skip
    failingExclusionsIt('preserves expected-failure semantics for annotated test.failing.each', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
      setProperties('test-exclusions-failing', ['expected failure 1', 'expected failure 2'], { disabled: true })
      await runExclusions('test-exclusions-failing', 0, spans => {
        assert.strictEqual(spans.length, 2)
        for (const span of spans) {
          assert.strictEqual(span.meta[TEST_STATUS], 'pass')
          assert.strictEqual(span.meta[preventFailureSuppressionTag], 'true')
          assert.strictEqual(span.meta[noAutoRetryTag], 'true')
        }
      })
    })

    for (const hookFailure of [false, true]) {
      it(`keeps a sole protected failure fatal with bail (hook=${hookFailure})`, async () => {
        receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
        setProperties('test-exclusions-single', ['sole protected failure'],
          { disabled: true, quarantined: true, attempt_to_fix: true })
        await runExclusions('test-exclusions-single', 1, (spans, events) => {
          assert.strictEqual(spans.length, 1)
          assert.strictEqual(spans[0].meta[TEST_STATUS], 'fail')
          assert.strictEqual(spans[0].meta[TEST_FINAL_STATUS], 'fail')
          assert.strictEqual(spans[0].meta[TEST_IS_RETRY], undefined)
          const session = events.find(event => event.type === 'test_session_end')
          assert.ok(session)
          assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
        }, { JEST_BAIL: '1', ...(hookFailure ? { EXCLUSIONS_HOOK_FAILURE: '1' } : {}) })
      })
    }

    for (const parallel of [false, true]) {
      for (const protectedLast of [false, true]) {
        it('keeps duplicate declarations distinct (parallel=' + parallel + ', protectedLast=' + protectedLast + ')',
          async () => {
            receiver.setSettings({ test_management: { enabled: true } })
            const tests = { 'same name': { properties: { quarantined: true } } }
            receiver.setTestManagementTests({
              jest: {
                suites: {
                  'ci-visibility/test-management/test-exclusions-duplicates.js': { tests },
                  'ci-visibility/test-management/test-exclusions-collision-worker.js': { tests },
                },
              },
            })
            const file = parallel ? 'test-exclusions-(duplicates|collision-worker)' : 'test-exclusions-duplicates'
            await runExclusions(file,
              1, (spans, events) => {
                assert.strictEqual(spans.length, parallel ? 6 : 3)
                const protectedSpans = spans.filter(
                  span => span.meta[preventFailureSuppressionTag] === 'true')
                assert.strictEqual(protectedSpans.length, parallel ? 2 : 1)
                for (const span of protectedSpans) {
                  assert.strictEqual(span.meta[TEST_STATUS], 'fail')
                  assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail')
                }
                const session = events.find(event => event.type === 'test_session_end')
                assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
              }, {
                ...(parallel ? { RUN_IN_PARALLEL: '1', EXCLUSIONS_REQUIRE_WORKER: '1' } : {}),
                EXCLUSIONS_PROTECTED_LAST: protectedLast ? '1' : '0',
              })
          })
      }
    }

    for (const combined of [false, true]) {
      for (const excludedLast of [false, true]) {
        it(`keeps excluded duplicate-name failures out of EFD summaries (combined=${combined}, last=${excludedLast})`,
          async () => {
            receiver.setSettings({
              known_tests_enabled: true,
              early_flake_detection: { enabled: true, slow_test_retries: { '5s': 2 } },
            })
            receiver.setKnownTests({ jest: { 'other.js': ['known test'] } })
            await runExclusions('test-exclusions-efd-duplicates', 1, (spans, events) => {
              const excluded = spans.filter(span => span.meta[noAutoRetryTag] === 'true')
              const ordinary = spans.filter(span => span.meta[noAutoRetryTag] !== 'true')
              assert.strictEqual(excluded.length, 1)
              assert.strictEqual(excluded[0].meta[TEST_STATUS], 'fail')
              assert.strictEqual(excluded[0].meta[TEST_FINAL_STATUS], 'fail')
              assert.strictEqual(excluded[0].meta[preventFailureSuppressionTag], combined ? 'true' : undefined)
              assert.strictEqual(ordinary.length, 3)
              for (const span of ordinary) assert.strictEqual(span.meta[TEST_STATUS], 'pass')
              const session = events.find(event => event.type === 'test_session_end')
              assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
            }, { EXCLUSIONS_COMBINED: combined ? '1' : '0', EXCLUSIONS_EXCLUDED_LAST: excludedLast ? '1' : '0' })
          })
      }
    }

    it('finalizes annotated tests when beforeAll prevents explicit retries', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true })
      await runExclusions('test-exclusions-hook-terminal', 1, spans => {
        assert.strictEqual(spans.length, 1)
        assert.strictEqual(spans[0].meta[TEST_STATUS], 'fail')
        assert.strictEqual(spans[0].meta[TEST_FINAL_STATUS], 'fail')
        assert.strictEqual(spans[0].meta[noAutoRetryTag], 'true')
      })
    })

    // Jest 30.5.2 supports describe-level retry configuration independently of per-test retries.
    const describeRetriesIt = JEST_VERSION === 'latest' || satisfies(JEST_VERSION, '>=30.5.2') ? it : it.skip
    describeRetriesIt('keeps describe retries separate from automatic sibling retries', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true })
      await runExclusions('test-exclusions-describe', 1, spans => {
        const sibling = spans.filter(span => span.meta[TEST_NAME] === 'excluded sibling')
        const native = spans.filter(span => span.meta[TEST_NAME] === 'native group native retry')
        assert.strictEqual(sibling.length, 1)
        assert.strictEqual(sibling[0].meta[TEST_FINAL_STATUS], 'fail')
        assert.strictEqual(native.length, 2)
        for (const span of spans) assert.strictEqual(span.meta[noAutoRetryTag], 'true')
      })
    })

    for (const mode of ['recover', 'exhaust', 'zero', 'zero-with-global']) {
      describeRetriesIt(`finalizes excluded describe retries only at their terminal attempt (${mode})`, async () => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        await runExclusions('test-group-annotation-status', 1, spans => {
          const expectedAttempts = mode.startsWith('zero') ? 1 : 2
          for (const name of ['native group bare', 'native group combined']) {
            const attempts = spans.filter(span => span.meta[TEST_NAME] === name)
            assert.strictEqual(attempts.length, expectedAttempts)
            assert.strictEqual(attempts[0].meta[TEST_STATUS], 'fail')
            for (const attempt of attempts.slice(0, -1)) {
              assert.strictEqual(attempt.meta[TEST_FINAL_STATUS], undefined)
            }
            const terminal = mode === 'recover' ? 'pass' : 'fail'
            assert.strictEqual(attempts.at(-1).meta[TEST_STATUS], terminal)
            assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], terminal)
            for (const attempt of attempts) assert.strictEqual(attempt.meta[noAutoRetryTag], 'true')
          }
          assert.strictEqual(spans.filter(span => span.meta[TEST_NAME] === 'native group ordinary sibling').length,
            expectedAttempts)
          const outside = spans.filter(span => span.meta[TEST_NAME] === 'outside excluded')
          assert.strictEqual(outside.length, mode === 'zero-with-global' ? 2 : 1)
          assert.strictEqual(outside.at(-1).meta[TEST_FINAL_STATUS], 'fail')
        }, { EXCLUSIONS_DESCRIBE_MODE: mode })
      })
    }

    for (const replay of [false, true]) {
      describeRetriesIt(`finalizes passing excluded describe executions only after actual replay (replay=${replay})`,
        async () => {
          const file = 'test-group-annotation-passing'
          receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
          setProperties(file, ['native passing quarantined'], { quarantined: true })
          await runExclusions(file, 0, spans => {
            const marker = spans.find(span => span.meta[TEST_NAME] === 'later marker')
            for (const name of ['bare', 'combined', 'quarantined']) {
              const attempts = spans.filter(span => span.meta[TEST_NAME] === `native passing ${name}`)
              assert.strictEqual(attempts.length, replay ? 2 : 1)
              for (const attempt of attempts) {
                assert.strictEqual(attempt.meta[TEST_STATUS], 'pass')
                assert.strictEqual(attempt.meta[noAutoRetryTag], 'true')
                assert.ok(BigInt(attempt.start) + BigInt(attempt.duration) <= BigInt(marker.start))
              }
              for (const attempt of attempts.slice(0, -1)) {
                assert.strictEqual(attempt.meta[TEST_FINAL_STATUS], undefined)
              }
              assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], name === 'quarantined' ? 'skip' : 'pass')
            }
            assert.strictEqual(spans.filter(span => span.meta[TEST_NAME] === 'native passing ordinary sibling').length,
              replay ? 2 : 1)
          }, { EXCLUSIONS_PASSING_REPLAY: replay ? '1' : '0' })
        })
    }

    for (const mode of ['external-expect', 'uncaught-body', 'uncaught-after-all', 'owned-body']) {
      describeRetriesIt(`finalizes terminal excluded describe failures (${mode})`, async () => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        await runExclusions('test-group-annotation-terminal', 1, spans => {
          const expectedAttempts = mode === 'owned-body' ? 3 : 1
          assert.strictEqual(spans.length, 2 * expectedAttempts + 1)
          const marker = spans.find(span => span.meta[TEST_NAME] === 'later marker')
          assert.ok(marker)
          assert.strictEqual(marker.meta[TEST_STATUS], 'pass')
          for (const name of ['native terminal bare', 'native terminal combined']) {
            const attempts = spans.filter(span => span.meta[TEST_NAME] === name)
            assert.strictEqual(attempts.length, expectedAttempts)
            for (const attempt of attempts) {
              assert.strictEqual(attempt.meta[TEST_STATUS], 'fail')
              assert.strictEqual(attempt.meta[noAutoRetryTag], 'true')
              assert.ok(BigInt(attempt.start) + BigInt(attempt.duration) <= BigInt(marker.start),
                'a completed test must end before the later marker starts')
            }
            for (const attempt of attempts.slice(0, -1)) {
              assert.strictEqual(attempt.meta[TEST_FINAL_STATUS], undefined)
            }
            assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], 'fail')
          }
        }, { EXCLUSIONS_TERMINAL_MODE: mode })
      })
    }

    describeRetriesIt('tracks nested describe retry attempts after earlier successful attempts', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true })
      await runExclusions('test-group-annotation-nested', 1, spans => {
        for (const name of ['outer inner bare', 'outer inner combined']) {
          const attempts = spans.filter(span => span.meta[TEST_NAME] === name)
          assert.strictEqual(attempts.length, 4)
          assert.deepStrictEqual(attempts.map(span => span.meta[TEST_STATUS]), ['fail', 'pass', 'fail', 'fail'])
          assert.strictEqual(attempts[0].meta[TEST_FINAL_STATUS], undefined)
          assert.strictEqual(attempts[2].meta[TEST_FINAL_STATUS], undefined)
          assert.strictEqual(attempts[3].meta[TEST_FINAL_STATUS], 'fail')
        }
        assert.strictEqual(spans.filter(span => span.meta[TEST_NAME] === 'outer inner ordinary sibling').length, 4)
        assert.strictEqual(spans.filter(span => span.meta[TEST_NAME] === 'outside excluded').length, 1)
      })
    })

    for (const protect of [false, true]) {
      describeRetriesIt(`preserves native describe quarantine policy (protected=${protect})`, async () => {
        const file = 'test-group-annotation-quarantine'
        receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
        setProperties(file, ['native group quarantined'], { quarantined: true })
        await runExclusions(file, protect ? 1 : 0, spans => {
          assert.strictEqual(spans.length, protect ? 2 : 1)
          assert.strictEqual(spans.at(-1).meta[TEST_FINAL_STATUS], protect ? 'fail' : 'skip')
          if (protect) assert.strictEqual(spans[0].meta[TEST_FINAL_STATUS], undefined)
          for (const span of spans) {
            assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            assert.strictEqual(span.meta[noAutoRetryTag], 'true')
            assert.strictEqual(span.meta[preventFailureSuppressionTag], protect ? 'true' : undefined)
          }
        }, { EXCLUSIONS_PROTECT_QUARANTINE: protect ? '1' : '0' })
      })
    }

    failingExclusionsIt('preserves no-done semantics for failing parameterized callbacks', async () => {
      await runExclusions('test-failing-table-annotations', 1, spans => {
        assert.strictEqual(spans.length, 3)
        for (const span of spans) {
          assert.strictEqual(span.meta[TEST_STATUS], 'fail')
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail')
        }
      })
    })

    it('executes frozen ordinary callbacks with either annotation', async () => {
      await runExclusions('test-exclusions-frozen', 0, spans => {
        assert.strictEqual(spans.length, 4)
        for (const span of spans) {
          assert.strictEqual(span.meta[TEST_STATUS], 'pass')
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'pass')
          const name = span.meta[TEST_NAME]
          assert.strictEqual(span.meta[noAutoRetryTag], ['noAutoRetry', 'combined'].includes(name) ? 'true' : undefined)
          assert.strictEqual(span.meta[preventFailureSuppressionTag],
            ['preventFailureSuppression', 'combined'].includes(name) ? 'true' : undefined)
        }
      })
    })

    it('executes annotated generator callbacks through Jest generator handling', async () => {
      await runExclusions('test-exclusions-generators', 0, spans => {
        assert.strictEqual(spans.length, 3)
        for (const span of spans) assert.strictEqual(span.meta[TEST_STATUS], 'pass')
      })
    })

    it('preserves explicit Jest retries even when ATR is enabled', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true })
      await runExclusions('test-exclusions-native', 0, spans => {
        assert.strictEqual(spans.length, 3)
        assert.deepStrictEqual(spans.map(span => span.meta[TEST_STATUS]).sort(), ['fail', 'fail', 'pass'])
        for (const span of spans) {
          assert.strictEqual(span.meta[noAutoRetryTag], 'true')
          assert.notStrictEqual(span.meta[TEST_RETRY_REASON], 'auto_test_retry')
        }
      })
    })

    it('observes annotations on developer-skipped concurrent parameterized callbacks', async () => {
      await runExclusions('test-skipped-concurrent-annotations', 0, spans => {
        assert.strictEqual(spans.length, 5)
        for (const span of spans.filter(span => span.meta[TEST_NAME] !== 'ordinary control')) {
          assert.strictEqual(span.meta[TEST_STATUS], 'skip')
          assert.strictEqual(span.meta[noAutoRetryTag], 'true')
          assert.strictEqual(span.meta[preventFailureSuppressionTag],
            span.meta[TEST_NAME].startsWith('protected') ? 'true' : undefined)
        }
      })
    })

    // @jest/globals was introduced in Jest 26; all other annotation cases also run on Jest 24.
    const concurrentExclusionsIt = JEST_VERSION === 'latest' || Number(JEST_VERSION.split('.')[0]) >= 26 ? it : it.skip
    // injectGlobals: false was introduced in Jest 26.5.
    const esmConcurrentIt = JEST_VERSION === 'latest' || satisfies(JEST_VERSION, '>=26.5.0') ? it : it.skip
    esmConcurrentIt('protects ESM concurrent rows without injected globals', async () => {
      const file = 'test-esm-concurrent-annotations'
      const names = ['protected ESM row 1', 'protected ESM row 2']
      receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
      receiver.setTestManagementTests({
        jest: {
          suites: {
            [`ci-visibility/test-management/${file}.mjs`]: {
              tests: Object.fromEntries(names.map(name => [name, {
                properties: { disabled: true, quarantined: true },
              }])),
            },
          },
        },
      })
      await runExclusions(file, 1, spans => {
        assert.strictEqual(spans.length, 2)
        for (const span of spans) {
          assert.strictEqual(span.meta[TEST_STATUS], 'fail')
          assert.strictEqual(span.meta[TEST_FINAL_STATUS], 'fail')
          assert.strictEqual(span.meta[preventFailureSuppressionTag], 'true')
          assert.strictEqual(span.meta[noAutoRetryTag], 'true')
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
        }
      }, {
        DO_NOT_INJECT_GLOBALS: '1',
        JEST_MODULE_FILE_EXTENSIONS: 'js,mjs,jsx,ts,tsx,json,node',
        NODE_OPTIONS: '-r dd-trace/ci/init --experimental-vm-modules',
      })
    })

    concurrentExclusionsIt('protects concurrent parameterized callbacks imported from Jest globals', async () => {
      const file = 'test-exclusions-concurrent'
      receiver.setSettings({ flaky_test_retries_enabled: true, test_management: { enabled: true } })
      setProperties(file, ['protected concurrent', 'protected concurrent case 1', 'protected concurrent case 2'],
        { disabled: true, quarantined: true, attempt_to_fix: true })
      await runExclusions(file, 1, spans => {
        assert.strictEqual(spans.length, 3)
        for (const span of spans) {
          assert.strictEqual(span.meta[TEST_STATUS], 'fail')
          assert.strictEqual(span.meta[preventFailureSuppressionTag], 'true')
          assert.strictEqual(span.meta[noAutoRetryTag], 'true')
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
          assert.strictEqual(span.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
        }
      })
    })
  })

  context('test management', () => {
    context('attempt to fix', () => {
      const it = createScenarioIt(mochaIt, {
        setup: (currentReceiver) => {
          currentReceiver.setTestManagementTests({
            jest: {
              suites: {
                'ci-visibility/test-management/test-attempt-to-fix-1.js': {
                  tests: {
                    'attempt to fix tests can attempt to fix a test': {
                      properties: {
                        attempt_to_fix: true,
                      },
                    },
                  },
                },
              },
            },
          })
        },
      })
      const onlyLatestIt = getOnlyLatestIt(it)

      const getTestAssertions = ({
        isAttemptToFix,
        isParallel,
        isQuarantined,
        isDisabled,
        shouldAlwaysPass,
        shouldFailSometimes,
      }) =>
        receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            if (isAttemptToFix) {
              assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')
            } else {
              assert.ok(!(TEST_MANAGEMENT_ENABLED in testSession.meta))
            }

            const resourceNames = tests.map(span => span.resource)

            assertObjectContains(resourceNames,
              [
                'ci-visibility/test-management/test-attempt-to-fix-1.js.attempt to fix tests can attempt to fix a test',
              ]
            )

            if (isParallel) {
              // Parallel mode in jest requires more than a single test suite
              // Here we check that the second test suite is actually running,
              // so we can be sure that parallel mode is on
              const parallelTestName = 'ci-visibility/test-management/test-attempt-to-fix-2.js.' +
                'attempt to fix tests 2 can attempt to fix a test'
              assertObjectContains(resourceNames, [parallelTestName])
            }

            const retriedTests = tests.filter(
              test => test.meta[TEST_NAME] === 'attempt to fix tests can attempt to fix a test'
            )

            if (isAttemptToFix) {
              const expectedExecutionCount = shouldAlwaysPass ? 4 : shouldFailSometimes ? 2 : 1
              assert.strictEqual(retriedTests.length, expectedExecutionCount)
            } else {
              assert.strictEqual(retriedTests.length, 1)
            }

            for (let i = 0; i < retriedTests.length; i++) {
              const test = retriedTests[i]
              if (!isAttemptToFix) {
                assert.ok(!(TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX in test.meta))
                assert.ok(!(TEST_IS_RETRY in test.meta))
                assert.ok(!(TEST_RETRY_REASON in test.meta))
                continue
              }

              if (isQuarantined) {
                assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
              }

              if (isDisabled) {
                assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
              }

              const isFirstAttempt = i === 0
              const isLastAttempt = i === retriedTests.length - 1
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')

              if (isFirstAttempt) {
                assert.ok(!(TEST_IS_RETRY in test.meta))
                assert.ok(!(TEST_RETRY_REASON in test.meta))
              } else {
                assert.strictEqual(test.meta[TEST_IS_RETRY], 'true')
                assert.strictEqual(test.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf)
              }

              if (isLastAttempt) {
                if (shouldAlwaysPass) {
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'true')
                  assert.strictEqual(test.meta[TEST_FINAL_STATUS], 'pass')
                } else if (shouldFailSometimes) {
                  assert.ok(!(TEST_HAS_FAILED_ALL_RETRIES in test.meta))
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
                  assert.strictEqual(test.meta[TEST_FINAL_STATUS], 'fail')
                } else {
                  assert.strictEqual(test.meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
                  assert.strictEqual(test.meta[TEST_FINAL_STATUS], 'fail')
                }
              } else {
                assert.ok(!(TEST_FINAL_STATUS in test.meta))
              }
            }
          })

      /**
       * @param {() => void} done
       * @param {{
       *   isAttemptToFix?: boolean,
       *   isQuarantined?: boolean,
       *   isDisabled?: boolean,
       *   shouldAlwaysPass?: boolean,
       *   shouldFailSometimes?: boolean,
       *   extraEnvVars?: Record<string, string>,
       *   isParallel?: boolean
       * }} [options]
       */
      const runAttemptToFixTest = (done, {
        isAttemptToFix,
        isQuarantined,
        isDisabled,
        shouldAlwaysPass,
        shouldFailSometimes,
        extraEnvVars = {},
        isParallel = false,
      } = {}) => {
        let stdout = ''
        const testAssertionsPromise = getTestAssertions({
          isAttemptToFix,
          isParallel,
          isQuarantined,
          isDisabled,
          shouldAlwaysPass,
          shouldFailSometimes,
        })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-attempt-to-fix-1',
              SHOULD_CHECK_RESULTS: '1',
              ...(shouldAlwaysPass ? { SHOULD_ALWAYS_PASS: '1' } : {}),
              ...(shouldFailSometimes ? { SHOULD_FAIL_SOMETIMES: '1' } : {}),
              ...extraEnvVars,
            },
          }
        )

        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        childProcess.stdout?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        Promise.all([once(childProcess, 'exit'), testAssertionsPromise]).then(([[exitCode]]) => {
          assert.match(stdout, /I am running when attempt to fix/)
          if (isAttemptToFix) {
            assert.match(
              stdout,
              /Datadog Test Optimization: attempting to fix .*attempt to fix tests can attempt to fix a test/
            )
            assert.strictEqual(
              (stdout.match(
                /Datadog Test Optimization: attempting to fix .*attempt to fix tests can attempt to fix a test/g
              ) || []).length,
              1
            )
            assert.match(stdout, /Datadog Test Optimization/)
            if (shouldAlwaysPass) {
              assert.match(stdout, /Attempt to fix passed: all 4 execution\(s\) passed for 1 test\(s\)\./)
            } else {
              const totalExecutions = shouldFailSometimes ? 2 : 1
              assert.match(
                stdout,
                new RegExp(
                  `Attempt to fix failed: 1 of ${totalExecutions} execution\\(s\\) failed ` +
                  'across 1 of 1 test\\(s\\)\\.'
                )
              )
              assert.doesNotMatch(stdout, /executions? [\d, -]+:/)
            }
            if (isQuarantined || isDisabled) {
              assert.doesNotMatch(stdout, /Errors are suppressed because this test is/)
              assert.doesNotMatch(stdout, /test failure\(s\) were ignored/)
            }
            if (isQuarantined) {
              assert.match(
                stdout,
                /Test was marked as quarantined but was not quarantined because it is attempt to fix\./
              )
            }
            if (isDisabled) {
              assert.match(stdout, /Test was marked as disabled but was run because it is attempt to fix\./)
            }
          }
          if (shouldAlwaysPass) {
            assert.strictEqual(exitCode, 0)
          } else {
            assert.strictEqual(exitCode, 1)
          }
          done()
        }).catch(done)
      }

      it('reports skipped and todo attempt to fix tests', async () => {
        const testSuite = 'ci-visibility/test-management/test-attempt-to-fix-skip.js'
        let testOutput = ''
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              [testSuite]: {
                tests: {
                  'skipped attempt to fix tests can skip': {
                    properties: { attempt_to_fix: true },
                  },
                  'skipped attempt to fix tests can be todo': {
                    properties: { attempt_to_fix: true },
                  },
                },
              },
            },
          },
        })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-attempt-to-fix-skip',
            },
          }
        )
        childProcess.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        childProcess.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          once(childProcess.stdout, 'end'),
          once(childProcess.stderr, 'end'),
        ])

        assert.strictEqual(exitCode, 0)
        assert.match(
          testOutput,
          /Attempt to fix passed: all 2 execution\(s\) passed for 2 test\(s\)\./
        )
      })

      it('can attempt to fix and mark last attempt as failed if every attempt fails', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done, { isAttemptToFix: true })
      })

      it('can attempt to fix when a custom environment returns an async add_test result', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done, {
          isAttemptToFix: true,
          extraEnvVars: {
            CUSTOM_TEST_ENVIRONMENT: './ci-visibility/jestEnvironmentAsyncAddTest.js',
          },
        })
      })

      it('can attempt to fix and mark last attempt as passed if every attempt passes', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done, { isAttemptToFix: true, shouldAlwaysPass: true })
      })

      it('can attempt to fix and not mark last attempt if attempts both pass and fail', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done, { isAttemptToFix: true, shouldFailSometimes: true })
      })

      it('does not attempt to fix tests if test management is not enabled', (done) => {
        receiver.setSettings({ test_management: { enabled: false, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done)
      })

      it('does not enable attempt to fix tests if DD_TEST_MANAGEMENT_ENABLED is set to false', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        runAttemptToFixTest(done, { extraEnvVars: { DD_TEST_MANAGEMENT_ENABLED: '0' } })
      })

      it('attempt to fix takes precedence over ATR', async () => {
        receiver.setSettings({
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          flaky_test_retries_enabled: true,
        })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-fails.js': {
                tests: {
                  'test-flaky-test-retries can retry failed tests': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'fail')
            const atrRetries = tests.filter(t => t.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr)
            assert.strictEqual(atrRetries.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'jest-flaky/flaky-fails.js',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('preserves test errors when ATR retry suppression is active due to attempt to fix', async () => {
        receiver.setSettings({
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          flaky_test_retries_enabled: true,
        })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-fails.js': {
                tests: {
                  'test-flaky-test-retries can retry failed tests': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const failingTests = tests.filter(test => test.meta[TEST_STATUS] === 'fail')

            // Verify that all failing tests have error messages preserved
            // even though ATR retry suppression is active (due to attempt to fix)
            failingTests.forEach(test => {
              assert.ok(
                ERROR_MESSAGE in test.meta,
                'Test error message should be preserved when ATR retry suppression is active due to attempt to fix'
              )
              assert.ok(test.meta[ERROR_MESSAGE].length > 0, 'Test error message should not be empty')
              // The error should contain information about the assertion failure
              assert.match(test.meta[ERROR_MESSAGE], /deepStrictEqual|Expected|actual/i)
            })

            // Verify attempt to fix is active (stops on first failure, ATR suppressed)
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'fail')
            const atrRetries = tests.filter(t => t.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr)
            assert.strictEqual(atrRetries.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'jest-flaky/flaky-fails.js',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('attempt to fix takes precedence over EFD for new tests', async () => {
        const NUM_RETRIES_EFD = 2
        receiver.setKnownTests({ jest: {} })
        receiver.setSettings({
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES_EFD,
            },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-fails.js': {
                tests: {
                  'test-flaky-test-retries can retry failed tests': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
            assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'fail')
            const efdRetries = tests.filter(t => t.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd)
            assert.strictEqual(efdRetries.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'jest-flaky/flaky-fails.js',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('does not tag known attempt to fix tests as new', async () => {
        receiver.setKnownTests({
          jest: {
            'ci-visibility/jest-flaky/flaky-fails.js': [
              'test-flaky-test-retries can retry failed tests',
            ],
          },
        })
        receiver.setSettings({
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': 2,
            },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-fails.js': {
                tests: {
                  'test-flaky-test-retries can retry failed tests': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const atfTests = tests.filter(
              t => t.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] === 'true'
            )
            assert.ok(atfTests.length > 0, `Expected ${atfTests.length} > 0`)
            for (const test of atfTests) {
              assert.ok(
                !(TEST_IS_NEW in test.meta),
                'ATF test that is in known tests should not be tagged as new'
              )
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'jest-flaky/flaky-fails.js',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('does not tag unknown attempt to fix tests as new', async () => {
        receiver.setKnownTests({ jest: {} })
        receiver.setSettings({
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': 2,
            },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-fails.js': {
                tests: {
                  'test-flaky-test-retries can retry failed tests': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(tests.length, 1)
            for (const test of tests) {
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
              assert.ok(
                !(TEST_IS_NEW in test.meta),
                'attempt to fix takes precedence over early flake detection, so the test is not reported as new'
              )
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'jest-flaky/flaky-fails.js',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('resets mock state between attempt to fix retries', async () => {
        const NUM_RETRIES = 3
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: NUM_RETRIES } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-attempt-to-fix-with-mock.js': {
                tests: {
                  'attempt to fix tests with mock resets mock state between retries': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        let stdout = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            // Should have 1 original + NUM_RETRIES retry attempts
            const mockTests = tests.filter(
              test => test.meta[TEST_NAME] === 'attempt to fix tests with mock resets mock state between retries'
            )
            assert.strictEqual(mockTests.length, NUM_RETRIES + 1)

            // All tests should pass because mock state is reset between retries
            for (const test of mockTests) {
              assert.strictEqual(test.meta[TEST_STATUS], 'pass')
            }

            // Last attempt should be marked as attempt_to_fix_passed
            const lastTest = mockTests[mockTests.length - 1]
            assert.strictEqual(lastTest.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'true')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-attempt-to-fix-with-mock',
            },
          }
        )

        childProcess.stdout?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        const [exitCode] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        // Verify the test actually ran
        assert.match(stdout, /I am running attempt to fix with mock/)

        // All retries should pass, so exit code should be 0
        assert.strictEqual(exitCode[0], 0)
      })

      onlyLatestIt('preserves concurrent each parameters between attempt to fix retries', async () => {
        const NUM_RETRIES = 3
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: NUM_RETRIES } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-concurrent-attempt-to-fix-each.js': {
                tests: {
                  'concurrent attempt to fix each tests parameterized row can pass normally': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const concurrentEachTests = tests.filter(test =>
              test.meta[TEST_NAME] === 'concurrent attempt to fix each tests parameterized row can pass normally'
            )

            assert.strictEqual(concurrentEachTests.length, NUM_RETRIES + 1)
            for (const concurrentEachTest of concurrentEachTests) {
              assert.strictEqual(concurrentEachTest.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
              assert.strictEqual(
                concurrentEachTest.meta[TEST_PARAMETERS],
                JSON.stringify({ arguments: ['parameterized row', 3], metadata: {} })
              )
            }
            const retryTests = concurrentEachTests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.strictEqual(retryTests.length, NUM_RETRIES)
            for (const retryTest of retryTests) {
              assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf)
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-concurrent-attempt-to-fix-each',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('retries concurrent tests imported from @jest/globals for attempt to fix', async () => {
        const NUM_RETRIES = 3
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: NUM_RETRIES } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-concurrent-attempt-to-fix-imported-globals.js': {
                tests: {
                  'concurrent imported attempt to fix tests can pass normally': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const importedConcurrentTests = tests.filter(test =>
              test.meta[TEST_NAME] === 'concurrent imported attempt to fix tests can pass normally'
            )

            assert.strictEqual(importedConcurrentTests.length, NUM_RETRIES + 1)
            const retryTests = importedConcurrentTests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.strictEqual(retryTests.length, NUM_RETRIES)
            for (const retryTest of retryTests) {
              assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf)
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DO_NOT_INJECT_GLOBALS: 'true',
              TESTS_TO_RUN: 'test-management/test-concurrent-attempt-to-fix-imported-globals',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0)
      })

      it('ignores quarantine when attempting to fix a test', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-attempt-to-fix-1.js': {
                tests: {
                  'attempt to fix tests can attempt to fix a test': {
                    properties: {
                      attempt_to_fix: true,
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        runAttemptToFixTest(done, { isAttemptToFix: true, isQuarantined: true })
      })

      it('ignores disabled when attempting to fix a test', (done) => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-attempt-to-fix-1.js': {
                tests: {
                  'attempt to fix tests can attempt to fix a test': {
                    properties: {
                      attempt_to_fix: true,
                      disabled: true,
                    },
                  },
                },
              },
            },
          },
        })

        runAttemptToFixTest(done, { isAttemptToFix: true, isDisabled: true })
      })

      onlyLatestIt('works with snapshot tests', async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-snapshot-attempt-to-fix-1.js': {
                tests: {
                  'attempt to fix snapshot is flaky': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

            assert.strictEqual(tests.length, 1)
            const retriedTests = tests.filter(
              test => test.meta[TEST_IS_RETRY] === 'true'
            )

            assert.strictEqual(retriedTests.length, 0)
            const failedTests = tests.filter(
              test => test.meta[TEST_STATUS] === 'fail'
            )
            assert.strictEqual(failedTests.length, 1)

            const passedTests = tests.filter(
              test => test.meta[TEST_STATUS] === 'pass'
            )
            assert.strictEqual(passedTests.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-snapshot-attempt-to-fix-1',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      onlyLatestIt('works with snapshot tests when every attempt passes', async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-snapshot-attempt-to-fix-1.js': {
                tests: {
                  'attempt to fix snapshot is flaky': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

            assert.strictEqual(tests.length, 4)

            const passedTests = tests.filter(
              test => test.meta[TEST_STATUS] === 'pass'
            )
            assert.strictEqual(passedTests.length, 4)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-snapshot-attempt-to-fix-1',
              SHOULD_PASS_ALWAYS: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('works with image snapshot tests', async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-snapshot-image.js': {
                tests: {
                  'snapshot can match': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

            assert.strictEqual(tests.length, 1)
            const retriedTests = tests.filter(
              test => test.meta[TEST_IS_RETRY] === 'true'
            )

            assert.strictEqual(retriedTests.length, 0)
            const failedTests = tests.filter(
              test => test.meta[TEST_STATUS] === 'fail'
            )
            assert.strictEqual(failedTests.length, 1)

            const passedTests = tests.filter(
              test => test.meta[TEST_STATUS] === 'pass'
            )
            assert.strictEqual(passedTests.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-snapshot-image',
              IMAGE_SNAPSHOT_DIFF_DIR: getUniqueOutputDir(cwd, 'image-snapshot-diff'),
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      context('parallel mode', () => {
        it('can attempt to fix in parallel mode', (done) => {
          receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

          runAttemptToFixTest(
            done,
            {
              isAttemptToFix: true,
              isParallel: true,
              extraEnvVars: {
                // we need to run more than 1 suite for parallel mode to kick in
                TESTS_TO_RUN: 'test-management/test-attempt-to-fix',
                RUN_IN_PARALLEL: 'true',
              },
            }
          )
        })

        it('reports attempt to fix summary when not running in band', (done) => {
          receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
          receiver.setTestManagementTests({
            jest: {
              suites: {
                'ci-visibility/test-management/test-attempt-to-fix-1.js': {
                  tests: {
                    'attempt to fix tests can attempt to fix a test': {
                      properties: {
                        attempt_to_fix: true,
                        quarantined: true,
                      },
                    },
                  },
                },
              },
            },
          })

          runAttemptToFixTest(
            done,
            {
              isAttemptToFix: true,
              isParallel: true,
              isQuarantined: true,
              extraEnvVars: {
                // we need to run more than 1 suite for parallel mode to kick in
                TESTS_TO_RUN: 'test-management/test-attempt-to-fix',
                RUN_IN_PARALLEL: 'true',
              },
            }
          )
        })

        onlyLatestIt('works with snapshot tests', async () => {
          receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })

          receiver.setTestManagementTests({
            jest: {
              suites: {
                'ci-visibility/test-management/test-snapshot-attempt-to-fix-1.js': {
                  tests: {
                    'attempt to fix snapshot is flaky': {
                      properties: {
                        attempt_to_fix: true,
                      },
                    },
                  },
                },
                'ci-visibility/test-management/test-snapshot-attempt-to-fix-2.js': {
                  tests: {
                    'attempt to fix snapshot 2 is flaky': {
                      properties: {
                        attempt_to_fix: true,
                      },
                    },
                  },
                },
              },
            },
          })

          const eventsPromise = receiver
            .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const testSession = events.find(event => event.type === 'test_session_end').content

              assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

              assert.strictEqual(tests.length, 2)
              const retriedTests = tests.filter(
                test => test.meta[TEST_IS_RETRY] === 'true'
              )

              assert.strictEqual(retriedTests.length, 0)
              const failedTests = tests.filter(
                test => test.meta[TEST_STATUS] === 'fail'
              )
              assert.strictEqual(failedTests.length, 2)

              const passedTests = tests.filter(
                test => test.meta[TEST_STATUS] === 'pass'
              )
              assert.strictEqual(passedTests.length, 0)
            })

          const childProcess = execTest(
            runTestsCommand,
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                TESTS_TO_RUN: 'test-management/test-snapshot-attempt-to-fix-',
                RUN_IN_PARALLEL: 'true',
              },
            }
          )

          await Promise.all([
            once(childProcess, 'exit'),
            eventsPromise,
          ])
        })
      })
    })

    context('disabled', () => {
      const it = createScenarioIt(mochaIt, {
        setup: (currentReceiver) => {
          currentReceiver.setTestManagementTests({
            jest: {
              suites: {
                'ci-visibility/test-management/test-disabled-1.js': {
                  tests: {
                    'disable tests can disable a test': {
                      properties: {
                        disabled: true,
                      },
                    },
                  },
                },
              },
            },
          })
        },
      })
      const onlyLatestIt = getOnlyLatestIt(it)

      const getTestAssertions = (isDisabling, isParallel) =>
        receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            if (isDisabling) {
              assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')
            } else {
              assert.ok(!(TEST_MANAGEMENT_ENABLED in testSession.meta))
            }

            const resourceNames = tests.map(span => span.resource)

            assertObjectContains(resourceNames,
              [
                'ci-visibility/test-management/test-disabled-1.js.disable tests can disable a test',
              ]
            )

            if (isParallel) {
              // Parallel mode in jest requires more than a single test suite
              // Here we check that the second test suite is actually running,
              // so we can be sure that parallel mode is on
              assertObjectContains(resourceNames, [
                'ci-visibility/test-management/test-disabled-2.js.disable tests 2 can disable a test',
              ])
            }

            const skippedTest = tests.find(
              test => test.meta[TEST_NAME] === 'disable tests can disable a test'
            )

            if (isDisabling) {
              assert.strictEqual(skippedTest.meta[TEST_STATUS], 'skip')
              assert.strictEqual(skippedTest.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            } else {
              assert.strictEqual(skippedTest.meta[TEST_STATUS], 'fail')
              assert.ok(!(TEST_MANAGEMENT_IS_DISABLED in skippedTest.meta))
            }
          })

      const runDisableTest = (
        done,
        isDisabling,
        extraEnvVars = {},
        isParallel = false,
        isReportEnabled = true
      ) => {
        let stdout = ''
        const testAssertionsPromise = getTestAssertions(isDisabling, isParallel)

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-disabled-1',
              SHOULD_CHECK_RESULTS: '1',
              ...extraEnvVars,
            },
          }
        )

        // jest uses stderr to output logs
        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        Promise.all([once(childProcess, 'exit'), testAssertionsPromise]).then(([[exitCode]]) => {
          assert.deepStrictEqual(receiver.getTestManagementRequestModules(), isDisabling ? ['jest'] : [])
          if (isDisabling) {
            assert.doesNotMatch(stdout, /I am running/)
            if (isReportEnabled) {
              assert.match(stdout, /Disabled: 1 test skipped\./)
            } else {
              assert.doesNotMatch(stdout, /Datadog Test Optimization/)
            }
            // even though a test fails, the exit code is 0 because the test is disabled
            assert.strictEqual(exitCode, 0)
          } else {
            assert.match(stdout, /I am running/)
            assert.strictEqual(exitCode, 1)
          }
          done()
        }).catch(done)
      }

      it('can disable tests', (done) => {
        receiver.setSettings({ test_management: { enabled: true } })

        runDisableTest(done, true)
      })

      it('can disable the Test Management report without disabling Test Management', (done) => {
        receiver.setSettings({ test_management: { enabled: true } })

        runDisableTest(done, true, { DD_TEST_MANAGEMENT_REPORT_ENABLED: 'false' }, false, false)
      })

      onlyLatestIt('skips disabled concurrent test bodies before they run', async () => {
        receiver.setSettings({ test_management: { enabled: true } })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-concurrent-disabled.js': {
                tests: {
                  'concurrent disabled tests can disable concurrent test before body runs': {
                    properties: {
                      disabled: true,
                    },
                  },
                  'concurrent disabled tests can disable done concurrent test before body runs': {
                    properties: {
                      disabled: true,
                    },
                  },
                },
              },
            },
          },
        })

        let output = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const disabledTest = tests.find(test =>
              test.meta[TEST_NAME] === 'concurrent disabled tests can disable concurrent test before body runs'
            )
            const disabledDoneTest = tests.find(test =>
              test.meta[TEST_NAME] === 'concurrent disabled tests can disable done concurrent test before body runs'
            )
            const passingTest = tests.find(test =>
              test.meta[TEST_NAME] === 'concurrent disabled tests can run another concurrent test'
            )

            assert.strictEqual(disabledTest.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabledTest.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(disabledDoneTest.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabledDoneTest.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(passingTest.meta[TEST_STATUS], 'pass')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-concurrent-disabled',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )

        childProcess.stdout?.on('data', (chunk) => {
          output += chunk.toString()
        })
        childProcess.stderr?.on('data', (chunk) => {
          output += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.doesNotMatch(output, /I am running concurrent disabled/)
        assert.doesNotMatch(output, /I am running concurrent disabled done/)
        assert.strictEqual(exitCode, 0)
      })

      it('pass if disable is not enabled', (done) => {
        receiver.setSettings({ test_management: { enabled: false } })

        runDisableTest(done, false)
      })

      it('does not enable disable tests if DD_TEST_MANAGEMENT_ENABLED is set to false', (done) => {
        receiver.setSettings({ test_management: { enabled: true } })

        runDisableTest(done, false, { DD_TEST_MANAGEMENT_ENABLED: '0' })
      })

      it('can disable in parallel mode', (done) => {
        receiver.setSettings({ test_management: { enabled: true } })

        runDisableTest(
          done,
          true,
          {
            // we need to run more than 1 suite for parallel mode to kick in
            TESTS_TO_RUN: 'test-management/test-disabled',
            RUN_IN_PARALLEL: 'true',
          },
          true
        )
      })

      // Regression test: with workerIdleMemoryLimit=0, jest restarts the worker after every suite.
      // Before the fix, sendWrapper was only applied to the original child process. After restart,
      // the new child process was not wrapped, so _ddTestManagementTests was never injected.
      it('can disable in parallel mode after worker restart', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-disabled-1.js': {
                tests: {
                  'disable tests can disable a test': {
                    properties: {
                      disabled: true,
                    },
                  },
                },
              },
              'ci-visibility/test-management/test-worker-restart-disabled.js': {
                tests: {
                  'worker restart disabled tests can disable a test': {
                    properties: {
                      disabled: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

            const disabledTest1 = tests.find(
              test => test.meta[TEST_NAME] === 'disable tests can disable a test'
            )
            const disabledTestRestart = tests.find(
              test => test.meta[TEST_NAME] === 'worker restart disabled tests can disable a test'
            )

            // Both tests must be skipped, including the one that runs on a restarted worker
            assert.strictEqual(disabledTest1.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabledTest1.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(disabledTest1.meta[TEST_FINAL_STATUS], 'skip')
            assert.strictEqual(disabledTestRestart.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabledTestRestart.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(disabledTestRestart.meta[TEST_FINAL_STATUS], 'skip')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              // Runs 3 suites with maxWorkers=1 and workerIdleMemoryLimit=0: spacer,
              // test-disabled-1, and test-worker-restart-disabled. The memory limit forces
              // the single worker to restart after each suite. By the 3rd suite the child
              // process has been replaced and its send is no longer wrapped by sendWrapper.
              TESTS_TO_RUN: 'test-management/test-(disabled-1|worker-restart)',
              RUN_IN_PARALLEL: 'true',
              MAX_WORKERS: '1',
              SHOULD_CHECK_RESULTS: '1',
              WORKER_IDLE_MEMORY_LIMIT: '0',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('sets final_status tag to skip for disabled tests', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            const disabledTest = tests.find(
              test => test.meta[TEST_NAME] === 'disable tests can disable a test'
            )

            assert.strictEqual(disabledTest.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabledTest.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(disabledTest.meta[TEST_FINAL_STATUS], 'skip')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-disabled-1',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })
    })

    context('quarantine', () => {
      const it = createScenarioIt(mochaIt, {
        setup: (currentReceiver) => {
          currentReceiver.setTestManagementTests({
            jest: {
              suites: {
                'ci-visibility/test-management/test-quarantine-1.js': {
                  tests: {
                    'quarantine tests can quarantine a test': {
                      properties: {
                        quarantined: true,
                      },
                    },
                  },
                },
              },
            },
          })
        },
      })
      const onlyLatestIt = getOnlyLatestIt(it)

      const getTestAssertions = (isQuarantining, isParallel) =>
        receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            if (isQuarantining) {
              assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')
              // test session is passed even though a test fails because the test is quarantined
              assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
              const quarantinedSuite = suites.find(
                suite => suite.meta[TEST_SUITE] === 'ci-visibility/test-management/test-quarantine-1.js'
              )
              assert.strictEqual(quarantinedSuite.meta[TEST_STATUS], 'pass')
            } else {
              assert.ok(!(TEST_MANAGEMENT_ENABLED in testSession.meta))
              assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
            }

            const resourceNames = tests.map(span => span.resource)

            assertObjectContains(resourceNames,
              [
                'ci-visibility/test-management/test-quarantine-1.js.quarantine tests can quarantine a test',
                'ci-visibility/test-management/test-quarantine-1.js.quarantine tests can pass normally',
              ]
            )

            if (isParallel) {
              // Parallel mode in jest requires more than a single test suite
              // Here we check that the second test suite is actually running,
              // so we can be sure that parallel mode is on
              assertObjectContains(resourceNames, [
                'ci-visibility/test-management/test-quarantine-2.js.quarantine tests 2 can quarantine a test',
                'ci-visibility/test-management/test-quarantine-2.js.quarantine tests 2 can pass normally',
              ])
            }

            const failedTest = tests.find(
              test => test.meta[TEST_NAME] === 'quarantine tests can quarantine a test'
            )
            assert.strictEqual(failedTest.meta[TEST_STATUS], 'fail')

            if (isQuarantining) {
              assert.strictEqual(failedTest.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            } else {
              assert.ok(!(TEST_MANAGEMENT_IS_QUARANTINED in failedTest.meta))
            }
          })

      const runQuarantineTest = async (isQuarantining, extraEnvVars = {}, isParallel = false) => {
        let stdout = ''
        const testAssertionsPromise = getTestAssertions(isQuarantining, isParallel)

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-quarantine-1',
              SHOULD_CHECK_RESULTS: '1',
              ...extraEnvVars,
            },
          }
        )

        // jest uses stderr to output logs, stdout for console.log from tests
        childProcess.stdout?.on('data', (chunk) => {
          stdout += chunk.toString()
        })
        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), testAssertionsPromise])

        // it runs regardless of quarantine status
        assert.match(stdout, /I am running when quarantined/)
        if (isQuarantining) {
          // even though a test fails, the exit code is 0 because the test is quarantined
          assert.strictEqual(exitCode, 0)
          // Verify Datadog Test Optimization message is shown for suppressed quarantine failures
          assert.match(stdout, /Datadog Test Optimization/)
          assert.match(stdout, /Quarantined: 1 test run; 1 failure did not affect the test session\./)
          assert.match(stdout, /test-quarantine-1[^\n\r\u2028\u2029›]*›.*quarantine tests can quarantine a test/)
        } else {
          assert.strictEqual(exitCode, 1)
        }
      }

      it('can quarantine tests', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        await runQuarantineTest(true)
      })

      it('fails if quarantine is not enabled', async () => {
        receiver.setSettings({ test_management: { enabled: false } })

        await runQuarantineTest(false)
      })

      it('does not enable quarantine tests if DD_TEST_MANAGEMENT_ENABLED is set to false', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        await runQuarantineTest(false, { DD_TEST_MANAGEMENT_ENABLED: '0' })
      })

      it('can quarantine in parallel mode', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        await runQuarantineTest(
          true,
          {
            // we need to run more than 1 suite for parallel mode to kick in
            TESTS_TO_RUN: 'test-management/test-quarantine',
            RUN_IN_PARALLEL: 'true',
          },
          true
        )
      })

      it('fails if a non-quarantined test fails even when a quarantined test also fails', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        // Only quarantine one of the failing tests, leaving another failing test non-quarantined
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-partial-quarantine.js': {
                tests: {
                  'partial quarantine tests quarantined failing test': {
                    properties: {
                      quarantined: true,
                    },
                  },
                  // Note: 'partial quarantine tests non-quarantined failing test' is NOT quarantined
                },
              },
            },
          },
        })

        const testAssertionsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            // Session should be marked as failed because a non-quarantined test failed
            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')
            assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')

            // Verify the quarantined test has the quarantine tag
            const quarantinedTest = tests.find(
              test => test.meta[TEST_NAME] === 'partial quarantine tests quarantined failing test'
            )
            assert.strictEqual(quarantinedTest.meta[TEST_STATUS], 'fail')
            assert.strictEqual(quarantinedTest.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')

            // Verify the non-quarantined test does NOT have the quarantine tag
            const nonQuarantinedTest = tests.find(
              test => test.meta[TEST_NAME] === 'partial quarantine tests non-quarantined failing test'
            )
            assert.strictEqual(nonQuarantinedTest.meta[TEST_STATUS], 'fail')
            assert.ok(
              !(TEST_MANAGEMENT_IS_QUARANTINED in nonQuarantinedTest.meta),
              'Non-quarantined test should not have quarantine tag'
            )
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-partial-quarantine',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), testAssertionsPromise])

        // Exit code should be 1 because a non-quarantined test failed
        assert.strictEqual(exitCode, 1)
      })

      it('sets final_status tag to skip for quarantined tests', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            const quarantinedTest = tests.find(
              test => test.meta[TEST_NAME] === 'quarantine tests can quarantine a test'
            )
            // Quarantined tests still run and report their actual status
            assert.strictEqual(quarantinedTest.meta[TEST_STATUS], 'fail')
            assert.strictEqual(quarantinedTest.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            assert.strictEqual(quarantinedTest.meta[TEST_FINAL_STATUS], 'skip')

            const passingTest = tests.find(
              test => test.meta[TEST_NAME] === 'quarantine tests can pass normally'
            )
            assert.strictEqual(passingTest.meta[TEST_STATUS], 'pass')
            assert.strictEqual(passingTest.meta[TEST_FINAL_STATUS], 'pass')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-quarantine-1',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('quarantine prevents session failure when ATR is also enabled', async () => {
        receiver.setSettings({
          test_management: { enabled: true },
          flaky_test_retries_enabled: true,
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            // Session should pass because the only failing test is quarantined
            assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true')

            // All executions of the quarantined test should be tagged as quarantined
            const quarantinedTests = tests.filter(
              test => test.meta[TEST_NAME] === 'quarantine tests can quarantine a test'
            )
            assert.ok(quarantinedTests.length > 1, 'quarantined test should have been retried by ATR')
            for (const test of quarantinedTests) {
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            }

            // The last execution should have final_status = skip
            const lastExecution = quarantinedTests[quarantinedTests.length - 1]
            assert.strictEqual(lastExecution.meta[TEST_FINAL_STATUS], 'skip')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-quarantine-1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise])

        // Exit code should be 0 because the failing test is quarantined
        assert.strictEqual(exitCode, 0)
      })

      for (const parallel of [false, true]) {
        it(`preserves quarantine with dynamic ATR and bail (parallel=${parallel})`, async () => {
          receiver.setSettings({
            test_management: { enabled: true },
            flaky_test_retries_enabled: true,
            early_flake_detection: { enabled: false },
          })
          const eventsPromise = receiver.gatherPayloadsMaxTimeout(
            ({ url }) => url.endsWith('/api/v2/citestcycle'),
            payloads => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const quarantined = tests.filter(test => test.meta[TEST_MANAGEMENT_IS_QUARANTINED] === 'true')
              assert.strictEqual(quarantined.length, 2)
              assert.ok(quarantined.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.strictEqual(quarantined.at(-1).meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(quarantined.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
              assert.strictEqual(tests.filter(test => test.meta[TEST_NAME].startsWith('quarantine tests 2')).length, 2)
              const session = events.find(event => event.type === 'test_session_end').content
              assert.strictEqual(session.meta[TEST_STATUS], 'pass')
            }
          )
          const childProcess = execTest(runTestsCommand, {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-quarantine',
              TEST_SEQUENCER: './ci-visibility/jest-mock-bypass-require/test-sequencer.js',
              JEST_BAIL: '1',
              SHOULD_CHECK_RESULTS: '1',
              ...(parallel ? { RUN_IN_PARALLEL: '1' } : {}),
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,3,3,3',
            },
          })
          const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, 0)
        })
      }

      onlyLatestIt('reports failed ATR attempts when a quarantined test eventually passes', async () => {
        receiver.setSettings({
          test_management: { enabled: true },
          flaky_test_retries_enabled: true,
        })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/jest-flaky/flaky-passes.js': {
                tests: {
                  'test-flaky-test-retries can retry flaky tests': {
                    properties: {
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        let stdout = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test => test.meta[TEST_NAME] === 'test-flaky-test-retries can retry flaky tests')

            assert.strictEqual(tests.length, 3)
            assert.strictEqual(tests.filter(test => test.meta[TEST_STATUS] === 'fail').length, 2)
            assert.strictEqual(tests.filter(test => test.meta[TEST_STATUS] === 'pass').length, 1)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '5',
              RUN_IN_PARALLEL: 'true',
              TESTS_TO_RUN: 'jest-flaky/flaky-passes.js',
            },
          }
        )

        childProcess.stdout?.on('data', (chunk) => {
          stdout += chunk.toString()
        })
        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        await Promise.all([once(childProcess, 'exit'), eventsPromise])

        assert.match(stdout, /Quarantined: 1 test run; 1 failure did not affect the test session\./)
      })

      it('session passes when EFD flaky retries and quarantine failures are combined', async () => {
        const NUM_RETRIES_EFD = 3

        // The new flaky test is NOT in known tests so EFD will retry it
        receiver.setKnownTests({ jest: {} })

        receiver.setSettings({
          test_management: { enabled: true },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: { '5s': NUM_RETRIES_EFD },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })

        // Only quarantine the always-failing test
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-efd-and-quarantine.js': {
                tests: {
                  'efd and quarantine is a quarantined failing test': {
                    properties: {
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const testSession = events.find(event => event.type === 'test_session_end').content

            // Session should pass:
            // - The new flaky test has at least one passing EFD retry (so EFD can ignore its failures)
            // - The quarantined test is quarantined (so quarantine can ignore its failure)
            assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')

            // Verify the quarantined test is tagged
            const quarantinedTests = tests.filter(
              test => test.meta[TEST_NAME] === 'efd and quarantine is a quarantined failing test'
            )
            assert.ok(quarantinedTests.length >= 1, `Expected ${quarantinedTests.length} >= 1`)
            for (const test of quarantinedTests) {
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            }

            // Verify the new flaky test has EFD retries (at least original + retries)
            const flakyTests = tests.filter(
              test => test.meta[TEST_NAME] === 'efd and quarantine is a new flaky test'
            )
            assert.ok(flakyTests.length > 1, 'flaky test should have been retried by EFD')

            // At least one EFD retry should have passed
            const passingFlakyTests = flakyTests.filter(t => t.meta[TEST_STATUS] === 'pass')
            assert.ok(passingFlakyTests.length > 0, 'at least one EFD retry should pass')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-efd-and-quarantine',
            },
          }
        )

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise])

        // Exit code should be 0 because:
        // - The flaky test has at least one passing retry (EFD considers it OK)
        // - The always-failing test is quarantined
        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('does not report passing EFD retries as ignored failures', async () => {
        receiver.setKnownTests({ jest: {} })
        receiver.setSettings({
          test_management: { enabled: true },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: { '5s': 2 },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-quarantine-1.js': {
                tests: {
                  'quarantine tests can quarantine a test': {
                    properties: {
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        let stdout = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const testSession = events.find(event => event.type === 'test_session_end').content
            assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/test-quarantine-1',
            },
          }
        )

        childProcess.stdout?.on('data', chunk => {
          stdout += chunk.toString()
        })
        childProcess.stderr?.on('data', chunk => {
          stdout += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise])

        assert.strictEqual(exitCode, 0)
        assert.match(stdout, /Quarantined: 1 test run; 1 failure did not affect the test session\./)
        assert.doesNotMatch(stdout, /0 test failure\(s\) were ignored/)
        assert.doesNotMatch(stdout, /Early Flake Detection/)
      })

      it('does not flip exit code to 0 when a test suite fails to parse', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        // Scenario: (1) test-suite-failed-to-run-parse.js fails to parse so no tests run,
        // (2) test-quarantine-1.js parses and runs, its only failing test is quarantined.
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-quarantine-1.js': {
                tests: {
                  'quarantine tests can quarantine a test': {
                    properties: {
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        const testAssertionsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const testSession = events.find(event => event.type === 'test_session_end')?.content
            assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true', 'test management should be running')

            // TODO: parsing errors do not report test suite
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const quarantine1Tests = tests.filter(t => t.resource?.includes('test-quarantine-1'))
            const withQuarantineTag = quarantine1Tests.filter(t => t.meta?.[TEST_MANAGEMENT_IS_QUARANTINED] === 'true')
            assert.strictEqual(withQuarantineTag.length, 1, 'only one test from test-quarantine-1 has quarantine tag')
            assert.strictEqual(withQuarantineTag[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/(test-suite-failed-to-run-parse|test-quarantine-1)',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), testAssertionsPromise])
        assert.strictEqual(exitCode, 1, 'exit code should be 1 when a test suite fails to parse')
      })

      it('does not flip exit code to 0 when a test suite fails due to module resolution error', async () => {
        receiver.setSettings({ test_management: { enabled: true } })

        // Scenario: (1) test-suite-failed-to-run-resolution.js fails to load (invalid require),
        // (2) test-quarantine-1.js parses and runs, its only failing test is quarantined.
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-management/test-quarantine-1.js': {
                tests: {
                  'quarantine tests can quarantine a test': {
                    properties: {
                      quarantined: true,
                    },
                  },
                },
              },
            },
          },
        })

        const testAssertionsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const testSession = events.find(event => event.type === 'test_session_end')?.content
            assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
            assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true', 'test management should be running')

            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const failedSuite = suites.find(s => s.meta?.[TEST_SUITE]?.includes('test-suite-failed-to-run-resolution'))
            assert.ok(failedSuite, 'failing test suite should be reported')
            assert.strictEqual(failedSuite.meta[TEST_STATUS], 'fail')

            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const quarantine1Tests = tests.filter(t => t.resource?.includes('test-quarantine-1'))
            const withQuarantineTag = quarantine1Tests.filter(t => t.meta?.[TEST_MANAGEMENT_IS_QUARANTINED] === 'true')
            assert.strictEqual(withQuarantineTag.length, 1, 'only one test from test-quarantine-1 has quarantine tag')
            assert.strictEqual(withQuarantineTag[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-management/(test-suite-failed-to-run-resolution|test-quarantine-1)',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), testAssertionsPromise])
        assert.strictEqual(exitCode, 1, 'exit code 1 when suite fails (resolution error)')
      })

      context('snapshot assertions', () => {
        const it = createScenarioIt(mochaIt, {
          setup: (currentReceiver) => {
            currentReceiver.setTestManagementTests({
              jest: {
                suites: {
                  'ci-visibility/test-management/test-snapshot-quarantine.js': {
                    tests: {
                      'quarantine snapshot fails a snapshot': { properties: { quarantined: true } },
                      'quarantine snapshot fails before a snapshot': { properties: { quarantined: true } },
                      'quarantine snapshot fails a snapshot before passing': { properties: { quarantined: true } },
                      'quarantine snapshot passes with an unused snapshot': { properties: { quarantined: true } },
                    },
                  },
                  'ci-visibility/test-management/test-snapshot-image.js': {
                    tests: {
                      'snapshot can match': { properties: { quarantined: true } },
                    },
                  },
                  'ci-visibility/test-management/test-mixed-snapshot-quarantine.js': {
                    tests: {
                      'mixed snapshots quarantined snapshot': { properties: { quarantined: true } },
                      'mixed snapshots quarantined unused snapshot': { properties: { quarantined: true } },
                    },
                  },
                  'ci-visibility/test-management/test-mixed-snapshot-overlap.js': {
                    tests: {
                      'overlapping snapshots quarantined snapshot': { properties: { quarantined: true } },
                    },
                  },
                  'ci-visibility/test-management/test-snapshot-ownership.js': {
                    tests: {
                      'snapshot ownership ordinary: quarantined': { properties: { quarantined: true } },
                    },
                  },
                },
              },
            })
          },
        })
        const itIfRetriesResetSnapshots = getItIfRetriesResetSnapshots(it)

        const runSnapshotTests = async (env, onEvents) => {
          let stdout = ''
          const eventsPromise = receiver
            .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const testSession = events.find(event => event.type === 'test_session_end').content
              const executions = {}
              for (const { content } of events.filter(event => event.type === 'test')) {
                executions[content.meta[TEST_NAME]] ??= []
                executions[content.meta[TEST_NAME]].push(
                  [content.meta[TEST_STATUS], content.meta[TEST_MANAGEMENT_IS_QUARANTINED]]
                )
              }
              onEvents(testSession, executions)
            })

          const childProcess = execTest(
            runTestsCommand,
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                SHOULD_CHECK_RESULTS: '1',
                IMAGE_SNAPSHOT_DIFF_DIR: getUniqueOutputDir(cwd, 'image-snapshot-diff'),
                ...env,
              },
            }
          )
          childProcess.stdout?.on('data', (chunk) => {
            stdout += chunk.toString()
          })
          childProcess.stderr?.on('data', (chunk) => {
            stdout += chunk.toString()
          })

          const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), eventsPromise])
          return { exitCode, stdout }
        }

        const snapshotModes = [
          { parallel: false, injectGlobals: true },
          { parallel: true, injectGlobals: true },
          { parallel: false, injectGlobals: false },
          { parallel: true, injectGlobals: false },
        ]
        for (const { parallel, injectGlobals, mixed } of snapshotModes.flatMap(mode => [
          { ...mode, mixed: false },
          { ...mode, mixed: true },
        ])) {
          const modeIt = (injectGlobals || supportsImportedGlobals) && (!mixed || supportsConcurrentSnapshots)
            ? it
            : it.skip
          const mode = `parallel=${parallel}, injectGlobals=${injectGlobals}, mixed=${mixed}`
          modeIt(`ignores quarantined snapshots (${mode})`, async () => {
            receiver.setSettings({ test_management: { enabled: true } })

            const { exitCode, stdout } = await runSnapshotTests(
              {
                TESTS_TO_RUN: 'test-management/test-snapshot-(quarantine|image)',
                DO_NOT_INJECT_GLOBALS: injectGlobals ? undefined : 'true',
                MIXED_SNAPSHOT_SUITE: mixed ? 'true' : undefined,
                ...(parallel ? { RUN_IN_PARALLEL: 'true' } : {}),
              },
              (testSession, executions) => {
                assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
                assert.deepStrictEqual(executions, {
                  'quarantine snapshot fails a snapshot': [['fail', 'true']],
                  'quarantine snapshot fails before a snapshot': [['fail', 'true']],
                  'quarantine snapshot fails a snapshot before passing': [['fail', 'true']],
                  'quarantine snapshot can pass normally': [['pass', undefined]],
                  'quarantine snapshot passes with an unused snapshot': [['pass', 'true']],
                  'snapshot can match': [['fail', 'true']],
                  ...(mixed
                    ? {
                        'quarantine snapshot concurrent passing sibling': [['pass', undefined]],
                        'snapshot concurrent passing sibling': [['pass', undefined]],
                      }
                    : {}),
                })
              }
            )

            assert.strictEqual(exitCode, 0)
            assert.match(stdout, /Quarantined: 5 tests run; 4 failures did not affect the test session\./)
            assert.doesNotMatch(stdout, /snapshots? failed/)
            assert.doesNotMatch(stdout, /obsolete/)
          })
        }

        for (const { parallel, injectGlobals } of snapshotModes) {
          const ownershipIt = injectGlobals || supportsImportedGlobals ? it : it.skip
          for (const unused of [false, true]) {
            const mode = `parallel=${parallel}, injectGlobals=${injectGlobals}, unused=${unused}`
            ownershipIt(`preserves snapshots shared with shorter ordinary names (${mode})`, async () => {
              receiver.setSettings({ test_management: { enabled: true } })

              const { exitCode, stdout } = await runSnapshotTests({
                TESTS_TO_RUN: 'test-management/test-snapshot-(ownership|image)',
                DO_NOT_INJECT_GLOBALS: injectGlobals ? undefined : 'true',
                SKIP_ORDINARY_HINT: unused ? 'true' : undefined,
                ...(parallel ? { RUN_IN_PARALLEL: 'true' } : {}),
              }, (testSession, executions) => {
                assert.strictEqual(testSession.meta[TEST_STATUS], unused ? 'fail' : 'pass')
                assert.deepStrictEqual(executions, {
                  'snapshot ownership ordinary: quarantined': [['pass', 'true']],
                  'snapshot ownership ordinary': [['pass', undefined]],
                  'snapshot can match': [['fail', 'true']],
                })
              })

              assert.strictEqual(exitCode, unused ? 1 : 0, stdout)
              assert.doesNotMatch(stdout, /snapshots? failed/)
              if (unused) {
                assert.match(stdout, /3 snapshots obsolete/)
              } else {
                assert.doesNotMatch(stdout, /obsolete/)
              }
            })
          }

          const modeIt = supportsConcurrentSnapshots && (injectGlobals || supportsImportedGlobals) ? it : it.skip
          for (const ordinaryFailure of ['none', 'serial', 'concurrent', 'obsolete', 'prefixed-obsolete']) {
            const mode = `parallel=${parallel}, injectGlobals=${injectGlobals}, ordinaryFailure=${ordinaryFailure}`
            modeIt(`reports serial snapshot quarantine in mixed files (${mode})`, async () => {
              receiver.setSettings({ test_management: { enabled: true } })
              const { exitCode, stdout } = await runSnapshotTests({
                TESTS_TO_RUN: 'test-management/test-mixed-snapshot-quarantine',
                MIXED_SNAPSHOT_SUITE: 'true',
                DO_NOT_INJECT_GLOBALS: injectGlobals ? undefined : 'true',
                FAIL_ORDINARY_SNAPSHOT: ordinaryFailure === 'serial' ? 'true' : undefined,
                FAIL_CONCURRENT_SNAPSHOT: ordinaryFailure === 'concurrent' ? 'true' : undefined,
                SKIP_ORDINARY_SNAPSHOT: ordinaryFailure === 'obsolete' ? 'true' : undefined,
                SKIP_PREFIXED_SNAPSHOT: ordinaryFailure === 'prefixed-obsolete' ? 'true' : undefined,
                ...(parallel ? { RUN_IN_PARALLEL: 'true' } : {}),
              }, (testSession, executions) => {
                assert.strictEqual(testSession.meta[TEST_STATUS], ordinaryFailure === 'none' ? 'pass' : 'fail')
                assert.deepStrictEqual(executions, {
                  'mixed snapshots quarantined snapshot': [['fail', 'true']],
                  'mixed snapshots quarantined unused snapshot': [['pass', 'true']],
                  'mixed snapshots quarantined unused snapshot: ordinary': [['pass', undefined]],
                  'mixed snapshots ordinary snapshot': [[ordinaryFailure === 'serial' ? 'fail' : 'pass', undefined]],
                  'mixed snapshots concurrent sibling': [
                    [ordinaryFailure === 'concurrent' ? 'fail' : 'pass', undefined],
                  ],
                })
              })
              assert.strictEqual(exitCode, ordinaryFailure === 'none' ? 0 : 1, stdout)
              if (ordinaryFailure === 'obsolete' || ordinaryFailure === 'prefixed-obsolete') {
                const obsoleteCount = ordinaryFailure === 'obsolete' ? 3 : 2
                assert.match(stdout, new RegExp(`${obsoleteCount} snapshots obsolete`))
                assert.doesNotMatch(stdout, /snapshots? failed/)
              } else if (ordinaryFailure !== 'none') {
                assert.match(stdout, /1 snapshot failed/)
                assert.doesNotMatch(stdout, /obsolete/)
              } else {
                assert.doesNotMatch(stdout, /snapshots? failed/)
                assert.doesNotMatch(stdout, /obsolete/)
              }
            })
          }

          // Before Jest 30, concurrent bodies can run while a serial test is awaiting.
          const overlapIt = (JEST_VERSION !== 'latest' && satisfies(JEST_VERSION, '<30.0.0')) ? modeIt : it.skip
          overlapIt(`preserves overlapping snapshots (parallel=${parallel}, injectGlobals=${injectGlobals})`,
            async () => {
              receiver.setSettings({ test_management: { enabled: true } })
              const { exitCode, stdout } = await runSnapshotTests({
                TESTS_TO_RUN: 'test-management/test-mixed-snapshot-overlap',
                DO_NOT_INJECT_GLOBALS: injectGlobals ? undefined : 'true',
                ...(parallel ? { RUN_IN_PARALLEL: 'true' } : {}),
              }, (testSession, executions) => {
                assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
                assert.deepStrictEqual(executions, {
                  'overlapping snapshots quarantined snapshot': [['fail', 'true']],
                  'overlapping snapshots ordinary concurrent image snapshot': [['fail', undefined]],
                })
              })
              assert.strictEqual(exitCode, 1, stdout)
              assert.match(stdout, /1 snapshot failed/)
              assert.doesNotMatch(stdout, /obsolete/)
            })
        }

        itIfRetriesResetSnapshots('does not fail the run when ATR retries quarantined snapshot tests', async () => {
          receiver.setSettings({
            test_management: { enabled: true },
            flaky_test_retries_enabled: true,
          })

          const { exitCode, stdout } = await runSnapshotTests(
            {
              TESTS_TO_RUN: 'test-management/test-snapshot-quarantine',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
              MIXED_SNAPSHOT_SUITE: supportsConcurrentSnapshots ? 'true' : undefined,
            },
            (testSession, executions) => {
              assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
              assert.deepStrictEqual(executions, {
                'quarantine snapshot fails a snapshot': [['fail', 'true'], ['fail', 'true'], ['fail', 'true']],
                'quarantine snapshot fails before a snapshot': [['fail', 'true'], ['fail', 'true'], ['fail', 'true']],
                'quarantine snapshot fails a snapshot before passing': [['fail', 'true'], ['pass', 'true']],
                'quarantine snapshot can pass normally': [['pass', undefined]],
                ...(supportsConcurrentSnapshots
                  ? { 'quarantine snapshot concurrent passing sibling': [['pass', undefined]] }
                  : {}),
                'quarantine snapshot passes with an unused snapshot': [['pass', 'true']],
              })
            }
          )

          assert.strictEqual(exitCode, 0)
          assert.doesNotMatch(stdout, /snapshots? failed/)
          assert.doesNotMatch(stdout, /obsolete/)
        })

        it('fails the run when snapshot assertions fail and quarantine is not enabled', async () => {
          receiver.setSettings({ test_management: { enabled: false } })

          const { exitCode, stdout } = await runSnapshotTests(
            {
              TESTS_TO_RUN: 'test-management/test-mixed-snapshot-quarantine',
              MIXED_SNAPSHOT_SUITE: supportsConcurrentSnapshots ? 'true' : undefined,
            },
            (testSession, executions) => {
              assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
              assert.deepStrictEqual(executions, {
                'mixed snapshots quarantined snapshot': [['fail', undefined]],
                'mixed snapshots quarantined unused snapshot': [['pass', undefined]],
                'mixed snapshots quarantined unused snapshot: ordinary': [['pass', undefined]],
                'mixed snapshots ordinary snapshot': [['pass', undefined]],
                ...(supportsConcurrentSnapshots
                  ? { 'mixed snapshots concurrent sibling': [['pass', undefined]] }
                  : {}),
              })
            }
          )

          assert.strictEqual(exitCode, 1)
          assert.match(stdout, /1 snapshot failed/)
          assert.match(stdout, /4 snapshots obsolete/)
        })
      })
    })

    context('jest --bail option', () => {
      const bailCases = [
        {
          label: 'quarantined',
          testSuite: 'ci-visibility/test-management/test-quarantine-1.js',
          testName: 'quarantine tests can quarantine a test',
          propertyName: 'quarantined',
          testsToRun: 'test-management/test-quarantine',
          attemptingToFixMessage:
            /Datadog Test Optimization: attempting to fix .*quarantine tests can quarantine a test/,
          executionLogMessage:
            /(?:console\.log\s+I am running when quarantined|console\.log [^\n]*test-quarantine-1\.js:7)/g,
        },
        {
          label: 'disabled',
          testSuite: 'ci-visibility/test-management/test-disabled-1.js',
          testName: 'disable tests can disable a test',
          propertyName: 'disabled',
          testsToRun: 'test-management/test-disabled',
          attemptingToFixMessage:
            /Datadog Test Optimization: attempting to fix .*disable tests can disable a test/,
          executionLogMessage:
            /(?:console\.log\s+I am running|console\.log [^\n]*test-disabled-1\.js:7)/g,
        },
      ]

      const setManagedTest = ({ testSuite, testName, propertyName }, attemptToFix = false) => {
        receiver.setTestManagementTests({
          jest: {
            suites: {
              [testSuite]: {
                tests: {
                  [testName]: {
                    properties: {
                      [propertyName]: true,
                      ...(attemptToFix ? { attempt_to_fix: true } : {}),
                    },
                  },
                },
              },
            },
          },
        })
      }

      const runJestWithBail = async (testsToRun, extraEnv = {}) => {
        let output = ''
        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: testsToRun,
              JEST_BAIL: '1',
              SHOULD_CHECK_RESULTS: '1',
              ...extraEnv,
            },
          }
        )
        childProcess.stderr?.on('data', (chunk) => {
          output += chunk.toString()
        })
        childProcess.stdout?.on('data', (chunk) => {
          output += chunk.toString()
        })

        const [exitCode] = await once(childProcess, 'exit')
        return { exitCode, output }
      }

      it('does not bail if the failing test is quarantined or disabled', async () => {
        for (const bailCase of bailCases) {
          receiver.setSettings({ test_management: { enabled: true } })
          setManagedTest(bailCase)

          const { exitCode, output } = await runJestWithBail(bailCase.testsToRun)

          assert.match(output, /Test Suites:.*2 total/, bailCase.label)
          assert.strictEqual(exitCode, 0, bailCase.label)
        }
      })

      for (const dynamicAtrEnabled of [false, true]) {
        it(`bails for attempt to fix despite quarantine or disabled (dynamic ATR=${dynamicAtrEnabled})`, async () => {
          for (const bailCase of bailCases) {
            receiver.setSettings({
              test_management: { enabled: true, attempt_to_fix_retries: 2 },
              flaky_test_retries_enabled: dynamicAtrEnabled,
            })
            setManagedTest(bailCase, true)

            const { exitCode, output } = await runJestWithBail(bailCase.testsToRun, {
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(dynamicAtrEnabled),
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,3,3,3',
            })

            assert.match(output, bailCase.attemptingToFixMessage, bailCase.label)
            assert.strictEqual((output.match(bailCase.executionLogMessage) || []).length, 1, bailCase.label)
            assert.match(output, /Test Suites:.*1 failed/, bailCase.label)
            assert.strictEqual(exitCode, 1, bailCase.label)
          }
        })
      }
    })

    it('does not crash if the request to get test management tests fails', async () => {
      let testOutput = ''
      receiver.setSettings({
        test_management: { enabled: true },
        flaky_test_retries_enabled: false,
      })
      receiver.setTestManagementTestsResponseCode(500)

      // Request module waits before retrying — need longer gather timeout
      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testSessionEnd = events.find(event => event.type === 'test_session_end')
          assert.ok(testSessionEnd, 'expected test_session_end event in payloads')
          const testSession = testSessionEnd.content
          assert.ok(!(TEST_MANAGEMENT_ENABLED in testSession.meta))
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          // it is not retried
          assert.strictEqual(tests.length, 1)
        }, 60000)

      const childProcess = execTest(runTestsCommand, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TESTS_TO_RUN: 'test-management/test-attempt-to-fix-1',
          DD_TRACE_DEBUG: '1',
        },
      })

      childProcess.stdout?.on('data', (chunk) => {
        testOutput += chunk.toString()
      })
      childProcess.stderr?.on('data', (chunk) => {
        testOutput += chunk.toString()
      })

      await Promise.all([
        once(childProcess, 'exit'),
        once(childProcess.stdout, 'end'),
        once(childProcess.stderr, 'end'),
        eventsPromise,
      ])
      assert.match(testOutput, /Test management tests could not be fetched/)
    })
  })

  context('libraries capabilities', () => {
    it('adds capabilities to tests', async () => {
      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const metadataDicts = payloads.flatMap(({ payload }) => payload.metadata)

          assert.ok(metadataDicts.length > 0, `Expected ${metadataDicts.length} > 0`)
          metadataDicts.forEach(metadata => {
            assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_AUTO_TEST_RETRIES], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_IMPACTED_TESTS], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], '1')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], '5')
            assert.strictEqual(metadata.test[DD_CAPABILITIES_FAILED_TEST_REPLAY], '1')
            // capabilities logic does not overwrite test session name
            assert.strictEqual(metadata.test_levels[TEST_SESSION_NAME], 'my-test-session-name')
          })
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            DD_TEST_SESSION_NAME: 'my-test-session-name',
          },
        }
      )

      await Promise.all([once(childProcess, 'exit'), eventsPromise])
    })
  })

  context('custom tagging', () => {
    it('does detect custom tags in the tests', async () => {
      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const test = events.find(event => event.type === 'test').content

          assertObjectContains(test, {
            meta: {
              'outer_scope.beforeEach': 'true',
              'custom_tag.beforeEach': 'true',
              'custom_tag.it': 'true',
              'custom_tag.afterEach': 'true',
              'outer_scope.afterEach': 'true',
            },
          })
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'ci-visibility/test-custom-tags',
          },
        }
      )

      await Promise.all([once(childProcess, 'exit'), eventsPromise])
    })

    it('does detect custom tags on test suites from beforeAll and afterAll hooks', async () => {
      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testSuite = events.find(event => event.type === 'test_suite_end').content

          assertObjectContains(testSuite, {
            meta: {
              'suite.beforeAll': 'true',
              'suite.afterAll': 'true',
            },
          })

          const suiteSpanId = testSuite.test_suite_id.toString()
          const sessionTraceId = testSuite.test_session_id.toString()

          // Spans created in beforeAll/afterAll appear as 'span' events and are children of the test suite span
          const spans = events.filter(event => event.type === 'span').map(event => event.content)
          const beforeAllSpan = spans.find(span => span.resource === 'beforeAll.setup')
          const afterAllSpan = spans.find(span => span.resource === 'afterAll.teardown')

          assert.ok(beforeAllSpan)
          assert.strictEqual(beforeAllSpan.parent_id.toString(), suiteSpanId)
          assert.strictEqual(beforeAllSpan.trace_id.toString(), sessionTraceId)

          assert.ok(afterAllSpan)
          assert.strictEqual(afterAllSpan.parent_id.toString(), suiteSpanId)
          assert.strictEqual(afterAllSpan.trace_id.toString(), sessionTraceId)
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'ci-visibility/test-suite-custom-tags',
          },
        }
      )

      await Promise.all([once(childProcess, 'exit'), eventsPromise])
    })
  })

  context('impacted tests', () => {
    const NUM_RETRIES = 3

    const it = createScenarioIt(mochaIt, {
      setup: (currentReceiver) => {
        currentReceiver.setKnownTests({
          jest: {
            'ci-visibility/test-impacted-test/test-impacted-1.js': [
              'impacted tests can pass normally',
              'impacted tests use their duration retry budget',
              'root-level impacted test declared last',
            ],
            'ci-visibility/test-impacted-test/test-impacted-2.js': [
              'impacted tests 2 can pass normally',
            ],
            'ci-visibility/test-impacted-test/test-impacted-concurrent.js': [
              'impacted concurrent tests can pass normally',
              'impacted concurrent tests parameterized row can pass normally',
              'impacted concurrent tests uses its duration retry budget',
            ],
          },
        })
      },
    })
    const onlyLatestIt = getOnlyLatestIt(it)

    // Modify test file to mark it as impacted
    before(() => {
      execSync('git checkout -b feature-branch', { cwd, stdio: 'ignore' })

      fs.writeFileSync(
        path.join(cwd, 'ci-visibility/test-impacted-test/test-impacted-1.js'),
        `const assert = require('assert')

        describe('impacted tests', () => {
          it('can pass normally', () => {
            assert.strictEqual(1 + 2, 4)
          })
          it('can fail', () => {
            assert.strictEqual(1 + 2, 4)
          })
          const slowIt = process.env.RUN_SLOW_IMPACTED_TEST ? it : it.skip
          // Runs past the 5s bucket, so the timeout has to exceed Jest's 5s default.
          slowIt('use their duration retry budget', (done) => {
            setTimeout(done, 5_100)
          }, 20_000)
        })

        if (process.env.RUN_ROOT_LEVEL_IMPACTED_TEST) {
          it('root-level impacted test declared last', () => {
            assert.strictEqual(1 + 2, 3)
          })
        }`
      )
      execSync('git add ci-visibility/test-impacted-test/test-impacted-1.js', { cwd, stdio: 'ignore' })

      // The edit is beyond the end inferred by counting lines of the callback from the it() line.
      const rangesPath = path.join(cwd, 'ci-visibility/test-impacted-test/declaration-ranges.js')
      fs.writeFileSync(rangesPath, fs.readFileSync(rangesPath, 'utf8')
        .replace('expect(value).toBe(2)', 'expect(value + 1).toBe(3)'))
      execSync('git add ci-visibility/test-impacted-test/declaration-ranges.js', { cwd, stdio: 'ignore' })

      // Also modify test file with mock for mock state reset test
      fs.writeFileSync(
        path.join(cwd, 'ci-visibility/test-impacted-test/test-impacted-with-mock.js'),
        `'use strict'

        const mockFn = jest.fn()

        describe('impacted tests with mock', () => {
          it('resets mock state between retries', () => {
            console.log('I am running impacted test with mock')
            mockFn()
            expect(mockFn).toHaveBeenCalledTimes(1)
          })
        })`
      )
      execSync('git add ci-visibility/test-impacted-test/test-impacted-with-mock.js', { cwd, stdio: 'ignore' })

      const impactedConcurrentPath = path.join(cwd, 'ci-visibility/test-impacted-test/test-impacted-concurrent.js')
      const impactedConcurrentTest = fs.readFileSync(impactedConcurrentPath, 'utf8')
      fs.writeFileSync(
        impactedConcurrentPath,
        impactedConcurrentTest
          .replace("const label = 'sum'", "const label = 'result'")
          .replace("const eachLabel = 'each-sum'", "const eachLabel = 'each-result'")
          .replace("const slowLabel = 'slow'", "const durationLabel = 'slow'")
          .replace('expect(slowLabel)', 'expect(durationLabel)')
      )
      execSync('git add ci-visibility/test-impacted-test/test-impacted-concurrent.js', { cwd, stdio: 'ignore' })

      // Also modify the worker-restart fixture up front so individual tests stay read-only on git.
      fs.writeFileSync(
        path.join(cwd, 'ci-visibility/test-management/test-worker-restart-z-impacted.js'),
        `const assert = require('assert')
        describe('worker restart impacted tests', () => {
          it('can pass normally', () => {
            assert.strictEqual(1 + 2, 3)
          })
        })`
      )
      execSync('git add ci-visibility/test-management/test-worker-restart-z-impacted.js', { cwd, stdio: 'ignore' })

      execSync('git commit -m "modify test-impacted-1.js"', { cwd, stdio: 'ignore' })
    })

    after(() => {
      execSync('git checkout -', { cwd, stdio: 'ignore' })
      execSync('git branch -D feature-branch', { cwd, stdio: 'ignore' })
    })

    /**
     * @param {object} options
     * @param {boolean} options.isModified
     * @param {boolean} [options.isEfd]
     * @param {boolean} [options.isEfdEnabled]
     * @param {boolean} [options.isNew]
     * @param {boolean} [options.isParallel]
     */
    const getTestAssertions = ({ isModified, isEfd, isEfdEnabled = isEfd, isNew, isParallel }) =>
      receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          const testSession = events.find(event => event.type === 'test_session_end').content

          if (isEfdEnabled) {
            assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ENABLED], 'true')
          } else {
            assert.ok(!(TEST_EARLY_FLAKE_ENABLED in testSession.meta))
          }

          const resourceNames = tests.map(span => span.resource)

          assertObjectContains(resourceNames,
            [
              'ci-visibility/test-impacted-test/test-impacted-1.js.impacted tests can pass normally',
              'ci-visibility/test-impacted-test/test-impacted-1.js.impacted tests can fail',
            ]
          )

          if (isParallel) {
            // Parallel mode in jest requires more than a single test suite
            // Here we check that the second test suite is actually running,
            // so we can be sure that parallel mode is on
            assertObjectContains(resourceNames, [
              'ci-visibility/test-impacted-test/test-impacted-2.js.impacted tests 2 can pass normally',
              'ci-visibility/test-impacted-test/test-impacted-2.js.impacted tests 2 can fail',
            ])
          }

          const impactedTests = tests.filter(test =>
            test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-1.js' &&
            test.meta[TEST_NAME] === 'impacted tests can pass normally')

          if (isEfd) {
            assert.strictEqual(impactedTests.length, NUM_RETRIES + 1) // Retries + original test
          } else {
            assert.strictEqual(impactedTests.length, 1)
          }

          for (const impactedTest of impactedTests) {
            if (isModified) {
              assert.strictEqual(impactedTest.meta[TEST_IS_MODIFIED], 'true')
            } else {
              assert.ok(!(TEST_IS_MODIFIED in impactedTest.meta))
            }
            if (isNew) {
              assert.strictEqual(impactedTest.meta[TEST_IS_NEW], 'true')
            } else {
              assert.ok(!(TEST_IS_NEW in impactedTest.meta))
            }
          }

          if (isEfd) {
            const retriedTests = tests.filter(test =>
              test.meta[TEST_IS_RETRY] === 'true' &&
              test.meta[TEST_NAME] !== 'impacted tests can pass normally'
            )
            assert.strictEqual(retriedTests.length, NUM_RETRIES)
            let retriedTestNew = 0
            let retriedTestsWithReason = 0
            retriedTests.forEach(test => {
              if (test.meta[TEST_IS_NEW] === 'true') {
                retriedTestNew++
              }
              if (test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd) {
                retriedTestsWithReason++
              }
            })
            assert.strictEqual(retriedTestNew, isNew ? NUM_RETRIES : 0)
            assert.strictEqual(retriedTestsWithReason, NUM_RETRIES)
          }
        })

    /**
     * @param {(error?: Error) => void} done
     * @param {object} options
     * @param {boolean} options.isModified
     * @param {boolean} [options.isEfd]
     * @param {boolean} [options.isEfdEnabled]
     * @param {boolean} [options.isNew]
     * @param {boolean} [options.isParallel]
     * @param {Record<string, string>} [extraEnvVars]
     */
    const runImpactedTest = (
      done,
      { isModified, isEfd = false, isEfdEnabled = isEfd, isParallel = false, isNew = false },
      extraEnvVars = {}
    ) => {
      const testAssertionsPromise = getTestAssertions({ isModified, isEfd, isEfdEnabled, isParallel, isNew })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'test-impacted-test/test-impacted-1',
            GITHUB_BASE_REF: '',
            ...extraEnvVars,
          },
        }
      )

      Promise.all([once(childProcess, 'exit'), testAssertionsPromise]).then(() => {
        done()
      }).catch(done)
    }

    it('retries only the edited declaration and independently new tests in the same file', async () => {
      receiver.setKnownTests({
        jest: { 'ci-visibility/test-impacted-test/declaration-ranges.js': ['ranges edited', 'ranges unchanged'] },
      })
      receiver.setSettings({
        impacted_tests_enabled: true,
        known_tests_enabled: true,
        early_flake_detection: { enabled: true, slow_test_retries: { '5s': NUM_RETRIES } },
      })
      const proc = execTest(runTestsCommand, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TESTS_TO_RUN: 'test-impacted-test/declaration-ranges',
          GITHUB_BASE_REF: '',
        },
      })
      const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => {
          const tests = payloads.flatMap(({ payload }) => payload.events)
            .filter(event => event.type === 'test').map(event => event.content.meta)
          for (const name of ['edited', 'unchanged', 'new']) {
            const attempts = tests.filter(meta => meta[TEST_NAME] === `ranges ${name}`)
            const retries = name === 'unchanged' ? 0 : NUM_RETRIES
            assert.strictEqual(attempts.length, 1 + retries, name)
            const efd = attempts.filter(meta => meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd)
            assert.strictEqual(efd.length, retries, name)
            for (const meta of attempts) {
              assert.strictEqual(meta[TEST_IS_MODIFIED], name === 'edited' ? 'true' : undefined, name)
              assert.strictEqual(meta[TEST_IS_NEW], name === 'new' ? 'true' : undefined, name)
            }
          }
        })
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), events])
      assert.strictEqual(exitCode, 0)
    })

    context('test is not new', () => {
      it('should be detected as impacted', (done) => {
        receiver.setSettings({ impacted_tests_enabled: true })

        runImpactedTest(done, { isModified: true })
      })

      for (const isParallel of [false, true]) {
        it(`does not retry impacted tests when the EFD retry budget is zero${
          isParallel ? ' in parallel' : ''
        }`, (done) => {
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '10s': 0,
              },
            },
            known_tests_enabled: true,
          })

          const extraEnvVars = isParallel
            ? {
                TESTS_TO_RUN: 'test-impacted-test/test-impacted',
                RUN_IN_PARALLEL: 'true',
              }
            : {}
          runImpactedTest(done, { isModified: true, isEfdEnabled: true, isParallel }, extraEnvVars)
        })
      }

      it('retries a root-level impacted test declared last', async () => {
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES,
            },
          },
          known_tests_enabled: true,
        })

        const testName = 'root-level impacted test declared last'
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const tests = payloads
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test => test.meta[TEST_NAME] === testName)

            assert.strictEqual(tests.length, NUM_RETRIES + 1)
            assert.strictEqual(tests[0].meta[TEST_IS_MODIFIED], 'true')
            for (const retryTest of tests.slice(1)) {
              assert.strictEqual(retryTest.meta[TEST_IS_RETRY], 'true')
              assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
            }
          }, 30_000)

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-1',
              GITHUB_BASE_REF: '',
              RUN_ROOT_LEVEL_IMPACTED_TEST: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0)
      })

      it('retries a root-level attempt-to-fix test declared last', async () => {
        const testName = 'root-level impacted test declared last'
        receiver.setSettings({
          test_management: {
            enabled: true,
            attempt_to_fix_retries: NUM_RETRIES,
          },
        })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-impacted-test/test-impacted-1.js': {
                tests: {
                  [testName]: {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const tests = payloads
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test => test.meta[TEST_NAME] === testName)

            assert.strictEqual(tests.length, NUM_RETRIES + 1)
            for (const retryTest of tests.slice(1)) {
              assert.strictEqual(retryTest.meta[TEST_IS_RETRY], 'true')
              assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf)
            }
          }, 30_000)

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-1',
              GITHUB_BASE_REF: '',
              RUN_ROOT_LEVEL_IMPACTED_TEST: '1',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0)
      })

      for (const isParallel of [false, true]) {
        it(`selects the impacted test retry budget after its first execution${
          isParallel ? ' in parallel' : ''
        }`, async () => {
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '5s': 2,
                '10s': 0,
              },
            },
            known_tests_enabled: true,
          })

          const eventsPromise = receiver
            .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
              const tests = payloads
                .flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test')
                .map(event => event.content)
                .filter(test =>
                  test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-1.js' &&
                  test.meta[TEST_NAME] === 'impacted tests use their duration retry budget'
                )

              assert.strictEqual(tests.length, 1)
              assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass')
              assert.strictEqual(tests[0].meta[TEST_IS_MODIFIED], 'true')
              assert.strictEqual(tests[0].meta[TEST_EARLY_FLAKE_ABORT_REASON], 'slow')
              assert.ok(!(TEST_IS_RETRY in tests[0].meta))
            }, 30_000)

          const childProcess = execTest(
            runTestsCommand,
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                TESTS_TO_RUN: isParallel
                  ? 'test-impacted-test/test-impacted'
                  : 'test-impacted-test/test-impacted-1',
                GITHUB_BASE_REF: '',
                RUN_IN_PARALLEL: isParallel ? 'true' : '',
                RUN_SLOW_IMPACTED_TEST: '1',
              },
            }
          )

          let output = ''
          childProcess.stdout?.on('data', chunk => {
            output += chunk.toString()
          })
          childProcess.stderr?.on('data', chunk => {
            output += chunk.toString()
          })

          await Promise.all([
            once(childProcess, 'exit'),
            eventsPromise,
          ])

          assert.doesNotMatch(output, /(?<!\d)\d+ skipped/)
        })
      }

      it('attempt to fix takes precedence over EFD for impacted tests', async () => {
        const NUM_RETRIES_EFD = 2
        receiver.setSettings({
          impacted_tests_enabled: true,
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES_EFD,
            },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })
        receiver.setTestManagementTests({
          jest: {
            suites: {
              'ci-visibility/test-impacted-test/test-impacted-1.js': {
                tests: {
                  'impacted tests can pass normally': {
                    properties: {
                      attempt_to_fix: true,
                    },
                  },
                },
              },
            },
          },
        })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const impactedAtfTests = tests.filter(test =>
              test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-1.js' &&
              test.meta[TEST_NAME] === 'impacted tests can pass normally'
            )

            assert.strictEqual(impactedAtfTests.length, 1)
            assert.strictEqual(impactedAtfTests[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
            assert.strictEqual(impactedAtfTests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(impactedAtfTests[0].meta[TEST_FINAL_STATUS], 'fail')
            const efdRetries = impactedAtfTests.filter(
              test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd
            )
            assert.strictEqual(efdRetries.length, 0)
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-1',
              GITHUB_BASE_REF: '',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })

      it('should not be detected as impacted if disabled', (done) => {
        receiver.setSettings({ impacted_tests_enabled: false })

        runImpactedTest(done, { isModified: false })
      })

      it('should not be detected as impacted if DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED is false',
        (done) => {
          receiver.setSettings({ impacted_tests_enabled: true })

          runImpactedTest(done,
            { isModified: false },
            { DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: '0' }
          )
        })

      it('should be detected as impacted in parallel mode', (done) => {
        receiver.setSettings({ impacted_tests_enabled: true })

        runImpactedTest(done, { isModified: true, isParallel: true }, {
          TESTS_TO_RUN: 'test-impacted-test/test-impacted',
          RUN_IN_PARALLEL: 'true',
        })
      })

      onlyLatestIt('should mark concurrent tests as impacted', async () => {
        receiver.setSettings({ impacted_tests_enabled: true })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const impactedConcurrentTestNames = [
              'impacted concurrent tests can pass normally',
              'impacted concurrent tests parameterized row can pass normally',
            ]

            for (const testName of impactedConcurrentTestNames) {
              const impactedConcurrentTest = tests.find(test =>
                test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-concurrent.js' &&
                test.meta[TEST_NAME] === testName
              )

              assert.ok(impactedConcurrentTest, `impacted concurrent test not found in payloads: ${testName}`)
              assert.strictEqual(impactedConcurrentTest.meta[TEST_IS_MODIFIED], 'true')
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-concurrent',
              GITHUB_BASE_REF: '',
            },
          }
        )

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('should retry concurrent impacted tests and keep retries marked as modified', async () => {
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES,
            },
          },
          known_tests_enabled: true,
        })

        let output = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const impactedConcurrentTestNames = [
              'impacted concurrent tests can pass normally',
              'impacted concurrent tests parameterized row can pass normally',
            ]

            for (const testName of impactedConcurrentTestNames) {
              const impactedConcurrentTests = tests.filter(test =>
                test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-concurrent.js' &&
                test.meta[TEST_NAME] === testName
              )

              assert.strictEqual(impactedConcurrentTests.length, NUM_RETRIES + 1)
              for (const impactedConcurrentTest of impactedConcurrentTests) {
                assert.strictEqual(impactedConcurrentTest.meta[TEST_IS_MODIFIED], 'true')
              }
              const retryTests = impactedConcurrentTests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
              assert.strictEqual(retryTests.length, NUM_RETRIES)
              for (const retryTest of retryTests) {
                assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
              }
              assert.strictEqual(
                impactedConcurrentTests.filter(test => test.meta[TEST_FINAL_STATUS] === 'pass').length,
                1
              )
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-concurrent',
              GITHUB_BASE_REF: '',
            },
          }
        )

        childProcess.stdout?.on('data', (chunk) => {
          output += chunk.toString()
        })
        childProcess.stderr?.on('data', (chunk) => {
          output += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.doesNotMatch(output, /I am running concurrent hooks/)
        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('discards surplus concurrent impacted test retries after measuring duration', async () => {
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': 2,
              '10s': 0,
            },
          },
          known_tests_enabled: true,
        })

        const testName = 'impacted concurrent tests uses its duration retry budget'
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const tests = payloads
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test => test.meta[TEST_NAME] === testName)

            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_IS_MODIFIED], 'true')
            assert.strictEqual(tests[0].meta[TEST_EARLY_FLAKE_ABORT_REASON], 'slow')
            assert.ok(!(TEST_IS_RETRY in tests[0].meta))
          }, 30_000)

        let output = ''
        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-concurrent',
              RUN_SLOW_CONCURRENT_IMPACTED_TEST: '1',
              GITHUB_BASE_REF: '',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )
        childProcess.stdout?.on('data', chunk => {
          output += chunk.toString()
        })
        childProcess.stderr?.on('data', chunk => {
          output += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.doesNotMatch(output, /I am running concurrent hooks/)
        assert.doesNotMatch(output, /(?<!\d)\d+ skipped/)
        assert.strictEqual(exitCode, 0)
      })

      onlyLatestIt('runs only the duration-selected number of concurrent retries', async () => {
        const durationRetryCount = 2
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            // Retries are pre-registered from the largest bucket because the test tree is
            // frozen before any duration is known. The 5s bucket then selects far fewer,
            // so the surplus has to disappear from the tree instead of running.
            slow_test_retries: {
              '5s': durationRetryCount,
              '10s': 5,
            },
          },
          known_tests_enabled: true,
        })

        const concurrentTestNames = [
          'impacted concurrent tests can pass normally',
          'impacted concurrent tests parameterized row can pass normally',
        ]
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const tests = payloads
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test =>
                test.meta[TEST_SOURCE_FILE] === 'ci-visibility/test-impacted-test/test-impacted-concurrent.js'
              )

            for (const testName of concurrentTestNames) {
              const concurrentTests = tests.filter(test => test.meta[TEST_NAME] === testName)
              assert.strictEqual(concurrentTests.length, durationRetryCount + 1)

              const retryTests = concurrentTests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
              assert.strictEqual(retryTests.length, durationRetryCount)
              for (const retryTest of retryTests) {
                assert.strictEqual(retryTest.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
              }

              // Exactly one execution closes the EFD attempt group, and it is not a slow abort.
              assert.strictEqual(concurrentTests.filter(test => TEST_FINAL_STATUS in test.meta).length, 1)
              assert.ok(concurrentTests.every(test => !(TEST_EARLY_FLAKE_ABORT_REASON in test.meta)))
            }
          })

        let output = ''
        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-concurrent',
              GITHUB_BASE_REF: '',
              SHOULD_CHECK_RESULTS: '1',
            },
          }
        )
        childProcess.stdout?.on('data', chunk => {
          output += chunk.toString()
        })
        childProcess.stderr?.on('data', chunk => {
          output += chunk.toString()
        })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        // Discarded retries must leave the test tree, not surface as skipped tests.
        assert.doesNotMatch(output, /(?<!\d)\d+ skipped/)
        // Retries must not run the *Each hooks Jest skips for their concurrent original.
        assert.doesNotMatch(output, /I am running concurrent hooks/)
        assert.strictEqual(exitCode, 0)
      })

      // Regression test: without the fix, _ddModifiedFiles is not injected after worker restart,
      // so tests that should be detected as impacted are not marked as such.
      it('should be detected as impacted after worker restart', async () => {
        receiver.setSettings({ impacted_tests_enabled: true })

        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            const impactedTest = tests.find(test =>
              test.meta[TEST_NAME] === 'worker restart impacted tests can pass normally'
            )

            assert.ok(impactedTest, 'impacted test not found in payloads')
            assert.strictEqual(impactedTest.meta[TEST_IS_MODIFIED], 'true')
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              // 3 suites in test-management/ with workerIdleMemoryLimit=0:
              // test-worker-restart-known-tests-spacer, test-worker-restart-spacer,
              // then test-worker-restart-z-impacted (sorts last). The worker restarts
              // after each suite, and the impacted test runs on a replaced child process.
              TESTS_TO_RUN: 'test-management/test-worker-restart-(spacer|known-tests-spacer|z-impacted)',
              RUN_IN_PARALLEL: 'true',
              MAX_WORKERS: '1',
              WORKER_IDLE_MEMORY_LIMIT: '0',
              GITHUB_BASE_REF: '',
            },
          }
        )

        await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])
      })
    })

    context('test is new', () => {
      it('should be retried and marked both as new and modified', (done) => {
        receiver.setKnownTests({ jest: {} })
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES,
            },
          },
          known_tests_enabled: true,
        })
        runImpactedTest(done, { isModified: true, isEfd: true, isNew: true })
      })

      it('resets mock state between impacted test retries', async () => {
        // Test is considered new (not in known tests)
        receiver.setKnownTests({ jest: {} })
        receiver.setSettings({
          impacted_tests_enabled: true,
          early_flake_detection: {
            enabled: true,
            slow_test_retries: {
              '5s': NUM_RETRIES,
            },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })

        let stdout = ''
        const eventsPromise = receiver
          .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            // Should have 1 original + NUM_RETRIES retry attempts
            const mockTests = tests.filter(
              test => test.meta[TEST_NAME] === 'impacted tests with mock resets mock state between retries'
            )
            assert.strictEqual(mockTests.length, NUM_RETRIES + 1)

            // All tests should pass because mock state is reset between retries
            for (const test of mockTests) {
              assert.strictEqual(test.meta[TEST_STATUS], 'pass')
            }

            // All should be marked as modified (impacted)
            for (const test of mockTests) {
              assert.strictEqual(test.meta[TEST_IS_MODIFIED], 'true')
            }
          })

        const childProcess = execTest(
          runTestsCommand,
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TESTS_TO_RUN: 'test-impacted-test/test-impacted-with-mock',
              GITHUB_BASE_REF: '',
            },
          }
        )

        childProcess.stdout?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        childProcess.stderr?.on('data', (chunk) => {
          stdout += chunk.toString()
        })

        const [exitCode] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        // Verify the test actually ran
        assert.match(stdout, /I am running impacted test with mock/)

        // All retries should pass, so exit code should be 0
        assert.strictEqual(exitCode[0], 0)
      })
    })
  })

  context('seed suffix normalization', () => {
    onlyLatestIt('should remove seed suffix from reported test names', async () => {
      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          assert.strictEqual(tests.length, 1)
          assert.strictEqual(tests[0].meta[TEST_NAME], 'seed suffix should strip seed')
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'jest-seed-suffix/jest-seed-suffix',
          },
        }
      )

      await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])
    })

    onlyLatestIt('does not mark seed-suffixed tests as new when known tests use the stripped name', async () => {
      receiver.setKnownTests({
        jest: {
          'ci-visibility/jest-seed-suffix/jest-seed-suffix.js': [
            'seed suffix should strip seed',
          ],
        },
      })
      receiver.setSettings({
        early_flake_detection: {
          enabled: true,
          slow_test_retries: {
            '5s': 2,
          },
          faulty_session_threshold: 100,
        },
        known_tests_enabled: true,
      })

      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          assert.strictEqual(tests.length, 1)
          assert.strictEqual(tests[0].meta[TEST_NAME], 'seed suffix should strip seed')
          assert.ok(!(TEST_IS_NEW in tests[0].meta))
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'jest-seed-suffix/jest-seed-suffix',
          },
        }
      )

      await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])
    })

    onlyLatestIt('keeps seed-like describe suffixes when matching test management tests', async () => {
      const testName = 'seed suffix (with seed=12) should preserve describe seed suffix'
      receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 2 } })
      receiver.setTestManagementTests({
        jest: {
          suites: {
            'ci-visibility/jest-seed-suffix/jest-describe-seed-suffix.js': {
              tests: {
                [testName]: {
                  properties: {
                    attempt_to_fix: true,
                  },
                },
              },
            },
          },
        },
      })

      const eventsPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          const retriedTests = tests.filter(test => test.meta[TEST_NAME] === testName)

          assert.strictEqual(retriedTests.length, 3)
          assert.ok(!(TEST_IS_RETRY in retriedTests[0].meta))
          assert.deepStrictEqual(
            retriedTests.map(test => test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX]),
            ['true', 'true', 'true']
          )
          assert.deepStrictEqual(
            retriedTests.slice(1).map(test => ({
              reason: test.meta[TEST_RETRY_REASON],
              retry: test.meta[TEST_IS_RETRY],
            })),
            [
              { reason: TEST_RETRY_REASON_TYPES.atf, retry: 'true' },
              { reason: TEST_RETRY_REASON_TYPES.atf, retry: 'true' },
            ]
          )
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TESTS_TO_RUN: 'jest-seed-suffix/jest-describe-seed-suffix',
          },
        }
      )

      await Promise.all([
        once(childProcess, 'exit'),
        eventsPromise,
      ])
    })
  })

  it('does not crash with mocks that are not dependencies', async () => {
    let testOutput = ''

    const childProcess = execTest(
      runTestsCommand,
      {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TESTS_TO_RUN: 'jest-package-mock/non-dependency-mock-test',
          SETUP_FILES_AFTER_ENV: '<rootDir>/ci-visibility/jest-setup-files-after-env.js',
          RUN_IN_PARALLEL: 'true',
        },
      }
    )

    childProcess.stdout?.on('data', (chunk) => {
      testOutput += chunk.toString()
    })
    childProcess.stderr?.on('data', (chunk) => {
      testOutput += chunk.toString()
    })

    await Promise.all([
      once(childProcess, 'exit'),
      once(childProcess.stdout, 'end'),
      once(childProcess.stderr, 'end'),
      receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          const testSuites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
          assert.strictEqual(tests.length, 6)
          assert.strictEqual(testSuites.length, 6)
          assert.strictEqual(testSuites.every(suite => suite.meta[TEST_STATUS] === 'pass'), true)
          assert.strictEqual(tests.every(test => test.meta[TEST_STATUS] === 'pass'), true)
        }),
    ])
    assert.doesNotMatch(testOutput, /Cannot find module/)
    assert.match(testOutput, /6 passed/)
  })

  context('coverage report upload', () => {
    // Keep sequential because coverage report discovery reads the shared coverage/lcov.info path.
    const it = createScenarioIt(mochaIt, { concurrency: 1 })
    const gitCommitSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const gitRepositoryUrl = 'https://github.com/datadog/test-repo.git'

    it('uploads coverage report when coverage_report_upload_enabled is true', async () => {
      receiver.setSettings({
        coverage_report_upload_enabled: true,
      })

      const coverageReportPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url === '/api/v2/cicovreprt', (payloads) => {
          assert.strictEqual(payloads.length, 1)

          const coverageReport = payloads[0]

          assert.ok(
            coverageReport.headers['content-type'].includes('multipart/form-data'),
            `Got: ${inspect(coverageReport.headers['content-type'])}`
          )

          assert.strictEqual(coverageReport.coverageFile.name, 'coverage')
          assert.ok(
            coverageReport.coverageFile.content.includes('SF:'),
            `Got: ${inspect(coverageReport.coverageFile.content)}`
          ) // LCOV format

          assert.strictEqual(coverageReport.eventFile.name, 'event')
          assert.strictEqual(coverageReport.eventFile.content.type, 'coverage_report')
          assert.strictEqual(coverageReport.eventFile.content.format, 'lcov')
          assert.deepStrictEqual(
            coverageReport.eventFile.content['report.flags'],
            ['type:unit-tests', 'jvm-21', 'type:unit-tests']
          )
          assert.strictEqual(coverageReport.eventFile.content[GIT_COMMIT_SHA], gitCommitSha)
          assert.strictEqual(coverageReport.eventFile.content[GIT_REPOSITORY_URL], gitRepositoryUrl)
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            ENABLE_CODE_COVERAGE: 'true',
            COVERAGE_REPORTERS: 'lcov',
            COLLECT_COVERAGE_FROM: 'ci-visibility/test/*.js',
            DD_GIT_COMMIT_SHA: gitCommitSha,
            DD_GIT_REPOSITORY_URL: gitRepositoryUrl,
            DD_CODE_COVERAGE_FLAGS: ' type:unit-tests, ,jvm-21,type:unit-tests, ',
          },
        }
      )

      await Promise.all([
        coverageReportPromise,
        once(childProcess, 'exit'),
      ])
    })

    it('sends coverage_upload.request telemetry metric when coverage is uploaded', async () => {
      receiver.setSettings({
        coverage_report_upload_enabled: true,
      })
      receiver.setInfoResponse({ endpoints: ['/evp_proxy/v4'] })

      const telemetryPromise = receiver
        .gatherPayloadsMaxTimeout(({ url }) => url.endsWith('/api/v2/apmtelemetry'), (payloads) => {
          const telemetryMetrics = payloads.flatMap(({ payload }) => payload.payload.series)

          const coverageUploadMetric = telemetryMetrics.find(
            ({ metric }) => metric === TELEMETRY_COVERAGE_UPLOAD
          )

          assert.ok(coverageUploadMetric, 'coverage_upload.request telemetry metric should be sent')
        })

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisEvpProxyConfig(receiver.port),
            DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true',
            ENABLE_CODE_COVERAGE: 'true',
            COVERAGE_REPORTERS: 'lcov',
            COLLECT_COVERAGE_FROM: 'ci-visibility/test/*.js',
            DD_GIT_COMMIT_SHA: gitCommitSha,
            DD_GIT_REPOSITORY_URL: gitRepositoryUrl,
          },
        }
      )

      await Promise.all([
        once(childProcess, 'exit'),
        telemetryPromise,
      ])
    })

    it('does not upload coverage report when coverage_report_upload_enabled is false', async () => {
      receiver.setSettings({
        coverage_report_upload_enabled: false,
      })

      let coverageReportUploaded = false
      const onMessage = ({ url }) => {
        if (url === '/api/v2/cicovreprt') {
          coverageReportUploaded = true
        }
      }
      receiver.on('message', onMessage)

      const childProcess = execTest(
        runTestsCommand,
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            ENABLE_CODE_COVERAGE: 'true',
            COVERAGE_REPORTERS: 'lcov',
            COLLECT_COVERAGE_FROM: 'ci-visibility/test/*.js',
            DD_GIT_COMMIT_SHA: gitCommitSha,
            DD_GIT_REPOSITORY_URL: gitRepositoryUrl,
          },
        }
      )

      try {
        await once(childProcess, 'exit')
      } finally {
        receiver.off('message', onMessage)
      }

      assert.strictEqual(coverageReportUploaded, false, 'coverage report should not be uploaded')
    })
  })
})
