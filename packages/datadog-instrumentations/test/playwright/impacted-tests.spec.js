'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { channel } = require('dc-polyfill')
const proxyquire = require('proxyquire').noPreserveCache()

const repositoryRoot = path.resolve(__dirname, 'repo')
const rootDir = path.join(repositoryRoot, 'tests')
const spec = path.join(rootDir, 'selected.spec.js')
const source = path.join(repositoryRoot, 'shared', 'cases.js')
const modifiedFiles = { 'shared/cases.js': [7] }

/**
 * @param {string} version
 * @param {object[]} tests
 * @param {{ enabled?: boolean, response?: object }} [options]
 */
async function runDiscovery (version, tests, { enabled = true, response = { modifiedFiles } } = {}) {
  const hooks = new Map()
  const channels = new Map()
  const subscribers = new Map()
  proxyquire('../../src/playwright', {
    './helpers/instrument': {
      '@noCallThru': true,
      addHook: ({ name, file }, hook) => {
        if (name === 'playwright') hooks.set(file, hook)
      },
      channel: name => {
        const isolated = channel(Symbol(name))
        channels.set(name, isolated)
        return isolated
      },
      tracingChannel: name => ({ subscribe: handlers => subscribers.set(name, handlers) }),
    },
  })

  const events = []
  channels.get('ci:playwright:library-configuration').subscribe(({ onDone }) => {
    onDone({ repositoryRoot, libraryConfig: { isImpactedTestsEnabled: enabled } })
  })
  channels.get('ci:playwright:modified-files').subscribe(({ candidateFiles, onDone }) => {
    events.push(candidateFiles)
    queueMicrotask(() => onDone(response))
  })
  channels.get('ci:playwright:test:is-modified').subscribe(({ filePath, location, modifiedFiles, onDone }) => {
    events.push({ filePath, location, modifiedFiles })
    onDone(false)
  })

  const rootSuite = { allTests: () => tests }
  const config = { config: { rootDir, reporter: [] }, projects: [] }
  const run = async () => {
    events.push('discovery')
    if (version === '1.60.0') {
      // Bundled Playwright populates testRun and awaits the result returned by Orchestrion.
      const ctx = { arguments: [{ rootSuite }], result: undefined }
      subscribers.get('orchestrion:playwright:createRootSuite').asyncEnd(ctx)
      assert.strictEqual(await ctx.result, undefined)
    } else {
      const result = version === '1.38.0' ? rootSuite : { rootSuite, topLevelProjects: [] }
      const hookLoader = hooks.get('lib/runner/loadUtils.js')
      const loader = hookLoader({ createRootSuite: async () => result })
      assert.strictEqual(await loader.createRootSuite(), result)
    }
    events.push('dispatch')
    return 'passed'
  }

  if (version === '1.38.0') {
    class Runner {
      _config = config
      runAllTests () { return run() }
    }
    const hookRunner = hooks.get('lib/runner/runner.js')
    hookRunner({ Runner }, version)
    await new Runner().runAllTests()
  } else {
    const testRunner = { get runAllTestsWithConfig () { return run } }
    const hookRunner = hooks.get('lib/runner/testRunner.js')
    const hookIndex = hooks.get('lib/runner/index.js')
    const runner = version === '1.60.0'
      ? hookIndex({ get testRunner () { return testRunner } }, version).testRunner
      : hookRunner(testRunner, version)
    await runner.runAllTestsWithConfig(config)
  }
  return events
}

describe('Playwright impacted test discovery', () => {
  for (const version of ['1.38.0', '1.56.0', '1.60.0']) {
    it(`scopes the patch to selected suites and imported declarations before dispatch (${version})`, async () => {
      const tests = [
        { _requireFile: spec, location: { file: source, line: 6 } },
        { _requireFile: spec, location: { file: source, line: 10 } },
        { _requireFile: path.join(rootDir, 'no-location.spec.js') },
        { location: { file: path.join(rootDir, 'source-only.js') } },
      ]
      assert.deepStrictEqual(await runDiscovery(version, tests), [
        'discovery',
        ['tests/selected.spec.js', 'shared/cases.js', 'tests/no-location.spec.js', 'tests/source-only.js'],
        ...tests.map(({ _requireFile: filePath, location }) => ({ filePath, location, modifiedFiles })),
        'dispatch',
      ])
    })
  }

  for (const [scenario, tests] of [['an empty shard', []], ['tests without paths', [{}]]]) {
    it(`does not request an unscoped patch for ${scenario}`, async () => {
      assert.deepStrictEqual(await runDiscovery('1.60.0', tests), ['discovery', 'dispatch'])
    })
  }

  it('does not request a patch when impacted tests are disabled', async () => {
    const events = await runDiscovery('1.38.0', [{ _requireFile: spec }], { enabled: false })
    assert.deepStrictEqual(events, ['discovery', 'dispatch'])
  })

  it('continues discovery without impact data when the scoped request fails', async () => {
    const response = { err: new Error('Git unavailable') }
    const events = await runDiscovery('1.60.0', [{ _requireFile: spec }], { response })
    assert.deepStrictEqual(events, ['discovery', ['tests/selected.spec.js'], 'dispatch'])
  })
})
