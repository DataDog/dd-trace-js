'use strict'

const assert = require('node:assert/strict')
const { exec } = require('node:child_process')
const { once } = require('node:events')

const semver = require('semver')
const {
  sandboxCwd,
  useSandbox,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  assertObjectContains,
  stopCiVisTestEnv,
  warmCypressBinary,
} = require('../helpers')
const { FakeCiVisIntake } = require('../ci-visibility-intake')
const { startWebAppServer, stopWebAppServer } = require('../ci-visibility/web-app-server')
const {
  TEST_NAME,
  TEST_STATUS,
  TEST_SUITE,
  TEST_CODE_COVERAGE_ENABLED,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_ITR_TESTS_SKIPPED,
  TEST_SKIPPED_BY_ITR,
  TEST_ITR_SKIPPING_COUNT,
  TEST_ITR_SKIPPING_TYPE,
  TEST_ITR_UNSKIPPABLE,
  TEST_ITR_FORCED_RUN,
} = require('../../packages/dd-trace/src/plugins/util/test')
const { DD_MAJOR, NODE_MAJOR } = require('../../version')
const { getCypressDependencies } = require('./dependencies')

const requestedVersion = process.env.CYPRESS_VERSION
const oldestVersion = DD_MAJOR >= 6 ? '12.0.0' : '6.7.0'
const version = requestedVersion === 'oldest' ? oldestVersion : requestedVersion
const CYPRESS_RUN_HARD_TIMEOUT = 70_000
const over12It = (version === 'latest' || semver.gte(version, '12.0.0')) ? it : it.skip

function assertItrSkippingEnabledTags (events, expected) {
  const testSuite = events.find(event => event.type === 'test_suite_end').content
  assert.strictEqual(testSuite.meta[TEST_ITR_SKIPPING_ENABLED], expected)
  const test = events.find(event => event.type === 'test').content
  assert.strictEqual(test.meta[TEST_ITR_SKIPPING_ENABLED], expected)
}

function gatherCypressPayloads (receiver, childProcess, endpoint, onPayload) {
  return receiver.gatherPayloadsUntilChildExit(
    childProcess,
    ({ url }) => url.endsWith(endpoint),
    onPayload,
    { hardTimeout: CYPRESS_RUN_HARD_TIMEOUT }
  )
}

function shouldTestsRun (type) {
  if (DD_MAJOR === 5) {
    if (NODE_MAJOR <= 16) {
      return version === '6.7.0' && type === 'commonJS'
    }
    if (NODE_MAJOR > 16) {
      // Cypress 15.0.0 has removed support for Node 18
      if (NODE_MAJOR <= 18) {
        return version === '12.0.0' || version === '14.5.4'
      }
      return version === '12.0.0' || version === '14.5.4' || version === 'latest'
    }
  }
  if (DD_MAJOR >= 6) {
    if (NODE_MAJOR <= 16) {
      return false
    }
    if (NODE_MAJOR > 16) {
      // Cypress 15.0.0 has removed support for Node 18
      if (NODE_MAJOR <= 18) {
        return version === '12.0.0' || version === '14.5.4'
      }
      return version === '12.0.0' || version === '14.5.4' || version === 'latest'
    }
  }
  return false
}

const moduleTypes = [
  {
    type: 'commonJS',
    testCommand: function commandWithSuffic (version) {
      const commandSuffix = version === '6.7.0' ? '--config-file cypress-config.json --spec "cypress/e2e/*.cy.js"' : ''
      return `./node_modules/.bin/cypress run ${commandSuffix}`
    },
  },
  {
    type: 'esm',
    testCommand: 'node ./cypress-esm-config.mjs',
  },
].filter(moduleType => !process.env.CYPRESS_MODULE_TYPE || process.env.CYPRESS_MODULE_TYPE === moduleType.type)

moduleTypes.forEach(({
  type,
  testCommand,
}) => {
  if (typeof testCommand === 'function') {
    testCommand = testCommand(version)
  }

  describe(`cypress@${version} ${type}`, function () {
    if (!shouldTestsRun(type)) {
      // eslint-disable-next-line no-console
      console.log(`Skipping tests for cypress@${version} ${type} for dd-trace@${DD_MAJOR} node@${NODE_MAJOR}`)
      return
    }

    this.timeout(80_000)
    let cwd, receiver, childProcess, webAppBaseUrl, webAppServer

    useSandbox(getCypressDependencies(version), true)

    before(async function () {
      this.timeout(180_000)
      cwd = sandboxCwd()
      await warmCypressBinary(cwd)

      const webApp = await startWebAppServer()
      webAppBaseUrl = webApp.baseUrl
      webAppServer = webApp.server
    })

    beforeEach(async function () {
      receiver = await new FakeCiVisIntake().start()
    })

    afterEach(async () => {
      await stopCiVisTestEnv({ childProcess, receiver })
      childProcess = undefined
    })

    after(async () => {
      await stopWebAppServer(webAppServer)
    })

    context('intelligent test runner', () => {
      for (const isItrEnabled of [true, false]) {
        it(`reports skip counts and zero-duration skips (TIA ${isItrEnabled ? 'enabled' : 'disabled'})`, async () => {
          const expectedCount = isItrEnabled ? 2 : 0
          const suite = 'cypress/e2e/tia-skip-count.js'
          receiver.setSettings({ itr_enabled: isItrEnabled, code_coverage: false, tests_skipping: isItrEnabled })
          // Eligibility alone must not turn the fixture's it.skip into a TIA skip.
          receiver.setSuitesToSkip(['TIA skip one', 'TIA skip two', 'framework skip'].map(name => ({
            type: 'test', attributes: { suite, name: `suite ${name}` },
          })))
          const command = version === '6.7.0'
            ? `./node_modules/.bin/cypress run --config-file cypress-config.json --spec "${suite}"`
            : testCommand
          childProcess = exec(command, {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: suite,
            },
          })
          let output = ''
          childProcess.stdout.on('data', chunk => { output += chunk.toString() })
          childProcess.stderr.on('data', chunk => { output += chunk.toString() })
          await gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const suites = events.filter(event => event.type === 'test_suite_end')
            assert.strictEqual(suites.length, 1, output)
            const suite = suites[0].content
            if (isItrEnabled) {
              assert.strictEqual(suite.metrics[TEST_ITR_SKIPPING_COUNT], expectedCount)
              assert.strictEqual(suite.meta[TEST_ITR_TESTS_SKIPPED], 'true')
            } else {
              assert.strictEqual(Object.hasOwn(suite.metrics, TEST_ITR_SKIPPING_COUNT), false)
              assert.strictEqual(Object.hasOwn(suite.meta, TEST_ITR_TESTS_SKIPPED), false)
            }
            const tests = events.filter(event => event.type === 'test')
            assert.strictEqual(tests.length, 4)
            const tiaSkips = tests.filter(event => event.content.meta[TEST_SKIPPED_BY_ITR] === 'true')
            assert.strictEqual(tiaSkips.length, expectedCount)
            const pending = tests.find(event => event.content.meta[TEST_NAME] === 'suite framework skip')
            assert.strictEqual(pending.content.meta[TEST_STATUS], 'skip')
            assert.strictEqual(pending.content.meta[TEST_SKIPPED_BY_ITR], undefined)
            const skippedTests = tests.filter(event => event.content.meta[TEST_STATUS] === 'skip')
            assert.strictEqual(skippedTests.length, expectedCount + 1) // The fixture also has an it.skip.
            for (const { content } of skippedTests) {
              assert.strictEqual(Number(content.duration), 0, content.resource)
            }
            const session = events.find(event => event.type === 'test_session_end').content
            assert.strictEqual(session.metrics[TEST_ITR_SKIPPING_COUNT], expectedCount)
            assert.strictEqual(session.meta[TEST_CODE_COVERAGE_ENABLED], 'false')
          })
          assert.strictEqual(childProcess.exitCode, isItrEnabled ? 0 : 2, output)
        })
      }

      it('does not run later root afterEach hooks when TIA skips a test in beforeEach', async () => {
        const suite = 'cypress/e2e/tia-skip-count.js'
        receiver.setSettings({ itr_enabled: true, code_coverage: false, tests_skipping: true })
        receiver.setSuitesToSkip(['TIA skip one', 'TIA skip two'].map(name => ({
          type: 'test', attributes: { suite, name: `suite ${name}` },
        })))
        const command = version === '6.7.0'
          ? `./node_modules/.bin/cypress run --config-file cypress-config.json --spec "${suite}"`
          : testCommand
        childProcess = exec(command, {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            CYPRESS_BASE_URL: webAppBaseUrl,
            CYPRESS_PAIRED_AFTER_EACH_REQUIRES_BEFORE_EACH: '1',
            SPEC_PATTERN: suite,
          },
        })
        let output = ''
        childProcess.stdout.on('data', chunk => { output += chunk.toString() })
        childProcess.stderr.on('data', chunk => { output += chunk.toString() })
        await gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test')
          assert.strictEqual(tests.length, 4, output)
          const skippedByItr = tests.filter(event => event.content.meta[TEST_SKIPPED_BY_ITR] === 'true')
          assert.strictEqual(skippedByItr.length, 2, output)
          const passed = tests.filter(event => event.content.meta[TEST_STATUS] === 'pass')
          assert.strictEqual(passed.length, 1, output)
        })
        assert.strictEqual(childProcess.exitCode, 0, output)
      })

      it('can report git metadata', async () => {
        const searchCommitsRequestPromise = receiver.payloadReceived(
          ({ url }) => url.endsWith('/api/v2/git/repository/search_commits'),
          25000
        )
        const packfileRequestPromise = receiver
          .payloadReceived(({ url }) => url.endsWith('/api/v2/git/repository/packfile'), 25000)

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/spec.cy.js',
            },
          }
        )

        const [, searchCommitRequest, packfileRequest] = await Promise.all([
          once(childProcess, 'exit'),
          searchCommitsRequestPromise,
          packfileRequestPromise,
        ])
        assert.strictEqual(searchCommitRequest.headers['dd-api-key'], '1')
        assert.strictEqual(packfileRequest.headers['dd-api-key'], '1')
      })

      it('does not report code coverage if disabled by the API', async () => {
        let hasReportedCodeCoverage = false
        receiver.setSettings({
          code_coverage: false,
          tests_skipping: false,
        })

        receiver.assertPayloadReceived(() => {
          hasReportedCodeCoverage = true
        }, ({ url }) => url.endsWith('/api/v2/citestcov')).catch(() => {})

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/spec.cy.js',
            },
          }
        )

        const receiverPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const eventTypes = events.map(event => event.type)
          assertObjectContains(eventTypes, ['test', 'test_session_end', 'test_module_end', 'test_suite_end'])
        })

        await receiverPromise
        assert.strictEqual(hasReportedCodeCoverage, false)
      })

      it('can skip tests received by the intelligent test runner API and still reports code coverage', async () => {
        receiver.setSuitesToSkip([{
          type: 'test',
          attributes: {
            name: 'context passes',
            suite: 'cypress/e2e/other.cy.js',
          },
        }])
        const coverageRequestPromise = receiver
          .payloadReceived(({ url }) => url.endsWith('/api/v2/citestcov'), 25000)
          .then(coverageRequest => {
            assert.strictEqual(coverageRequest.headers['dd-api-key'], '1')
          })

        const skippableRequestPromise = receiver
          .payloadReceived(({ url }) => url.endsWith('/api/v2/ci/tests/skippable'), 25000)
          .then(skippableRequest => {
            assert.strictEqual(skippableRequest.headers['dd-api-key'], '1')
          })

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/{other,spec}.cy.js',
            },
          }
        )

        const eventsPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const eventTypes = events.map(event => event.type)

          const skippedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/other.cy.js.context passes'
          ).content
          assert.strictEqual(skippedTest.meta[TEST_STATUS], 'skip')
          assert.strictEqual(skippedTest.meta[TEST_SKIPPED_BY_ITR], 'true')

          assertObjectContains(eventTypes, ['test', 'test_session_end', 'test_module_end', 'test_suite_end'])

          const testSession = events.find(event => event.type === 'test_session_end').content
          assert.strictEqual(testSession.meta[TEST_ITR_TESTS_SKIPPED], 'true')
          assert.strictEqual(testSession.meta[TEST_CODE_COVERAGE_ENABLED], 'true')
          assert.strictEqual(testSession.meta[TEST_ITR_SKIPPING_ENABLED], 'true')
          assert.strictEqual(testSession.metrics[TEST_ITR_SKIPPING_COUNT], 1)
          assert.strictEqual(testSession.meta[TEST_ITR_SKIPPING_TYPE], 'test')
          const testModule = events.find(event => event.type === 'test_module_end').content
          assert.strictEqual(testModule.meta[TEST_ITR_TESTS_SKIPPED], 'true')
          assert.strictEqual(testModule.meta[TEST_CODE_COVERAGE_ENABLED], 'true')
          assert.strictEqual(testModule.meta[TEST_ITR_SKIPPING_ENABLED], 'true')
          assert.strictEqual(testModule.metrics[TEST_ITR_SKIPPING_COUNT], 1)
          assert.strictEqual(testModule.meta[TEST_ITR_SKIPPING_TYPE], 'test')
          assertItrSkippingEnabledTags(events, 'true')
        })

        await Promise.all([
          eventsPromise,
          skippableRequestPromise,
          coverageRequestPromise,
        ])
      })

      over12It('does not count ITR-skipped tests twice when retrying a missing dd:beforeEach result', async () => {
        receiver.setSuitesToSkip([
          {
            type: 'test',
            attributes: {
              name: 'context passes',
              suite: 'cypress/e2e/other.cy.js',
            },
          },
          {
            type: 'test',
            attributes: {
              name: 'basic pass suite can pass',
              suite: 'cypress/e2e/basic-pass.js',
            },
          },
        ])

        const envVars = getCiVisAgentlessConfig(receiver.port)
        let testOutput = ''

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              CYPRESS_DD_BEFORE_EACH_NO_RESULT_ONCE: '1',
              SPEC_PATTERN: 'cypress/e2e/{basic-pass,other.cy}.js',
            },
          }
        )
        childProcess.stdout?.on('data', (data) => { testOutput += data })
        childProcess.stderr?.on('data', (data) => { testOutput += data })

        const eventsPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const skippedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/other.cy.js.context passes'
          ).content
          assert.strictEqual(skippedTest.meta[TEST_STATUS], 'skip')
          assert.strictEqual(skippedTest.meta[TEST_SKIPPED_BY_ITR], 'true')

          const skippedTestInOtherSpec = events.find(event =>
            event.content.resource === 'cypress/e2e/basic-pass.js.basic pass suite can pass'
          ).content
          assert.strictEqual(skippedTestInOtherSpec.meta[TEST_STATUS], 'skip')
          assert.strictEqual(skippedTestInOtherSpec.meta[TEST_SKIPPED_BY_ITR], 'true')

          const suites = events.filter(event => event.type === 'test_suite_end')
          assert.strictEqual(suites.length, 2)
          for (const { content } of suites) {
            assert.strictEqual(content.metrics[TEST_ITR_SKIPPING_COUNT], 1)
            assert.strictEqual(content.meta[TEST_ITR_TESTS_SKIPPED], 'true')
          }

          const testSession = events.find(event => event.type === 'test_session_end').content
          assert.strictEqual(testSession.metrics[TEST_ITR_SKIPPING_COUNT], 2)

          const testModule = events.find(event => event.type === 'test_module_end').content
          assert.strictEqual(testModule.metrics[TEST_ITR_SKIPPING_COUNT], 2)
        })

        const [[exitCode]] = await Promise.all([
          once(childProcess, 'exit'),
          eventsPromise,
        ])

        assert.strictEqual(exitCode, 0, 'cypress process should exit successfully')
        assert.match(testOutput, /\[datadog:test\] dd:beforeEach call 1/)
        assert.match(testOutput, /\[datadog:test\] dd:beforeEach call 2/)
      })

      it('does not skip tests if test skipping is disabled by the API', async () => {
        let hasRequestedSkippable = false
        receiver.setSettings({
          itr_enabled: true,
          code_coverage: true,
          tests_skipping: false,
        })

        receiver.setSuitesToSkip([{
          type: 'test',
          attributes: {
            name: 'context passes',
            suite: 'cypress/e2e/other.cy.js',
          },
        }])

        receiver.assertPayloadReceived(() => {
          hasRequestedSkippable = true
        }, ({ url }) => url.endsWith('/api/v2/ci/tests/skippable'), 25000).catch(() => {})

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/other.cy.js',
            },
          }
        )

        const receiverPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const notSkippedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/other.cy.js.context passes'
          )
          assert.ok(notSkippedTest)
          assert.strictEqual(notSkippedTest.content.meta[TEST_STATUS], 'pass')
          const suite = events.find(event => event.type === 'test_suite_end').content
          assert.strictEqual(suite.metrics[TEST_ITR_SKIPPING_COUNT], 0)
          assert.strictEqual(suite.meta[TEST_ITR_TESTS_SKIPPED], 'false')
        })

        await receiverPromise
        assert.strictEqual(hasRequestedSkippable, false)
      })

      it('does not skip tests if suite is marked as unskippable', async () => {
        receiver.setSettings({
          itr_enabled: true,
          code_coverage: true,
          tests_skipping: true,
        })

        receiver.setSuitesToSkip([
          {
            type: 'test',
            attributes: {
              name: 'context passes',
              suite: 'cypress/e2e/other.cy.js',
            },
          },
          {
            type: 'test',
            attributes: {
              name: 'context passes',
              suite: 'cypress/e2e/spec.cy.js',
            },
          },
        ])
        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/{other,spec}.cy.js',
            },
          }
        )

        const receiverPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)

          const suites = events.filter(event => event.type === 'test_suite_end')
          assert.strictEqual(suites.length, 2)
          for (const { content } of suites) {
            const count = content.meta[TEST_SUITE] === 'cypress/e2e/other.cy.js' ? 1 : 0
            assert.strictEqual(content.metrics[TEST_ITR_SKIPPING_COUNT], count)
            assert.strictEqual(content.meta[TEST_ITR_TESTS_SKIPPED], count > 0 ? 'true' : 'false')
          }

          const testSession = events.find(event => event.type === 'test_session_end').content
          const testModule = events.find(event => event.type === 'test_module_end').content

          assert.strictEqual(testSession.meta[TEST_ITR_UNSKIPPABLE], 'true')
          assert.strictEqual(testSession.meta[TEST_ITR_FORCED_RUN], 'true')
          assert.strictEqual(testModule.meta[TEST_ITR_UNSKIPPABLE], 'true')
          assert.strictEqual(testModule.meta[TEST_ITR_FORCED_RUN], 'true')

          const unskippablePassedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/spec.cy.js.context passes'
          )
          const unskippableFailedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/spec.cy.js.other context fails'
          )
          assert.strictEqual(unskippablePassedTest.content.meta[TEST_STATUS], 'pass')
          assert.strictEqual(unskippablePassedTest.content.meta[TEST_ITR_UNSKIPPABLE], 'true')
          assert.strictEqual(unskippablePassedTest.content.meta[TEST_ITR_FORCED_RUN], 'true')

          assert.strictEqual(unskippableFailedTest.content.meta[TEST_STATUS], 'fail')
          assert.strictEqual(unskippableFailedTest.content.meta[TEST_ITR_UNSKIPPABLE], 'true')
          // This was not going to be skipped
          assert.ok(!(TEST_ITR_FORCED_RUN in unskippableFailedTest.content.meta))
        })

        await receiverPromise
      })

      it('only sets forced to run if test was going to be skipped by ITR', async () => {
        receiver.setSettings({
          code_coverage: true,
          tests_skipping: true,
        })

        receiver.setSuitesToSkip([
          {
            type: 'test',
            attributes: {
              name: 'context passes',
              suite: 'cypress/e2e/other.cy.js',
            },
          },
        ])

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/{other,spec}.cy.js',
            },
          }
        )

        const receiverPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)

          const testSession = events.find(event => event.type === 'test_session_end').content
          const testModule = events.find(event => event.type === 'test_module_end').content

          assert.strictEqual(testSession.meta[TEST_ITR_UNSKIPPABLE], 'true')
          assert.ok(!(TEST_ITR_FORCED_RUN in testSession.meta))
          assert.strictEqual(testModule.meta[TEST_ITR_UNSKIPPABLE], 'true')
          assert.ok(!(TEST_ITR_FORCED_RUN in testModule.meta))

          const unskippablePassedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/spec.cy.js.context passes'
          )
          const unskippableFailedTest = events.find(event =>
            event.content.resource === 'cypress/e2e/spec.cy.js.other context fails'
          )
          assert.strictEqual(unskippablePassedTest.content.meta[TEST_STATUS], 'pass')
          assert.strictEqual(unskippablePassedTest.content.meta[TEST_ITR_UNSKIPPABLE], 'true')
          // This was not going to be skipped
          assert.ok(!(TEST_ITR_FORCED_RUN in unskippablePassedTest.content.meta))

          assert.strictEqual(unskippableFailedTest.content.meta[TEST_STATUS], 'fail')
          assert.strictEqual(unskippableFailedTest.content.meta[TEST_ITR_UNSKIPPABLE], 'true')
          // This was not going to be skipped
          assert.ok(!(TEST_ITR_FORCED_RUN in unskippableFailedTest.content.meta))
        })

        await receiverPromise
      })

      it('sets _dd.ci.itr.tests_skipped to false if the received test is not skipped', async () => {
        receiver.setSuitesToSkip([{
          type: 'test',
          attributes: {
            name: 'fake name',
            suite: 'i/dont/exist.spec.js',
          },
        }])
        const skippableRequestPromise = receiver
          .payloadReceived(({ url }) => url.endsWith('/api/v2/ci/tests/skippable'), 30000)
          .then(skippableRequest => {
            assert.strictEqual(skippableRequest.headers['dd-api-key'], '1')
          })

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/spec.cy.js',
            },
          }
        )

        const eventsPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testSession = events.find(event => event.type === 'test_session_end').content
          assert.strictEqual(testSession.meta[TEST_ITR_TESTS_SKIPPED], 'false')
          assert.strictEqual(testSession.meta[TEST_CODE_COVERAGE_ENABLED], 'true')
          assert.strictEqual(testSession.meta[TEST_ITR_SKIPPING_ENABLED], 'true')
          assert.strictEqual(testSession.metrics[TEST_ITR_SKIPPING_COUNT], 0)
          const testModule = events.find(event => event.type === 'test_module_end').content
          assert.strictEqual(testModule.meta[TEST_ITR_TESTS_SKIPPED], 'false')
          assert.strictEqual(testModule.meta[TEST_CODE_COVERAGE_ENABLED], 'true')
          assert.strictEqual(testModule.meta[TEST_ITR_SKIPPING_ENABLED], 'true')
          assert.strictEqual(testModule.metrics[TEST_ITR_SKIPPING_COUNT], 0)
          assertItrSkippingEnabledTags(events, 'true')
        })

        await Promise.all([
          eventsPromise,
          skippableRequestPromise,
        ])
      })

      it('reports itr_correlation_id in tests', async () => {
        const itrCorrelationId = '4321'
        receiver.setItrCorrelationId(itrCorrelationId)

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          testCommand,
          {
            cwd,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
              SPEC_PATTERN: 'cypress/e2e/spec.cy.js',
            },
          }
        )

        const eventsPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          assert.ok(tests.length > 0, `Expected ${tests.length} > 0`)
          tests.forEach(test => {
            assert.strictEqual(test.itr_correlation_id, itrCorrelationId)
          })
        })

        await eventsPromise
      })

      it('reports code coverage relative to the repository root, not working directory', async () => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: true,
          tests_skipping: false,
        })
        let command

        if (type === 'commonJS') {
          const commandSuffix = version === '6.7.0'
            ? '--config-file cypress-config.json --spec "cypress/e2e/*.cy.js"'
            : ''
          command = `../../node_modules/.bin/cypress run ${commandSuffix}`
        } else {
          command = 'node ../../cypress-esm-config.mjs'
        }

        const envVars = getCiVisAgentlessConfig(receiver.port)

        childProcess = exec(
          command,
          {
            cwd: `${cwd}/ci-visibility/subproject`,
            env: {
              ...envVars,
              CYPRESS_BASE_URL: webAppBaseUrl,
            },
          }
        )

        const eventsPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcov', payloads => {
          const coveredFiles = payloads
            .flatMap(({ payload }) => payload)
            .flatMap(({ content: { coverages } }) => coverages)
            .flatMap(({ files }) => files)
            .map(({ filename }) => filename)

          assertObjectContains(coveredFiles, [
            'ci-visibility/subproject/src/utils.tsx',
            'ci-visibility/subproject/src/App.tsx',
            'ci-visibility/subproject/src/index.tsx',
            'ci-visibility/subproject/cypress/e2e/spec.cy.js',
          ])
        })

        await eventsPromise
      })
    })

    it('still reports correct format if there is a plugin incompatibility', async () => {
      const envVars = getCiVisEvpProxyConfig(receiver.port)

      childProcess = exec(
        testCommand,
        {
          cwd,
          env: {
            ...envVars,
            CYPRESS_BASE_URL: webAppBaseUrl,
            CYPRESS_ENABLE_INCOMPATIBLE_PLUGIN: '1',
            SPEC_PATTERN: 'cypress/e2e/spec.cy.js',
          },
        }
      )

      const receiverPromise = gatherCypressPayloads(receiver, childProcess, '/api/v2/citestcycle', payloads => {
        const events = payloads.flatMap(({ payload }) => payload.events)

        const testEvents = events.filter(event => event.type === 'test')
        const testModuleEvent = events.find(event => event.type === 'test_module_end')
        assert.ok(testEvents.length > 0, `Expected ${testEvents.length} > 0`)
        assert.ok(testModuleEvent)

        testEvents.forEach(testEvent => {
          assert.ok(testEvent.content.test_suite_id)
          assert.ok(testEvent.content.test_module_id)
          assert.ok(testEvent.content.test_session_id)
          assert.notStrictEqual(testEvent.content.test_suite_id, testModuleEvent.content.test_module_id)
        })
      })

      await receiverPromise
    })
  })
})
