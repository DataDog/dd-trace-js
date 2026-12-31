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

const satisfies = require('../../../../../vendor/dist/semifies')

const packageDirectory = resolve(__dirname, 'node_modules', 'test-sca')
const filename = join(packageDirectory, 'index.js')
const source = readFileSync(filename, 'utf8')
const rewriterDirectory = resolve(__dirname, '../../../src/helpers/rewriter')
const LOG = '../../../../../dd-trace/src/log'

/**
 * @param {string[]} names Functions of a file of test-sca, by name or as `Class.method`
 * @param {string} [versionRange]
 * @param {string} [file]
 */
function advisory (names, versionRange = '>=1.0.0 <2.0.0', file = 'index.js') {
  return {
    id: 'GHSA-test',
    lang: 'nodejs',
    dependency_name: 'test-sca',
    package_versions: [versionRange],
    targets: names.map(name => `test-sca/${file}:${name}`),
  }
}

/**
 * @param {string} name Function name or `Class.method`
 * @param {string} [file]
 */
function entryChannel (name, file = 'index.js') {
  return `orchestrion:test-sca:${file}:${name}`
}

/**
 * @param {string} name
 * @param {string|undefined} value
 */
function restoreEnv (name, value) {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

describe('rewriter Runtime SCA targets', () => {
  let scaEnabled
  let cveFile
  let subscriptions

  beforeEach(() => {
    scaEnabled = process.env.DD_APPSEC_SCA_ENABLED
    cveFile = process.env._DD_APPSEC_SCA_CVE_FILE
    process.env.DD_APPSEC_SCA_ENABLED = 'true'
    delete process.env._DD_APPSEC_SCA_CVE_FILE
    subscriptions = []
  })

  afterEach(() => {
    restoreEnv('DD_APPSEC_SCA_ENABLED', scaEnabled)
    restoreEnv('_DD_APPSEC_SCA_CVE_FILE', cveFile)
    for (const [name, subscriber] of subscriptions) channel(name).unsubscribe(subscriber)
  })

  /**
   * @param {Record<string, object>} [stubs] Replacements for modules the Runtime SCA targets require
   */
  function loadTargets (stubs = {}) {
    return proxyquire('../../../src/helpers/rewriter/sca/targets', stubs)
  }

  /**
   * @param {object[]} [records] Bundled CVE data records; the bundled file when omitted
   * @param {Record<string, object>} [scaStubs] Replacements for modules the Runtime SCA rewriter requires
   */
  function createRewriter (records, scaStubs = {}) {
    const targets = loadTargets(records ? { './cve-data.json': { targets: records } } : {})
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

  /**
   * @param {(directory: string) => void} callback
   */
  function withDirectory (callback) {
    const directory = mkdtempSync(join(tmpdir(), 'dd-rewriter-sca-'))
    try {
      callback(directory)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  }

  it('publishes each time a vulnerable function is entered, without changing what it does', async () => {
    const functions = {
      declared: 'declared',
      arrow: 'arrow',
      named: 'named',
      constructor: 'Derived.constructor',
      method: 'Derived.method',
      prototype: 'Legacy.read',
      assigned: 'object.assigned',
      async: 'asyncFunction',
      generator: 'generator',
      throws: 'throws',
    }
    const rewriter = createRewriter([advisory(Object.values(functions))])
    const { declared, arrow, named, Base, Derived, object, Legacy, asyncFunction, generator, throws } =
      load(rewriter.rewrite(source, filename, 'commonjs'))
    const entries = Object.fromEntries(
      Object.entries(functions).map(([key, name]) => [key, record(entryChannel(name))])
    )
    const entryCounts = () => Object.fromEntries(Object.keys(functions).map(key => [key, entries[key].length]))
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
    assert.strictEqual(new Legacy(4).read(), 4)
    assert.strictEqual(object.assigned(5), 5)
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
      prototype: 1,
      assigned: 1,
      async: 1,
      generator: 1,
      throws: 1,
    })
  })

  it('publishes once per call when advisories share a function and its file is rewritten again', () => {
    const rewriter = createRewriter([advisory(['named']), { ...advisory(['named'], '>=1.2.0'), id: 'GHSA-other' }])
    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { named } = load(rewriter.rewrite(rewritten, filename, 'commonjs'))
    const entries = record(entryChannel('named'))

    named(1)

    assert.strictEqual(entries.length, 1)
  })

  it('publishes on its own channel when channel names differ only in punctuation', () => {
    const rewriter = createRewriter([advisory(['object.assigned', 'object$assigned'])])
    const { object, object$assigned } = load(rewriter.rewrite(source, filename, 'commonjs'))
    const dotted = record(entryChannel('object.assigned'))
    const dollar = record(entryChannel('object$assigned'))

    object.assigned(1)
    object$assigned(2)

    assert.strictEqual(dotted.length, 1)
    assert.strictEqual(dollar.length, 1)
  })

  it('matches a function name where the function is defined, not where another object gets that property', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([advisory(['assigned'])])
    const { object } = load(rewriter.rewrite(source, filename, 'commonjs'))
    const entries = record(entryChannel('assigned'))

    object.assigned(1)

    assert.strictEqual(entries.length, 0)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['index.js:assigned'],
    }])
  })

  it('matches a named function expression by its own name', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([advisory(['vulnerable'])])
    const code = 'module.exports = function vulnerable (value) {\n  return value\n}\n'
    const vulnerable = load(rewriter.rewrite(code, filename, 'commonjs'))
    const entries = record(entryChannel('vulnerable'))

    assert.strictEqual(vulnerable(1), 1)

    assert.strictEqual(entries.length, 1)
    assert.deepStrictEqual(failures, [])
  })

  it('publishes from every definition of a vulnerable function, not only the first one in the file', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const names = ['declared', 'variable', 'object.assigned', 'Legacy.read', 'Model.update']
    const rewriter = createRewriter([advisory(names)])
    const code = [
      'const fallback = false',
      'function scope () {',
      '  function declared () {}',
      '  function Model () {}',
      '}',
      'function declared (value) { return value }',
      'let variable',
      'if (fallback) { variable = () => 0 } else { variable = value => value }',
      'const object = {}',
      'object.assigned = () => 0',
      'object.assigned = value => value',
      'function Legacy () {}',
      'if (fallback) { Legacy.prototype.read = () => 0 } else { Legacy.prototype.read = value => value }',
      'class Model {',
      '  static update () { return 0 }',
      '  update (value) { return value }',
      '}',
      'module.exports = { declared, variable, object, Legacy, Model }',
    ].join('\n')
    const { declared, variable, object, Legacy, Model } = load(rewriter.rewrite(code, filename, 'commonjs'))
    const entries = names.map(name => record(entryChannel(name)))

    assert.strictEqual(declared(1), 1)
    assert.strictEqual(variable(2), 2)
    assert.strictEqual(object.assigned(3), 3)
    assert.strictEqual(new Legacy().read(4), 4)
    assert.strictEqual(new Model().update(5), 5)

    assert.deepStrictEqual(entries.map(({ length }) => length), [1, 1, 1, 1, 1])
    assert.deepStrictEqual(failures, [])
  })

  it('leaves targets untouched when Runtime SCA is disabled', () => {
    process.env.DD_APPSEC_SCA_ENABLED = 'false'
    const rewriter = createRewriter([advisory(['declared'])])

    assert.strictEqual(rewriter.rewrite(source, filename, 'commonjs'), source)
  })

  it('leaves versions outside the vulnerable range untouched', () => {
    const rewriter = createRewriter([advisory(['declared'], '>=2.0.0')])

    assert.strictEqual(rewriter.rewrite(source, filename, 'commonjs'), source)
  })

  it('publishes the vulnerable functions it could not rewrite when the module is evaluated', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    // The class matches, but the method is not defined in its body.
    const rewriter = createRewriter([advisory(['declared', 'missing', 'Derived.undefinedMethod'])])
    const entries = record(entryChannel('declared'))

    const { declared } = load(rewriter.rewrite(source, filename, 'commonjs'))
    declared('a')

    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['index.js:missing', 'index.js:Derived.undefinedMethod'],
    }])
    assert.strictEqual(entries.length, 1)
  })

  it('keeps the original code and publishes every vulnerable function when none of them is found', () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    // The class query of `Derived.missing` matches the class itself, though no method is instrumented.
    const rewriter = createRewriter([advisory(['missing', 'Derived.missing'])])

    const rewritten = rewriter.rewrite(source, filename, 'commonjs')
    const { arrow } = load(rewritten)

    assert.strictEqual(rewritten.slice(0, source.length), source)
    assert.strictEqual(arrow(2), 4)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'index.js',
      channelNames: ['index.js:missing', 'index.js:Derived.missing'],
    }])
  })

  it('keeps the original code when the transformer no longer declares its diagnostics channel import', () => {
    const { publishEntry } = require('../../../src/helpers/rewriter/sca/entry')
    const failures = record('dd-trace:sca:rewrite:failed')
    const rewriter = createRewriter([advisory(['declared', 'arrow'])], {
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
      channelNames: ['index.js:declared', 'index.js:arrow'],
    }])
  })

  it('publishes every vulnerable function when the rewrite fails after instrumenting some of them', () => {
    const { publishEntry } = require('../../../src/helpers/rewriter/sca/entry')
    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record(entryChannel('declared'))
    const rewriter = createRewriter([advisory(['declared', 'arrow'])], {
      // `declared` is instrumented before the transform of `arrow` throws.
      './entry': {
        publishEntry (state, ...args) {
          if (state.channelName === 'index.js:arrow') throw new Error('transform failed')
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
      channelNames: ['index.js:declared', 'index.js:arrow'],
    }])
  })

  it('rewrites targets of scoped packages, also from Windows paths', () => {
    const scopedFilename = resolve(__dirname, 'node_modules', '@test-sca', 'scoped', 'lib', 'index.js')
    const scopedSource = readFileSync(scopedFilename, 'utf8')
    const rewriter = createRewriter([{
      ...advisory([], '>=1.0.0'),
      dependency_name: '@test-sca/scoped',
      targets: ['@test-sca/scoped/lib/index.js:scoped'],
    }])
    const entries = record('orchestrion:@test-sca/scoped:lib/index.js:scoped')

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
    const rewriter = createRewriter([advisory(['missing']), advisory(['missing'], '>=1.0.0', 'index.mjs')])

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
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.js', channelNames: ['index.js:missing'] },
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.mjs', channelNames: ['index.mjs:missing'] },
    ])
  })

  it('rewrites an ES module target once when its rewritten source comes back', async () => {
    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record(entryChannel('declared', 'index.mjs'))
    const esmFilename = join(packageDirectory, 'index.mjs')
    const rewriter = createRewriter([advisory(['declared', 'missing'], '>=1.0.0', 'index.mjs')])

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
      { moduleName: 'test-sca', version: '1.2.3', filePath: 'index.mjs', channelNames: ['index.mjs:missing'] },
    ])
  })

  it('rewrites as an ES module the ES module that require() loads without a format', function () {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    if (!process.features.require_module) this.skip()

    const failures = record('dd-trace:sca:rewrite:failed')
    const entries = record(entryChannel('declared', 'untyped-esm.js'))
    const esmFilename = join(packageDirectory, 'untyped-esm.js')
    const rewriter = createRewriter([advisory(['declared', 'missing'], '>=1.0.0', 'untyped-esm.js')])
    const esmSource = 'export function declared (value) {\n  return value\n}\n'

    const { declared } = load(rewriter.rewrite(esmSource, esmFilename, undefined), esmFilename)

    assert.strictEqual(declared(1), 1)
    assert.strictEqual(entries.length, 1)
    assert.deepStrictEqual(failures, [{
      moduleName: 'test-sca',
      version: '1.2.3',
      filePath: 'untyped-esm.js',
      channelNames: ['untyped-esm.js:missing'],
    }])
  })

  describe('CVE data', () => {
    const lodashCveData = resolve(__dirname, 'fixtures', 'lodash-cve-data.json')

    it('replaces the bundled CVE data with the file in _DD_APPSEC_SCA_CVE_FILE', () => {
      process.env._DD_APPSEC_SCA_CVE_FILE = lodashCveData
      const { getScaInstrumentations } = loadTargets({ './cve-data.json': { targets: [advisory(['declared'])] } })

      const versionRanges = {}
      for (const { module: { name, versionRange }, channelName, functionQuery, astQuery } of getScaInstrumentations()) {
        assert.ok(functionQuery ? functionQuery.functionName === 'template' : astQuery.includes('[id.name="template"]'))
        versionRanges[`${name}:${channelName}`] = versionRange
      }

      assert.deepStrictEqual(Object.keys(versionRanges), [
        'lodash:lodash.js:template',
        'lodash:lodash.underscore.js:template',
        'lodash:dist/lodash.js:template',
        'lodash:dist/lodash.compat.js:template',
        'lodash:dist/lodash.underscore.js:template',
        'lodash:dist/lodash.legacy.js:template',
        'lodash:dist/lodash.mobile.js:template',
        'lodash:index.js:template',
        'lodash:string/template.js:template',
        'lodash:template.js:template',
        'lodash-es:string/template.js:template',
        'lodash-es:template.js:template',
        'lodash.template:index.js:template',
      ])
      // Both advisories list lodash.js and template.js, with different fixed versions.
      const lodashJs = versionRanges['lodash:lodash.js:template']
      const templateJs = versionRanges['lodash:template.js:template']
      for (const [version, expected] of [
        ['0.10.0', true], ['2.4.2', true], ['3.10.1', false],
        ['4.17.15', true], ['4.17.16', false], ['4.17.17', true], ['4.17.23', true], ['4.18.0', false],
      ]) {
        assert.strictEqual(satisfies(version, lodashJs), expected, `lodash.js ${version}`)
      }
      for (const [version, expected] of [['3.10.1', false], ['4.17.16', true], ['4.17.23', true], ['4.18.0', false]]) {
        assert.strictEqual(satisfies(version, templateJs), expected, `template.js ${version}`)
      }
    })

    it('rewrites the targets of the file in _DD_APPSEC_SCA_CVE_FILE', () => {
      withDirectory(directory => {
        const file = join(directory, 'cve-data.json')
        writeFileSync(file, JSON.stringify({ targets: [advisory(['declared'])] }))
        process.env._DD_APPSEC_SCA_CVE_FILE = file
        const rewriter = createRewriter()
        const entries = record(entryChannel('declared'))

        const { declared } = load(rewriter.rewrite(source, filename, 'commonjs'))
        declared('a')

        assert.strictEqual(entries.length, 1)
      })
    })

    it('loads no targets when the file in _DD_APPSEC_SCA_CVE_FILE cannot be used', () => {
      withDirectory(directory => {
        const invalidJson = join(directory, 'invalid.json')
        const withoutRecords = join(directory, 'without-records.json')
        writeFileSync(invalidJson, '{')
        writeFileSync(withoutRecords, '{"entries":[]}')

        for (const file of [join(directory, 'missing.json'), directory, invalidJson, withoutRecords, '']) {
          const warnings = []
          process.env._DD_APPSEC_SCA_CVE_FILE = file
          const { getScaInstrumentations } = loadTargets({
            './cve-data.json': { targets: [advisory(['declared'])] },
            [LOG]: { warn: (...args) => warnings.push(args), debug () {} },
          })

          assert.deepStrictEqual(getScaInstrumentations(), [], file)
          assert.strictEqual(warnings.length, 1, file)
          assert.strictEqual(warnings[0][1], file)
        }
      })
    })

    it('skips the records and targets it cannot use', () => {
      const skipped = []
      const valid = advisory(['declared'])
      const { getScaInstrumentations } = loadTargets({
        './cve-data.json': {
          targets: [
            null,
            { ...valid, lang: 'python' },
            { ...valid, id: undefined },
            { ...valid, package_versions: [] },
            { ...valid, targets: 'test-sca/index.js:declared' },
            {
              ...valid,
              targets: [
                'test-sca/index.js',
                'test-sca/:declared',
                'other/index.js:declared',
                'test-sca/index.js:object.assigned.call',
                'test-sca/index.js:not-a-name',
                'test-sca/index.js:arrow',
              ],
            },
          ],
        },
        [LOG]: { warn () {}, debug: (...args) => skipped.push(args) },
      })

      const channelNames = new Set(getScaInstrumentations().map(({ channelName }) => channelName))
      assert.deepStrictEqual([...channelNames], ['index.js:arrow'])
      assert.strictEqual(skipped.length, 8)
    })

    it('leaves out the targets in files that are APM rewrite targets', () => {
      const [modulePath, name] = Object.entries(require('../../../src/helpers/rewriter/targets.json'))[0]
      const { getScaInstrumentations } = loadTargets({
        './cve-data.json': {
          targets: [advisory(['declared']), { ...advisory([]), dependency_name: name, targets: [`${modulePath}:run`] }],
        },
      })

      const moduleNames = new Set(getScaInstrumentations().map(({ module }) => module.name))
      assert.deepStrictEqual([...moduleNames], ['test-sca'])
    })

    it('loads no targets when the bundled CVE data has no records', () => {
      const warnings = []
      const { getScaInstrumentations, getScaRewriteTarget } = loadTargets({
        './cve-data.json': { advisories: [], '@noCallThru': true },
        [LOG]: { warn: (...args) => warnings.push(args), debug () {} },
      })

      // The ES module loader hook looks up every dependency it loads.
      assert.strictEqual(getScaRewriteTarget('file:///app/node_modules/any/index.mjs'), undefined)
      assert.deepStrictEqual(getScaInstrumentations(), [])
      assert.deepStrictEqual(warnings, [['Runtime SCA found no CVE data records in %s', 'bundled CVE data']])
    })

    it('converts every target of the bundled CVE data without skipping any', () => {
      const messages = []
      const { getScaInstrumentations } = loadTargets({
        [LOG]: { warn: (...args) => messages.push(args), debug: (...args) => messages.push(args) },
      })
      const { targets: records } = require('../../../src/helpers/rewriter/sca/cve-data.json')
      const expected = new Set(records.flatMap(({ dependency_name: name, targets }) =>
        targets.map(target => `${name}:${target.slice(name.length + 1)}`)
      ))

      const converted = new Set(
        getScaInstrumentations().map(({ module, channelName }) => `${module.name}:${channelName}`)
      )

      // A skipped record or target, including one in a file that the APM rewrite owns, logs why.
      assert.deepStrictEqual(messages, [])
      assert.deepStrictEqual(converted, expected)
    })
  })

  describe('in the ES module loader hooks', () => {
    const tablePath = join(rewriterDirectory, 'sca', 'cve-data.json')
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
      withDirectory(directory => {
        const cveData = join(directory, 'cve-data.json')
        writeFileSync(cveData, JSON.stringify({ targets: [advisory(['declared'], '>=1.0.0', 'index.mjs')] }))

        runWithLoader(`
          const other = await load('file:///app/node_modules/example/index.mjs', { format: 'module' }, nextLoad('export {}'))
          assert.strictEqual(other.source, 'export {}')

          const { source } = await load(targetUrl, { format: 'module' }, nextLoad(targetSource))
          const rewritten = join(${JSON.stringify(directory)}, 'index.mjs')
          writeFileSync(rewritten, source)

          const { channel } = require('dc-polyfill')
          let entries = 0
          channel(${JSON.stringify(entryChannel('declared', 'index.mjs'))}).subscribe(() => { entries++ })
          const { declared } = await import(pathToFileURL(rewritten).href)

          assert.strictEqual(declared(1), 1)
          assert.strictEqual(entries, 1)
        `, { ...process.env, DD_APPSEC_SCA_ENABLED: 'true', _DD_APPSEC_SCA_CVE_FILE: cveData })
      })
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
})
