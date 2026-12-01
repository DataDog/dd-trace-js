'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { datadogRolldown } = require('../../../rolldown')

const OPTIONAL_DEPENDENCIES = Object.keys(require('../../../package.json').optionalDependencies)
// Installed in this repository, so they are bundled.
const BUNDLED_OPTIONAL_DEPENDENCIES = ['@opentelemetry/api', '@opentelemetry/api-logs']
const NATIVE_OPTIONAL_DEPENDENCIES = OPTIONAL_DEPENDENCIES.filter(name => !BUNDLED_OPTIONAL_DEPENDENCIES.includes(name))
const TRACER_DIRECTORY = `${fs.realpathSync(path.join(__dirname, '../../..')).replaceAll('\\', '/')}/`
const TRACER_MODULE = `${TRACER_DIRECTORY}packages/dd-trace/src/runtime_metrics/runtime_metrics.js`
const directories = []

describe('datadogRolldown', () => {
  const originalInjectGitMetadata = process.env.DD_BUNDLER_INJECT_GIT_METADATA

  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { force: true, recursive: true })
    if (originalInjectGitMetadata === undefined) {
      delete process.env.DD_BUNDLER_INJECT_GIT_METADATA
    } else {
      process.env.DD_BUNDLER_INJECT_GIT_METADATA = originalInjectGitMetadata
    }
    sinon.restore()
  })

  it('exports a Rolldown plugin without Vite hooks to CommonJS and ESM configurations', async () => {
    const namespace = await import(pathToFileURL(require.resolve('../../../rolldown')).href)
    const plugin = datadogRolldown()

    assert.strictEqual(namespace.datadogRolldown, datadogRolldown)
    assert.equal(plugin.name, 'datadog-rolldown')
    assert.equal(plugin.options.order, 'post')
    assert.equal(plugin.outputOptions.order, 'post')
    assert.equal(plugin.resolveId.order, 'pre')
    assert.equal(plugin.transform.order, 'pre')
    for (const hook of ['apply', 'applyToEnvironment', 'configResolved', 'enforce']) {
      assert.equal(plugin[hook], undefined, hook)
    }
  })

  describe('platform', () => {
    it('targets Node.js unless the build sets a platform', () => {
      const plugin = datadogRolldown()
      const input = { input: 'src/server.js' }

      assert.equal(plugin.options.handler(input).platform, 'node')
      assert.equal(plugin.options.handler({ ...input, platform: 'node' }).platform, 'node')
      assert.deepStrictEqual(input, { input: 'src/server.js' })
    })

    it('refuses to bundle for other platforms', () => {
      const plugin = datadogRolldown()

      for (const platform of ['browser', 'neutral']) {
        assert.throws(() => plugin.options.handler({ platform }), {
          message: `dd-trace/rolldown requires platform: 'node', but the build targets '${platform}'. ` +
            'Refusing to bundle.',
        })
      }
    })
  })

  describe('optional tracer dependencies', () => {
    it('externalizes optional dependencies imported by the tracer, bundling installed ones', () => {
      const { external } = datadogRolldown().options.handler({})

      for (const name of NATIVE_OPTIONAL_DEPENDENCIES) {
        assert.equal(external(name, TRACER_MODULE, false), true, name)
        assert.equal(external(`${name}/subpath`, TRACER_MODULE, false), true, name)
        assert.equal(external(name, '/app/node_modules/dd-trace/packages/dd-trace/index.js', false), true, name)
      }
      for (const name of [...BUNDLED_OPTIONAL_DEPENDENCIES, 'express', 'my-oxc-parser']) {
        assert.equal(external(name, TRACER_MODULE, false), false, name)
      }
      // The application still bundles its own imports of these packages.
      for (const name of OPTIONAL_DEPENDENCIES) {
        assert.equal(external(name, '/app/src/server.js', false), false, name)
        assert.equal(external(name, undefined, false), false, name)
      }
    })

    it('keeps missing pure JavaScript optional dependencies out of the bundle', () => {
      const createRequire = filename => {
        const tracerRequire = require('node:module').createRequire(filename)
        return {
          resolve (/** @type {string} */ name) {
            if (name !== '@opentelemetry/api-logs') return tracerRequire.resolve(name)
            throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' })
          },
        }
      }
      const { external } = loadPlugin({ 'node:module': { createRequire } }).datadogRolldown().options.handler({})

      assert.equal(external('@opentelemetry/api-logs', TRACER_MODULE, false), true)
      assert.equal(external('@opentelemetry/api', TRACER_MODULE, false), false)
    })

    it('merges every external shape and stays idempotent', () => {
      const userFunction = sinon.spy((/** @type {string} */ id, ...rest) => id === 'electron')
      /** @type {Array<[unknown, string[]]>} */
      const shapes = [
        ['electron', ['electron']],
        [/^electron$/, ['electron']],
        [['electron', /^node:/], ['electron', 'node:fs']],
        [userFunction, ['electron']],
        [[userFunction, 'node:fs'], ['electron', 'node:fs']],
      ]
      const plugin = datadogRolldown()

      for (const [userExternal, userIds] of shapes) {
        const { external } = plugin.options.handler({ external: userExternal })

        assert.equal(external('@datadog/native-metrics', TRACER_MODULE, false), true)
        assert.equal(external('@datadog/native-metrics', '/app/main.js', false), false)
        assert.equal(external('express', '/app/main.js', false), false)
        for (const id of userIds) assert.equal(external(id, '/app/main.js', false), true, id)
        assert.strictEqual(plugin.options.handler({ external }).external, external)
      }
      sinon.assert.calledWithExactly(userFunction, 'electron', '/app/main.js', false)
      sinon.assert.neverCalledWith(userFunction, '@datadog/native-metrics', TRACER_MODULE)
    })
  })

  describe('function and class names', () => {
    it('enables keepNames when the output is minified', () => {
      const plugin = datadogRolldown()
      const output = { format: 'esm', minify: true }

      assert.deepStrictEqual(plugin.outputOptions.handler(output), { format: 'esm', keepNames: true, minify: true })
      assert.deepStrictEqual(output, { format: 'esm', minify: true })
      assert.equal(plugin.outputOptions.handler({ minify: { compress: true } }).keepNames, true)
    })

    it('leaves unminified output and explicit keepNames untouched', () => {
      const plugin = datadogRolldown()

      for (const output of [{}, { minify: false }, { minify: 'dce-only' }, { minify: true, keepNames: false }]) {
        assert.equal(plugin.outputOptions.handler(output), undefined, JSON.stringify(output))
      }
    })
  })

  describe('instrumentation', () => {
    it('publishes the CommonJS exports of target packages', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const source = 'module.exports = function createApplication () { return "app" }\n'
      const resourcePath = write(packageDir, 'lib/express.js', source)
      const warn = sinon.spy()

      const result = datadogRolldown().transform.handler.call({ warn }, source, resourcePath)

      assert.match(result.code, /dd-trace:bundler:load/)
      assert.equal(result.map, null)
      sinon.assert.notCalled(warn)
      assert.equal(datadogRolldown().transform.handler.call({ warn }, source, '/app/src/express.js'), undefined)
    })

    it('redirects importers of ES modules instrumented by hooks to a Rolldown wrapper', async () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'hono', { type: 'module', version: '4.13.14' })
      const honoPath = write(packageDir, 'dist/hono.js', 'export class Hono {}\n')
      const indexPath = write(packageDir, 'dist/index.js', 'export { Hono } from "./hono.js";\n')
      const plugin = datadogRolldown()
      const wrapperId = `\0dd-trace-rolldown:${honoPath}`
      const context = { resolve: sinon.stub().resolves({ id: honoPath }), warn: sinon.spy() }

      const result = await plugin.resolveId.handler.call(context, './hono.js', indexPath, {})
      const code = await plugin.load.handler.call(context, wrapperId)

      assert.deepStrictEqual(result, { id: wrapperId, moduleSideEffects: true })
      assert.equal(plugin.load.filter.id.test(wrapperId), true)
      assert.equal(plugin.load.filter.id.test(`\0dd-trace-vite:${honoPath}`), false)
      assert.ok(code.includes('__binder, "./hono.js", "module")'))
      assert.match(code, /export \{[^}]*\$\d+ as "Hono"[^}]*\}/)
      sinon.assert.notCalled(context.warn)
      await plugin.buildEnd.call({})
    })

    it('instruments Windows backslash module ids while skipping tracer and non-package paths', async () => {
      const windowsExpress = 'C:\\app\\node_modules\\express\\lib\\express.js'
      const windowsTracerExpress = 'C:\\app\\node_modules\\dd-trace\\node_modules\\express\\lib\\express.js'
      const windowsAppExpress = 'C:\\app\\src\\express\\index.js'
      const windowsHono = 'C:\\app\\node_modules\\hono\\dist\\hono.js'
      const windowsHonoIndex = 'C:\\app\\node_modules\\hono\\dist\\index.js'
      const source = 'module.exports = {}\n'
      const instrumented = 'module.exports = { instrumented: true }\n'
      const instrument = sinon.stub().returns({ code: instrumented, map: null })
      const classify = sinon.stub().returns('esm-intercept')
      const close = sinon.stub().resolves()
      const createEsmWrapper = sinon.stub().resolves('export { $0 as "Hono" }')
      const plugin = loadPlugin({
        './bundler-transform': { classify, instrument },
        './bundler-esm-exports': { createEsmResolver: () => ({ close }), createEsmWrapper },
      }).datadogRolldown()
      const warn = sinon.spy()

      const transformed = plugin.transform.handler.call({ warn }, source, windowsExpress)
      assert.deepStrictEqual(transformed, { code: instrumented, map: null })
      sinon.assert.calledOnceWithExactly(instrument, sinon.match({ resourcePath: windowsExpress, source }))

      assert.equal(plugin.transform.handler.call({ warn }, source, windowsTracerExpress), undefined)
      assert.equal(plugin.transform.handler.call({ warn }, source, windowsAppExpress), undefined)
      sinon.assert.calledOnce(instrument)

      const resolve = sinon.stub().resolves({ id: windowsHono })
      const relativeResult = await plugin.resolveId.handler.call(
        { resolve, warn }, './hono.js', windowsHonoIndex, {}
      )
      const absoluteResult = await plugin.resolveId.handler.call(
        { resolve, warn }, windowsHono, 'C:\\app\\src\\server.js', {}
      )

      assert.deepStrictEqual(relativeResult, { id: `\0dd-trace-rolldown:${windowsHono}`, moduleSideEffects: true })
      assert.deepStrictEqual(absoluteResult, { id: `\0dd-trace-rolldown:${windowsHono}`, moduleSideEffects: true })
      assert.equal(plugin.resolveId.filter.id.test(windowsHono), true)
      sinon.assert.notCalled(warn)
      await plugin.buildEnd.call({})
      sinon.assert.calledOnce(close)
    })

    it('sets the git metadata banner once per entry chunk unless disabled', () => {
      const banner = 'process.env.DD_GIT_COMMIT_SHA = "abc123";\n'
      const getGitMetadataBanner = sinon.stub().returns(banner)
      const plugin = loadPlugin({ './bundler-utils': { getGitMetadataBanner } }).datadogRolldown()

      assert.equal(plugin.intro({ isEntry: false }), '')
      assert.equal(plugin.intro({ isEntry: true }), banner)
      assert.equal(plugin.intro({ isEntry: true }), banner)
      sinon.assert.calledOnce(getGitMetadataBanner)

      process.env.DD_BUNDLER_INJECT_GIT_METADATA = 'false'
      const disabled = loadPlugin({ './bundler-utils': { getGitMetadataBanner } }).datadogRolldown()
      assert.equal(disabled.intro({ isEntry: true }), '')
      sinon.assert.calledOnce(getGitMetadataBanner)
    })
  })
})

/**
 * Loads the plugin with stubs for the modules required by the shared Rollup-compatible hooks.
 *
 * @param {Record<string, object>} stubs
 * @returns {{ datadogRolldown: typeof datadogRolldown }}
 */
function loadPlugin (stubs) {
  const hooks = proxyquire('../../datadog-instrumentations/src/helpers/bundler-rollup-hooks', stubs)
  return proxyquire('../index', { '../datadog-instrumentations/src/helpers/bundler-rollup-hooks': hooks })
}

function createProject () {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-rolldown-'))
  directories.push(projectDir)
  return projectDir
}

/**
 * @param {string} projectDir
 * @param {string} name
 * @param {object} packageJson
 */
function createPackage (projectDir, name, packageJson) {
  const packageDir = path.join(projectDir, 'node_modules', name)
  fs.mkdirSync(packageDir, { recursive: true })
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name, ...packageJson }))
  return packageDir
}

/**
 * @param {string} directory
 * @param {string} file
 * @param {string} source
 */
function write (directory, file, source) {
  const target = path.join(directory, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, source)
  return target
}
