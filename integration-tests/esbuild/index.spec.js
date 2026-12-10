#!/usr/bin/env node

/* eslint-disable no-console */

'use strict'

const assert = require('node:assert/strict')
const chproc = require('node:child_process')
const os = require('node:os')
const pathModule = require('node:path')
const fs = require('node:fs')

const { describe, before, it } = require('mocha')
const semver = require('semver')

const { BUN, BUN_CONFIG, withBun } = require('../helpers/bun')

// sub process must be executed inside TEST_DIR
const TEST_DIR = pathModule.join(__dirname, '.')
const execSync = (command, options) => {
  console.log(command)
  chproc.execSync(command, { env: withBun(), ...(options ?? {}), cwd: TEST_DIR })
}
const rmSync = (path, options) => fs.rmSync(pathModule.join(TEST_DIR, path), options)
const readFileSync = (path, options) => fs.readFileSync(pathModule.join(TEST_DIR, path), options)
const originalDir = process.cwd()

const versionsPackageJson = require('../../packages/dd-trace/test/plugins/versions/package.json')
const maximumEsbuildVersion = versionsPackageJson.dependencies.esbuild

// This should switch to our withVersion helper. The order here currently matters.
const { ESBUILD_VERSION } = process.env
const esbuildVersions = ESBUILD_VERSION ? [ESBUILD_VERSION] : ['0.16.12', maximumEsbuildVersion]
const timeout = 1000 * 45

esbuildVersions.forEach((version) => {
  describe(`esbuild ${version}`, function () {
    this.timeout(timeout)

    before(() => {
      process.chdir(TEST_DIR)
      execSync(`"${BUN}" install --config="${BUN_CONFIG}" --linker=hoisted --no-save`, {
        timeout,
      })
      execSync(`"${BUN}" add esbuild@${version} --config="${BUN_CONFIG}" --linker=hoisted --no-save`, {
        timeout,
      })
    })

    after(() => {
      process.chdir(originalDir)
      execSync(`"${BUN}" remove esbuild --config="${BUN_CONFIG}" --linker=hoisted --no-save`, {
        timeout,
      })
    })

    it('works', () => {
      execSync('npm run build')

      try {
        execSync('npm run built', {
          timeout,
        })
      } catch (err) {
        console.error(err)
        process.exit(1)
      } finally {
        rmSync('./out.js', { force: true })
      }
    })

    it('does not bundle modules listed in .external', () => {
      execSync('node ./build-and-test-skip-external.js', {
        timeout,
      })
    })

    it('initializes OpenTelemetry logs and metrics with bundled APIs', async () => {
      delete require.cache[require.resolve('esbuild')]
      const esbuild = require('esbuild')
      const external = Object.keys(require('../../package.json').optionalDependencies)
        .filter(name => name !== '@opentelemetry/api' && name !== '@opentelemetry/api-logs')
      const directory = fs.mkdtempSync(pathModule.join(os.tmpdir(), 'dd-trace-otel-bundle-'))
      const outfile = pathModule.join(directory, 'otel.cjs')

      try {
        const schemas = pathModule.resolve(TEST_DIR, '../../packages/dd-trace/src/opentelemetry/otlp')
        for (const file of fs.readdirSync(schemas)) {
          if (file.endsWith('.proto')) {
            fs.copyFileSync(pathModule.join(schemas, file), pathModule.join(directory, file))
          }
        }
        await esbuild.build({
          stdin: {
            contents: `
              const assert = require('node:assert/strict')
              const { metrics } = require('@opentelemetry/api')
              const { logs } = require('@opentelemetry/api-logs')
              require('../../').init({ plugins: false })
              assert.strictEqual(logs.getLoggerProvider().constructor.name, 'LoggerProvider')
              assert.strictEqual(metrics.getMeterProvider().constructor.name, 'MeterProvider')
            `,
            resolveDir: TEST_DIR,
          },
          bundle: true,
          external,
          outfile,
          platform: 'node',
        })
        chproc.execFileSync(process.execPath, [outfile], {
          env: {
            ...process.env,
            DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
            DD_LOGS_OTEL_ENABLED: 'true',
            DD_METRICS_OTEL_ENABLED: 'true',
            DD_REMOTE_CONFIGURATION_ENABLED: 'false',
            DD_RUNTIME_METRICS_ENABLED: 'false',
            DD_TRACE_STARTUP_LOGS: 'false',
            NODE_PATH: '',
            OTEL_LOGS_EXPORTER: 'otlp',
            OTEL_METRICS_EXPORTER: 'otlp',
          },
          timeout,
        })
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })

    it('handles typescript apps that import without file extensions', () => {
      execSync('node ./build-and-test-typescript.mjs', {
        timeout,
      })
    })

    it('handles the complex aws-sdk package with dynamic requires', () => {
      execSync('node ./build-and-test-aws-sdk.js', {
        timeout,
      })
    })

    it('handles scoped node_modules', () => {
      execSync('node ./build-and-test-koa.mjs', {
        timeout,
      })
    })

    it('handles instrumentations where the patching function is a property of the hook', () => {
      execSync('node ./build-and-test-openai.js', {
        timeout,
      })
    })

    it('injects Git metadata into bundled applications', () => {
      execSync('node ./build-and-test-git-tags.js', {
        timeout,
      })
    })

    it('prints a warning when user opts to minify output without retaining class names', () => {
      execSync('node ./build-and-test-minify.js', {
        timeout,
      })
    })

    for (const format of ['cjs', 'esm']) {
      it(`instruments Orchestrion integrations in ${format} bundles`, function () {
        const { engines } = require(pathModule.join(TEST_DIR, 'node_modules/@langchain/core/package.json'))
        if (!semver.satisfies(process.versions.node, engines.node)) this.skip()

        execSync(`node ./build-and-test-orchestrion.js ${format}`, { timeout })
      })
    }

    it('activates the bundled AI SDK before its first streaming call', function () {
      const { engines } = require(pathModule.join(TEST_DIR, 'node_modules/ai/package.json'))
      if (!semver.satisfies(process.versions.node, engines.node)) this.skip()

      execSync('node ./build-and-test-ai.js', { timeout })
    })

    describe('ESM', () => {
      afterEach(() => {
        rmSync('./out.mjs', { force: true })
        rmSync('./out.js', { force: true })
        rmSync('./basic-test.mjs', { force: true })
      })

      it('works', () => {
        execSync('npm run build:esm')
        execSync('npm run built:esm', {
          timeout,
        })
      })

      it('bundles instrumented Node.js subpaths', async () => {
        delete require.cache[require.resolve('esbuild')]
        const esbuild = require('esbuild')
        const ddPlugin = require('../../esbuild')
        const { version: installedVersion } = JSON.parse(
          fs.readFileSync(require.resolve('esbuild/package.json'), 'utf8')
        )

        assert.strictEqual(esbuild.version, installedVersion)

        const result = await esbuild.build({
          absWorkingDir: pathModule.dirname(process.cwd()),
          stdin: {
            contents: `
              import dns from 'node:dns/promises'
              import http from 'node:http'
              console.log(typeof dns.lookup, typeof http.createServer)
            `,
            loader: 'js',
            resolveDir: process.cwd(),
            sourcefile: 'builtin-subpath.mjs',
          },
          bundle: true,
          format: 'esm',
          platform: 'node',
          plugins: [ddPlugin],
          write: false,
        })

        const output = result.outputFiles[0].text
        assert.match(
          output,
          /register.*"node:dns\/promises".*"node:dns\/promises"\);$/m,
          'Bundle should contain the node:dns/promises instrumentation'
        )
        assert.match(
          output,
          /register.*"node:http".*"node:http"\);$/m,
          'Bundle should contain the node:http instrumentation'
        )
      })

      it('runs minified ESM bundles without ReferenceError on arguments', () => {
        execSync('node ./build-and-test-esm-minify.mjs', {
          timeout,
        })
      })

      it('keeps __filename, __dirname, and relative requires working in a minified instrumented module', () => {
        execSync('node ./build-and-test-esm-minify-globals.mjs', {
          timeout,
        })
      })

      it('should not override existing js banner', () => {
        execSync('node ./build-and-run.esm-unrelated-js-banner.mjs', {
          timeout,
        })

        const builtFile = readFileSync('./out.mjs').toString()
        assert.match(builtFile, /\/\* js test \*\//)
      })

      it('should contain the definitions when esm is inferred from outfile', () => {
        execSync('node ./build-and-run.esm-relying-in-extension.mjs', {
          timeout,
        })

        const builtFile = readFileSync('./out.mjs').toString()
        assert.match(builtFile, /globalThis\.__filename \?\?= \$dd_fileURLToPath\(import\.meta\.url\);/)
      })

      it('should contain the definitions when esm is inferred from format', () => {
        execSync('node ./build-and-run.esm-relying-in-format.mjs', {
          timeout,
        })

        const builtFile = readFileSync('./out.mjs').toString()
        assert.match(builtFile, /globalThis\.__filename \?\?= \$dd_fileURLToPath\(import\.meta\.url\);/)
      })

      it('should contain the definitions when format is inferred from out extension', () => {
        execSync('node ./build-and-run.esm-relying-in-out-extension.mjs', {
          timeout,
        })

        const builtFile = readFileSync('./basic-test.mjs').toString()
        assert.match(builtFile, /globalThis\.__filename \?\?= \$dd_fileURLToPath\(import\.meta\.url\);/)
      })

      it('should not contain the definitions when no esm is specified', () => {
        execSync('node ./build.js', {
          timeout,
        })

        const builtFile = readFileSync('./out.js').toString()
        assert.doesNotMatch(builtFile, /globalThis\.__filename \?\?= \$dd_fileURLToPath\(import\.meta\.url\);/)
      })

      it('should not crash when it is already patched using global', () => {
        execSync('node ./build-and-run.esm-patched-global-banner.mjs', {
          timeout,
        })
      })

      it('should not crash when it is already patched using const', () => {
        execSync('node ./build-and-run.esm-patched-const-banner.mjs', {
          timeout,
        })
      })
    })
  })
})
