'use strict'

const assert = require('node:assert/strict')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { datadogRolldown } = require('../../../rolldown')

describe('datadogRolldown', () => {
  it('runs configuration after other plugins and instrumentation before them', () => {
    const plugin = datadogRolldown()

    assert.equal(plugin.options.order, 'post')
    assert.equal(plugin.outputOptions.order, 'post')
    assert.equal(plugin.resolveId.order, 'pre')
    assert.equal(plugin.transform.order, 'pre')
  })

  describe('platform', () => {
    it('defaults to Node.js and accepts an explicit Node.js target', () => {
      const plugin = datadogRolldown()

      assert.equal(plugin.options.handler({}).platform, 'node')
      assert.equal(plugin.options.handler({ platform: 'node' }).platform, 'node')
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

  it('adds tracer externals without replacing the configured externals', () => {
    const { external } = datadogRolldown().options.handler({ external: ['electron'] })

    assert.equal(external('@datadog/native-metrics', '/app/node_modules/dd-trace/index.js', false), true)
    assert.equal(external('@datadog/native-metrics', '/app/main.js', false), false)
    assert.equal(external('electron', '/app/main.js', false), true)
  })

  describe('function and class names', () => {
    it('enables keepNames when the output is minified', () => {
      const plugin = datadogRolldown()

      assert.equal(plugin.outputOptions.handler({ minify: true }).keepNames, true)
      assert.equal(plugin.outputOptions.handler({ minify: { compress: true } }).keepNames, true)
    })

    it('leaves unminified output and explicit keepNames untouched', () => {
      const plugin = datadogRolldown()

      for (const output of [{}, { minify: false }, { minify: 'dce-only' }, { minify: true, keepNames: false }]) {
        assert.equal(plugin.outputOptions.handler(output), undefined, JSON.stringify(output))
      }
    })
  })

  it('transforms Windows module IDs but skips dependencies inside a dd-trace install', () => {
    const appModule = String.raw`C:\app\node_modules\express\lib\express.js`
    const tracerModule = String.raw`C:\app\node_modules\dd-trace\node_modules\express\lib\express.js`
    const source = 'module.exports = {}'
    const rewritten = { code: 'module.exports = { instrumented: true }', map: null }
    const instrument = sinon.stub().returns(rewritten)
    const { transform } = loadPlugin({ './bundler-transform': { instrument } }).datadogRolldown()
    const context = { warn: sinon.spy() }

    assert.match(appModule, transform.filter.id)
    assert.match(String.raw`C:\app\node_modules\@apollo\server\dist\index.js`, transform.filter.id)
    assert.doesNotMatch(String.raw`C:\app\node_modules\express-extra\index.js`, transform.filter.id)
    assert.deepStrictEqual(transform.handler.call(context, source, appModule), rewritten)
    assert.equal(transform.handler.call(context, source, tracerModule), undefined)
    sinon.assert.calledOnceWithMatch(instrument, { resourcePath: appModule })
  })

  it('intercepts relative and absolute ESM imports with Windows module IDs', async () => {
    const target = String.raw`C:\app\node_modules\hono\dist\hono.js`
    const packageImporter = String.raw`C:\app\node_modules\hono\dist\index.js`
    const appImporter = String.raw`C:\app\src\server.js`
    const plugin = loadPlugin({
      './bundler-transform': { classify: () => 'esm-intercept' },
      './bundler-esm-exports': { createEsmWrapper: async () => 'export {}' },
    }).datadogRolldown()
    const context = { resolve: sinon.stub().resolves({ id: target }), warn: sinon.spy() }

    for (const [specifier, importer] of [['./hono.js', packageImporter], [target, appImporter]]) {
      assert.deepStrictEqual(await plugin.resolveId.handler.call(context, specifier, importer), {
        id: `\0dd-trace-rolldown:${target}`,
        moduleSideEffects: true,
      })
    }
    await plugin.buildEnd.call({})
  })
})

/**
 * @param {Record<string, object>} stubs
 * @returns {{ datadogRolldown: typeof datadogRolldown }}
 */
function loadPlugin (stubs) {
  const hooks = proxyquire('../../datadog-instrumentations/src/helpers/bundler-rollup-hooks', stubs)
  return proxyquire('../index', { '../datadog-instrumentations/src/helpers/bundler-rollup-hooks': hooks })
}
