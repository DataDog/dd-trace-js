'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { SourceMap } = require('node:module')
const os = require('node:os')
const path = require('node:path')

const { after, before, describe, it } = require('mocha')

const ddPlugin = require('../index')
const transformTypeScript =
  require('../../datadog-instrumentations/test/helpers/bundler-esm-exports/transform-typescript')

const FIXTURES = path.join(__dirname, '../../datadog-instrumentations/test/helpers/bundler-esm-exports')

/**
 * @param {object} [initialOptions]
 */
function captureOnLoad (initialOptions = {}) {
  let onEnd
  let onLoad
  ddPlugin.setup({
    esbuild: { transformSync: transformTypeScript },
    initialOptions,
    /** @param {Function} callback */
    onEnd (callback) {
      onEnd = callback
    },
    onResolve () {},
    /**
     * @param {object} options
     * @param {Function} callback
     */
    onLoad (options, callback) {
      onLoad = callback
    },
  })
  /** @param {object} args */
  return async function runOnLoad (args) {
    try {
      return await onLoad(args)
    } finally {
      await onEnd()
    }
  }
}

/**
 * @param {object} [initialOptions]
 */
function loadBuiltinWrapper (initialOptions) {
  const onLoad = captureOnLoad(initialOptions)
  return onLoad({
    path: `${path.resolve('/_dd_esm_internal_')}${path.sep}node:dns/promises._dd_esbuild_intercepted`,
    pluginData: {
      internal: true,
      isESM: true,
      pkgOfInterest: true,
      raw: 'node:dns/promises',
    },
  })
}

/** @param {object} [initialOptions] */
function captureOnResolve (initialOptions = {}) {
  let onResolve
  ddPlugin.setup({
    initialOptions,
    onEnd () {},
    /**
     * @param {object} options
     * @param {Function} callback
     */
    onResolve (options, callback) {
      onResolve = callback
    },
    onLoad () {},
  })
  return onResolve
}

describe('datadog-esbuild plugin', () => {
  it('ignores builtins without a package path', () => {
    const onResolve = captureOnResolve()

    const result = onResolve({
      path: 'fs',
      resolveDir: process.cwd(),
      kind: 'require-call',
      namespace: 'file',
      importer: '/app/index.js',
    })

    assert.strictEqual(result, undefined)
  })

  it('resolves ESM imports of builtins to an absolute path', () => {
    const onResolve = captureOnResolve({ format: 'esm' })

    const result = onResolve({
      path: 'node:fs',
      resolveDir: process.cwd(),
      kind: 'import-statement',
      namespace: 'file',
      importer: path.resolve('app/index.mjs'),
    })

    // esbuild rejects a non-absolute path in the file namespace, and on Windows that needs a drive letter.
    assert.strictEqual(result.path, path.resolve(result.path))
  })

  describe('Orchestrion rewrite targets', () => {
    const pkg = '@langchain/langgraph'
    const version = '1.4.19'
    const dcModuleLiteral = JSON.stringify(require.resolve('dc-polyfill').replaceAll('\\', '/'))
    let projectDir

    before(() => {
      projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-esbuild-plugin-')))
      for (const [name, packageVersion] of [
        [pkg, version],
        ['express', '4.22.1'],
        ['left-pad', '1.3.0'],
        ['@wdio/runner', '9.0.0'],
        ['@modelcontextprotocol/sdk', '1.27.1'],
      ]) {
        const packageDir = path.join(projectDir, 'node_modules', name)
        fs.mkdirSync(packageDir, { recursive: true })
        fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
          name,
          version: packageVersion,
          ...(name === pkg && { type: 'module', main: 'dist/pregel/index.cjs' }),
        }))
        fs.writeFileSync(path.join(packageDir, 'index.js'), 'module.exports = {}\n')
      }
      fs.mkdirSync(path.join(projectDir, 'node_modules', pkg, 'dist/pregel'), { recursive: true })
      fs.writeFileSync(path.join(projectDir, 'node_modules', pkg, 'dist/pregel/index.cjs'), 'module.exports = {}\n')
      fs.mkdirSync(path.join(projectDir, 'node_modules/express/lib'), { recursive: true })
      fs.writeFileSync(path.join(projectDir, 'node_modules/express/lib/express.js'), 'module.exports = {}\n')
    })

    after(() => {
      fs.rmSync(projectDir, { recursive: true, force: true })
    })

    /**
     * @param {string} request
     * @param {object} [initialOptions]
     */
    function resolve (request, initialOptions) {
      const onResolve = captureOnResolve(initialOptions)
      return onResolve({
        path: request,
        resolveDir: projectDir,
        kind: request.endsWith('.js') ? 'import-statement' : 'require-call',
        namespace: 'file',
        importer: path.join(projectDir, 'app.js'),
      })
    }

    for (const [extension, isESM] of [['cjs', false], ['js', true]]) {
      describe(isESM ? 'ESM (.js)' : 'CommonJS', () => {
        const modulePath = `dist/pregel/index.${extension}`
        const source = 'class Pregel { async stream () { return [] } }\n' +
          (isESM ? 'export { Pregel }\n' : 'module.exports = { Pregel }\n')
        let resourcePath

        before(() => {
          resourcePath = path.join(projectDir, 'node_modules', pkg, modulePath)
          fs.writeFileSync(resourcePath, source)
        })

        it('resolves rewrite-only targets without the IITM suffix', () => {
          const request = `${pkg}/${modulePath}`
          const result = resolve(request, { format: isESM ? 'esm' : 'cjs' })

          assert.equal(result.path, resourcePath)
          assert.deepEqual(result.pluginData, {
            version,
            pkg,
            path: modulePath,
            full: resourcePath,
            raw: request,
            pkgOfInterest: true,
            rewriteOnly: true,
            kind: isESM ? 'import-statement' : 'require-call',
            internal: false,
            isESM,
          })
        })

        it('rewrites pure targets and publishes activation with the target file path', async () => {
          const resolved = resolve(`${pkg}/${modulePath}`)
          // Even a package entrypoint must activate the specific target file, not the bare package name.
          resolved.pluginData.raw = pkg
          const onLoad = captureOnLoad()
          const result = await onLoad(resolved)

          assert.match(result.contents, /orchestrion:@langchain\/langgraph:Pregel_stream/)
          assert.ok(result.contents.includes(dcModuleLiteral), 'dc-polyfill must be an absolute literal')
          assert.ok(result.contents.includes(JSON.stringify({
            activate: true,
            package: pkg,
            version,
            path: `${pkg}/${modulePath}`,
          })))
          assert.match(result.contents, /if \(__dd_ch.hasSubscribers\) __dd_ch.publish/)
          assert.doesNotMatch(result.contents, /payload.module|import-in-the-middle|register\(/)
          assert.equal(result.loader, 'js')
          assert.equal(result.resolveDir, path.dirname(resourcePath))
          if (isESM) {
            assert.ok(result.contents.includes(`import __dd_dc from ${dcModuleLiteral}`))
            assert.doesNotMatch(result.contents, /require\(/)
          } else {
            assert.ok(result.contents.includes(`require(${dcModuleLiteral}).channel('dd-trace:bundler:load')`))
          }

          const inlineMap = result.contents.match(/sourceMappingURL=data:application\/json;base64,([^\n]+)/)
          assert.ok(inlineMap, 'rewritten source map should be inlined')
          const map = JSON.parse(Buffer.from(inlineMap[1], 'base64').toString())
          assert.equal(map.version, 3)
          assert.deepEqual(map.sources, [path.basename(resourcePath)])
          assert.ok(map.mappings, 'rewritten map should retain position mappings')
          assert.deepEqual(map.sourcesContent, [source])
        })

        it('does not publish exports or activation when the function query does not match', async () => {
          const unmatchedSource = isESM ? 'export const notPregel = true\n' : 'module.exports = { notPregel: true }\n'
          fs.writeFileSync(resourcePath, unmatchedSource)
          try {
            const onLoad = captureOnLoad()
            const result = await onLoad(resolve(`${pkg}/${modulePath}`))

            assert.equal(result.contents, unmatchedSource)
            assert.doesNotMatch(result.contents, /dd-trace:bundler:load/)
          } finally {
            fs.writeFileSync(resourcePath, source)
          }
        })

        if (isESM) {
          it('avoids colliding with existing bindings in the activation import', async () => {
            fs.writeFileSync(resourcePath, `const __dd_dc = true\nconst __dd_dc1 = true\n${source}`)
            try {
              const onLoad = captureOnLoad()
              const result = await onLoad(resolve(`${pkg}/${modulePath}`))

              assert.ok(result.contents.includes(`import __dd_dc2 from ${dcModuleLiteral}`))
              assert.match(result.contents, /const __dd_ch = __dd_dc2.channel/)
            } finally {
              fs.writeFileSync(resourcePath, source)
            }
          })
        }
      })
    }

    it('resolves rewrite targets requested by package name from application code', () => {
      const result = resolve(pkg)

      assert.equal(result.pluginData.rewriteOnly, true)
      assert.equal(result.pluginData.path, 'dist/pregel/index.cjs')
    })

    it('keeps CommonJS modules of interest on the export-hook path', async () => {
      const result = resolve('express/lib/express.js')

      assert.equal(result.pluginData.rewriteOnly, false)
      const onLoad = captureOnLoad()
      const loaded = await onLoad(result)
      assert.match(loaded.contents, /module.exports = payload.module/)
      assert.match(loaded.contents, /package: 'express'/)
      assert.match(loaded.contents, /path: 'express\/lib\/express.js'/)
      assert.doesNotMatch(loaded.contents, /orchestrion:|"activate":true/)
    })

    it('ignores unrelated packages and local scoped aliases', () => {
      assert.equal(resolve('left-pad'), undefined)
      assert.equal(resolve('@/local'), undefined)
    })

    it('rewrites targets with neither activation nor export hooks without publishing', async () => {
      const resourcePath = path.join(projectDir, 'node_modules/@wdio/runner/build/index.js')
      fs.mkdirSync(path.dirname(resourcePath), { recursive: true })
      fs.writeFileSync(resourcePath, 'class Runner { async run () { return true } }\nmodule.exports = { Runner }\n')
      const resolved = resolve('@wdio/runner/build/index.js')
      const onLoad = captureOnLoad()
      const result = await onLoad(resolved)

      assert.equal(resolved.pluginData.rewriteOnly, true)
      assert.match(result.contents, /orchestrion:@wdio\/runner:Runner_run/)
      assert.doesNotMatch(result.contents, /dd-trace:bundler:load|payload.module/)
    })

    for (const matches of [true, false]) {
      it(`preserves export hooks for rewrite targets ${matches ? 'matching' : 'not matching'} the query`, async () => {
        const resourcePath = path.join(projectDir, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js')
        const source = matches
          ? 'class Client { async callTool () { return 1 } }\nmodule.exports = { Client }\n'
          : 'module.exports = { notClient: true }\n'
        fs.mkdirSync(path.dirname(resourcePath), { recursive: true })
        fs.writeFileSync(resourcePath, source)
        const resolved = resolve('@modelcontextprotocol/sdk/dist/cjs/client/index.js')
        const onLoad = captureOnLoad()
        const result = await onLoad(resolved)

        assert.equal(resolved.pluginData.rewriteOnly, false)
        assert.match(result.contents, /module.exports = payload.module/)
        assert.doesNotMatch(result.contents, /"activate":true/)
        if (matches) {
          assert.match(result.contents, /orchestrion:@modelcontextprotocol\/sdk:Client_callTool/)
          const inlineMap = result.contents.match(/sourceMappingURL=data:application\/json;base64,([^\n]+)/)
          const map = new SourceMap(JSON.parse(Buffer.from(inlineMap[1], 'base64').toString()))
          const lines = result.contents.split('\n')
          const returnLine = lines.findIndex(line => line.includes('return 1'))
          const original = map.findEntry(returnLine, lines[returnLine].indexOf('1'))
          assert.equal(original.originalLine, 0, 'map should account for the export-hook wrapper')
        } else {
          assert.doesNotMatch(result.contents, /orchestrion:/)
        }
      })
    }

    it('routes ESM rewrite targets with export hooks through the IITM wrapper', async () => {
      const esmDir = path.join(projectDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm')
      const resourcePath = path.join(esmDir, 'server/mcp.js')
      fs.mkdirSync(path.dirname(resourcePath), { recursive: true })
      fs.writeFileSync(path.join(esmDir, 'package.json'), JSON.stringify({ type: 'module' }))
      fs.writeFileSync(resourcePath, 'export class McpServer { async executeToolHandler () { return 1 } }\n')
      const onResolve = captureOnResolve({ format: 'esm' })
      const request = '@modelcontextprotocol/sdk/dist/esm/server/mcp.js'

      const wrapper = resolve(request, { format: 'esm' })
      assert.equal(wrapper.path, `${resourcePath}._dd_esbuild_intercepted`)
      assert.equal(wrapper.pluginData.isESM, true)
      assert.equal(wrapper.pluginData.rewriteOnly, false)

      const loadWrapper = captureOnLoad()
      const wrapperResult = await loadWrapper(wrapper)
      assert.match(wrapperResult.contents, /import-in-the-middle/)
      assert.ok(wrapperResult.contents.includes(`import * as namespace from ${JSON.stringify(resourcePath)}`))
      assert.doesNotMatch(wrapperResult.contents, /orchestrion:/)

      const real = onResolve({
        path: resourcePath,
        resolveDir: path.dirname(resourcePath),
        kind: 'import-statement',
        namespace: 'file',
        importer: wrapper.path,
      })
      assert.equal(real.path, resourcePath)

      const loadReal = captureOnLoad()
      const realResult = await loadReal(real)
      assert.match(realResult.contents, /orchestrion:@modelcontextprotocol\/sdk:McpServer_executeToolHandler/)
      assert.doesNotMatch(realResult.contents, /dd-trace:bundler:load|import-in-the-middle/)
    })
  })

  describe('ESM wrappers', () => {
    it('uses the build directory to resolve imports in built-in module wrappers', async () => {
      const absWorkingDir = path.dirname(process.cwd())
      const result = await loadBuiltinWrapper({ absWorkingDir })

      assert.strictEqual(result.resolveDir, absWorkingDir)
    })

    it('defaults the build directory to the current working directory', async () => {
      const result = await loadBuiltinWrapper()

      assert.strictEqual(result.resolveDir, process.cwd())
    })

    it('uses the module directory to resolve imports in package wrappers', async () => {
      const onLoad = captureOnLoad()
      const modulePath = path.join(FIXTURES, 'export-method.mjs')

      const result = await onLoad({
        path: `${modulePath}._dd_esbuild_intercepted`,
        pluginData: {
          internal: false,
          isESM: true,
          pkg: 'fixture',
          pkgOfInterest: true,
          raw: 'fixture',
        },
      })

      assert.strictEqual(result.resolveDir, path.dirname(modulePath))
    })

    it('exports the bindings of cyclic star exports', async () => {
      const onLoad = captureOnLoad()
      const modulePath = path.join(FIXTURES, 'export-cycle-a.mjs')

      const result = await onLoad({
        path: `${modulePath}._dd_esbuild_intercepted`,
        pluginData: {
          internal: false,
          isESM: true,
          pkg: 'fixture',
          pkgOfInterest: true,
          raw: 'fixture',
        },
      })

      assert.match(result.contents, /export \{ \$\d+ as "fromA", \$\d+ as "fromB" \}/)
    })

    it('exports the bindings of TypeScript modules', async () => {
      const onLoad = captureOnLoad()
      const modulePath = path.join(FIXTURES, 'typescript-export.mts')

      const result = await onLoad({
        path: `${modulePath}._dd_esbuild_intercepted`,
        pluginData: {
          internal: false,
          isESM: true,
          pkg: 'fixture',
          pkgOfInterest: true,
          raw: 'fixture',
        },
      })

      assert.match(result.contents, /export \{ \$\d+ as "Client" \}/)
    })
  })

  describe('builds for Cloudflare Workers', () => {
    const dcModule = require.resolve('dc-polyfill').replaceAll('\\', '/')

    /**
     * Runs the callbacks of the plugin as esbuild does, which takes the first result.
     *
     * @param {object} initialOptions
     */
    function setup (initialOptions) {
      const callbacks = { onLoad: [], onResolve: [] }
      ddPlugin.setup({
        initialOptions,
        onEnd () {},
        onLoad: ({ filter }, callback) => callbacks.onLoad.push([filter, callback]),
        onResolve: ({ filter }, callback) => callbacks.onResolve.push([filter, callback]),
      })
      /** @param {'onLoad' | 'onResolve'} name */
      const run = name => (/** @type {{ path: string }} */ args) => {
        for (const [filter, callback] of callbacks[name]) {
          const result = filter.test(args.path) && callback(args)
          if (result) return result
        }
      }
      return { load: run('onLoad'), resolve: run('onResolve') }
    }

    /**
     * @param {string} specifier
     * @param {string} [importer]
     */
    function createResolveArgs (specifier, importer = path.resolve('/app/src/index.js')) {
      return { importer, kind: 'import-statement', namespace: 'file', path: specifier, resolveDir: process.cwd() }
    }

    for (const specifier of ['cloudflare:workers', '@datadog/pprof', '@datadog/libdatadog/load.js', 'oxc-parser']) {
      it(`leaves ${specifier} out of the bundle`, () => {
        assert.deepStrictEqual(setup({ conditions: ['workerd'] }).resolve(createResolveArgs(specifier)),
          { external: true, path: specifier })
        assert.strictEqual(setup({}).resolve(createResolveArgs(specifier))?.external, undefined)
      })
    }

    for (const specifier of ['diagnostics_channel', 'node:diagnostics_channel']) {
      it(`gives the packages the tracer instruments its own channels for ${specifier}`, () => {
        const resolve = (importer, initialOptions = { conditions: ['workerd'], external: ['node:*'] }) => {
          return setup(initialOptions).resolve(createResolveArgs(specifier, path.resolve('/app', importer)))
        }

        const native = { external: true, path: specifier, sideEffects: false }

        assert.deepStrictEqual(resolve('node_modules/undici/lib/core/diagnostics.js'), { path: dcModule })
        assert.deepStrictEqual(resolve('node_modules/@langchain/core/dist/index.js'), { path: dcModule })
        assert.deepStrictEqual(resolve('src/index.js'), native)
        assert.deepStrictEqual(resolve('node_modules/left-pad/index.js'), native)
        assert.strictEqual(resolve('node_modules/undici/lib/core/diagnostics.js', {}), undefined)
      })
    }

    it('leaves Node.js built-ins out of the bundle without setting a platform', () => {
      const resolve = (specifier, options) => {
        return setup({ conditions: ['workerd'], ...options }).resolve(createResolveArgs(specifier))
      }

      for (const specifier of ['fs/promises', 'node:sqlite', 'punycode']) {
        assert.deepStrictEqual(resolve(specifier), { external: true, path: specifier, sideEffects: false })
      }
      // Libraries import the npm package of the same name like this.
      assert.strictEqual(resolve('punycode/')?.external, undefined)
      assert.strictEqual(resolve('node:repl', { alias: { 'node:repl': './src/empty.js' } }), undefined)
      assert.strictEqual(resolve('node:sqlite', { conditions: ['node'] }), undefined)
    })

    it('keeps the names of classes by default', () => {
      const getKeepNames = initialOptions => {
        setup(initialOptions)
        return initialOptions.keepNames
      }

      assert.strictEqual(getKeepNames({ conditions: ['workerd'], minify: true }), true)
      assert.strictEqual(getKeepNames({ conditions: ['workerd'], keepNames: false }), false)
      assert.strictEqual(getKeepNames({ conditions: ['node'] }), undefined)
    })

    it('replaces the parts of dependencies that cannot run while modules load', () => {
      const checks = { path: path.join(path.dirname(dcModule), 'checks.js') }
      const register = { path: require.resolve('import-in-the-middle/lib/register.js') }
      const { load } = setup({ conditions: ['workerd'] })

      assert.match(load(checks).contents, /^module\.exports = new Proxy/)
      assert.match(load(register).contents, /RETRY_DELAYS = \[\]/)
    })

    it('does without import.meta.url in the banner of ES modules', () => {
      const initialOptions = { conditions: ['workerd'], format: 'esm' }

      setup(initialOptions)

      assert.match(initialOptions.banner.js, /createRequire\('file:\/\/\/worker\.js'\)/)
      assert.doesNotMatch(initialOptions.banner.js, /import\.meta/)
    })
  })

  describe('git metadata injection', () => {
    const original = process.env.DD_BUNDLER_INJECT_GIT_METADATA
    const pluginPath = require.resolve('../index')

    afterEach(() => {
      if (original === undefined) {
        delete process.env.DD_BUNDLER_INJECT_GIT_METADATA
      } else {
        process.env.DD_BUNDLER_INJECT_GIT_METADATA = original
      }
      delete require.cache[pluginPath]
    })

    it('skips banner injection when DD_BUNDLER_INJECT_GIT_METADATA=false', () => {
      process.env.DD_BUNDLER_INJECT_GIT_METADATA = 'false'
      delete require.cache[pluginPath]
      const plugin = require('../index')
      const initialOptions = { banner: { js: '// existing\n' } }
      plugin.setup({
        initialOptions,
        onEnd () {},
        onResolve () {},
        onLoad () {},
      })
      assert.equal(initialOptions.banner.js.includes('DD_GIT_COMMIT_SHA'), false)
      assert.equal(initialOptions.banner.js.includes('DD_GIT_REPOSITORY_URL'), false)
    })
  })

  describe('entry points of packages with a hooked file', () => {
    const repoRoot = path.join(__dirname, '../../..')
    // express hooks `lib/express.js`, so its other entry points are pinned to the Node.js resolution.
    const expectedPath = require.resolve('express/lib/utils', { paths: [repoRoot] })

    /**
     * @param {string[]} external
     * @param {string} specifier
     * @param {string} [resolveDir]
     * @param {object} [options] Extra esbuild build options, such as `packages` or `alias`.
     */
    function resolve (external, specifier, resolveDir = repoRoot, options = {}) {
      let onResolve
      ddPlugin.setup({
        initialOptions: { external, ...options },
        onEnd () {},
        onResolve (options, callback) {
          onResolve = callback
        },
        onLoad () {},
      })
      return onResolve({
        path: specifier,
        importer: path.join(repoRoot, 'app.js'),
        namespace: 'file',
        kind: 'require-call',
        resolveDir,
      })
    }

    it('resolves them with the Node.js conditions', () => {
      assert.deepEqual(resolve([], 'express/lib/utils'), { path: expectedPath })
    })

    it('keeps the sideEffects: false metadata of the package', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-esbuild-side-effects-'))
      try {
        const pkgDir = path.join(dir, 'node_modules/express')
        fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true })
        fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"express","version":"4.0.0","sideEffects":false}')
        fs.writeFileSync(path.join(pkgDir, 'lib/utils.js'), 'module.exports = {}')
        const result = resolve([], 'express/lib/utils', dir)
        assert.deepEqual(result, { path: fs.realpathSync(path.join(pkgDir, 'lib/utils.js')), sideEffects: false })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('leaves subpaths of an external package to esbuild', () => {
      assert.equal(resolve(['express'], 'express/lib/utils'), undefined)
    })

    it('leaves paths matching an external wildcard to esbuild', () => {
      assert.equal(resolve(['express/lib/*'], 'express/lib/utils'), undefined)
    })

    it('leaves resolved paths matching an external path to esbuild', () => {
      assert.equal(resolve([expectedPath], 'express/lib/utils'), undefined)
      const relative = `./${path.relative(repoRoot, expectedPath)}`
      assert.equal(resolve([relative], 'express/lib/utils', repoRoot, { absWorkingDir: repoRoot }), undefined)
    })

    it('leaves resolved paths matching an external path wildcard to esbuild', () => {
      const wildcard = `./${path.relative(repoRoot, path.dirname(expectedPath))}/*`
      assert.equal(resolve([wildcard], 'express/lib/utils', repoRoot, { absWorkingDir: repoRoot }), undefined)
      assert.equal(resolve([path.join(path.dirname(expectedPath), '*.js')], 'express/lib/utils'), undefined)
    })

    it('pins resolved paths that an external path does not match exactly', () => {
      const extensionless = expectedPath.slice(0, -'.js'.length)
      const directory = path.dirname(expectedPath)
      assert.deepEqual(resolve([extensionless, directory], 'express/lib/utils'), { path: expectedPath })
      assert.deepEqual(resolve([path.join(path.dirname(expectedPath), '*.mjs')], 'express/lib/utils'), {
        path: expectedPath,
      })
    })

    it('leaves them to esbuild when all packages are external', () => {
      assert.equal(resolve([], 'express/lib/utils', repoRoot, { packages: 'external' }), undefined)
    })

    it('leaves aliased paths to esbuild', () => {
      const alias = { 'express/lib/utils': './custom-utils.js' }
      assert.equal(resolve([], 'express/lib/utils', repoRoot, { alias }), undefined)
      assert.equal(resolve([], 'express/lib/utils/x', repoRoot, { alias }), undefined)
    })

    it('does not treat a package with the same prefix as external', () => {
      assert.deepEqual(resolve(['expres'], 'express/lib/utils'), { path: expectedPath })
    })
  })
})
