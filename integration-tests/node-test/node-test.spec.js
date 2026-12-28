'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')

const { isSyncLoaderHookVersionSupported } = require('../../packages/dd-trace/src/register-loader')
const { FakeCiVisIntake } = require('../ci-visibility-intake')
const {
  assertObjectContains,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  sandboxCwd,
  useSandbox,
} = require('../helpers')

const FIXTURES = 'ci-visibility/node-test'
const NODE_MAJOR = Number(process.versions.node.split('.')[0])
const TIMEOUT = 60_000

/**
 * @typedef {object} Span
 * @property {string} name
 * @property {Record<string, string>} meta
 * @property {Record<string, number>} metrics
 * @property {object} test_session_id
 * @property {object} test_module_id
 * @property {object} test_suite_id
 */

/**
 * @param {string} name
 */
function fixture (name) {
  return `${FIXTURES}/${name}`
}

describe(`node:test ${process.version}`, function () {
  this.timeout(TIMEOUT)

  /** @type {FakeCiVisIntake} */
  let receiver
  /** @type {string} */
  let cwd
  /** @type {import('node:child_process').ChildProcess|undefined} */
  let childProcess

  useSandbox(['mocha@11.7.5'], true)

  before(() => {
    cwd = sandboxCwd()
  })

  beforeEach(async () => {
    receiver = await new FakeCiVisIntake().start()
  })

  afterEach(async () => {
    childProcess?.kill()
    childProcess = undefined
    await receiver.stop()
  })

  /**
   * Runs Node.js until it exits and returns everything that it reported.
   *
   * @param {string[]} args
   * @param {{ env?: Record<string, string|undefined>, config?: typeof process.env }} [options]
   */
  async function run (args, { env, config = getCiVisAgentlessConfig(receiver.port) } = {}) {
    const messages = []
    const onMessage = message => messages.push(message)
    receiver.on('message', onMessage)

    let output = ''
    childProcess = spawn(process.execPath, args, {
      cwd,
      // The tests that run this file with `node --test` would otherwise look like the coordinator.
      env: { ...config, NODE_TEST_CONTEXT: undefined, ...env },
    })
    childProcess.stdout.on('data', chunk => { output += chunk })
    childProcess.stderr.on('data', chunk => { output += chunk })
    const [exitCode] = await once(childProcess, 'close')
    receiver.off('message', onMessage)

    const find = suffix => messages.filter(({ url }) => url.endsWith(suffix))
    const events = find('/api/v2/citestcycle').flatMap(({ payload }) => payload.events)
    /**
     * @param {string} type
     * @returns {Span[]}
     */
    const byType = type => events.filter(event => event.type === type).map(event => event.content)
    const tests = byType('test')

    return {
      exitCode,
      output,
      messages,
      tests,
      suites: byType('test_suite_end'),
      modules: byType('test_module_end'),
      sessions: byType('test_session_end'),
      find,
      /** @param {string} name */
      named: name => tests.filter(({ meta }) => meta['test.name'] === name),
    }
  }

  /**
   * @param {string[]} files
   * @param {Parameters<typeof run>[1] & { flags?: string[] }} [options]
   */
  function runFiles (files, { flags = [], ...options } = {}) {
    return run(['--test', ...flags, ...files.map(fixture)], options)
  }

  /**
   * @param {Span[]} spans
   * @param {string} tag
   */
  function tagValues (spans, tag) {
    return spans.map(({ meta }) => meta[tag])
  }

  /**
   * @param {Span[]} sessions
   * @param {Span[]} modules
   */
  function assertEmpty (sessions, modules) {
    for (const spans of [sessions, modules]) {
      assert.deepEqual(tagValues(spans, 'test.status'), ['skip'])
      assert.deepEqual(tagValues(spans, 'test.skip_reason'), ['No tests were executed'])
      assert.deepEqual(tagValues(spans, 'test.session.empty_reason'), ['zero_tests'])
    }
  }

  /**
   * @param {string} suite
   * @param {Record<string, object>} tests
   */
  function manageTests (suite, tests) {
    receiver.setTestManagementTests({
      'node-test': {
        suites: {
          [fixture(suite)]: {
            tests: Object.fromEntries(Object.entries(tests).map(([name, properties]) => [name, { properties }])),
          },
        },
      },
    })
  }

  describe('reporting', () => {
    const transports = {
      agentless: getCiVisAgentlessConfig,
      'evp proxy': getCiVisEvpProxyConfig,
    }

    for (const [name, getConfig] of Object.entries(transports)) {
      it(`reports session, module, suites and tests (${name})`, async () => {
        const { exitCode, find, tests, suites, modules, sessions } = await runFiles(
          ['reporting.js', 'passing.js'],
          { config: getConfig(receiver.port) }
        )

        assert.equal(exitCode, 1)
        assert.equal(sessions.length, 1)
        assert.equal(modules.length, 1)
        assertObjectContains(sessions[0].meta, {
          'test.framework': 'node-test',
          'test.framework_version': process.versions.node,
          'test.status': 'fail',
          'test.type': 'test',
        })
        const [{ payload: { metadata } }] = find('/api/v2/citestcycle')
        assert.match(metadata.test_levels['test.command'], /--test/)
        assert.deepEqual(
          Object.fromEntries(suites.map(({ meta }) => [meta['test.suite'], meta['test.status']])),
          { [fixture('reporting.js')]: 'fail', [fixture('passing.js')]: 'pass' }
        )

        const statuses = Object.fromEntries(tests.map(({ meta }) => [meta['test.name'], meta['test.status']]))
        assert.deepEqual(statuses, {
          passes: 'pass',
          fails: 'fail',
          'is skipped': 'skip',
          'is todo': 'skip',
          'uses a callback': 'pass',
          parent: 'pass',
          'parent child': 'pass',
          'suite first': 'pass',
          'suite second': 'pass',
          'broken hook does not run': 'fail',
          adds: 'pass',
        })

        for (const test of tests) {
          const suite = suites.find(({ meta }) => meta['test.suite'] === test.meta['test.suite'])
          assert.deepEqual(test.test_suite_id, suite.test_suite_id)
          assert.deepEqual(test.test_module_id, modules[0].test_module_id)
          assert.deepEqual(test.test_session_id, sessions[0].test_session_id)
          assert.equal(test.meta['test.source.file'], test.meta['test.suite'])
          assert.equal(test.meta['test.final_status'], test.meta['test.status'])
        }

        const failed = tests.find(({ meta }) => meta['test.name'] === 'fails')
        assert.equal(failed.meta['error.type'], 'AssertionError')
        assert.match(failed.meta['error.stack'], /reporting\.js:8/)
        assert.equal(failed.metrics['test.source.start'], 7)
        assert.equal(failed.meta['test.codeowners'], '["@datadog-dd-trace-js"]')
        const broken = tests.find(({ meta }) => meta['test.name'] === 'broken hook does not run')
        assert.match(broken.meta['error.message'], /hook failed/)
      })
    }

    it('does not change what Node.js prints', async () => {
      const files = ['reporting.js', 'passing.js', 'load-error.js', 'exits.js']
      const normalize = output => output
        .split('\n')
        .filter(line => /^ *(not )?ok |^# (tests|suites|pass|fail|cancelled|skipped|todo) /.test(line))
      const flags = ['--test-reporter=tap']

      const plain = await runFiles(files, { flags, env: { NODE_OPTIONS: '' } })
      const traced = await runFiles(files, { flags })

      assert.equal(plain.sessions.length, 0)
      assert.equal(traced.sessions.length, 1)
      assert.equal(traced.exitCode, plain.exitCode)
      assert.notEqual(normalize(plain.output).length, 0)
      assert.deepEqual(normalize(traced.output), normalize(plain.output))
    })

    it('does not keep the process of a file that listens to messages alive', async () => {
      const { exitCode, named } = await runFiles(['listens-to-ipc.js'])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(named('listens to messages'), 'test.status'), ['pass'])
    })

    it('reports ES modules', async () => {
      const { exitCode, named } = await runFiles(['esm.mjs'])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(named('adds in esm'), 'test.status'), ['pass'])
    })

    it('reports where a helper declares a test', async () => {
      const { tests } = await runFiles(['declared-by-helper.js'])

      assert.deepEqual(tagValues(tests, 'test.suite'), [fixture('declared-by-helper.js')])
      assert.deepEqual(tagValues(tests, 'test.source.file'), [fixture('lib/declare.js')])
      assert.equal(tests[0].metrics['test.source.start'], 6)
    })

    it('reports files that can not be loaded', async () => {
      const { exitCode, suites, sessions, tests } = await runFiles(['load-error.js'])

      assert.equal(exitCode, 1)
      assert.equal(tests.length, 0)
      assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
      assert.equal(suites[0].meta['error.message'], 'could not load')
      assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
    })

    it('reports what finished before a test exits the process', async () => {
      const { exitCode, suites, named } = await runFiles(['exits.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(named('finishes'), 'test.status'), ['pass'])
      assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
    })

    it('reports files that run without --test', async () => {
      const { exitCode, suites, sessions, named } = await run([fixture('passing.js')])

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 1)
      assert.deepEqual(tagValues(suites, 'test.suite'), [fixture('passing.js')])
      assert.deepEqual(tagValues(named('adds'), 'test.status'), ['pass'])
    })

    it('reports run()', async () => {
      const { exitCode, suites, sessions, named } = await run([fixture('programmatic.js')])

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 1)
      assert.deepEqual(tagValues(suites, 'test.suite'), [fixture('passing.js')])
      assert.deepEqual(tagValues(named('adds'), 'test.status'), ['pass'])
    })

    it('reports subtests that are still running when their parent finishes', async () => {
      const { exitCode, named } = await runFiles(['unfinished-subtest.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(named('times out'), 'test.status'), ['fail'])
      assert.deepEqual(tagValues(named('times out is still running'), 'test.status'), ['fail'])
      assert.deepEqual(tagValues(named('runs afterwards'), 'test.status'), ['pass'])
    })

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`reports suites whose hooks fail ${name}`, async () => {
        const { suites, sessions, named } = await run([...flags, fixture('suite-hook-fails.js')])

        assert.deepEqual(tagValues(named('suite passes'), 'test.status'), ['pass'])
        assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
        assert.deepEqual(tagValues(suites, 'error.message'), ['suite hook failed'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      })

      it(`reports files whose hooks fail outside of any suite ${name}`, async () => {
        const { suites, sessions, named } = await run([...flags, fixture('root-hook-fails.js')])

        assert.deepEqual(tagValues(named('passes'), 'test.status'), ['pass'])
        assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
        assert.deepEqual(tagValues(suites, 'error.message'), ['root hook failed'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      })

      // Node.js 18 does not run hooks without tests.
      for (const hook of ['before', 'after']) {
        (NODE_MAJOR < 20 ? it.skip : it)(`reports files that only have a ${hook} hook that fails ${name}`, async () => {
          const { suites, sessions, tests } = await run([...flags, fixture(`only-${hook}-hook-fails.js`)])

          assert.equal(tests.length, 0)
          assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
          assert.deepEqual(tagValues(suites, 'error.message'), [`${hook} hook failed`])
          assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
        })
      }

      for (const file of ['skipped-describe.js', 'empty-describe.js']) {
        it(`reports files without tests like ${file} ${name}`, async () => {
          const { exitCode, suites, modules, sessions } = await run([...flags, fixture(file)])

          assert.equal(exitCode, 0)
          assert.deepEqual(tagValues(suites, 'test.suite'), [fixture(file)])
          assert.deepEqual(tagValues(suites, 'test.status'), ['skip'])
          assertEmpty(sessions, modules)
        })
      }

      it(`reports why tests are skipped ${name}`, async () => {
        const { exitCode, sessions, named } = await run([...flags, fixture('skip-reasons.js')])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(named('skipped with a reason'), 'test.skip_reason'), ['platform unavailable'])
        assert.deepEqual(tagValues(named('skipped without a reason'), 'test.skip_reason'), [undefined])
        assert.deepEqual(tagValues(named('skips itself'), 'test.skip_reason'), ['nothing to do'])
        assert.deepEqual(tagValues(named('passes'), 'test.skip_reason'), [undefined])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
      })

      it(`reports suites whose hooks and tests fail ${name}`, async () => {
        const { suites, named } = await run([...flags, fixture('suite-and-test-fail.js')])

        assert.deepEqual(tagValues(named('suite fails'), 'error.message'), ['test failed'])
        assert.deepEqual(tagValues(suites, 'error.message'), ['suite hook failed'])
      })

      it(`does not count its own requests towards the timeout of a suite ${name}`, async () => {
        receiver.setSettingsResponseDelay(1000)
        const { exitCode, suites, named } = await run([...flags, fixture('suite-timeout.js')])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(suites, 'test.status'), ['pass'])
        assert.deepEqual(tagValues(named('suite is fast'), 'test.status'), ['pass'])
      })

      it(`does not run more tests at the same time than the concurrency allows ${name}`, async () => {
        const { exitCode, tests } = await run([...flags, fixture('serial.js')])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(tests, 'test.status'), Array(6).fill('pass'))
      })

      it(`does not use a clock that the tests replace ${name}`, async () => {
        const { suites } = await run([...flags, fixture('mocked-clock.js')])

        assert.equal(suites.length, 1)
        assert.ok(suites[0].duration > 0, `the suite took ${suites[0].duration}ns`)
      })

      it(`reports suites that can not be declared ${name}`, async () => {
        const { suites, sessions, tests } = await run([...flags, fixture('suite-throws.js')])

        assert.equal(tests.length, 0)
        assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
        assert.deepEqual(tagValues(suites, 'error.message'), ['could not declare'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      })
    }

    it('reports a session without tests as empty', async () => {
      const { exitCode, suites, modules, sessions, tests } = await runFiles(['no-tests.js'])

      assert.equal(exitCode, 0)
      assert.equal(tests.length, 0)
      assert.deepEqual(tagValues(suites, 'test.status'), ['skip'])
      assertEmpty(sessions, modules)
    })

    it('reports a session without files as empty', async () => {
      const { exitCode, suites, modules, sessions } = await run([fixture('programmatic-no-files.js')])

      assert.equal(exitCode, 0)
      assert.equal(suites.length, 0)
      assertEmpty(sessions, modules)
    })

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`reports a session as empty when the name filter does not select any test ${name}`, async () => {
        const { exitCode, suites, modules, sessions, tests } = await run([
          ...flags, '--test-name-pattern=^nothing$', fixture('passing.js'),
        ])

        assert.equal(exitCode, 0)
        assert.equal(tests.length, 0)
        assert.deepEqual(tagValues(suites, 'test.status'), ['skip'])
        assertEmpty(sessions, modules)
      })
    }

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`reports the setup of a file that fails when the name filter does not select any test ${name}`, async () => {
        const { suites, sessions, tests } = await run([
          ...flags, '--test-name-pattern=^nothing$', fixture('quarantined-setup.js'),
        ])

        assert.equal(tests.length, 0)
        assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
        assert.deepEqual(tagValues(suites, 'error.message'), ['setup failed'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      })
    }

    it('reports the tests of files that are being watched', async () => {
      const { exitCode, suites, sessions, tests } = await run([fixture('programmatic-watch.js')])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(tests, 'test.name'), ['adds'])
      assert.deepEqual(tagValues(suites, 'test.status'), ['pass'])
      // Node.js 18 does not say that it is watching, so this looks like a run that was cancelled.
      assert.deepEqual(tagValues(sessions, 'test.status'), [NODE_MAJOR < 20 ? 'fail' : 'pass'])
    })

    for (const file of ['slow-suite-teardown.js', 'slow-root-teardown.js']) {
      it(`counts the hooks towards the duration of a suite like ${file}`, async () => {
        const { exitCode, suites, tests } = await run([fixture(file)])

        assert.equal(exitCode, 0)
        assert.equal(suites.length, 1)
        assert.equal(tests.length, 1)
        const [suiteEnd, testEnd] = [suites[0], tests[0]].map(({ start, duration }) => {
          return (Number(start) + Number(duration)) / 1e6
        })
        assert.ok(suiteEnd - testEnd > 250, `The suite only finished ${suiteEnd - testEnd} ms after its test`)
      })
    }

    it('does not report a session as empty when any file has tests', async () => {
      const { sessions, suites } = await runFiles(['no-tests.js', 'passing.js'])

      assert.deepEqual(tagValues(suites, 'test.status').sort(), ['pass', 'skip'])
      assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
      assert.deepEqual(tagValues(sessions, 'test.session.empty_reason'), [undefined])
    })

    it('does not report a session as empty when a test could not be reported', async () => {
      const { exitCode, sessions, tests } = await runFiles(['exits-in-test.js'])

      assert.equal(exitCode, 0)
      assert.equal(tests.length, 0)
      assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
      assert.deepEqual(tagValues(sessions, 'test.session.empty_reason'), [undefined])
    })

    const importIt = isSyncLoaderHookVersionSupported() ? it : it.skip

    importIt('reports ES modules that import node:test through another module', async () => {
      const { exitCode, suites, named } = await run([fixture('esm-launcher.mjs')])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(suites, 'test.suite'), [fixture('esm-launcher.mjs')])
      assert.deepEqual(tagValues(named('uses a helper'), 'test.status'), ['pass'])
    })

    const isolationIt = NODE_MAJOR >= 24 ? it : it.skip

    for (const isolation of ['process', 'none']) {
      isolationIt(`reports run() from another directory with isolation ${isolation}`, async () => {
        const { exitCode, suites, named } = await run([fixture('programmatic-cwd.js'), isolation, 'passing.js'])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(suites, 'test.suite'), [fixture('passing.js')])
        assert.deepEqual(tagValues(named('adds'), 'test.suite'), [fixture('passing.js')])
      })
    }

    isolationIt('reports the file that run() loaded when another directory has the same one', async () => {
      const name = 'declared-by-helper.js'
      fs.writeFileSync(path.join(cwd, name), '')
      const { exitCode, suites } = await run([fixture('programmatic-cwd.js'), 'none', name])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(suites, 'test.suite'), [fixture(name)])
    })

    isolationIt('tells apart files with the same name from different directories', async () => {
      const name = 'declared-by-helper.js'
      const otherFile = path.join(fs.realpathSync(cwd), name)
      fs.writeFileSync(otherFile, `require('./${fixture('lib/declare.js')}')('declared elsewhere')`)
      const { exitCode, named } = await run([fixture('programmatic-cwd.js'), 'none', otherFile, name])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(named('declared elsewhere'), 'test.suite'), [name])
      assert.deepEqual(tagValues(named('declared by a helper'), 'test.suite'), [fixture(name)])
    })

    isolationIt('reports files that import another one with the same name', async () => {
      const name = 'imports-same-name.mjs'
      fs.writeFileSync(path.join(cwd, name), '')
      const { exitCode, named } = await run([fixture('programmatic-cwd.js'), 'none', name])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(named('imports a file with the same name'), 'test.suite'), [fixture(name)])
    })

    isolationIt('reports several run() in the same process', async () => {
      const { exitCode, sessions, suites } = await run([fixture('programmatic-sequential.js')])

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 2)
      assert.deepEqual(tagValues(suites, 'test.suite'), [fixture('passing.js'), fixture('declared-by-helper.js')])
    })

    isolationIt('reports --test-isolation=none', async () => {
      const { exitCode, suites, sessions, tests } = await runFiles(
        ['passing.js', 'esm.mjs'],
        { flags: ['--test-isolation=none'] }
      )

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 1)
      assert.deepEqual(tagValues(suites, 'test.suite').sort(), [fixture('esm.mjs'), fixture('passing.js')])
      assert.equal(tests.length, 2)
    })

    isolationIt('reports hooks that fail outside of any suite in the file that has them', async () => {
      const { suites } = await runFiles(['passing.js', 'root-hook-fails.js'], { flags: ['--test-isolation=none'] })

      const statuses = suites.map(({ meta }) => [meta['test.suite'], meta['test.status']])
      assert.deepEqual(Object.fromEntries(statuses), {
        [fixture('passing.js')]: 'pass',
        [fixture('root-hook-fails.js')]: 'fail',
      })
    })

    isolationIt('reports --test-force-exit', async () => {
      const { exitCode, sessions, named } = await runFiles(['open-handle.js'], { flags: ['--test-force-exit'] })

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 1)
      assert.deepEqual(tagValues(named('leaves a handle open'), 'test.status'), ['pass'])
    })

    isolationIt('does not fail a forced exit when the tests change Error', async () => {
      const { exitCode, sessions } = await run(['--test-force-exit', fixture('frozen-error.js')])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
    })

    isolationIt('sends everything before a forced exit', async () => {
      const { exitCode, tests } = await runFiles(['many-tests.js'], { flags: ['--test-force-exit'] })

      assert.equal(exitCode, 0)
      assert.equal(tests.length, 3000)
    })

    it('only reports the tests that --test-name-pattern selects', async () => {
      const { tests } = await runFiles(['reporting.js'], { flags: ['--test-name-pattern=^passes$'] })

      assert.deepEqual(tagValues(tests, 'test.name'), ['passes'])
    })

    it('does nothing when it is disabled', async () => {
      const { exitCode, sessions, tests } = await runFiles(
        ['passing.js'],
        { env: { DD_TRACE_NODE_TEST_ENABLED: 'false' } }
      )

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 0)
      assert.equal(tests.length, 0)
    })

    it('leaves the session to other frameworks', async () => {
      const { exitCode, sessions, tests } = await run(['node_modules/mocha/bin/mocha.js', fixture('inside-mocha.js')])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(sessions, 'test.framework'), ['mocha'])
      assert.deepEqual(tagValues(tests, 'test.framework'), ['mocha'])
    })

    it('runs the tests when the backend fails', async () => {
      receiver.setSettingsResponseCode(500)
      const { exitCode, sessions, named } = await runFiles(['passing.js'])

      assert.equal(exitCode, 0)
      assert.equal(sessions.length, 1)
      assert.deepEqual(tagValues(named('adds'), 'test.status'), ['pass'])
    })

    it('sends telemetry', async () => {
      const { find } = await runFiles(['passing.js'], { env: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true' } })

      const series = find('/api/v2/apmtelemetry').flatMap(({ payload }) => payload.payload.series ?? [])
      const finished = series
        .filter(({ metric }) => metric === 'event_finished')
        .flatMap(({ tags }) => tags.filter(tag => tag.startsWith('event_type:')))
      assert.ok(series.some(({ metric }) => metric === 'test_session'))
      for (const type of ['session', 'module', 'suite', 'test']) {
        assert.ok(finished.includes(`event_type:${type}`), `missing ${type} in ${finished}`)
      }
    })
  })

  describe('auto test retries', () => {
    it('retries failed tests', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await runFiles(['retries.js'])

      assert.equal(exitCode, 0)
      const flaky = named('eventually passes')
      assert.deepEqual(tagValues(flaky, 'test.status'), ['fail', 'fail', 'pass'])
      assert.deepEqual(tagValues(flaky, 'test.is_retry'), [undefined, 'true', 'true'])
      assert.deepEqual(tagValues(flaky, 'test.retry_reason'), [undefined, 'auto_test_retry', 'auto_test_retry'])
      assert.deepEqual(tagValues(flaky, 'test.final_status'), [undefined, undefined, 'pass'])
      assert.deepEqual(tagValues(named('retries its subtests subtest'), 'test.status'), ['fail', 'pass'])
      assert.deepEqual(tagValues(named('times out once'), 'test.status'), ['fail', 'pass'])
      assert.deepEqual(tagValues(named('concurrent flaky'), 'test.status'), ['fail', 'pass'])
      assert.deepEqual(tagValues(named('concurrent stable'), 'test.status'), ['pass'])
    })

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`ignores the suites of discarded attempts ${name}`, async () => {
        receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
        const { exitCode, named, sessions, suites } = await run([...flags, fixture('retried-parents.js')])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(named('parent of a suite'), 'test.status'), ['fail', 'pass'])
        assert.deepEqual(tagValues(suites, 'test.status'), ['pass'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
      })
    }

    it('only reports the last outcome of a skipped subtest as final', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await runFiles(['retried-skip.js'])

      assert.equal(exitCode, 0)
      const skippedOnce = named('parent is skipped once')
      assert.deepEqual(tagValues(skippedOnce, 'test.status'), ['skip', 'pass'])
      assert.deepEqual(tagValues(skippedOnce, 'test.skip_reason'), ['not ready', undefined])
      assert.deepEqual(tagValues(skippedOnce, 'test.final_status'), [undefined, 'pass'])
      const alwaysSkipped = named('parent is always skipped')
      assert.deepEqual(tagValues(alwaysSkipped, 'test.status'), ['skip', 'skip'])
      assert.deepEqual(tagValues(alwaysSkipped, 'test.final_status'), [undefined, 'skip'])
      assert.deepEqual(tagValues(alwaysSkipped, 'test.is_retry'), [undefined, 'true'])
      assert.deepEqual(tagValues(alwaysSkipped, 'test.retry_reason'), [undefined, 'auto_test_retry'])
    })

    it('reports the crash of a file whose failed tests recovered', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named, suites } = await runFiles(['crashes-after-retry.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(named('recovers'), 'test.status'), ['fail', 'pass'])
      assert.deepEqual(tagValues(suites, 'test.status'), ['fail'])
      assert.deepEqual(tagValues(suites, 'error.message'), ['crashed outside of any test'])
    })

    for (const isolation of ['process', 'none']) {
      // Node.js 18 does not have `test:complete`, and only newer versions can run files without isolation.
      const isSupported = NODE_MAJOR >= (isolation === 'none' ? 24 : 20)
      const completionIt = isSupported ? it : it.skip

      completionIt(`only tells reporters what completes in the last attempt with isolation ${isolation}`, async () => {
        receiver.setSettings({
          flaky_test_retries_enabled: true,
          flaky_test_retries_count: 5,
          test_management: { enabled: true },
        })
        manageTests('completions.js', { 'quarantined parent': { quarantined: true } })
        const { output } = await run([fixture('programmatic-completions.js'), isolation])

        const completed = output.split('\n').filter(line => line.startsWith('completed '))
        assert.deepEqual(completed.filter(line => !line.includes('completions.js')), [
          'completed grandchild: pass',
          'completed flaky child: pass',
          'completed in a suite: pass',
          'completed nested suite: pass',
          'completed flaky parent: pass',
          'completed quarantined child: todo',
          'completed quarantined parent: todo',
          'completed stable child: pass',
          'completed stable parent: pass',
        ])
      })
    }

    const snapshotIt = NODE_MAJOR >= 24 ? it : it.skip

    snapshotIt('repeats the same snapshot assertions', async () => {
      const file = fixture('retried-snapshot.js')
      const { exitCode: updateExitCode } = await run(['--test-update-snapshots', file])
      assert.equal(updateExitCode, 0)

      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await run([file], { env: { IS_FLAKY: '1' } })

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(named('parent'), 'error.message'), ['flaky', 'flaky', undefined])
      assert.deepEqual(tagValues(named('parent subtest'), 'test.status'), ['pass', 'pass', 'pass'])
    })

    snapshotIt('does not write the snapshots of discarded attempts', async () => {
      const file = fixture('discarded-snapshot.js')
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode } = await run(['--test-update-snapshots', file])

      assert.equal(exitCode, 0)
      const snapshots = fs.readFileSync(path.join(cwd, `${file}.snapshot`), 'utf8')
      assert.match(snapshots, /kept/)
      assert.doesNotMatch(snapshots, /discarded/)
    })

    snapshotIt('does not change the snapshots of another test with the same name', async () => {
      const file = fixture('shared-snapshots.js')
      const { exitCode: updateExitCode } = await run(['--test-update-snapshots', file])
      assert.equal(updateExitCode, 0)

      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { named } = await run([file], { env: { IS_FLAKY: '1' } })

      assert.deepEqual(tagValues(named('concurrent same name'), 'error.message'), ['flaky', undefined])
    })

    snapshotIt('keeps the snapshots of a finished test with the same name', async () => {
      const file = fixture('finished-namesake-snapshot.js')
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await run(['--test-update-snapshots', file])

      assert.equal(exitCode, 1)
      assert.equal(named('concurrent same name').length, 2)
      const snapshots = fs.readFileSync(path.join(cwd, `${file}.snapshot`), 'utf8')
      assert.match(snapshots, /of the flaky test/)
      assert.match(snapshots, /of the finished test/)
    })

    snapshotIt('retries a test without snapshots while another one with the same name runs', async () => {
      const file = fixture('namesake-without-snapshots.js')
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await run(['--test-update-snapshots', file])

      assert.equal(exitCode, 0)
      assert.equal(named('concurrent same name').length, 3)
    })

    it('does not mix subtests with the same name', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 1 })
      const { exitCode, named } = await runFiles(['same-name-subtests.js'])

      assert.equal(exitCode, 1)
      const finalStatuses = tagValues(named('parent group leaf'), 'test.final_status')
      assert.ok(finalStatuses.length > 2)
      assert.deepEqual(finalStatuses.slice(-2), ['pass', 'fail'])
    })

    it('runs the same subtests in every attempt with --test-only', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 1 })
      const { exitCode, named } = await runFiles(['retried-run-only.js'], {
        flags: ['--test-only'],
        env: { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1' },
      })

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(named('parent'), 'test.status'), ['fail', 'fail'])
      assert.deepEqual(tagValues(named('parent subtest'), 'test.status'), ['fail'])
    })

    it('does not repeat a subtest that can not be retried', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await runFiles(['unretryable-subtest.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(named('parent runs once'), 'test.final_status'), ['fail'])
      assert.deepEqual(tagValues(named('parent'), 'test.final_status'), ['fail'])
    })

    it('stops at the retry limit', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { exitCode, named } = await runFiles(
        ['never-passes.js'],
        { env: { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2' } }
      )

      assert.equal(exitCode, 1)
      const attempts = named('never passes')
      assert.deepEqual(tagValues(attempts, 'test.status'), ['fail', 'fail', 'fail'])
      assert.deepEqual(tagValues(attempts, 'test.has_failed_all_retries'), [undefined, undefined, 'true'])
      assert.deepEqual(tagValues(attempts, 'test.final_status'), [undefined, undefined, 'fail'])
    })

    it('uses the dynamic retry buckets', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { named } = await runFiles(['never-passes.js'], {
        env: {
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '3,1,1,1,1',
        },
      })

      assert.equal(named('never passes').length, 4)
    })

    it('uses the dynamic retry buckets even if the fixed number of retries is zero', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { named } = await runFiles(['never-passes.js'], {
        env: {
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '3,1,1,1,1',
          DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '0',
        },
      })

      assert.equal(named('never passes').length, 4)
    })

    it('can be disabled locally', async () => {
      receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 5 })
      const { named } = await runFiles(
        ['never-passes.js'],
        { env: { DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: 'false' } }
      )

      assert.equal(named('never passes').length, 1)
    })
  })

  describe('early flake detection', () => {
    /**
     * @param {number} maxExecutions
     * @param {number} [faultyThreshold]
     */
    function enable (maxExecutions, faultyThreshold = 100) {
      receiver.setSettings({
        known_tests_enabled: true,
        early_flake_detection: {
          enabled: true,
          slow_test_retries: { '5s': maxExecutions },
          faulty_session_threshold: faultyThreshold,
        },
      })
    }

    it('retries new tests and passes if any attempt does', async () => {
      enable(3)
      receiver.setKnownTests({ 'node-test': { [fixture('efd.js')]: ['known'] } })
      const { exitCode, sessions, tests, named, output } = await runFiles(['efd.js'])

      assert.equal(exitCode, 1)
      assert.equal(sessions[0].meta['test.early_flake.enabled'], 'true')
      assert.deepEqual(tagValues(named('known'), 'test.is_new'), [undefined])
      assert.deepEqual(tagValues(named('new'), 'test.is_new'), ['true', 'true', 'true'])
      assert.deepEqual(tagValues(named('new'), 'test.retry_reason'), [
        undefined, 'early_flake_detection', 'early_flake_detection',
      ])
      // Nothing else can be learned once it has both passed and failed.
      assert.deepEqual(tagValues(named('new and flaky'), 'test.status'), ['fail', 'pass'])
      assert.deepEqual(tagValues(named('new and flaky'), 'test.final_status'), [undefined, 'pass'])
      assert.deepEqual(tagValues(named('new and flaky later'), 'test.status'), ['pass', 'fail'])
      assert.deepEqual(tagValues(named('new and flaky later'), 'test.final_status'), [undefined, 'pass'])
      assert.equal(named('new and broken').length, 3)
      assert.equal(named('new and broken').at(-1).meta['test.has_failed_all_retries'], 'true')
      assert.equal(named('new and broken').at(-1).meta['test.final_status'], 'fail')

      const dynamic = tests.filter(({ meta }) => meta['test.name'].startsWith('new with a dynamic name'))
      assert.deepEqual(tagValues(dynamic, '_dd.has_dynamic_name'), ['true', 'true', 'true'])
      assert.match(output, /new with a dynamic name/)
    })

    it('counts every attempt of the subtests of a retried test', async () => {
      enable(2)
      receiver.setKnownTests({ 'node-test': { [fixture('retried-parents.js')]: ['another test'] } })
      const { exitCode, named, sessions, suites } = await run([fixture('retried-parents.js')])

      assert.equal(exitCode, 0)
      const subtests = named('parent only passes once')
      assert.ok(subtests.length > 1)
      assert.equal(subtests.at(-1).meta['test.status'], 'fail')
      assert.equal(subtests.at(-1).meta['test.final_status'], 'pass')
      assert.deepEqual(tagValues(suites, 'test.status'), ['pass'])
      assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
    })

    it('does not retry tests that are too slow', async () => {
      enable(0)
      receiver.setKnownTests({ 'node-test': { [fixture('efd.js')]: ['known'] } })
      const { named } = await runFiles(['efd.js'])

      assert.deepEqual(tagValues(named('new'), 'test.early_flake.abort_reason'), ['slow'])
    })

    it('runs tests once when that is all the executions they can have', async () => {
      enable(1)
      receiver.setKnownTests({ 'node-test': { [fixture('efd.js')]: ['known'] } })
      const { named } = await runFiles(['efd.js'])

      assert.deepEqual(tagValues(named('new'), 'test.is_new'), ['true'])
      assert.deepEqual(tagValues(named('new'), 'test.early_flake.abort_reason'), [undefined])
    })

    it('is disabled when too many tests are new', async () => {
      enable(2, 0)
      receiver.setKnownTests({ 'node-test': { 'other-suite.js': ['known'] } })
      const { sessions, named } = await runFiles(['efd.js'])

      assert.equal(sessions[0].meta['test.early_flake.abort_reason'], 'faulty')
      assert.deepEqual(tagValues(named('new'), 'test.is_new'), [undefined])
    })

    it('is disabled when known tests can not be fetched', async () => {
      enable(2)
      receiver.setKnownTestsResponseCode(500)
      const { named } = await runFiles(['efd.js'])

      assert.deepEqual(tagValues(named('new'), 'test.is_new'), [undefined])
    })

    for (const [name, knownTests] of Object.entries({ 'no modules': {}, 'no suites': { 'node-test': {} } })) {
      it(`is disabled, but not faulty, when the known tests have ${name}`, async () => {
        enable(3)
        receiver.setKnownTests(knownTests)
        const { sessions, named } = await runFiles(['efd.js'])

        assert.deepEqual(tagValues(sessions, 'test.early_flake.abort_reason'), [undefined])
        assert.deepEqual(tagValues(named('new'), 'test.is_new'), [undefined])
      })
    }
  })

  describe('impacted tests', () => {
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })

    before(() => {
      git('checkout', '-b', 'node-test-feature')
      fs.appendFileSync(path.join(cwd, fixture('passing.js')), '\n// Modified\n')
      git('add', fixture('passing.js'))
      git('commit', '-m', 'modify passing.js')
    })

    after(() => {
      git('checkout', '-')
      git('branch', '-D', 'node-test-feature')
    })

    it('retries the tests of modified files', async () => {
      receiver.setSettings({
        impacted_tests_enabled: true,
        known_tests_enabled: true,
        early_flake_detection: { enabled: true, slow_test_retries: { '5s': 3 }, faulty_session_threshold: 100 },
      })
      receiver.setKnownTests({
        'node-test': { [fixture('passing.js')]: ['adds'], [fixture('esm.mjs')]: ['adds in esm'] },
      })
      const { named } = await runFiles(['passing.js', 'esm.mjs'], { env: { GITHUB_BASE_REF: '' } })

      assert.deepEqual(tagValues(named('adds'), 'test.is_modified'), ['true', 'true', 'true'])
      assert.deepEqual(tagValues(named('adds'), 'test.is_new'), [undefined, undefined, undefined])
      assert.deepEqual(tagValues(named('adds in esm'), 'test.is_modified'), [undefined])
    })
  })

  describe('test management', () => {
    it('quarantines, disables and attempts to fix tests', async () => {
      receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
      manageTests('management.js', {
        quarantined: { quarantined: true },
        'quarantined parent': { quarantined: true },
        disabled: { disabled: true },
        fixed: { attempt_to_fix: true, quarantined: true },
      })
      const { exitCode, output, sessions, named } = await runFiles(['management.js'])

      assert.equal(exitCode, 0)
      assert.equal(sessions[0].meta['test.test_management.enabled'], 'true')

      const [quarantined] = named('quarantined')
      assertObjectContains(quarantined.meta, {
        'test.status': 'fail',
        'test.final_status': 'skip',
        'test.failure_suppression_reason': 'quarantine',
        'test.test_management.is_quarantined': 'true',
      })
      assert.equal(named('quarantined parent child')[0].meta['test.final_status'], 'skip')

      const [disabled] = named('disabled')
      assertObjectContains(disabled.meta, {
        'test.status': 'skip',
        'test.skip_reason': 'Flaky test is disabled by Datadog',
        'test.test_management.is_test_disabled': 'true',
      })
      assert.doesNotMatch(output, /DISABLED TEST RAN/)

      const fixed = named('fixed')
      assert.deepEqual(tagValues(fixed, 'test.status'), ['pass', 'pass', 'pass', 'pass'])
      assert.equal(fixed[1].meta['test.retry_reason'], 'attempt_to_fix')
      assert.equal(fixed.at(-1).meta['test.test_management.attempt_to_fix_passed'], 'true')
      assert.match(output, /attempt.to.fix/i)
    })

    it('reports that a quarantined test passes', async () => {
      receiver.setSettings({ test_management: { enabled: true } })
      manageTests('passing.js', { adds: { quarantined: true } })
      const { named } = await runFiles(['passing.js'])

      assert.deepEqual(tagValues(named('adds'), 'test.test_management.is_quarantined'), ['true'])
      assert.deepEqual(tagValues(named('adds'), 'test.final_status'), ['pass'])
      assert.deepEqual(tagValues(named('adds'), 'test.failure_suppression_reason'), [undefined])
    })

    it('retries quarantined tests', async () => {
      receiver.setSettings({
        flaky_test_retries_enabled: true,
        flaky_test_retries_count: 5,
        test_management: { enabled: true },
      })
      manageTests('never-passes.js', { 'never passes': { quarantined: true } })
      const { exitCode, named } = await runFiles(
        ['never-passes.js'],
        { env: { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1' } }
      )

      assert.equal(exitCode, 0)
      const attempts = named('never passes')
      assert.deepEqual(tagValues(attempts, 'test.failure_suppression_reason'), ['quarantine', 'quarantine'])
      assert.deepEqual(tagValues(attempts, 'test.final_status'), [undefined, 'skip'])
    })

    for (const property of ['quarantined', 'disabled']) {
      it(`fails the run when a ${property} test is not fixed`, async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        manageTests('management.js', {
          quarantined: { quarantined: true },
          'quarantined parent': { quarantined: true },
          disabled: { disabled: true },
          'not fixed': { attempt_to_fix: true, [property]: true },
        })
        const { exitCode, sessions, named } = await runFiles(['management.js'])

        assert.equal(exitCode, 1)
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
        const notFixed = named('not fixed')
        assert.deepEqual(tagValues(notFixed, 'test.status'), ['pass', 'fail'])
        assert.equal(notFixed.at(-1).meta['test.final_status'], 'fail')
        assert.equal(notFixed.at(-1).meta['test.test_management.attempt_to_fix_passed'], 'false')
      })
    }

    it('does not say that a test is fixed when a subtest prevents its retries', async () => {
      receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
      manageTests('unretryable-subtest.js', { parent: { attempt_to_fix: true } })
      const { named } = await runFiles(['unretryable-subtest.js'])

      assert.deepEqual(tagValues(named('parent'), 'test.test_management.attempt_to_fix_passed'), ['false'])
      assert.equal(named('parent runs once').length, 1)
    })

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`reports attempts to fix that can not be repeated as incomplete ${name}`, async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        manageTests('unretryable-passing.js', { parent: { attempt_to_fix: true } })
        const { named, output } = await run([...flags, fixture('unretryable-passing.js')])

        assert.deepEqual(tagValues(named('parent'), 'test.test_management.attempt_to_fix_passed'), [undefined])
        assert.match(output, /Attempt to fix incomplete: 1 test\(s\)/)
        assert.doesNotMatch(output, /Attempt to fix passed/)
      })

      it(`reports an attempt to fix that fails when another test has the same name ${name}`, async () => {
        receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
        manageTests('same-name.js', { 'same name': { attempt_to_fix: true } })
        const { exitCode, output } = await run([...flags, fixture('same-name.js')])

        assert.equal(exitCode, 1)
        assert.match(output, /Attempt to fix failed: 1 of/)
        assert.match(output, /Attempt to fix incomplete: 1 test\(s\)/)
      })
    }

    it('fails the run when a protected subtest of a quarantined test fails', async () => {
      receiver.setSettings({ test_management: { enabled: true } })
      manageTests('protected-subtest.js', { 'quarantined parent': { quarantined: true } })
      const { exitCode, sessions, named } = await runFiles(['protected-subtest.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      assert.deepEqual(tagValues(named('quarantined parent must fail'), 'test.final_status'), ['fail'])
      assert.deepEqual(tagValues(named('quarantined parent'), 'test.final_status'), ['fail'])
      assert.deepEqual(tagValues(named('quarantined parent'), 'test.failure_suppression_reason'), [undefined])
    })

    for (const [name, flags] of Object.entries({ 'with --test': ['--test'], 'without --test': [] })) {
      it(`fails the run when the setup of a file with quarantined tests fails ${name}`, async () => {
        receiver.setSettings({ test_management: { enabled: true } })
        manageTests('quarantined-setup.js', { quarantined: { quarantined: true } })
        const { exitCode, sessions, named } = await run([...flags, fixture('quarantined-setup.js')])

        assert.equal(exitCode, 1)
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
        assert.deepEqual(tagValues(named('quarantined'), 'test.final_status'), ['fail'])
        assert.deepEqual(tagValues(named('quarantined'), 'error.message'), ['setup failed'])
        assert.deepEqual(tagValues(named('quarantined'), 'test.failure_suppression_reason'), [undefined])
      })
    }

    it('suppresses the failures of the hooks that run for each quarantined test', async () => {
      receiver.setSettings({ test_management: { enabled: true } })
      manageTests('quarantined-hooks.js', { 'before each': { quarantined: true }, 'after each': { quarantined: true } })
      const { exitCode, sessions, tests } = await runFiles(['quarantined-hooks.js'])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(tests, 'test.status'), ['fail', 'fail'])
      assert.deepEqual(tagValues(tests, 'test.final_status'), ['skip', 'skip'])
      assert.deepEqual(tagValues(sessions, 'test.status'), ['pass'])
    })

    it('still applies when too many tests are new to tell them apart', async () => {
      receiver.setSettings({
        known_tests_enabled: true,
        early_flake_detection: { enabled: true, slow_test_retries: { '5s': 3 }, faulty_session_threshold: 0 },
        test_management: { enabled: true },
      })
      receiver.setKnownTests({ 'node-test': { 'other-suite.js': ['known'] } })
      manageTests('never-passes.js', { 'never passes': { quarantined: true } })
      const { exitCode, sessions, tests } = await runFiles(['never-passes.js'])

      assert.equal(exitCode, 0)
      assert.deepEqual(tagValues(sessions, 'test.early_flake.abort_reason'), ['faulty'])
      assert.deepEqual(tagValues(tests, 'test.is_new'), [undefined])
      assert.deepEqual(tagValues(tests, 'test.final_status'), ['skip'])
    })

    it('fails the run when a subtest of a quarantined test is not fixed', async () => {
      receiver.setSettings({ test_management: { enabled: true, attempt_to_fix_retries: 3 } })
      manageTests('unfixed-subtest.js', {
        'quarantined parent': { quarantined: true },
        'quarantined parent is not fixed': { quarantined: true, attempt_to_fix: true },
      })
      const { exitCode, sessions, named } = await runFiles(['unfixed-subtest.js'])

      assert.equal(exitCode, 1)
      assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
      assert.deepEqual(tagValues(named('quarantined parent is not fixed'), 'test.final_status'), ['fail'])
    })

    describe('with new tests', () => {
      beforeEach(() => {
        receiver.setSettings({
          known_tests_enabled: true,
          early_flake_detection: { enabled: true, slow_test_retries: { '5s': 3 }, faulty_session_threshold: 100 },
        })
        receiver.setKnownTests({ 'node-test': { 'other-suite.js': ['known'] } })
      })

      it('ignores what is assigned to new tests', async () => {
        const file = 'new-and-managed.js'
        receiver.setSettings({
          known_tests_enabled: true,
          early_flake_detection: { enabled: true, slow_test_retries: { '5s': 3 }, faulty_session_threshold: 100 },
          test_management: { enabled: true, attempt_to_fix_retries: 1 },
        })
        receiver.setKnownTests({ 'node-test': { [fixture(file)]: ['known'] } })
        manageTests(file, {
          'new and disabled': { disabled: true },
          'new and quarantined': { quarantined: true },
          'new and attempted to fix': { attempt_to_fix: true },
        })
        const { exitCode, sessions, tests, named } = await runFiles([file])

        assert.equal(exitCode, 1)
        assert.deepEqual(tagValues(sessions, 'test.status'), ['fail'])
        assert.equal(named('known').length, 1)
        for (const name of ['new', 'new and disabled', 'new and attempted to fix']) {
          assert.deepEqual(tagValues(named(name), 'test.status'), ['pass', 'pass', 'pass'])
          assert.deepEqual(tagValues(named(name), 'test.retry_reason'), [
            undefined, 'early_flake_detection', 'early_flake_detection',
          ])
        }
        const quarantined = named('new and quarantined')
        assert.deepEqual(tagValues(quarantined, 'test.status'), ['fail', 'fail', 'fail'])
        assert.deepEqual(tagValues(quarantined, 'test.final_status'), [undefined, undefined, 'fail'])
        // The backend does not count the failures of tests with these tags.
        for (const { meta } of tests) {
          assert.deepEqual(Object.keys(meta).filter(tag => tag.startsWith('test.test_management.is_')), [])
        }
      })

      it('does not multiply the retries of nested tests', async () => {
        const { exitCode, named } = await runFiles(['nested-new-tests.js'])

        assert.equal(exitCode, 0)
        assert.equal(named('outer').length, 3)
        assert.equal(named('outer middle').length, 5)
        assert.equal(named('outer middle inner').length, 7)
      })

      it('passes when only the last attempt times out', async () => {
        const { exitCode, named } = await runFiles(['last-attempt-times-out.js'])

        assert.equal(exitCode, 0)
        const attempts = named('last attempt times out')
        assert.deepEqual(tagValues(attempts, 'test.status'), ['pass', 'pass', 'fail'])
        assert.equal(attempts.at(-1).meta['test.final_status'], 'pass')
      })
    })

    it('repeats an attempt to fix that only starts when its parent is retried', async () => {
      receiver.setSettings({
        flaky_test_retries_enabled: true,
        flaky_test_retries_count: 1,
        test_management: { enabled: true, attempt_to_fix_retries: 3 },
      })
      manageTests('late-attempt-to-fix.js', { 'parent late subtest': { attempt_to_fix: true } })
      const { exitCode, named } = await runFiles(['late-attempt-to-fix.js'])

      assert.equal(exitCode, 0)
      const attempts = named('parent late subtest')
      assert.equal(attempts.length, 4)
      assert.equal(attempts.at(-1).meta['test.test_management.attempt_to_fix_passed'], 'true')
    })

    it('fails the run when a subtest of a new test is not fixed in any attempt', async () => {
      receiver.setSettings({
        known_tests_enabled: true,
        early_flake_detection: { enabled: true, slow_test_retries: { '5s': 3 }, faulty_session_threshold: 100 },
        test_management: { enabled: true, attempt_to_fix_retries: 1 },
      })
      const file = 'unfixed-subtest-of-new-test.js'
      const names = ['fails in attempt 1', 'fails in attempt 2']
      receiver.setKnownTests({ 'node-test': { [fixture(file)]: names.map(name => `${name} subtest`) } })
      manageTests(file, Object.fromEntries(names.map(name => [`${name} subtest`, { attempt_to_fix: true }])))
      const { exitCode, output, named } = await runFiles([file], { flags: ['--test-reporter=tap'] })

      assert.equal(exitCode, 1)
      for (const [index, name] of names.entries()) {
        assert.equal(named(name).length, index + 1)
        assert.equal(named(name).at(-1).meta['test.final_status'], 'fail')
        assert.equal(named(`${name} subtest`).at(-1).meta['test.final_status'], 'fail')
        assert.match(output, new RegExp(`^ *not ok \\d+ - ${name}$`, 'm'))
      }
    })

    it('fails the run without the remote setting', async () => {
      receiver.setSettings({ test_management: { enabled: false } })
      manageTests('management.js', { quarantined: { quarantined: true } })
      const { exitCode, named } = await runFiles(['management.js'])

      assert.equal(exitCode, 1)
      assert.equal(named('quarantined')[0].meta['test.test_management.is_quarantined'], undefined)
    })

    it('honors the annotations', async () => {
      receiver.setSettings({
        flaky_test_retries_enabled: true,
        flaky_test_retries_count: 2,
        test_management: { enabled: true },
      })
      manageTests('annotations.js', {
        'must fail': { quarantined: true },
        'no auto retry': { attempt_to_fix: true },
      })
      const { exitCode, named } = await runFiles(['annotations.js'])

      assert.equal(exitCode, 1)
      assert.equal(named('must fail').at(-1).meta['test.final_status'], 'fail')
      assert.equal(named('must fail').at(-1).meta['test.test_management.is_quarantined'], 'true')
      assert.equal(named('must fail').at(-1).meta['test.failure_suppression_reason'], undefined)
      assert.equal(named('no auto retry').length, 1)
      assert.equal(named('no auto retry')[0].meta['test.test_management.is_attempt_to_fix'], 'true')
    })
  })

  describe('test impact analysis', () => {
    const settings = { itr_enabled: true, code_coverage: true, tests_skipping: true }

    it('skips suites and reports the coverage of the others', async () => {
      receiver.setSettings(settings)
      receiver.setSuitesToSkip([
        { type: 'suite', attributes: { suite: fixture('never-passes.js') } },
        { type: 'suite', attributes: { suite: fixture('unskippable.js') } },
      ])
      const { exitCode, find, sessions, suites, tests } = await runFiles(
        ['never-passes.js', 'unskippable.js', 'passing.js', 'esm.mjs']
      )

      assert.equal(exitCode, 0)
      assertObjectContains(sessions[0], {
        meta: {
          'test.itr.tests_skipping.enabled': 'true',
          '_dd.ci.itr.tests_skipped': 'true',
          'test.itr.unskippable': 'true',
          'test.itr.forced_run': 'true',
        },
        metrics: { 'test.itr.tests_skipping.count': 1 },
      })
      const bySuite = Object.fromEntries(suites.map(suite => [suite.meta['test.suite'], suite]))
      for (const [suite, { meta, metrics }] of Object.entries(bySuite)) {
        assert.equal(meta['test.itr.tests_skipping.enabled'], 'true')
        assert.equal(metrics['test.itr.tests_skipping.count'], suite === fixture('never-passes.js') ? 1 : 0)
      }
      assertObjectContains(bySuite[fixture('never-passes.js')].meta, {
        'test.status': 'skip',
        'test.skipped_by_itr': 'true',
      })
      assertObjectContains(bySuite[fixture('unskippable.js')].meta, {
        'test.status': 'pass',
        'test.itr.unskippable': 'true',
        'test.itr.forced_run': 'true',
      })
      assert.ok(tests.every(({ meta }) => meta['test.suite'] !== fixture('never-passes.js')))

      const coverages = find('/api/v2/citestcov')
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content?.coverages ?? [])
        .map(({ files }) => files.map(({ filename }) => filename).sort())
      for (const name of ['passing.js', 'esm.mjs']) {
        const coverage = coverages.find(files => files.includes(fixture(name)))
        assert.deepEqual(coverage, [fixture('lib/sum.js'), fixture(name)].sort())
      }
    })

    describe('with attempts to fix', () => {
      beforeEach(() => {
        receiver.setSettings({
          ...settings,
          known_tests_enabled: true,
          test_management: { enabled: true, attempt_to_fix_retries: 2 },
        })
        receiver.setSuitesToSkip([{ type: 'suite', attributes: { suite: fixture('passing.js') } }])
        manageTests('passing.js', { adds: { attempt_to_fix: true } })
      })

      it('runs the suites that have them', async () => {
        receiver.setKnownTests({ 'node-test': { [fixture('passing.js')]: ['adds'] } })
        const { exitCode, sessions, suites, named } = await runFiles(['passing.js'])

        assert.equal(exitCode, 0)
        assert.deepEqual(tagValues(named('adds'), 'test.status'), ['pass', 'pass', 'pass'])
        assert.deepEqual(tagValues(named('adds'), 'test.retry_reason'), [
          undefined, 'attempt_to_fix', 'attempt_to_fix',
        ])
        assert.equal(named('adds').at(-1).meta['test.test_management.attempt_to_fix_passed'], 'true')
        assert.deepEqual(tagValues(suites, 'test.status'), ['pass'])
        // Only the suites that are marked as unskippable are forced to run.
        assert.deepEqual(tagValues(suites, 'test.itr.forced_run'), [undefined])
        assert.deepEqual(tagValues(sessions, '_dd.ci.itr.tests_skipped'), ['false'])
      })

      it('skips the suites that only have them for new tests', async () => {
        receiver.setKnownTests({ 'node-test': { [fixture('passing.js')]: ['another test'] } })
        const { suites, sessions, tests } = await runFiles(['passing.js'])

        assert.equal(tests.length, 0)
        assert.deepEqual(tagValues(suites, 'test.skipped_by_itr'), ['true'])
        assert.deepEqual(tagValues(sessions, 'test.status'), ['skip'])
        assert.deepEqual(tagValues(sessions, 'test.session.empty_reason'), [undefined])
      })
    })

    it('reports what ran before the tests take the coverage', async () => {
      receiver.setSettings({ ...settings, tests_skipping: false })
      const { find } = await runFiles(
        ['takes-coverage.js'],
        { env: { NODE_V8_COVERAGE: path.join(cwd, 'v8-coverage') } }
      )

      const files = find('/api/v2/citestcov')
        .flatMap(({ payload }) => payload)
        .flatMap(({ content }) => content?.coverages ?? [])
        .flatMap(({ files }) => files.map(({ filename }) => filename))
      assert.deepEqual(files.sort(), [fixture('lib/sum.js'), fixture('takes-coverage.js')])
    })

    it('does not skip suites when skipping is disabled', async () => {
      receiver.setSettings({ ...settings, tests_skipping: false })
      receiver.setSuitesToSkip([{ type: 'suite', attributes: { suite: fixture('passing.js') } }])
      const { named, sessions, suites } = await runFiles(['passing.js'])

      assert.equal(named('adds').length, 1)
      assert.equal(sessions[0].meta['test.itr.tests_skipping.enabled'], 'false')
      assert.equal(suites[0].meta['test.itr.tests_skipping.enabled'], 'false')
    })
  })

  describe('failed test replay', () => {
    const settings = { flaky_test_retries_enabled: true, flaky_test_retries_count: 3, di_enabled: true }

    it('captures the variables of the retried test', async () => {
      receiver.setSettings(settings)
      const { exitCode, find, named } = await runFiles(['replay.js'])

      assert.equal(exitCode, 0)
      const replayed = named('is replayed')
      assert.deepEqual(tagValues(replayed, 'error.debug_info_captured'), [undefined, 'true', undefined])
      const [log] = find('/api/v2/logs').flatMap(({ logMessage }) => logMessage)
      assert.match(replayed[1].meta['_dd.debug.error.0.file'], /ci-visibility\/node-test\/lib\/sum\.js$/)
      const [{ locals }] = Object.values(log.debugger.snapshot.captures.lines)
      assert.deepEqual(locals.local, { type: 'number', value: '2' })
    })

    it('does not follow tests that run at the same time', async () => {
      receiver.setSettings(settings)
      const { exitCode, find, named } = await runFiles(['replay-concurrent.js'])

      assert.equal(exitCode, 0)
      const captured = name => tagValues(named(name), 'error.debug_info_captured')
      assert.deepEqual(captured('concurrent first'), [undefined, undefined, undefined])
      assert.deepEqual(captured('concurrent second'), [undefined, undefined, undefined])
      assert.deepEqual(captured('afterwards'), [undefined, 'true', undefined])
      assert.equal(find('/api/v2/logs').flatMap(({ logMessage }) => logMessage).length, 1)
    })

    it('follows another test after one is cancelled', async () => {
      receiver.setSettings(settings)
      const { find, named } = await runFiles(['replay-cancelled.js'])

      assert.deepEqual(tagValues(named('cancelled fails'), 'error.debug_info_captured'), [undefined])
      assert.deepEqual(tagValues(named('afterwards'), 'error.debug_info_captured'), [undefined, 'true', undefined])
      assert.equal(find('/api/v2/logs').flatMap(({ logMessage }) => logMessage).length, 1)
    })

    it('can be disabled locally', async () => {
      receiver.setSettings(settings)
      const { find, named } = await runFiles(
        ['replay.js'],
        { env: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: 'false' } }
      )

      assert.equal(named('is replayed').length, 3)
      assert.equal(find('/api/v2/logs').length, 0)
    })
  })

  const lcovIt = NODE_MAJOR >= 22 ? it : it.skip
  const forceExitIt = NODE_MAJOR >= 24 ? it : it.skip

  for (const [name, { flags, test, file = 'passing.js' }] of Object.entries({
    'with --test': { flags: ['--test'], test: lcovIt },
    'without --test': { flags: [], test: lcovIt },
    'with --test and a forced exit': { flags: ['--test', '--test-force-exit'], test: forceExitIt },
    'without --test and a forced exit': { flags: ['--test-force-exit'], test: forceExitIt },
    'without isolation and a forced exit': {
      flags: ['--test', '--test-isolation=none', '--test-force-exit'],
      test: forceExitIt,
    },
    'without stack traces and a forced exit': {
      flags: ['--test-force-exit'],
      test: forceExitIt,
      file: 'no-stack-traces.js',
    },
  })) {
    test(`uploads coverage reports ${name}`, async () => {
      receiver.setSettings({ coverage_report_upload_enabled: true })
      fs.rmSync(path.join(cwd, 'coverage'), { recursive: true, force: true })
      fs.mkdirSync(path.join(cwd, 'coverage'))
      const { exitCode, find, sessions } = await run([
        ...flags,
        '--experimental-test-coverage',
        '--test-reporter=lcov',
        '--test-reporter-destination=coverage/lcov.info',
        fixture(file),
      ])

      assert.equal(exitCode, 0)
      assert.equal(find('/api/v2/cicovreprt').length, 1)
      assert.ok(sessions[0].metrics['test.code_coverage.lines_pct'] > 0)
    })
  }
})
