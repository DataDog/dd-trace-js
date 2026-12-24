'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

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
  createSourceMapCoverageResolver,
  getRstestTestName,
  globPatternToRegExp,
  isRepositorySourceFile,
  mapRstestStatus,
  normalizeRstestError,
  stripDatadogBootstrapFromNodeOptions,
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
    it('maps Rstest statuses to Datadog statuses', () => {
      assert.strictEqual(mapRstestStatus('pass'), 'pass')
      assert.strictEqual(mapRstestStatus('fail'), 'fail')
      assert.strictEqual(mapRstestStatus('skip'), 'skip')
      assert.strictEqual(mapRstestStatus('todo'), 'skip')
      assert.strictEqual(mapRstestStatus(undefined), 'skip')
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
})
