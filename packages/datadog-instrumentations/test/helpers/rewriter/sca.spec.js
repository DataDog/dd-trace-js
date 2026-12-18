'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const Module = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')

const { getScaInstrumentations } = require('../../../src/helpers/rewriter/sca/targets')
const { getRewriteTarget } = require('../../../src/helpers/rewriter/targets')

const packageDirectory = resolve(__dirname, 'node_modules', 'test-sca')
const filename = join(packageDirectory, 'index.js')
const source = readFileSync(filename, 'utf8')
const rewriterDirectory = resolve(__dirname, '../../../src/helpers/rewriter')

/**
 * @param {string} channelName
 * @param {object} functionQuery
 * @param {string} [versionRange]
 */
function entry (channelName, functionQuery, versionRange = '>=1.0.0 <2.0.0') {
  return { module: { name: 'test-sca', versionRange, filePath: 'index.js' }, functionQuery, channelName }
}

describe('rewriter Runtime SCA targets', () => {
  let scaEnabled
  let subscriptions

  beforeEach(() => {
    scaEnabled = process.env.DD_APPSEC_SCA_ENABLED
    process.env.DD_APPSEC_SCA_ENABLED = 'true'
    subscriptions = []
  })

  afterEach(() => {
    if (scaEnabled === undefined) {
      delete process.env.DD_APPSEC_SCA_ENABLED
    } else {
      process.env.DD_APPSEC_SCA_ENABLED = scaEnabled
    }
    for (const [name, subscriber] of subscriptions) channel(name).unsubscribe(subscriber)
  })

  /**
   * @param {object[]} table
   * @param {Record<string, object>} [scaStubs] Replacements for modules the Runtime SCA rewriter requires
   */
  function createRewriter (table, scaStubs = {}) {
    const targets = proxyquire('../../../src/helpers/rewriter/sca/targets', { './instrumentations.json': table })
    const scaRewriter = proxyquire('../../../src/helpers/rewriter/sca', { './targets': targets, ...scaStubs })
    return proxyquire('../../../src/helpers/rewriter', { './sca/targets': targets, './sca': scaRewriter })
  }

  /**
   * @param {string} code
   * @param {string} [file]
   */
  function load (code, file = filename) {
    const mod = new Module(file, module)
    mod.filename = file
    mod.paths = Module._nodeModulePaths(dirname(file))
    mod._compile(code, file)
    return mod.exports
  }

  /**
   * @param {string} name
   */
  function record (name) {
    const messages = []
    const subscriber = message => messages.push(message)
    channel(name).subscribe(subscriber)
    subscriptions.push([name, subscriber])
    return messages
  }

  it('publishes each time a vulnerable function is entered, without changing what it does', async () => {
    const names = ['declared', 'arrow', 'named', 'constructor', 'method', 'property', 'async', 'generator', 'throws']
    const rewriter = createRewriter([
      entry('declared', { functionName: 'declared' }),
      entry('arrow', { expressionName: 'arrow' }),
      entry('named', { expressionName: 'named' }),
      entry('constructor', { className: 'Derived' }),
      entry('method', { className: 'Derived', methodName: 'method' }),
      entry('property', { methodName: 'property' }),
      entry('async', { functionName: 'asyncFunction' }),
      entry('generator', { functionName: 'generator' }),
      entry('throws', { functionName: 'throws' }),
    ])
    const { declared, arrow, named, Base, Derived, object, asyncFunction, generator, throws } =
      load(rewriter.rewrite(source, filename, 'commonjs'))
    const entries = Object.fromEntries(names.map(name => [name, record(`orchestrion:test-sca:${name}`)]))
    const entryCounts = () => Object.fromEntries(names.map(name => [name, entries[name].length]))
    const receiver = {}

    assert.deepStrictEqual(declared.call(receiver, 'a', 'b'), [receiver, 'a', 2])
    // The function keeps its own 'use strict' directive.
    assert.deepStrictEqual(declared('a'), [undefined, 'a', 1])
    assert.strictEqual(arrow(2), 4)
    assert.strictEqual(named(3), 3)
    const instance = new Derived(1)
    assert.ok(instance instanceof Base)
    assert.strictEqual(instance.derived, true)
    assert.strictEqual(instance.method(2), 3)
    assert.strictEqual(object.property(5), 5)
    const promise = asyncFunction(6)
    assert.strictEqual(entries.async.length, 1)
    assert.strictEqual(await promise, 6)
    const iterator = generator()
    assert.strictEqual(entries.generator.length, 0)
    assert.deepStrictEqual(iterator.next(), { value: 1, done: false })
    assert.throws(() => throws(), { message: 'boom' })

    assert.deepStrictEqual(entryCounts(), {
      declared: 2,
      arrow: 1,
      named: 1,
      constructor: 1,
      method: 1,
      property: 1,
      async: 1,
      generator: 1,
      throws: 1,
    })
  })

  it('publishes once per call and channel when a target is rewritten again', () => {
    // Several advisories can point at the same function.
    const rewriter = createRewriter([
      entry('named', { expressionName: 'named' }),
      entry('named-again', { expressionName: 'named' }),
    ])
    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { named } = load(rewriter.rewrite(rewritten, filename, 'commonjs'))
    const entries = record('orchestrion:test-sca:named')
    const entriesAgain = record('orchestrion:test-sca:named-again')

    named(1)

    assert.strictEqual(entries.length, 1)
    assert.strictEqual(entriesAgain.length, 1)
  })

  it('publishes on its own channel when channel names differ only in punctuation', () => {
    const rewriter = createRewriter([
      entry('same-name', { functionName: 'declared' }),
      entry('same_name', { expressionName: 'arrow' }),
    ])
    const { declared, arrow } = load(rewriter.rewrite(source, filename, 'commonjs'))
    const hyphenated = record('orchestrion:test-sca:same-name')
    const underscored = record('orchestrion:test-sca:same_name')

    declared('a')
    arrow(2)

    assert.strictEqual(hyphenated.length, 1)
    assert.strictEqual(underscored.length, 1)
  })

  it('leaves targets untouched when Runtime SCA is disabled', () => {
    process.env.DD_APPSEC_SCA_ENABLED = 'false'
    const rewriter = createRewriter([entry('declared', { functionName: 'declared' })])

    assert.strictEqual(rewriter.rewrite(source, filename, 'commonjs'), source)
  })

  it('leaves versions outside the vulnerable range untouched', () => {
    const rewriter = createRewriter([entry('declared', { functionName: 'declared' }, '>=2.0.0')])

    assert.strictEqual(rewriter.rewrite(source, filename, 'commonjs'), source)
  })

  it('publishes the vulnerable functions it could not rewrite when the module is evaluated', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([
      entry('declared', { functionName: 'declared' }),
      entry('missing', { functionName: 'missing' }),
      // The class matches, but the method is not defined in its body.
      entry('undefined-method', { className: 'Derived', methodName: 'undefinedMethod' }),
    ])
    const entries = record('orchestrion:test-sca:declared')

    const { declared } = load(rewriter.rewrite(source, filename, 'commonjs'))
    declared('a')

    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['missing', 'undefined-method'],
    }])
    assert.strictEqual(entries.length, 1)
  })

  it('keeps the original code and publishes every vulnerable function when none of them is found', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([entry('missing', { functionName: 'missing' })])

    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { arrow } = load(rewritten)

    assert.strictEqual(rewritten.slice(0, source.length), source)
    assert.strictEqual(arrow(2), 4)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['missing'],
    }])
  })

  it('keeps the original code when the transformer no longer declares its diagnostics channel import', () => {
    const { publishEntry } = require('../../../src/helpers/rewriter/sca/entry')
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([
      entry('declared', { functionName: 'declared' }),
      entry('arrow', { expressionName: 'arrow' }),
    ], {
      // Stands in for a code-transformer version that renames or drops the import this transform builds on.
      './entry': {
        publishEntry: (state, ...args) =>
          publishEntry({ ...state, transforms: { ...state.transforms, tracingChannelImport () {} } }, ...args),
      },
    })

    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { arrow } = load(rewritten)

    assert.strictEqual(rewritten.slice(0, source.length), source)
    assert.strictEqual(arrow(2), 4)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['declared', 'arrow'],
    }])
  })

  it('publishes every vulnerable function when the rewrite fails after instrumenting some of them', () => {
    const { publishEntry } = require('../../../src/helpers/rewriter/sca/entry')
    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record('orchestrion:test-sca:declared')
    const rewriter = createRewriter([
      entry('declared', { functionName: 'declared' }),
      entry('arrow', { expressionName: 'arrow' }),
    ], {
      // `declared` is instrumented before the transform of `arrow` throws.
      './entry': {
        publishEntry (state, ...args) {
          if (state.channelName === 'arrow') throw new Error('transform failed')
          return publishEntry(state, ...args)
        },
      },
    })

    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { declared } = load(rewritten)
    declared('a')

    assert.strictEqual(rewritten.slice(0, source.length), source)
    assert.strictEqual(entries.length, 0)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['declared', 'arrow'],
    }])
  })

  it('rewrites targets of scoped packages, also from Windows paths', () => {
    const scopedFilename = resolve(__dirname, 'node_modules', '@test-sca', 'scoped', 'lib', 'index.js')
    const scopedSource = readFileSync(scopedFilename, 'utf8')
    const rewriter = createRewriter([{
      module: { name: '@test-sca/scoped', versionRange: '>=1.0.0', filePath: 'lib/index.js' },
      functionQuery: { functionName: 'scoped' },
      channelName: 'scoped',
    }])
    const entries = record('orchestrion:@test-sca/scoped:scoped')

    const { scoped } = load(rewriter.rewrite(scopedSource, scopedFilename, 'commonjs'), scopedFilename)
    const windowsFilename = scopedFilename.replaceAll('/', '\\')
    const { scoped: scopedFromWindowsPath } =
      load(rewriter.rewrite(scopedSource, windowsFilename, 'commonjs'), scopedFilename)

    scoped(1)
    assert.strictEqual(entries.length, 1)
    scopedFromWindowsPath(1)
    assert.strictEqual(entries.length, 2)
  })

  it('publishes the failures of targets that end in a line comment without a newline', async () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const esmFilename = join(packageDirectory, 'index.mjs')
    const trailer = '\n//# sourceMappingURL=index.js.map'
    const rewriter = createRewriter([
      entry('missing', { functionName: 'missing' }),
      {
        module: { name: 'test-sca', versionRange: '>=1.0.0', filePath: 'index.mjs' },
        functionQuery: { functionName: 'missing' },
        channelName: 'missing-esm',
      },
    ])

    load(rewriter.rewrite(source.trimEnd() + trailer, filename, 'commonjs'))
    const directory = mkdtempSync(join(tmpdir(), 'dd-rewriter-sca-'))
    try {
      const rewritten = join(directory, 'index.mjs')
      const esmSource = readFileSync(esmFilename, 'utf8').trimEnd() + trailer
      writeFileSync(rewritten, rewriter.rewrite(esmSource, esmFilename, 'module'))
      await import(pathToFileURL(rewritten).href)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }

    assert.deepStrictEqual(failures, [
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.js', channelNames: ['missing'] },
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.mjs', channelNames: ['missing-esm'] },
    ])
  })

  it('rewrites an ES module target once when its rewritten source comes back', async () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record('orchestrion:test-sca:declared')
    const esmFilename = join(packageDirectory, 'index.mjs')
    const target = { name: 'test-sca', versionRange: '>=1.0.0', filePath: 'index.mjs' }
    const rewriter = createRewriter([
      { module: target, functionQuery: { functionName: 'declared' }, channelName: 'declared' },
      { module: target, functionQuery: { functionName: 'missing' }, channelName: 'missing-esm' },
    ])

    // Under synchronous hooks, require() hands the hook's rewritten ES module to Module#_compile as well.
    const rewritten = rewriter.rewrite(readFileSync(esmFilename, 'utf8'), esmFilename, 'module')
    assert.strictEqual(rewriter.rewrite(rewritten, esmFilename, 'module'), rewritten)

    const directory = mkdtempSync(join(tmpdir(), 'dd-rewriter-sca-'))
    try {
      const file = join(directory, 'index.mjs')
      writeFileSync(file, rewritten)
      const { declared } = await import(pathToFileURL(file).href)
      declared(1)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }

    assert.strictEqual(entries.length, 1)
    assert.deepStrictEqual(failures, [
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.mjs', channelNames: ['missing-esm'] },
    ])
  })

  it('rewrites as an ES module the ES module that require() loads without a format', function () {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    if (!process.features.require_module) this.skip()

    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record('orchestrion:test-sca:declared')
    const esmFilename = join(packageDirectory, 'untyped-esm.js')
    const target = { name: 'test-sca', versionRange: '>=1.0.0', filePath: 'untyped-esm.js' }
    const rewriter = createRewriter([
      { module: target, functionQuery: { functionName: 'declared' }, channelName: 'declared' },
      { module: target, functionQuery: { functionName: 'missing' }, channelName: 'missing' },
    ])
    const esmSource = 'export function declared (value) {\n  return value\n}\n'

    const { declared } = load(rewriter.rewrite(esmSource, esmFilename, undefined), esmFilename)

    assert.strictEqual(declared(1), 1)
    assert.strictEqual(entries.length, 1)
    assert.deepStrictEqual(failures, [
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'untyped-esm.js', channelNames: ['missing'] },
    ])
  })

  describe('in the ES module loader hooks', () => {
    const tablePath = join(rewriterDirectory, 'sca', 'instrumentations.json')
    const defaultsPath = resolve(__dirname, '../../../../dd-trace/src/config/defaults.js')
    const targetFilename = join(packageDirectory, 'index.mjs')
    const targetSource = readFileSync(targetFilename, 'utf8')

    /**
     * Runs an ES module script in a new process, with the loader's `load` hook and the paths above in scope.
     *
     * @param {string} script
     * @param {Record<string, string|undefined>} env
     */
    function runWithLoader (script, env) {
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict'
        import { writeFileSync } from 'node:fs'
        import { createRequire } from 'node:module'
        import { join } from 'node:path'
        import { pathToFileURL } from 'node:url'

        const require = createRequire(import.meta.url)
        const tablePath = ${JSON.stringify(tablePath)}
        const defaultsPath = ${JSON.stringify(defaultsPath)}
        const targetUrl = ${JSON.stringify(pathToFileURL(targetFilename).href)}
        const targetSource = ${JSON.stringify(targetSource)}
        const { load } = await import(${JSON.stringify(pathToFileURL(join(rewriterDirectory, 'loader.mjs')).href)})
        const nextLoad = source => () => ({ format: 'module', source })

        ${script}
      `], { cwd: resolve(__dirname, '../../../../..'), encoding: 'utf8', env })

      assert.strictEqual(result.status, 0, result.stderr)
    }

    it('rewrites targets and leaves other modules untouched', () => {
      const table = [{
        module: { name: 'test-sca', versionRange: '>=1.0.0', filePath: 'index.mjs' },
        functionQuery: { functionName: 'declared' },
        channelName: 'declared',
      }]

      runWithLoader(`
        const exports = ${JSON.stringify(table)}
        require.cache[tablePath] = { id: tablePath, filename: tablePath, loaded: true, exports }

        const other = await load('file:///app/node_modules/example/index.mjs', { format: 'module' }, nextLoad('export {}'))
        assert.strictEqual(other.source, 'export {}')

        const { source } = await load(targetUrl, { format: 'module' }, nextLoad(targetSource))
        const rewritten = join(${JSON.stringify(mkdtempSync(join(tmpdir(), 'dd-rewriter-sca-')))}, 'index.mjs')
        writeFileSync(rewritten, source)

        const { channel } = require('dc-polyfill')
        let entries = 0
        channel('orchestrion:test-sca:declared').subscribe(() => { entries++ })
        const { declared } = await import(pathToFileURL(rewritten).href)

        assert.strictEqual(declared(1), 1)
        assert.strictEqual(entries, 1)
      `, { ...process.env, DD_APPSEC_SCA_ENABLED: 'true' })
    })

    it('loads neither the SCA table nor the configuration defaults when Runtime SCA is disabled', () => {
      runWithLoader(`
        const { source } = await load(targetUrl, { format: 'module' }, nextLoad(targetSource))

        assert.strictEqual(source, targetSource)
        assert.strictEqual(tablePath in require.cache, false, 'the SCA table was loaded')
        assert.strictEqual(defaultsPath in require.cache, false, 'the configuration defaults were loaded')
      `, { ...process.env, DD_APPSEC_SCA_ENABLED: undefined })
    })
  })

  it('lists no APM rewrite target', () => {
    for (const { module: { name, filePath } } of getScaInstrumentations()) {
      assert.strictEqual(getRewriteTarget(`/app/node_modules/${name}/${filePath}`), undefined, `${name}/${filePath}`)
    }
  })
})
