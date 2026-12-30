'use strict'

const assert = require('node:assert/strict')
const { exec } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')

const {
  sandboxCwd,
  useSandbox,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
} = require('../helpers')
const { FakeCiVisIntake } = require('../ci-visibility-intake')
const {
  ERROR_MESSAGE,
  ERROR_STACK,
  ERROR_TYPE,
} = require('../../packages/dd-trace/src/constants')
const {
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  ITR_CORRELATION_ID,
  TEST_CODE_COVERAGE_ENABLED,
  TEST_CODE_COVERAGE_LINES_PCT,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_FAILURE_SUPPRESSION_REASON,
  TEST_FINAL_STATUS,
  TEST_FRAMEWORK,
  TEST_FRAMEWORK_VERSION,
  TEST_HAS_DYNAMIC_NAME,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_ITR_FORCED_RUN,
  TEST_ITR_SKIPPING_COUNT,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_ITR_UNSKIPPABLE,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_MODULE,
  TEST_NAME,
  TEST_RETRY_REASON,
  TEST_RETRY_REASON_TYPES,
  TEST_SESSION_EMPTY_REASON,
  TEST_SKIPPED_BY_ITR,
  TEST_SKIP_REASON,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_STATUS,
  TEST_SUITE,
} = require('../../packages/dd-trace/src/plugins/util/test')
const { getRstestVersions } = require('./versions')

const supportedVersions = getRstestVersions()
const requestedVersion = process.env.RSTEST_VERSION
const versions = requestedVersion && requestedVersion !== 'all'
  ? [requestedVersion === 'oldest'
      ? supportedVersions[0]
      : requestedVersion === 'latest' ? supportedVersions.at(-1) : requestedVersion]
  : [supportedVersions.at(-1)]

function assertCompleteSession (events, testOutput) {
  const testSessionEvent = events.find(e => e.type === 'test_session_end')
  const testModuleEvent = events.find(e => e.type === 'test_module_end')
  const testSuiteEvents = events.filter(e => e.type === 'test_suite_end')
  const testEvents = events.filter(e => e.type === 'test')

  assert.ok(testSessionEvent, `missing test_session_end:\n${testOutput}`)
  assert.ok(testModuleEvent, `missing test_module_end:\n${testOutput}`)

  const testSession = testSessionEvent.content
  const testModule = testModuleEvent.content
  const testSuites = testSuiteEvents.map(e => e.content)
  const tests = testEvents.map(e => e.content)

  const sessionId = testSession.test_session_id.toString()
  const moduleId = testModule.test_module_id.toString()

  assert.strictEqual(testModule.test_session_id.toString(), sessionId, testOutput)
  assert.strictEqual(testSession.meta[TEST_FRAMEWORK], 'rstest', testOutput)
  assert.strictEqual(testModule.meta[TEST_MODULE], 'rstest', testOutput)
  assert.ok(testSession.meta[TEST_FRAMEWORK_VERSION], testOutput)

  for (const suite of testSuites) {
    assert.strictEqual(suite.test_session_id.toString(), sessionId, testOutput)
    assert.strictEqual(suite.test_module_id.toString(), moduleId, testOutput)
    assert.strictEqual(suite.meta[TEST_FRAMEWORK], 'rstest', testOutput)
  }

  for (const test of tests) {
    assert.strictEqual(test.test_session_id.toString(), sessionId, testOutput)
    assert.strictEqual(test.test_module_id.toString(), moduleId, testOutput)
    assert.strictEqual(test.meta[TEST_FRAMEWORK], 'rstest', testOutput)
  }

  return { testSession, testModule, testSuites, tests }
}

function writeFixtureFiles (baseDir, files) {
  fs.rmSync(baseDir, { recursive: true, force: true })
  fs.mkdirSync(baseDir, { recursive: true })
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(baseDir, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, 'utf8')
  }
}

versions.forEach((version) => {
  describe(`rstest@${version}`, function () {
    this.timeout(120_000)

    let cwd
    let receiver
    let childProcess
    let testOutput
    let fixtureDir

    useSandbox([
      `@rstest/core@${version}`,
      `@rstest/coverage-v8@${version}`,
    ], true)

    before(function () {
      cwd = sandboxCwd()
      fixtureDir = path.join(cwd, 'rstest-fixtures')
    })

    beforeEach(async function () {
      testOutput = ''
      childProcess = null
      receiver = await new FakeCiVisIntake().start()
    })

    afterEach(async function () {
      if (childProcess && childProcess.exitCode === null) {
        childProcess.kill()
      }
      if (fixtureDir) {
        fs.rmSync(fixtureDir, { recursive: true, force: true })
      }
      await receiver.stop()
    })

    async function runRstest (args, env = {}, matchFn = ({ url }) => url.endsWith('/api/v2/citestcycle'), baseEnv) {
      testOutput = ''
      childProcess = exec(`./node_modules/.bin/rstest ${args}`, {
        cwd,
        env: {
          ...(baseEnv || getCiVisAgentlessConfig(receiver.port)),
          NODE_OPTIONS: '--import dd-trace/register.js -r dd-trace/ci/init',
          ...env,
        },
      })
      childProcess.stdout.on('data', chunk => { testOutput += chunk.toString() })
      childProcess.stderr.on('data', chunk => { testOutput += chunk.toString() })

      let collectedPayloads = []
      const gatherPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        matchFn,
        payloads => {
          collectedPayloads = payloads
        }
      ).catch(err => {
        err.message = `${err.message}\n--- child output ---\n${testOutput}`
        throw err
      })
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), gatherPromise])
      return { exitCode, payloads: collectedPayloads, testOutput }
    }

    for (const pool of ['forks', 'threads']) {
      it(`reports pass, fail, skip, todo, nested describe, and fixtures (${pool})`, async () => {
        receiver.setSettings({ itr_enabled: false })
        writeFixtureFiles(fixtureDir, {
          'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/**/*.test.mjs'],
  pool: '${pool}',
  includeTaskLocation: true,
}\n`,
          'basic.test.mjs': `import { describe, expect, test } from '@rstest/core'

const fixtureTest = test.extend({
  greeting: async ({}, use) => {
    await use('hello')
  },
})

describe('math suite', () => {
  test('passes', () => {
    expect(1 + 1).toBe(2)
  })

  test('fails with error', () => {
    throw new Error('boom from rstest')
  })

  test.skip('is skipped', () => {
    expect(1).toBe(2)
  })

  test.todo('is todo')

  test.fails('expected failure passes', () => {
    throw new Error('expected boom')
  })

  fixtureTest('uses extended fixture', ({ greeting }) => {
    expect(greeting).toBe('hello')
  })
})
`,
        })

        const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
        assert.strictEqual(exitCode, 1, testOutput)

        const events = payloads.flatMap(({ payload }) => payload.events)
        const { testSession, testModule, testSuites, tests } = assertCompleteSession(events, testOutput)

        assert.strictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
        assert.strictEqual(testModule.meta[TEST_STATUS], 'fail', testOutput)
        assert.strictEqual(testSuites.length, 1, testOutput)
        assert.strictEqual(testSuites[0].meta[TEST_STATUS], 'fail', testOutput)

        // Verify library capabilities metadata on payloads
        const testMetadata = payloads.find(p => p.payload?.metadata?.test)?.payload?.metadata?.test
        assert.ok(testMetadata, testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_AUTO_TEST_RETRIES], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_IMPACTED_TESTS], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], '1', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], '5', testOutput)
        assert.strictEqual(testMetadata[DD_CAPABILITIES_FAILED_TEST_REPLAY], undefined, testOutput)

        const byName = new Map(tests.map(t => [t.meta[TEST_NAME], t]))
        assert.strictEqual(byName.get('math suite passes')?.meta[TEST_STATUS], 'pass', testOutput)
        assert.strictEqual(byName.get('math suite passes')?.meta[TEST_FINAL_STATUS], 'pass', testOutput)
        assert.ok(Number(byName.get('math suite passes')?.metrics?.[TEST_SOURCE_START]) >= 1, testOutput)
        assert.match(byName.get('math suite passes')?.meta[TEST_SOURCE_FILE], /basic\.test\.mjs$/, testOutput)

        const failed = byName.get('math suite fails with error')
        assert.ok(failed, testOutput)
        assert.strictEqual(failed.meta[TEST_STATUS], 'fail', testOutput)
        assert.strictEqual(failed.meta[TEST_FINAL_STATUS], 'fail', testOutput)
        assert.strictEqual(failed.meta[ERROR_TYPE], 'Error', testOutput)
        assert.strictEqual(failed.meta[ERROR_MESSAGE], 'boom from rstest', testOutput)
        assert.ok(failed.meta[ERROR_STACK], testOutput)

        assert.strictEqual(byName.get('math suite is skipped')?.meta[TEST_STATUS], 'skip', testOutput)
        assert.strictEqual(byName.get('math suite is todo')?.meta[TEST_STATUS], 'skip', testOutput)
        assert.strictEqual(byName.get('math suite expected failure passes')?.meta[TEST_STATUS], 'pass', testOutput)
        assert.strictEqual(byName.get('math suite uses extended fixture')?.meta[TEST_STATUS], 'pass', testOutput)
      })
    }

    it('reports tests via agent proxy (EVP) and globals: true with isolate: false', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/**/*.test.mjs'],
  globals: true,
  isolate: false,
}\n`,
        'globals.test.mjs': `describe('globals suite', () => {
  it('works with global it', () => {
    expect(2 * 3).toBe(6)
  })
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        undefined,
        getCiVisEvpProxyConfig(receiver.port)
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_NAME], 'globals suite works with global it', testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass', testOutput)
    })

    it('reports programmatic API runs via createRstest()', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'prog.test.mjs': `import { expect, test } from '@rstest/core'
test('programmatic pass', () => {
  expect(true).toBe(true)
})
`,
        'run.mjs': `import { createRstest } from '@rstest/core/api'
const rstest = await createRstest({
  config: {
    include: ['rstest-fixtures/prog.test.mjs'],
  },
})
await rstest.run()
`,
      })

      childProcess = exec(`${process.execPath} rstest-fixtures/run.mjs`, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '--import dd-trace/register.js -r dd-trace/ci/init',
        },
      })
      childProcess.stdout.on('data', chunk => { testOutput += chunk.toString() })
      childProcess.stderr.on('data', chunk => { testOutput += chunk.toString() })

      let collected = []
      const gatherPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => { collected = payloads }
      )
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), gatherPromise])
      assert.strictEqual(exitCode, 0, testOutput)

      const events = collected.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_NAME], 'programmatic pass', testOutput)
    })

    it('reports expected empty session when passWithNoTests is enabled', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/nonexistent-*.test.mjs'],
  passWithNoTests: true,
}\n`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testModule } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(testSession.meta[TEST_SESSION_EMPTY_REASON], 'zero_tests', testOutput)
      assert.strictEqual(testModule.meta[TEST_SESSION_EMPTY_REASON], 'zero_tests', testOutput)
    })

    it('reports session line code coverage percentage with @rstest/coverage-v8', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/cov.test.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    include: ['rstest-fixtures/calc.mjs'],
    reporters: ['json'],
    reportsDirectory: 'rstest-fixtures/cov-out',
  },
}\n`,
        'calc.mjs': `export function add (a, b) {
  return a + b
}
export function sub (a, b) {
  return a - b
}
`,
        'cov.test.mjs': `import { expect, test } from '@rstest/core'
import { add } from './calc.mjs'

test('adds numbers', () => {
  expect(add(2, 3)).toBe(5)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testModule } = assertCompleteSession(events, testOutput)
      const sessionPct = testSession.metrics?.[TEST_CODE_COVERAGE_LINES_PCT]
      const modulePct = testModule.metrics?.[TEST_CODE_COVERAGE_LINES_PCT]
      assert.strictEqual(typeof sessionPct, 'number', testOutput)
      assert.ok(sessionPct > 0 && sessionPct <= 100, `unexpected lines_pct=${sessionPct}:\n${testOutput}`)
      assert.strictEqual(modulePct, sessionPct, testOutput)
    })

    it('supports Auto Test Retries (ATR), native retries, and noAutoRetry annotation', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
      })
      const counterFile = path.join(fixtureDir, 'atr-counter.txt')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/atr.test.mjs'],
}\n`,
        'atr.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'

const counterPath = ${JSON.stringify(counterFile)}

function nextCount (key) {
  let data = {}
  try {
    data = JSON.parse(fs.readFileSync(counterPath, 'utf8'))
  } catch {}
  data[key] = (data[key] || 0) + 1
  fs.writeFileSync(counterPath, JSON.stringify(data))
  return data[key]
}

test('flaky passes on second attempt', () => {
  const n = nextCount('flaky')
  if (n < 2) throw new Error('transient fail #' + n)
  expect(n).toBe(2)
})

test('always fails all retries', () => {
  throw new Error('permanent failure')
})

test('native retry test', { retry: 1 }, () => {
  const n = nextCount('native')
  if (n < 2) throw new Error('native retry fail')
  expect(n).toBe(2)
})

const noRetryFn = () => {
  throw new Error('no auto retry fail')
}
noRetryFn[Symbol.for('dd-trace:test-annotations')] = { noAutoRetry: true }
test('annotated no auto retry', noRetryFn)
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs', {
        DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
      })
      assert.strictEqual(exitCode, 1, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const flakyRuns = tests.filter(t => t.meta[TEST_NAME] === 'flaky passes on second attempt')
      assert.strictEqual(flakyRuns.length, 2, testOutput)
      assert.strictEqual(flakyRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(flakyRuns[0].meta[TEST_IS_RETRY], undefined, testOutput)
      assert.strictEqual(flakyRuns[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(flakyRuns[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(flakyRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
      assert.strictEqual(flakyRuns[1].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const alwaysFailRuns = tests.filter(t => t.meta[TEST_NAME] === 'always fails all retries')
      assert.strictEqual(alwaysFailRuns.length, 3, testOutput)
      assert.strictEqual(alwaysFailRuns[2].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true', testOutput)
      assert.strictEqual(alwaysFailRuns[2].meta[TEST_FINAL_STATUS], 'fail', testOutput)

      const nativeRuns = tests.filter(t => t.meta[TEST_NAME] === 'native retry test')
      assert.strictEqual(nativeRuns.length, 2, testOutput)
      assert.strictEqual(nativeRuns[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(nativeRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext, testOutput)

      const noRetryRuns = tests.filter(t => t.meta[TEST_NAME] === 'annotated no auto retry')
      assert.strictEqual(noRetryRuns.length, 1, testOutput)
      assert.strictEqual(noRetryRuns[0].meta[TEST_MANAGEMENT_NO_AUTO_RETRY], 'true', testOutput)
    })

    it('supports Early Flake Detection (EFD) and Known Tests', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: {
            '5s': 2,
            '10s': 1,
            '30s': 0,
            '5m': 0,
          },
          faulty_session_threshold: 100,
        },
      })
      const suiteRelPath = 'rstest-fixtures/efd.test.mjs'
      receiver.setKnownTests({
        rstest: {
          [suiteRelPath]: ['known stable test'],
        },
      })
      const counterFile = path.join(fixtureDir, 'efd-counter.txt')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/efd.test.mjs'],
}\n`,
        'efd.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'

const counterPath = ${JSON.stringify(counterFile)}

function nextCount (key) {
  let data = {}
  try {
    data = JSON.parse(fs.readFileSync(counterPath, 'utf8'))
  } catch {}
  data[key] = (data[key] || 0) + 1
  fs.writeFileSync(counterPath, JSON.stringify(data))
  return data[key]
}

test('known stable test', () => {
  expect(1).toBe(1)
})

test('brand new flaky test', () => {
  const n = nextCount('newFlaky')
  if (n === 1) throw new Error('flaky first run')
  expect(n).toBeGreaterThan(1)
})

test('2026 dynamic named test', () => {
  expect(true).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ENABLED], 'true', testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ABORT_REASON], undefined, testOutput)

      const knownRuns = tests.filter(t => t.meta[TEST_NAME] === 'known stable test')
      assert.strictEqual(knownRuns.length, 1, testOutput)
      assert.strictEqual(knownRuns[0].meta[TEST_IS_NEW], undefined, testOutput)

      const newFlakyRuns = tests.filter(t => t.meta[TEST_NAME] === 'brand new flaky test')
      assert.strictEqual(newFlakyRuns.length, 3, testOutput)
      assert.strictEqual(newFlakyRuns[0].meta[TEST_IS_NEW], 'true', testOutput)
      assert.strictEqual(newFlakyRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(newFlakyRuns[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(newFlakyRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd, testOutput)
      assert.strictEqual(newFlakyRuns[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(newFlakyRuns[2].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const dynRuns = tests.filter(t => t.meta[TEST_NAME] === '2026 dynamic named test')
      assert.strictEqual(dynRuns.length, 1, testOutput)
      assert.strictEqual(dynRuns[0].meta[TEST_HAS_DYNAMIC_NAME], 'true', testOutput)
    })

    it('supports Test Management (disable, quarantine, mustFail, and attempt to fix)', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 2,
        },
      })
      const suiteRelPath = 'rstest-fixtures/tm.test.mjs'
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRelPath]: {
              tests: {
                'disabled test': { properties: { disabled: true } },
                'quarantined test': { properties: { quarantined: true } },
                'quarantined mustFail test': { properties: { quarantined: true } },
                'attempt to fix passing': { properties: { attempt_to_fix: true } },
                'attempt to fix failing': { properties: { attempt_to_fix: true } },
              },
            },
          },
        },
      })
      const disabledMarker = path.join(fixtureDir, 'disabled-ran.txt')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/tm.test.mjs'],
}\n`,
        'tm.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'

test('disabled test', () => {
  fs.writeFileSync(${JSON.stringify(disabledMarker)}, 'ran')
  throw new Error('should not execute')
})

test('quarantined test', () => {
  throw new Error('quarantined boom')
})

const mustFailFn = () => {
  throw new Error('must fail boom')
}
mustFailFn[Symbol.for('dd-trace:test-annotations')] = { mustFail: true }
test('quarantined mustFail test', mustFailFn)

test('attempt to fix passing', () => {
  expect(1 + 1).toBe(2)
})

let atfFailCount = 0
test('attempt to fix failing', () => {
  atfFailCount++
  if (atfFailCount === 2) throw new Error('atf broke on repeat 2')
  expect(true).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 1, testOutput)
      assert.strictEqual(fs.existsSync(disabledMarker), false, 'disabled test must not execute')

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_MANAGEMENT_ENABLED], 'true', testOutput)

      const disabledEvent = tests.find(t => t.meta[TEST_NAME] === 'disabled test')
      assert.ok(disabledEvent, testOutput)
      assert.strictEqual(disabledEvent.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(disabledEvent.meta[TEST_FINAL_STATUS], 'skip', testOutput)
      assert.strictEqual(disabledEvent.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
      assert.strictEqual(disabledEvent.meta[TEST_SKIP_REASON], 'Flaky test is disabled by Datadog', testOutput)

      const quarantinedEvent = tests.find(t => t.meta[TEST_NAME] === 'quarantined test')
      assert.ok(quarantinedEvent, testOutput)
      assert.strictEqual(quarantinedEvent.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(quarantinedEvent.meta[TEST_FINAL_STATUS], 'skip', testOutput)
      assert.strictEqual(quarantinedEvent.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true', testOutput)
      assert.strictEqual(quarantinedEvent.meta[TEST_FAILURE_SUPPRESSION_REASON], 'quarantine', testOutput)

      const mustFailEvent = tests.find(t => t.meta[TEST_NAME] === 'quarantined mustFail test')
      assert.ok(mustFailEvent, testOutput)
      assert.strictEqual(mustFailEvent.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(mustFailEvent.meta[TEST_FINAL_STATUS], 'fail', testOutput)
      assert.strictEqual(mustFailEvent.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION], 'true', testOutput)
      assert.strictEqual(mustFailEvent.meta[TEST_FAILURE_SUPPRESSION_REASON], undefined, testOutput)

      const atfPassRuns = tests.filter(t => t.meta[TEST_NAME] === 'attempt to fix passing')
      assert.strictEqual(atfPassRuns.length, 3, testOutput)
      assert.strictEqual(atfPassRuns[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true', testOutput)
      assert.strictEqual(atfPassRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf, testOutput)
      assert.strictEqual(atfPassRuns[2].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'true', testOutput)
      assert.strictEqual(atfPassRuns[2].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const atfFailRuns = tests.filter(t => t.meta[TEST_NAME] === 'attempt to fix failing')
      assert.strictEqual(atfFailRuns.length, 2, testOutput)
      assert.strictEqual(atfFailRuns[1].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(atfFailRuns[1].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false', testOutput)
      assert.strictEqual(atfFailRuns[1].meta[TEST_FINAL_STATUS], 'fail', testOutput)

      // Verify Test Management session report and Attempt to Fix messages are emitted.
      assert.match(testOutput, /Datadog Test Optimization: attempting to fix .*attempt to fix passing/, testOutput)
      assert.match(testOutput, /Datadog Test Optimization: attempting to fix .*attempt to fix failing/, testOutput)
      assert.match(testOutput, /Datadog Test Optimization\n-{50}/, testOutput)
      assert.match(testOutput, /Attempt to fix failed: 1 of 5 execution\(s\) failed across 1 of 2 test\(s\)\./, testOutput)
      assert.match(testOutput, /Disabled: 1 test skipped\./, testOutput)
      assert.match(testOutput, /Quarantined: 1 test run; 1 failure did not affect the test session\./, testOutput)
    })

    it('suppresses exit code to 0 when only quarantined tests fail', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
        },
      })
      const suiteRelPath = 'rstest-fixtures/q-only.test.mjs'
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRelPath]: {
              tests: {
                'only quarantined failure': { properties: { quarantined: true } },
              },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/q-only.test.mjs'],
}\n`,
        'q-only.test.mjs': `import { test } from '@rstest/core'
test('only quarantined failure', () => {
  throw new Error('quarantined error')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)
      assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true', testOutput)
      assert.strictEqual(tests[0].meta[TEST_FAILURE_SUPPRESSION_REASON], 'quarantine', testOutput)
    })

    it('preserves disabled tag on attempt-to-fix and honors attempt-to-fix when retries=0', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      const suiteRelPath = 'rstest-fixtures/tm-atf-overlap.test.mjs'
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRelPath]: {
              tests: {
                'atf disabled quarantined passing': {
                  properties: { disabled: true, quarantined: true, attempt_to_fix: true },
                },
                'atf quarantined failing': {
                  properties: { quarantined: true, attempt_to_fix: true },
                },
              },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/tm-atf-overlap.test.mjs'],
}\n`,
        'tm-atf-overlap.test.mjs': `import { expect, test } from '@rstest/core'
test('atf disabled quarantined passing', () => {
  expect(1 + 1).toBe(2)
})
test('atf quarantined failing', () => {
  throw new Error('atf boom')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const overlapRuns = tests.filter(t => t.meta[TEST_NAME] === 'atf disabled quarantined passing')
      assert.strictEqual(overlapRuns.length, 1, testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_FINAL_STATUS], 'pass', testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true', testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true', testOutput)
      assert.strictEqual(overlapRuns[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'true', testOutput)

      const failRuns = tests.filter(t => t.meta[TEST_NAME] === 'atf quarantined failing')
      assert.strictEqual(failRuns.length, 1, testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_FINAL_STATUS], 'fail', testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true', testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true', testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false', testOutput)
      assert.strictEqual(failRuns[0].meta[TEST_FAILURE_SUPPRESSION_REASON], undefined, testOutput)
    })

    it('supports TIA: per-suite V8 coverage, suite skipping, and unskippable suites', async () => {
      const skippedSuiteRel = 'rstest-fixtures/skippable.test.mjs'
      const unskippableSuiteRel = 'rstest-fixtures/unskippable.test.mjs'
      const keptSuiteRel = 'rstest-fixtures/kept.test.mjs'
      const skippedMarker = path.join(fixtureDir, 'skipped-ran.txt')

      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: true,
      })
      receiver.setItrCorrelationId('rstest-corr-123')
      receiver.setSuitesToSkip([
        { type: 'suite', attributes: { suite: skippedSuiteRel } },
        { type: 'suite', attributes: { suite: unskippableSuiteRel } },
      ])

      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/**/*.test.mjs'],
}\n`,
        'helper.mjs': `export function multiply (a, b) {
  return a * b
}
`,
        'skippable.test.mjs': `import fs from 'node:fs'
import { test } from '@rstest/core'
test('should be skipped by TIA', () => {
  fs.writeFileSync(${JSON.stringify(skippedMarker)}, 'ran')
})
`,
        'unskippable.test.mjs': `/**
 * @datadog {"unskippable": true}
 */
import { expect, test } from '@rstest/core'
test('forced to run despite skippable list', () => {
  expect(1).toBe(1)
})
`,
        'kept.test.mjs': `import { expect, test } from '@rstest/core'
import { multiply } from './helper.mjs'
test('uses helper module', () => {
  expect(multiply(3, 4)).toBe(12)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      assert.strictEqual(fs.existsSync(skippedMarker), false, 'TIA-skipped suite must not execute')

      const cycleEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
        .flatMap(({ payload }) => payload.events)
      const covEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])

      const { testSession, testSuites } = assertCompleteSession(cycleEvents, testOutput)
      assert.strictEqual(testSession.meta[TEST_CODE_COVERAGE_ENABLED], 'true', testOutput)
      assert.strictEqual(testSession.meta[TEST_ITR_SKIPPING_ENABLED], 'true', testOutput)
      assert.strictEqual(testSession.metrics[TEST_ITR_SKIPPING_COUNT], 1, testOutput)

      const skippedSuite = testSuites.find(s => s.meta[TEST_SUITE] === skippedSuiteRel)
      assert.ok(skippedSuite, testOutput)
      assert.strictEqual(skippedSuite.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(skippedSuite.meta[TEST_SKIPPED_BY_ITR], 'true', testOutput)
      assert.strictEqual(skippedSuite[ITR_CORRELATION_ID], 'rstest-corr-123', testOutput)

      const unskippableSuite = testSuites.find(s => s.meta[TEST_SUITE] === unskippableSuiteRel)
      assert.ok(unskippableSuite, testOutput)
      assert.strictEqual(unskippableSuite.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(unskippableSuite.meta[TEST_ITR_UNSKIPPABLE], 'true', testOutput)
      assert.strictEqual(unskippableSuite.meta[TEST_ITR_FORCED_RUN], 'true', testOutput)

      const keptSuite = testSuites.find(s => s.meta[TEST_SUITE] === keptSuiteRel)
      assert.ok(keptSuite, testOutput)
      const keptCov = covEvents.find(c => Number(c.test_suite_id) === Number(keptSuite.test_suite_id))
      assert.ok(
        keptCov,
        `missing TIA coverage for kept suite (covEvents=${JSON.stringify(covEvents)}):\n${testOutput}`
      )
      const coveredFilenames = keptCov.files.map(f => f.filename)
      assert.ok(
        coveredFilenames.some(f => f.endsWith('rstest-fixtures/helper.mjs')),
        `expected helper.mjs in TIA coverage, got: ${JSON.stringify(coveredFilenames)}`
      )
      assert.ok(
        coveredFilenames.every(f => !f.includes('.rstest-temp') && !f.includes('rstest-setup.mjs')),
        `unexpected temp/setup path in TIA coverage: ${JSON.stringify(coveredFilenames)}`
      )
    })

    it('exits 0 and reports all_tests_skipped when TIA skips every suite', async () => {
      const onlySuiteRel = 'rstest-fixtures/only.test.mjs'
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: false,
        tests_skipping: true,
      })
      receiver.setSuitesToSkip([
        { type: 'suite', attributes: { suite: onlySuiteRel } },
      ])

      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/only.test.mjs'],
}\n`,
        'only.test.mjs': `import { test } from '@rstest/core'
test('never runs', () => {
  throw new Error('should be skipped')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      assert.ok(
        testOutput.includes(TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE),
        `expected all-tests-skipped message:\n${testOutput}`
      )

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(testSession.meta[TEST_SESSION_EMPTY_REASON], 'all_tests_skipped', testOutput)
      assert.strictEqual(testSuites.length, 1, testOutput)
      assert.strictEqual(testSuites[0].meta[TEST_SKIPPED_BY_ITR], 'true', testOutput)
    })

    it('supports dynamic ATR retry buckets', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/dyn-atr.test.mjs'],
}\n`,
        'dyn-atr.test.mjs': `import { test } from '@rstest/core'
test('fails within 5s bucket', () => {
  throw new Error('always fails')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs', {
        DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
        DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,2,3,4,5',
        DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '5',
      })
      assert.strictEqual(exitCode, 1, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'fails within 5s bucket')
      // 1 initial attempt + 1 dynamic retry from the <=5s bucket
      assert.strictEqual(runs.length, 2, testOutput)
      assert.strictEqual(runs[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(runs[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
      assert.strictEqual(runs[1].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true', testOutput)
    })

    it('reports suite-level errors when beforeAll fails', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/beforeall.test.mjs'],
}\n`,
        'beforeall.test.mjs': `import { beforeAll, expect, test } from '@rstest/core'
beforeAll(() => {
  throw new Error('suite setup exploded')
})
test('never reached', () => {
  expect(1).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 1, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(testSuites.length, 1, testOutput)
      assert.strictEqual(testSuites[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(testSuites[0].meta[ERROR_MESSAGE], 'suite setup exploded', testOutput)
    })

    it('reports tests across multi-project configs', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  projects: [
    { name: 'proj-a', include: ['rstest-fixtures/a.test.mjs'] },
    { name: 'proj-b', include: ['rstest-fixtures/b.test.mjs'] },
  ],
}\n`,
        'a.test.mjs': `import { expect, test } from '@rstest/core'
test('from project a', () => { expect(1).toBe(1) })
`,
        'b.test.mjs': `import { expect, test } from '@rstest/core'
test('from project b', () => { expect(2).toBe(2) })
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(testSuites.length, 2, testOutput)
      const names = tests.map(t => t.meta[TEST_NAME]).sort()
      assert.deepStrictEqual(names, ['from project a', 'from project b'], testOutput)
    })

    it('uploads generated LCOV coverage reports when coverage_report_upload_enabled is true', async () => {
      receiver.setSettings({
        itr_enabled: false,
        coverage_report_upload_enabled: true,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/cov-upload.test.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    include: ['rstest-fixtures/calc-upload.mjs'],
    reporters: ['lcov'],
    reportsDirectory: 'rstest-fixtures/cov-lcov',
  },
}\n`,
        'calc-upload.mjs': `export function double (x) {
  return x * 2
}
`,
        'cov-upload.test.mjs': `import { expect, test } from '@rstest/core'
import { double } from './calc-upload.mjs'
test('doubles', () => { expect(double(4)).toBe(8) })
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/cicovreprt')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      const uploadPayloads = payloads.filter(({ url }) => url.endsWith('/api/v2/cicovreprt'))
      assert.ok(uploadPayloads.length > 0, `expected /api/v2/cicovreprt upload:\n${testOutput}`)
    })

    it('marks EFD session faulty when new suites exceed faulty_session_threshold', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          faulty_session_threshold: 0,
        },
      })
      receiver.setKnownTests({ rstest: {} })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/faulty.test.mjs'],
}\n`,
        'faulty.test.mjs': `import { expect, test } from '@rstest/core'
test('new test in faulty session', () => { expect(true).toBe(true) })
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ENABLED], 'true', testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty', testOutput)
      const newTests = tests.filter(t => t.meta[TEST_NAME] === 'new test in faulty session')
      assert.strictEqual(newTests.length, 1, `expected faulty session to suppress EFD retries:\n${testOutput}`)
    })

    it('preserves user @rstest/coverage-v8 lines_pct while still exporting TIA coverage', async () => {
      const suiteRel = 'rstest-fixtures/both-cov.test.mjs'
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/both-cov.test.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    include: ['rstest-fixtures/both-helper.mjs'],
    reporters: ['json'],
    reportsDirectory: 'rstest-fixtures/both-cov-out',
  },
}\n`,
        'both-helper.mjs': `export function triple (x) {
  return x * 3
}
`,
        'both-cov.test.mjs': `import { expect, test } from '@rstest/core'
import { triple } from './both-helper.mjs'
test('triples number', () => {
  expect(triple(3)).toBe(9)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const cycleEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
        .flatMap(({ payload }) => payload.events)
      const covEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])

      const { testSession, testSuites } = assertCompleteSession(cycleEvents, testOutput)
      const sessionPct = testSession.metrics?.[TEST_CODE_COVERAGE_LINES_PCT]
      assert.strictEqual(typeof sessionPct, 'number', testOutput)
      assert.ok(sessionPct > 0 && sessionPct <= 100, testOutput)

      const suite = testSuites.find(s => s.meta[TEST_SUITE] === suiteRel)
      assert.ok(suite, testOutput)
      const suiteCov = covEvents.find(c => Number(c.test_suite_id) === Number(suite.test_suite_id))
      assert.ok(suiteCov, testOutput)
      const files = suiteCov.files.map(f => f.filename)
      assert.ok(
        files.some(f => f.endsWith('rstest-fixtures/both-helper.mjs')),
        `expected both-helper.mjs in TIA coverage, got: ${JSON.stringify(files)}`
      )
    })

    it('preserves afterEach hook failures when the test body passes', async () => {
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/after-each-fail.test.mjs'],
}\n`,
        'after-each-fail.test.mjs': `import { afterEach, expect, test } from '@rstest/core'
afterEach(() => {
  throw new Error('afterEach boom')
})
test('body passes but afterEach throws', () => {
  expect(1 + 1).toBe(2)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(testSuites[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.match(tests[0].meta['error.message'] || '', /afterEach boom/, testOutput)
    })

    it('reports separate suites when two projects run the same test file', async () => {
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  projects: [
    { name: 'proj-one', include: ['rstest-fixtures/shared-file.test.mjs'] },
    { name: 'proj-two', include: ['rstest-fixtures/shared-file.test.mjs'] },
  ],
}\n`,
        'shared-file.test.mjs': `import { expect, test } from '@rstest/core'
test('runs in both projects', () => {
  expect(true).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSuites, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSuites.length, 2, testOutput)
      assert.strictEqual(tests.length, 2, testOutput)
    })

    it('includes module-initialization constants in TIA coverage', async () => {
      const suiteRel = 'rstest-fixtures/module-init.test.mjs'
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/module-init.test.mjs'],
}\n`,
        'constants.mjs': `export const ANSWER = 42
`,
        'module-init.test.mjs': `import { expect, test } from '@rstest/core'
import { ANSWER } from './constants.mjs'
test('reads imported constant without calling helper functions', () => {
  expect(ANSWER).toBe(42)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const cycleEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
        .flatMap(({ payload }) => payload.events)
      const covEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])

      const { testSuites } = assertCompleteSession(cycleEvents, testOutput)
      const suite = testSuites.find(s => s.meta[TEST_SUITE] === suiteRel)
      assert.ok(suite, testOutput)
      const suiteCov = covEvents.find(c => Number(c.test_suite_id) === Number(suite.test_suite_id))
      assert.ok(suiteCov, testOutput)
      const files = suiteCov.files.map(f => f.filename)
      assert.ok(
        files.some(f => f.endsWith('rstest-fixtures/constants.mjs')),
        `expected constants.mjs in TIA coverage, got: ${JSON.stringify(files)}`
      )
    })

    it('preserves test.fails polarity in EFD and dynamic ATR budget short-circuits', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        flaky_test_retries_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({
        rstest: {
          'rstest-fixtures/fails-polarity.test.mjs': ['known test.fails unexpectedly passing'],
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/fails-polarity.test.mjs'],
}\n`,
        'fails-polarity.test.mjs': `import { expect, test } from '@rstest/core'
test.fails('new test.fails passing with EFD short-circuit', async () => {
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(1).toBe(2)
})
test.fails('known test.fails unexpectedly passing', async () => {
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(1).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,1,1,1,1',
        }
      )
      assert.notStrictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const efdFailsRuns = tests.filter(t => t.meta[TEST_NAME] === 'new test.fails passing with EFD short-circuit')
      assert.strictEqual(efdFailsRuns.length, 3, testOutput)
      assert.ok(efdFailsRuns.every(t => t.meta[TEST_STATUS] === 'pass'), testOutput)

      const atrFailsRuns = tests.filter(t => t.meta[TEST_NAME] === 'known test.fails unexpectedly passing')
      assert.strictEqual(atrFailsRuns.length, 2, testOutput)
      assert.ok(atrFailsRuns.every(t => t.meta[TEST_STATUS] === 'fail'), testOutput)
    })

    it('populates test declaration lines, chained modifiers, async describe, and test.each TM', async () => {
      const suiteRel = 'rstest-fixtures/advanced-api.test.mjs'
      receiver.setSettings({
        itr_enabled: false,
        test_management: { enabled: true, attempt_to_fix_retries: 2 },
      })
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRel]: {
              tests: {
                'async suite disabled after await': {
                  properties: { disabled: true },
                },
                'param case 2': {
                  properties: { disabled: true },
                },
              },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/advanced-api.test.mjs'],
}\n`,
        'advanced-api.test.mjs': `import { describe, expect, rstest, test } from '@rstest/core'
import { noAutoRetry } from 'dd-trace/ci/test-annotations'

// Padding comment lines so the first test declaration is well below line 1.
// Line 5
// Line 6
test('declared below line one', () => {
  expect(true).toBe(true)
})

test.concurrent.skipIf(false)('chained concurrent skipIf runs', () => {
  expect(2 + 2).toBe(4)
})

const myTest = test.extend({
  greeting: async ({}, use) => { await use('hello') },
})
myTest('annotated fixture keeps signature', noAutoRetry(({ greeting }) => {
  expect(greeting).toBe('hello')
}))

test('fake timers do not corrupt attempt duration', () => {
  rstest.useFakeTimers()
  rstest.advanceTimersByTime(600_000)
  rstest.useRealTimers()
  expect(true).toBe(true)
})

describe('async suite', async () => {
  await Promise.resolve()
  test('disabled after await', () => {
    throw new Error('should have been disabled by Test Management')
  })
})

test.each([1, 2])('param case %d', (n) => {
  if (n === 2) throw new Error('disabled parameterized case should not run')
  expect(n).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const byName = new Map(tests.map(t => [t.meta[TEST_NAME], t]))

      const lineTest = byName.get('declared below line one')
      assert.ok(lineTest, testOutput)
      const startLine = Number(lineTest.metrics?.[TEST_SOURCE_START] ?? lineTest.meta?.[TEST_SOURCE_START])
      assert.ok(startLine >= 7, `expected declaration line >= 7, got ${startLine}:\n${testOutput}`)
      assert.strictEqual(byName.get('chained concurrent skipIf runs')?.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(byName.get('annotated fixture keeps signature')?.meta[TEST_STATUS], 'pass', testOutput)
      const fakeTimerTest = byName.get('fake timers do not corrupt attempt duration')
      assert.strictEqual(fakeTimerTest?.meta[TEST_STATUS], 'pass', testOutput)
      assert.ok((fakeTimerTest?.duration ?? 0) < 60_000_000_000, testOutput)
      assert.strictEqual(byName.get('async suite disabled after await')?.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(byName.get('param case 1')?.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(byName.get('param case 2')?.meta[TEST_STATUS], 'skip', testOutput)
    })

    it('preserves parameterized row indices, mixed test.each, test.for metadata, and describe.each', async () => {
      const suiteRel = 'rstest-fixtures/parameterized-edge.test.mjs'
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
        test_management: { enabled: true, attempt_to_fix_retries: 2 },
      })
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRel]: {
              tests: {
                'for case 0': { properties: { quarantined: true } },
                'for case 1': { properties: { disabled: true } },
                'group 2 child': { properties: { disabled: true } },
              },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/parameterized-edge.test.mjs'],
}\n`,
        'parameterized-edge.test.mjs': `import { describe, expect, test } from '@rstest/core'

test.each([null, ['a', 'b']])('mixed %#', (val) => {
  if (val !== null) {
    expect(Array.isArray(val)).toBe(true)
    expect(val).toEqual(['a', 'b'])
  }
})

let eachFlakyAttempts = 0
test.each([10, 20])('flaky each %#', (val) => {
  if (val === 20) {
    eachFlakyAttempts++
    if (eachFlakyAttempts === 1) throw new Error('transient each failure')
  }
  expect(val).toBeGreaterThan(0)
})

test.for([10, 20])('for case %#', (val, ctx) => {
  expect(ctx.task.name).toBe(val === 10 ? 'for case 0' : 'for case 1')
  if (val === 10) throw new Error('quarantined for failure')
  if (val === 20) throw new Error('disabled for case should not run')
})

describe.each([1, 2])('group %s', (n) => {
  test('child', () => {
    if (n === 2) throw new Error('disabled describe.each child should not run')
    expect(n).toBe(1)
  })
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2' }
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      assert.strictEqual(tests.find(t => t.meta[TEST_NAME] === 'mixed 0')?.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(tests.find(t => t.meta[TEST_NAME] === 'mixed 1')?.meta[TEST_STATUS], 'pass', testOutput)

      const flakyEach1 = tests.filter(t => t.meta[TEST_NAME] === 'flaky each 1')
      assert.strictEqual(flakyEach1.length, 2, `expected 2 recorded attempts for flaky each 1:\n${testOutput}`)
      assert.strictEqual(flakyEach1[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(flakyEach1[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(flakyEach1[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(flakyEach1[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)

      const forCase0 = tests.filter(t => t.meta[TEST_NAME] === 'for case 0')
      assert.ok(forCase0.length >= 2, `expected ATR retries for quarantined for case 0:\n${testOutput}`)
      assert.ok(forCase0.every(t => t.meta[TEST_STATUS] === 'fail'), testOutput)
      assert.strictEqual(forCase0.at(-1).meta[TEST_FINAL_STATUS], 'skip', testOutput)

      const forCase1 = tests.find(t => t.meta[TEST_NAME] === 'for case 1')
      assert.strictEqual(forCase1?.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(forCase1?.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)

      assert.strictEqual(tests.find(t => t.meta[TEST_NAME] === 'group 1 child')?.meta[TEST_STATUS], 'pass', testOutput)
      const group2Child = tests.find(t => t.meta[TEST_NAME] === 'group 2 child')
      assert.strictEqual(group2Child?.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(group2Child?.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
    })

    it('preserves afterEach runner failure after earlier EFD pass', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({ rstest: {} })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/after-each-efd.test.mjs'],
}\n`,
        'after-each-efd.test.mjs': `import { afterEach, expect, test } from '@rstest/core'

let hookCount = 0
afterEach(() => {
  hookCount++
  if (hookCount === 3) {
    throw new Error('afterEach failed on final repeat')
  }
})

test('efd passes body then fails afterEach', () => {
  expect(1).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'efd passes body then fails afterEach')
      assert.strictEqual(runs.length, 3, testOutput)
      assert.strictEqual(runs.at(-1).meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs.at(-1).meta[TEST_FINAL_STATUS], 'fail', testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
    })

    it('continues EFD repeats after an early afterEach failure and passes when later repeats succeed', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({ rstest: {} })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/early-after-each-efd.test.mjs'],
}\n`,
        'early-after-each-efd.test.mjs': `import { afterEach, expect, test } from '@rstest/core'

let hookCount = 0
afterEach(() => {
  hookCount++
  if (hookCount === 1) {
    throw new Error('transient afterEach failure on first EFD attempt')
  }
})

test('efd recovers after first afterEach failure', () => {
  expect(1).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'efd recovers after first afterEach failure')
      assert.strictEqual(runs.length, 3, testOutput)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[2].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[2].meta[TEST_FINAL_STATUS], 'pass', testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
    })

    it('handles structured Error.prepareStackTrace during test registration', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/structured-stack.test.mjs'],
}\n`,
        'structured-stack.test.mjs': `import { expect, test } from '@rstest/core'

const origPrepare = Error.prepareStackTrace
Error.prepareStackTrace = (err, stack) => (
  err && err.message === 'dd-trace:location' ? stack : (origPrepare ? origPrepare(err, stack) : String(err))
)
// Padding line 5
test('registered with structured stack trace', () => {
  expect(true).toBe(true)
})
Error.prepareStackTrace = origPrepare
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const run = tests.find(t => t.meta[TEST_NAME] === 'registered with structured stack trace')
      assert.strictEqual(run?.meta[TEST_STATUS], 'pass', testOutput)
      const startLine = Number(run?.metrics?.[TEST_SOURCE_START] ?? run?.meta?.[TEST_SOURCE_START])
      assert.ok(startLine >= 1, `expected valid start line >= 1, got ${startLine}`)
    })

    it('applies TIA to Rstest native shards without glob-excluding literal bracket paths', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: false,
        tests_skipping: true,
        require_git: false,
      })
      receiver.setItrCorrelationId('corr-bracket-shard')
      receiver.setSuitesToSkip([
        {
          type: 'suite',
          attributes: { suite: 'rstest-fixtures/routes/[id].test.mjs' },
        },
      ])
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/routes/*.test.mjs'],
}\n`,
        'routes/[id].test.mjs': `import { expect, test } from '@rstest/core'
test('bracket route test', () => {
  expect(true).toBe(true)
})
`,
        'routes/i.test.mjs': `import { expect, test } from '@rstest/core'
test('literal i route test', () => {
  expect(true).toBe(true)
})
`,
      })

      const { exitCode: exit1, payloads: payloads1 } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs --shard=1/2'
      )
      assert.strictEqual(exit1, 0, testOutput)
      const tests1 = payloads1.flatMap(({ payload }) => payload.events).filter(e => e.type === 'test')

      const { exitCode: exit2, payloads: payloads2 } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs --shard=2/2'
      )
      assert.strictEqual(exit2, 0, testOutput)
      const tests2 = payloads2.flatMap(({ payload }) => payload.events).filter(e => e.type === 'test')

      const allRan = [...tests1, ...tests2].map(e => e.content)
      assert.ok(
        allRan.some(t => t.meta[TEST_NAME] === 'literal i route test' && t.meta[TEST_STATUS] === 'pass'),
        `expected routes/i.test.mjs to run across shards, got: ${JSON.stringify(allRan.map(t => t.meta[TEST_NAME]))}`
      )
      assert.strictEqual(
        allRan.some(t => t.meta[TEST_NAME] === 'bracket route test'),
        false,
        `expected routes/[id].test.mjs to be skipped by TIA, got: ${JSON.stringify(allRan.map(t => t.meta[TEST_NAME]))}`
      )
    })

    it('preserves native project retry/repeats defaults when two projects share the same root directory', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 4, '10s': 2, '30s': 0, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({ rstest: {} })
      const installedVersion = JSON.parse(
        fs.readFileSync(path.join(cwd, 'node_modules', '@rstest', 'core', 'package.json'), 'utf8')
      ).version
      const supportsProjectRepeats = Number.parseInt(installedVersion.split('.')[0], 10) >= 1
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  projects: [
    {
      name: 'proj-default',
      root: '.',
      include: ['rstest-fixtures/proj-a.test.mjs'],
      retry: 0,
      repeats: 0,
    },
    {
      name: 'proj-native',
      root: '.',
      include: ['rstest-fixtures/proj-b.test.mjs'],
      retry: 0,
      repeats: 1,
    },
  ],
}\n`,
        'proj-a.test.mjs': `import { expect, test } from '@rstest/core'
test('project a new test', () => { expect(1).toBe(1) })
`,
        'proj-b.test.mjs': `import { expect, test } from '@rstest/core'
test('project b native budget test', () => { expect(2).toBe(2) })
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const projARuns = tests.filter(t => t.meta[TEST_NAME] === 'project a new test')
      const projBRuns = tests.filter(t => t.meta[TEST_NAME] === 'project b native budget test')

      // Project A has no native retry/repeats -> EFD schedules 1 + 4 = 5 runs.
      assert.strictEqual(projARuns.length, 5, testOutput)
      // Project B shares the same root with repeats: 1 -> EFD must NOT replace it.
      assert.strictEqual(projBRuns.length, supportsProjectRepeats ? 2 : 1, testOutput)
      assert.ok(
        projBRuns.every(r => r.meta[TEST_RETRY_REASON] !== TEST_RETRY_REASON_TYPES.efd),
        testOutput
      )
      if (supportsProjectRepeats) {
        assert.strictEqual(projBRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext, testOutput)
      }
    })

    it('captures TIA V8 coverage for async chunks emitted under node_modules/.rstest-temp', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
        require_git: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/async-cov.test.mjs'],
  output: {
    distPath: {
      root: 'node_modules/.rstest-temp',
    },
  },
}\n`,
        'async-helper.mjs': `export function computeAsync (x) {
  return x * 3
}
`,
        'async-cov.test.mjs': `import { expect, test } from '@rstest/core'

test('loads async dependency chunk', async () => {
  const mod = await import('./async-helper.mjs')
  expect(mod.computeAsync(7)).toBe(21)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const covEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
      assert.ok(covEvents.length > 0, `expected citestcov payload:\n${testOutput}`)
      const coveredFiles = covEvents.flatMap(cov => (cov.files || []).map(f => f.filename))
      assert.ok(
        coveredFiles.some(f => f.endsWith('rstest-fixtures/async-helper.mjs')),
        `expected async-helper.mjs in V8 coverage, got: ${JSON.stringify(coveredFiles)}`
      )
      assert.strictEqual(
        coveredFiles.some(f => f.includes('node_modules')),
        false,
        `expected no node_modules paths in coverage, got: ${JSON.stringify(coveredFiles)}`
      )
    })

    it('resets native retry budget per repeat for quarantined tests with retry and repeats', async () => {
      const installedVersion = JSON.parse(
        fs.readFileSync(path.join(cwd, 'node_modules', '@rstest', 'core', 'package.json'), 'utf8')
      ).version
      if (Number.parseInt(installedVersion.split('.')[0], 10) < 1) {
        return
      }
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/quarantine-repeat-retry.test.mjs': {
            'quarantined test recovers on second repeat retry': {
              properties: { quarantined: true },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/quarantine-repeat-retry.test.mjs'],
}\n`,
        'quarantine-repeat-retry.test.mjs': `import { expect, test } from '@rstest/core'

let invocations = 0
test('quarantined test recovers on second repeat retry', { retry: 1, repeats: 1 }, () => {
  invocations++
  // Repeat 0 passes (1); repeat 1 fails first (2) then recovers on its native retry (3).
  if (invocations === 2) {
    throw new Error('transient repeat 1 failure')
  }
  expect(invocations).toBeGreaterThan(0)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'quarantined test recovers on second repeat retry')
      assert.deepStrictEqual(
        runs.map(r => r.meta[TEST_STATUS]),
        ['pass', 'fail', 'pass'],
        testOutput
      )
      assert.strictEqual(runs.at(-1).meta[TEST_FINAL_STATUS], 'pass', testOutput)
    })

    it('preserves fixture signatures on noAutoRetry and preventFailureSuppression callbacks', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/annotated-fixtures.test.mjs'],
}\n`,
        'annotated-fixtures.test.mjs': `import { expect, test } from '@rstest/core'
import { noAutoRetry, preventFailureSuppression } from 'dd-trace/ci/test-annotations'

const fxTest = test.extend({
  greeting: async ({}, use) => {
    await use('hello-fixture')
  },
})

fxTest('annotated fixture noAutoRetry', noAutoRetry(({ greeting }) => {
  expect(greeting).toBe('hello-fixture')
}))

fxTest('annotated fixture preventFailureSuppression', preventFailureSuppression(({ greeting }) => {
  expect(greeting).toBe('hello-fixture')
}))
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const noRetryRun = tests.find(t => t.meta[TEST_NAME] === 'annotated fixture noAutoRetry')
      const mustFailRun = tests.find(t => t.meta[TEST_NAME] === 'annotated fixture preventFailureSuppression')
      assert.strictEqual(noRetryRun?.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(noRetryRun?.meta[TEST_MANAGEMENT_NO_AUTO_RETRY], 'true', testOutput)
      assert.strictEqual(mustFailRun?.meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(mustFailRun?.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION], 'true', testOutput)
    })

    it('preserves enclosing suite policy for deferred nested describe and parameterized titles', async () => {
      const installedVersion = JSON.parse(
        fs.readFileSync(path.join(cwd, 'node_modules', '@rstest', 'core', 'package.json'), 'utf8')
      ).version
      const isPreV1 = Number.parseInt(installedVersion.split('.')[0], 10) < 1
      const disabledObjectTitle = isPreV1 ? 'row [object Object] 1' : 'row { a: 1 } 1'
      const passedObjectTitle = isPreV1 ? 'row [object Object] 2' : 'row { a: 2 } 2'

      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/nested-and-format.test.mjs': {
            'outer beta inner leaf': { properties: { disabled: true } },
            [disabledObjectTitle]: { properties: { disabled: true } },
            'case 12.5': { properties: { disabled: true } },
            'for row 1': { properties: { disabled: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/nested-and-format.test.mjs'],
}\n`,
        'nested-and-format.test.mjs': `import { describe, expect, test } from '@rstest/core'

describe.each(['alpha', 'beta'])('outer %s', (label) => {
  describe('inner', () => {
    test('leaf', () => {
      expect(label).toBe('alpha')
    })
  })
})

test.each([[{ a: 1 }, 1], [{ a: 2 }, 2]])('row %O %i', (row) => {
  expect(row.a).toBe(2)
})

test.each(['12.5ms', '4.25ms'])('case %f', (raw) => {
  expect(raw).toBe('4.25ms')
})

test.for([[1, 2], [3, 4]])('for row %j', (pair) => {
  expect(pair).toEqual([3, 4])
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const assertDisabled = (name) => {
        const t = tests.find(item => item.meta[TEST_NAME] === name)
        assert.ok(t, `missing test ${name}; got ${JSON.stringify(tests.map(x => x.meta[TEST_NAME]))}`)
        assert.strictEqual(t.meta[TEST_STATUS], 'skip', testOutput)
        assert.strictEqual(t.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
      }
      const assertPassed = (name) => {
        const t = tests.find(item => item.meta[TEST_NAME] === name)
        assert.ok(t, `missing test ${name}; got ${JSON.stringify(tests.map(x => x.meta[TEST_NAME]))}`)
        assert.strictEqual(t.meta[TEST_STATUS], 'pass', testOutput)
      }

      assertPassed('outer alpha inner leaf')
      assertDisabled('outer beta inner leaf')
      assertDisabled(disabledObjectTitle)
      assertPassed(passedObjectTitle)
      assertDisabled('case 12.5')
      assertPassed('case 4.25')
      assertDisabled('for row 1')
      assertPassed('for row 3')
    })

    it('preserves onlyFailures selection under TIA and refines EFD admission on selected suites', async () => {
      const cacheDir = path.join(cwd, 'node_modules', '.cache', '.rstest-results')
      fs.rmSync(cacheDir, { recursive: true, force: true })

      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/only-fail-*.test.mjs'],
}\n`,
        'only-fail-known.test.mjs': `import { expect, test } from '@rstest/core'
import fs from 'node:fs'

test('known failing test', () => {
  if (process.env.SHOULD_FAIL === '1') {
    throw new Error('initial failure')
  }
  expect(true).toBe(true)
})

test('new test in selected file', () => {
  if (process.env.SHOULD_FAIL === '1') {
    expect(true).toBe(true)
    return
  }
  const flag = process.env.COUNT_FILE
  if (flag) {
    const prev = fs.existsSync(flag) ? Number(fs.readFileSync(flag, 'utf8')) : 0
    fs.writeFileSync(flag, String(prev + 1), 'utf8')
  }
  expect(true).toBe(true)
})
`,
        'only-fail-new1.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 1', () => { expect(1).toBe(1) })
`,
        'only-fail-new2.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 2', () => { expect(2).toBe(2) })
`,
        'only-fail-new3.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 3', () => { expect(3).toBe(3) })
`,
      })

      // First run populates Rstest's results cache with only-fail-known.test.mjs failing.
      receiver.setSettings({ itr_enabled: false })
      const firstRun = await runRstest('run --config rstest-fixtures/rstest.config.mjs', { SHOULD_FAIL: '1' })
      assert.notStrictEqual(firstRun.exitCode, 0, testOutput)

      // Second run enables onlyFailures + TIA skipping (marking the failing file skippable) +
      // EFD with a 50% threshold (3 discarded new files would exceed 50% if counted before onlyFailures).
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: false,
        tests_skipping: true,
        require_git: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          faulty_session_threshold: 50,
        },
      })
      receiver.setItrCorrelationId('corr-only-failures')
      receiver.setSuitesToSkip([
        {
          type: 'suite',
          attributes: { suite: 'rstest-fixtures/only-fail-known.test.mjs' },
        },
      ])
      receiver.setKnownTests({
        rstest: {
          'rstest-fixtures/only-fail-known.test.mjs': ['known failing test'],
        },
      })

      const countFile = path.join(fixtureDir, 'efd-count.txt')
      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs --onlyFailures',
        { SHOULD_FAIL: '0', COUNT_FILE: countFile }
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.ok(
        tests.some(t => t.meta[TEST_NAME] === 'known failing test' && t.meta[TEST_STATUS] === 'pass'),
        `expected only-fail-known.test.mjs to run under --onlyFailures:\n${testOutput}`
      )
      assert.strictEqual(
        tests.some(t => t.meta[TEST_NAME] === 'new suite 1'),
        false,
        `expected discarded suites not to run under --onlyFailures:\n${testOutput}`
      )
      const newRuns = tests.filter(t => t.meta[TEST_NAME] === 'new test in selected file')
      assert.strictEqual(newRuns.length, 3, `expected EFD retries (1 + 2) on selected file:\n${testOutput}`)
      assert.strictEqual(newRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd, testOutput)
      fs.rmSync(cacheDir, { recursive: true, force: true })
    })

    it('excludes virtual data: setup modules from TIA all-skipped suite counts', async () => {
      const installedVersion = JSON.parse(
        fs.readFileSync(path.join(cwd, 'node_modules', '@rstest', 'core', 'package.json'), 'utf8')
      ).version
      if (Number.parseInt(installedVersion.split('.')[0], 10) < 1) {
        return
      }
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: false,
        tests_skipping: true,
        require_git: false,
      })
      receiver.setItrCorrelationId('corr-virtual-setup')
      receiver.setSuitesToSkip([
        {
          type: 'suite',
          attributes: { suite: 'rstest-fixtures/only-suite.test.mjs' },
        },
      ])
      const virtualBody = Buffer.from('globalThis.__virtualSetupLoaded = true\n').toString('base64')
      const virtualSetup = `data:text/javascript;base64,${virtualBody}`
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/only-suite.test.mjs'],
  setupFiles: [${JSON.stringify(virtualSetup)}],
}\n`,
        'only-suite.test.mjs': `import { expect, test } from '@rstest/core'
test('skippable with virtual setup', () => { expect(true).toBe(true) })
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 0, testOutput)
      assert.strictEqual(testSession.meta[TEST_SESSION_EMPTY_REASON], 'all_tests_skipped', testOutput)
    })

    it('includes async chunks in TIA coverage fallback when user @rstest/coverage-v8 is enabled', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
        require_git: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/v8-async-*.test.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    reporters: ['json-summary'],
  },
}\n`,
        'v8-async-dep.mjs': `export function computeLazy (x) {
  return x + 5
}
`,
        'v8-async-loader.test.mjs': `import { expect, test } from '@rstest/core'

test('dynamically imports dependency under user v8 coverage', async () => {
  const mod = await import('./v8-async-dep.mjs')
  expect(mod.computeLazy(10)).toBe(15)
})
`,
        'v8-async-unrelated.test.mjs': `import { expect, test } from '@rstest/core'

test('does not import async dependency', () => {
  expect(2 + 2).toBe(4)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
        .flatMap(({ payload }) => payload.events)
      const { testSuites } = assertCompleteSession(events, testOutput)
      const loaderSuite = testSuites.find(s => s.meta[TEST_SUITE]?.endsWith('v8-async-loader.test.mjs'))
      const unrelatedSuite = testSuites.find(s => s.meta[TEST_SUITE]?.endsWith('v8-async-unrelated.test.mjs'))
      assert.ok(loaderSuite, testOutput)
      assert.ok(unrelatedSuite, testOutput)

      const covEntries = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
      const loaderCov = covEntries.find(c => Number(c.test_suite_id) === Number(loaderSuite.test_suite_id))
      const unrelatedCov = covEntries.find(c => Number(c.test_suite_id) === Number(unrelatedSuite.test_suite_id))
      assert.ok(loaderCov, testOutput)
      assert.ok(unrelatedCov, testOutput)

      const loaderFiles = (loaderCov.files || []).map(f => f.filename)
      const unrelatedFiles = (unrelatedCov.files || []).map(f => f.filename)
      assert.ok(
        loaderFiles.some(f => f.endsWith('rstest-fixtures/v8-async-dep.mjs')),
        `expected v8-async-dep.mjs in user-v8 fallback coverage, got: ${JSON.stringify(loaderFiles)}`
      )
      assert.strictEqual(
        unrelatedFiles.some(f => f.endsWith('rstest-fixtures/v8-async-dep.mjs')),
        false,
        `expected unrelated suite not to inherit async chunk, got: ${JSON.stringify(unrelatedFiles)}`
      )
    })

    it('skips surplus repeat hooks after quarantined failure and uses runner retryCount', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/quarantine-hooks.test.mjs': {
            'quarantined repeat skips surplus hooks': {
              properties: { quarantined: true },
            },
            'quarantined afterEach failure counts toward retry budget': {
              properties: { quarantined: true },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/quarantine-hooks.test.mjs'],
}\n`,
        'quarantine-hooks.test.mjs': `import { afterEach, beforeEach, expect, test } from '@rstest/core'

let bodyRan = false
let afterEachFailureInjected = false

beforeEach(() => {
  bodyRan = false
})

afterEach((ctx) => {
  if (ctx?.task?.name === 'quarantined repeat skips surplus hooks') {
    expect(bodyRan).toBe(true)
  }
  if (ctx?.task?.name === 'quarantined afterEach failure counts toward retry budget' && !afterEachFailureInjected) {
    afterEachFailureInjected = true
    throw new Error('first attempt teardown failed')
  }
})

test('quarantined repeat skips surplus hooks', { repeats: 2 }, () => {
  bodyRan = true
  throw new Error('quarantined failure on first repeat')
})

let hookBudgetCalls = 0
test('quarantined afterEach failure counts toward retry budget', { retry: 1 }, () => {
  hookBudgetCalls++
  if (hookBudgetCalls === 1) {
    // First body passes; afterEach throws so Rstest consumes retry 1.
    expect(true).toBe(true)
    return
  }
  // Second body fails on Rstest's final retry (task.retryCount === 1); must be suppressed.
  throw new Error('final retry body failure')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const repeatRuns = tests.filter(t => t.meta[TEST_NAME] === 'quarantined repeat skips surplus hooks')
      assert.strictEqual(repeatRuns.length, 1, testOutput)
      assert.strictEqual(repeatRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(repeatRuns[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)

      const budgetRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'quarantined afterEach failure counts toward retry budget'
      )
      assert.strictEqual(budgetRuns.length, 2, testOutput)
      assert.strictEqual(budgetRuns.at(-1).meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(budgetRuns.at(-1).meta[TEST_FINAL_STATUS], 'skip', testOutput)
    })

    it('skips beforeEach and afterEach hooks on surplus EFD repeats', async () => {
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          // <5s schedules 2 EFD repeats, >=5s resolves to 0 retries so surplus repeats are cancelled.
          slow_test_retries: { '5s': 2, '10s': 0, '30s': 0, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({ rstest: {} })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/efd-surplus-hooks.test.mjs'],
  testTimeout: 15000,
}\n`,
        'efd-surplus-hooks.test.mjs': `import { afterEach, beforeEach, expect, test } from '@rstest/core'

let bodyCompleted = false
let beforeCount = 0
let afterCount = 0

beforeEach(() => {
  beforeCount++
  bodyCompleted = false
})

afterEach(() => {
  afterCount++
  expect(bodyCompleted).toBe(true)
})

test('slow new test cancels surplus EFD repeat hooks', async () => {
  await new Promise(resolve => setTimeout(resolve, 5050))
  bodyCompleted = true
  expect(beforeCount).toBe(1)
  expect(afterCount).toBe(0)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'slow new test cancels surplus EFD repeat hooks')
      assert.strictEqual(runs.length, 1, testOutput)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[0].meta[TEST_EARLY_FLAKE_ABORT_REASON], 'slow', testOutput)
    })

    it('stops surplus dynamic ATR bodies when beforeEach consumes the initial attempt', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
        early_flake_detection: {
          enabled: false,
          // Fast tests (<5s) get 1 dynamic ATR retry; schedulingRetryCount=3 schedules 3 runner retries.
          slow_test_retries: { '5s': 1, '10s': 3, '30s': 1, '5m': 1 },
          faulty_session_threshold: 100,
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/dynamic-atr-before-each.test.mjs'],
}\n`,
        'dynamic-atr-before-each.test.mjs': `import { beforeEach, expect, test } from '@rstest/core'

let hookCalls = 0
let bodyCalls = 0

beforeEach(() => {
  hookCalls++
  if (hookCalls === 1) {
    throw new Error('initial beforeEach failure')
  }
})

test('dynamic ATR stops surplus body after beforeEach failure consumes attempt 0', () => {
  bodyCalls++
  if (bodyCalls === 1) {
    // Runs at runner retryCount=1 (attemptIdx=0), exhausting the 1-retry dynamic budget.
    throw new Error('first body failure at budget')
  }
  // Must never run; if it ran, it would convert the exhausted failure into a pass.
  expect(true).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,1,1,1',
          DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '3',
        }
      )
      assert.notStrictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(
        t => t.meta[TEST_NAME] === 'dynamic ATR stops surplus body after beforeEach failure consumes attempt 0'
      )
      assert.strictEqual(runs.length, 2, testOutput)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[0].meta[TEST_IS_RETRY], undefined, testOutput)
      assert.strictEqual(runs[0].meta[ERROR_MESSAGE], 'initial beforeEach failure', testOutput)
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(runs[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
      assert.strictEqual(runs[1].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true', testOutput)
      assert.strictEqual(runs[1].meta[TEST_FINAL_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[ERROR_MESSAGE], 'first body failure at budget', testOutput)
    })

    it('skips test-scoped fixture setup on surplus quarantined repeats', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/quarantine-fixture-repeats.test.mjs': {
            'quarantined repeat skips use-fixture setup': {
              properties: { quarantined: true },
            },
            'quarantined repeat skips named-fixture setup': {
              properties: { quarantined: true },
            },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/quarantine-fixture-repeats.test.mjs'],
}\n`,
        'quarantine-fixture-repeats.test.mjs': `import { test } from '@rstest/core'

let useFixtureInits = 0
const useFixtureTest = test.extend({
  oneShot: async ({}, use) => {
    useFixtureInits++
    if (useFixtureInits > 1) {
      throw new Error('use fixture initialized more than once')
    }
    await use('ready')
  },
})

useFixtureTest('quarantined repeat skips use-fixture setup', { repeats: 2 }, ({ oneShot }) => {
  throw new Error(\`quarantined failure with \${oneShot}\`)
})

let namedFixtureInits = 0
const namedFixtureTest = test.extend('namedOneShot', async () => {
  namedFixtureInits++
  if (namedFixtureInits > 1) {
    throw new Error('named fixture initialized more than once')
  }
  return 'named-ready'
})

namedFixtureTest('quarantined repeat skips named-fixture setup', { repeats: 2 }, ({ namedOneShot }) => {
  throw new Error(\`quarantined failure with \${namedOneShot}\`)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      for (const name of [
        'quarantined repeat skips use-fixture setup',
        'quarantined repeat skips named-fixture setup',
      ]) {
        const runs = tests.filter(t => t.meta[TEST_NAME] === name)
        assert.strictEqual(runs.length, 1, testOutput)
        assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
        assert.strictEqual(runs[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)
      }
    })

    it('excludes TIA-skipped suites from the EFD faulty-session threshold', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: false,
        tests_skipping: true,
        require_git: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          // 2 new suites out of 200 total = 1% (not faulty when all 200 are counted),
          // but after TIA skips the 198 known suites: 2/2 = 100% (>1%) and 2 > 1 -> faulty.
          faulty_session_threshold: 1,
        },
      })
      const knownSuites = {}
      const suitesToSkip = []
      const files = {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/tia-efd-*.test.mjs'],
}\n`,
        'tia-efd-new-1.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 1 under faulty EFD', () => { expect(1).toBe(1) })
`,
        'tia-efd-new-2.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 2 under faulty EFD', () => { expect(2).toBe(2) })
`,
      }
      for (let i = 1; i <= 198; i++) {
        const fileName = `tia-efd-known-${i}.test.mjs`
        const suiteRelPath = `rstest-fixtures/${fileName}`
        knownSuites[suiteRelPath] = [`known suite ${i}`]
        suitesToSkip.push({
          type: 'suite',
          attributes: { suite: suiteRelPath },
        })
        files[fileName] = `import { expect, test } from '@rstest/core'
test('known suite ${i}', () => { expect(${i}).toBe(${i}) })
`
      }
      receiver.setItrCorrelationId('corr-tia-efd')
      receiver.setKnownTests({ rstest: knownSuites })
      receiver.setSuitesToSkip(suitesToSkip)
      writeFixtureFiles(fixtureDir, files)

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty', testOutput)
      const newRuns = tests.filter(t => t.meta[TEST_NAME] === 'new suite 1 under faulty EFD')
      assert.strictEqual(newRuns.length, 1, testOutput)
    })

    it('preserves filename case in --onlyFailures cache lookups for EFD admission', async () => {
      const cacheDir = path.join(cwd, 'node_modules', '.cache', '.rstest-results')
      fs.rmSync(cacheDir, { recursive: true, force: true })

      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'Login.test.mjs': `import { expect, test } from '@rstest/core'
test('known login test', () => {
  expect(process.env.LOGIN_SHOULD_PASS).toBe('1')
})
test('new test in Login', () => {
  expect(1).toBe(1)
})
`,
        'NewSuite1.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 1', () => { expect(1).toBe(1) })
`,
        'NewSuite2.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 2', () => { expect(2).toBe(2) })
`,
        'NewSuite3.test.mjs': `import { expect, test } from '@rstest/core'
test('new suite 3', () => { expect(3).toBe(3) })
`,
      })

      receiver.setSettings({ itr_enabled: false })
      const firstRun = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(firstRun.exitCode, 0, testOutput)

      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 0, '5m': 0 },
          // 3 new suites out of 4 total = 75% (>2%) and 3 > 2 -> faulty if cache lookup misses Login.test.mjs,
          // 0 new suites out of 1 selected -> not faulty when --onlyFailures matches Login.test.mjs.
          faulty_session_threshold: 2,
        },
      })
      receiver.setKnownTests({
        rstest: {
          'rstest-fixtures/Login.test.mjs': ['known login test'],
        },
      })

      const secondRun = await runRstest(
        'run --onlyFailures --config rstest-fixtures/rstest.config.mjs',
        { LOGIN_SHOULD_PASS: '1' }
      )
      assert.strictEqual(secondRun.exitCode, 0, testOutput)

      const events = secondRun.payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_EARLY_FLAKE_ABORT_REASON], undefined, testOutput)
      const newRuns = tests.filter(t => t.meta[TEST_NAME] === 'new test in Login')
      assert.strictEqual(newRuns.length, 3, testOutput)
      assert.strictEqual(newRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd, testOutput)
      fs.rmSync(cacheDir, { recursive: true, force: true })
    })

    it('enforces dynamic ATR retry budgets when beforeEach fails twice and passes on attempt 3', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
        early_flake_detection: {
          enabled: false,
          slow_test_retries: { '5s': 1, '10s': 3, '30s': 1, '5m': 1 },
          faulty_session_threshold: 100,
        },
      })
      const counterPath = path.join(fixtureDir, 'dyn-atr-hook-counts.json')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'dyn-atr-before-each-budget.test.mjs': `import fs from 'node:fs'
import { beforeEach, expect, test } from '@rstest/core'

let hookCalls = 0
let bodyCalls = 0
const counterPath = ${JSON.stringify(counterPath)}
const record = () => fs.writeFileSync(counterPath, JSON.stringify({ hookCalls, bodyCalls }))

beforeEach(() => {
  hookCalls++
  record()
  if (hookCalls <= 2) {
    throw new Error(\`beforeEach fail #\${hookCalls}\`)
  }
})

test('dynamic ATR budget enforced across beforeEach failures', () => {
  bodyCalls++
  record()
  expect(true).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,1,1,1',
          DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '3',
        }
      )
      assert.notStrictEqual(exitCode, 0, testOutput)

      const counts = JSON.parse(fs.readFileSync(counterPath, 'utf8'))
      assert.strictEqual(counts.hookCalls, 2, testOutput)
      assert.strictEqual(counts.bodyCalls, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(
        t => t.meta[TEST_NAME] === 'dynamic ATR budget enforced across beforeEach failures'
      )
      assert.strictEqual(runs.length, 2, testOutput)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[0].meta[TEST_IS_RETRY], undefined, testOutput)
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(runs[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
      assert.strictEqual(runs[1].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true', testOutput)
      assert.strictEqual(runs[1].meta[TEST_FINAL_STATUS], 'fail', testOutput)
    })

    it('honors quarantine when beforeEach, afterEach, or onTestFinished fails', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/quarantine-hooks.test.mjs': {
            'quarantined afterEach throws': { properties: { quarantined: true } },
            'quarantined beforeEach throws': { properties: { quarantined: true } },
            'quarantined afterEach retries once then passes': { properties: { quarantined: true } },
            'quarantined onTestFinished throws': { properties: { quarantined: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'quarantine-hooks.test.mjs': `import { afterEach, beforeEach, expect, onTestFinished, test } from '@rstest/core'

let retryAfterEachCalls = 0
let beforeEachBodyRan = false

beforeEach(({ task }) => {
  if (task.name === 'quarantined beforeEach throws') {
    throw new Error('quarantined beforeEach boom')
  }
})

afterEach(({ task }) => {
  if (task.name === 'quarantined afterEach throws') {
    throw new Error('quarantined afterEach boom')
  }
  if (task.name === 'quarantined afterEach retries once then passes') {
    retryAfterEachCalls++
    if (retryAfterEachCalls === 1) {
      throw new Error('transient afterEach boom')
    }
  }
})

test('quarantined afterEach throws', () => {
  expect(1).toBe(1)
})

test('quarantined beforeEach throws', () => {
  beforeEachBodyRan = true
  expect(beforeEachBodyRan).toBe(false)
})

test('quarantined afterEach retries once then passes', { retry: 1 }, () => {
  expect(1).toBe(1)
})

test('quarantined onTestFinished throws', () => {
  onTestFinished(() => {
    throw new Error('quarantined onTestFinished boom')
  })
  expect(1).toBe(1)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)

      const afterEachRuns = tests.filter(t => t.meta[TEST_NAME] === 'quarantined afterEach throws')
      assert.strictEqual(afterEachRuns.length, 1, testOutput)
      assert.strictEqual(afterEachRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(afterEachRuns[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)

      const beforeEachRuns = tests.filter(t => t.meta[TEST_NAME] === 'quarantined beforeEach throws')
      assert.strictEqual(beforeEachRuns.length, 1, testOutput)
      assert.strictEqual(beforeEachRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(beforeEachRuns[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)

      const retriedRuns = tests.filter(t => t.meta[TEST_NAME] === 'quarantined afterEach retries once then passes')
      assert.strictEqual(retriedRuns.length, 2, testOutput)
      assert.strictEqual(retriedRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(retriedRuns[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(retriedRuns[1].meta[TEST_IS_RETRY], 'true', testOutput)
      assert.strictEqual(retriedRuns[1].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const onFinishedRuns = tests.filter(t => t.meta[TEST_NAME] === 'quarantined onTestFinished throws')
      assert.strictEqual(onFinishedRuns.length, 1, testOutput)
      assert.strictEqual(onFinishedRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(onFinishedRuns[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)
    })

    it('scopes preload stripping to test workers without removing preloads from globalSetup services', async () => {
      receiver.setSettings({ itr_enabled: false })
      const probePath = path.join(fixtureDir, 'preload-probe.json')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  globalSetup: ['rstest-fixtures/global-setup.mjs'],
}\n`,
        'global-setup.mjs': `import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

export default function setup () {
  const probeScript = [
    'process.stdout.write(JSON.stringify({',
    '  nodeOptions: process.env.NODE_OPTIONS || "",',
    '  hasDdTrace: Boolean(globalThis[Symbol.for("dd-trace")]),',
    '}))',
  ].join(' ')
  const serviceProbe = JSON.parse(execFileSync(
    process.execPath,
    ['-e', probeScript],
    { encoding: 'utf8' }
  ))
  fs.writeFileSync(${JSON.stringify(probePath)}, JSON.stringify({
    globalSetupNodeOptions: process.env.NODE_OPTIONS || '',
    serviceNodeOptions: serviceProbe.nodeOptions,
    serviceHasDdTrace: serviceProbe.hasDdTrace,
  }))
}
`,
        'worker-env.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'

test('worker has Datadog preload stripped while globalSetup child retains it', () => {
  const probe = JSON.parse(fs.readFileSync(${JSON.stringify(probePath)}, 'utf8'))
  expect(probe.globalSetupNodeOptions).toContain('dd-trace/register.js')
  expect(probe.serviceNodeOptions).toContain('dd-trace/register.js')
  expect(probe.serviceHasDdTrace).toBe(true)
  expect(process.env.DD_RSTEST_WORKER).toBe('1')
  expect(globalThis[Symbol.for('dd-trace')]).toBeUndefined()
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
    })

    it('reports failed beforeEach and fixture setup attempts on passing native retries', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'native-retry-setup.test.mjs': `import { beforeEach, expect, test } from '@rstest/core'

let hookAttempt = 0
let fixtureAttempt = 0

beforeEach(({ task }) => {
  if (task.name === 'beforeEach fails then passes on native retry') {
    hookAttempt++
    if (hookAttempt === 1) {
      throw new Error('setup hook transient failure')
    }
  }
})

test('beforeEach fails then passes on native retry', { retry: 1 }, () => {
  expect(hookAttempt).toBe(2)
})

const flakyFixtureTest = test.extend({
  resource: async ({}, use) => {
    fixtureAttempt++
    if (fixtureAttempt === 1) {
      throw new Error('fixture setup transient failure')
    }
    await use('ready')
  },
})

flakyFixtureTest('fixture fails then passes on native retry', { retry: 1 }, ({ resource }) => {
  expect(resource).toBe('ready')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      for (const name of [
        'beforeEach fails then passes on native retry',
        'fixture fails then passes on native retry',
      ]) {
        const runs = tests.filter(t => t.meta[TEST_NAME] === name)
        assert.strictEqual(runs.length, 2, `${name}:\n${testOutput}`)
        assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', `${name}:\n${testOutput}`)
        assert.strictEqual(runs[0].meta[TEST_IS_RETRY], undefined, `${name}:\n${testOutput}`)
        assert.strictEqual(runs[1].meta[TEST_STATUS], 'pass', `${name}:\n${testOutput}`)
        assert.strictEqual(runs[1].meta[TEST_IS_RETRY], 'true', `${name}:\n${testOutput}`)
        assert.strictEqual(runs[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext, `${name}:\n${testOutput}`)
        assert.strictEqual(runs[1].meta[TEST_FINAL_STATUS], 'pass', `${name}:\n${testOutput}`)
      }
    })

    it('does not upload stale coverage reports when clean is false and reportOnFailure is false', async () => {
      receiver.setSettings({
        itr_enabled: false,
        coverage_report_upload_enabled: true,
      })
      const covDir = path.join(fixtureDir, 'coverage-stale')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    clean: false,
    reportOnFailure: false,
    reportsDirectory: 'rstest-fixtures/coverage-stale',
    reporters: ['lcov'],
  },
}\n`,
        'fail-cov.test.mjs': `import { expect, test } from '@rstest/core'
test('fails without generating coverage', () => {
  expect(1).toBe(2)
})
`,
      })
      fs.mkdirSync(covDir, { recursive: true })
      fs.writeFileSync(path.join(covDir, 'lcov.info'), 'TN:\nSF:src/stale.js\nDA:1,1\nend_of_record\n')

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/cicovreprt')
      )
      assert.notStrictEqual(exitCode, 0, testOutput)
      const covUploads = payloads.filter(({ url }) => url.endsWith('/api/v2/cicovreprt'))
      assert.strictEqual(covUploads.length, 0, testOutput)
    })

    it('handles symbol rows in numeric parameterized test.each titles', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'symbol-each.test.mjs': `import { expect, test } from '@rstest/core'

test.each([Symbol('sym')])('symbol num %d', (val) => {
  expect(typeof val).toBe('symbol')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_NAME], 'symbol num NaN', testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass', testOutput)
    })

    it('installs wrappers before parallel user setup files that call test.extend()', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/parallel-setup.test.mjs': {
            'extended test is quarantined': { properties: { quarantined: true } },
          },
        },
      })
      const orderPath = path.join(fixtureDir, 'parallel-order.json')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  sequence: { setupFiles: 'parallel' },
  setupFiles: ['rstest-fixtures/setup-a.mjs', 'rstest-fixtures/setup-b.mjs'],
}\n`,
        'setup-a.mjs': `import fs from 'node:fs'
import { test } from '@rstest/core'
globalThis.__ddParallelLog = globalThis.__ddParallelLog || []
globalThis.__ddParallelLog.push('a-start')
globalThis.__ddExtendedTest = test.extend({
  tag: async ({}, use) => { await use('from-parallel-setup') },
})
await new Promise(resolve => setTimeout(resolve, 40))
globalThis.__ddParallelLog.push('a-end')
fs.writeFileSync(${JSON.stringify(orderPath)}, JSON.stringify(globalThis.__ddParallelLog))
`,
        'setup-b.mjs': `globalThis.__ddParallelLog = globalThis.__ddParallelLog || []
globalThis.__ddParallelLog.push('b-start')
await new Promise(resolve => setTimeout(resolve, 10))
globalThis.__ddParallelLog.push('b-end')
`,
        'parallel-setup.test.mjs': `import { expect } from '@rstest/core'
let attempts = 0
const extTest = globalThis.__ddExtendedTest

extTest('extended test retries via ATR', ({ tag }) => {
  attempts++
  expect(tag).toBe('from-parallel-setup')
  if (attempts === 1) throw new Error('flaky extended test')
})

extTest('extended test is quarantined', ({ tag }) => {
  expect(tag).toBe('from-parallel-setup')
  throw new Error('quarantined extended failure')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)

      // Both user setup files must still execute in parallel (b-start before a-end).
      const log = JSON.parse(fs.readFileSync(orderPath, 'utf8'))
      const parallelMsg = `expected parallel user setup, got ${JSON.stringify(log)}`
      assert.ok(log.indexOf('b-start') < log.indexOf('a-end'), parallelMsg)

      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)

      const atrRuns = tests.filter(t => t.meta[TEST_NAME] === 'extended test retries via ATR')
      assert.strictEqual(atrRuns.length, 2, testOutput)
      assert.strictEqual(atrRuns[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
      assert.strictEqual(atrRuns[1].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const qRuns = tests.filter(t => t.meta[TEST_NAME] === 'extended test is quarantined')
      assert.ok(qRuns.length >= 2, testOutput)
      assert.strictEqual(qRuns.at(-1).meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(qRuns.at(-1).meta[TEST_FINAL_STATUS], 'skip', testOutput)
    })

    it('keeps reporting test results across Rstest watch cycles until watcher closes', async () => {
      receiver.setSettings({ itr_enabled: false })
      const testFilePath = path.join(fixtureDir, 'watch-cycle.test.mjs')
      writeFixtureFiles(fixtureDir, {
        'watch-cycle.test.mjs': `import { expect, test } from '@rstest/core'
test('watch test', () => {
  expect(1).toBe(1)
})
`,
        'run-watch.mjs': `import fs from 'node:fs'
import { createRstest } from '@rstest/core/api'

let cycleCount = 0
let resolveCycle2
const cycle2Done = new Promise(resolve => { resolveCycle2 = resolve })

const rstest = await createRstest({
  cwd: ${JSON.stringify(cwd)},
  config: {
    include: ['rstest-fixtures/watch-cycle.test.mjs'],
  },
})

const watcher = await rstest.watch({
  onResult () {
    cycleCount++
    if (cycleCount >= 2) resolveCycle2()
  },
})

// Trigger a real watch-mode file edit for cycle 2.
await new Promise(resolve => setTimeout(resolve, 300))
fs.writeFileSync(${JSON.stringify(testFilePath)}, \`import { expect, test } from '@rstest/core'
test('watch test', () => {
  expect(2).toBe(2)
})
\`)
await Promise.race([
  cycle2Done,
  new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for watch cycle 2')), 20000)),
])
await watcher.close()
`,
      })

      testOutput = ''
      childProcess = exec(`${process.execPath} rstest-fixtures/run-watch.mjs`, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '--import dd-trace/register.js -r dd-trace/ci/init',
        },
      })
      childProcess.stdout.on('data', chunk => { testOutput += chunk.toString() })
      childProcess.stderr.on('data', chunk => { testOutput += chunk.toString() })

      let collectedPayloads = []
      const gatherPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => { collectedPayloads = payloads }
      ).catch(err => {
        err.message = `${err.message}\n--- child output ---\n${testOutput}`
        throw err
      })
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), gatherPromise])
      assert.strictEqual(exitCode, 0, testOutput)

      const events = collectedPayloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)
      assert.ok(testSuites.length >= 2, `expected >= 2 watch suite events, got ${testSuites.length}:\n${testOutput}`)
      const watchTests = tests.filter(t => t.meta[TEST_NAME] === 'watch test')
      assert.ok(watchTests.length >= 2, `expected >= 2 watch test events, got ${watchTests.length}:\n${testOutput}`)
    })

    it('isolates Datadog preloads in Rstest thread pools', async () => {
      receiver.setSettings({ itr_enabled: false })
      for (const poolType of ['threads', 'vmThreads']) {
        writeFixtureFiles(fixtureDir, {
          'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  pool: { type: ${JSON.stringify(poolType)}, maxWorkers: 1 },
}\n`,
          'threads-pool.test.mjs': `import { expect, test } from '@rstest/core'

test(${JSON.stringify(`${poolType} worker strips Datadog preloads and sets DD_RSTEST_WORKER`)}, () => {
  expect(process.env.DD_RSTEST_WORKER).toBe('1')
  expect(globalThis[Symbol.for('dd-trace')]).toBeUndefined()
})
`,
        })

        const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
        assert.strictEqual(exitCode, 0, `${poolType}:\n${testOutput}`)
        const events = payloads.flatMap(({ payload }) => payload.events)
        const { testSession, tests } = assertCompleteSession(events, testOutput)
        assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', `${poolType}:\n${testOutput}`)
        assert.strictEqual(tests.length, 1, `${poolType}:\n${testOutput}`)
        assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass', `${poolType}:\n${testOutput}`)
      }
    })

    it('preserves per-file execution and TIA coverage for parallel setup files under isolate: false', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
      })
      const runsLogPath = path.join(fixtureDir, 'per-file-runs.jsonl')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  isolate: false,
  pool: { type: 'forks', maxWorkers: 1 },
  sequence: { setupFiles: 'parallel' },
  setupFiles: ['rstest-fixtures/per-file-setup.mjs'],
}\n`,
        'per-file-setup.mjs': `import { beforeEach } from '@rstest/core'
globalThis.__ddPerFileSetupRuns = (globalThis.__ddPerFileSetupRuns || 0) + 1
const runNum = globalThis.__ddPerFileSetupRuns
beforeEach(() => {
  globalThis.__ddLastSetupRun = runNum
})
`,
        'alpha.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'
test('alpha sees fresh per-file setup execution', () => {
  expect(globalThis.__ddLastSetupRun).toBe(globalThis.__ddPerFileSetupRuns)
  const line = JSON.stringify({ file: 'alpha', runs: globalThis.__ddPerFileSetupRuns }) + '\\n'
  fs.appendFileSync(${JSON.stringify(runsLogPath)}, line)
})
`,
        'beta.test.mjs': `import fs from 'node:fs'
import { expect, test } from '@rstest/core'
test('beta sees fresh per-file setup execution', () => {
  expect(globalThis.__ddLastSetupRun).toBe(globalThis.__ddPerFileSetupRuns)
  const line = JSON.stringify({ file: 'beta', runs: globalThis.__ddPerFileSetupRuns }) + '\\n'
  fs.appendFileSync(${JSON.stringify(runsLogPath)}, line)
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      const recordedRuns = fs.readFileSync(runsLogPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      assert.strictEqual(recordedRuns.length, 2, testOutput)
      assert.deepStrictEqual(recordedRuns.map(r => r.runs).sort((a, b) => a - b), [1, 2], testOutput)
      const covEvents = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
      const coveredFiles = covEvents.flatMap(c => (c.files || []).map(f => f.filename))
      assert.ok(
        coveredFiles.some(f => f.endsWith('rstest-fixtures/per-file-setup.mjs')),
        `expected parallel user setup file in TIA coverage, got ${JSON.stringify(coveredFiles)}:\n${testOutput}`
      )
    })

    it('counts parallel beforeEach failures once per attempt under dynamic ATR', async () => {
      receiver.setSettings({
        itr_enabled: false,
        flaky_test_retries_enabled: true,
        early_flake_detection: {
          enabled: false,
          slow_test_retries: { '5s': 1, '10s': 1, '30s': 1, '5m': 1 },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  sequence: { hooks: 'parallel' },
}\n`,
        'parallel-hooks-atr.test.mjs': `import { beforeEach, expect, test } from '@rstest/core'

let attempt = 0

beforeEach(async () => {
  attempt++
  if (attempt === 1) {
    throw new Error('parallel hook A failed')
  }
})

beforeEach(async () => {
  if (attempt === 1) {
    throw new Error('parallel hook B failed')
  }
})

test('parallel beforeEach retries once under dynamic ATR budget of 1', () => {
  expect(attempt).toBe(2)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(
        t => t.meta[TEST_NAME] === 'parallel beforeEach retries once under dynamic ATR budget of 1'
      )
      assert.strictEqual(runs.length, 2, testOutput)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr, testOutput)
    })

    it('reconciles onTestFinished retry errors and setup failures within later native repeats', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'repeat-and-finished.test.mjs': `import { expect, onTestFinished, test } from '@rstest/core'

let finishedCalls = 0
test('onTestFinished fails on retry 0 then passes on retry 1', { retry: 1 }, () => {
  finishedCalls++
  const callNum = finishedCalls
  onTestFinished(() => {
    if (callNum === 1) {
      throw new Error('onTestFinished transient failure')
    }
  })
  expect(true).toBe(true)
})

let fixtureCalls = 0
const repeatFixtureTest = test.extend({
  item: async ({}, use) => {
    fixtureCalls++
    if (fixtureCalls === 2) {
      throw new Error('second repeat fixture failure')
    }
    await use(fixtureCalls)
  },
})

repeatFixtureTest(
  'second repeat fixture fails at retry 0 then passes at retry 1',
  { repeats: 1, retry: 1 },
  ({ item }) => {
    expect(item).toBeGreaterThan(0)
  }
)
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const onFinishedRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'onTestFinished fails on retry 0 then passes on retry 1'
      )
      assert.strictEqual(onFinishedRuns.length, 2, testOutput)
      assert.strictEqual(onFinishedRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(onFinishedRuns[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(onFinishedRuns[1].meta[TEST_IS_RETRY], 'true', testOutput)

      const repeatRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'second repeat fixture fails at retry 0 then passes at retry 1'
      )
      assert.strictEqual(repeatRuns.length, 3, testOutput)
      assert.strictEqual(repeatRuns[0].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(repeatRuns[1].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(repeatRuns[2].meta[TEST_STATUS], 'pass', testOutput)
    })

    it('suppresses quarantined onTestFinished/ctx.onTestFinished and reconciles bail with unrun tests', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/bail-suppressed.test.mjs': {
            'quarantined onTestFinished': { properties: { quarantined: true } },
            'quarantined ctx onTestFinished': { properties: { quarantined: true } },
          },
          'rstest-fixtures/bail-aborted.test.mjs': {
            'quarantined fixture boom': { properties: { quarantined: true } },
          },
          'rstest-fixtures/bail-single.test.mjs': {
            'only quarantined fixture boom': { properties: { quarantined: true } },
          },
        },
      })

      // Part 1: both imported `onTestFinished` and `ctx.onTestFinished` are suppressed before bail.
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/bail-suppressed.test.mjs'],
  bail: 1,
}\n`,
        'bail-suppressed.test.mjs': `import { expect, onTestFinished, test } from '@rstest/core'

test('quarantined onTestFinished', () => {
  onTestFinished(() => {
    throw new Error('quarantined onTestFinished boom')
  })
})

test('quarantined ctx onTestFinished', (ctx) => {
  ctx.onTestFinished(() => {
    throw new Error('quarantined ctx onTestFinished boom')
  })
})

test('later test still runs', () => {
  expect(1 + 1).toBe(2)
})
`,
      })
      const run1 = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(run1.exitCode, 0, testOutput)
      const events1 = run1.payloads.flatMap(({ payload }) => payload.events)
      const { tests: tests1 } = assertCompleteSession(events1, testOutput)
      const later1 = tests1.find(t => t.meta[TEST_NAME] === 'later test still runs')
      assert.ok(later1, testOutput)
      assert.strictEqual(later1.meta[TEST_STATUS], 'pass', testOutput)
      const ctxQ = tests1.find(t => t.meta[TEST_NAME] === 'quarantined ctx onTestFinished')
      assert.ok(ctxQ, testOutput)
      assert.strictEqual(ctxQ.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(ctxQ.meta[TEST_FINAL_STATUS], 'skip', testOutput)

      // Part 2: unwrapped test.extend fixture rejection triggers bail: 1 leaving later test unrun -> exit non-zero.
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/bail-aborted.test.mjs'],
  bail: 1,
}\n`,
        'bail-aborted.test.mjs': `import { expect, test } from '@rstest/core'

const fxTest = test.extend({
  broken: async ({}, use) => {
    throw new Error('fixture setup boom')
  },
})

fxTest('quarantined fixture boom', ({ broken }) => {
  expect(broken).toBeDefined()
})

test('aborted later test', () => {
  expect(1 + 1).toBe(2)
})
`,
      })
      const run2 = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(run2.exitCode, 0, testOutput)

      // Part 3: single-test bail: 1 run where the only selected test is quarantined -> 0 unrun tests -> exit 0.
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/bail-single.test.mjs'],
  bail: 1,
}\n`,
        'bail-single.test.mjs': `import { expect, test } from '@rstest/core'

const fxTest = test.extend({
  broken: async ({}, use) => {
    throw new Error('single fixture boom')
  },
})

fxTest('only quarantined fixture boom', ({ broken }) => {
  expect(broken).toBeDefined()
})
`,
      })
      const run3 = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(run3.exitCode, 0, testOutput)
    })

    it('preserves mustFail annotations on quarantined tests when a fixture rejects before execution', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: {
          enabled: true,
          attempt_to_fix_retries: 0,
        },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/must-fail-fixture.test.mjs': {
            'quarantined mustFail fixture rejects': { properties: { quarantined: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/must-fail-fixture.test.mjs'],
}\n`,
        'must-fail-fixture.test.mjs': `import { expect, test } from '@rstest/core'

const fxTest = test.extend({
  failingDep: async ({}, use) => {
    throw new Error('fixture init failure')
  },
})

const testFn = ({ failingDep }) => {
  expect(failingDep).toBeDefined()
}
testFn[Symbol.for('dd-trace:test-annotations')] = { mustFail: true }
fxTest('quarantined mustFail fixture rejects', testFn)
`,
      })
      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const found = tests.find(t => t.meta[TEST_NAME] === 'quarantined mustFail fixture rejects')
      assert.ok(found, testOutput)
      assert.strictEqual(found.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(found.meta[TEST_FINAL_STATUS], 'fail', testOutput)
    })

    it('strips process-wide NODE_OPTIONS flags in threaded Rstest pools alongside Datadog preloads', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/threads-title.test.mjs'],
  pool: 'threads',
}\n`,
        'threads-title.test.mjs': `import { expect, test } from '@rstest/core'

test('runs in threads pool with process-wide NODE_OPTIONS', () => {
  expect(process.env.DD_RSTEST_WORKER).toBe('1')
})
`,
      })
      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs', {
        NODE_OPTIONS: '--title=rstest-host --import dd-trace/register.js -r dd-trace/ci/init',
      })
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass', testOutput)
    })

    it('includes setup file dependencies in user-V8 fallback TIA coverage', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/setup-cov.test.mjs'],
  setupFiles: ['rstest-fixtures/setup-entry.mjs'],
  coverage: {
    enabled: true,
    provider: 'v8',
    include: ['rstest-fixtures/setup-dep.mjs'],
    reporters: ['json'],
    reportsDirectory: 'rstest-fixtures/cov-setup-out',
  },
}\n`,
        'setup-dep.mjs': `export function initShared () {
  globalThis.__ddSetupCovValue = 42
}
`,
        'setup-entry.mjs': `import { initShared } from './setup-dep.mjs'
initShared()
`,
        'setup-cov.test.mjs': `import { expect, test } from '@rstest/core'

test('uses global initialized by setup dependency', () => {
  expect(globalThis.__ddSetupCovValue).toBe(42)
})
`,
      })
      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      const coveredFiles = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
        .flatMap(c => (c.files || []).map(f => f.filename))
      assert.ok(
        coveredFiles.some(f => f.endsWith('rstest-fixtures/setup-dep.mjs')),
        `Expected setup-dep.mjs in TIA fallback coverage, got: ${JSON.stringify(coveredFiles)}\n${testOutput}`
      )
    })

    it('keeps parallel setup cache eviction scoped to the owning project under isolate: false', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  isolate: false,
  pool: { maxWorkers: 1 },
  projects: [
    {
      name: 'proj-parallel',
      include: ['rstest-fixtures/proj-a-*.test.mjs'],
      sequence: { setupFiles: 'parallel' },
      setupFiles: ['rstest-fixtures/shared-mod.mjs'],
    },
    {
      name: 'proj-regular',
      include: ['rstest-fixtures/proj-b-*.test.mjs'],
    },
  ],
}\n`,
        'shared-mod.mjs': `globalThis.__ddSharedInitCount = (globalThis.__ddSharedInitCount || 0) + 1
export const state = { count: 0 }
`,
        'proj-a-1.test.mjs': `import { expect, test } from '@rstest/core'
test('proj-a file 1', () => {
  expect(globalThis.__ddSharedInitCount).toBeGreaterThanOrEqual(1)
})
`,
        'proj-a-2.test.mjs': `import { expect, test } from '@rstest/core'
test('proj-a file 2', () => {
  expect(globalThis.__ddSharedInitCount).toBeGreaterThanOrEqual(2)
})
`,
        'proj-b-1.test.mjs': `import { expect, test } from '@rstest/core'
import { state } from './shared-mod.mjs'
test('proj-b file 1 increments shared state', () => {
  state.count++
  expect(state.count).toBeGreaterThanOrEqual(1)
})
`,
        'proj-b-2.test.mjs': `import { expect, test } from '@rstest/core'
import { state } from './shared-mod.mjs'
test('proj-b file 2 sees preserved shared state', () => {
  state.count++
  expect(state.count).toBe(2)
})
`,
      })
      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 4, testOutput)
      for (const t of tests) {
        assert.strictEqual(t.meta[TEST_STATUS], 'pass', testOutput)
      }
    })

    it('keeps fixture setup and cleanup errors associated with the native repeat that failed', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/fixture-repeat-errors.test.mjs'],
}\n`,
        'fixture-repeat-errors.test.mjs': `import { expect, test } from '@rstest/core'

let setupCalls = 0
let cleanupCalls = 0

const fxTest = test.extend({
  resource: async ({}, use) => {
    const callNum = ++cleanupCalls
    await use('res')
    if (callNum === 1) {
      throw new Error('cleanup-1')
    }
  },
  dep: async ({ resource }, use) => {
    const callNum = ++setupCalls
    if (callNum === 1) {
      throw new Error('setup-1')
    }
    if (callNum === 3) {
      throw new Error('setup-2')
    }
    await use(resource)
  },
})

fxTest(
  'keeps setup errors bound to each repeat',
  { repeats: 1, retry: 1 },
  ({ dep }) => {
    expect(dep).toBe('res')
  }
)
`,
      })
      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(t => t.meta[TEST_NAME] === 'keeps setup errors bound to each repeat')
      assert.strictEqual(runs.length, 4, `Expected 4 attempt spans, got ${runs.length}:\n${testOutput}`)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.ok(
        String(runs[0].meta['error.message'] || '').includes('setup-1'),
        `Expected repeat 0 retry 0 error setup-1, got: ${runs[0].meta['error.message']}`
      )
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[2].meta[TEST_STATUS], 'fail', testOutput)
      assert.ok(
        String(runs[2].meta['error.message'] || '').includes('setup-2'),
        `Expected repeat 1 retry 0 error setup-2 (not cleanup-1), got: ${runs[2].meta['error.message']}`
      )
      assert.strictEqual(runs[3].meta[TEST_STATUS], 'pass', testOutput)
    })

    it('evicts parallel setup modules across derived @rstest-environment files under isolate: false', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  isolate: false,
  pool: { maxWorkers: 1 },
  sequence: { setupFiles: 'parallel' },
  setupFiles: ['rstest-fixtures/derived-setup.mjs'],
  include: ['rstest-fixtures/derived-*.test.mjs'],
}\n`,
        'derived-setup.mjs': `globalThis.__ddDerivedSetupRuns = (globalThis.__ddDerivedSetupRuns || 0) + 1
`,
        'derived-1.test.mjs': `/**
 * @rstest-environment node
 * @rstest-environment-options { "customTag": "derived-group" }
 */
import { expect, test } from '@rstest/core'
test('derived env file 1 sees parallel setup', () => {
  globalThis.__ddDerivedFilesRun = (globalThis.__ddDerivedFilesRun || 0) + 1
  expect(globalThis.__ddDerivedSetupRuns).toBe(globalThis.__ddDerivedFilesRun)
})
`,
        'derived-2.test.mjs': `/**
 * @rstest-environment node
 * @rstest-environment-options { "customTag": "derived-group" }
 */
import { expect, test } from '@rstest/core'
test('derived env file 2 re-runs parallel setup after eviction', () => {
  globalThis.__ddDerivedFilesRun = (globalThis.__ddDerivedFilesRun || 0) + 1
  expect(globalThis.__ddDerivedSetupRuns).toBe(globalThis.__ddDerivedFilesRun)
})
`,
      })
      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(tests.length, 2, testOutput)
      for (const t of tests) {
        assert.strictEqual(t.meta[TEST_STATUS], 'pass', testOutput)
      }
    })

    it('scopes static setup coverage per project when projects share a setup file', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: false,
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `import path from 'node:path'
const dir = path.resolve('rstest-fixtures')
export default {
  coverage: {
    enabled: true,
    provider: 'v8',
    reporters: ['json'],
    reportsDirectory: 'rstest-fixtures/cov-shared-setup-out',
  },
  projects: [
    {
      name: 'proj-a',
      include: ['rstest-fixtures/scoped-a.test.mjs'],
      setupFiles: ['rstest-fixtures/shared-alias-setup.mjs'],
      resolve: { alias: { '#proj-dep': path.join(dir, 'dep-a.mjs') } },
    },
    {
      name: 'proj-b',
      include: ['rstest-fixtures/scoped-b.test.mjs'],
      setupFiles: ['rstest-fixtures/shared-alias-setup.mjs'],
      resolve: { alias: { '#proj-dep': path.join(dir, 'dep-b.mjs') } },
    },
  ],
}\n`,
        'dep-a.mjs': 'export const depLabel = "from-a"\n',
        'dep-b.mjs': 'export const depLabel = "from-b"\n',
        'shared-alias-setup.mjs': `import { depLabel } from '#proj-dep'
globalThis.__ddScopedDepLabel = depLabel
`,
        'scoped-a.test.mjs': `import { expect, test } from '@rstest/core'
test('proj-a sees dep-a', () => {
  expect(globalThis.__ddScopedDepLabel).toBe('from-a')
})
`,
        'scoped-b.test.mjs': `import { expect, test } from '@rstest/core'
test('proj-b sees dep-b', () => {
  expect(globalThis.__ddScopedDepLabel).toBe('from-b')
})
`,
      })
      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
        .flatMap(({ payload }) => payload.events)
      const { testSuites } = assertCompleteSession(events, testOutput)
      const suiteA = testSuites.find(s => s.meta[TEST_SUITE]?.endsWith('scoped-a.test.mjs'))
      const suiteB = testSuites.find(s => s.meta[TEST_SUITE]?.endsWith('scoped-b.test.mjs'))
      assert.ok(suiteA, testOutput)
      assert.ok(suiteB, testOutput)

      const covEntries = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
      const covA = covEntries
        .filter(c => Number(c.test_suite_id) === Number(suiteA.test_suite_id))
        .flatMap(c => (c.files || []).map(f => f.filename))
      const covB = covEntries
        .filter(c => Number(c.test_suite_id) === Number(suiteB.test_suite_id))
        .flatMap(c => (c.files || []).map(f => f.filename))

      assert.ok(
        covA.some(f => f.endsWith('rstest-fixtures/dep-a.mjs')),
        `Expected dep-a.mjs in proj-a coverage, got: ${JSON.stringify(covA)}`
      )
      assert.strictEqual(
        covA.some(f => f.endsWith('rstest-fixtures/dep-b.mjs')),
        false,
        `Did not expect dep-b.mjs in proj-a coverage, got: ${JSON.stringify(covA)}`
      )
      assert.ok(
        covB.some(f => f.endsWith('rstest-fixtures/dep-b.mjs')),
        `Expected dep-b.mjs in proj-b coverage, got: ${JSON.stringify(covB)}`
      )
      assert.strictEqual(
        covB.some(f => f.endsWith('rstest-fixtures/dep-a.mjs')),
        false,
        `Did not expect dep-a.mjs in proj-b coverage, got: ${JSON.stringify(covB)}`
      )
    })

    it('captures globalTeardown rejection on the session span when watch().close() rejects', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'watch-teardown-fail.test.mjs': `import { expect, test } from '@rstest/core'
test('watch test passes before teardown throws', () => {
  expect(1).toBe(1)
})
`,
        'failing-global-teardown.mjs': `export default function globalSetup () {
  return async () => {
    throw new Error('watch global teardown boom')
  }
}
`,
        'run-watch-teardown-fail.mjs': `import { createRstest } from '@rstest/core/api'

const rstest = await createRstest({
  cwd: ${JSON.stringify(cwd)},
  config: {
    include: ['rstest-fixtures/watch-teardown-fail.test.mjs'],
    globalSetup: ['rstest-fixtures/failing-global-teardown.mjs'],
  },
})

const watcher = await rstest.watch()
let closeRejected = false
try {
  await watcher.close()
} catch (err) {
  closeRejected = true
  console.log('CLOSE_REJECTED:' + (err?.message || String(err)))
}
if (!closeRejected) {
  process.exitCode = 1
}
`,
      })

      testOutput = ''
      childProcess = exec(`${process.execPath} rstest-fixtures/run-watch-teardown-fail.mjs`, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '--import dd-trace/register.js -r dd-trace/ci/init',
        },
      })
      childProcess.stdout.on('data', chunk => { testOutput += chunk.toString() })
      childProcess.stderr.on('data', chunk => { testOutput += chunk.toString() })

      let collectedPayloads = []
      const gatherPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => { collectedPayloads = payloads }
      ).catch(err => {
        err.message = `${err.message}\n--- child output ---\n${testOutput}`
        throw err
      })
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), gatherPromise])
      assert.strictEqual(exitCode, 0, testOutput)
      assert.ok(testOutput.includes('CLOSE_REJECTED:'), testOutput)

      const events = collectedPayloads.flatMap(({ payload }) => payload.events)
      const { testSession } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
      assert.ok(
        Boolean(testSession.meta['error.message']),
        `Expected global teardown error on session span, got meta: ${JSON.stringify(testSession.meta)}`
      )
    })

    it('preserves afterEach and teardown fixtures after a quarantined fixture setup fails', async () => {
      const suiteRelPath = 'rstest-fixtures/quarantined-fixture-teardown.test.mjs'
      receiver.setSettings({
        itr_enabled: false,
        test_management: { enabled: true },
      })
      receiver.setTestManagementTests({
        rstest: {
          suites: {
            [suiteRelPath]: {
              tests: {
                'quarantined fixture setup failure still runs afterEach teardown': {
                  properties: { quarantined: true },
                },
              },
            },
          },
        },
      })
      const teardownMarkerPath = path.join(fixtureDir, 'quarantined-teardown.log')
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'quarantined-fixture-teardown.test.mjs': `import fs from 'node:fs'
import { afterEach, test } from '@rstest/core'

const fxTest = test.extend({
  badSetup: async ({}, use) => {
    throw new Error('quarantined fixture setup boom')
  },
  teardownHelper: async ({}, use) => {
    fs.appendFileSync(${JSON.stringify(teardownMarkerPath)}, 'fixture-setup\\n')
    await use('cleanup-token')
    fs.appendFileSync(${JSON.stringify(teardownMarkerPath)}, 'fixture-cleanup\\n')
  },
})

afterEach(({ teardownHelper }) => {
  fs.appendFileSync(${JSON.stringify(teardownMarkerPath)}, 'afterEach:' + teardownHelper + '\\n')
})

fxTest('quarantined fixture setup failure still runs afterEach teardown', ({ badSetup }) => {
  void badSetup
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const qRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'quarantined fixture setup failure still runs afterEach teardown'
      )
      assert.strictEqual(qRuns.length, 1, testOutput)
      assert.strictEqual(qRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(qRuns[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)

      const teardownLines = fs.readFileSync(teardownMarkerPath, 'utf8').trim().split('\n')
      assert.deepStrictEqual(
        teardownLines,
        ['fixture-setup', 'afterEach:cleanup-token', 'fixture-cleanup'],
        `Expected afterEach and its fixture to run on the failed attempt, got ${JSON.stringify(teardownLines)}`
      )
    })

    it('keeps late timed-out fixture cleanup rejections bound to their original attempt on native retry', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  testTimeout: 1000,
  hookTimeout: 80,
}\n`,
        'late-fixture-cleanup.test.mjs': `import { afterEach, expect, test } from '@rstest/core'

let calls = 0
let releaseAttempt1Cleanup
const attempt2BodyPassed = new Promise((resolve) => {
  releaseAttempt1Cleanup = resolve
})

const slowCleanupTest = test.extend({
  resource: async ({}, use) => {
    const attempt = ++calls
    await use('res-' + attempt)
    if (attempt === 1) {
      await attempt2BodyPassed
      throw new Error('late attempt-1 cleanup boom')
    }
    if (attempt === 2) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  },
})

afterEach(() => {
  if (calls === 2) {
    releaseAttempt1Cleanup()
  }
})

slowCleanupTest(
  'late cleanup rejection does not flip passing retry to fail',
  { retry: 1 },
  ({ resource }) => {
    expect(resource).toMatch(/^res-/)
  }
)
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(
        t => t.meta[TEST_NAME] === 'late cleanup rejection does not flip passing retry to fail'
      )
      assert.strictEqual(runs.length, 2, `Expected 2 attempt spans, got ${runs.length}:\n${testOutput}`)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(runs[1].meta[TEST_FINAL_STATUS], 'pass', testOutput)
    })

    it('keeps earlier and later duplicate fixture errors bound across three recovering repeats', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
}\n`,
        'three-repeats-dups.test.mjs': `import { expect, test } from '@rstest/core'

let earlySetupCalls = 0
let earlyCleanupCalls = 0
const earlyDupTest = test.extend({
  res: async ({}, use) => {
    const call = ++earlyCleanupCalls
    await use('ok')
    if (call === 1) {
      throw new Error('A-cleanup')
    }
  },
  dep: async ({ res }, use) => {
    const call = ++earlySetupCalls
    if (call === 1) throw new Error('A-primary')
    if (call === 3) throw new Error('B')
    if (call === 5) throw new Error('C')
    await use(res)
  },
})

earlyDupTest('three repeats with extra cleanup error on first repeat', { repeats: 2, retry: 1 }, ({ dep }) => {
  expect(dep).toBe('ok')
})

let lateSetupCalls = 0
let lateCleanupCalls = 0
const lateDupTest = test.extend({
  res: async ({}, use) => {
    const call = ++lateCleanupCalls
    await use('ok')
    if (call === 5) {
      throw new Error('C-cleanup')
    }
  },
  dep: async ({ res }, use) => {
    const call = ++lateSetupCalls
    if (call === 1) throw new Error('A')
    if (call === 3) throw new Error('B')
    if (call === 5) throw new Error('C-primary')
    await use(res)
  },
})

lateDupTest('three repeats with extra cleanup error on final repeat', { repeats: 2, retry: 1 }, ({ dep }) => {
  expect(dep).toBe('ok')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const earlyRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'three repeats with extra cleanup error on first repeat'
      )
      assert.strictEqual(earlyRuns.length, 6, testOutput)
      assert.deepStrictEqual(
        earlyRuns.filter(t => t.meta[TEST_STATUS] === 'fail').map(t => t.meta['error.message']),
        ['A-primary', 'B', 'C']
      )

      const lateRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'three repeats with extra cleanup error on final repeat'
      )
      assert.strictEqual(lateRuns.length, 6, testOutput)
      assert.deepStrictEqual(
        lateRuns.filter(t => t.meta[TEST_STATUS] === 'fail').map(t => t.meta['error.message']),
        ['A', 'B', 'C-primary']
      )
    })

    it('records a timed-out test body only once under sequence.hooks list when afterEach unblocks it', async () => {
      receiver.setSettings({ itr_enabled: false })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/*.test.mjs'],
  sequence: { hooks: 'list' },
}\n`,
        'list-timeout-body.test.mjs': `import { afterEach, test } from '@rstest/core'

let releaseBody = null
afterEach(async () => {
  if (releaseBody) {
    const fn = releaseBody
    releaseBody = null
    fn()
    await new Promise(resolve => setTimeout(resolve, 25))
  }
})

test('timed-out body unblocked in list afterEach emits one failure span', { timeout: 60 }, async () => {
  await new Promise(resolve => {
    releaseBody = resolve
  })
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.notStrictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)
      const runs = tests.filter(
        t => t.meta[TEST_NAME] === 'timed-out body unblocked in list afterEach emits one failure span'
      )
      assert.strictEqual(runs.length, 1, `Expected 1 failed attempt span, got ${runs.length}:\n${testOutput}`)
      assert.strictEqual(runs[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(runs[0].meta[TEST_FINAL_STATUS], 'fail', testOutput)
    })

    it('preserves Rstest 0.12 parameterized titles for null and missing values and matches TM rules', async () => {
      const installedVersion = JSON.parse(
        fs.readFileSync(path.join(cwd, 'node_modules', '@rstest', 'core', 'package.json'), 'utf8')
      ).version
      const isPreV1 = Number.parseInt(installedVersion.split('.')[0], 10) < 1
      const expectedNullTitle = isPreV1 ? 'case undefined' : 'case null'
      const expectedMissingTitle = 'missing undefined'

      receiver.setSettings({
        itr_enabled: false,
        test_management: { enabled: true, attempt_to_fix_retries: 0 },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/null-title.test.mjs': {
            [expectedNullTitle]: { properties: { disabled: true } },
            [expectedMissingTitle]: { properties: { disabled: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/null-title.test.mjs'],
}\n`,
        'null-title.test.mjs': `import { expect, test } from '@rstest/core'

test.each([{ label: null }, { label: 'ok' }])('case $label', ({ label }) => {
  expect(label).toBe('ok')
})

test.each([{}, { label: 'present' }])('missing $label', ({ label }) => {
  expect(label).toBe('present')
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { tests } = assertCompleteSession(events, testOutput)

      const nullCase = tests.find(t => t.meta[TEST_NAME] === expectedNullTitle)
      const missingCase = tests.find(t => t.meta[TEST_NAME] === expectedMissingTitle)
      const okCase = tests.find(t => t.meta[TEST_NAME] === 'case ok')
      const presentCase = tests.find(t => t.meta[TEST_NAME] === 'missing present')
      assert.ok(nullCase, `Expected test named "${expectedNullTitle}":\n${testOutput}`)
      assert.strictEqual(nullCase.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(nullCase.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
      assert.ok(missingCase, `Expected test named "${expectedMissingTitle}":\n${testOutput}`)
      assert.strictEqual(missingCase.meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(missingCase.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
      assert.ok(okCase, testOutput)
      assert.strictEqual(okCase.meta[TEST_STATUS], 'pass', testOutput)
      assert.ok(presentCase, testOutput)
      assert.strictEqual(presentCase.meta[TEST_STATUS], 'pass', testOutput)
    })

    it('continues EFD repeats after a fixture setup failure and skips dependent fixtures', async () => {
      const logFile = path.join(fixtureDir, 'efd-fixture-events.json')
      receiver.setSettings({
        itr_enabled: false,
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': 2, '10s': 1, '30s': 1, '5m': 0 },
          faulty_session_threshold: 100,
        },
      })
      receiver.setKnownTests({
        tests: {
          rstest: {
            'rstest-fixtures/efd-fixture.test.mjs': ['known stable test'],
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/efd-fixture.test.mjs'],
}\n`,
        'efd-fixture.test.mjs': `import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, test } from '@rstest/core'

const events = []
const record = (ev) => {
  events.push(ev)
  fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(events))
}

let fixtureCalls = 0
const withTransientFixture = test.extend({
  outer: async ({}, use) => {
    record('outer-setup')
    try {
      await use('outer-ok')
    } finally {
      record('outer-cleanup')
    }
  },
  resource: async ({ outer }, use) => {
    fixtureCalls++
    record('resource-setup-' + fixtureCalls + '-' + outer)
    if (fixtureCalls === 1) {
      throw new Error('transient fixture boom')
    }
    await use('ready')
  },
  dependent: async ({ resource }, use) => {
    record('dependent-setup-' + String(resource))
    await use('dep-' + String(resource))
  },
  bodyOnlyTool: async ({}, use) => {
    record('body-only-setup')
    await use('body-ok')
    record('body-only-cleanup')
  },
  teardownDep: async ({}, use) => {
    record('teardown-dep-setup')
    await use('dep-ok')
    record('teardown-dep-cleanup')
  },
  teardownTool: async ({ teardownDep }, use) => {
    record('teardown-tool-setup-' + String(teardownDep))
    await use('tool-' + String(teardownDep))
    record('teardown-tool-cleanup')
  },
})

// A sibling test.extend defining the same fixture name without teardownDep must not
// clobber withTransientFixture's transitive teardown dependencies.
test.extend({
  teardownTool: async ({}, use) => {
    await use('other-tool')
  },
})

test('known stable test', () => {
  expect(true).toBe(true)
})

describe('fixture teardown scope', () => {
  afterEach(({ teardownTool }) => {
    record('after-each-' + String(teardownTool))
  })

  withTransientFixture(
    'new test with transient fixture failure',
    ({ dependent, bodyOnlyTool }) => {
      expect(dependent).toBe('dep-ready')
      expect(bodyOnlyTool).toBe('body-ok')
    }
  )
})

let hookFixtureCalls = 0
const withHookTransientFixture = test.extend({
  hookResource: async ({}, use) => {
    hookFixtureCalls++
    record('hook-resource-setup-' + hookFixtureCalls)
    if (hookFixtureCalls === 1) {
      throw new Error('transient hook fixture boom')
    }
    await use('hook-ready')
  },
  syncCleanupTool: async ({}, use) => {
    record('sync-cleanup-tool-setup')
    await use('sync-ok')
    record('sync-cleanup-tool-cleanup')
  },
  asyncCleanupTool: async ({}, use) => {
    record('async-cleanup-tool-setup')
    await use('async-ok')
    record('async-cleanup-tool-cleanup')
  },
})

describe('beforeEach returned cleanup fixture scope', () => {
  beforeEach(() => {
    return ({ syncCleanupTool }) => {
      record('before-each-sync-cleanup-' + String(syncCleanupTool))
    }
  })

  beforeEach(async () => {
    await Promise.resolve()
    return ({ asyncCleanupTool }) => {
      record('before-each-async-cleanup-' + String(asyncCleanupTool))
    }
  })

  beforeEach(({ hookResource }) => {
    record('before-each-hook-resource-' + String(hookResource))
  })

  withHookTransientFixture('new test with beforeEach cleanup fixtures', () => {
    expect(true).toBe(true)
  })
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'pass', testOutput)

      const efdRuns = tests.filter(
        t => t.meta[TEST_NAME] === 'fixture teardown scope new test with transient fixture failure'
      )
      assert.strictEqual(efdRuns.length, 3, `Expected 3 EFD attempts, got ${efdRuns.length}:\n${testOutput}`)
      assert.strictEqual(efdRuns[0].meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(efdRuns[0].meta[ERROR_MESSAGE], 'transient fixture boom', testOutput)
      assert.strictEqual(efdRuns[1].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(efdRuns[2].meta[TEST_STATUS], 'pass', testOutput)
      assert.strictEqual(efdRuns[2].meta[TEST_FINAL_STATUS], 'pass', testOutput)

      const fixtureEvents = JSON.parse(fs.readFileSync(logFile, 'utf8'))
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'dependent-setup-undefined').length,
        0,
        `Dependent fixture must not run after suppressed upstream setup failure: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'dependent-setup-ready').length,
        2,
        `Dependent fixture should run on passing repeats: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'body-only-setup').length,
        2,
        `Body-only fixture must not run on suppressed failed setup attempt: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'outer-cleanup').length,
        3,
        `Already-started outer fixture must clean up on every attempt: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'teardown-dep-setup').length,
        3,
        `Transitive teardown dep must stay scoped to owning extend: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'after-each-tool-dep-ok').length,
        3,
        `Independent afterEach teardown fixture must initialize on every attempt: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'teardown-tool-cleanup').length,
        3,
        `Independent afterEach teardown fixture must clean up on every attempt: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'before-each-sync-cleanup-sync-ok').length,
        3,
        `Sync beforeEach returned cleanup fixture must initialize on every attempt: ${JSON.stringify(fixtureEvents)}`
      )
      assert.strictEqual(
        fixtureEvents.filter(e => e === 'before-each-async-cleanup-async-ok').length,
        3,
        `Async beforeEach returned cleanup fixture must initialize on every attempt: ${JSON.stringify(fixtureEvents)}`
      )
    })

    it('applies quarantine suppression to programmatic createRstest().run() results', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: { enabled: true, attempt_to_fix_retries: 0 },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/prog-quarantine.test.mjs': {
            'quarantined fixture boom': { properties: { quarantined: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'prog-quarantine.test.mjs': `import { expect, test } from '@rstest/core'

const withBrokenFixture = test.extend({
  broken: async ({}, use) => {
    throw new Error('quarantined fixture setup boom')
  },
})

withBrokenFixture('quarantined fixture boom', ({ broken }) => {
  expect(broken).toBe('never')
})
`,
        'run-quarantine.mjs': `import { createRstest } from '@rstest/core/api'
const rstest = await createRstest({
  config: {
    include: ['rstest-fixtures/prog-quarantine.test.mjs'],
  },
})
const result = await rstest.run()
console.log('PROGRAMMATIC_STATUS=' + result.status)
if (result.status !== 'pass' && result.status !== 'passed') {
  process.exitCode = 1
}
`,
      })

      childProcess = exec(`${process.execPath} rstest-fixtures/run-quarantine.mjs`, {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '--import dd-trace/register.js -r dd-trace/ci/init',
        },
      })
      childProcess.stdout.on('data', chunk => { testOutput += chunk.toString() })
      childProcess.stderr.on('data', chunk => { testOutput += chunk.toString() })

      let collected = []
      const gatherPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        payloads => { collected = payloads }
      )
      const [[exitCode]] = await Promise.all([once(childProcess, 'exit'), gatherPromise])
      assert.strictEqual(exitCode, 0, testOutput)
      assert.match(testOutput, /PROGRAMMATIC_STATUS=pass(?:ed)?\b/, testOutput)

      const events = collected.flatMap(({ payload }) => payload.events)
      const { testSession, tests } = assertCompleteSession(events, testOutput)
      assert.strictEqual(testSession.meta[TEST_STATUS], 'skip', testOutput)
      const qRun = tests.find(t => t.meta[TEST_NAME] === 'quarantined fixture boom')
      assert.ok(qRun, testOutput)
      assert.strictEqual(qRun.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(qRun.meta[TEST_FINAL_STATUS], 'skip', testOutput)
      assert.strictEqual(qRun.meta[TEST_FAILURE_SUPPRESSION_REASON], 'quarantine', testOutput)
    })

    it('keeps unexecuted conditional dynamic imports out of runtime TIA coverage', async () => {
      receiver.setSettings({
        itr_enabled: true,
        code_coverage: true,
        tests_skipping: true,
      })
      receiver.setItrCorrelationId('corr-async-tia')
      receiver.setSuitesToSkip([])
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/cond-async.test.mjs'],
}\n`,
        'eager-helper.mjs': 'export const EAGER_VALUE = 42\n',
        'unused-lazy.mjs': 'export const LAZY_VALUE = 99\n',
        'cond-async.test.mjs': `import { expect, test } from '@rstest/core'
import { EAGER_VALUE } from './eager-helper.mjs'

test('uses eager module without executing conditional dynamic import', async () => {
  expect(EAGER_VALUE).toBe(42)
  if (globalThis.__RUN_UNUSED_LAZY__) {
    const mod = await import('./unused-lazy.mjs')
    expect(mod.LAZY_VALUE).toBe(99)
  }
})
`,
      })

      const { exitCode, payloads } = await runRstest(
        'run --config rstest-fixtures/rstest.config.mjs',
        {},
        ({ url }) => url.endsWith('/api/v2/citestcycle') || url.endsWith('/api/v2/citestcov')
      )
      assert.strictEqual(exitCode, 0, testOutput)
      const coveredFiles = payloads
        .filter(({ url }) => url.endsWith('/api/v2/citestcov'))
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content.coverages || [])
        .flatMap(c => (c.files || []).map(f => f.filename))
      assert.ok(
        coveredFiles.some(f => f.endsWith('rstest-fixtures/eager-helper.mjs')),
        `Expected eager-helper.mjs in coverage: ${JSON.stringify(coveredFiles)}`
      )
      assert.ok(
        !coveredFiles.some(f => f.endsWith('rstest-fixtures/unused-lazy.mjs')),
        `Did not expect unexecuted unused-lazy.mjs in runtime coverage: ${JSON.stringify(coveredFiles)}`
      )
    })

    it('preserves runtime context.skip() for Attempt to Fix tests', async () => {
      receiver.setSettings({
        itr_enabled: false,
        test_management: { enabled: true, attempt_to_fix_retries: 2 },
      })
      receiver.setTestManagementTests({
        rstest: {
          'rstest-fixtures/atf-skip.test.mjs': {
            'atf runtime skip': { properties: { attempt_to_fix: true } },
          },
        },
      })
      writeFixtureFiles(fixtureDir, {
        'rstest.config.mjs': `export default {
  include: ['rstest-fixtures/atf-skip.test.mjs'],
}\n`,
        'atf-skip.test.mjs': `import { expect, test } from '@rstest/core'

test('atf runtime skip', (ctx) => {
  ctx.skip()
  expect(false).toBe(true)
})
`,
      })

      const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
      assert.strictEqual(exitCode, 0, testOutput)
      const events = payloads.flatMap(({ payload }) => payload.events)
      const { testSession, testSuites, tests } = assertCompleteSession(events, testOutput)
      assert.notStrictEqual(testSession.meta[TEST_STATUS], 'fail', testOutput)
      assert.strictEqual(testSuites[0].meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(tests.length, 1, testOutput)
      assert.strictEqual(tests[0].meta[TEST_STATUS], 'skip', testOutput)
      assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'skip', testOutput)
      assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined, testOutput)
    })

    it('uses matching relative suite keys in worker and reporter for tests outside repository root', async () => {
      const outsideDir = path.resolve(cwd, '..', `rstest-outside-${process.pid}`)
      const outsideTestPath = path.join(outsideDir, 'shared.test.mjs')
      const expectedRelativeSuite = path.relative(cwd, outsideTestPath).replaceAll(path.sep, '/')

      try {
        fs.mkdirSync(outsideDir, { recursive: true })
        fs.writeFileSync(
          outsideTestPath,
          `import { expect, test } from '@rstest/core'
test('disabled outside suite', () => {
  expect(false).toBe(true)
})
test('passing outside suite', () => {
  expect(true).toBe(true)
})
`,
          'utf8'
        )

        receiver.setSettings({
          itr_enabled: false,
          test_management: { enabled: true, attempt_to_fix_retries: 0 },
        })
        receiver.setTestManagementTests({
          rstest: {
            [expectedRelativeSuite]: {
              'disabled outside suite': { properties: { disabled: true } },
            },
          },
        })

        writeFixtureFiles(fixtureDir, {
          'rstest.config.mjs': `export default {
  include: [${JSON.stringify(expectedRelativeSuite)}],
}\n`,
        })

        const { exitCode, payloads } = await runRstest('run --config rstest-fixtures/rstest.config.mjs')
        assert.strictEqual(exitCode, 0, testOutput)
        const events = payloads.flatMap(({ payload }) => payload.events)
        const { tests } = assertCompleteSession(events, testOutput)

        const disabledTest = tests.find(t => t.meta[TEST_NAME] === 'disabled outside suite')
        const passingTest = tests.find(t => t.meta[TEST_NAME] === 'passing outside suite')
        assert.ok(disabledTest, testOutput)
        assert.strictEqual(disabledTest.meta[TEST_SUITE], expectedRelativeSuite, testOutput)
        assert.strictEqual(disabledTest.meta[TEST_STATUS], 'skip', testOutput)
        assert.strictEqual(disabledTest.meta[TEST_MANAGEMENT_IS_DISABLED], 'true', testOutput)
        assert.ok(passingTest, testOutput)
        assert.strictEqual(passingTest.meta[TEST_STATUS], 'pass', testOutput)
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true })
      }
    })
  })
})
