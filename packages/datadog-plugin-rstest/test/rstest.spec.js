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
  getRstestCommand,
  getRstestTestName,
  globPatternToRegExp,
  isDebugEnabled,
  isRepositorySourceFile,
  mapRstestStatus,
  normalizeFilePath,
  normalizeRstestError,
  realpath,
  stripDatadogBootstrapFromNodeOptions,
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
})
