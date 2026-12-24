'use strict'

const assert = require('node:assert/strict')
const { exec, execSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')

const satisfies = require('semifies')

const {
  sandboxCwd,
  useSandbox,
  getCiVisAgentlessConfig,
  createParallelIt,
} = require('../helpers')
const {
  TEST_STATUS,
  TEST_FINAL_STATUS,
  TEST_SOURCE_FILE,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_RETRY_REASON,
  TEST_RETRY_REASON_TYPES,
  TEST_IS_MODIFIED,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_NAME,
} = require('../../packages/dd-trace/src/plugins/util/test')

const { PLAYWRIGHT_VERSION } = process.env

const NUM_RETRIES_EFD = 3
const IMPACTED_SOURCE = 'ci-visibility/playwright-tests-impacted-tests/impacted-cases.js'
const SERIAL_SOURCE = 'ci-visibility/playwright-serial-impacted/serial-test.js'
const NEW_SERIAL_SOURCE = 'ci-visibility/playwright-serial-new/serial-new-test.js'
const CHANGED_TEST = 'impacted test should be impacted'
const UNCHANGED_TEST = 'impacted test unchanged sibling'

const { getLatestPlaywrightSpecifier, oldest } = require('./versions')
const latest = getLatestPlaywrightSpecifier()
const versions = [oldest, latest]

let outputDirId = 0

// Concurrent runs share the sandbox. Playwright removes its output dir on startup and worker artifacts on exit.
function getUniqueOutputDir () {
  return `./test-results-impacted-tests-${++outputDirId}`
}

const DEFAULT_IMPACTED_KNOWN_TESTS = {
  playwright: {
    'impacted-test.js': [CHANGED_TEST, UNCHANGED_TEST],
    'unimpacted-test.js':
      ['unimpacted test should not be impacted'],
  },
}

const IMPACTED_QUARANTINE_MANAGEMENT_TESTS = {
  playwright: {
    suites: {
      'impacted-test.js': {
        tests: {
          [CHANGED_TEST]: {
            properties: {
              quarantined: true,
            },
          },
        },
      },
    },
  },
}

const IMPACTED_ATF_MANAGEMENT_TESTS = {
  playwright: {
    suites: {
      'impacted-test.js': {
        tests: {
          [CHANGED_TEST]: {
            properties: {
              attempt_to_fix: true,
              quarantined: true,
            },
          },
        },
      },
    },
  },
}

versions.forEach((version) => {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) return
  if (PLAYWRIGHT_VERSION === 'latest' && version !== latest) return

  // Playwright 1.38 introduced the root-suite hook used for Impacted Tests and EFD.
  const contextNewVersions = satisfies(version, '>=1.38.0') || version === 'latest' ? context : context.skip

  describe(`playwright@${version}`, function () {
    const it = createParallelIt(global.it, { withReceiver: true })

    this.timeout(80000)
    useSandbox([`@playwright/test@${version}`], true)

    contextNewVersions('impacted tests', () => {
      let cwd

      // Add git setup before running impacted tests
      before(function () {
        cwd = sandboxCwd()
        execSync('git checkout -b feature-branch', { cwd, stdio: 'ignore' })
        const file = path.join(cwd, IMPACTED_SOURCE)
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('toBe(2)', 'toBe(3)'))
        const serial = path.join(cwd, SERIAL_SOURCE)
        fs.writeFileSync(serial, fs.readFileSync(serial, 'utf8')
          .replace('toBe(true)', 'toBeTruthy()').replace('1 + 1', '2 + 0'))
        const newSerial = path.join(cwd, NEW_SERIAL_SOURCE)
        fs.writeFileSync(newSerial, fs.readFileSync(newSerial, 'utf8').replace('1 + 1', '2 + 0'))
        execSync(`git add ${IMPACTED_SOURCE} ${SERIAL_SOURCE} ${NEW_SERIAL_SOURCE}`, { cwd, stdio: 'ignore' })
        execSync('git commit -m "modify selected test bodies" --no-verify', { cwd, stdio: 'ignore' })
      })

      after(function () {
        execSync('git checkout -', { cwd, stdio: 'ignore' })
        execSync('git branch -D feature-branch', { cwd, stdio: 'ignore' })
      })

      /**
       * @param {import('../ci-visibility-intake').FakeCiVisIntake} receiver
       * @param {object} options
       * @param {boolean} options.isModified
       * @param {boolean} [options.isEfd]
       * @param {boolean} [options.isEfdEnabled]
       * @param {boolean} [options.isNew]
       * @param {Record<string, string>} [extraEnvVars]
       */
      const runImpactedTest = async (
        receiver,
        { isModified, isEfd = false, isEfdEnabled = isEfd, isNew = false },
        extraEnvVars = {}
      ) => {
        let proc
        try {
          proc = exec(
            './node_modules/.bin/playwright test -c playwright.config.js',
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                TEST_DIR: './ci-visibility/playwright-tests-impacted-tests',
                GITHUB_BASE_REF: '',
                PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
                ...extraEnvVars,
              },
            }
          )

          const testAssertions = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const session = events.find(event => event.type === 'test_session_end').content
              assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], isEfdEnabled ? 'true' : undefined)

              const retries = isEfd ? NUM_RETRIES_EFD : 0
              const expected = [
                { resource: `impacted-test.js.${CHANGED_TEST}`, file: IMPACTED_SOURCE, isModified, isNew, retries },
                {
                  resource: `impacted-test.js.${UNCHANGED_TEST}`,
                  file: IMPACTED_SOURCE,
                  isNew,
                  retries: isNew ? retries : 0,
                },
                {
                  resource: 'unimpacted-test.js.unimpacted test should not be impacted',
                  file: 'ci-visibility/playwright-tests-impacted-tests/unimpacted-test.js',
                  retries: 0,
                },
              ]
              for (const test of expected) {
                const attempts = tests.filter(({ resource }) => resource === test.resource)
                assert.strictEqual(attempts.length, 1 + test.retries, test.resource)
                const retried = attempts.filter(({ meta }) => meta[TEST_IS_RETRY] === 'true')
                assert.strictEqual(retried.length, test.retries, test.resource)
                for (const { meta } of attempts) {
                  const status = meta[TEST_NAME] === CHANGED_TEST ? 'fail' : 'pass'
                  assert.strictEqual(meta[TEST_STATUS], status, test.resource)
                  assert.strictEqual(meta[TEST_SOURCE_FILE], test.file, test.resource)
                  assert.strictEqual(meta[TEST_IS_MODIFIED], test.isModified ? 'true' : undefined, test.resource)
                  assert.strictEqual(meta[TEST_IS_NEW], test.isNew ? 'true' : undefined, test.resource)
                  assert.strictEqual(meta[TEST_EARLY_FLAKE_ABORT_REASON], undefined, test.resource)
                  const reason = TEST_IS_RETRY in meta ? TEST_RETRY_REASON_TYPES.efd : undefined
                  assert.strictEqual(meta[TEST_RETRY_REASON], reason, test.resource)
                }
              }
              assert.strictEqual(tests.length, expected.reduce((sum, test) => sum + 1 + test.retries, 0))
            }, { hardTimeout: 60_000 }
          )
          await Promise.all([once(proc, 'exit'), testAssertions])
        } finally {
          proc?.kill()
        }
      }

      for (const { scenario, newPrerequisite, newDependent, slowMember, slowRetries = 1, atf, faulty, staticSkip } of [
        { scenario: 'known prerequisite' },
        { scenario: 'new prerequisite', newPrerequisite: true },
        { scenario: 'new dependent with only an independent edit', newDependent: true },
        { scenario: 'statically skipped sibling', staticSkip: true },
        { scenario: 'faulty session', faulty: true },
        { scenario: 'slow prerequisite', slowMember: 'prerequisite' },
        { scenario: 'slow dependent', slowMember: 'dependent' },
        { scenario: 'dependent with zero retries', slowMember: 'dependent', slowRetries: 0 },
        { scenario: 'Attempt to Fix prerequisite', atf: true },
      ]) {
        it(`never retries a serial dependent alone (${scenario})`, async (receiver, run) => {
          const names = ['serial prerequisite', 'serial nested dependent', 'independent']
          const source = newDependent ? NEW_SERIAL_SOURCE : SERIAL_SOURCE
          const newName = newPrerequisite ? names[0] : newDependent ? names[1] : undefined
          const known = names.filter(name => name !== newName)
          if (staticSkip) known.push('serial skipped sibling')
          receiver.setKnownTests({ playwright: faulty ? {} : { [path.basename(source)]: known } })
          if (atf) {
            receiver.setTestManagementTests({
              playwright: {
                suites: { 'serial-test.js': { tests: { [names[0]]: { properties: { attempt_to_fix: true } } } } },
              },
            })
          }
          receiver.setSettings({
            impacted_tests_enabled: true,
            known_tests_enabled: true,
            test_management: { enabled: Boolean(atf), attempt_to_fix_retries: 1 },
            early_flake_detection: {
              enabled: true,
              slow_test_retries: { '5s': 2, '10s': slowRetries, '30s': slowRetries },
              faulty_session_threshold: faulty ? 0 : 100,
            },
          })
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: path.dirname(source),
              SLOW_SERIAL_MEMBER: slowMember,
              STATIC_SERIAL_SKIP: staticSkip ? '1' : undefined,
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
              GITHUB_BASE_REF: '',
            },
          })
          const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'),
            payloads => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const tests = events.filter(event => event.type === 'test').map(event => event.content.meta)
              if (faulty) {
                const session = events.find(event => event.type === 'test_session_end').content
                assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty')
                assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
              }
              if (staticSkip) {
                const skipped = tests.filter(meta => meta[TEST_NAME] === 'serial skipped sibling')
                assert.strictEqual(skipped.length, 1)
                assert.strictEqual(skipped[0][TEST_STATUS], 'skip')
                assert.strictEqual(skipped[0][TEST_IS_RETRY], undefined)
              }
              for (const [index, name] of names.entries()) {
                const attempts = tests.filter(meta => meta[TEST_NAME] === name)
                const serialRetries = atf ? 0 : slowMember ? slowRetries : 2
                const efd = faulty ? 0 : index === 2 ? 2 : serialRetries
                const retries = atf && index === 0 ? 1 : efd
                assert.strictEqual(attempts.length, retries + 1, name)
                assert.strictEqual(attempts.filter(meta => meta[TEST_IS_RETRY]).length, retries, name)
                const efdAttempts = attempts.filter(meta => meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd)
                assert.strictEqual(efdAttempts.length, efd, name)
                assert.strictEqual(attempts.filter(meta => meta[TEST_FINAL_STATUS] === 'pass').length, 1, name)
                for (const meta of attempts) {
                  assert.strictEqual(meta[TEST_STATUS], 'pass', name)
                  const modified = index === 2 || (index === 1 && !newDependent)
                  assert.strictEqual(meta[TEST_IS_MODIFIED], modified ? 'true' : undefined, name)
                  assert.strictEqual(meta[TEST_IS_NEW], name === newName ? 'true' : undefined, name)
                }
              }
            })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), events])
          assert.strictEqual(exitCode, 0)
        })
      }

      it('releases serial retry workers after the dispatcher skips a dependent', async (receiver, run) => {
        receiver.setKnownTests({
          playwright: { 'serial-test.js': ['serial prerequisite', 'serial nested dependent', 'independent'] },
        })
        receiver.setSettings({
          impacted_tests_enabled: true,
          known_tests_enabled: true,
          early_flake_detection: { enabled: true, slow_test_retries: { '5s': 1 } },
        })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=2', {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: path.dirname(SERIAL_SOURCE),
            FAIL_SERIAL_ORIGINAL: '1',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            GITHUB_BASE_REF: '',
          },
        })
        const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content.meta)
            for (const name of ['serial prerequisite', 'serial nested dependent']) {
              const retries = tests.filter(meta =>
                meta[TEST_NAME] === name && meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd)
              assert.strictEqual(retries.length, 1, name)
              assert.strictEqual(retries[0][TEST_STATUS], 'pass', name)
              assert.strictEqual(retries[0][TEST_FINAL_STATUS], 'pass', name)
              const finals = tests.filter(meta => meta[TEST_NAME] === name && meta[TEST_FINAL_STATUS])
              assert.strictEqual(finals.length, 1, name)
            }
          })
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), events])
        assert.strictEqual(exitCode, 1)
      })

      for (const middle of ['pass', 'fail', 'skip']) {
        it(`preserves the EFD outcome across skip, ${middle}, skip in a serial group`, async (receiver, run) => {
          const dependent = 'serial nested dependent'
          receiver.setKnownTests({
            playwright: { 'serial-test.js': ['serial prerequisite', dependent, 'independent'] },
          })
          receiver.setSettings({
            impacted_tests_enabled: true,
            known_tests_enabled: true,
            early_flake_detection: { enabled: true, slow_test_retries: { '5s': 2 } },
          })
          // One worker makes the last failed prerequisite deterministically follow the middle attempt.
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: path.dirname(SERIAL_SOURCE),
              SERIAL_MIDDLE_OUTCOME: middle,
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
              GITHUB_BASE_REF: '',
            },
          })
          const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'),
            payloads => {
              const attempts = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test' && event.content.meta[TEST_NAME] === dependent)
                .map(event => event.content.meta)
              assert.deepStrictEqual(attempts.map(meta => meta[TEST_STATUS]).sort(), ['skip', middle, 'skip'].sort())
              const finals = attempts.filter(meta => meta[TEST_FINAL_STATUS])
              assert.strictEqual(finals.length, 1)
              assert.strictEqual(finals[0][TEST_STATUS], 'skip')
              assert.strictEqual(finals[0][TEST_FINAL_STATUS], middle)
              assert.strictEqual(finals[0][TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
            })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), events])
          assert.strictEqual(exitCode, 1)
        })
      }

      context('test is not new', () => {
        it('does not report out-of-budget EFD clones when fail-fast stops dispatch', async (receiver, run) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setSettings({
            impacted_tests_enabled: true,
            known_tests_enabled: true,
            // Plan two rounds at discovery, but the original failure earns none.
            early_flake_detection: { enabled: true, slow_test_retries: { '5s': 0, '5m': 2 } },
          })
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1 --max-failures=1', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: path.dirname(IMPACTED_SOURCE),
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
              GITHUB_BASE_REF: '',
            },
          })
          const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'),
            payloads => {
              const attempts = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test' && event.content.meta[TEST_NAME] === CHANGED_TEST)
                .map(event => event.content.meta)
              assert.strictEqual(attempts.length, 1)
              assert.strictEqual(attempts[0][TEST_STATUS], 'fail')
              assert.strictEqual(attempts[0][TEST_FINAL_STATUS], 'fail')
              assert.strictEqual(attempts[0][TEST_EARLY_FLAKE_ABORT_REASON], 'slow')
              assert.strictEqual(attempts[0][TEST_IS_RETRY], undefined)
            })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), events])
          assert.strictEqual(exitCode, 1)
        })

        it('should be detected as impacted', async (receiver) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setSettings({ impacted_tests_enabled: true })
          await runImpactedTest(receiver, { isModified: true })
        })

        it('quarantines EFD-managed impacted tests without native retry duplication', async (receiver) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setTestManagementTests(IMPACTED_QUARANTINE_MANAGEMENT_TESTS)
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '5s': NUM_RETRIES_EFD,
                '10s': NUM_RETRIES_EFD,
              },
              faulty_session_threshold: 100,
            },
            known_tests_enabled: true,
            test_management: { enabled: true },
          })

          let testOutput = ''
          let proc
          try {
            proc = exec(
              './node_modules/.bin/playwright test -c playwright.config.js impacted-test.js --retries=1',
              {
                cwd,
                env: {
                  ...getCiVisAgentlessConfig(receiver.port),
                  TEST_DIR: './ci-visibility/playwright-tests-impacted-tests',
                  GITHUB_BASE_REF: '',
                  PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
                },
              }
            )
            proc.stdout?.on('data', data => { testOutput += data.toString() })
            proc.stderr?.on('data', data => { testOutput += data.toString() })

            const eventsPromise = receiver
              .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
                const events = payloads.flatMap(({ payload }) => payload.events)
                const tests = events.filter(event => event.type === 'test').map(event => event.content)
                const testSession = events.find(event => event.type === 'test_session_end').content
                const quarantinedTests = tests.filter(
                  test => test.meta[TEST_MANAGEMENT_IS_QUARANTINED] === 'true'
                )

                assert.strictEqual(testSession.meta[TEST_STATUS], 'pass')
                assert.strictEqual(quarantinedTests.length, NUM_RETRIES_EFD + 1)
                assert.ok(quarantinedTests.every(test => test.meta[TEST_STATUS] === 'fail'))
                assert.ok(quarantinedTests.every(test => test.meta[TEST_IS_MODIFIED] === 'true'))
                assert.strictEqual(
                  quarantinedTests.filter(test => test.meta[TEST_IS_RETRY] === 'true').length,
                  NUM_RETRIES_EFD
                )
              }, { hardTimeout: 60_000 })

            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 0, testOutput)
          } finally {
            proc?.kill()
          }
        })

        it('does not run EFD for a modified attempt to fix test', async (receiver) => {
          const numAttemptToFixRetries = 2
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setTestManagementTests(IMPACTED_ATF_MANAGEMENT_TESTS)
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: { '5s': NUM_RETRIES_EFD },
              faulty_session_threshold: 100,
            },
            known_tests_enabled: true,
            test_management: {
              enabled: true,
              attempt_to_fix_retries: numAttemptToFixRetries,
            },
          })

          let testOutput = ''
          let proc
          try {
            proc = exec(
              './node_modules/.bin/playwright test -c playwright.config.js impacted-test.js',
              {
                cwd,
                env: {
                  ...getCiVisAgentlessConfig(receiver.port),
                  TEST_DIR: './ci-visibility/playwright-tests-impacted-tests',
                  GITHUB_BASE_REF: '',
                  PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
                },
              }
            )
            proc.stdout?.on('data', data => { testOutput += data.toString() })
            proc.stderr?.on('data', data => { testOutput += data.toString() })

            const eventsPromise = receiver
              .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
                const events = payloads.flatMap(({ payload }) => payload.events)
                const tests = events
                  .filter(event => event.type === 'test')
                  .map(event => event.content)
                  .filter(test => test.meta[TEST_NAME] === CHANGED_TEST)
                const testSession = events.find(event => event.type === 'test_session_end').content

                assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
                assert.strictEqual(tests.length, 1)
                assert.strictEqual(tests.filter(test => test.meta[TEST_IS_MODIFIED] === 'true').length, 1)
                for (const test of tests) {
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
                  assert.notStrictEqual(test.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
                }

                const retries = tests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
                assert.strictEqual(retries.length, 0)
              }, { hardTimeout: 60_000 })

            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 1, testOutput)
          } finally {
            proc?.kill()
          }
        })

        it('does not manage impacted tests when the EFD retry budget is zero', async (receiver) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '5s': 0,
              },
            },
            known_tests_enabled: true,
          })
          await runImpactedTest(receiver, { isModified: true, isEfdEnabled: true })
        })

        it('retries only the changed known test, leaving its sibling and other files alone', async (receiver) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '5s': NUM_RETRIES_EFD,
                '10s': NUM_RETRIES_EFD,
              },
            },
            known_tests_enabled: true,
          })
          await runImpactedTest(
            receiver,
            { isModified: true, isEfd: true }
          )
        })

        it('should not be detected as impacted if disabled', async (receiver) => {
          receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
          receiver.setSettings({ impacted_tests_enabled: false })
          await runImpactedTest(receiver, { isModified: false })
        })

        it('should not be detected as impacted if DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED is false',
          async (receiver) => {
            receiver.setKnownTests(DEFAULT_IMPACTED_KNOWN_TESTS)
            receiver.setSettings({ impacted_tests_enabled: true })
            await runImpactedTest(
              receiver,
              { isModified: false },
              { DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: '0' }
            )
          })
      })

      context('test is new', () => {
        it('retries each new test once per EFD round and marks only the changed one as modified', async (receiver) => {
          receiver.setKnownTests({
            playwright: {
              'unimpacted-test.js':
                ['unimpacted test should not be impacted'],
            },
          })
          receiver.setSettings({
            impacted_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              slow_test_retries: {
                '5s': NUM_RETRIES_EFD,
                '10s': NUM_RETRIES_EFD,
              },
            },
            known_tests_enabled: true,
          })
          await runImpactedTest(
            receiver,
            { isModified: true, isEfd: true, isNew: true }
          )
        })
      })
    })
  })
})
