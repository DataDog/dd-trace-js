'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { extname, join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { createContext, runInContext } = require('node:vm')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')
const ts = require('typescript')
const proxyquire = require('proxyquire').noCallThru().noPreserveCache()

const log = require('../../dd-trace/src/log')
const observeRetryConfig = require('../../datadog-plugin-cypress/src/retry-config-observer')
const {
  installManualSupportFile,
  installSupportFile,
  wrapCliConfigFileOptions,
  wrapConfig,
} = require('../src/cypress-config')

describe('Cypress before:run handlers', () => {
  const setupChannel = channel('ci:cypress:setup-node-events')
  let project, resolved, handlers, register, cleanup

  beforeEach(() => {
    project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-before-run-'))
    resolved = { projectRoot: project, supportFile: false, isInteractive: false }
    handlers = {}
    register = cleanup = undefined
  })

  afterEach(async () => {
    if (register) setupChannel.unsubscribe(register)
    resolved.isInteractive = false
    try {
      if (cleanup) cleanup()
      else await handlers['after:run']?.({})
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  /**
   * Register the same hooks through the automatic or manual plugin entry point.
   * @param {string} mode
   * @param {(details: object) => unknown} first
   * @param {(details: object) => unknown} datadog
   * @param {(details: object) => unknown} [last]
   */
  function setupHandlers (mode, first, datadog, last = () => {}) {
    if (mode === 'auto') {
      register = payload => {
        payload.registerBeforeRun(datadog)
        payload.on('after:run', payload.cleanupWrapper)
        cleanup = payload.cleanupWrapper
        payload.registered = true
      }
      setupChannel.subscribe(register)
    }
    const config = wrapConfig({
      e2e: {
        setupNodeEvents (on) {
          on('before:run', first)
          if (mode === 'manual') {
            on('before:run', datadog)
            on('after:spec', () => {})
            on('after:run', () => {})
            on('task', {
              'dd:testSuiteStart': () => {},
              'dd:beforeEach': () => {},
              'dd:afterEach': () => {},
              'dd:addTags': () => {},
            })
          }
          on('before:run', last)
        },
      },
    })
    config.e2e.setupNodeEvents((event, handler) => { handlers[event] = handler }, resolved)
  }

  it('preserves user handlers when Datadog instrumentation is inactive', async () => {
    const calls = []
    const details = { cypressVersion: '14.5.4' }
    const datadog = sinon.spy()
    setupHandlers('disabled', async runDetails => {
      await Promise.resolve()
      calls.push(['first', runDetails])
    }, datadog, runDetails => calls.push(['second', runDetails]))

    await handlers['before:run'](details)

    assert.deepStrictEqual(calls, [['first', details], ['second', details]])
    sinon.assert.notCalled(datadog)
  })

  for (const mode of ['auto', 'manual']) {
    it(`does not call later handlers after the first user handler rejects (${mode})`, async () => {
      const rejection = new Error('before-run rejected')
      const first = sinon.stub().rejects(rejection)
      const datadog = sinon.spy()
      const last = sinon.spy()
      const details = { cypressVersion: '14.5.4' }
      setupHandlers(mode, first, datadog, last)

      await assert.rejects(handlers['before:run'](details), error => error === rejection)

      sinon.assert.calledOnceWithExactly(first, details)
      sinon.assert.notCalled(last)
      sinon.assert.notCalled(datadog)
    })

    for (const isInteractive of [false, true]) {
      for (const failingHandler of ['user', 'datadog']) {
        it(`retains interactive support after setup fails (${mode}, interactive=${isInteractive}, ${failingHandler})`,
          async () => {
            const rejection = new Error('before-run rejected')
            let shouldFail = true
            const datadogHandler = sinon.spy(() => {
              if (shouldFail && failingHandler === 'datadog') throw rejection
            })
            resolved.isInteractive = isInteractive
            setupHandlers(mode, () => {
              if (shouldFail && failingHandler === 'user') throw rejection
            }, datadogHandler)

            assert.ok(fs.existsSync(resolved.supportFile))
            await assert.rejects(handlers['before:run']({}), error => error === rejection)
            assert.strictEqual(fs.existsSync(resolved.supportFile), isInteractive)
            if (isInteractive) {
              shouldFail = false
              datadogHandler.resetHistory()
              await handlers['before:run']({})
              sinon.assert.calledOnce(datadogHandler)
              await handlers['after:run']({})
              assert.ok(fs.existsSync(resolved.supportFile))
            }
          })
      }
    }
  }
})

describe('Cypress retry accessor receivers', () => {
  for (const [key, value, nested] of [
    ['runMode', 2, false], ['openMode', 1, false],
    ['experimentalStrategy', 'detect-flake-but-always-fail', false],
    ['maxRetries', 2, true], ['stopIfAnyPassed', true, true],
  ]) {
    it(`preserves the native Node accessor receiver for ${key}`, () => {
      let reads = 0
      class RetrySettings {
        #value = value
        constructor () {
          Object.defineProperty(this, key, {
            enumerable: true,
            get () { reads++; return this.#value },
          })
        }
      }
      const raw = new RetrySettings()
      assert.strictEqual(raw[key], value)
      const config = { retries: nested ? { experimentalOptions: raw } : raw }
      const observer = observeRetryConfig(config, () => {})
      try {
        const observed = nested ? config.retries.experimentalOptions : config.retries
        assert.strictEqual(observed[key], value)
        assert.strictEqual(reads, 2)
      } finally {
        observer.stop(false)
      }
    })
  }
})

describe('Cypress partial retry JSON handoff', () => {
  for (const conversion of ['root', 'nested', 'scalar', 'scalar-zero', 'omitted', 'plain', 'nested-plain']) {
    it(`uses one wire occurrence for fresh partial retries (${conversion})`, async () => {
      const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
      const plugin = new CypressPlugin()
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-partial-json-'))
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      let wire
      let reads = 0
      process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
      const tracer = {
        _tracer: {
          _config: { isServiceUserProvided: false },
          _exporter: {
            getLibraryConfiguration: (_config, callback) => callback(null, {
              isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
            }),
          },
        },
      }
      const initial = conversion.startsWith('nested')
        ? {
            runMode: true,
            openMode: false,
            experimentalStrategy: 'detect-flake-but-always-fail',
            experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
          }
        : { runMode: 2, openMode: 0 }
      const resolved = { projectRoot: project, supportFile: false, version: '14.5.4', retries: initial }
      const partial = conversion.endsWith('plain')
        ? conversion === 'plain' ? { openMode: 1 } : { stopIfAnyPassed: true }
        : {
            toJSON () {
              reads++
              if (conversion === 'omitted') return undefined
              if (conversion === 'scalar-zero') return 0
              if (conversion === 'scalar') return 3 + reads
              return { [conversion === 'nested' ? 'maxRetries' : 'runMode']: 3 + reads }
            },
          }
      const wrapped = wrapConfig({
        e2e: {
          async setupNodeEvents (_on, config) {
            await plugin.init(tracer, config)
            return { retries: conversion.startsWith('nested') ? { experimentalOptions: partial } : partial }
          },
        },
      })
      try {
        const result = await wrapped.e2e.setupNodeEvents(() => {}, resolved)
        process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: result }] })
        assert.strictEqual(reads, conversion.endsWith('plain') ? 0 : 1)
        if (conversion === 'plain') {
          assert.deepStrictEqual(wire.retries, { runMode: 4, openMode: 1 })
          assert.deepStrictEqual(plugin.originalCypressRetries, { runMode: 2, openMode: 1 })
        } else if (conversion === 'nested-plain') {
          assert.deepStrictEqual(wire.retries.experimentalOptions, { maxRetries: 4, stopIfAnyPassed: true })
          assert.deepStrictEqual(plugin.originalCypressRetries, {
            ...initial, experimentalOptions: { maxRetries: 2, stopIfAnyPassed: true },
          })
        } else if (conversion === 'nested') {
          assert.deepStrictEqual(wire.retries.experimentalOptions, { maxRetries: 4 })
          assert.deepStrictEqual(plugin.originalCypressRetries, {
            ...initial, experimentalOptions: { maxRetries: 4, stopIfAnyPassed: false },
          })
        } else if (conversion === 'root') {
          assert.deepStrictEqual(wire.retries, { runMode: 4 })
          assert.deepStrictEqual(plugin.originalCypressRetries, { runMode: 4, openMode: 0 })
        } else if (conversion.startsWith('scalar')) {
          const expected = conversion === 'scalar' ? 4 : 0
          assert.strictEqual(wire.retries, expected)
          assert.strictEqual(plugin.originalCypressRetries, expected)
        } else {
          assert.strictEqual(wire.retries, undefined)
          assert.deepStrictEqual(plugin.originalCypressRetries, initial)
        }
      } finally {
        plugin.retryConfigObserver?.stop(false)
        plugin.stopSetupHandoff?.()
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress returned retry getters', () => {
  for (const asynchronous of [false, true]) {
    it(`uses the once-materialized retry value at IPC (async=${asynchronous})`, async () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-returned-getter-'))
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      const changes = []
      const sent = []
      process.send = message => sent.push(JSON.parse(JSON.stringify(message)))
      const resolved = { projectRoot: project, supportFile: false, retries: 0 }
      const observer = observeRetryConfig(resolved, retries => changes.push(retries))
      const handlers = {}
      let reads = 0
      const returned = { get retries () { return ++reads } }
      const wrapped = wrapConfig({
        e2e: {
          setupNodeEvents: () => asynchronous ? Promise.resolve(returned) : returned,
        },
      })
      try {
        const result = await wrapped.e2e.setupNodeEvents((event, handler) => { handlers[event] = handler }, resolved)
        process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: result }] })
        assert.strictEqual(reads, 1)
        assert.deepStrictEqual(changes, [1])
        assert.strictEqual(sent[0].args[0].setupConfig.retries, 1)
      } finally {
        observer.stop()
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
        await handlers['after:run']?.({})
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress config', () => {
  for (const testingType of ['e2e', 'component']) {
    for (const hasSubscriber of [false, true]) {
      it(`accepts browser teardown declarations when instrumentation is inactive (${testingType}, ` +
        `subscriber=${hasSubscriber})`, async () => {
        const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-noop-'))
        const setupChannel = channel('ci:cypress:setup-node-events')
        const inactiveSubscriber = () => {}
        const handlers = {}
        const resolved = { projectRoot: project, supportFile: false, isInteractive: false }
        if (hasSubscriber) setupChannel.subscribe(inactiveSubscriber)
        try {
          const config = wrapConfig({ [testingType]: {} })
          config[testingType].setupNodeEvents((event, handler) => { handlers[event] = handler }, resolved)

          const tasks = handlers.task
          assert.strictEqual(tasks['dd:testSuiteStart']({ testSuite: 'passing.cy.js' }), null)
          assert.strictEqual(tasks['dd:testDeclarations']({
            testSuite: 'passing.cy.js',
            testAnnotations: [{ title: 'passes', noAutoRetry: true }],
          }), null)
        } finally {
          if (hasSubscriber) setupChannel.unsubscribe(inactiveSubscriber)
          await handlers['after:run']?.({})
          fs.rmSync(project, { recursive: true, force: true })
        }
      })
    }
  }

  it('loads and wraps an ESM config', async () => {
    const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-config-'))
    const configFile = join(project, 'cypress.config.mjs')
    fs.writeFileSync(configFile, `
      const setupNodeEvents = () => {}
      export default {
        marker: 'esm',
        e2e: { setupNodeEvents, originalSetupNodeEvents: setupNodeEvents },
      }
    `)

    const wrapped = wrapCliConfigFileOptions({ project, configFile })
    try {
      const { default: config } = await import(pathToFileURL(wrapped.options.configFile))

      assert.strictEqual(config.marker, 'esm')
      assert.notStrictEqual(config.e2e.setupNodeEvents, config.e2e.originalSetupNodeEvents)
      assert.strictEqual(config.e2e.setupNodeEvents.name, 'ddSetupNodeEvents')
    } finally {
      wrapped.cleanup()
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('loads and wraps a CommonJS config', () => {
    const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-config-'))
    const configFile = join(project, 'cypress.config.cjs')
    fs.writeFileSync(configFile, `
      const setupNodeEvents = () => {}
      module.exports = {
        marker: 'commonjs',
        e2e: { setupNodeEvents, originalSetupNodeEvents: setupNodeEvents },
      }
    `)

    const wrapped = wrapCliConfigFileOptions({ project, configFile })
    try {
      const config = require(wrapped.options.configFile)

      assert.strictEqual(config.marker, 'commonjs')
      assert.notStrictEqual(config.e2e.setupNodeEvents, config.e2e.originalSetupNodeEvents)
      assert.strictEqual(config.e2e.setupNodeEvents.name, 'ddSetupNodeEvents')
    } finally {
      wrapped.cleanup()
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('reports every failed config-wrapper location', () => {
    const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-config-'))
    const configDirectory = join(project, 'config')
    const configFile = join(configDirectory, 'cypress.config.cjs')
    const options = { project, configFile }
    fs.mkdirSync(configDirectory)
    fs.writeFileSync(configFile, 'module.exports = {}')
    const warn = sinon.stub(log, 'warn')
    const openSync = sinon.stub(fs, 'openSync').throws()

    try {
      const wrapped = wrapCliConfigFileOptions(options)

      assert.strictEqual(wrapped.options, options)
      assert.match(warn.firstCall.args[2], /; /)
    } finally {
      openSync.restore()
      warn.restore()
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('Cypress support preprocessors', () => {
  for (const extension of ['js', 'mjs', 'ts', 'tsx']) {
    it(`keeps generated support on the ${extension} preprocessor`, () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-support-language-'))
      const supportFile = join(project, `support.${extension}`)
      const source = "import 'dd-trace/ci/cypress/support'\n"
      fs.writeFileSync(supportFile, source)
      try {
        const files = installSupportFile({ projectRoot: project, supportFile })
        const expected = extension.startsWith('ts') ? `.${extension}` : '.mjs'
        assert.deepStrictEqual(files.map(file => extname(file)), [expected, expected])
        assert.ok(fs.readFileSync(files[1], 'utf8').includes(`import "./support.${extension}"`))
        assert.strictEqual(fs.readFileSync(supportFile, 'utf8'), source)
      } finally {
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress support type checking', () => {
  for (const local of [false, true]) {
    for (const extension of ['ts', 'tsx']) {
      it(`keeps user type checking with generated ${extension} support (local=${local})`, () => {
        const project = fs.mkdtempSync(join(local ? __dirname : tmpdir(), 'dd-cypress-support-types-'))
        const supportFile = join(project, `support.${extension}`)
        // This error must remain visible even when generated SDK code is exempted.
        fs.writeFileSync(supportFile, 'export function userSupport (value) { return value }\n')
        try {
          const files = installSupportFile({
            projectRoot: local ? join(__dirname, '../..') : project,
            supportFile,
          })
          const program = ts.createProgram([...files, supportFile], {
            strict: true,
            noEmit: true,
            types: [],
            skipLibCheck: true,
            allowImportingTsExtensions: true,
            target: ts.ScriptTarget.ES2020,
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            jsx: ts.JsxEmit.Preserve,
          })
          const diagnostics = ts.getPreEmitDiagnostics(program)
          assert.deepStrictEqual(diagnostics.map(({ code, file }) => ({ code, file: file?.fileName })), [
            { code: 7006, file: supportFile },
          ])
        } finally {
          fs.rmSync(project, { recursive: true, force: true })
        }
      })
    }
  }
})

describe('Cypress support initialization ownership', () => {
  for (const local of [false, true]) {
    for (const manualFirst of [false, true]) {
      it(`loads support once per Mocha root (manual first=${manualFirst}, local=${local})`, () => {
        const project = fs.mkdtempSync(join(local ? __dirname : tmpdir(), 'dd-cypress-support-owner-'))
        const originalSupport = join(project, 'support.js')
        const manualSource = fs.readFileSync(join(__dirname, '../../../ci/cypress/support.js'), 'utf8')
        const browserSupport = require.resolve('../../datadog-plugin-cypress/src/support.mjs')
        const originalRead = fs.readFileSync
        fs.writeFileSync(originalSupport, "require('dd-trace/ci/cypress/support')\n")
        const read = sinon.stub(fs, 'readFileSync').callsFake((filename, ...args) => {
          return filename === browserSupport
            ? 'function initializeBrowserSupport () { globalThis.installations++ }'
            : originalRead(filename, ...args)
        })
        try {
          const config = { projectRoot: local ? join(__dirname, '../..') : project, supportFile: originalSupport }
          const files = installSupportFile(config)
          assert.strictEqual(files.length, 2)
          assert.notStrictEqual(config.supportFile, originalSupport)
          assert.strictEqual(installSupportFile(config), undefined)
          assert.strictEqual(fs.readdirSync(project).length, 3)
          let generatedSource = fs.readFileSync(files[0], 'utf8')
          if (local) {
            assert.match(generatedSource, /^import initializeBrowserSupport from /)
            assert.ok(!generatedSource.includes('globalThis.installations++'))
            generatedSource = generatedSource.slice(generatedSource.indexOf('\n') + 1)
          } else {
            assert.ok(generatedSource.includes('globalThis.installations++'))
          }
          let root = {}
          const context = createContext({
            Cypress: { mocha: { getRootSuite: () => root } },
            installations: 0,
            initializeBrowserSupport: () => { context.installations++ },
            require: name => {
              if (name.endsWith('/lifecycle-owner')) return require('../../datadog-plugin-cypress/src/lifecycle-owner')
              return { default: () => { context.installations++ } }
            },
          })
          const automatic = () => runInContext(`(function () {${generatedSource}\n})()`, context)
          const manual = () => runInContext(`(function () {${manualSource}\n})()`, context)
          for (let run = 1; run <= 2; run++) {
            root = {}
            for (const entry of manualFirst ? [manual, automatic, manual] : [automatic, manual, automatic]) entry()
            assert.strictEqual(context.installations, run)
          }
          assert.strictEqual(fs.readFileSync(originalSupport, 'utf8'), "require('dd-trace/ci/cypress/support')\n")
        } finally {
          read.restore()
          fs.rmSync(project, { recursive: true, force: true })
        }
      })
    }
  }

  for (const { version, preload } of [
    { version: '6.7.0', preload: false },
    { version: '10.2.0', preload: false },
    { version: '12.0.0', preload: true },
    { version: '16.2.0', preload: true },
  ]) {
    it(`preloads manual support only with the required Cypress capability (${version})`, () => {
      const install = sinon.spy()
      const config = { version }
      const plugin = proxyquire('../../datadog-plugin-cypress/src/plugin', {
        '../../../version': { DD_MAJOR: 5 },
        '../../dd-trace': { _tracer: {} },
        '../../datadog-instrumentations/src/cypress-config': { installManualSupportFile: install },
        './cypress-plugin': {
          beforeRun () {},
          afterSpec () {},
          afterRun () {},
          getAfterScreenshotHandler () {},
          getTasks () { return {} },
          init (_tracer, resolved) { return resolved },
        },
      })
      assert.strictEqual(plugin(() => {}, config), config)
      assert.strictEqual(install.callCount, Number(preload))
      if (install.called) sinon.assert.calledWithExactly(install, config)
    })
  }
})

describe('Cypress manual setup reply ownership', () => {
  for (const alternate of [false, true]) {
    it(`preserves a frozen partial setup reply and native send arguments (alternate=${alternate})`, () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-support-reply-'))
      const originalSupport = join(project, 'support.js')
      const alternateSupport = join(project, 'alternate.js')
      fs.writeFileSync(originalSupport, '')
      fs.writeFileSync(alternateSupport, '')
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      const returned = {}
      const originalSend = sinon.spy(function () { return returned })
      process.send = originalSend
      let stop
      try {
        const config = { projectRoot: project, supportFile: originalSupport }
        stop = installManualSupportFile(config)
        const supportOwner = Symbol.for('dd-trace.cypress.support-owner')
        assert.deepStrictEqual(config[supportOwner], { path: config.supportFile, deferLifecycle: true })
        const supportSend = process.send
        let observed
        const outer = function (message) {
          observed = message.args[0].setupConfig
          return supportSend.apply(this, arguments)
        }
        process.send = outer
        let supportReads = 0
        const supplied = { retries: Object.freeze({ openMode: 0 }) }
        if (alternate) {
          Object.defineProperty(supplied, 'supportFile', {
            enumerable: true,
            get () { supportReads++; return 'alternate.js' },
          })
        }
        Object.freeze(supplied)
        JSON.stringify(supplied)
        assert.strictEqual(supportReads, Number(alternate))
        supportReads = 0
        const reply = Object.freeze({ setupConfig: supplied, registrations: [] })
        const message = Object.freeze({ event: 'setupTestingType:reply', args: Object.freeze([reply]), marker: 'keep' })
        const receiver = {}
        const handle = {}
        const options = {}
        const callback = () => {}
        assert.strictEqual(process.send.call(receiver, message, handle, options, callback), returned)
        assert.strictEqual(observed, supplied)
        assert.strictEqual(supportReads, Number(alternate))
        const sent = originalSend.firstCall.args[0]
        assert.notStrictEqual(sent, message)
        assert.strictEqual(sent.marker, 'keep')
        assert.strictEqual(sent.args[0].registrations, reply.registrations)
        assert.strictEqual(sent.args[0].setupConfig.retries, supplied.retries)
        assert.strictEqual(originalSend.firstCall.thisValue, receiver)
        assert.deepStrictEqual(originalSend.firstCall.args.slice(1), [handle, options, callback])
        const installedSupport = sent.args[0].setupConfig.supportFile
        assert.deepStrictEqual(sent.args[0].setupConfig[supportOwner],
          { path: installedSupport, deferLifecycle: true })
        assert.ok(fs.existsSync(installedSupport))
        if (alternate) assert.match(fs.readFileSync(installedSupport, 'utf8'), /alternate\.js/)
        else assert.strictEqual(installedSupport, config.supportFile)
        assert.strictEqual(supplied.supportFile, alternate ? 'alternate.js' : undefined)
        assert.strictEqual(process.send, outer)
        process.send(message)
        assert.strictEqual(originalSend.lastCall.args[0], message)
      } finally {
        stop?.()
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }

  it('forwards setup errors unchanged and restores only its own send wrapper', () => {
    const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-support-error-'))
    const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
    const originalSend = sinon.spy()
    process.send = originalSend
    let stop
    try {
      stop = installManualSupportFile({ projectRoot: project, supportFile: false })
      const message = Object.freeze({ event: 'setupTestingType:error', args: Object.freeze(['setup failed']) })
      process.send(message)
      sinon.assert.calledOnceWithExactly(originalSend, message)
      assert.strictEqual(process.send, originalSend)
    } finally {
      stop?.()
      if (descriptor) Object.defineProperty(process, 'send', descriptor)
      else delete process.send
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('Cypress sealed retry configuration ownership', () => {
  for (const lock of ['seal', 'freeze']) {
    it(`stops observing a configuration after Object.${lock} without changing nested native writes`, () => {
      const config = { retries: { runMode: 2, openMode: 0 } }
      const changed = sinon.spy()
      const observer = observeRetryConfig(config, changed)
      Object[lock](config)
      observer.stop()
      sinon.assert.calledOnce(changed)
      changed.resetHistory()
      assert.strictEqual(observer.isWatching(config), false)
      config.retries.runMode = 3
      sinon.assert.notCalled(changed)
      assert.deepStrictEqual(JSON.parse(JSON.stringify(config)), { retries: { runMode: 3, openMode: 0 } })
      observer.stop()
    })
  }
})

describe('Cypress observer and lifecycle phases', () => {
  for (const mode of ['automatic', 'manual', 'conditional', 'indirect-manual', 'manual-fallback', 'manual-upgrade']) {
    it(`preserves lifecycle registration order for ${mode} support`, () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-support-phase-'))
      const support = join(project, 'support.js')
      const explicitManual = mode === 'indirect-manual' || mode === 'manual-fallback' || mode === 'manual-upgrade'
      fs.writeFileSync(support, mode === 'automatic' || explicitManual
        ? '// user support\n'
        : `${mode === 'conditional' ? 'if (false) ' : ''}require('dd-trace/ci/cypress/support')\n`)
      const publicSource = fs.readFileSync(join(__dirname, '../../../ci/cypress/support.js'), 'utf8')
      const hooksPath = require.resolve('../../datadog-plugin-cypress/src/support.mjs')
      const raw = `globalThis.calls.push('observer')
let active = false
const root = Cypress.mocha.getRootSuite()
root[Symbol.for('dd-trace.cypress.install-lifecycle')] = () => {
  if (active) return
  active = true
  globalThis.calls.push('lifecycle')
}
if (!root[Symbol.for('dd-trace.cypress.defer-lifecycle')]) root[Symbol.for('dd-trace.cypress.install-lifecycle')]()
`
      const originalRead = fs.readFileSync
      const read = sinon.stub(fs, 'readFileSync').callsFake((filename, ...args) => {
        return filename === hooksPath
          ? `function initializeBrowserSupport () { ${raw} }`
          : originalRead(filename, ...args)
      })
      try {
        const config = { projectRoot: project, supportFile: support }
        if (mode === 'manual-upgrade') installSupportFile(config)
        const files = installSupportFile(config, explicitManual)
        const root = {}
        const context = createContext({
          Cypress: { mocha: { getRootSuite: () => root } },
          calls: [],
          require: name => {
            if (name.endsWith('/lifecycle-owner')) return require('../../datadog-plugin-cypress/src/lifecycle-owner')
          },
        })
        const execute = source => runInContext(`(function () {${source}\n})()`, context)
        execute(fs.readFileSync(files[0], 'utf8'))
        context.calls.push('user before')
        if (mode === 'manual' || mode === 'indirect-manual' || mode === 'manual-upgrade') execute(publicSource)
        context.calls.push('user after')
        const finalizer = fs.readFileSync(files[1], 'utf8').split('\n')
          .filter(line => !line.startsWith('import ')).join('\n')
        execute(finalizer)
        const expected = mode === 'automatic'
          ? ['observer', 'lifecycle', 'user before', 'user after']
          : mode === 'manual' || mode === 'indirect-manual' || mode === 'manual-upgrade'
            ? ['observer', 'user before', 'lifecycle', 'user after']
            : ['observer', 'user before', 'user after', 'lifecycle']
        assert.deepStrictEqual(Array.from(context.calls), expected)
        execute(finalizer)
        assert.deepStrictEqual(Array.from(context.calls), expected)
      } finally {
        read.restore()
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress getter-only retry roots', () => {
  for (const phase of ['before', 'during']) {
    for (const atrEnabled of [false, true]) {
      it(`preserves getter-only retries ${phase} initialization (ATR=${atrEnabled})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const native = { runMode: 2, openMode: 0 }
        const config = { retries: native, version: '16.2.0' }
        const getter = () => native
        const lock = () => Object.defineProperty(config, 'retries', {
          enumerable: true, configurable: false, get: getter,
        })
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: {
              getLibraryConfiguration: (_config, callback) => callback(null, {
                isFlakyTestRetriesEnabled: atrEnabled, flakyTestRetriesCount: 4,
              }),
            },
          },
        }
        try {
          if (phase === 'before') lock()
          const pending = plugin.init(tracer, config)
          if (phase === 'during') lock()
          const result = await pending
          assert.notStrictEqual(result, config)
          assert.strictEqual(config.retries, native)
          const descriptor = Object.getOwnPropertyDescriptor(config, 'retries')
          assert.strictEqual(descriptor.get, getter)
          assert.strictEqual(descriptor.set, undefined)
          assert.strictEqual(descriptor.configurable, false)
          assert.deepStrictEqual(native, { runMode: 2, openMode: 0 })
          assert.deepStrictEqual(plugin.originalCypressRetries, native)
          assert.deepStrictEqual(JSON.parse(JSON.stringify(result.retries)),
            { runMode: atrEnabled ? 4 : 2, openMode: 0 })
        } finally {
          plugin.retryConfigObserver?.stop()
        }
      })
    }
  }
})

describe('Cypress saved experimental options', () => {
  for (const define of [false, true]) {
    for (const detachedRetryCount of [undefined, 3, 4, 'flags-raw-roundtrip']) {
      it(`retains saved options provenance (define=${define}, detached=${detachedRetryCount})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const config = {
          version: '16.2.0',
          retries: {
            runMode: true,
            openMode: false,
            experimentalStrategy: 'detect-flake-but-always-fail',
            experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
          },
        }
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: {
              getLibraryConfiguration: (_config, callback) => callback(null, {
                isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
              }),
            },
          },
        }
        try {
          const result = await plugin.init(tracer, config)
          const saved = result.retries.experimentalOptions
          const raw = Object.getOwnPropertyDescriptor(result.retries, 'experimentalOptions').value
          assert.strictEqual(saved.maxRetries, 4)
          result.retries.experimentalOptions = { maxRetries: 1, stopIfAnyPassed: false }
          if (detachedRetryCount === 'flags-raw-roundtrip') {
            raw.maxRetries = 3
            Object.defineProperty(saved, 'stopIfAnyPassed', { configurable: false })
            raw.maxRetries = 4
          } else if (detachedRetryCount !== undefined) saved.maxRetries = detachedRetryCount
          assert.strictEqual(plugin.originalCypressRetries.experimentalOptions.maxRetries, 1)
          if (define) {
            Object.defineProperty(result.retries, 'experimentalOptions', { value: saved })
          } else {
            result.retries.experimentalOptions = saved
          }
          assert.strictEqual(result.retries.experimentalOptions, saved)
          assert.strictEqual(plugin.originalCypressRetries.experimentalOptions.maxRetries,
            detachedRetryCount === 'flags-raw-roundtrip' ? 4 : detachedRetryCount ?? 2)
        } finally {
          plugin.retryConfigObserver?.stop()
        }
      })
    }
  }
})

describe('Cypress native final status after late hooks', () => {
  for (const scenario of [
    { name: 'late hook', state: 'passed', attempts: ['failed'], hook: true, final: 'fail' },
    { name: 'native aggregate failure', state: 'failed', attempts: ['failed', 'passed'], final: 'fail' },
    { name: 'native aggregate pass', state: 'passed', attempts: ['passed', 'failed'], final: 'pass' },
    { name: 'ordinary pass', state: 'passed', attempts: ['passed'], final: 'pass' },
    {
      name: 'browser enables experimental strategy',
      state: 'failed',
      attempts: ['failed', 'passed'],
      final: 'fail',
      atr: true,
      browserStrategy: true,
    },
    {
      name: 'legacy browser uses Node experimental strategy',
      state: 'failed',
      attempts: ['failed', 'passed'],
      final: 'fail',
      atr: true,
      nodeStrategy: 'detect-flake-but-always-fail',
    },
    {
      name: 'browser clears stale Node experimental strategy',
      state: 'failed',
      attempts: ['failed', 'passed'],
      final: 'pass',
      atr: true,
      nodeStrategy: 'detect-flake-but-always-fail',
      browserStrategy: false,
    },
  ]) {
    it(`keeps duplicate declarations independent (${scenario.name})`, async () => {
      const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
      const plugin = new CypressPlugin()
      if (scenario.atr) plugin.flakyTestRetriesCount = 2
      plugin.resolvedCypressRetries = { experimentalStrategy: scenario.nodeStrategy }
      const createSpan = status => {
        const tags = { 'test.status': status }
        return {
          tags,
          context: () => ({
            getTag: key => tags[key],
            getTags: () => tags,
            toTraceId: () => '123',
            toSpanId: () => '456',
          }),
          setTag: (key, value) => { tags[key] = value },
          finish: sinon.spy(),
        }
      }
      const spec = { relative: 'duplicate-late-hook.cy.js' }
      const title = ['duplicate title']
      plugin.cypressConfig = { isTextTerminal: true }
      plugin.getTestSuiteSpan = () => createSpan('pass')
      plugin.getTestSpan = () => createSpan()
      plugin.ciVisEvent = () => {}
      plugin.getTestCodeOwners = () => undefined
      const tasks = plugin.getTasks()
      const declarations = ['first', 'second'].map(testId => ({ testId, testName: title[0], testSuite: spec.relative }))
      tasks['dd:testSuiteStart']({ testSuite: spec.relative, testAnnotations: declarations })
      const execute = (declaration, state) => {
        tasks['dd:beforeEach'](declaration)
        const span = plugin.activeTestSpan
        tasks['dd:afterEach']({
          test: {
            ...declaration,
            state,
            hasNativeRetries: scenario.attempts.length > 1,
            hasNativeExperimentalRetries: scenario.browserStrategy,
          },
        })
        return span
      }
      const first = execute(declarations[0], 'passed')
      const attempts = scenario.attempts.map(state => execute(declarations[1], scenario.hook ? 'passed' : state))
      await plugin.afterSpec(spec, {
        stats: { tests: 2, failures: scenario.final === 'fail' ? 1 : 0 },
        tests: [
          { title, state: 'passed', attempts: [{ state: 'passed' }] },
          {
            title,
            state: scenario.state,
            attempts: scenario.attempts.map(state => ({ state })),
            ...(scenario.hook && { displayError: 'after all hook failed' }),
          },
        ],
      })
      assert.strictEqual(first.tags['test.status'], 'pass')
      assert.strictEqual(first.tags['test.final_status'], 'pass')
      assert.strictEqual(attempts.at(-1).tags['test.status'],
        scenario.attempts.at(-1) === 'passed' ? 'pass' : 'fail')
      assert.strictEqual(attempts.at(-1).tags['test.final_status'], scenario.final)
      sinon.assert.calledOnce(first.finish)
      for (const attempt of attempts) sinon.assert.calledOnce(attempt.finish)
    })
  }
})

describe('Cypress initialization and setup handoff ordering', () => {
  for (const phase of ['pending', 'resolved']) {
    for (const getter of [false, true]) {
      it(`keeps serialized retry intent after early setup handoff (${phase}, getter=${getter})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const original = Object.getOwnPropertyDescriptor(process, 'send')
        let wire
        process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
        let finishSettings
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: { getLibraryConfiguration: (_config, callback) => { finishSettings = callback } },
          },
        }
        const config = { version: '16.2.0', retries: { runMode: 4, openMode: 0 } }
        try {
          const pending = plugin.init(tracer, config)
          let reads = 0
          const supplied = getter ? { get retries () { return ++reads } } : config
          process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: supplied }] })
          if (phase === 'pending') config.retries.runMode = 2
          finishSettings(null, { isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4 })
          const result = await pending
          if (phase === 'resolved') result.retries.runMode = 2
          assert.deepStrictEqual(wire.retries, getter ? 1 : { runMode: 4, openMode: 0 })
          assert.strictEqual(reads, Number(getter))
          plugin.retryConfigObserver?.stop()
          assert.deepStrictEqual(plugin.originalCypressRetries, getter ? 1 : { runMode: 4, openMode: 0 })
          assert.deepStrictEqual(plugin.configuredCypressRetries, { runMode: 4, openMode: getter ? 1 : 0 })
          assert.ok(!plugin.retryConfigObserver?.isWatching(plugin.cypressConfig))
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
          if (original) Object.defineProperty(process, 'send', original)
          else delete process.send
        }
      })
    }
  }
})

describe('Cypress nested returned retry getters', () => {
  for (const asynchronous of [false, true]) {
    for (const experimental of [false, true]) {
      it(`retains only recursively materialized overrides (async=${asynchronous}, experimental=${experimental})`,
        async () => {
          const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
          const plugin = new CypressPlugin()
          const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-nested-getter-'))
          const original = Object.getOwnPropertyDescriptor(process, 'send')
          let wire
          process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
          const native = experimental
            ? {
                runMode: true,
                openMode: false,
                experimentalStrategy: 'detect-flake-but-always-fail',
                experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
              }
            : { runMode: 2, openMode: 0 }
          const config = { version: '16.2.0', projectRoot: project, supportFile: false, retries: native }
          const tracer = {
            _tracer: {
              _config: { isServiceUserProvided: false },
              _exporter: {
                getLibraryConfiguration: (_config, callback) => callback(null, {
                  isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
                }),
              },
            },
          }
          const handlers = {}
          try {
            await plugin.init(tracer, config)
            let reads = 0
            const retryOverride = experimental
              ? { experimentalOptions: { get maxRetries () { return ++reads } } }
              : { get runMode () { return ++reads } }
            const returned = { retries: retryOverride }
            let ignoredSymbolReads = 0
            Object.defineProperty(returned, Symbol('ignored config field'), {
              enumerable: true,
              get () { ignoredSymbolReads++; return 'ignored' },
            })
            const wrapped = wrapConfig({
              e2e: {
                setupNodeEvents: () => asynchronous ? Promise.resolve(returned) : returned,
              },
            })
            const result = await wrapped.e2e.setupNodeEvents((event, handler) => { handlers[event] = handler }, config)
            process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: result }] })
            assert.strictEqual(ignoredSymbolReads, 0)
            assert.strictEqual(reads, 1)
            assert.deepStrictEqual(plugin.originalCypressRetries,
              experimental
                ? { ...native, experimentalOptions: { maxRetries: 1, stopIfAnyPassed: false } }
                : { runMode: 1, openMode: 0 })
            assert.strictEqual(experimental ? wire.retries.experimentalOptions.maxRetries : wire.retries.runMode, 1)
          } finally {
            plugin.retryConfigObserver?.stop(false)
            plugin.stopSetupHandoff?.()
            if (original) Object.defineProperty(process, 'send', original)
            else delete process.send
            await handlers['after:run']?.({})
            fs.rmSync(project, { recursive: true, force: true })
          }
        })
    }
  }
})

describe('Cypress saved options across Node retry roots', () => {
  for (const define of [false, true]) {
    for (const kind of ['saved', 'detached', 'fresh']) {
      it(`preserves child identity at handoff (define=${define}, kind=${kind})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const config = {
          version: '16.2.0',
          retries: {
            runMode: true,
            openMode: false,
            experimentalStrategy: 'detect-flake-but-always-fail',
            experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
          },
        }
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: {
              getLibraryConfiguration: (_config, callback) => callback(null, {
                isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
              }),
            },
          },
        }
        try {
          const result = await plugin.init(tracer, config)
          const saved = result.retries.experimentalOptions
          assert.strictEqual(saved.maxRetries, 4)
          result.retries = { ...result.retries, experimentalOptions: { maxRetries: 1, stopIfAnyPassed: false } }
          if (kind === 'detached') saved.maxRetries = 3
          const selected = kind === 'fresh' ? { maxRetries: 4, stopIfAnyPassed: false } : saved
          if (define) Object.defineProperty(result.retries, 'experimentalOptions', { value: selected })
          else result.retries.experimentalOptions = selected
          plugin.retryConfigObserver.stop()
          assert.strictEqual(plugin.originalCypressRetries.experimentalOptions.maxRetries,
            kind === 'saved' ? 2 : kind === 'detached' ? 3 : 4)
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
        }
      })
    }
  }
})

describe('Cypress automatic private configuration propagation', () => {
  for (const phase of ['before', 'during']) {
    for (const atrEnabled of [false, true]) {
      it(`returns the initialized private config (${phase}, ATR=${atrEnabled})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        let handler
        class Subscriber {
          constructor (tracer) { this._tracer = tracer }
          addSub (_name, callback) { handler = callback }
        }
        const Adapter = proxyquire('../../datadog-plugin-cypress/src/index', {
          '../../dd-trace/src/plugins/plugin': Subscriber,
          './cypress-plugin': plugin,
        })
        let finishSettings
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: { getLibraryConfiguration: (_config, callback) => { finishSettings = callback } },
          },
        }
        const adapter = new Adapter(tracer)
        assert.strictEqual(adapter._tracer, tracer)
        const native = { runMode: 2, openMode: 0 }
        const config = { version: '16.2.0', retries: native }
        if (phase === 'before') Object.defineProperty(config, 'retries', { writable: false })
        const payload = {
          config,
          on () {},
          registerBeforeRun () {},
          cleanupWrapper () {},
          userAfterSpecHandlers: [],
          userAfterRunHandlers: [],
          userAfterScreenshotHandlers: [],
        }
        try {
          handler(payload)
          if (phase === 'during') Object.defineProperty(config, 'retries', { writable: false })
          finishSettings(null, { isFlakyTestRetriesEnabled: atrEnabled, flakyTestRetriesCount: 4 })
          const result = await payload.configPromise
          assert.strictEqual(result, plugin.cypressConfig)
          assert.notStrictEqual(result, config)
          assert.deepStrictEqual(JSON.parse(JSON.stringify(result.retries)),
            { runMode: atrEnabled ? 4 : 2, openMode: 0 })
          assert.deepStrictEqual(native, { runMode: 2, openMode: 0 })
          assert.strictEqual(Object.getOwnPropertyDescriptor(config, 'retries').writable, false)
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
        }
      })
    }
  }
})

describe('Cypress saved native aliases while settings are pending', () => {
  for (const experimental of [false, true]) {
    for (const atrEnabled of [false, true]) {
      it(`keeps pre-init alias writes native (experimental=${experimental}, ATR=${atrEnabled})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const native = experimental
          ? {
              runMode: true,
              openMode: false,
              experimentalStrategy: 'detect-flake-but-always-fail',
              experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
            }
          : { runMode: 0, openMode: 0 }
        const saved = experimental ? native.experimentalOptions : native
        const config = { version: '16.2.0', retries: native }
        let finishSettings
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: { getLibraryConfiguration: (_config, callback) => { finishSettings = callback } },
          },
        }
        try {
          const pending = plugin.init(tracer, config)
          if (experimental) saved.maxRetries = 3
          else saved.runMode = 2
          const serialized = JSON.parse(JSON.stringify(config.retries))
          finishSettings(null, { isFlakyTestRetriesEnabled: atrEnabled, flakyTestRetriesCount: 4 })
          const result = await pending
          assert.strictEqual(experimental ? serialized.experimentalOptions.maxRetries : serialized.runMode,
            experimental ? 3 : 2)
          assert.strictEqual(experimental
            ? plugin.originalCypressRetries.experimentalOptions.maxRetries
            : plugin.originalCypressRetries.runMode,
          experimental ? 3 : 2)
          assert.strictEqual(experimental ? saved.maxRetries : saved.runMode, experimental ? 3 : 2)
          assert.notStrictEqual(result.retries, native)
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
        }
      })
    }
  }
})

describe('Cypress retry accessor observation', () => {
  for (const nested of [false, true]) {
    it(`keeps retry accessor definition lazy (nested=${nested})`, () => {
      let reads = 0
      const config = { retries: nested ? { experimentalOptions: { maxRetries: 4 } } : { runMode: 4 } }
      const observer = observeRetryConfig(config, () => {}, {
        nativeRetries: nested ? { experimentalOptions: { maxRetries: 2 } } : { runMode: 2 },
        updateNative: native => native,
        reconcileNative: native => native,
      })
      try {
        const target = nested ? config.retries.experimentalOptions : config.retries
        Object.defineProperty(target, nested ? 'maxRetries' : 'runMode', {
          configurable: true,
          enumerable: true,
          get () {
            reads++
            throw new Error('native setup is not ready')
          },
        })
        Object.defineProperty(target, nested ? 'maxRetries' : 'runMode', { configurable: false })
        assert.strictEqual(reads, 0)
      } finally {
        observer.stop(false)
      }
    })
  }
})

describe('Cypress serialized retry accessor provenance', () => {
  for (const nested of [false, true]) {
    for (const fresh of [false, true]) {
      it(`reads retry getters once at handoff (nested=${nested}, fresh=${fresh})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const original = Object.getOwnPropertyDescriptor(process, 'send')
        let wire
        let reads = 0
        process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
        const config = {
          version: '16.2.0',
          retries: nested
            ? {
                runMode: true,
                openMode: false,
                experimentalStrategy: 'detect-flake-but-always-fail',
                experimentalOptions: { maxRetries: 2, stopIfAnyPassed: false },
              }
            : { runMode: 2, openMode: 0 },
        }
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: {
              getLibraryConfiguration: (_config, callback) => callback(null, {
                isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
              }),
            },
          },
        }
        try {
          const result = await plugin.init(tracer, config)
          const retries = fresh
            ? (nested ? { experimentalOptions: {} } : {})
            : result.retries
          const target = nested ? retries.experimentalOptions : retries
          Object.defineProperty(target, nested ? 'maxRetries' : 'runMode', {
            configurable: true, enumerable: true, get: () => ++reads,
          })
          assert.strictEqual(reads, 0)
          process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: { retries } }] })
          assert.strictEqual(reads, 1)
          assert.strictEqual(nested ? wire.retries.experimentalOptions.maxRetries : wire.retries.runMode, 1)
          assert.strictEqual(nested
            ? plugin.originalCypressRetries.experimentalOptions.maxRetries
            : plugin.originalCypressRetries.runMode, 1)
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
          if (original) Object.defineProperty(process, 'send', original)
          else delete process.send
        }
      })
    }
  }
})

describe('Cypress legacy manual lifecycle ownership', () => {
  for (const manualFirst of [false, true]) {
    for (const currentEntry of [false, true]) {
      it(`keeps one legacy lifecycle (manual first=${manualFirst}, current entry=${currentEntry})`, () => {
        const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-legacy-owner-'))
        const support = join(project, 'support.js')
        fs.writeFileSync(support, "require('dd-trace/ci/cypress/support')\n")
        const hooksPath = require.resolve('../../datadog-plugin-cypress/src/support.mjs')
        const raw = `const root = Cypress.mocha.getRootSuite()
let active = false
root[Symbol.for('dd-trace.cypress.install-lifecycle')] = () => {
  if (active) return
  active = true
  root.owners.push('current')
  before(function () { cy.task('dd:testSuiteStart', {}) })
  afterEach(function () { cy.task('dd:afterEach', {}) })
  Cypress.on('test:before:run', () => { root.executions *= 3 })
}
if (!root[Symbol.for('dd-trace.cypress.defer-lifecycle')]) root[Symbol.for('dd-trace.cypress.install-lifecycle')]()
`
        const legacy = `const root = Cypress.mocha.getRootSuite()
root.owners.push('legacy')
before(function () { cy.task('dd:testSuiteStart', {}) })
afterEach(function () { cy.task('dd:afterEach', {}) })
Cypress.on('test:before:run', () => { root.executions *= 3 })
`
        const originalRead = fs.readFileSync
        const read = sinon.stub(fs, 'readFileSync').callsFake((filename, ...args) => {
          return filename === hooksPath
            ? `function initializeBrowserSupport () { ${raw} }`
            : originalRead(filename, ...args)
        })
        try {
          const files = installSupportFile({ projectRoot: project, supportFile: support })
          const userBefore = () => 'user before'
          const userAfter = () => 'user after'
          const root = { _beforeAll: [{ fn: userBefore }], _afterEach: [{ fn: userAfter }], owners: [], executions: 1 }
          const listeners = []
          const context = createContext({
            Cypress: {
              mocha: { getRootSuite: () => root },
              on: (_event, callback) => listeners.push(callback),
            },
            before: fn => root._beforeAll.push({ fn }),
            afterEach: fn => root._afterEach.push({ fn }),
            require: name => {
              if (name.endsWith('/lifecycle-owner')) return require('../../datadog-plugin-cypress/src/lifecycle-owner')
              throw new Error(`unexpected module ${name}`)
            },
          })
          const execute = source => runInContext(`(function () {${source}\n})()`, context)
          if (manualFirst) execute(legacy)
          execute(fs.readFileSync(files[0], 'utf8'))
          if (!manualFirst) execute(legacy)
          if (currentEntry) execute(fs.readFileSync(join(__dirname, '../../../ci/cypress/support.js'), 'utf8'))
          execute(fs.readFileSync(files[1], 'utf8').split('\n')
            .filter(line => !line.startsWith('import ')).join('\n'))
          for (const callback of listeners) callback()
          assert.strictEqual(root.executions, 3)
          assert.deepStrictEqual(Array.from(root.owners), ['legacy'])
          assert.strictEqual(root._beforeAll.length, 2)
          assert.strictEqual(root._afterEach.length, 2)
          assert.strictEqual(root._beforeAll[0].fn, userBefore)
          assert.strictEqual(root._afterEach[0].fn, userAfter)
        } finally {
          read.restore()
          fs.rmSync(project, { recursive: true, force: true })
        }
      })
    }
  }
})

describe('Cypress lifecycle ownership documentation controls', () => {
  const hasCypressLifecycle = require('../../datadog-plugin-cypress/src/lifecycle-owner')

  it('does not treat task comments in user hooks as a lifecycle owner', () => {
    const root = {
      _beforeAll: [{ fn () { /* cy.task('dd:testSuiteStart', {}) */ } }],
      _afterEach: [{ fn () { /* cy.task('dd:afterEach', {}) */ } }],
    }
    assert.strictEqual(hasCypressLifecycle(root), false)
  })

  it('does not treat quoted task examples in user hooks as a lifecycle owner', () => {
    const root = {
      _beforeAll: [{ fn () { return "cy.task('dd:testSuiteStart', {})" } }],
      _afterEach: [{ fn () { return "cy.task('dd:afterEach', {})" } }],
    }
    assert.strictEqual(hasCypressLifecycle(root), false)
  })
})

describe('Cypress deferred automatic lifecycle positions', () => {
  for (const manualEntry of [false, true]) {
    it(`preserves automatic fallback and actual manual positions (manual entry=${manualEntry})`, () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-fallback-position-'))
      const support = join(project, 'support.js')
      fs.writeFileSync(support, '// user support without a direct SDK import\n')
      const hooksPath = require.resolve('../../datadog-plugin-cypress/src/support.mjs')
      const raw = `const root = Cypress.mocha.getRootSuite()
let active = false
root[Symbol.for('dd-trace.cypress.install-lifecycle')] = () => {
  if (active) return
  active = true
  before(function datadogBeforeAll () { cy.task('dd:testSuiteStart', {}) })
  beforeEach(function datadogBeforeEach () {})
  after(function datadogAfterAll () {})
  afterEach(function datadogAfterEach () { cy.task('dd:afterEach', {}) })
}
if (!root[Symbol.for('dd-trace.cypress.defer-lifecycle')]) root[Symbol.for('dd-trace.cypress.install-lifecycle')]()
`
      const originalRead = fs.readFileSync
      const read = sinon.stub(fs, 'readFileSync').callsFake((filename, ...args) => {
        return filename === hooksPath
          ? `function initializeBrowserSupport () { ${raw} }`
          : originalRead(filename, ...args)
      })
      try {
        const files = installSupportFile({ projectRoot: project, supportFile: support }, true)
        const root = {}
        const phases = ['_beforeAll', '_beforeEach', '_afterAll', '_afterEach']
        const prefix = { fn: function frameworkPrefix () {} }
        const userBefore = { fn: function userBefore () {} }
        const userAfter = { fn: function userAfter () {} }
        for (const phase of phases) root[phase] = [prefix]
        const arrays = Object.fromEntries(phases.map(phase => [phase, root[phase]]))
        const context = createContext({
          Cypress: { mocha: { getRootSuite: () => root } },
          before: fn => root._beforeAll.push({ fn }),
          beforeEach: fn => root._beforeEach.push({ fn }),
          after: fn => root._afterAll.push({ fn }),
          afterEach: fn => root._afterEach.push({ fn }),
          require: name => {
            if (name.endsWith('/lifecycle-owner')) return require('../../datadog-plugin-cypress/src/lifecycle-owner')
            throw new Error(`unexpected module ${name}`)
          },
        })
        const execute = source => runInContext(`(function () {${source}\n})()`, context)
        execute(fs.readFileSync(files[0], 'utf8'))
        for (const phase of phases) root[phase].push(userBefore)
        if (manualEntry) execute(fs.readFileSync(join(__dirname, '../../../ci/cypress/support.js'), 'utf8'))
        for (const phase of phases) root[phase].push(userAfter)
        const finalize = fs.readFileSync(files[1], 'utf8').split('\n')
          .filter(line => !line.startsWith('import ')).join('\n')
        execute(finalize)
        execute(finalize)
        for (const phase of phases) {
          const hooks = root[phase]
          assert.strictEqual(hooks, arrays[phase])
          assert.strictEqual(hooks.length, 4)
          assert.strictEqual(hooks[0], prefix)
          assert.strictEqual(hooks[manualEntry ? 1 : 2], userBefore)
          assert.strictEqual(hooks[3], userAfter)
          assert.match(hooks[manualEntry ? 2 : 1].fn.name, /^datadog/)
        }
      } finally {
        read.restore()
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress manual setup JSON symbol semantics', () => {
  for (const kind of ['mutating symbol', 'throwing symbol', 'owner accessor', 'hidden owner data']) {
    it(`retains support without evaluating ignored symbols (${kind})`, () => {
      const project = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-manual-symbol-'))
      const ownerKey = Symbol.for('dd-trace.cypress.support-owner')
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      let forwarded
      let wire
      let reads = 0
      process.send = message => {
        forwarded = message
        wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig
      }
      let stop
      try {
        const config = { projectRoot: project, supportFile: false }
        stop = installManualSupportFile(config)
        const supplied = { projectRoot: project, supportFile: false, retries: { runMode: 2 } }
        let expectedSupport
        if (kind === 'hidden owner data') {
          const other = { projectRoot: project, supportFile: false }
          installSupportFile(other, true)
          supplied.supportFile = expectedSupport = other.supportFile
          Object.defineProperty(supplied, ownerKey, { value: other[ownerKey] })
        } else {
          Object.defineProperty(supplied, kind === 'owner accessor' ? ownerKey : Symbol('ignored'), {
            enumerable: true,
            get () {
              reads++
              if (kind === 'mutating symbol') supplied.retries.runMode = 0
              else throw new Error('Native JSON ignores this symbol getter')
              return null
            },
          })
        }
        const native = JSON.parse(JSON.stringify(supplied))
        assert.strictEqual(reads, 0)
        process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: supplied }] })
        assert.strictEqual(reads, 0)
        assert.deepStrictEqual(wire.retries, native.retries)
        assert.strictEqual(typeof wire.supportFile, 'string')
        if (expectedSupport) assert.strictEqual(wire.supportFile, expectedSupport)
        assert.strictEqual(forwarded.args[0].setupConfig[ownerKey].path, wire.supportFile)
        assert.strictEqual(supplied.retries.runMode, 2)
      } finally {
        stop?.()
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
        fs.rmSync(project, { recursive: true, force: true })
      }
    })
  }
})

describe('Cypress setup reply serialization order', () => {
  for (const placement of ['before', 'after', 'nested', 'self-deleting']) {
    for (const dataBudget of [false, true]) {
      it(`matches native JSON traversal (${placement}, data budget=${dataBudget})`, () => {
        const build = () => {
          let budget = 0
          const reads = []
          const retries = dataBudget
            ? { runMode: 0 }
            : {
                get runMode () { reads.push('runMode'); return budget },
              }
          const env = {
            get update () {
              reads.push('env')
              if (placement === 'self-deleting') delete this.update
              budget = 2
              if (dataBudget) retries.runMode = 2
              return true
            },
          }
          const config = placement === 'after'
            ? { retries, env }
            : placement === 'nested' ? { env: [{ nested: env }], retries } : { env, retries }
          return { config, reads }
        }
        const native = build()
        const expected = JSON.parse(JSON.stringify(native.config))
        const sdk = build()
        const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
        let sent
        let observed
        process.send = message => { sent = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
        const observer = observeRetryConfig({ retries: 0 }, value => { observed = value })
        try {
          process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: sdk.config }] })
          assert.deepStrictEqual(sent, expected)
          assert.deepStrictEqual(observed, expected.retries)
          assert.deepStrictEqual(sdk.reads, native.reads)
        } finally {
          observer.stop(false)
          if (descriptor) Object.defineProperty(process, 'send', descriptor)
          else delete process.send
        }
      })
    }
  }
})

describe('Cypress setup reply JSON conversion', () => {
  for (const conversion of ['self', 'replacement', 'omitted']) {
    it(`runs native toJSON once (${conversion})`, () => {
      const build = () => {
        let reads = 0
        const config = {
          retries: { runMode: 0 },
          toJSON () {
            reads++
            this.retries.runMode = 2
            return conversion === 'self' ? this : conversion === 'replacement' ? { retries: this.retries } : undefined
          },
        }
        return { config, reads: () => reads }
      }
      const native = build()
      const expected = JSON.parse(JSON.stringify({ setupConfig: native.config }))
      const sdk = build()
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      let sent
      process.send = message => { sent = JSON.parse(JSON.stringify(message)).args[0] }
      const observeSetupHandoff = require('../../datadog-plugin-cypress/src/setup-handoff')
      const stop = observeSetupHandoff(() => {})
      try {
        process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: sdk.config }] })
        assert.deepStrictEqual(sent, expected)
        assert.strictEqual(sdk.reads(), native.reads())
      } finally {
        stop()
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
      }
    })
  }
})

describe('Cypress serialized retry alias occurrences', () => {
  for (const canonical of [false, true]) {
    for (const retriesFirst of [false, true]) {
      it(`observes the actual retry occurrence (retries first=${retriesFirst}, canonical=${canonical})`, async () => {
        const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
        const plugin = new CypressPlugin()
        const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
        let wire
        process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
        const tracer = {
          _tracer: {
            _config: { isServiceUserProvided: false },
            _exporter: {
              getLibraryConfiguration: (_config, callback) => callback(null, {
                isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
              }),
            },
          },
        }
        try {
          await plugin.init(tracer, { version: '16.2.0', retries: { runMode: 2, openMode: 0 } })
          let budget = 0
          const retries = { get runMode () { return budget } }
          const env = { get alias () { budget = 2; return retries } }
          const setupConfig = retriesFirst ? { retries, env } : { env, retries }
          if (canonical) {
            Object.defineProperty(setupConfig, Symbol.for('dd-trace.cypress.returned-config'), {
              value: { retries, env },
            })
          }
          process.send({ event: 'setupTestingType:reply', args: [{ setupConfig }] })
          assert.strictEqual(wire.retries.runMode, retriesFirst ? 0 : 2)
          assert.strictEqual(plugin.originalCypressRetries.runMode, wire.retries.runMode)
        } finally {
          plugin.retryConfigObserver?.stop(false)
          plugin.stopSetupHandoff?.()
          if (descriptor) Object.defineProperty(process, 'send', descriptor)
          else delete process.send
        }
      })
    }
  }
})

describe('Cypress serialized injected getter occurrences', () => {
  it('does not promote a getter introduced only in a later alias occurrence', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
    let wire
    process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
    const build = retries => ({
      retries,
      env: {
        get alias () {
          Object.defineProperty(retries, 'runMode', { configurable: true, enumerable: true, get: () => 4 })
          return retries
        },
      },
    })
    const native = JSON.parse(JSON.stringify(build({ runMode: 2, openMode: 0 })))
    const tracer = {
      _tracer: {
        _config: { isServiceUserProvided: false },
        _exporter: {
          getLibraryConfiguration: (_config, callback) => callback(null, {
            isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
          }),
        },
      },
    }
    try {
      const config = await plugin.init(tracer, { version: '16.2.0', retries: { runMode: 2, openMode: 0 } })
      process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: build(config.retries) }] })
      assert.strictEqual(wire.retries.runMode, 4)
      assert.strictEqual(wire.env.alias.runMode, 4)
      assert.strictEqual(plugin.originalCypressRetries.runMode, native.retries.runMode)
    } finally {
      plugin.retryConfigObserver?.stop(false)
      plugin.stopSetupHandoff?.()
      if (descriptor) Object.defineProperty(process, 'send', descriptor)
      else delete process.send
    }
  })
})

describe('Cypress retry provenance at serialization time', () => {
  it('ignores a later alias data write when observing the earlier active retries', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
    let wire
    process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
    const build = retries => ({ retries, env: { get alias () { retries.runMode = 6; return retries } } })
    const native = JSON.parse(JSON.stringify(build({ runMode: 2, openMode: 0 })))
    const tracer = {
      _tracer: {
        _config: { isServiceUserProvided: false },
        _exporter: {
          getLibraryConfiguration: (_config, callback) => callback(null, {
            isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
          }),
        },
      },
    }
    try {
      const config = await plugin.init(tracer, { version: '16.2.0', retries: { runMode: 2, openMode: 0 } })
      process.send({ event: 'setupTestingType:reply', args: [{ setupConfig: build(config.retries) }] })
      assert.strictEqual(wire.retries.runMode, 4)
      assert.strictEqual(wire.env.alias.runMode, 6)
      assert.strictEqual(plugin.originalCypressRetries.runMode, native.retries.runMode)
    } finally {
      plugin.retryConfigObserver?.stop(false)
      plugin.stopSetupHandoff?.()
      if (descriptor) Object.defineProperty(process, 'send', descriptor)
      else delete process.send
    }
  })
})

describe('Cypress retries introduced by Native JSON conversion', () => {
  it('observes retries emitted only by setupConfig.toJSON', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
    let wire
    let reads = 0
    process.send = message => { wire = JSON.parse(JSON.stringify(message)).args[0].setupConfig }
    const tracer = {
      _tracer: {
        _config: { isServiceUserProvided: false },
        _exporter: {
          getLibraryConfiguration: (_config, callback) => callback(null, {
            isFlakyTestRetriesEnabled: true, flakyTestRetriesCount: 4,
          }),
        },
      },
    }
    try {
      await plugin.init(tracer, { version: '16.2.0', retries: { runMode: 2, openMode: 0 } })
      const setupConfig = { toJSON () { reads++; return { retries: { runMode: 4, openMode: 0 } } } }
      process.send({ event: 'setupTestingType:reply', args: [{ setupConfig }] })
      assert.strictEqual(reads, 1)
      assert.deepStrictEqual(wire.retries, { runMode: 4, openMode: 0 })
      assert.deepStrictEqual(plugin.originalCypressRetries, wire.retries)
    } finally {
      plugin.retryConfigObserver?.stop(false)
      plugin.stopSetupHandoff?.()
      if (descriptor) Object.defineProperty(process, 'send', descriptor)
      else delete process.send
    }
  })
})

describe('Cypress IPC JSON property context', () => {
  for (const nested of [false, true]) {
    it(`preserves native toJSON property keys (nested retries=${nested})`, () => {
      const build = () => {
        const keys = []
        const retries = nested
          ? {
              toJSON (key) {
                keys.push(key)
                return { runMode: key === 'retries' ? 2 : 0 }
              },
            }
          : 2
        const config = {
          toJSON (key) {
            keys.push(key)
            return { retries: key === 'setupConfig' ? retries : 0 }
          },
        }
        return { config, keys }
      }
      const native = build()
      const message = config => ({ event: 'setupTestingType:reply', args: [{ setupConfig: config }] })
      const expected = JSON.parse(JSON.stringify(message(native.config)))
      const sdk = build()
      const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
      let wire
      let observed
      process.send = reply => { wire = JSON.parse(JSON.stringify(reply)) }
      const observer = observeRetryConfig({ retries: 0 }, value => { observed = value })
      try {
        process.send(message(sdk.config))
        assert.deepStrictEqual(wire, expected)
        assert.deepStrictEqual(observed, expected.args[0].setupConfig.retries)
        assert.deepStrictEqual(sdk.keys, native.keys)
      } finally {
        observer.stop(false)
        if (descriptor) Object.defineProperty(process, 'send', descriptor)
        else delete process.send
      }
    })
  }
})

describe('Cypress test span reconciliation', () => {
  const createSpan = status => {
    const tags = status ? { 'test.status': status } : {}
    return {
      tags,
      context: () => ({
        getTag: key => tags[key],
        getTags: () => tags,
        toTraceId: () => '123',
        toSpanId: () => '456',
      }),
      setTag: (key, value) => { tags[key] = value },
      finish: sinon.spy(),
    }
  }

  it('distinguishes impact by runnable ID and keeps unresolved declarations eligible', () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const testSuite = 'cypress/e2e/impacted-test-order.js'
    const testSuiteAbsolutePath = require.resolve(`../../../integration-tests/${testSuite}`)
    plugin.repositoryRoot = join(__dirname, '../../../integration-tests')
    plugin.cypressConfig = { isTextTerminal: true }
    plugin.getTestSuiteSpan = () => createSpan()
    plugin.isImpactedTestsEnabled = true
    plugin.modifiedFiles = { [testSuite]: [7] }
    const start = plugin.getTasks()['dd:testSuiteStart']
    const testAnnotations = [
      { testId: 'a', testName: 'duplicate', testSourceLine: 4 },
      { testId: 'b', testName: 'duplicate', testSourceLine: 10 },
      { testId: 'c', testName: 'unresolved' },
      { testId: 'd', testName: 'suite first test', testItTitle: 'first test', testSourceLine: 10 },
      { testId: 'e', testName: 'suite second test', testItTitle: 'second test', testSourceLine: 1000 },
    ]
    const args = { testSuite, testSuiteAbsolutePath, testAnnotations }
    assert.deepStrictEqual(start(args).testImpactById, { b: false, e: false })
    // The bundle puts the unchanged second test at the first declaration's edited location.
    const bundled = { testId: 'f', testName: 'suite second test', testItTitle: 'second test', testSourceLine: 4 }
    assert.deepStrictEqual(start({ ...args, testAnnotations: [bundled] }).testImpactById, { f: false })

    plugin.modifiedFiles = { [testSuite]: [3] }
    const shared = start(args)
    assert.strictEqual(shared.isModifiedTest, true)
    assert.deepStrictEqual(shared.testImpactById, {})

    plugin.modifiedFiles = {}
    const unchanged = start(args)
    assert.strictEqual(unchanged.isModifiedTest, false)
    assert.strictEqual(unchanged.testImpactById, undefined)
  })

  // The template is evaluated by the spec, not by this test.
  // eslint-disable-next-line no-template-curly-in-string
  for (const declaration of ['it.only("same"', 'it(`sa${suffix}`', 'it(title']) {
    it(`does not exclude a changed Cypress test with a colliding leaf title: ${declaration}`, () => {
      const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
      const plugin = new CypressPlugin()
      const root = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-duplicate-'))
      try {
        const file = join(root, 'spec.js')
        fs.writeFileSync(file, [
          'const suffix = "me", title = "same"',
          'describe("first", () => {',
          '  it("same", () => {})',
          '})',
          'describe("second", () => {',
          `  ${declaration}, () => {})`,
          '})',
        ].join('\n'))
        plugin.repositoryRoot = root
        plugin.cypressConfig = { isTextTerminal: true }
        plugin.getTestSuiteSpan = () => createSpan()
        plugin.isImpactedTestsEnabled = true
        plugin.modifiedFiles = { 'spec.js': [6] }
        const start = plugin.getTasks()['dd:testSuiteStart']
        const changed = { testId: 'b', testName: 'second same', testItTitle: 'same', testSourceLine: 6 }
        const args = { testSuite: 'spec.js', testSuiteAbsolutePath: file }
        const both = start({
          ...args,
          testAnnotations: [{ testId: 'a', testName: 'first same', testItTitle: 'same', testSourceLine: 3 }, changed],
        })
        assert.strictEqual(both.testImpactById.b, undefined)
        const focused = start({ ...args, testAnnotations: [{ ...changed, testSourceLine: 1000 }] })
        assert.strictEqual(focused.testImpactById.b, undefined)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  }

  it('keeps shared edits to a generated Cypress spec eligible when its original also changes', () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const root = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-mapped-'))
    try {
      const file = join(root, 'spec.js')
      const tests = 'it("changed", fn)\nit("sibling", fn)\n'
      fs.writeFileSync(file, 'beforeEach(setup)\n' + tests)
      fs.writeFileSync(`${file}.map`, JSON.stringify({ version: 3, sources: ['original.js'], mappings: 'AAAA' }))
      fs.writeFileSync(join(root, 'original.js'), tests)
      plugin.repositoryRoot = root
      plugin.cypressConfig = { isTextTerminal: true }
      plugin.getTestSuiteSpan = () => createSpan()
      plugin.isImpactedTestsEnabled = true
      const start = plugin.getTasks()['dd:testSuiteStart']
      const args = {
        testSuite: 'spec.js',
        testSuiteAbsolutePath: file,
        testAnnotations: [{ testId: 'sibling', testItTitle: 'sibling', testSourceLine: 3 }],
      }
      plugin.modifiedFiles = { 'original.js': [1], 'spec.js': [1] }
      assert.deepStrictEqual(start(args).testImpactById, {})
      plugin.modifiedFiles = { 'original.js': [], 'spec.js': [1] }
      assert.deepStrictEqual(start(args).testImpactById, {})
      plugin.modifiedFiles = { 'original.js': [1], 'spec.js': [] }
      assert.deepStrictEqual(start(args).testImpactById, { sibling: false })
      plugin.modifiedFiles = { 'spec.js': [2] }
      assert.deepStrictEqual(start(args).testImpactById, { sibling: false })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolves Cypress impact in the original TypeScript spec without trusting generated lines', function () {
    try {
      require('oxc-parser')
    } catch {
      // The optional TypeScript parser is unavailable on some supported Node versions.
      this.skip()
    }
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const root = fs.mkdtempSync(join(tmpdir(), 'dd-cypress-impact-'))
    try {
      const file = join(root, 'spec.js')
      fs.writeFileSync(`${file}.map`, JSON.stringify({ version: 3, sources: ['spec.ts'], mappings: 'AACA' }))
      fs.writeFileSync(join(root, 'spec.ts'), [
        'type Name = string',
        'it("unchanged", () => {})',
        'specify("changed", () => {})',
        'it("duplicate", () => {})',
        'it("duplicate", () => {})',
        'it("resolved", () => {})',
        'it("resolved", () => {})',
      ].join('\n'))
      plugin.repositoryRoot = root
      plugin.cypressConfig = { isTextTerminal: true }
      plugin.getTestSuiteSpan = () => createSpan()
      plugin.isImpactedTestsEnabled = true
      plugin.modifiedFiles = { 'spec.ts': [3] }
      const result = plugin.getTasks()['dd:testSuiteStart']({
        testSuite: 'spec.js',
        testSuiteAbsolutePath: file,
        testAnnotations: [
          ...['unchanged', 'changed', 'duplicate'].map(testItTitle => ({
            testId: testItTitle, testName: `suite ${testItTitle}`, testItTitle, testSourceLine: 2,
          })),
          { testId: 'first', testName: 'first resolved', testItTitle: 'resolved', testSourceLine: 6 },
          { testId: 'second', testName: 'second resolved', testItTitle: 'resolved', testSourceLine: 7 },
        ],
      })
      assert.deepStrictEqual(result.testImpactById, { unchanged: false, first: false, second: false })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports declaration ranges for a completed test and a skipped test without afterEach', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    const relative = 'cypress/e2e/spec-source-line-invocation.cy.js'
    const absolute = require.resolve(`../../../integration-tests/${relative}`)
    const spans = []
    plugin.cypressConfig = { isTextTerminal: true }
    plugin.getTestSuiteSpan = () => createSpan('pass')
    plugin.getTestSpan = () => {
      const span = createSpan()
      spans.push(span)
      return span
    }
    plugin.ciVisEvent = () => {}
    plugin.getTestCodeOwners = () => undefined
    const tasks = plugin.getTasks()
    const declaration = {
      testSuite: relative,
      testSuiteAbsolutePath: absolute,
      testName: 'uses invocation details line as source line',
      testSourceLine: 9,
      testSourceColumn: 3,
    }
    const first = { ...declaration, testId: 'first' }
    const skipped = { ...declaration, testId: 'second', pending: true }
    tasks['dd:testSuiteStart']({ testSuite: relative, testAnnotations: [first, skipped] })
    tasks['dd:beforeEach'](first)
    tasks['dd:afterEach']({ test: { ...first, state: 'passed' } })
    await plugin.afterSpec({ relative, absolute }, {
      stats: { tests: 2, failures: 0 },
      tests: ['passed', 'pending'].map(state => ({ title: [declaration.testName], state })),
    })
    assert.deepStrictEqual(spans.map(({ tags }) => [
      tags['test.status'], tags['test.source.start'], tags['test.source.end'],
    ]), [['pass', 9, 13], ['skip', 9, 13]])
  })

  it('keeps a passing last attempt status when a prior non-hook error mentions hook', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    plugin.isTestManagementTestsEnabled = true
    plugin.testManagementAttemptToFixRetries = 1
    const spec = { relative: 'use-hook.cy.js' }
    const title = ['attempt to fix', 'fails first then passes']
    const testName = title.join(' ')
    const suiteSpan = createSpan('pass')
    plugin.cypressConfig = { isTextTerminal: true }
    plugin.getTestSuiteSpan = () => suiteSpan
    plugin.getTestSpan = () => createSpan()
    plugin.ciVisEvent = () => {}
    plugin.getTestCodeOwners = () => undefined
    const tasks = plugin.getTasks()
    const declaration = { testId: 'r3', testName, testSuite: spec.relative }
    tasks['dd:testSuiteStart']({ testSuite: spec.relative, testAnnotations: [declaration] })

    const execute = (state, error) => {
      tasks['dd:beforeEach'](declaration)
      const span = plugin.activeTestSpan
      tasks['dd:afterEach']({
        test: {
          ...declaration,
          state,
          error,
          isAttemptToFix: true,
        },
      })
      return span
    }

    const firstAttempt = execute('failed', { message: 'expected hook value to match' })
    const secondAttempt = execute('passed')

    await plugin.afterSpec(spec, {
      stats: { tests: 1, passes: 0, failures: 1 },
      tests: [
        {
          title,
          state: 'failed',
          displayError: 'AssertionError: expected hook value to match\n    at cypress/e2e/use-hook.cy.js:10:5',
          attempts: [{ state: 'failed', failedFromHookId: null }],
        },
      ],
    })

    assert.strictEqual(firstAttempt.tags['test.status'], 'fail')
    assert.strictEqual(secondAttempt.tags['test.status'], 'pass')
    assert.strictEqual(secondAttempt.tags['test.test_management.attempt_to_fix_passed'], 'false')
    assert.strictEqual(secondAttempt.tags['test.final_status'], 'fail')
    assert.strictEqual(suiteSpan.tags['test.status'], 'fail')
    sinon.assert.calledOnce(firstAttempt.finish)
    sinon.assert.calledOnce(secondAttempt.finish)
  })

  it('marks the last attempt failed when Cypress reports a hook failure via failedFromHookId', async () => {
    const CypressPlugin = require('../../datadog-plugin-cypress/src/cypress-plugin').constructor
    const plugin = new CypressPlugin()
    plugin.isTestManagementTestsEnabled = true
    plugin.testManagementAttemptToFixRetries = 1
    const spec = { relative: 'after-hook.cy.js' }
    const title = ['attempt to fix', 'fails in after hook']
    const testName = title.join(' ')
    const suiteSpan = createSpan('pass')
    plugin.cypressConfig = { isTextTerminal: true }
    plugin.getTestSuiteSpan = () => suiteSpan
    plugin.getTestSpan = () => createSpan()
    plugin.ciVisEvent = () => {}
    plugin.getTestCodeOwners = () => undefined
    const tasks = plugin.getTasks()
    const declaration = { testId: 'r3', testName, testSuite: spec.relative }
    tasks['dd:testSuiteStart']({ testSuite: spec.relative, testAnnotations: [declaration] })

    const execute = state => {
      tasks['dd:beforeEach'](declaration)
      const span = plugin.activeTestSpan
      tasks['dd:afterEach']({
        test: {
          ...declaration,
          state,
          isAttemptToFix: true,
        },
      })
      return span
    }

    const firstAttempt = execute('passed')
    const secondAttempt = execute('passed')

    await plugin.afterSpec(spec, {
      stats: { tests: 1, passes: 0, failures: 1 },
      tests: [
        {
          title,
          state: 'failed',
          displayError: 'Error: boom',
          attempts: [{ state: 'failed', failedFromHookId: 'h1' }],
        },
      ],
    })

    assert.strictEqual(firstAttempt.tags['test.status'], 'pass')
    assert.strictEqual(secondAttempt.tags['test.status'], 'fail')
    assert.strictEqual(secondAttempt.tags['test.test_management.attempt_to_fix_passed'], 'false')
    assert.strictEqual(secondAttempt.tags['test.final_status'], 'fail')
    assert.strictEqual(suiteSpan.tags['test.status'], 'fail')
    sinon.assert.calledOnce(firstAttempt.finish)
    sinon.assert.calledOnce(secondAttempt.finish)
  })
})
