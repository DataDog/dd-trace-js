'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')

const iitm = require('import-in-the-middle')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { datadogVite } = require('../../../vite')

const ROLLDOWN = { meta: { rolldownVersion: '1.0.0', viteVersion: '8.0.0' } }
const ROLLUP = { meta: { rollupVersion: '4.0.0', viteVersion: '7.0.0' } }
const OPTIONAL_DEPENDENCIES = Object.keys(require('../../../package.json').optionalDependencies)
// Installed in this repository, so they are bundled.
const BUNDLED_OPTIONAL_DEPENDENCIES = ['@opentelemetry/api', '@opentelemetry/api-logs']
const NATIVE_OPTIONAL_DEPENDENCIES = OPTIONAL_DEPENDENCIES.filter(name => !BUNDLED_OPTIONAL_DEPENDENCIES.includes(name))
const TRACER_DIRECTORY = `${fs.realpathSync(path.join(__dirname, '../../..')).replaceAll('\\', '/')}/`
const TRACER_MODULE = `${TRACER_DIRECTORY}packages/dd-trace/src/runtime_metrics/runtime_metrics.js`
const OTHER_TRACER_COPY_MODULE = '/app/node_modules/dd-trace/packages/dd-trace/src/runtime_metrics/runtime_metrics.js'
const directories = []

describe('datadogVite', () => {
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

  it('exports a build-time pre plugin to CommonJS and ESM configurations', async () => {
    const namespace = await import(pathToFileURL(require.resolve('../../../vite')).href)
    const plugin = datadogVite()

    assert.strictEqual(namespace.datadogVite, datadogVite)
    assert.equal(plugin.name, 'datadog-vite')
    assert.equal(plugin.apply, 'build')
    assert.equal(plugin.enforce, 'pre')
    assert.equal(plugin.configEnvironment, undefined)
  })

  describe('environment gating', () => {
    it('refuses to bundle with Vite versions lacking the Environment API', () => {
      const plugin = datadogVite()

      assert.throws(() => plugin.configResolved.call(ROLLUP, { build: {}, esbuild: {} }), {
        message: 'dd-trace/vite requires Vite 6 or newer. Refusing to bundle.',
      })
      plugin.configResolved.call(ROLLUP, { build: {}, environments: {}, esbuild: {} })
    })

    it('applies to server, SSR and library environments only', () => {
      const plugin = datadogVite()
      const applies = (name, consumer, build) => plugin.applyToEnvironment({ name, config: { build, consumer } })

      assert.equal(applies('ssr', 'server', { ssr: false }), true)
      assert.equal(applies('client', 'client', { ssr: true }), true)
      assert.equal(applies('client', 'client', { ssr: 'src/main.ts' }), true)
      assert.equal(applies('client', 'client', { lib: { entry: 'src/main.ts' }, ssr: false }), true)
      assert.equal(applies('client', 'client', { ssr: false }), false)
      // Electron Forge preload: a CommonJS client build with an explicit input.
      assert.equal(applies('client', 'client', { rollupOptions: { input: 'src/preload.ts' }, ssr: false }), false)
    })

    it('configures server, SSR and library environments only', () => {
      const plugin = datadogVite()
      const configure = (name, config) => {
        return configureEnvironment(ROLLUP, config, name, plugin)
      }

      assert.equal(typeof configure('ssr', {}).build.commonjsOptions.ignore, 'function')
      assert.equal(typeof configure('client', { build: { ssr: true } }).build.commonjsOptions.ignore, 'function')
      assert.equal(typeof configure('client', { build: { lib: {} } }).build.commonjsOptions.ignore, 'function')
      assert.equal(typeof configure('worker', { consumer: 'client', build: { lib: {} } }).build.commonjsOptions.ignore,
        'function')
      assert.deepStrictEqual(configure('client', { consumer: 'client' }).build, {})
      assert.deepStrictEqual(configure('preload', { consumer: 'client', build: {} }), { consumer: 'client', build: {} })
    })
  })

  describe('environments that build for Cloudflare Workers', () => {
    const dcModule = require.resolve('dc-polyfill').replaceAll('\\', '/')
    const createEnvironment = conditions => ({
      name: 'worker',
      config: { build: { ssr: true }, consumer: 'server', resolve: { conditions } },
    })
    const environment = createEnvironment(['workerd', 'worker', 'module'])

    it('get a plugin of their own next to the common one', () => {
      const plugin = datadogVite()

      assert.equal(plugin.applyToEnvironment(createEnvironment(['node', 'module'])), true)
      const [common, workersPlugin] = plugin.applyToEnvironment(environment)

      assert.deepStrictEqual(common, { ...plugin, configResolved: undefined })
      assert.equal(workersPlugin.name, 'datadog-vite:cloudflare-workers')
      const client = { ...environment, config: { ...environment.config, build: {}, consumer: 'client' } }
      assert.equal(plugin.applyToEnvironment(client), false)
    })

    it('give the packages the tracer instruments its own channels', () => {
      const { resolveId } = datadogVite().applyToEnvironment(environment)[1]
      const resolved = { id: dcModule }
      const context = { resolve: sinon.stub().returns(resolved) }
      const resolve = (...args) => resolveId.handler.apply(context, args)
      const instrumented = '/app/node_modules/undici/lib/core/diagnostics.js'

      assert.equal(resolveId.order, 'pre')
      for (const specifier of ['diagnostics_channel', 'node:diagnostics_channel']) {
        assert.equal(resolveId.filter.id.test(specifier), true)
        assert.equal(resolve(specifier, instrumented, { isEntry: false }), resolved)
        // Rollup only finds the default export of a CommonJS module when the plugin for those resolves it.
        sinon.assert.calledOnceWithExactly(context.resolve, dcModule, instrumented, { isEntry: false, skipSelf: true })
        context.resolve.resetHistory()
        assert.equal(resolve(specifier, '/app/node_modules/left-pad/index.js'), undefined)
        assert.equal(resolve(specifier, '/app/src/index.js'), undefined)
        assert.equal(resolve(specifier, undefined), undefined)
      }
      // Hooks of older Vite versions get every module.
      assert.equal(resolve('node:fs', '/app/node_modules/undici/index.js'), undefined)
      sinon.assert.notCalled(context.resolve)
    })

    it('replace the parts of dependencies that cannot run while modules load', () => {
      const { transform } = datadogVite().applyToEnvironment(environment)[1]
      const checks = path.join(path.dirname(dcModule), 'checks.js')
      const register = require.resolve('import-in-the-middle/lib/register.js')

      for (const id of [checks, register]) assert.equal(transform.filter.id.test(id), true, id)
      assert.match(transform.handler(fs.readFileSync(checks, 'utf8'), checks).code, /^module\.exports = new Proxy/)
      assert.match(transform.handler(fs.readFileSync(register, 'utf8'), register).code, /RETRY_DELAYS = \[\]/)
      assert.equal(transform.handler('export {}', '/app/src/index.js'), undefined)
    })

    it('do without import.meta.url in the CommonJS globals', () => {
      const { intro } = datadogVite().outputOptions.call({ ...ROLLUP, environment }, {})

      assert.match(intro, /createRequire\('file:\/\/\/worker\.js'\)/)
      assert.doesNotMatch(intro, /import\.meta/)
    })
  })

  describe('optional tracer dependencies', () => {
    it('externalizes optional dependencies imported by the tracer on Rolldown, bundling installed ones', () => {
      const external = configureEnvironment(ROLLDOWN, {}).build.rolldownOptions.external

      for (const name of NATIVE_OPTIONAL_DEPENDENCIES) {
        assert.equal(isExternal(external, name, TRACER_MODULE), true, name)
        assert.equal(isExternal(external, `${name}/subpath`, TRACER_MODULE), true, name)
        assert.equal(isExternal(external, name, OTHER_TRACER_COPY_MODULE), true, name)
        assert.equal(isExternal(external, name, OTHER_TRACER_COPY_MODULE.replaceAll('/', '\\')), true, name)
      }
      for (const name of BUNDLED_OPTIONAL_DEPENDENCIES) {
        assert.equal(isExternal(external, name, TRACER_MODULE), false, name)
      }
      for (const name of ['express', '@opentelemetry/api-extra', '@datadog/pprof-extra', 'my-oxc-parser']) {
        assert.equal(isExternal(external, name, TRACER_MODULE), false, name)
      }
    })

    it('bundles the application imports of optional dependencies on Rolldown', () => {
      const external = configureEnvironment(ROLLDOWN, {}).build.rolldownOptions.external

      for (const name of OPTIONAL_DEPENDENCIES) {
        assert.equal(isExternal(external, name), false, name)
        assert.equal(isExternal(external, name, '/app/node_modules/library/index.js'), false, name)
        assert.equal(external(name, undefined, false), false, name)
      }
    })

    it('keeps missing pure JavaScript optional dependencies out of the bundle with either bundler', () => {
      const missing = new Set(['@opentelemetry/api-logs'])
      const createRequire = sinon.spy(filename => {
        const tracerRequire = require('node:module').createRequire(filename)
        return {
          resolve (/** @type {string} */ name) {
            if (!missing.has(name)) return tracerRequire.resolve(name)
            throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' })
          },
        }
      })
      const { datadogVite } = proxyquire('../index', { 'node:module': { createRequire } })
      const configure = (context, config) => {
        return configureEnvironment(context, config, 'ssr', datadogVite()).build
      }

      const { external } = configure(ROLLDOWN, {}).rolldownOptions
      const { ignore } = configure(ROLLUP, {}).commonjsOptions

      assert.equal(isExternal(external, '@opentelemetry/api-logs', TRACER_MODULE), true)
      assert.equal(isExternal(external, '@opentelemetry/api', TRACER_MODULE), false)
      assert.equal(ignore('@opentelemetry/api-logs'), true)
      assert.equal(ignore('@opentelemetry/api'), false)
      sinon.assert.alwaysCalledWithExactly(createRequire, `${TRACER_DIRECTORY}index.js`)
    })

    it('merges every external shape on Rolldown', () => {
      const userFunction = sinon.spy((/** @type {string} */ id, ...rest) => id === 'electron')
      /** @type {Array<[unknown, string[]]>} */
      const shapes = [
        ['electron', ['electron']],
        [/^electron$/, ['electron']],
        [['electron', /^node:/], ['electron', 'node:fs']],
        [userFunction, ['electron']],
        // Vite concatenates arrays while merging configurations, even when one side is a function.
        [[userFunction, 'node:fs'], ['electron', 'node:fs']],
      ]

      for (const [userExternal, userIds] of shapes) {
        const external = configureEnvironment(ROLLDOWN, { build: { rolldownOptions: { external: userExternal } } })
          .build.rolldownOptions.external

        assert.equal(typeof external, 'function')
        assert.equal(isExternal(external, '@datadog/native-metrics', TRACER_MODULE), true)
        assert.equal(isExternal(external, '@datadog/native-metrics'), false)
        assert.equal(isExternal(external, 'express'), false)
        for (const id of userIds) assert.equal(isExternal(external, id), true, id)
      }
      sinon.assert.calledWithExactly(userFunction, 'electron', '/app/main.js', false)
      sinon.assert.neverCalledWith(userFunction, '@datadog/native-metrics', TRACER_MODULE)
    })

    it('reuses the aliased rollupOptions and stays idempotent across environments on Rolldown', () => {
      const rollupOptions = { external: ['electron'] }
      const plugin = datadogVite()

      configureEnvironment(ROLLDOWN, { build: { rollupOptions } }, 'ssr', plugin)
      const once = rollupOptions.external
      configureEnvironment(ROLLDOWN, { build: { rollupOptions } }, 'ssr', plugin)

      assert.strictEqual(rollupOptions.external, once)
      assert.equal(isExternal(once, 'electron'), true)

      const userFunction = () => false
      const functionOptions = { external: userFunction }
      configureEnvironment(ROLLDOWN, { build: { rolldownOptions: functionOptions } }, 'ssr', plugin)
      const wrapped = functionOptions.external
      configureEnvironment(ROLLDOWN, { build: { rolldownOptions: functionOptions } }, 'ssr', plugin)

      assert.notStrictEqual(wrapped, userFunction)
      assert.strictEqual(functionOptions.external, wrapped)
    })

    it('keeps optional dependency requires in place on Rollup, merging every ignore shape', () => {
      const userFunction = sinon.spy(id => id === 'user-ignored')
      const shapes = [undefined, ['user-ignored'], userFunction]

      for (const userIgnore of shapes) {
        const { build } = configureEnvironment(ROLLUP, { build: { commonjsOptions: { ignore: userIgnore } } })
        const { ignore } = build.commonjsOptions

        for (const name of NATIVE_OPTIONAL_DEPENDENCIES) assert.equal(ignore(`${name}/subpath`), true, name)
        for (const name of BUNDLED_OPTIONAL_DEPENDENCIES) assert.equal(ignore(name), false, name)
        assert.equal(ignore('express'), false)
        assert.equal(ignore('user-ignored'), userIgnore !== undefined)
        assert.equal(build.rollupOptions, undefined)
        assert.equal(build.rolldownOptions, undefined)
      }
      sinon.assert.neverCalledWith(userFunction, '@datadog/native-metrics/subpath')

      const commonjsOptions = {}
      const plugin = datadogVite()
      configureEnvironment(undefined, { build: { commonjsOptions } }, 'ssr', plugin)
      const once = commonjsOptions.ignore
      configureEnvironment(undefined, { build: { commonjsOptions } }, 'ssr', plugin)
      assert.strictEqual(commonjsOptions.ignore, once)
    })
  })

  describe('CommonJS globals in ESM output', () => {
    it('defines require, __filename and __dirname in every Rollup ESM chunk', async () => {
      const plugin = datadogVite()

      for (const format of [undefined, 'es', 'esm', 'module']) {
        const output = { format, intro: 'const userIntro = true;' }
        const { intro } = plugin.outputOptions.call(ROLLUP, output)

        assert.equal(output.intro, 'const userIntro = true;')
        assert.match(intro, /^import .+\nconst userIntro = true;$/s, format)
      }

      // Bundles built in different directories resolve against their own installation, without process-wide globals.
      const names = ['require', '__filename', '__dirname']
      const globals = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name))
      const { intro } = plugin.outputOptions.call(ROLLUP, {})
      for (const installation of ['first', 'second']) {
        const projectDir = createProject()
        write(createPackage(projectDir, '@datadog/native-metrics', { main: 'index.js' }), 'index.js',
          `module.exports = '${installation}'\n`)
        const chunk = fs.realpathSync(write(projectDir, 'dist/chunk.mjs',
          `${intro}export default [require('@datadog/native-metrics'), __filename, __dirname]\n`))

        const { default: bindings } = await import(pathToFileURL(chunk).href)
        assert.deepStrictEqual(bindings, [installation, chunk, path.dirname(chunk)])
      }
      assert.deepStrictEqual(names.map(name => Object.getOwnPropertyDescriptor(globalThis, name)), globals)
    })

    it('composes a user intro function', async () => {
      const userIntro = sinon.stub().resolves('const userIntro = true;')
      const { intro } = datadogVite().outputOptions.call(ROLLUP, { intro: userIntro })

      const code = await intro({ isEntry: true })
      assert.match(code, /^import \{ createRequire as \$dd_createRequire \} from 'node:module';\n.+\nconst userIntro = true;$/s)
      sinon.assert.calledOnceWithExactly(userIntro, { isEntry: true })
    })

    it('leaves CommonJS output and Rolldown untouched', () => {
      const plugin = datadogVite()

      assert.equal(plugin.outputOptions.call(ROLLUP, { format: 'cjs' }), undefined)
      assert.equal(plugin.outputOptions.call(ROLLDOWN, { format: 'es' }), undefined)
      assert.equal(plugin.outputOptions.call(ROLLDOWN, {}), undefined)
    })
  })

  describe('function and class names', () => {
    it('enables esbuild keepNames on Rollup when a built Node.js environment minifies with esbuild', () => {
      const client = { consumer: 'client', build: { minify: 'esbuild', ssr: false } }
      const ssr = (minify, extra) => ({ consumer: 'server', build: { minify, ssr: false, ...extra } })
      const keepsNames = (config, context) => {
        const resolved = { esbuild: { jsx: 'automatic' }, ...config, build: { ssr: false, ...config.build } }
        datadogVite().configResolved.call(context ?? ROLLUP, resolved)
        return resolved.esbuild && resolved.esbuild.keepNames
      }

      // Each environment resolves its own configuration, with its build options, unless the builder shares it.
      for (const builder of [undefined, { sharedConfigBuild: false }]) {
        const environments = { client, ssr: ssr('esbuild') }
        assert.equal(keepsNames({ builder, build: { minify: 'esbuild' }, environments }), undefined)
        assert.equal(keepsNames({ builder, build: { minify: 'esbuild', ssr: 'server.ts' }, environments }), true)
        assert.equal(keepsNames({ builder, build: { minify: 'esbuild', lib: {} }, environments }), true)
        assert.equal(keepsNames({ builder, build: { minify: false, ssr: true }, environments }), undefined)
        assert.equal(keepsNames({ builder, build: { minify: 'terser', ssr: true }, environments }), undefined)
      }
      // A shared configuration shares the esbuild options between every built environment.
      const shared = { sharedConfigBuild: true }
      assert.equal(keepsNames({ builder: shared, environments: { client, ssr: ssr(false) } }), undefined)
      assert.equal(keepsNames({ builder: shared, environments: { client, main: ssr('esbuild') } }), true)
      assert.equal(keepsNames({ builder: shared, environments: { client, main: ssr('terser') } }), undefined)

      const minifiedSsr = { build: { minify: 'esbuild', ssr: 'server.ts' }, environments: { ssr: ssr('esbuild') } }
      assert.equal(keepsNames({ ...minifiedSsr, esbuild: { keepNames: false } }), false)
      assert.equal(keepsNames({ ...minifiedSsr, esbuild: false }), false)
      assert.equal(keepsNames(minifiedSsr, ROLLDOWN), undefined)
    })

    it('enables output keepNames on Rolldown for minified environments', () => {
      const keepsNames = (name, build) => {
        const { output } = configureEnvironment(ROLLDOWN, { build }, name).build.rolldownOptions
        return Array.isArray(output) ? output.map(entry => entry.keepNames) : output?.keepNames
      }

      assert.equal(keepsNames('client', { lib: {}, minify: 'oxc' }), true)
      assert.equal(keepsNames('ssr', { minify: 'oxc' }), true)
      assert.equal(keepsNames('ssr', { minify: 'esbuild' }), true)
      assert.equal(keepsNames('ssr', { minify: 'terser' }), true)
      assert.equal(keepsNames('ssr', {}), undefined)
      assert.equal(keepsNames('client', { lib: {}, minify: false }), undefined)
      assert.equal(keepsNames('ssr', { minify: 'oxc', rolldownOptions: { output: { keepNames: false } } }), false)
      assert.deepStrictEqual(
        keepsNames('ssr', { minify: 'oxc', rolldownOptions: { output: [{ format: 'cjs' }, { keepNames: false }] } }),
        [true, false]
      )
    })

    it('enables terser keep_classnames and keep_fnames with either bundler', () => {
      for (const context of [ROLLUP, ROLLDOWN]) {
        const { build } = configureEnvironment(context, { build: { minify: 'terser', terserOptions: { ecma: 2020 } } })
        assert.deepStrictEqual(build.terserOptions, { ecma: 2020, keep_classnames: true, keep_fnames: true })

        const configured = configureEnvironment(context, {
          build: { minify: 'terser', terserOptions: { keep_fnames: false } },
        }).build.terserOptions
        assert.deepStrictEqual(configured, { keep_classnames: true, keep_fnames: false })

        assert.equal(configureEnvironment(context, { build: { minify: 'esbuild' } }).build.terserOptions, undefined)
      }
    })
  })

  describe('transform', () => {
    it('publishes the CommonJS exports of target packages', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const source = 'module.exports = function createApplication () { return "app" }\n'
      const resourcePath = write(packageDir, 'lib/express.js', source)
      const { result, warn } = runTransform(datadogVite(), source, resourcePath)

      const payloads = []
      const exports = executeCommonJs(result.code, payload => {
        payloads.push({ ...payload })
        payload.module = () => 'instrumented'
      })

      assert.equal(result.map, null)
      assert.equal(payloads.length, 1)
      assert.equal(typeof payloads[0].module, 'function')
      assert.deepStrictEqual({ ...payloads[0], module: undefined }, {
        module: undefined,
        package: 'express',
        path: 'express/lib/express.js',
        version: '4.22.1',
      })
      assert.equal(/** @type {Function} */ (exports)(), 'instrumented')
      sinon.assert.notCalled(warn)
    })

    it('leaves non-target, query, virtual and tracer modules untouched', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const unrelatedDir = createPackage(projectDir, 'unrelated', { main: 'index.js', version: '1.0.0' })
      const source = 'module.exports = {}\n'
      const resourcePath = write(packageDir, 'lib/express.js', source)
      const unrelatedPath = write(unrelatedDir, 'index.js', source)
      const applicationPath = write(projectDir, 'src/express/index.js', source)
      const tracerDependency = path.join(fs.realpathSync(path.join(__dirname, '../../..')),
        'node_modules/express/lib/express.js')
      const instrument = sinon.spy()
      const plugin = loadPlugin({ instrument }).datadogVite()

      for (const id of [
        unrelatedPath,
        applicationPath,
        `${resourcePath}?commonjs-module`,
        `${resourcePath}?commonjs-es-import`,
        `\0${resourcePath}`,
        '\0dd-trace-vite:init',
        tracerDependency,
      ]) {
        const { result, warn } = runTransform(plugin, source, id)
        assert.equal(result, undefined, id)
        sinon.assert.notCalled(warn)
      }
      sinon.assert.notCalled(instrument)
    })

    it('fails open with a warning for unsafe CommonJS bindings and helper failures', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const source = 'var module = { exports: {} }\n'
      const resourcePath = write(packageDir, 'lib/express.js', source)

      const unsafe = runTransform(datadogVite(), source, resourcePath)
      assert.equal(unsafe.result, undefined)
      sinon.assert.calledOnceWithExactly(unsafe.warn, sinon.match(/unsafe wrapper bindings/))

      fs.unlinkSync(resourcePath)
      const failed = runTransform(datadogVite(), source, resourcePath)
      assert.equal(failed.result, undefined)
      sinon.assert.calledOnceWithExactly(failed.warn, sinon.match(/ENOENT/))
    })

    it('keeps the shared helper fail-open contract when the warning handler throws', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const source = 'var module = { exports: {} }\n'
      const resourcePath = write(packageDir, 'lib/express.js', source)
      const warn = sinon.stub().throws(new Error('warning failed'))

      assert.equal(datadogVite().transform.handler.call({ warn }, source, resourcePath), undefined)
      sinon.assert.calledOnce(warn)
    })

    it('filters the transform hook to target packages', () => {
      const { filter } = datadogVite().transform

      assert.equal(filter.id.test('/app/node_modules/express/lib/express.js'), true)
      assert.equal(filter.id.test('/app/node_modules/@langchain/langgraph/dist/index.js'), true)
      assert.equal(filter.id.test('/app/node_modules/unrelated/index.js'), false)
      assert.equal(filter.id.test('/app/src/server.ts'), false)
    })

    it('returns no transform when a rewrite target is outside its supported version range', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'bullmq', { version: '5.65.0' })
      const source = 'class Queue { async add () { return "added" } }\nmodule.exports = { Queue }\n'
      const resourcePath = write(packageDir, 'dist/cjs/classes/queue.js', source)
      const { result, warn } = runTransform(datadogVite(), source, resourcePath)

      assert.equal(result, undefined)
      sinon.assert.notCalled(warn)
    })

    it('leaves loading the tracer to the application', () => {
      const plugin = datadogVite()

      for (const source of ['dd-trace', 'dd-trace-electron', 'virtual:dd-trace-vite/init']) {
        assert.equal(plugin.resolveId.filter.id.test(source), false, source)
      }
      assert.equal(runTransform(plugin, 'export const value = 1\n', '/app/src/server.ts').result, undefined)
    })

    it('passes the instrumentation source map through', () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'express', { main: 'index.js', version: '4.22.1' })
      const resourcePath = write(packageDir, 'lib/express.js', 'module.exports = {}\n')
      const map = { mappings: 'AAAA', version: 3 }
      const instrument = sinon.stub().callsFake(({ warn }) => {
        warn(new Error('rewriter warning'))
        return { code: 'module.exports = { rewritten: true }\n', map }
      })
      const plugin = loadPlugin({ instrument }).datadogVite()

      const { result, warn } = runTransform(plugin, 'module.exports = {}\n', resourcePath)

      assert.deepStrictEqual(result, { code: 'module.exports = { rewritten: true }\n', map })
      sinon.assert.calledOnceWithExactly(warn, 'rewriter warning')
      sinon.assert.calledOnceWithMatch(instrument, { resourcePath, source: 'module.exports = {}\n' })
    })
  })

  describe('ESM export interception', () => {
    const HONO_SOURCE = 'export * from "./star.js";\n' +
      'export class Hono { name () { return "original" } }\n' +
      'export default { kind: "default" };\n'

    /**
     * hono's ES module files are instrumented by hooks: `dist/hono.js` and `dist/compose.js`.
     */
    function createHono () {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'hono', { type: 'module', version: '4.13.14' })
      write(packageDir, 'dist/star.js', 'export const star = "star";\n')
      write(packageDir, 'dist/index.js', 'export { Hono } from "./hono.js";\n')
      return {
        honoPath: write(packageDir, 'dist/hono.js', HONO_SOURCE),
        indexPath: path.join(packageDir, 'dist/index.js'),
        packageDir,
        projectDir,
      }
    }

    it('redirects importers of ES modules instrumented by hooks to a wrapper', async () => {
      const { honoPath, indexPath } = createHono()
      const plugin = datadogVite()
      const wrapperId = `\0dd-trace-vite:${honoPath}`

      const { context, result } = await runResolveId(plugin, './hono.js', indexPath, honoPath)

      assert.deepStrictEqual(result, { id: wrapperId, moduleSideEffects: true })
      sinon.assert.calledOnceWithExactly(context.resolve, './hono.js', indexPath, { skipSelf: true })
      sinon.assert.notCalled(context.warn)

      // The wrapper reaches the original module unwrapped and the same IITM runtime as esbuild.
      const wrapper = await runResolveId(plugin, honoPath, wrapperId, honoPath, { attributes: {} })
      assert.deepStrictEqual(wrapper.result, { id: honoPath })
      sinon.assert.calledOnceWithExactly(wrapper.context.resolve, honoPath, honoPath, {
        attributes: {},
        skipSelf: true,
      })
      const iitmPath = require.resolve('import-in-the-middle/lib/register.js')
      const runtime = await runResolveId(plugin, iitmPath, wrapperId, iitmPath)
      sinon.assert.calledOnceWithExactly(runtime.context.resolve, iitmPath, honoPath, { skipSelf: true })

      // A module importing itself reaches itself.
      assert.deepStrictEqual((await runResolveId(plugin, './hono.js', honoPath, honoPath)).result, { id: honoPath })
    })

    it('leaves imports that cannot reach an ES module instrumented by hooks to the bundler', async () => {
      const { honoPath, indexPath, packageDir, projectDir } = createHono()
      const plugin = datadogVite()
      const application = path.join(projectDir, 'src/server.mjs')

      for (const [source, importer, options] of [
        ['./hono.js', application, {}],
        ['./hono.js', undefined, {}],
        ['./hono.js', indexPath, { isEntry: true }],
        ['unrelated', application, {}],
        ['./hono.js?raw', indexPath, {}],
        [`\0${honoPath}`, indexPath, {}],
        ['./hono.js', `\0${indexPath}`, {}],
      ]) {
        const { context, result } = await runResolveId(plugin, source, importer, honoPath, options)
        assert.equal(result, undefined, `${source} from ${importer}`)
        sinon.assert.notCalled(context.resolve)
      }

      for (const resolved of [
        null,
        { id: 'hono', external: true },
        { id: `${honoPath}?query` },
        { id: path.join(packageDir, 'dist/index.js') },
        { id: path.join(packageDir, 'dist/star.js') },
      ]) {
        const { result } = await runResolveId(plugin, 'hono', application, resolved)
        assert.deepStrictEqual(result, resolved)
      }
    })

    it('registers replaceable exports with IITM instead of publishing on the bundler channel', async () => {
      const { honoPath, indexPath } = createHono()
      const plugin = datadogVite()
      const wrapperId = `\0dd-trace-vite:${honoPath}`
      await runResolveId(plugin, './hono.js', indexPath, honoPath)
      const code = await plugin.load.handler.call(createResolveContext(), wrapperId)

      assert.equal(plugin.load.filter.id.test(wrapperId), true)
      assert.doesNotMatch(code, /dd-trace:bundler:load|new Proxy/)
      const registrations = []
      let proxy
      const importerSource = 'import { Hono } from "./wrapper.mjs";\nexport const getHono = () => Hono;\n'
      const { exports, importer } = await importWrapper(honoPath, code, importerSource, (module, specifier) => {
        registrations.push(specifier)
        proxy = module
        assert.equal(Object.prototype.toString.call(module), '[object Module]')
        assert.deepStrictEqual(Object.keys(module).sort(), ['Hono', 'default', 'star'])
        assert.equal(new module.Hono().name(), 'original')
        module.Hono = class Instrumented extends module.Hono {}
        Object.defineProperty(module, 'star', { value: 'replaced' })
      })

      assert.deepStrictEqual(registrations, ['./hono.js'])
      assert.equal(exports.Hono.name, 'Instrumented')
      assert.equal(importer.getHono(), exports.Hono)
      assert.equal(exports.star, 'replaced')
      assert.deepStrictEqual(exports.default, { kind: 'default' })

      // Replacements stay live for every importer.
      proxy.default = { kind: 'replaced' }
      assert.deepStrictEqual(exports.default, { kind: 'replaced' })
      assert.deepStrictEqual(proxy.default, { kind: 'replaced' })
      assert.equal(new proxy.Hono().name(), 'original')
    })

    it('registers package-name imports once and lets IITM replace the default export returned by a hook', async () => {
      const projectDir = createProject()
      const packageDir = createPackage(projectDir, 'connect', { main: 'index.js', type: 'module', version: '3.7.0' })
      const indexPath = write(packageDir, 'index.js', 'export default function connect () { return "app" }\n')
      const application = path.join(projectDir, 'src/server.mjs')
      const plugin = datadogVite()
      const wrapperId = `\0dd-trace-vite:${indexPath}`

      const internal = await runResolveId(plugin, '../index.js', path.join(packageDir, 'lib/router.js'), indexPath)
      assert.deepStrictEqual(internal.result, { id: indexPath })
      assert.deepStrictEqual((await runResolveId(plugin, 'connect', application, indexPath)).result,
        { id: wrapperId, moduleSideEffects: true })
      await runResolveId(plugin, 'connect', path.join(projectDir, 'src/other.mjs'), indexPath)

      const registrations = []
      const code = await plugin.load.handler.call(createResolveContext(), wrapperId)
      const onHook = sinon.stub().returns(() => 'instrumented')
      let namespace
      const hook = new iitm.Hook(['connect'], (namespace, name, baseDir) => {
        return baseDir === packageDir ? onHook(namespace, name, baseDir) : namespace
      })
      try {
        const { exports } = await importWrapper(indexPath, code, '', (module, specifier) => {
          namespace = module
          registrations.push(specifier)
        })

        assert.deepStrictEqual(registrations, ['connect'])
        sinon.assert.calledOnceWithExactly(onHook, namespace, 'connect', packageDir)
        assert.equal(exports.default(), 'instrumented')
      } finally {
        hook.unhook()
      }
    })

    it('keeps registrations available to hooks installed after the wrapper runs', async () => {
      const { honoPath, indexPath } = createHono()
      const plugin = datadogVite()
      await runResolveId(plugin, './hono.js', indexPath, honoPath)
      const code = await plugin.load.handler.call(createResolveContext(), `\0dd-trace-vite:${honoPath}`)
      const { exports } = await importWrapper(honoPath, code, '', () => {})
      const hook = new iitm.Hook([honoPath], namespace => {
        namespace.Hono = class Instrumented {}
      })
      try {
        assert.equal(exports.Hono.name, 'Instrumented')
      } finally {
        hook.unhook()
      }
    })

    it('keeps named-only exports when an IITM hook returns a replacement object', async () => {
      const { honoPath, indexPath } = createHono()
      fs.writeFileSync(honoPath, 'export class Hono {}\n')
      const plugin = datadogVite()
      await runResolveId(plugin, './hono.js', indexPath, honoPath)
      const code = await plugin.load.handler.call(createResolveContext(), `\0dd-trace-vite:${honoPath}`)
      const hook = new iitm.Hook([honoPath], () => ({ replacement: true }))
      try {
        const { exports } = await importWrapper(honoPath, code, '', () => {})
        assert.deepStrictEqual(Object.keys(exports), ['Hono'])
        assert.equal(exports.Hono.name, 'Hono')
      } finally {
        hook.unhook()
      }
    })

    it('leaves Orchestrion targets to the transform and fails open when exports cannot be analyzed', async () => {
      const projectDir = createProject()
      const bullmq = createPackage(projectDir, 'bullmq', { type: 'module', version: '5.66.0' })
      const queuePath = write(bullmq, 'dist/esm/classes/queue.js', 'export class Queue {}\n')
      const { honoPath, indexPath } = createHono()
      fs.writeFileSync(honoPath, 'export class Hono {\n')
      const plugin = datadogVite()

      const rewritten = await runResolveId(plugin, './queue.js', path.join(path.dirname(queuePath), 'index.js'),
        queuePath)
      assert.deepStrictEqual(rewritten.result, { id: queuePath })

      const invalid = await runResolveId(plugin, './hono.js', indexPath, honoPath)
      assert.deepStrictEqual(invalid.result, { id: honoPath })
      sinon.assert.calledOnceWithMatch(invalid.context.warn, `Skipped intercepting the exports of ${honoPath}`)

      // The analysis is cached for the build.
      const cached = await runResolveId(plugin, './hono.js', indexPath, honoPath)
      sinon.assert.notCalled(cached.context.warn)
      await assert.rejects(plugin.load.handler.call(createResolveContext(), `\0dd-trace-vite:${honoPath}`),
        { message: `Could not analyze the exports of ${honoPath}` })
    })

    it('keeps interception state per environment and closes the ESM resolver after each build', async () => {
      const { honoPath, indexPath } = createHono()
      write(path.dirname(honoPath), 'star.js', 'export * from "./nested.js";\n')
      write(path.dirname(honoPath), 'nested.js', 'export const star = "nested";\n')
      const resolvers = []
      const { datadogVite } = proxyquire('../index', {
        '../datadog-instrumentations/src/helpers/bundler-esm-exports': {
          createEsmResolver: () => {
            const resolver = {
              close: sinon.stub().rejects(new Error('closed')),
              resolve: sinon.stub().callsFake((specifier, parent) => Promise.resolve(new URL(specifier, parent).href)),
            }
            resolvers.push(resolver)
            return resolver
          },
        },
      })
      const plugin = datadogVite()
      const ssr = { name: 'ssr' }
      const main = { name: 'main' }
      const wrapperId = `\0dd-trace-vite:${honoPath}`

      await runResolveId(plugin, './hono.js', indexPath, honoPath, {}, ssr)
      // The wrapper reports the specifier of the first import of the build.
      await runResolveId(plugin, 'hono/dist/hono.js', indexPath, honoPath, {}, ssr)
      await runResolveId(plugin, 'hono/dist/hono.js', indexPath, honoPath, {}, main)
      const ssrCode = await plugin.load.handler.call(createResolveContext(ssr), wrapperId)
      const mainCode = await plugin.load.handler.call(createResolveContext(main), wrapperId)

      assert.ok(ssrCode.includes('__binder, "./hono.js", "module")'))
      assert.ok(mainCode.includes('__binder, "hono/dist/hono.js", "module")'))
      assert.match(mainCode, /export \{[^}]*\$\d+ as "star"[^}]*\}/)
      assert.equal(resolvers.length, 2)

      await plugin.buildEnd.call({ environment: ssr })
      await plugin.buildEnd.call({ environment: ssr })
      await plugin.buildEnd.call({ environment: { name: 'client' } })
      sinon.assert.calledOnce(resolvers[0].close)
      sinon.assert.notCalled(resolvers[1].close)

      // Rebuilds retain each environment's original specifier but analyze changed exports again.
      write(path.dirname(honoPath), 'nested.js', 'export const changed = "changed";\n')
      const rebuilt = await plugin.load.handler.call(createResolveContext(ssr), wrapperId)
      assert.ok(rebuilt.includes('__binder, "./hono.js", "module")'))
      assert.match(rebuilt, /export \{[^}]*\$\d+ as "changed"[^}]*\}/)
      assert.doesNotMatch(rebuilt, /as "star"/)
      assert.equal(resolvers.length, 3)
    })

    it('only resolves specifiers that may reach generated or instrumented modules', () => {
      const { filter } = datadogVite().resolveId

      for (const source of ['./hono.js', '../index.js', '/app/node_modules/hono/x.js', '#internal',
        'C:/app/node_modules/hono/x.js', String.raw`C:\app\x.js`, 'hono', 'hono/dist/hono.js',
        '@langchain/core/runnables']) {
        assert.equal(filter.id.test(source), true, source)
      }
      for (const source of ['unrelated', 'virtual:other', '\0virtual:other', 'my-hono', 'node:http']) {
        assert.equal(filter.id.test(source), false, source)
      }
    })

    it('leaves generated wrappers untransformed', () => {
      const plugin = datadogVite()

      assert.equal(runTransform(plugin, 'export {}\n', '\0dd-trace-vite:/app/node_modules/hono/dist/hono.js').result,
        undefined)
      assert.equal(plugin.load.handler.call(createResolveContext(), '/app/src/main.js'), undefined)
    })
  })

  describe('git metadata', () => {
    it('sets the git metadata banner once per entry chunk', () => {
      const banner = 'process.env.DD_GIT_COMMIT_SHA = "abc123";\n'
      const getGitMetadataBanner = sinon.stub().returns(banner)
      const plugin = loadPlugin({ getGitMetadataBanner }).datadogVite()

      assert.equal(plugin.intro({ isEntry: false }), '')
      assert.equal(plugin.intro({ isEntry: true }), banner)
      assert.equal(plugin.intro({ isEntry: true }), banner)
      sinon.assert.calledOnce(getGitMetadataBanner)
    })

    it('looks up missing git metadata only once', () => {
      const getGitMetadataBanner = sinon.stub().returns('')
      const plugin = loadPlugin({ getGitMetadataBanner }).datadogVite()

      assert.equal(plugin.intro({ isEntry: true }), '')
      assert.equal(plugin.intro({ isEntry: true }), '')
      sinon.assert.calledOnce(getGitMetadataBanner)
    })

    it('skips git metadata when DD_BUNDLER_INJECT_GIT_METADATA=false', () => {
      process.env.DD_BUNDLER_INJECT_GIT_METADATA = 'false'
      const getGitMetadataBanner = sinon.stub().returns('process.env.DD_GIT_COMMIT_SHA = "abc123";\n')
      const plugin = loadPlugin({ getGitMetadataBanner }).datadogVite()

      assert.equal(plugin.intro({ isEntry: true }), '')
      sinon.assert.notCalled(getGitMetadataBanner)
    })
  })
})

/**
 * @param {{ getGitMetadataBanner?: Function, instrument?: Function }} stubs
 * @returns {{ datadogVite: typeof datadogVite }}
 */
function loadPlugin ({ getGitMetadataBanner, instrument }) {
  const stubs = {}
  if (getGitMetadataBanner) {
    stubs['../datadog-instrumentations/src/helpers/bundler-utils'] = { getGitMetadataBanner }
  }
  if (instrument) stubs['../datadog-instrumentations/src/helpers/bundler-transform'] = { instrument }
  return proxyquire('../index', stubs)
}

/**
 * @param {object} context
 * @param {object} config
 * @param {string} [name]
 * @param {ReturnType<typeof datadogVite>} [plugin]
 */
function configureEnvironment (context, config, name = 'ssr', plugin = datadogVite()) {
  const environment = { consumer: name === 'client' ? 'client' : 'server', build: {}, ...config }
  plugin.configResolved.call(context, {
    build: environment.build,
    environments: { [name]: environment },
    esbuild: false,
  })
  return environment
}

/**
 * Mirrors how Rollup and Rolldown match an `external` option against an import.
 *
 * @param {string | RegExp | Array<string | RegExp> | Function} external
 * @param {string} id
 * @param {string | undefined} [parentId]
 */
function isExternal (external, id, parentId = '/app/main.js') {
  if (typeof external === 'function') return Boolean(external(id, parentId, false))
  return [external].flat().some(entry => typeof entry === 'string' ? entry === id : entry.test(id))
}

/**
 * @param {object} [environment]
 */
function createResolveContext (environment) {
  return { environment, resolve: sinon.stub(), warn: sinon.spy() }
}

/**
 * @param {object} plugin
 * @param {string} source
 * @param {string | undefined} importer
 * @param {string | object | null} resolved What the other plugins resolve the source to.
 * @param {object} [options]
 * @param {object} [environment]
 */
async function runResolveId (plugin, source, importer, resolved, options = {}, environment) {
  const context = createResolveContext(environment)
  context.resolve.resolves(typeof resolved === 'string' ? { id: resolved } : resolved)
  const result = await plugin.resolveId.handler.call(context, source, importer, options)
  return { context, result }
}

/**
 * Imports a generated wrapper with the real IITM runtime, observing only this module's registration.
 *
 * @param {string} resourcePath
 * @param {string} code
 * @param {string} importerSource A module importing `./wrapper.mjs`.
 * @param {(namespace: Record<string, unknown>, specifier: string) => void} onRegister
 */
async function importWrapper (resourcePath, code, importerSource, onRegister) {
  const directory = fs.mkdtempSync(path.join(path.dirname(resourcePath), 'wrapper-'))
  const moduleURL = pathToFileURL(resourcePath).href
  const iitmPath = require.resolve('import-in-the-middle/lib/register.js')
  const wrapperPath = write(directory, 'wrapper.mjs', code
    .replace(JSON.stringify(resourcePath), JSON.stringify(moduleURL))
    .replace(JSON.stringify(iitmPath), JSON.stringify(pathToFileURL(iitmPath).href)))
  const importerPath = write(directory, 'importer.mjs', importerSource)
  const hook = (url, namespace, specifier) => {
    if (url === moduleURL) onRegister(namespace, specifier)
  }
  iitm.addHook(hook)
  try {
    return {
      exports: await import(pathToFileURL(wrapperPath).href),
      importer: await import(pathToFileURL(importerPath).href),
    }
  } finally {
    iitm.removeHook(hook)
  }
}

/**
 * @param {object} plugin
 * @param {string} code
 * @param {string} id
 */
function runTransform (plugin, code, id) {
  const warn = sinon.spy()
  const context = { warn }
  return { result: plugin.transform.handler.call(context, code, id), warn }
}

/**
 * @param {string} code
 * @param {(payload: { module: unknown, package: string, path: string, version: string }) => void} publish
 */
function executeCommonJs (code, publish) {
  const module = { exports: {} }
  const require = request => {
    assert.equal(request.startsWith('.'), true)
    return {
      channel: name => {
        assert.equal(name, 'dd-trace:bundler:load')
        return { hasSubscribers: true, publish }
      },
    }
  }
  const wrapper = vm.runInNewContext(`(function (exports, require, module) {${code}\n})`, {})
  wrapper(module.exports, require, module)
  return module.exports
}

function createProject () {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-vite-'))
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
