'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const workerThreads = require('node:worker_threads')

const RstestPlugin = require('../src')
const {
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
} = require('../../dd-trace/src/plugins/util/test')
const {
  instrumentGenerateCoverage,
  instrumentRunTests,
} = require('../../datadog-instrumentations/src/rstest-main')
const {
  coverageReportCh,
  createSourceMapCoverageResolver,
  getRstestCommand,
  getRstestTestName,
  globPatternToRegExp,
  isDebugEnabled,
  isRepositorySourceFile,
  isRstestWorkerEntry,
  itrSkippedSuitesCh,
  knownTestsCh,
  libraryConfigCh,
  mapRstestStatus,
  normalizeFilePath,
  normalizeRstestError,
  parseWorkerInvalidExecArgvError,
  realpath,
  sessionConfigCh,
  sessionFinishCh,
  sessionStartCh,
  skippableSuitesCh,
  stripDatadogBootstrapFromExecArgv,
  stripDatadogBootstrapFromNodeOptions,
  stripFlagsFromExecArgv,
  stripFlagsFromNodeOptions,
  testErrorCh,
  testFinishTimeCh,
  testManagementTestsCh,
  testPassCh,
  testSkipCh,
  testStartCh,
  testSuiteErrorCh,
  testSuiteFinishCh,
  testSuiteStartCh,
  toFilesystemPath,
} = require('../../datadog-instrumentations/src/rstest-util')

describe('datadog-plugin-rstest utilities', () => {
  describe('getRstestTestName', () => {
    it('returns the bare test name when there are no parent suites', () => {
      assert.strictEqual(getRstestTestName('adds numbers'), 'adds numbers')
      assert.strictEqual(getRstestTestName('adds numbers', []), 'adds numbers')
    })

    it('joins parent describe names with spaces', () => {
      assert.strictEqual(
        getRstestTestName('adds numbers', ['math', 'addition']),
        'math addition adds numbers'
      )
    })
  })

  describe('mapRstestStatus', () => {
    it('maps Rstest 0.x and 1.x statuses to Datadog statuses', () => {
      assert.strictEqual(mapRstestStatus('pass'), 'pass')
      assert.strictEqual(mapRstestStatus('passed'), 'pass')
      assert.strictEqual(mapRstestStatus('fail'), 'fail')
      assert.strictEqual(mapRstestStatus('failed'), 'fail')
      assert.strictEqual(mapRstestStatus('skip'), 'skip')
      assert.strictEqual(mapRstestStatus('skipped'), 'skip')
      assert.strictEqual(mapRstestStatus('todo'), 'skip')
      assert.strictEqual(mapRstestStatus(undefined), 'skip')
    })
  })

  describe('worker entrypoint and execArgv helpers', () => {
    it('matches only Rstest test worker entrypoints', () => {
      assert.strictEqual(isRstestWorkerEntry('/repo/node_modules/@rstest/core/dist/worker.js'), true)
      const workerUrl = pathToFileURL('/repo/node_modules/@rstest/core/dist/worker.mjs')
      assert.strictEqual(isRstestWorkerEntry(workerUrl.href), true)
      assert.strictEqual(isRstestWorkerEntry(workerUrl), true)
      assert.strictEqual(isRstestWorkerEntry('/repo/node_modules/@rstest/core/dist/globalSetupWorker.js'), false)
      assert.strictEqual(isRstestWorkerEntry('/repo/scripts/service.js'), false)
      assert.strictEqual(isRstestWorkerEntry(''), false)
      assert.strictEqual(isRstestWorkerEntry(undefined), false)
    })

    it('strips dd-trace preload flags from execArgv while preserving user flags', () => {
      const result = stripDatadogBootstrapFromExecArgv([
        '--experimental-vm-modules',
        '--import',
        'dd-trace/register.js',
        '-r',
        'dd-trace/ci/init',
        '--require=dd-trace/init',
        '--require=/other/preload.js',
      ])
      assert.deepStrictEqual(result, [
        '--experimental-vm-modules',
        '--require=/other/preload.js',
      ])
      const untouched = ['--experimental-vm-modules']
      assert.strictEqual(stripDatadogBootstrapFromExecArgv(untouched), untouched)
    })
  })

  describe('normalizeRstestError', () => {
    it('preserves Error instances', () => {
      const err = new TypeError('bad arg')
      assert.strictEqual(normalizeRstestError(err), err)
    })

    it('normalizes serialized error objects', () => {
      const normalized = normalizeRstestError({
        name: 'AssertionError',
        message: 'expected 1 to be 2',
        stack: 'AssertionError: expected 1 to be 2\n    at foo.test.ts:4:10',
      })
      assert.ok(normalized instanceof Error)
      assert.strictEqual(normalized.name, 'AssertionError')
      assert.strictEqual(normalized.message, 'expected 1 to be 2')
      assert.match(normalized.stack, /foo\.test\.ts:4:10/)
    })

    it('returns undefined for empty input', () => {
      assert.strictEqual(normalizeRstestError(undefined), undefined)
      assert.strictEqual(normalizeRstestError(null), undefined)
    })

    it('normalizes string, fullStack object, and primitive error values', () => {
      const fromString = normalizeRstestError('boom')
      assert.ok(fromString instanceof Error)
      assert.strictEqual(fromString.message, 'boom')
      assert.strictEqual(fromString.stack, '')

      const fromFullStack = normalizeRstestError({
        name: 'CustomError',
        fullStack: 'CustomError: details\n    at suite.test.ts:1:1',
      })
      assert.strictEqual(fromFullStack.name, 'CustomError')
      assert.strictEqual(fromFullStack.message, 'Test failed')
      assert.match(fromFullStack.stack, /suite\.test\.ts:1:1/)

      const fromStackOnly = normalizeRstestError({ stack: 'first line\nsecond line' })
      assert.strictEqual(fromStackOnly.message, 'first line')

      const fromMessageOnly = normalizeRstestError({ message: 'plain failure' })
      assert.strictEqual(fromMessageOnly.stack, 'Error: plain failure')

      const fromNumber = normalizeRstestError(42)
      assert.strictEqual(fromNumber.message, '42')
    })
  })

  describe('stripDatadogBootstrapFromNodeOptions', () => {
    it('strips dd-trace preload flags while preserving user flags', () => {
      const result = stripDatadogBootstrapFromNodeOptions(
        '--max-old-space-size=4096 --import dd-trace/register.js -r dd-trace/ci/init --enable-source-maps'
      )
      assert.strictEqual(result, '--max-old-space-size=4096 --enable-source-maps')
    })

    it('strips equals-delimited dd-trace flags', () => {
      const result = stripDatadogBootstrapFromNodeOptions(
        '--require=dd-trace/ci/init --import=dd-trace/register.js --trace-warnings'
      )
      assert.strictEqual(result, '--trace-warnings')
    })

    it('leaves NODE_OPTIONS unchanged when no dd-trace bootstrap is present', () => {
      const input = '--max-old-space-size=2048 --enable-source-maps'
      assert.strictEqual(stripDatadogBootstrapFromNodeOptions(input), input)
      assert.strictEqual(stripDatadogBootstrapFromNodeOptions('   '), '   ')
      assert.strictEqual(stripDatadogBootstrapFromNodeOptions(undefined), undefined)
    })

    it('strips absolute and file URL dd-trace bootstraps while preserving quoted non-dd flags', () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..')
      const registerPath = path.join(repoRoot, 'register.js')
      const registerUrl = pathToFileURL(registerPath).href
      const input = [
        `--require "${registerPath}"`,
        `--import=${registerUrl}`,
        '-r /other/preload.js',
        '--title="my \\"app\\" test"',
      ].join(' ')
      const result = stripDatadogBootstrapFromNodeOptions(input)
      assert.strictEqual(result, '-r /other/preload.js "--title=my \\"app\\" test"')
    })
  })

  describe('path and environment helpers', () => {
    it('converts file URLs and handles invalid inputs in toFilesystemPath', () => {
      const absPath = path.resolve(__dirname, 'rstest.spec.js')
      assert.strictEqual(toFilesystemPath(pathToFileURL(absPath).href), absPath)
      assert.strictEqual(toFilesystemPath(absPath), absPath)
      assert.strictEqual(toFilesystemPath('file://not-a-valid-host/path'), '')
      assert.strictEqual(toFilesystemPath(''), '')
    })

    it('falls back to original path when realpath fails and normalizes separators', () => {
      const missing = '/nonexistent-path-for-rstest-util-test/file.js'
      assert.strictEqual(realpath(missing), missing)
      assert.strictEqual(normalizeFilePath('a/b/../c.js'), 'a/c.js')
      assert.strictEqual(typeof getRstestCommand(), 'string')
      assert.strictEqual(typeof isDebugEnabled(), 'boolean')
    })
  })

  describe('createSourceMapCoverageResolver', () => {
    it('maps executed offsets in bundled Rstest chunks back to repository source files', () => {
      const repoRoot = '/repo'
      const distPath = '/repo/node_modules/.rstest-temp/math.test.mjs'
      const resolver = createSourceMapCoverageResolver(repoRoot)

      // Generated line 0 -> src/math.ts, generated line 1 -> src/other.ts
      const code = 'export const a = 1;\nexport const b = 2;\n'
      const sourceMap = JSON.stringify({
        version: 3,
        sources: ['../../src/math.ts', '../../src/other.ts'],
        names: [],
        mappings: 'AAAA;ACAA',
      })

      resolver.registerAsset(distPath, code, sourceMap)

      const resolved = resolver.resolveCoverageEntries([
        { url: pathToFileURL(distPath).href, offsets: [0] },
      ])
      assert.deepStrictEqual(resolved, [path.resolve(repoRoot, 'src/math.ts')])

      resolver.registerEntryAssets('/repo/test/math.test.ts', [distPath])
      assert.deepStrictEqual(
        resolver.getStaticEntryFiles('/repo/test/math.test.ts').sort(),
        [path.resolve(repoRoot, 'src/math.ts'), path.resolve(repoRoot, 'src/other.ts')].sort()
      )
    })

    it('handles inline source maps, webpack/file URLs, direct repo files, and malformed maps', () => {
      const repoRoot = '/repo'
      const distPath = '/repo/.rstest-temp/inline.test.mjs'
      const resolver = createSourceMapCoverageResolver(repoRoot)
      const rawMap = JSON.stringify({
        version: 3,
        sources: ['webpack:///../src/inline.ts?query=1', pathToFileURL('/repo/src/direct.ts').href],
        names: [],
        mappings: 'AAAA;ACAA',
      })
      const encodedMap = Buffer.from(rawMap).toString('base64')
      const inlineCode = `const x = 1;\nconst y = 2;\n//# sourceMappingURL=data:application/json;base64,${encodedMap}\n`
      resolver.registerAsset(distPath, inlineCode, null)
      resolver.registerAsset('/repo/.rstest-temp/broken.mjs', 'const z = 3;', '{invalid-json')

      const resolved = resolver.resolveCoverageEntries([
        { url: pathToFileURL(distPath).href, offsets: [0, 14, -1] },
        { url: pathToFileURL('/repo/.rstest-temp/broken.mjs').href, offsets: [0] },
        { url: pathToFileURL('/repo/src/unbundled.ts').href, offsets: [0] },
        { url: 'file://invalid-url', offsets: [0] },
      ])
      assert.deepStrictEqual(
        resolved.sort(),
        [
          path.resolve(repoRoot, 'src/direct.ts'),
          path.resolve(repoRoot, 'src/inline.ts'),
          path.resolve(repoRoot, 'src/unbundled.ts'),
        ].sort()
      )
      assert.deepStrictEqual(resolver.resolveCoverageEntries([]), [])
      assert.deepStrictEqual(resolver.getStaticEntryFiles(''), [])
    })

    it('applies sourceRoot in both static and V8 coverage resolution', () => {
      const repoRoot = '/repo'
      const distPath = '/repo/dist/test.js'
      const resolver = createSourceMapCoverageResolver(repoRoot)
      const code = 'export const a = 1;\nexport const b = 2;\n'
      const sourceMap = JSON.stringify({
        version: 3,
        sourceRoot: '../src',
        sources: ['math.ts', pathToFileURL('/repo/lib/abs.ts').href],
        names: [],
        mappings: 'AAAA;ACAA',
      })

      resolver.registerAsset(distPath, code, sourceMap)
      const resolved = resolver.resolveCoverageEntries([
        { url: pathToFileURL(distPath).href, offsets: [0, 20] },
      ])
      assert.deepStrictEqual(
        resolved.sort(),
        [path.resolve(repoRoot, 'lib/abs.ts'), path.resolve(repoRoot, 'src/math.ts')].sort()
      )

      resolver.registerEntryAssets('/repo/test/math.test.ts', [distPath])
      assert.deepStrictEqual(
        resolver.getStaticEntryFiles('/repo/test/math.test.ts').sort(),
        [path.resolve(repoRoot, 'lib/abs.ts'), path.resolve(repoRoot, 'src/math.ts')].sort()
      )
    })

    it('excludes node_modules, .rstest-temp, .rstest-virtual, and explicitly excluded paths', () => {
      const repoRoot = '/repo'
      const excluded = new Set(['/repo/ci/rstest-setup.mjs'])
      assert.strictEqual(isRepositorySourceFile('/repo/src/a.ts', repoRoot, excluded), true)
      assert.strictEqual(isRepositorySourceFile('/repo/node_modules/foo/index.js', repoRoot, excluded), false)
      assert.strictEqual(isRepositorySourceFile('/repo/.rstest-temp/a.mjs', repoRoot, excluded), false)
      assert.strictEqual(isRepositorySourceFile('/repo/.rstest-virtual/setup.mjs', repoRoot, excluded), false)
      assert.strictEqual(isRepositorySourceFile('/repo/ci/rstest-setup.mjs', repoRoot, excluded), false)
      assert.strictEqual(isRepositorySourceFile('/outside/a.ts', repoRoot, excluded), false)
    })
  })

  describe('globPatternToRegExp', () => {
    it('matches Rstest default include glob across js/ts/mjs/cjs/tsx/jsx test files', () => {
      const re = globPatternToRegExp('**/*.{test,spec}.?(c|m)[jt]s?(x)')
      assert.strictEqual(re.test('foo.test.js'), true)
      assert.strictEqual(re.test('src/bar.spec.mjs'), true)
      assert.strictEqual(re.test('packages/ui/Button.test.tsx'), true)
      assert.strictEqual(re.test('lib/util.spec.cts'), true)
      assert.strictEqual(re.test('lib/util.test.jsx'), true)
      assert.strictEqual(re.test('src/helper.js'), false)
      assert.strictEqual(re.test('src/test.txt'), false)
    })

    it('treats single-value braces and escaped glob metacharacters literally', () => {
      const singleBrace = globPatternToRegExp('*.{ts}')
      assert.strictEqual(singleBrace.test('foo.ts'), false)
      assert.strictEqual(singleBrace.test('foo.{ts}'), true)

      const escapedBracket = globPatternToRegExp(String.raw`routes/\[id\].test.ts`)
      assert.strictEqual(escapedBracket.test('routes/[id].test.ts'), true)
      assert.strictEqual(escapedBracket.test('routes/i.test.ts'), false)
    })

    it('supports extglobs, negated classes, wildcards, and unclosed brackets/braces', () => {
      const extglob = globPatternToRegExp('./src/+([!0-9])*(@(test|spec)).?')
      assert.strictEqual(extglob.test('src/abtest.t'), true)
      assert.strictEqual(extglob.test('src/1test.t'), false)

      const trailingGlobstar = globPatternToRegExp('packages/**')
      assert.strictEqual(trailingGlobstar.test('packages/a/b/c.ts'), true)

      const unclosed = globPatternToRegExp('dir/[a/{b.test.ts')
      assert.strictEqual(unclosed.test('dir/[a/{b.test.ts'), true)
    })
  })

  describe('RstestPlugin#getLibraryCapabilitiesTags', () => {
    it('advertises supported Test Optimization capabilities for Node runs', () => {
      const caps = RstestPlugin.prototype.getLibraryCapabilitiesTags.call({ constructor: RstestPlugin }, '1.0.0', {})
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_AUTO_TEST_RETRIES], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_IMPACTED_TESTS], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], '1')
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], '5')
      assert.strictEqual(caps[DD_CAPABILITIES_FAILED_TEST_REPLAY], undefined)
    })

    it('omits worker-enforced capabilities for browser-only runs', () => {
      const caps = RstestPlugin.prototype.getLibraryCapabilitiesTags.call(
        { constructor: RstestPlugin },
        '1.0.0',
        { disableTestImpactAnalysis: true, isBrowserOnlyRun: true }
      )
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_AUTO_TEST_RETRIES], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_FAILED_TEST_REPLAY], undefined)
      assert.strictEqual(caps[DD_CAPABILITIES_IMPACTED_TESTS], '1')
    })
  })

  describe('instrumentRunTests reporter and lifecycle behavior', () => {
    function setupMockChannels (opts = {}) {
      const recorded = {
        suites: [],
        suiteFinishes: [],
        tests: [],
        sessions: [],
        coverageUploads: [],
      }
      const unsubs = []
      const sub = (ch, fn) => {
        ch.subscribe(fn)
        unsubs.push(() => ch.unsubscribe(fn))
      }

      sub(sessionStartCh, () => {})
      sub(libraryConfigCh, ({ onDone }) => onDone({
        libraryConfig: {
          isEarlyFlakeDetectionEnabled: Boolean(opts.isEarlyFlakeDetectionEnabled),
          earlyFlakeDetectionFaultyThreshold: opts.earlyFlakeDetectionFaultyThreshold,
          isTestManagementEnabled: Boolean(opts.isTestManagementEnabled),
          attemptToFixRetries: opts.attemptToFixRetries,
          isCoverageReportUploadEnabled: Boolean(opts.isCoverageReportUploadEnabled),
          isItrEnabled: Boolean(opts.isCodeCoverageEnabled || opts.isSuitesSkippingEnabled),
          isCodeCoverageEnabled: Boolean(opts.isCodeCoverageEnabled),
          isSuitesSkippingEnabled: Boolean(opts.isSuitesSkippingEnabled),
        },
        repositoryRoot: opts.repositoryRoot || '/repo',
      }))
      sub(skippableSuitesCh, ({ onDone }) => onDone({
        skippableSuites: opts.skippableSuites || [],
        itrCorrelationId: opts.itrCorrelationId,
      }))
      sub(itrSkippedSuitesCh, (payload) => {
        recorded.itrSkippedSuites = (recorded.itrSkippedSuites || []).concat(payload.skippedSuites || [])
      })
      sub(knownTestsCh, ({ onDone }) => onDone({
        knownTests: opts.knownTests || {},
      }))
      sub(sessionConfigCh, ({ onDone }) => onDone({
        testSessionId: '1',
        testModuleId: '2',
        repositoryRoot: opts.repositoryRoot || '/repo',
      }))
      sub(testManagementTestsCh, ({ onDone }) => onDone({
        testManagementTests: opts.testManagementTests || {},
      }))
      sub(testSuiteStartCh, (ctx) => {
        const entry = { ctx: { ...ctx }, status: null }
        recorded.suites.push(entry)
        ctx.currentStore = { testSuiteSpan: entry }
      })
      sub(testSuiteFinishCh, ({ testSuiteSpan, status, coverageFiles }) => {
        if (testSuiteSpan) testSuiteSpan.status = status
        recorded.suiteFinishes.push({ testSuiteSpan, status, coverageFiles })
      })
      sub(testStartCh, (ctx) => {
        const entry = { ctx: { ...ctx }, outcome: null, finalStatus: null, error: null }
        recorded.tests.push(entry)
        ctx.currentStore = { span: entry }
      })
      sub(testPassCh, ({ span, attemptToFixPassed, finalStatus }) => {
        if (span) {
          span.outcome = 'pass'
          span.attemptToFixPassed = attemptToFixPassed
          span.finalStatus = finalStatus
        }
      })
      sub(testSkipCh, ({ span, finalStatus }) => {
        if (span) {
          span.outcome = 'skip'
          span.finalStatus = finalStatus
        }
      })
      sub(testErrorCh, ({
        span,
        error,
        attemptToFixPassed,
        failureSuppressionReason,
        finalStatus,
        hasFailedAllRetries,
      }) => {
        if (span) {
          span.outcome = 'fail'
          span.error = error
          span.attemptToFixPassed = attemptToFixPassed
          span.failureSuppressionReason = failureSuppressionReason
          span.finalStatus = finalStatus
          span.hasFailedAllRetries = hasFailedAllRetries
        }
      })
      sub(coverageReportCh, ({ rootDir, generatedFiles, onDone }) => {
        recorded.coverageUploads.push({ rootDir, generatedFiles })
        onDone()
      })
      sub(sessionFinishCh, (payload) => {
        recorded.sessions.push(payload)
        payload.onDone()
      })

      return {
        recorded,
        cleanup () {
          for (const unsub of unsubs) unsub()
        },
      }
    }

    it('normalizes Rstest 1.0 statuses and resolves multi-browser project labels in mixed runs', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'web/app.test.ts': {
              'browser failure': { properties: { quarantined: true } },
            },
          },
        },
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'web (firefox)',
              testPath: '/repo/web/app.test.ts',
              status: 'failed',
              duration: 25,
              results: [
                {
                  name: 'browser pass',
                  testPath: '/repo/web/app.test.ts',
                  status: 'passed',
                  duration: 10,
                },
                {
                  name: 'browser failure',
                  testPath: '/repo/web/app.test.ts',
                  status: 'failed',
                  duration: 15,
                  errors: [{ message: 'real browser fail' }],
                },
                {
                  name: 'browser skip',
                  testPath: '/repo/web/app.test.ts',
                  status: 'skipped',
                  duration: 0,
                },
              ],
            })
            reporter.onTestFileResult({
              project: 'web (mobile)',
              testPath: '/repo/web/mobile.test.ts',
              status: 'passed',
              duration: 12,
              results: [
                {
                  name: 'mobile pass',
                  testPath: '/repo/web/mobile.test.ts',
                  status: 'passed',
                  duration: 12,
                },
              ],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)

        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [
            { name: 'node-unit', rootPath: '/repo', normalizedConfig: {} },
            {
              name: 'web',
              rootPath: '/repo',
              normalizedConfig: {
                browser: {
                  enabled: true,
                  provider: 'playwright',
                  instances: [
                    { browserName: 'chromium' },
                    { browserName: 'firefox' },
                    { name: 'mobile', browserName: 'webkit' },
                  ],
                },
              },
            },
          ],
        })

        assert.strictEqual(harness.recorded.suites.length, 2)
        assert.strictEqual(harness.recorded.suites[0].ctx.isBrowserMode, true)
        assert.strictEqual(harness.recorded.suites[0].ctx.browserName, 'firefox')
        assert.strictEqual(harness.recorded.suites[0].ctx.browserProjectName, 'web (firefox)')
        assert.strictEqual(harness.recorded.suites[0].status, 'fail')

        assert.strictEqual(harness.recorded.suites[1].ctx.isBrowserMode, true)
        assert.strictEqual(harness.recorded.suites[1].ctx.browserName, 'webkit')
        assert.strictEqual(harness.recorded.suites[1].ctx.browserProjectName, 'web (mobile)')
        assert.strictEqual(harness.recorded.suites[1].status, 'pass')

        const byName = new Map(harness.recorded.tests.map(t => [t.ctx.testName, t]))
        assert.strictEqual(byName.get('browser pass').outcome, 'pass')
        assert.strictEqual(byName.get('browser pass').finalStatus, 'pass')
        // Browser project must not apply Node-only Test Management quarantine.
        assert.strictEqual(byName.get('browser failure').outcome, 'fail')
        assert.strictEqual(byName.get('browser failure').finalStatus, 'fail')
        assert.strictEqual(byName.get('browser failure').ctx.isQuarantined, false)
        assert.strictEqual(byName.get('browser skip').outcome, 'skip')
      } finally {
        harness.cleanup()
      }
    })

    it('keeps reporting active across watch cycles and defers session finalization until close', async () => {
      const harness = setupMockChannels()
      try {
        let reporterRef
        const exportsObj = {
          async runTests (context) {
            reporterRef = context.reporters.at(-1)
            await reporterRef.onTestRunStart?.()
            reporterRef.onTestFileStart({ project: 'rstest', testPath: '/repo/a.test.ts' })
            reporterRef.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/a.test.ts',
              status: 'failed',
              duration: 5,
              results: [{ name: 't1', testPath: '/repo/a.test.ts', status: 'failed', errors: [{ message: 'fail 1' }] }],
            })
            await reporterRef.onTestRunEnd({ results: [], unhandledErrors: [] })

            context.closeWatchSession = async () => {
              await reporterRef.onExit()
            }
          },
        }
        instrumentRunTests(exportsObj)

        const context = {
          command: 'watch',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        }
        await exportsObj.runTests(context)

        // Session must remain open after watch startup returns, with worker config still on disk.
        assert.strictEqual(harness.recorded.sessions.length, 0)
        assert.ok(fs.existsSync(context.workerEnv.DD_RSTEST_CONFIG_FILE))

        // Cycle 2 reruns the exact same project + testPath and must NOT be discarded.
        await reporterRef.onTestRunStart?.()
        const configFileDuringCycle2 = fs.existsSync(context.workerEnv.DD_RSTEST_CONFIG_FILE)
        reporterRef.onTestFileStart({ project: 'rstest', testPath: '/repo/a.test.ts' })
        reporterRef.onTestFileResult({
          project: 'rstest',
          testPath: '/repo/a.test.ts',
          status: 'passed',
          duration: 4,
          results: [{ name: 't1', testPath: '/repo/a.test.ts', status: 'passed' }],
        })
        await reporterRef.onTestRunEnd({ results: [], unhandledErrors: [] })

        assert.strictEqual(configFileDuringCycle2, true)
        assert.strictEqual(harness.recorded.suites.length, 2)
        assert.strictEqual(harness.recorded.suites[0].status, 'fail')
        assert.strictEqual(harness.recorded.suites[1].status, 'pass')
        assert.strictEqual(harness.recorded.tests.length, 2)
        assert.strictEqual(harness.recorded.sessions.length, 0)

        await context.closeWatchSession()
        assert.strictEqual(harness.recorded.sessions.length, 1)
        assert.strictEqual(harness.recorded.sessions[0].status, 'pass')
        assert.strictEqual(fs.existsSync(context.workerEnv.DD_RSTEST_CONFIG_FILE), false)
      } finally {
        harness.cleanup()
      }
    })

    it('reconciles coverage upload only for reports written during the active run', async () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-cov-unit-'))
      const covDir = path.join(tempRoot, 'coverage')
      fs.mkdirSync(covDir, { recursive: true })
      const staleFile = path.join(covDir, 'cobertura-coverage.xml')
      const freshFile = path.join(covDir, 'lcov.info')
      fs.writeFileSync(staleFile, '<coverage/>')

      const harness = setupMockChannels({
        isCoverageReportUploadEnabled: true,
        repositoryRoot: tempRoot,
      })
      try {
        const genExports = {
          async generateCoverage (_context, _map, provider) {
            await provider.generateReports()
          },
        }
        instrumentGenerateCoverage(genExports)

        const runExports = {
          async runTests (context) {
            if (context._writeFreshCoverage) {
              await genExports.generateCoverage(
                context,
                { getCoverageSummary: () => ({ lines: { pct: 88.5 } }) },
                {
                  async generateReports () {
                    fs.writeFileSync(freshFile, 'TN:\nSF:src/a.js\nend_of_record\n')
                  },
                }
              )
            }
          },
        }
        instrumentRunTests(runExports)

        // Run 1: generateCoverage NOT called (e.g. reportOnFailure: false on failed run) -> 0 uploads.
        await runExports.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: tempRoot,
          reporters: [],
          normalizedConfig: { coverage: { enabled: true, clean: false, reportOnFailure: false } },
          projects: [{ name: 'rstest', rootPath: tempRoot, normalizedConfig: {} }],
          _writeFreshCoverage: false,
        })
        assert.strictEqual(harness.recorded.coverageUploads.length, 0)

        // Run 2: generateCoverage writes fresh lcov.info -> only fresh lcov.info uploaded, not stale XML.
        await runExports.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: tempRoot,
          reporters: [],
          normalizedConfig: { coverage: { enabled: true, clean: false } },
          projects: [{ name: 'rstest', rootPath: tempRoot, normalizedConfig: {} }],
          _writeFreshCoverage: true,
        })
        assert.strictEqual(harness.recorded.coverageUploads.length, 1)
        assert.deepStrictEqual(harness.recorded.coverageUploads[0].generatedFiles, [fs.realpathSync(freshFile)])
      } finally {
        harness.cleanup()
        fs.rmSync(tempRoot, { recursive: true, force: true })
      }
    })

    it('matches fresh coverage reports through symlinked reportsDirectory ancestors', async () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-cov-sym-'))
      const realWorkspace = path.join(tempRoot, 'real-ws')
      const linkWorkspace = path.join(tempRoot, 'link-ws')
      const realCovDir = path.join(realWorkspace, 'coverage')
      fs.mkdirSync(realCovDir, { recursive: true })
      fs.symlinkSync(realWorkspace, linkWorkspace, 'dir')
      const freshFile = path.join(realCovDir, 'lcov.info')

      const harness = setupMockChannels({
        isCoverageReportUploadEnabled: true,
        repositoryRoot: realWorkspace,
      })
      try {
        const genExports = {
          async generateCoverage (_context, _map, provider) {
            await provider.generateReports()
          },
        }
        instrumentGenerateCoverage(genExports)

        const runExports = {
          async runTests (context) {
            await genExports.generateCoverage(
              context,
              { getCoverageSummary: () => ({ lines: { pct: 91 } }) },
              {
                async generateReports () {
                  fs.writeFileSync(freshFile, 'TN:\nSF:src/a.js\nend_of_record\n')
                },
              }
            )
          },
        }
        instrumentRunTests(runExports)

        await runExports.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: linkWorkspace,
          reporters: [],
          normalizedConfig: { coverage: { enabled: true, clean: false } },
          projects: [{ name: 'rstest', rootPath: linkWorkspace, normalizedConfig: {} }],
        })
        assert.strictEqual(harness.recorded.coverageUploads.length, 1)
        assert.deepStrictEqual(harness.recorded.coverageUploads[0].generatedFiles, [fs.realpathSync(freshFile)])
      } finally {
        harness.cleanup()
        fs.rmSync(tempRoot, { recursive: true, force: true })
      }
    })

    it('reconciles native retryErrors with and without worker records without duplicates', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            const now = Date.now()
            reporter.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/retry.test.ts',
              status: 'passed',
              duration: 20,
              results: [
                {
                  name: 'setup failed then body passed (worker has only body)',
                  testPath: '/repo/retry.test.ts',
                  status: 'passed',
                  retryCount: 1,
                  retryErrors: [{ message: 'beforeEach setup failed', retryCount: 0 }],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: now,
                        finishTime: now + 5,
                        status: 'pass',
                        retryIndex: 0,
                        runnerRetryCount: 1,
                      },
                    ],
                  },
                },
                {
                  name: 'fallback retryErrors without worker records',
                  testPath: '/repo/retry.test.ts',
                  status: 'passed',
                  duration: 15,
                  retryCount: 1,
                  retryErrors: [{ message: 'fallback setup failed', retryCount: 0 }],
                },
              ],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        const withWorker = harness.recorded.tests.filter(
          t => t.ctx.testName === 'setup failed then body passed (worker has only body)'
        )
        assert.strictEqual(withWorker.length, 2)
        assert.strictEqual(withWorker[0].outcome, 'fail')
        assert.strictEqual(withWorker[0].ctx.isRetry, false)
        assert.strictEqual(withWorker[0].error.message, 'beforeEach setup failed')
        assert.strictEqual(withWorker[1].outcome, 'pass')
        assert.strictEqual(withWorker[1].ctx.isRetry, true)
        assert.strictEqual(withWorker[1].finalStatus, 'pass')

        const fallback = harness.recorded.tests.filter(
          t => t.ctx.testName === 'fallback retryErrors without worker records'
        )
        assert.strictEqual(fallback.length, 2)
        assert.strictEqual(fallback[0].outcome, 'fail')
        assert.strictEqual(fallback[0].ctx.isRetry, false)
        assert.strictEqual(fallback[1].outcome, 'pass')
        assert.strictEqual(fallback[1].ctx.isRetry, true)
        assert.strictEqual(fallback[1].finalStatus, 'pass')
      } finally {
        harness.cleanup()
      }
    })

    const makeExitCode = () => {
      let current = 0
      return {
        get current () { return current },
        raise (code) { if (code > current) current = code },
        reset () { current = 0 },
      }
    }

    it('resets exitCode only when every failure is quarantined and preserves unrelated runner errors', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'q.test.ts': {
              'quarantined hook fail': { properties: { quarantined: true } },
            },
          },
        },
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            const fileResult = {
              project: 'rstest',
              testPath: '/repo/q.test.ts',
              status: 'failed',
              duration: 5,
              results: [
                {
                  name: 'quarantined hook fail',
                  testPath: '/repo/q.test.ts',
                  status: 'failed',
                  errors: [{ message: 'hook threw' }],
                },
              ],
            }
            reporter.onTestFileResult(fileResult)
            context.exitCode.raise(1)
            await reporter.onTestRunEnd({
              results: [fileResult],
              unhandledErrors: context._unhandledErrors || [],
            })
          },
        }
        instrumentRunTests(exportsObj)

        // Only quarantined test failed -> exitCode reset to 0 and session status is pass.
        const exitCode1 = makeExitCode()
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCode1,
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCode1.current, 0)
        assert.strictEqual(harness.recorded.sessions.at(-1).status, 'skip')

        // Unhandled runner error present -> exitCode stays 1 and session status is fail.
        const exitCode2 = makeExitCode()
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCode2,
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
          _unhandledErrors: [{ message: 'worker crashed' }],
        })
        assert.strictEqual(exitCode2.current, 1)
        assert.strictEqual(harness.recorded.sessions.at(-1).status, 'fail')
      } finally {
        harness.cleanup()
      }
    })

    it('tracks coverage threshold failures independently of exitCode increases', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'q-cov.test.ts': {
              'quarantined test': { properties: { quarantined: true } },
            },
          },
        },
      })
      try {
        const genExports = {
          async generateCoverage (context, _map, provider) {
            await provider.generateReports()
            // Coverage threshold failure calls raise(1) when exitCode is already 1.
            context.exitCode.raise(1)
          },
        }
        instrumentGenerateCoverage(genExports)

        const runExports = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            const fileResult = {
              project: 'rstest',
              testPath: '/repo/q-cov.test.ts',
              status: 'failed',
              duration: 5,
              results: [
                {
                  name: 'quarantined test',
                  testPath: '/repo/q-cov.test.ts',
                  status: 'failed',
                  errors: [{ message: 'onTestFinished failed' }],
                },
              ],
            }
            reporter.onTestFileResult(fileResult)
            context.exitCode.raise(1)
            await genExports.generateCoverage(
              context,
              { getCoverageSummary: () => ({ lines: { pct: 40 } }) },
              { async generateReports () {} }
            )
            await reporter.onTestRunEnd({ results: [fileResult], unhandledErrors: [] })
          },
        }
        instrumentRunTests(runExports)

        const exitCode = makeExitCode()
        await runExports.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode,
          normalizedConfig: { coverage: { enabled: true } },
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCode.current, 1)
        assert.strictEqual(harness.recorded.sessions.at(-1).status, 'fail')
      } finally {
        harness.cleanup()
      }
    })

    it('reconciles passing attempts with retryErrors and isolates retries per native repeat', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            const now = Date.now()
            reporter.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/reconcile-repeats.test.ts',
              status: 'passed',
              duration: 25,
              results: [
                {
                  name: 'onTestFinished failed on retry 0 then passed on retry 1',
                  testPath: '/repo/reconcile-repeats.test.ts',
                  status: 'passed',
                  retryCount: 1,
                  retryErrors: [{ message: 'onTestFinished boom', retryCount: 0 }],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      { startTime: now, finishTime: now + 5, status: 'pass', retryIndex: 0, runnerRetryCount: 0 },
                      { startTime: now + 6, finishTime: now + 10, status: 'pass', retryIndex: 1, runnerRetryCount: 1 },
                    ],
                  },
                },
                {
                  name: 'repeat 0 passes then repeat 1 fixture fails at retry 0 and passes at retry 1',
                  testPath: '/repo/reconcile-repeats.test.ts',
                  status: 'passed',
                  retryCount: 1,
                  retryErrors: [{ message: 'repeat 1 fixture boom', retryCount: 0 }],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: now,
                        finishTime: now + 5,
                        status: 'pass',
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        repeatIndex: 0,
                      },
                      {
                        startTime: now + 10,
                        finishTime: now + 15,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                    ],
                  },
                },
                {
                  name: 'repeat 0 passes cleanly then repeat 1 fails all retries in fixture setup',
                  testPath: '/repo/reconcile-repeats.test.ts',
                  status: 'failed',
                  retryCount: 1,
                  errors: [
                    { message: 'repeat 1 retry 0 fixture boom', retryCount: 0 },
                    { message: 'repeat 1 retry 1 fixture boom', retryCount: 1 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: now,
                        finishTime: now + 5,
                        status: 'pass',
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        repeatIndex: 0,
                        hasOnTestFailedHook: true,
                      },
                    ],
                  },
                },
              ],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        const postHook = harness.recorded.tests.filter(
          t => t.ctx.testName === 'onTestFinished failed on retry 0 then passed on retry 1'
        )
        assert.strictEqual(postHook.length, 2)
        assert.strictEqual(postHook[0].outcome, 'fail')
        assert.strictEqual(postHook[0].error.message, 'onTestFinished boom')
        assert.strictEqual(postHook[1].outcome, 'pass')
        assert.strictEqual(postHook[1].ctx.isRetry, true)

        const repeated = harness.recorded.tests.filter(
          t => t.ctx.testName === 'repeat 0 passes then repeat 1 fixture fails at retry 0 and passes at retry 1'
        )
        assert.strictEqual(repeated.length, 3)
        assert.strictEqual(repeated[0].outcome, 'pass')
        assert.strictEqual(repeated[1].outcome, 'fail')
        assert.strictEqual(repeated[1].error.message, 'repeat 1 fixture boom')
        assert.strictEqual(repeated[2].outcome, 'pass')

        const failedLaterRepeat = harness.recorded.tests.filter(
          t => t.ctx.testName === 'repeat 0 passes cleanly then repeat 1 fails all retries in fixture setup'
        )
        assert.strictEqual(failedLaterRepeat.length, 3)
        assert.strictEqual(failedLaterRepeat[0].outcome, 'pass')
        assert.strictEqual(failedLaterRepeat[1].outcome, 'fail')
        assert.strictEqual(failedLaterRepeat[1].error.message, 'repeat 1 retry 0 fixture boom')
        assert.strictEqual(failedLaterRepeat[2].outcome, 'fail')
        assert.strictEqual(failedLaterRepeat[2].error.message, 'repeat 1 retry 1 fixture boom')
        assert.strictEqual(failedLaterRepeat[2].finalStatus, 'fail')
      } finally {
        harness.cleanup()
      }
    })

    it('preserves failure exit on quarantine bail only with unrun tests and keeps host exitCode', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'q-bail.test.ts': {
              'quarantined test': { properties: { quarantined: true } },
            },
          },
        },
      })
      const savedExitCode = process.exitCode
      try {
        const makeExports = ({ readyTests, extraResults = [] }) => {
          const exportsObj = {
            async runTests (context) {
              const reporter = context.reporters.at(-1)
              const fileResult = {
                project: 'rstest',
                testPath: '/repo/q-bail.test.ts',
                status: 'failed',
                duration: 5,
                results: [
                  {
                    testId: 't1',
                    name: 'quarantined test',
                    testPath: '/repo/q-bail.test.ts',
                    status: 'failed',
                    errors: [{ message: 'hook threw' }],
                  },
                ],
              }
              if (readyTests) {
                reporter.onTestFileReady({
                  project: 'rstest',
                  testPath: '/repo/q-bail.test.ts',
                  tests: readyTests,
                })
              }
              reporter.onTestFileResult(fileResult)
              context.exitCode.raise(1)
              await reporter.onTestRunEnd({ results: [fileResult, ...extraResults], unhandledErrors: [] })
            },
          }
          instrumentRunTests(exportsObj)
          return exportsObj
        }

        // Case 1: Bail reached AND a second runnable test case was left unrun -> keep exitCode at 1.
        const exitCodeBailUnrunCase = makeExitCode()
        await makeExports({
          readyTests: [
            { type: 'case', testId: 't1', name: 'quarantined test', runMode: 'run' },
            { type: 'case', testId: 't2', name: 'unrun test', runMode: 'run' },
          ],
        }).runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCodeBailUnrunCase,
          stateManager: { getCountOfFailedTests: () => 1, testFiles: ['/repo/q-bail.test.ts'] },
          normalizedConfig: { bail: 1 },
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCodeBailUnrunCase.current, 1)

        // Case 2: Bail reached AND a second file was bailed in the pool (skip with no results) -> keep exitCode at 1.
        const exitCodeBailUnrunFile = makeExitCode()
        await makeExports({
          readyTests: [{ type: 'case', testId: 't1', name: 'quarantined test', runMode: 'run' }],
          extraResults: [{ project: 'rstest', testPath: '/repo/q-other.test.ts', status: 'skip', results: [] }],
        }).runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCodeBailUnrunFile,
          stateManager: {
            getCountOfFailedTests: () => 1,
            testFiles: ['/repo/q-bail.test.ts', '/repo/q-other.test.ts'],
          },
          normalizedConfig: { bail: 1 },
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCodeBailUnrunFile.current, 1)

        // Case 3: Bail threshold reached on the ONLY selected test (0 tests left unrun) -> reset exitCode to 0.
        const exitCodeBailAllRan = makeExitCode()
        await makeExports({
          readyTests: [
            { type: 'case', testId: 't1', name: 'quarantined test', runMode: 'run' },
            { type: 'case', testId: 't-skip', name: 'explicitly skipped', runMode: 'skip' },
          ],
        }).runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCodeBailAllRan,
          stateManager: { getCountOfFailedTests: () => 1, testFiles: ['/repo/q-bail.test.ts'] },
          normalizedConfig: { bail: 1 },
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCodeBailAllRan.current, 0)

        // Embedded run with pre-set host process.exitCode = 1 -> do not clear host process.exitCode.
        process.exitCode = 1
        const exitCodeEmbedded = makeExitCode()
        await makeExports({}).runTests({
          command: 'run',
          version: '1.0.0',
          embedded: true,
          rootPath: '/repo',
          reporters: [],
          exitCode: exitCodeEmbedded,
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        assert.strictEqual(exitCodeEmbedded.current, 0)
        assert.strictEqual(process.exitCode, 1)
      } finally {
        process.exitCode = savedExitCode
        harness.cleanup()
      }
    })

    it('captures startup errors even when Rstest calls reporter.onExit before runTests rejects', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            try {
              throw new Error('startup browser config invalid')
            } finally {
              await reporter.onExit()
            }
          },
        }
        instrumentRunTests(exportsObj)

        await assert.rejects(
          () => exportsObj.runTests({
            command: 'run',
            version: '1.0.0',
            rootPath: '/repo',
            reporters: [],
            normalizedConfig: {},
            projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
          }),
          /startup browser config invalid/
        )
        assert.strictEqual(harness.recorded.sessions.length, 1)
        assert.strictEqual(harness.recorded.sessions[0].status, 'fail')
        assert.strictEqual(harness.recorded.sessions[0].error.message, 'startup browser config invalid')
      } finally {
        harness.cleanup()
      }
    })

    it('preserves legacy Rstest 0.12 browser.browser name when browser.instances is absent', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'web',
              testPath: '/repo/web.test.ts',
              status: 'pass',
              duration: 10,
              results: [{ name: 'legacy firefox test', testPath: '/repo/web.test.ts', status: 'pass', duration: 10 }],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '0.12.6',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [
            {
              name: 'web',
              rootPath: '/repo',
              normalizedConfig: { browser: { enabled: true, provider: 'playwright', browser: 'firefox' } },
            },
          ],
        })
        assert.strictEqual(harness.recorded.tests.length, 1)
        assert.strictEqual(harness.recorded.tests[0].ctx.isBrowserMode, true)
        assert.strictEqual(harness.recorded.tests[0].ctx.browserName, 'firefox')
      } finally {
        harness.cleanup()
      }
    })

    it('keeps duplicate retry errors within their own repeat across three recovering repeats', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/repeat-dups.test.ts',
              status: 'passed',
              duration: 20,
              results: [
                {
                  name: 'anchored first repeat with errorCount 2 keeps earlier duplicate out of later repeats',
                  testPath: '/repo/repeat-dups.test.ts',
                  status: 'passed',
                  retryCount: 3,
                  retryErrors: [
                    { message: 'A-primary', retryCount: 0 },
                    { message: 'A-cleanup', retryCount: 0 },
                    { message: 'B', retryCount: 0 },
                    { message: 'C', retryCount: 0 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: 8,
                        finishTime: 9,
                        status: 'fail',
                        error: { name: 'Error', message: 'A-primary' },
                        errorCount: 2,
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 10,
                        finishTime: 11,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 20,
                        finishTime: 21,
                        status: 'pass',
                        retryIndex: 2,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                      {
                        startTime: 30,
                        finishTime: 31,
                        status: 'pass',
                        retryIndex: 3,
                        runnerRetryCount: 1,
                        repeatIndex: 2,
                      },
                    ],
                  },
                },
                {
                  name: 'anchored earlier repeats keep final repeat primary error when final repeat has two errors',
                  testPath: '/repo/repeat-dups.test.ts',
                  status: 'passed',
                  retryCount: 3,
                  retryErrors: [
                    { message: 'repeat-0 setup boom', retryCount: 0 },
                    { message: 'repeat-1 setup boom', retryCount: 0 },
                    { message: 'repeat-2 primary boom', retryCount: 0 },
                    { message: 'repeat-2 teardown boom', retryCount: 0 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: 8,
                        finishTime: 9,
                        status: 'fail',
                        error: { name: 'Error', message: 'repeat-0 setup boom' },
                        errorCount: 1,
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 10,
                        finishTime: 11,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 18,
                        finishTime: 19,
                        status: 'fail',
                        error: { name: 'Error', message: 'repeat-1 setup boom' },
                        errorCount: 1,
                        retryIndex: 2,
                        runnerRetryCount: 0,
                        repeatIndex: 1,
                      },
                      {
                        startTime: 20,
                        finishTime: 21,
                        status: 'pass',
                        retryIndex: 3,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                      {
                        startTime: 30,
                        finishTime: 31,
                        status: 'pass',
                        retryIndex: 4,
                        runnerRetryCount: 1,
                        repeatIndex: 2,
                      },
                    ],
                  },
                },
                {
                  name: 'unanchored ambiguous flat retryErrors avoids shifting earlier cleanup onto later repeats',
                  testPath: '/repo/repeat-dups.test.ts',
                  status: 'passed',
                  retryCount: 3,
                  retryErrors: [
                    { message: 'A-primary', retryCount: 0 },
                    { message: 'A-cleanup', retryCount: 0 },
                    { message: 'B', retryCount: 0 },
                    { message: 'C', retryCount: 0 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: 10,
                        finishTime: 11,
                        status: 'pass',
                        retryIndex: 0,
                        runnerRetryCount: 1,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 20,
                        finishTime: 21,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                      {
                        startTime: 30,
                        finishTime: 31,
                        status: 'pass',
                        retryIndex: 2,
                        runnerRetryCount: 1,
                        repeatIndex: 2,
                      },
                    ],
                  },
                },
              ],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        const firstDup = harness.recorded.tests.filter(
          t => t.ctx.testName === 'anchored first repeat with errorCount 2 keeps earlier duplicate out of later repeats'
        )
        assert.strictEqual(firstDup.length, 6)
        assert.deepStrictEqual(
          firstDup.filter(t => t.outcome === 'fail').map(t => t.error.message),
          ['A-primary', 'B', 'C']
        )

        const lastDup = harness.recorded.tests.filter(
          t => t.ctx.testName ===
            'anchored earlier repeats keep final repeat primary error when final repeat has two errors'
        )
        assert.strictEqual(lastDup.length, 6)
        assert.deepStrictEqual(
          lastDup.filter(t => t.outcome === 'fail').map(t => t.error.message),
          ['repeat-0 setup boom', 'repeat-1 setup boom', 'repeat-2 primary boom']
        )

        const ambiguous = harness.recorded.tests.filter(
          t => t.ctx.testName ===
            'unanchored ambiguous flat retryErrors avoids shifting earlier cleanup onto later repeats'
        )
        assert.strictEqual(ambiguous.length, 6)
        const ambiguousFailMsgs = ambiguous.filter(t => t.outcome === 'fail').map(t => t.error?.message)
        assert.deepStrictEqual(ambiguousFailMsgs, ['A-primary', undefined, undefined])
      } finally {
        harness.cleanup()
      }
    })

    it('finalizes one-shot Rstest sessions on signal shutdown via reporter.onExit', async () => {
      const harness = setupMockChannels()
      try {
        let tempConfigDuringRun = ''
        const exportsObj = {
          async runTests (context) {
            tempConfigDuringRun = context.workerEnv?.DD_RSTEST_CONFIG_FILE || ''
            const reporter = context.reporters.at(-1)
            // Simulate Rstest fatal signal handler raising 128 + SIGINT (130) and calling onExit()
            // before process.exit() (so runTests never returns normally).
            context.exitCode.raise(130)
            await reporter.onExit()
            assert.strictEqual(harness.recorded.sessions.length, 1)
            assert.strictEqual(harness.recorded.sessions[0].status, 'fail')
            if (tempConfigDuringRun) {
              assert.strictEqual(fs.existsSync(tempConfigDuringRun), false)
            }
          },
        }
        instrumentRunTests(exportsObj)
        const exitCode = makeExitCode()
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          exitCode,
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        // Finalization is idempotent: `finally` does not emit a duplicate sessionFinish.
        assert.strictEqual(harness.recorded.sessions.length, 1)
      } finally {
        harness.cleanup()
      }
    })

    it('strips process-wide flags from rewritten worker_threads options without failing worker startup', async () => {
      const parsedNodeOpts = parseWorkerInvalidExecArgvError({
        code: 'ERR_WORKER_INVALID_EXEC_ARGV',
        message: 'Initiated Worker with invalid NODE_OPTIONS env variable: --title= is not allowed in NODE_OPTIONS',
      })
      assert.deepStrictEqual(parsedNodeOpts, { target: 'nodeOptions', flags: ['--title'] })

      const parsedExecArgv = parseWorkerInvalidExecArgvError({
        code: 'ERR_WORKER_INVALID_EXEC_ARGV',
        message: 'Initiated Worker with invalid execArgv flags: --title=a, b, --use-openssl-ca',
      })
      assert.deepStrictEqual(parsedExecArgv, {
        target: 'execArgv',
        flags: ['--title=a, b', '--use-openssl-ca'],
      })

      assert.deepStrictEqual(
        stripFlagsFromNodeOptions('--title "my app" --max-old-space-size=4096', ['--title']),
        { value: '--max-old-space-size=4096', removed: true }
      )
      assert.deepStrictEqual(
        stripFlagsFromExecArgv(['--title=foo', '--dns-result-order=ipv4first'], ['--title=foo']),
        { value: ['--dns-result-order=ipv4first'], removed: true }
      )

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-worker-flags-'))
      const fakeWorkerDir = path.join(tmpDir, 'node_modules', '@rstest', 'core', 'dist')
      fs.mkdirSync(fakeWorkerDir, { recursive: true })
      const fakeWorkerPath = path.join(fakeWorkerDir, 'worker.js')
      fs.writeFileSync(
        fakeWorkerPath,
        'const { parentPort } = require("node:worker_threads");' +
        'parentPort.postMessage({ opts: process.env.NODE_OPTIONS || "", workerEnv: process.env.DD_RSTEST_WORKER });'
      )

      const harness = setupMockChannels()
      try {
        let workerMessage = null
        const exportsObj = {
          async runTests () {
            const w = new workerThreads.Worker(fakeWorkerPath, {
              env: {
                ...process.env,
                NODE_OPTIONS: '--title=my-process --import dd-trace/register.js --max-old-space-size=4096',
              },
            })
            workerMessage = await new Promise((resolve, reject) => {
              w.once('message', resolve)
              w.once('error', reject)
            })
            await w.terminate()
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: tmpDir,
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: tmpDir, normalizedConfig: {} }],
        })
        assert.ok(workerMessage)
        assert.strictEqual(workerMessage.workerEnv, '1')
        assert.strictEqual(workerMessage.opts.includes('dd-trace'), false)
        assert.strictEqual(workerMessage.opts.includes('--title'), false)
        assert.strictEqual(workerMessage.opts.includes('--max-old-space-size=4096'), true)
      } finally {
        harness.cleanup()
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    it('merges active project setup dependencies into user-V8 fallback TIA coverage', async () => {
      const harness = setupMockChannels({ isCodeCoverageEnabled: true })
      try {
        const exportsObj = {
          async runTests (context) {
            const projA = context.projects[0]
            const pluginA = projA.normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            assert.ok(pluginA)

            let afterCompileCb
            pluginA.setup({
              onAfterEnvironmentCompile (cb) { afterCompileCb = cb },
            })

            const makeMap = (sources) => JSON.stringify({
              version: 3,
              sources,
              mappings: 'AAAA',
            })
            const testAssetCode = 'export const t = 1\n'
            const setupAAssetCode = 'export const sa = 1\n'
            const setupBAssetCode = 'export const sb = 1\n'
            const entrypoints = new Map([
              ['suite-a', { getFiles: () => ['suite-a.js'] }],
              ['setup-a', { getFiles: () => ['setup-a.js'] }],
              ['setup-b', { getFiles: () => ['setup-b.js'] }],
            ])
            afterCompileCb({
              stats: {
                compilation: {
                  outputOptions: { path: '/repo/dist' },
                  assets: {
                    'suite-a.js': { source: () => testAssetCode },
                    'suite-a.js.map': { source: () => makeMap(['../src/a.test.ts']) },
                    'setup-a.js': { source: () => setupAAssetCode },
                    'setup-a.js.map': { source: () => makeMap(['../src/setup-a.ts', '../src/fixture-dep.ts']) },
                    'setup-b.js': { source: () => setupBAssetCode },
                    'setup-b.js.map': { source: () => makeMap(['../src/setup-b.ts', '../src/other-dep.ts']) },
                  },
                  options: {
                    entry: {
                      'suite-a': { import: ['/repo/src/a.test.ts'] },
                      'setup-a': { import: ['/repo/src/setup-a.ts'] },
                      'setup-b': { import: ['/repo/src/setup-b.ts'] },
                    },
                  },
                  entrypoints,
                },
              },
            })

            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'proj-a',
              testPath: '/repo/src/a.test.ts',
              status: 'passed',
              duration: 5,
              results: [{ name: 't1', testPath: '/repo/src/a.test.ts', status: 'passed', duration: 5 }],
              meta: {},
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { coverage: { enabled: true, provider: 'v8' } },
          projects: [
            {
              name: 'proj-a',
              environmentName: 'proj-a',
              rootPath: '/repo',
              normalizedConfig: { setupFiles: ['/repo/src/setup-a.ts'] },
            },
            {
              name: 'proj-b',
              environmentName: 'proj-b',
              rootPath: '/repo',
              normalizedConfig: { setupFiles: ['/repo/src/setup-b.ts'] },
            },
          ],
        })

        assert.strictEqual(harness.recorded.suiteFinishes.length, 1)
        const cov = harness.recorded.suiteFinishes[0].coverageFiles
        assert.ok(cov.includes('/repo/src/a.test.ts'))
        assert.ok(cov.includes('/repo/src/setup-a.ts'))
        assert.ok(cov.includes('/repo/src/fixture-dep.ts'))
        assert.strictEqual(cov.includes('/repo/src/other-dep.ts'), false)
      } finally {
        harness.cleanup()
      }
    })

    it('limits parallel setup transforms to the owning project and derived environments', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const projA = context.projects[0]
            const projB = context.projects[1]
            const pluginA = projA.normalizedConfig.plugins?.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            const pluginB = projB.normalizedConfig.plugins?.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            assert.ok(pluginA)
            assert.strictEqual(pluginB, undefined)

            // Simulate Rstest splitting proj-a into a derived environment group (e.g. @rstest-environment override).
            context.projects = [
              projA,
              {
                ...projA,
                name: 'proj-a-environment-1',
                environmentName: 'proj-a-environment-1',
                _environmentGroup: {
                  sourceEnvironmentName: 'proj-a',
                  sourceProjectName: 'proj-a',
                },
              },
              projB,
            ]

            const transforms = []
            pluginA.setup({
              transform (desc, handler) { transforms.push({ desc, handler }) },
            })
            assert.strictEqual(transforms.length, 1)
            assert.strictEqual(transforms[0].desc.environments, undefined)
            assert.strictEqual(transforms[0].desc.test('/repo/shared-init.mjs'), true)

            const inA = transforms[0].handler({ code: 'export const x = 1', environment: { name: 'proj-a' } })
            const inDerivedA = transforms[0].handler({
              code: 'export const x = 1',
              environment: { name: 'proj-a-environment-1' },
            })
            const inB = transforms[0].handler({ code: 'export const x = 1', environment: { name: 'proj-b' } })
            assert.ok(inA.code.includes('rstest_register_setup_id'))
            assert.ok(inDerivedA.code.includes('rstest_register_setup_id'))
            assert.strictEqual(inB.code.includes('rstest_register_setup_id'), false)
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { isolate: false },
          projects: [
            {
              name: 'proj-a',
              environmentName: 'proj-a',
              rootPath: '/repo',
              normalizedConfig: {
                sequence: { setupFiles: 'parallel' },
                setupFiles: ['/repo/shared-init.mjs'],
              },
            },
            {
              name: 'proj-b',
              environmentName: 'proj-b',
              rootPath: '/repo',
              normalizedConfig: {
                setupFiles: [],
              },
            },
          ],
        })
      } finally {
        harness.cleanup()
      }
    })

    it('captures teardown errors on watch close even when reporter.onExit runs first', async () => {
      const harness = setupMockChannels()
      try {
        const teardownError = new Error('Global teardown failed')
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/a.test.ts',
              status: 'passed',
              duration: 5,
              results: [{ name: 'passes', testPath: '/repo/a.test.ts', status: 'passed', duration: 5 }],
              meta: {},
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
            context.closeWatchSession = async () => {
              try {
                throw teardownError
              } finally {
                await reporter.onExit()
              }
            }
          },
        }
        instrumentRunTests(exportsObj)
        const context = {
          command: 'watch',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        }
        await exportsObj.runTests(context)
        assert.strictEqual(harness.recorded.sessions.length, 0)
        const closeWatchSession = context.closeWatchSession
        await assert.rejects(() => closeWatchSession(), { message: 'Global teardown failed' })
        assert.strictEqual(harness.recorded.sessions.length, 1)
        assert.strictEqual(harness.recorded.sessions[0].status, 'fail')
        assert.strictEqual(harness.recorded.sessions[0].error?.message, 'Global teardown failed')
      } finally {
        harness.cleanup()
      }
    })

    it('scopes static setup coverage to each Rstest project when projects share a setup file', async () => {
      const harness = setupMockChannels({ isCodeCoverageEnabled: true })
      try {
        const exportsObj = {
          async runTests (context) {
            const projA = context.projects[0]
            const projB = context.projects[1]
            const pluginA = projA.normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            const pluginB = projB.normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            assert.ok(pluginA)
            assert.ok(pluginB)

            let afterCompileA
            let afterCompileB
            pluginA.setup({ onAfterEnvironmentCompile (cb) { afterCompileA = cb } })
            pluginB.setup({ onAfterEnvironmentCompile (cb) { afterCompileB = cb } })

            const makeScopedMap = (sources, file) => JSON.stringify({
              version: 3,
              file,
              sources,
              mappings: 'AAAA',
            })

            afterCompileA({
              environment: { name: 'proj-a' },
              stats: {
                compilation: {
                  outputOptions: { path: '/repo/dist-a' },
                  assets: {
                    'suite-a.js': { source: () => 'export const a = 1\n' },
                    'suite-a.js.map': { source: () => makeScopedMap(['../src/a.test.ts'], 'suite-a.js') },
                    'setup.js': { source: () => 'export const sa = 1\n' },
                    'setup.js.map': {
                      source: () => makeScopedMap(['../src/shared-setup.ts', '../src/fixture-a.ts'], 'setup.js'),
                    },
                  },
                  options: {
                    entry: {
                      'suite-a': { import: ['/repo/src/a.test.ts'] },
                      setup: { import: ['/repo/src/shared-setup.ts'] },
                    },
                  },
                  entrypoints: new Map([
                    ['suite-a', { getFiles: () => ['suite-a.js'] }],
                    ['setup', { getFiles: () => ['setup.js'] }],
                  ]),
                },
              },
            })

            afterCompileB({
              environment: { name: 'proj-b' },
              stats: {
                compilation: {
                  outputOptions: { path: '/repo/dist-b' },
                  assets: {
                    'suite-b.js': { source: () => 'export const b = 1\n' },
                    'suite-b.js.map': { source: () => makeScopedMap(['../src/b.test.ts'], 'suite-b.js') },
                    'setup.js': { source: () => 'export const sb = 1\n' },
                    'setup.js.map': {
                      source: () => makeScopedMap(['../src/shared-setup.ts', '../src/fixture-b.ts'], 'setup.js'),
                    },
                  },
                  options: {
                    entry: {
                      'suite-b': { import: ['/repo/src/b.test.ts'] },
                      setup: { import: ['/repo/src/shared-setup.ts'] },
                    },
                  },
                  entrypoints: new Map([
                    ['suite-b', { getFiles: () => ['suite-b.js'] }],
                    ['setup', { getFiles: () => ['setup.js'] }],
                  ]),
                },
              },
            })

            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'proj-a',
              testPath: '/repo/src/a.test.ts',
              status: 'passed',
              duration: 5,
              results: [{ name: 'tA', testPath: '/repo/src/a.test.ts', status: 'passed', duration: 5 }],
              meta: {},
            })
            reporter.onTestFileResult({
              project: 'proj-b',
              testPath: '/repo/src/b.test.ts',
              status: 'passed',
              duration: 5,
              results: [{ name: 'tB', testPath: '/repo/src/b.test.ts', status: 'passed', duration: 5 }],
              meta: {},
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { coverage: { enabled: true, provider: 'v8' } },
          projects: [
            {
              name: 'proj-a',
              environmentName: 'proj-a',
              rootPath: '/repo',
              normalizedConfig: { setupFiles: ['/repo/src/shared-setup.ts'] },
            },
            {
              name: 'proj-b',
              environmentName: 'proj-b',
              rootPath: '/repo',
              normalizedConfig: { setupFiles: ['/repo/src/shared-setup.ts'] },
            },
          ],
        })

        assert.strictEqual(harness.recorded.suiteFinishes.length, 2)
        const covA = harness.recorded.suiteFinishes[0].coverageFiles
        const covB = harness.recorded.suiteFinishes[1].coverageFiles
        assert.ok(covA.includes('/repo/src/fixture-a.ts'))
        assert.strictEqual(covA.includes('/repo/src/fixture-b.ts'), false)
        assert.ok(covB.includes('/repo/src/fixture-b.ts'))
        assert.strictEqual(covB.includes('/repo/src/fixture-a.ts'), false)
      } finally {
        harness.cleanup()
      }
    })

    it('counts retry errors from the start of a failed attempt when a cleanup error is preserved', async () => {
      const harness = setupMockChannels()
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            reporter.onTestFileResult({
              project: 'rstest',
              testPath: '/repo/cleanup-offset.test.ts',
              status: 'passed',
              duration: 20,
              results: [
                {
                  name: 'preserved cleanup error without explicit offset keeps next repeat primary error',
                  testPath: '/repo/cleanup-offset.test.ts',
                  status: 'passed',
                  retryCount: 2,
                  retryErrors: [
                    { message: 'A-timeout', retryCount: 0 },
                    { message: 'A-cleanup', retryCount: 0 },
                    { message: 'B-primary', retryCount: 0 },
                    { message: 'B-cleanup', retryCount: 0 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: 8,
                        finishTime: 9,
                        status: 'fail',
                        error: { name: 'Error', message: 'A-cleanup' },
                        errorCount: 2,
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 10,
                        finishTime: 11,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 20,
                        finishTime: 21,
                        status: 'pass',
                        retryIndex: 2,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                    ],
                  },
                },
                {
                  name: 'explicit errorOffset keeps earlier unanchored repeats unambiguous and next repeat primary',
                  testPath: '/repo/cleanup-offset.test.ts',
                  status: 'passed',
                  retryCount: 3,
                  retryErrors: [
                    { message: 'A-primary', retryCount: 0 },
                    { message: 'B-primary', retryCount: 0 },
                    { message: 'C-timeout', retryCount: 0 },
                    { message: 'C-cleanup', retryCount: 0 },
                    { message: 'D-primary', retryCount: 0 },
                    { message: 'D-cleanup', retryCount: 0 },
                  ],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        startTime: 10,
                        finishTime: 11,
                        status: 'pass',
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        repeatIndex: 0,
                      },
                      {
                        startTime: 20,
                        finishTime: 21,
                        status: 'pass',
                        retryIndex: 2,
                        runnerRetryCount: 1,
                        repeatIndex: 1,
                      },
                      {
                        startTime: 28,
                        finishTime: 29,
                        status: 'fail',
                        error: { name: 'Error', message: 'C-cleanup' },
                        errorCount: 2,
                        errorOffset: 1,
                        retryIndex: 3,
                        runnerRetryCount: 0,
                        repeatIndex: 2,
                      },
                      {
                        startTime: 30,
                        finishTime: 31,
                        status: 'pass',
                        retryIndex: 4,
                        runnerRetryCount: 1,
                        repeatIndex: 2,
                      },
                      {
                        startTime: 40,
                        finishTime: 41,
                        status: 'pass',
                        retryIndex: 5,
                        runnerRetryCount: 1,
                        repeatIndex: 3,
                      },
                    ],
                  },
                },
              ],
              meta: {},
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [],
        })

        const noOffsetFails = harness.recorded.tests.filter(
          t => t.ctx.testName === 'preserved cleanup error without explicit offset keeps next repeat primary error' &&
            t.outcome === 'fail'
        )
        assert.deepStrictEqual(
          noOffsetFails.map(t => t.error?.message),
          ['A-cleanup', 'B-primary']
        )

        const withOffsetFails = harness.recorded.tests.filter(
          t => t.ctx.testName ===
            'explicit errorOffset keeps earlier unanchored repeats unambiguous and next repeat primary' &&
            t.outcome === 'fail'
        )
        assert.deepStrictEqual(
          withOffsetFails.map(t => t.error?.message),
          ['A-primary', 'B-primary', 'C-cleanup', 'D-primary']
        )
      } finally {
        harness.cleanup()
      }
    })

    it('publishes worker config updates atomically via temp file rename', async () => {
      const harness = setupMockChannels({
        isEarlyFlakeDetectionEnabled: true,
        earlyFlakeDetectionFaultyThreshold: 5,
        knownTests: { 'known.test.ts': ['known test'] },
      })
      const origWriteFileSync = fs.writeFileSync
      const origRenameSync = fs.renameSync
      const writeTargets = []
      const renameCalls = []
      let observedConfigPath = null
      let remainingTmpFiles = []
      let parsedUpdatedConfig = null
      fs.writeFileSync = function (filePath, ...rest) {
        writeTargets.push(String(filePath))
        return origWriteFileSync.call(this, filePath, ...rest)
      }
      fs.renameSync = function (oldPath, newPath) {
        renameCalls.push([String(oldPath), String(newPath)])
        return origRenameSync.call(this, oldPath, newPath)
      }
      try {
        const exportsObj = {
          async runTests (context) {
            observedConfigPath = process.env.DD_RSTEST_CONFIG_FILE || context.workerEnv?.DD_RSTEST_CONFIG_FILE
            const reporter = context.reporters.at(-1)
            // Trigger EFD admission refinement mid-run (faulty changes from false to true).
            reporter.onTestRunStart({
              files: Array.from({ length: 12 }, (_, idx) => ({ testPath: `/repo/new-${idx}.test.ts` })),
            })
            parsedUpdatedConfig = JSON.parse(fs.readFileSync(observedConfigPath, 'utf8'))
            remainingTmpFiles = fs.readdirSync(path.dirname(observedConfigPath)).filter(f => f.endsWith('.tmp'))
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { onlyFailures: true },
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: { onlyFailures: true } }],
        })

        assert.ok(observedConfigPath, 'expected DD_RSTEST_CONFIG_FILE to be created')
        const directConfigWrites = writeTargets.filter(p => p === observedConfigPath)
        assert.strictEqual(directConfigWrites.length, 1, 'config.json should only be written directly once')
        const configRenames = renameCalls.filter(([, dest]) => dest === observedConfigPath)
        assert.strictEqual(configRenames.length, 1, 'updateWorkerConfigFile should atomically rename onto config.json')
        assert.strictEqual(path.dirname(configRenames[0][0]), path.dirname(observedConfigPath))
        assert.match(configRenames[0][0], /\.tmp$/)
        assert.strictEqual(parsedUpdatedConfig.isEarlyFlakeDetectionFaulty, true)
        assert.deepStrictEqual(remainingTmpFiles, [])
      } finally {
        fs.writeFileSync = origWriteFileSync
        fs.renameSync = origRenameSync
        harness.cleanup()
      }
    })

    it('emits failure_suppression_reason and preserves isDisabled + ATF with retries=0', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        attemptToFixRetries: 0,
        testManagementTests: {
          rstest: {
            'tm.test.ts': {
              'quarantined fail': { properties: { quarantined: true } },
              'atf disabled overlap': { properties: { disabled: true, quarantined: true, attempt_to_fix: true } },
              'atf quarantined fail': { properties: { quarantined: true, attempt_to_fix: true } },
            },
          },
        },
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters.at(-1)
            const fileResult = {
              project: 'rstest',
              testPath: '/repo/tm.test.ts',
              status: 'failed',
              duration: 10,
              results: [
                {
                  name: 'quarantined fail',
                  testPath: '/repo/tm.test.ts',
                  status: 'failed',
                  errors: [{ message: 'q boom' }],
                },
                {
                  name: 'atf disabled overlap',
                  testPath: '/repo/tm.test.ts',
                  status: 'passed',
                  meta: {
                    __ddTestOptMeta: {
                      mode: 'atf',
                      isDisabled: true,
                      isQuarantined: true,
                      isAttemptToFix: true,
                    },
                    __ddTestOptAtfPassed: true,
                    __ddTestOptAttempts: [{ status: 'pass', startTime: 100, finishTime: 105 }],
                  },
                },
                {
                  name: 'atf quarantined fail',
                  testPath: '/repo/tm.test.ts',
                  status: 'failed',
                  errors: [{ message: 'atf boom' }],
                  meta: {
                    __ddTestOptMeta: {
                      mode: 'atf',
                      isDisabled: false,
                      isQuarantined: true,
                      isAttemptToFix: true,
                    },
                    __ddTestOptAtfPassed: false,
                    __ddTestOptAttempts: [
                      { status: 'fail', startTime: 110, finishTime: 115, error: { message: 'atf boom' } },
                    ],
                  },
                },
                {
                  name: 'atf post-body assertion fail',
                  testPath: '/repo/tm.test.ts',
                  status: 'failed',
                  errors: [{ message: 'expected 1 assertion, got 0' }],
                  meta: {
                    __ddTestOptMeta: {
                      mode: 'atf',
                      isDisabled: false,
                      isQuarantined: false,
                      isAttemptToFix: true,
                    },
                    __ddTestOptAtfPassed: true,
                    __ddTestOptAttempts: [
                      { status: 'pass', startTime: 120, finishTime: 125 },
                      {
                        status: 'fail',
                        startTime: 130,
                        finishTime: 135,
                        error: { message: 'expected 1 assertion, got 0' },
                      },
                    ],
                  },
                },
              ],
            }
            reporter.onTestFileResult(fileResult)
            await reporter.onTestRunEnd({ results: [fileResult], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        const byName = new Map(harness.recorded.tests.map(t => [t.ctx.testName, t]))
        assert.strictEqual(byName.get('quarantined fail').outcome, 'fail')
        assert.strictEqual(byName.get('quarantined fail').finalStatus, 'skip')
        assert.strictEqual(byName.get('quarantined fail').failureSuppressionReason, 'quarantine')

        assert.strictEqual(byName.get('atf disabled overlap').outcome, 'pass')
        assert.strictEqual(byName.get('atf disabled overlap').ctx.isDisabled, true)
        assert.strictEqual(byName.get('atf disabled overlap').ctx.isQuarantined, true)
        assert.strictEqual(byName.get('atf disabled overlap').ctx.isAttemptToFix, true)
        assert.strictEqual(byName.get('atf disabled overlap').attemptToFixPassed, true)

        assert.strictEqual(byName.get('atf quarantined fail').outcome, 'fail')
        assert.strictEqual(byName.get('atf quarantined fail').finalStatus, 'fail')
        assert.strictEqual(byName.get('atf quarantined fail').attemptToFixPassed, false)
        assert.strictEqual(byName.get('atf quarantined fail').failureSuppressionReason, undefined)

        const postBodyFailTests = harness.recorded.tests.filter(
          t => t.ctx.testName === 'atf post-body assertion fail'
        )
        assert.strictEqual(postBodyFailTests.length, 2)
        assert.strictEqual(postBodyFailTests[1].outcome, 'fail')
        assert.strictEqual(postBodyFailTests[1].finalStatus, 'fail')
        assert.strictEqual(postBodyFailTests[1].attemptToFixPassed, false)
      } finally {
        harness.cleanup()
      }
    })

    it('strips relative Datadog preload paths from NODE_OPTIONS and execArgv while keeping non-dd paths', () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..')
      const relRegister = `./${path.relative(process.cwd(), path.join(repoRoot, 'register.js')).replaceAll('\\', '/')}`
      const relCiInit = `./${path.relative(process.cwd(), path.join(repoRoot, 'ci', 'init')).replaceAll('\\', '/')}`

      const nodeOpts = `--import ${relRegister} -r ${relCiInit} --import ./user-preload.mjs --max-old-space-size=4096`
      assert.strictEqual(
        stripDatadogBootstrapFromNodeOptions(nodeOpts),
        '--import ./user-preload.mjs --max-old-space-size=4096'
      )

      assert.deepStrictEqual(
        stripDatadogBootstrapFromExecArgv([
          `--import=${relRegister}`,
          '-r',
          relCiInit,
          '--import',
          './user-preload.mjs',
        ]),
        ['--import', './user-preload.mjs']
      )
    })

    it('preserves runtime skips for Attempt to Fix tests without failing suite or recording failed fix', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        attemptToFixRetries: 3,
        testManagementTests: {
          rstest: {
            'skip-atf.test.ts': {
              'runtime skipped atf': { properties: { attempt_to_fix: true } },
            },
          },
        },
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            const fileResult = {
              testPath: '/repo/skip-atf.test.ts',
              status: 'skipped',
              results: [
                {
                  name: 'runtime skipped atf',
                  testPath: '/repo/skip-atf.test.ts',
                  status: 'skipped',
                  meta: {
                    __ddTestOptMeta: {
                      mode: 'atf',
                      isAttemptToFix: true,
                    },
                    __ddTestOptAttempts: [
                      { status: 'skip', startTime: 100, finishTime: 105, retryIndex: 0 },
                    ],
                  },
                },
              ],
            }
            reporter.onTestFileResult(fileResult)
            await reporter.onTestRunEnd({ results: [fileResult], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        assert.strictEqual(harness.recorded.tests.length, 1)
        assert.strictEqual(harness.recorded.tests[0].outcome, 'skip')
        assert.strictEqual(harness.recorded.tests[0].finalStatus, 'skip')
        assert.strictEqual(harness.recorded.tests[0].attemptToFixPassed, undefined)
        assert.strictEqual(harness.recorded.suiteFinishes[0].status, 'skip')
        assert.strictEqual(harness.recorded.sessions[0].status, 'skip')
      } finally {
        harness.cleanup()
      }
    })

    it('reconciles earlier retryErrors when the final native retry fails in worker and fallback paths', async () => {
      const harness = setupMockChannels({})
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            const fileResult = {
              testPath: '/repo/retry-fail.test.ts',
              status: 'failed',
              results: [
                {
                  name: 'worker failing native retry with retryErrors',
                  testPath: '/repo/retry-fail.test.ts',
                  status: 'failed',
                  retryCount: 1,
                  retryErrors: [{ message: 'attempt 0 setup fail', retryCount: 0 }],
                  errors: [{ message: 'attempt 1 final fail', retryCount: 1 }],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        status: 'fail',
                        startTime: 200,
                        finishTime: 210,
                        retryIndex: 1,
                        runnerRetryCount: 1,
                        error: { message: 'attempt 1 final fail' },
                      },
                    ],
                  },
                },
                {
                  name: 'fallback failing native retry with retryErrors',
                  testPath: '/repo/retry-fail.test.ts',
                  status: 'failed',
                  retryCount: 1,
                  retryErrors: [
                    { message: 'fallback attempt 0 fail', retryCount: 0 },
                    { message: 'fallback attempt 1 fail', retryCount: 1 },
                  ],
                  errors: [{ message: 'fallback attempt 1 fail', retryCount: 1 }],
                },
                {
                  name: 'fallback failing native retry with unindexed retryErrors',
                  testPath: '/repo/retry-fail.test.ts',
                  status: 'failed',
                  retryCount: 1,
                  retryErrors: [{ message: 'unindexed attempt 0 fail' }],
                  errors: [{ message: 'unindexed attempt 1 fail' }],
                },
              ],
            }
            reporter.onTestFileResult(fileResult)
            await reporter.onTestRunEnd({ results: [fileResult], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        const workerRuns = harness.recorded.tests.filter(
          t => t.ctx.testName === 'worker failing native retry with retryErrors'
        )
        assert.strictEqual(workerRuns.length, 2)
        assert.strictEqual(workerRuns[0].error.message, 'attempt 0 setup fail')
        assert.strictEqual(workerRuns[1].error.message, 'attempt 1 final fail')
        assert.strictEqual(workerRuns[1].hasFailedAllRetries, true)

        const fallbackIndexed = harness.recorded.tests.filter(
          t => t.ctx.testName === 'fallback failing native retry with retryErrors'
        )
        assert.strictEqual(fallbackIndexed.length, 2)
        assert.strictEqual(fallbackIndexed[0].error.message, 'fallback attempt 0 fail')
        assert.strictEqual(fallbackIndexed[1].error.message, 'fallback attempt 1 fail')
        assert.strictEqual(fallbackIndexed[1].hasFailedAllRetries, true)

        const fallbackUnindexed = harness.recorded.tests.filter(
          t => t.ctx.testName === 'fallback failing native retry with unindexed retryErrors'
        )
        assert.strictEqual(fallbackUnindexed.length, 2)
        assert.strictEqual(fallbackUnindexed[0].error.message, 'unindexed attempt 0 fail')
        assert.strictEqual(fallbackUnindexed[1].error.message, 'unindexed attempt 1 fail')
      } finally {
        harness.cleanup()
      }
    })

    it('keeps unexecuted async chunks out of runtime TIA coverage and retains them in fallback', async () => {
      const harness = setupMockChannels({
        isCodeCoverageEnabled: true,
        repositoryRoot: '/repo',
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            const plugin = context.projects[0].normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            let afterEnvCompile
            plugin.setup({
              onAfterEnvironmentCompile (cb) {
                afterEnvCompile = cb
              },
            })

            const makeMap = (source) => JSON.stringify({
              version: 3,
              sources: [source],
              mappings: 'AAAA',
            })
            const assets = {
              'main.js': { source: () => 'const eager = 1;\n' },
              'main.js.map': { source: () => makeMap('/repo/src/eager.js') },
              'lazy.js': { source: () => 'export const lazy = 2;\n' },
              'lazy.js.map': { source: () => makeMap('/repo/src/lazy.js') },
            }
            const entrypoint = {
              getFiles: () => ['main.js'],
              getChildren: () => [{ getFiles: () => ['lazy.js'], getChildren: () => [] }],
            }
            afterEnvCompile({
              environment: { name: 'node' },
              stats: {
                compilation: {
                  outputOptions: { path: '/repo/.rstest-temp' },
                  assets,
                  options: { entry: { app: { import: ['/repo/app.test.js'] } } },
                  entrypoints: new Map([['app', entrypoint]]),
                },
              },
            })

            // Runtime V8 coverage present without executing lazy.js: only eager.js should be included.
            reporter.onTestFileResult({
              project: 'node',
              testPath: '/repo/app.test.js',
              status: 'passed',
              meta: {
                __ddTestOptV8Coverage: [{ url: '/repo/.rstest-temp/main.js', offsets: [0] }],
              },
              results: [{ name: 'runtime', testPath: '/repo/app.test.js', status: 'passed' }],
            })

            // Static fallback (no runtime V8 data, e.g. user coverage-v8 active): both eager and lazy included.
            reporter.onTestFileStart({ project: 'node', testPath: '/repo/app.test.js' })
            reporter.onTestFileResult({
              project: 'node',
              testPath: '/repo/app.test.js',
              status: 'passed',
              meta: {},
              results: [{ name: 'fallback', testPath: '/repo/app.test.js', status: 'passed' }],
            })

            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }

        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'node', environmentName: 'node', rootPath: '/repo', normalizedConfig: {} }],
        })

        assert.strictEqual(harness.recorded.suiteFinishes.length, 2)
        assert.ok(harness.recorded.suiteFinishes[0].coverageFiles.includes(path.normalize('/repo/src/eager.js')))
        assert.ok(!harness.recorded.suiteFinishes[0].coverageFiles.includes(path.normalize('/repo/src/lazy.js')))
        assert.ok(harness.recorded.suiteFinishes[1].coverageFiles.includes(path.normalize('/repo/src/eager.js')))
        assert.ok(harness.recorded.suiteFinishes[1].coverageFiles.includes(path.normalize('/repo/src/lazy.js')))
      } finally {
        harness.cleanup()
      }
    })

    it('preserves browser passWithNoTests=false when TIA skips all Node suites in a mixed run', async () => {
      const harness = setupMockChannels({
        isSuitesSkippingEnabled: true,
        skippableSuites: ['node.test.ts'],
        repositoryRoot: '/repo',
      })
      try {
        const nodeProject = {
          name: 'node',
          environmentName: 'node',
          rootPath: '/repo',
          normalizedConfig: { passWithNoTests: false },
          runtimeConfig: { passWithNoTests: false },
        }
        const browserProject = {
          name: 'browser',
          environmentName: 'browser',
          rootPath: '/repo',
          normalizedConfig: { passWithNoTests: false, browser: { enabled: true } },
          runtimeConfig: { passWithNoTests: false },
        }

        const exportsObj = {
          async runTests (context) {
            const plugin = nodeProject.normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            let modifyRspackConfigHandler
            let beforeCreateCompiler
            plugin.setup({
              modifyRspackConfig ({ handler }) {
                modifyRspackConfigHandler = handler
              },
              onBeforeCreateCompiler (cb) {
                beforeCreateCompiler = cb
              },
            })

            const rspackConfig = { entry: { 'node-suite': '/repo/node.test.ts' } }
            modifyRspackConfigHandler(rspackConfig, { environment: { name: 'node' } })
            beforeCreateCompiler()

            assert.strictEqual(Object.keys(rspackConfig.entry).length, 0)
            assert.strictEqual(nodeProject.normalizedConfig.passWithNoTests, true)
            assert.strictEqual(nodeProject.runtimeConfig.passWithNoTests, true)
            assert.strictEqual(browserProject.normalizedConfig.passWithNoTests, false)
            assert.strictEqual(browserProject.runtimeConfig.passWithNoTests, false)
            assert.strictEqual(context.normalizedConfig.passWithNoTests, false)
          },
        }

        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { passWithNoTests: false },
          projects: [nodeProject, browserProject],
        })
      } finally {
        harness.cleanup()
      }
    })

    it('reconciles quarantined programmatic results ahead of Rstest resultReporter on 0.12 and 1.0', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'q.test.ts': { 'quarantined fixture': { properties: { quarantined: true } } },
          },
        },
      })
      try {
        for (const mode of ['v1', 'v012']) {
          let capturedByResultReporter
          let exitCodeValue = 1
          const resultReporter = {
            onTestRunEnd (payload) {
              capturedByResultReporter = {
                status: payload.status,
                filesFailed: payload.summary?.files?.failed,
                exitCode: exitCodeValue,
              }
            },
          }
          const exportsObj = {
            async runTests (context) {
              const fileResult = {
                testPath: '/repo/q.test.ts',
                status: mode === 'v1' ? 'failed' : 'fail',
                results: [
                  {
                    name: 'quarantined fixture',
                    testPath: '/repo/q.test.ts',
                    status: mode === 'v1' ? 'failed' : 'fail',
                    errors: [{ message: 'fixture boom' }],
                  },
                ],
              }
              for (const rep of context.reporters) {
                rep.onTestFileResult?.(fileResult)
              }
              const payload = mode === 'v1'
                ? { status: 'failed', results: [fileResult], unhandledErrors: [] }
                : { results: [fileResult], unhandledErrors: [], summary: { files: { passed: 0, failed: 1 } } }
              for (const rep of context.reporters) {
                await rep.onTestRunEnd?.(payload)
              }
            },
          }
          instrumentRunTests(exportsObj)
          await exportsObj.runTests({
            command: 'run',
            version: mode === 'v1' ? '1.0.0' : '0.12.6',
            rootPath: '/repo',
            embedded: true,
            reporters: [resultReporter],
            exitCode: {
              get current () { return exitCodeValue },
              reset () { exitCodeValue = 0 },
            },
            normalizedConfig: {},
            projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
          })

          assert.strictEqual(capturedByResultReporter.exitCode, 0)
          if (mode === 'v1') {
            assert.strictEqual(capturedByResultReporter.status, 'passed')
          } else {
            assert.strictEqual(capturedByResultReporter.filesFailed, 0)
          }
        }
      } finally {
        harness.cleanup()
      }
    })

    it('keeps session and module spans isolated across overlapping programmatic Rstest runs', async () => {
      const startedSpans = []
      const finishedSpans = []
      let spanSeq = 0
      const makeSpan = (name, options) => {
        const id = ++spanSeq
        const tags = { ...(options?.tags || {}) }
        const span = {
          name,
          id,
          tags,
          finished: false,
          setTag (k, v) { tags[k] = v },
          context () {
            return {
              _traceId: String(id),
              _spanId: String(id),
              toTraceId () { return String(id) },
              toSpanId () { return String(id) },
              getTags () { return tags },
              getTag (k) { return tags[k] },
              _trace: { startTime: 0, ticks: 0, origin: '', started: [] },
            }
          },
          finish () {
            this.finished = true
            finishedSpans.push(this)
          },
        }
        startedSpans.push(span)
        return span
      }

      const fakeTracer = {
        _exporter: {
          addMetadataTags () {},
          getLibraryConfiguration (cfg, cb) { cb(null, {}) },
          flush (cb) { cb?.() },
        },
        startSpan: makeSpan,
        extract () { return { _trace: { startTime: 0, ticks: 0, origin: '', started: [] } } },
      }
      const plugin = new RstestPlugin(fakeTracer, {
        testOptimization: {},
        tracing: {},
      })
      plugin.configure({ enabled: true }, false)
      plugin.testEnvironmentMetadata = { 'test.framework': 'rstest' }
      plugin.repositoryRoot = '/repo'
      plugin.codeOwnersEntries = null
      plugin.testConfiguration = { gitRoot: '/repo' }

      try {
        let releaseRun1
        const run1Gate = new Promise((resolve) => { releaseRun1 = resolve })
        let run1Started
        const run1StartedPromise = new Promise((resolve) => { run1Started = resolve })
        let run2Started
        const run2StartedPromise = new Promise((resolve) => { run2Started = resolve })
        let releaseRun2
        const run2Gate = new Promise((resolve) => { releaseRun2 = resolve })

        const exportsObj = {
          async runTests (context) {
            if (context.runTag === 'run1') {
              run1Started()
              await run1Gate
            } else {
              run2Started()
              await run2Gate
            }
          },
        }
        instrumentRunTests(exportsObj)

        const p1 = exportsObj.runTests({
          runTag: 'run1',
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        await run1StartedPromise

        const p2 = exportsObj.runTests({
          runTag: 'run2',
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })
        await run2StartedPromise

        const [session1, module1, session2, module2] = startedSpans
        assert.strictEqual(session1.name, 'rstest.test_session')
        assert.strictEqual(module1.name, 'rstest.test_module')
        assert.strictEqual(session2.name, 'rstest.test_session')
        assert.strictEqual(module2.name, 'rstest.test_module')

        // Finish run 1 first while run 2 is still in flight.
        releaseRun1()
        await p1
        assert.strictEqual(session1.finished, true)
        assert.strictEqual(module1.finished, true)
        assert.strictEqual(session2.finished, false)
        assert.strictEqual(module2.finished, false)

        releaseRun2()
        await p2
        assert.strictEqual(session2.finished, true)
        assert.strictEqual(module2.finished, true)
        assert.strictEqual(finishedSpans.length, 4)
      } finally {
        plugin.configure({ enabled: false }, false)
      }
    })

    it('resolves selected Git checkout metadata, CODEOWNERS, and backend config for programmatic cwd', async () => {
      const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-checkout-'))
      const execGit = (args) => execFileSync('git', args, {
        cwd: otherRepo,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim()

      let plugin
      try {
        execGit(['init', '-b', 'feature-other'])
        execGit(['remote', 'add', 'origin', 'https://github.com/example/other-rstest-repo.git'])
        fs.mkdirSync(path.join(otherRepo, '.github'), { recursive: true })
        fs.mkdirSync(path.join(otherRepo, 'tests'), { recursive: true })
        fs.writeFileSync(path.join(otherRepo, '.github', 'CODEOWNERS'), 'tests/** @other-team\n')
        const otherTestPath = path.join(otherRepo, 'tests', 'sample.test.ts')
        fs.writeFileSync(otherTestPath, 'export {}\n')
        execGit(['add', '.'])
        execGit(['commit', '-m', 'init other repo'])
        const otherSha = execGit(['rev-parse', 'HEAD'])

        const startedSpans = []
        const seenLibraryConfigs = []
        const seenTmConfigs = []
        let spanSeq = 0
        const fakeTracer = {
          _exporter: {
            addMetadataTags () {},
            getLibraryConfiguration (cfg, cb) {
              seenLibraryConfigs.push({ ...cfg })
              cb(null, { isTestManagementEnabled: true })
            },
            getTestManagementTests (cfg, cb) {
              seenTmConfigs.push({ ...cfg })
              cb(null, {})
            },
            flush (cb) { cb?.() },
          },
          startSpan (name, options) {
            const id = ++spanSeq
            const tags = { ...(options?.tags || {}) }
            const span = {
              name,
              tags,
              setTag (k, v) { tags[k] = v },
              context () {
                return {
                  _traceId: String(id),
                  _spanId: String(id),
                  toTraceId () { return String(id) },
                  toSpanId () { return String(id) },
                  getTags () { return tags },
                  getTag (k) { return tags[k] },
                  _trace: { startTime: 0, ticks: 0, origin: '', started: [] },
                }
              },
              finish () {},
            }
            startedSpans.push(span)
            return span
          },
          extract () { return { _trace: { startTime: 0, ticks: 0, origin: '', started: [] } } },
        }

        plugin = new RstestPlugin(fakeTracer, {
          testOptimization: {},
          tracing: {},
        })
        plugin.configure({ enabled: true }, false)
        plugin.testEnvironmentMetadata = {
          'test.framework': 'rstest',
          'git.repository_url': 'https://github.com/example/host-repo.git',
          'git.commit.sha': '0000000000000000000000000000000000000000',
          'git.checkout.root': process.cwd(),
        }
        plugin.repositoryRoot = process.cwd()
        plugin.codeOwnersEntries = null
        plugin.testConfiguration = {
          repositoryUrl: 'https://github.com/example/host-repo.git',
          sha: '0000000000000000000000000000000000000000',
          gitRoot: process.cwd(),
        }

        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            reporter.onTestFileResult({
              testPath: otherTestPath,
              status: 'passed',
              results: [{ name: 'runs in selected checkout', testPath: otherTestPath, status: 'passed' }],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)

        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: otherRepo,
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: otherRepo, normalizedConfig: {} }],
        })

        assert.strictEqual(seenLibraryConfigs.length, 1)
        assert.strictEqual(seenLibraryConfigs[0].repositoryUrl, 'https://github.com/example/other-rstest-repo.git')
        assert.strictEqual(seenLibraryConfigs[0].sha, otherSha)
        assert.strictEqual(fs.realpathSync(seenLibraryConfigs[0].gitRoot), fs.realpathSync(otherRepo))

        assert.strictEqual(seenTmConfigs.length, 1)
        assert.strictEqual(seenTmConfigs[0].repositoryUrl, 'https://github.com/example/other-rstest-repo.git')
        assert.strictEqual(seenTmConfigs[0].sha, otherSha)

        const suiteSpan = startedSpans.find(s => s.name === 'rstest.test_suite')
        assert.ok(suiteSpan)
        assert.strictEqual(suiteSpan.tags['test.suite'], 'tests/sample.test.ts')
        assert.strictEqual(suiteSpan.tags['git.repository_url'], 'https://github.com/example/other-rstest-repo.git')
        assert.strictEqual(suiteSpan.tags['git.commit.sha'], otherSha)
        assert.strictEqual(suiteSpan.tags['test.codeowners'], '["@other-team"]')
      } finally {
        plugin?.configure({ enabled: false }, false)
        fs.rmSync(otherRepo, { recursive: true, force: true })
      }
    })

    it('does not inherit host CODEOWNERS when a selected programmatic checkout has none', async () => {
      const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-no-codeowners-'))
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      }
      const runGit = (...args) => execFileSync('git', args, { cwd: otherRepo, encoding: 'utf8', env: gitEnv }).trim()

      let plugin
      try {
        runGit('init', '-b', 'main')
        runGit('remote', 'add', 'origin', 'https://github.com/example/no-codeowners-repo.git')
        fs.mkdirSync(path.join(otherRepo, 'tests'), { recursive: true })
        const otherTestPath = path.join(otherRepo, 'tests', 'sample.test.ts')
        fs.writeFileSync(otherTestPath, 'export {}\n')
        runGit('add', '.')
        runGit('commit', '-m', 'init without codeowners')

        const startedSpans = []
        let spanSeq = 0
        const fakeTracer = {
          _exporter: {
            addMetadataTags () {},
            getLibraryConfiguration (cfg, cb) { cb(null, {}) },
            flush (cb) { cb?.() },
          },
          startSpan (name, options) {
            const id = ++spanSeq
            const tags = { ...(options?.tags || {}) }
            const span = {
              name,
              tags,
              setTag (k, v) { tags[k] = v },
              context () {
                return {
                  _traceId: String(id),
                  _spanId: String(id),
                  toTraceId () { return String(id) },
                  toSpanId () { return String(id) },
                  getTags () { return tags },
                  getTag (k) { return tags[k] },
                  _trace: { startTime: 0, ticks: 0, origin: '', started: [] },
                }
              },
              finish () {},
            }
            startedSpans.push(span)
            return span
          },
          extract () { return { _trace: { startTime: 0, ticks: 0, origin: '', started: [] } } },
        }

        plugin = new RstestPlugin(fakeTracer, { testOptimization: {}, tracing: {} })
        plugin.configure({ enabled: true }, false)
        plugin.testEnvironmentMetadata = {
          'test.framework': 'rstest',
          'git.checkout.root': process.cwd(),
        }
        plugin.repositoryRoot = process.cwd()
        plugin.testConfiguration = { gitRoot: process.cwd() }

        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            reporter.onTestFileResult({
              testPath: otherTestPath,
              status: 'passed',
              results: [{ name: 'no host codeowners', testPath: otherTestPath, status: 'passed' }],
            })
            await reporter.onTestRunEnd({ results: [], unhandledErrors: [] })
          },
        }
        instrumentRunTests(exportsObj)

        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: otherRepo,
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: otherRepo, normalizedConfig: {} }],
        })

        const suiteSpan = startedSpans.find(s => s.name === 'rstest.test_suite')
        const testSpan = startedSpans.find(s => s.name === 'rstest.test')
        assert.ok(suiteSpan)
        assert.ok(testSpan)
        assert.strictEqual(suiteSpan.tags['test.codeowners'], undefined)
        assert.strictEqual(testSpan.tags['test.codeowners'], undefined)
      } finally {
        plugin?.configure({ enabled: false }, false)
        fs.rmSync(otherRepo, { recursive: true, force: true })
      }
    })

    it('retains static async dependencies in TIA coverage when isolate is false', async () => {
      const harness = setupMockChannels({
        isCodeCoverageEnabled: true,
        repositoryRoot: '/repo',
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const plugin = context.projects[0].normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            let afterEnvCompile
            plugin.setup({
              onAfterEnvironmentCompile (cb) { afterEnvCompile = cb },
            })

            const initialMap = JSON.stringify({
              version: 3,
              sources: ['../src/eager.js'],
              names: [],
              mappings: 'AAAA',
            })
            const lazyMap = JSON.stringify({
              version: 3,
              sources: ['../src/cached-dynamic.js'],
              names: [],
              mappings: 'AAAA',
            })
            afterEnvCompile({
              environment: { name: 'node' },
              stats: {
                compilation: {
                  name: 'node',
                  outputOptions: { path: '/repo/dist' },
                  assets: {
                    'suite.js': { source: () => 'export const a = 1\n' },
                    'suite.js.map': { source: () => initialMap },
                    'lazy.js': { source: () => 'export const b = 2\n' },
                    'lazy.js.map': { source: () => lazyMap },
                  },
                  options: { entry: { suite: { import: ['/repo/suite.test.js'] } } },
                  entrypoints: new Map([
                    ['suite', {
                      getFiles: () => ['suite.js'],
                      getChildren: () => [{ getFiles: () => ['lazy.js'] }],
                    }],
                  ]),
                },
              },
            })

            const reporter = context.reporters[0]
            reporter.onTestFileResult({
              project: 'node',
              testPath: '/repo/suite.test.js',
              status: 'passed',
              meta: { __ddTestOptV8Coverage: [{ url: 'file:///repo/dist/suite.js', offsets: [0] }] },
              results: [{ name: 'uses cached dynamic dep', testPath: '/repo/suite.test.js', status: 'passed' }],
            })
          },
        }

        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { isolate: false },
          projects: [
            { name: 'node', environmentName: 'node', rootPath: '/repo', normalizedConfig: { isolate: false } },
          ],
        })

        assert.strictEqual(harness.recorded.suiteFinishes.length, 1)
        const coveredFiles = harness.recorded.suiteFinishes[0].coverageFiles
        assert.ok(coveredFiles.includes(path.normalize('/repo/src/eager.js')))
        assert.ok(coveredFiles.includes(path.normalize('/repo/src/cached-dynamic.js')))
      } finally {
        harness.cleanup()
      }
    })

    it('keeps static async coverage in the selected build environment when a derived env has no async chunks', () => {
      const resolver = createSourceMapCoverageResolver('/repo')
      const makeMap = src => JSON.stringify({ version: 3, sources: [src], names: [], mappings: 'AAAA' })
      resolver.registerAsset('/repo/dist/source-eager.js', 'const a = 1', makeMap('../src/source-eager.js'))
      resolver.registerAsset('/repo/dist/source-async.js', 'const b = 2', makeMap('../src/source-async.js'))
      resolver.registerAsset('/repo/dist/derived-eager.js', 'const c = 3', makeMap('../src/derived-eager.js'))

      resolver.registerEntryAssets(
        '/repo/shared.test.js',
        ['/repo/dist/source-eager.js'],
        'source-env',
        ['/repo/dist/source-async.js']
      )
      resolver.registerEntryAssets(
        '/repo/shared.test.js',
        ['/repo/dist/derived-eager.js'],
        'derived-env',
        []
      )

      const files = resolver.getStaticEntryFiles('/repo/shared.test.js', ['derived-env', 'source-env'])
      assert.ok(files.includes(path.normalize('/repo/src/derived-eager.js')))
      assert.ok(!files.includes(path.normalize('/repo/src/source-async.js')))
    })

    it('preserves Attempt to Fix skips after a passing repeat', async () => {
      const harness = setupMockChannels({
        isTestManagementEnabled: true,
        testManagementTests: {
          rstest: {
            'skip-after-pass.test.ts': {
              'passes then skips': { properties: { attempt_to_fix: true } },
            },
          },
        },
      })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            reporter.onTestFileResult({
              testPath: '/repo/skip-after-pass.test.ts',
              status: 'skipped',
              results: [
                {
                  name: 'passes then skips',
                  testPath: '/repo/skip-after-pass.test.ts',
                  status: 'skipped',
                  meta: {
                    __ddTestOptMeta: { mode: 'attempt_to_fix', isAttemptToFix: true },
                    __ddTestOptAttempts: [
                      { status: 'pass', startTime: 100, finishTime: 105, retryIndex: 0 },
                      { status: 'skip', startTime: 110, finishTime: 112, retryIndex: 1 },
                    ],
                  },
                },
              ],
            })
          },
        }
        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        assert.strictEqual(harness.recorded.tests.length, 2)
        assert.strictEqual(harness.recorded.tests[0].outcome, 'pass')
        assert.strictEqual(harness.recorded.tests[1].outcome, 'skip')
        assert.strictEqual(harness.recorded.tests[1].finalStatus, 'skip')
        assert.strictEqual(harness.recorded.tests[1].attemptToFixPassed, undefined)
        assert.strictEqual(harness.recorded.suiteFinishes[0].status, 'skip')
        assert.strictEqual(harness.recorded.sessions[0].status, 'skip')
      } finally {
        harness.cleanup()
      }
    })

    it('applies TIA empty-project override and publishes skipped suites for later compiler groups', async () => {
      const harness = setupMockChannels({
        isSuitesSkippingEnabled: true,
        skippableSuites: ['node-a.test.ts', 'node-b.test.ts'],
        repositoryRoot: '/repo',
      })
      try {
        const nodeA = {
          name: 'node-a',
          environmentName: 'node-a',
          rootPath: '/repo',
          normalizedConfig: { passWithNoTests: false },
          runtimeConfig: { passWithNoTests: false },
        }
        const nodeB = {
          name: 'node-b',
          environmentName: 'node-b',
          rootPath: '/repo',
          normalizedConfig: { passWithNoTests: false },
          runtimeConfig: { passWithNoTests: false },
        }
        const browserProject = {
          name: 'browser',
          environmentName: 'browser',
          rootPath: '/repo',
          normalizedConfig: { passWithNoTests: false, browser: { enabled: true } },
          runtimeConfig: { passWithNoTests: false },
        }

        const exportsObj = {
          async runTests (context) {
            const plugin = nodeA.normalizedConfig.plugins.find(
              p => p.name === 'datadog:rstest-tia-coverage-sourcemaps'
            )
            let modifyRspackConfigHandler
            let beforeCreateCompiler
            plugin.setup({
              modifyRspackConfig ({ handler }) { modifyRspackConfigHandler = handler },
              onBeforeCreateCompiler (cb) { beforeCreateCompiler = cb },
            })

            const entryA = { a: '/repo/node-a.test.ts' }
            modifyRspackConfigHandler({ entry: entryA }, { environment: { name: 'node-a' } })
            beforeCreateCompiler()

            const entryB = { b: '/repo/node-b.test.ts' }
            modifyRspackConfigHandler({ entry: entryB }, { environment: { name: 'node-b' } })
            beforeCreateCompiler()

            assert.strictEqual(Object.keys(entryA).length, 0)
            assert.strictEqual(Object.keys(entryB).length, 0)
            assert.strictEqual(nodeA.normalizedConfig.passWithNoTests, true)
            assert.strictEqual(nodeB.normalizedConfig.passWithNoTests, true)
            assert.strictEqual(nodeB.runtimeConfig.passWithNoTests, true)
            assert.strictEqual(browserProject.normalizedConfig.passWithNoTests, false)
            assert.strictEqual(context.normalizedConfig.passWithNoTests, false)
          },
        }

        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: { passWithNoTests: false },
          projects: [nodeA, nodeB, browserProject],
        })

        assert.deepStrictEqual(harness.recorded.itrSkippedSuites, ['node-a.test.ts', 'node-b.test.ts'])
      } finally {
        harness.cleanup()
      }
    })

    it('keeps terminal unindexed result.errors separate from earlier duplicate retryErrors', async () => {
      const harness = setupMockChannels({ repositoryRoot: '/repo' })
      try {
        const exportsObj = {
          async runTests (context) {
            const reporter = context.reporters[0]
            reporter.onTestFileResult({
              testPath: '/repo/terminal-retry.test.ts',
              status: 'failed',
              results: [
                {
                  name: 'distinct terminal failure',
                  testPath: '/repo/terminal-retry.test.ts',
                  status: 'failed',
                  retryCount: 1,
                  retryErrors: [{ message: 'first attempt duplicate error' }],
                  errors: [{ message: 'distinct terminal error' }],
                  meta: {
                    __ddTestOptMeta: { mode: 'normal' },
                    __ddTestOptAttempts: [
                      {
                        status: 'fail',
                        startTime: 100,
                        finishTime: 110,
                        retryIndex: 0,
                        runnerRetryCount: 0,
                        error: { message: 'first attempt error' },
                      },
                    ],
                  },
                },
              ],
            })
          },
        }

        instrumentRunTests(exportsObj)
        await exportsObj.runTests({
          command: 'run',
          version: '1.0.0',
          rootPath: '/repo',
          reporters: [],
          normalizedConfig: {},
          projects: [{ name: 'rstest', rootPath: '/repo', normalizedConfig: {} }],
        })

        assert.strictEqual(harness.recorded.tests.length, 2)
        assert.strictEqual(harness.recorded.tests[0].error.message, 'first attempt error')
        assert.strictEqual(harness.recorded.tests[1].error.message, 'distinct terminal error')
      } finally {
        harness.cleanup()
      }
    })
  })

  describe('RstestPlugin diagnostic channel handlers', () => {
    function createPluginHarness (exporterOverrides = {}) {
      let spanSeq = 0
      const startedSpans = []
      const uploadedReports = []
      const flushCalls = []
      const metadataTags = []
      const coveragePayloads = []

      const makeSpan = (name, options) => {
        const id = String(++spanSeq)
        const tags = { ...(options?.tags || {}) }
        const span = {
          name,
          tags,
          finished: false,
          finishTime: undefined,
          setTag (key, value) { tags[key] = value },
          finish (time) {
            span.finished = true
            span.finishTime = time
          },
          context () {
            return {
              _traceId: id,
              _spanId: id,
              _trace: { startTime: 0, ticks: 0, origin: '', started: [] },
              getTag (key) { return tags[key] },
              getTags () { return tags },
              toTraceId () { return id },
              toSpanId () { return id },
            }
          },
        }
        startedSpans.push(span)
        return span
      }

      const fakeTracer = {
        _exporter: {
          addMetadataTags (tags, sessionId) { metadataTags.push({ tags, sessionId }) },
          exportCoverage (payload) { coveragePayloads.push(payload) },
          flush (cb) {
            flushCalls.push(true)
            cb?.()
          },
          uploadCoverageReport (payload, cb) {
            uploadedReports.push(payload)
            cb?.()
          },
          ...exporterOverrides,
        },
        startSpan: makeSpan,
        extract () { return { _trace: { startTime: 0, ticks: 0, origin: '', started: [] } } },
      }

      const plugin = new RstestPlugin(fakeTracer, {
        testOptimization: {},
        tracing: {},
      })
      plugin.configure({ enabled: true }, false)
      plugin.testEnvironmentMetadata = { 'test.framework': 'rstest' }
      plugin.repositoryRoot = '/repo'
      plugin.codeOwnersEntries = null
      plugin.testConfiguration = { gitRoot: '/repo' }

      return {
        plugin,
        startedSpans,
        uploadedReports,
        flushCalls,
        metadataTags,
        coveragePayloads,
        cleanup () {
          plugin.configure({ enabled: false }, false)
        },
      }
    }

    it('handles suite errors, test finish-time/pass/skip/error channels, and faulty EFD session finish', () => {
      const harness = createPluginHarness()
      try {
        const sessionSpan = harness.plugin.tracer.startSpan('rstest.test_session')
        const moduleSpan = harness.plugin.tracer.startSpan('rstest.test_module')
        harness.plugin.testSessionSpan = sessionSpan
        harness.plugin.testModuleSpan = moduleSpan

        const suiteCtx = {
          testSuiteAbsolutePath: '/repo/sample.test.ts',
          frameworkVersion: '1.0.0',
          testSessionSpan: sessionSpan,
          testModuleSpan: moduleSpan,
          isUnskippable: true,
          isForcedToRun: true,
          isCodeCoverageEnabled: true,
          coverageLibrary: 'v8',
          itrCorrelationId: 'corr-1',
          isBrowserMode: true,
          browserDriver: 'playwright',
          browserName: 'chromium',
          browserProjectName: 'web',
          startTime: 100,
        }
        testSuiteStartCh.runStores(suiteCtx, () => {
          const suiteSpan = suiteCtx.currentStore.testSuiteSpan

          const suiteErr = new Error('suite setup crashed')
          testSuiteErrorCh.runStores({ error: suiteErr, currentStore: suiteCtx.currentStore }, () => {})
          assert.strictEqual(suiteSpan.tags.error, suiteErr)
          assert.strictEqual(suiteSpan.tags['test.status'], 'fail')
          // No-op when error or span is missing.
          testSuiteErrorCh.runStores({ currentStore: {} }, () => {})

          // Passing test using recorded finish time and EFD/ATF tags.
          const passCtx = {
            testName: 'passes with metadata',
            testSuiteAbsolutePath: '/repo/sample.test.ts',
            currentStore: suiteCtx.currentStore,
            isRetry: true,
            isRetryReasonEfd: true,
            isNew: true,
            hasDynamicName: true,
            annotations: { mustFail: true, noAutoRetry: true },
            isAttemptToFix: true,
            isQuarantined: true,
            isDisabled: true,
            isModified: true,
            isBrowserMode: true,
            browserDriver: 'playwright',
            browserName: 'chromium',
            browserProjectName: 'web',
            startTime: 105,
          }
          testStartCh.runStores(passCtx, () => {
            const passSpan = passCtx.currentStore.span
            testFinishTimeCh.publish({ span: passSpan, finishTime: 125 })
            testFinishTimeCh.publish({ span: null, finishTime: 130 })
            testPassCh.publish({
              span: passSpan,
              efdAbortReason: 'slow',
              attemptToFixPassed: true,
              finalStatus: 'pass',
            })
            assert.strictEqual(passSpan.finished, true)
            assert.strictEqual(passSpan.finishTime, 125)
            assert.strictEqual(passSpan.tags['test.status'], 'pass')
            assert.strictEqual(passSpan.tags['test.early_flake.abort_reason'], 'slow')
            assert.strictEqual(passSpan.tags['test.test_management.attempt_to_fix_passed'], 'true')
            assert.strictEqual(passSpan.tags['test.final_status'], 'pass')
            testPassCh.publish({ span: null })
          })

          // Skipped test using recorded finish time.
          const skipCtx = {
            testName: 'skipped test',
            testSuiteAbsolutePath: '/repo/sample.test.ts',
            currentStore: suiteCtx.currentStore,
            isRetry: true,
            isRetryReasonAtr: true,
          }
          testStartCh.runStores(skipCtx, () => {
            const skipSpan = skipCtx.currentStore.span
            testFinishTimeCh.publish({ span: skipSpan, finishTime: 140 })
            testSkipCh.publish({
              span: skipSpan,
              skipReason: 'Disabled by Datadog Test Management',
              finalStatus: 'skip',
            })
            assert.strictEqual(skipSpan.finished, true)
            assert.strictEqual(skipSpan.finishTime, 140)
            assert.strictEqual(skipSpan.tags['test.status'], 'skip')
            assert.strictEqual(skipSpan.tags['test.skip_reason'], 'Disabled by Datadog Test Management')
            assert.strictEqual(skipSpan.tags['test.final_status'], 'skip')
            testSkipCh.publish({ span: null })
          })

          // Failing test with full retry/suppression metadata.
          const errCtx = {
            testName: 'failing test',
            testSuiteAbsolutePath: '/repo/sample.test.ts',
            currentStore: suiteCtx.currentStore,
            isRetry: true,
            isRetryReasonAttemptToFix: true,
          }
          testStartCh.runStores(errCtx, () => {
            const errSpan = errCtx.currentStore.span
            const testErr = new Error('boom')
            testFinishTimeCh.publish({ span: errSpan, finishTime: 160 })
            testErrorCh.publish({
              span: errSpan,
              error: testErr,
              efdAbortReason: 'faulty',
              hasFailedAllRetries: true,
              attemptToFixPassed: false,
              failureSuppressionReason: 'quarantine',
              finalStatus: 'fail',
            })
            assert.strictEqual(errSpan.finished, true)
            assert.strictEqual(errSpan.finishTime, 160)
            assert.strictEqual(errSpan.tags['test.status'], 'fail')
            assert.strictEqual(errSpan.tags.error, testErr)
            assert.strictEqual(errSpan.tags['test.early_flake.abort_reason'], 'faulty')
            assert.strictEqual(errSpan.tags['test.has_failed_all_retries'], 'true')
            assert.strictEqual(errSpan.tags['test.test_management.attempt_to_fix_passed'], 'false')
            assert.strictEqual(errSpan.tags['test.failure_suppression_reason'], 'quarantine')
            assert.strictEqual(errSpan.tags['test.final_status'], 'fail')
            testErrorCh.publish({ span: null })
          })

          // External retry reason fallback when isRetry is set with no specific reason flag.
          const extRetryCtx = {
            testName: 'external retry test',
            testSuiteAbsolutePath: '/repo/sample.test.ts',
            currentStore: suiteCtx.currentStore,
            isRetry: true,
          }
          testStartCh.runStores(extRetryCtx, () => {
            const extSpan = extRetryCtx.currentStore.span
            assert.strictEqual(extSpan.tags['test.retry_reason'], 'external')
            testPassCh.publish({ span: extSpan, finishTime: 165 })
          })

          // Suite finish with empty coverageFiles triggers TELEMETRY_CODE_COVERAGE_EMPTY and flush.
          let suiteDone = false
          testSuiteFinishCh.publish({
            testSuiteSpan: suiteSpan,
            status: 'fail',
            coverageFiles: [],
            coverageLibrary: 'v8',
            testSuiteAbsolutePath: '/repo/sample.test.ts',
            repositoryRoot: '/repo',
            finishTime: 170,
            deferFlush: false,
            onDone: () => { suiteDone = true },
          })
          assert.strictEqual(suiteDone, true)
          assert.strictEqual(harness.coveragePayloads.length, 1)
        })

        // Session finish with faulty EFD, requestErrorTags, empty reason, and session error.
        let sessionDone = false
        const sessionErr = new Error('session error')
        sessionFinishCh.publish({
          testSessionSpan: sessionSpan,
          testModuleSpan: moduleSpan,
          status: 'fail',
          error: sessionErr,
          isEarlyFlakeDetectionEnabled: true,
          isEarlyFlakeDetectionFaulty: true,
          isTestManagementTestsEnabled: true,
          requestErrorTags: { 'test.custom_error': 'true' },
          testSessionEmptyReason: 'no_tests',
          onDone: () => { sessionDone = true },
        })
        assert.strictEqual(sessionDone, true)
        assert.strictEqual(sessionSpan.tags['test.early_flake.enabled'], 'true')
        assert.strictEqual(sessionSpan.tags['test.early_flake.abort_reason'], 'faulty')
        assert.strictEqual(sessionSpan.tags['test.test_management.enabled'], 'true')
        assert.strictEqual(sessionSpan.tags['test.custom_error'], 'true')
        assert.strictEqual(sessionSpan.tags.error, sessionErr)
        assert.strictEqual(moduleSpan.tags.error, sessionErr)
      } finally {
        harness.cleanup()
      }
    })

    it('handles ci:rstest:coverage-report across disabled, fallback, empty, unmatched, and matched reports', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-cov-handler-'))
      const harness = createPluginHarness()
      try {
        const covDir = path.join(tmpRoot, 'coverage')
        fs.mkdirSync(covDir, { recursive: true })
        const lcovPath = path.join(covDir, 'lcov.info')
        const coberturaPath = path.join(covDir, 'cobertura-coverage.xml')
        fs.writeFileSync(lcovPath, 'TN:\nSF:src/a.js\nDA:1,1\nend_of_record\n')
        fs.writeFileSync(coberturaPath, '<?xml version="1.0"?><coverage></coverage>\n')

        // Disabled upload (and omitted onDone fallback) does nothing.
        coverageReportCh.publish({
          rootDir: tmpRoot,
          generatedFiles: [lcovPath],
          isCoverageReportUploadEnabled: false,
        })
        assert.strictEqual(harness.uploadedReports.length, 0)

        // Non-array generatedFiles delegates to base CiPlugin#uploadCoverageReports.
        const delegatedCalls = []
        const originalUploadCoverageReports = harness.plugin.uploadCoverageReports
        harness.plugin.uploadCoverageReports = (args) => {
          delegatedCalls.push(args)
          args.onDone?.()
        }
        let fallbackDone = false
        coverageReportCh.publish({
          rootDir: tmpRoot,
          generatedFiles: undefined,
          isCoverageReportUploadEnabled: true,
          testEnvironmentMetadata: { 'git.commit.sha': 'abc' },
          onDone: () => { fallbackDone = true },
        })
        harness.plugin.uploadCoverageReports = originalUploadCoverageReports
        assert.strictEqual(fallbackDone, true)
        assert.strictEqual(delegatedCalls.length, 1)
        assert.strictEqual(delegatedCalls[0].rootDir, tmpRoot)

        // Empty generatedFiles completes immediately without uploading.
        let emptyDone = false
        coverageReportCh.publish({
          rootDir: tmpRoot,
          generatedFiles: [],
          isCoverageReportUploadEnabled: true,
          onDone: () => { emptyDone = true },
        })
        assert.strictEqual(emptyDone, true)
        assert.strictEqual(harness.uploadedReports.length, 0)

        // Unmatched generatedFiles filters out stale reports and skips upload.
        let unmatchedDone = false
        coverageReportCh.publish({
          rootDir: tmpRoot,
          generatedFiles: [path.join(tmpRoot, 'coverage', 'nonexistent.info')],
          isCoverageReportUploadEnabled: true,
          onDone: () => { unmatchedDone = true },
        })
        assert.strictEqual(unmatchedDone, true)
        assert.strictEqual(harness.uploadedReports.length, 0)

        // Matching discovered reports upload sequentially with run-scoped metadata.
        let matchedDone = false
        const scopedMeta = { 'git.commit.sha': 'def456' }
        coverageReportCh.publish({
          rootDir: tmpRoot,
          generatedFiles: [realpath(lcovPath), realpath(coberturaPath)],
          isCoverageReportUploadEnabled: true,
          testEnvironmentMetadata: scopedMeta,
          onDone: () => { matchedDone = true },
        })
        assert.strictEqual(matchedDone, true)
        assert.strictEqual(harness.uploadedReports.length, 2)
        assert.deepStrictEqual(
          harness.uploadedReports.map(r => r.filePath).sort(),
          [realpath(lcovPath), realpath(coberturaPath)].sort()
        )
        assert.strictEqual(harness.uploadedReports[0].testEnvironmentMetadata, scopedMeta)
      } finally {
        harness.cleanup()
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      }
    })

    it('resolves compiler-relative bundler source maps from project context and keeps bundle-relative paths', () => {
      const repoRoot = '/repo'
      const distFile = '/repo/dist/suite.js'
      const testFile = '/repo/tests/suite.test.ts'
      const rawMap = JSON.stringify({
        version: 3,
        file: 'suite.js',
        sources: [
          'webpack://app/./src/helper.ts',
          'rspack://my-service/./src/service.ts?query=1',
          'webpack://@scope/pkg/./src/scoped.ts',
          'webpack://@scope/src/direct.ts',
          '../src/bundle-relative.ts',
        ],
        mappings: 'AAAA;ACAA;ACAA;ACAA;ACAA',
      })
      const code = 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\nconst e = 5\n'
      const resolver = createSourceMapCoverageResolver(repoRoot)
      resolver.registerAsset(distFile, code, rawMap)
      resolver.registerEntryAssets(testFile, [distFile])

      const expected = [
        '/repo/src/bundle-relative.ts',
        '/repo/src/direct.ts',
        '/repo/src/helper.ts',
        '/repo/src/scoped.ts',
        '/repo/src/service.ts',
      ]
      assert.deepStrictEqual(resolver.getStaticEntryFiles(testFile).sort(), expected)

      const v8Resolved = resolver.resolveCoverageEntries([
        {
          url: `file://${distFile}`,
          offsets: [0, 12, 24, 36, 48],
        },
      ])
      assert.deepStrictEqual(v8Resolved.sort(), expected)

      // Owning sub-project compilerContext resolves ./ and ../ entries relative to the project root,
      // while plain relative entries still resolve relative to the emitted bundle directory.
      const subProjectRoot = '/repo/packages/web'
      const subDistFile = '/repo/packages/web/dist/sub.js'
      const subTestFile = '/repo/packages/web/tests/sub.test.ts'
      const subRawMap = JSON.stringify({
        version: 3,
        file: 'sub.js',
        sources: [
          'webpack://web/./src/widget.ts',
          'webpack://@org/web/../shared/util.ts',
          'webpack:///./src/unscoped.ts',
          '../src/from-dist.ts',
        ],
        mappings: 'AAAA;ACAA;ACAA;ACAA',
      })
      const subCode = 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n'
      resolver.registerAsset(subDistFile, subCode, subRawMap, subProjectRoot)
      resolver.registerEntryAssets(subTestFile, [subDistFile])

      const expectedSub = [
        '/repo/packages/shared/util.ts',
        '/repo/packages/web/src/from-dist.ts',
        '/repo/packages/web/src/unscoped.ts',
        '/repo/packages/web/src/widget.ts',
      ]
      assert.deepStrictEqual(resolver.getStaticEntryFiles(subTestFile).sort(), expectedSub)

      const subV8Resolved = resolver.resolveCoverageEntries([
        {
          url: `file://${subDistFile}`,
          offsets: [0, 12, 24, 36],
        },
      ])
      assert.deepStrictEqual(subV8Resolved.sort(), expectedSub)
    })
  })
})
