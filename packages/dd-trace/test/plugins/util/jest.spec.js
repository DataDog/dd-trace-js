'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { describe, it } = require('mocha')

const {
  getFormattedJestTestParameters,
  getJestSuitesToRun,
  removeSeedSuffixFromTestName,
} = require('../../../src/plugins/util/jest')

describe('removeSeedSuffixFromTestName', () => {
  it('removes seed suffixes', () => {
    assert.strictEqual(
      removeSeedSuffixFromTestName('property passes (with seed=1234)'),
      'property passes'
    )
    assert.strictEqual(
      removeSeedSuffixFromTestName('property passes (with seed=-1234)'),
      'property passes'
    )
    assert.strictEqual(
      removeSeedSuffixFromTestName('property passes (with seed=1234) '),
      'property passes'
    )
  })

  it('only removes the seed suffix at the end of the name', () => {
    assert.strictEqual(
      removeSeedSuffixFromTestName('property (with seed=1234) keeps running'),
      'property (with seed=1234) keeps running'
    )
  })
})

describe('getFormattedJestTestParameters', () => {
  it('returns formatted parameters for arrays', () => {
    const result = getFormattedJestTestParameters([[[1, 2], [3, 4]]])
    assert.deepStrictEqual(result, [[1, 2], [3, 4]])
  })

  it('returns formatted parameters for strings', () => {
    const result = getFormattedJestTestParameters([['\n    a    | b    | expected\n    '], 1, 2, 3, 3, 5, 8, 0, 1, 1])
    assert.deepStrictEqual(
      result,
      [{ a: 1, b: 2, expected: 3 }, { a: 3, b: 5, expected: 8 }, { a: 0, b: 1, expected: 1 }]
    )
  })

  it('does not crash for invalid inputs', () => {
    const resultUndefined = getFormattedJestTestParameters(undefined)
    const resultEmptyArray = getFormattedJestTestParameters([])
    const resultObject = getFormattedJestTestParameters({})
    const resultNonStringHeader = getFormattedJestTestParameters([[1, 2], 3])
    const resultNullHeader = getFormattedJestTestParameters([null, 1])
    const resultPrimitiveHeader = getFormattedJestTestParameters([123, 1])
    assert.deepStrictEqual(resultEmptyArray, undefined)
    assert.deepStrictEqual(resultUndefined, undefined)
    assert.deepStrictEqual(resultObject, undefined)
    assert.strictEqual(resultNonStringHeader, undefined)
    assert.strictEqual(resultNullHeader, undefined)
    assert.strictEqual(resultPrimitiveHeader, undefined)
  })
})

describe('getJestSuitesToRun', () => {
  it('returns filtered suites', () => {
    const skippableSuites = [
      'src/unit.spec.js',
      'src/integration.spec.js',
    ]
    const tests = [
      { path: '/workspace/dd-trace-js/src/unit.spec.js' },
      { path: '/workspace/dd-trace-js/src/integration.spec.js' },
      { path: '/workspace/dd-trace-js/src/e2e.spec.js' },
    ]
    const rootDir = '/workspace/dd-trace-js'

    const { suitesToRun } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(suitesToRun, [{ path: '/workspace/dd-trace-js/src/e2e.spec.js' }])
  })

  it('returns filtered suites when paths are windows like', () => {
    const skippableSuites = [
      'src/unit.spec.js',
      'src/integration.spec.js',
    ]
    const tests = [
      { path: `C:${path.sep}temp${path.sep}dd-trace-js${path.sep}src${path.sep}unit.spec.js` },
      { path: `C:${path.sep}temp${path.sep}dd-trace-js${path.sep}src${path.sep}integration.spec.js` },
      { path: `C:${path.sep}temp${path.sep}dd-trace-js${path.sep}src${path.sep}e2e.spec.js` },
    ]
    const rootDir = `C:${path.sep}temp${path.sep}dd-trace-js`

    const { suitesToRun } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(suitesToRun, [
      { path: `C:${path.sep}temp${path.sep}dd-trace-js${path.sep}src${path.sep}e2e.spec.js` },
    ])
  })

  it('normalizes legacy Windows separators in skippable suites', () => {
    const skippableSuites = [
      'src\\unit.spec.js',
      'src\\integration.spec.js',
    ]
    const rootDir = path.join(path.sep, 'workspace', 'dd-trace-js')
    const tests = [
      { path: path.join(rootDir, 'src', 'unit.spec.js') },
      { path: path.join(rootDir, 'src', 'integration.spec.js') },
      { path: path.join(rootDir, 'src', 'e2e.spec.js') },
    ]

    const { suitesToRun } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(suitesToRun, [{ path: path.join(rootDir, 'src', 'e2e.spec.js') }])
  })

  it('preserves repository-relative matches and falls back to project-relative matches', () => {
    const repositoryRoot = path.join(path.sep, 'workspace', 'dd-trace-js')
    const projectRoot = path.join(repositoryRoot, 'packages', 'project')
    const skippableSuites = [
      'packages/project/unit.spec.js',
      'integration.spec.js',
    ]
    const tests = [
      { path: path.join(projectRoot, 'unit.spec.js') },
      { path: path.join(projectRoot, 'integration.spec.js') },
      { path: path.join(projectRoot, 'e2e.spec.js') },
    ]

    const { skippedSuites, suitesToRun } = getJestSuitesToRun(
      skippableSuites,
      tests,
      repositoryRoot,
      projectRoot
    )

    assert.deepStrictEqual(skippedSuites, [
      'packages/project/unit.spec.js',
      'integration.spec.js',
    ])
    assert.deepStrictEqual(suitesToRun, [{ path: path.join(projectRoot, 'e2e.spec.js') }])
  })

  it('uses each test project root for fallback matches', () => {
    const repositoryRoot = path.join(path.sep, 'workspace', 'dd-trace-js')
    const firstProjectRoot = path.join(repositoryRoot, 'packages', 'first')
    const secondProjectRoot = path.join(repositoryRoot, 'packages', 'second')
    const skippableSuites = ['test/unit.spec.js']
    const tests = [
      {
        path: path.join(firstProjectRoot, 'test', 'unit.spec.js'),
        context: { config: { rootDir: firstProjectRoot } },
      },
      {
        path: path.join(secondProjectRoot, 'test', 'unit.spec.js'),
        context: { config: { rootDir: secondProjectRoot } },
      },
    ]

    const { skippedSuites, suitesToRun } = getJestSuitesToRun(
      skippableSuites,
      tests,
      repositoryRoot,
      firstProjectRoot
    )

    assert.deepStrictEqual(skippedSuites, ['test/unit.spec.js', 'test/unit.spec.js'])
    assert.deepStrictEqual(suitesToRun, [])
  })

  it('returns filtered suites when paths are relative', () => {
    const skippableSuites = [
      '../../src/unit.spec.js',
      '../../src/integration.spec.js',
    ]
    const tests = [
      { path: '/workspace/dd-trace-js/src/unit.spec.js' },
      { path: '/workspace/dd-trace-js/src/integration.spec.js' },
      { path: '/workspace/dd-trace-js/src/e2e.spec.js' },
    ]
    const rootDir = '/workspace/dd-trace-js/config/root-config'

    const { suitesToRun } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(suitesToRun, [
      { path: '/workspace/dd-trace-js/src/e2e.spec.js' },
    ])
  })

  it('returns the list of skipped suites', () => {
    const skippableSuites = [
      'src/unit.spec.js',
      'src/integration.spec.js',
      'src/not-in-the-repo-so-will-not-show-up-in-skipped-suites.js',
    ]
    const tests = [
      { path: '/workspace/dd-trace-js/src/unit.spec.js' },
      { path: '/workspace/dd-trace-js/src/integration.spec.js' },
      { path: '/workspace/dd-trace-js/src/e2e.spec.js' },
    ]
    const rootDir = '/workspace/dd-trace-js'

    const { skippedSuites } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(skippedSuites, [
      'src/unit.spec.js',
      'src/integration.spec.js',
    ])
  })

  it('takes unskippable into account', () => {
    const skippableSuites = [
      'fixtures/jest/test-to-skip.js',
      'fixtures/jest/test-unskippable.js',
    ]
    const tests = [
      { path: path.join(__dirname, './fixtures/jest/test-to-run.js') },
      { path: path.join(__dirname, './fixtures/jest/test-to-skip.js') },
      { path: path.join(__dirname, './fixtures/jest/test-unskippable.js') },
    ]
    const rootDir = __dirname

    const { suitesToRun, skippedSuites } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(suitesToRun, [
      {
        path: path.join(__dirname, './fixtures/jest/test-to-run.js'),
      },
      {
        path: path.join(__dirname, './fixtures/jest/test-unskippable.js'),
      },
    ])
    assert.deepStrictEqual(skippedSuites, [
      'fixtures/jest/test-to-skip.js',
    ])
  })

  it('returns hasUnskippableSuites if there is a unskippable suite', () => {
    const skippableSuites = []
    const tests = [
      {
        path: path.join(__dirname, './fixtures/jest/test-to-run.js'),
        context: { config: { testEnvironmentOptions: {} } },
      },
      {
        path: path.join(__dirname, './fixtures/jest/test-unskippable.js'),
        context: { config: { testEnvironmentOptions: {} } },
      },
    ]
    const rootDir = __dirname

    const { hasUnskippableSuites, hasForcedToRunSuites } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.strictEqual(hasUnskippableSuites, true)
    assert.strictEqual(hasForcedToRunSuites, false)
  })

  it('returns hasForcedToRunSuites if there is a forced to run suite', () => {
    const skippableSuites = ['fixtures/jest/test-unskippable.js']
    const tests = [
      {
        path: path.join(__dirname, './fixtures/jest/test-to-run.js'),
        context: { config: { testEnvironmentOptions: {} } },
      },
      {
        path: path.join(__dirname, './fixtures/jest/test-unskippable.js'),
        context: { config: { testEnvironmentOptions: {} } },
      },
    ]
    const rootDir = __dirname

    const { hasUnskippableSuites, hasForcedToRunSuites } = getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.strictEqual(hasUnskippableSuites, true)
    assert.strictEqual(hasForcedToRunSuites, true)
  })

  it('adds extra `testEnvironmentOptions` if suite is unskippable or forced to run', () => {
    const skippableSuites = ['fixtures/jest/test-unskippable.js']
    // tests share a config object
    const globalConfig = { testEnvironmentOptions: {} }
    const tests = [
      {
        path: path.join(__dirname, './fixtures/jest/test-to-run.js'),
        context: { config: globalConfig },
      },
      {
        path: path.join(__dirname, './fixtures/jest/test-unskippable.js'),
        context: { config: globalConfig },
      },
    ]
    const rootDir = __dirname

    getJestSuitesToRun(skippableSuites, tests, rootDir)
    assert.deepStrictEqual(
      globalConfig.testEnvironmentOptions._ddUnskippable,
      JSON.stringify({ 'fixtures/jest/test-unskippable.js': true })
    )
    assert.deepStrictEqual(
      globalConfig.testEnvironmentOptions._ddForcedToRun,
      JSON.stringify({ 'fixtures/jest/test-unskippable.js': true })
    )
  })

  it('adds repository and project relative metadata for fallback matches', () => {
    const skippableSuites = ['fixtures/jest/test-unskippable.js']
    const config = { testEnvironmentOptions: {} }
    const test = {
      path: path.join(__dirname, './fixtures/jest/test-unskippable.js'),
      context: { config },
    }
    const repositoryRoot = path.dirname(__dirname)

    getJestSuitesToRun(skippableSuites, [test], repositoryRoot, __dirname)

    const expectedMetadata = JSON.stringify({
      'util/fixtures/jest/test-unskippable.js': true,
      'fixtures/jest/test-unskippable.js': true,
    })
    assert.strictEqual(config.testEnvironmentOptions._ddUnskippable, expectedMetadata)
    assert.strictEqual(config.testEnvironmentOptions._ddForcedToRun, expectedMetadata)
  })
})
