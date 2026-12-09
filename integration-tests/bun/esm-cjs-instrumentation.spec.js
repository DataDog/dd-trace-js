'use strict'

const assert = require('node:assert/strict')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')

const { gte } = require('semver')

const { BUN, BUN_RUNTIME } = require('../helpers/bun')
const { FakeAgent, useSandbox, sandboxCwd } = require('../helpers')

const exec = promisify(execFile)

describe('Experimental Bun ESM/CJS instrumentation', function () {
  this.timeout(30_000)

  const fixtures = ['integration-tests/bun/orchestrion', 'integration-tests/bun/shimmer']

  describe('registration and module formats', () => {
    useSandbox([], false, fixtures)

    it('should not register the plugin on the older Bun runtime even when opted in', async function () {
      if (hasOnLoadPlugin(BUN)) {
        // This test needs the pinned Bun to be older than 1.4.6.
        this.skip()
      }
      const { stderr } = await run(BUN, ['--preload', 'dd-trace/bun/register', 'orchestrion/formats.mjs'], {
        EXPECT_ORCHESTRION_PLUGIN: 'false',
      })
      assert.match(stderr, /experimental Bun loader requires Bun >=1\.4\.6/)
    })

    it('should not register the plugin without the opt-in preload', async function () {
      if (!hasOnLoadPlugin(BUN_RUNTIME)) {
        // On older Bun releases the plugin is never registered, so this would not test the opt-in.
        this.skip()
      }
      await run(BUN_RUNTIME, ['orchestrion/formats.mjs'], { EXPECT_ORCHESTRION_PLUGIN: 'false' })
    })

    it('should not register the plugin when opted in after the tracer loaded', async function () {
      if (!hasOnLoadPlugin(BUN_RUNTIME)) {
        // On older Bun releases the plugin is never registered, so this would not test the load order.
        this.skip()
      }
      const { stderr } = await run(BUN_RUNTIME, ['orchestrion/formats.mjs'], {
        EXPECT_ORCHESTRION_PLUGIN: 'false',
        LATE_REGISTER: 'true',
      })
      assert.match(stderr, /experimental Bun loader must load before the tracer/)
    })

    for (const mode of ['require', 'import']) {
      it(`should preserve module shapes when first loaded via ${mode}()`, async function () {
        if (!hasOnLoadPlugin(BUN_RUNTIME)) {
          // Older Bun releases cannot load CommonJS source from onLoad.
          this.skip()
        }
        await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun/register', 'orchestrion/formats.mjs'], {
          EXPECT_ORCHESTRION_PLUGIN: 'true',
          LOAD_MODE: mode,
        })
      })

      it(`should instrument CommonJS modules first loaded via ${mode}() once`, async function () {
        if (!hasOnLoadPlugin(BUN_RUNTIME)) {
          // Older Bun releases cannot load CommonJS source from onLoad.
          this.skip()
        }
        await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun', 'shimmer/commonjs.mjs'], { LOAD_MODE: mode })
      })
    }

    it('should instrument CommonJS modules first loaded via static import once', async function () {
      if (!hasOnLoadPlugin(BUN_RUNTIME)) {
        // Older Bun releases cannot load CommonJS source from onLoad.
        this.skip()
      }
      await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun', 'shimmer/commonjs.mjs'], { LOAD_MODE: 'static-import' })
    })
  })

  describe('builtins', () => {
    before(function () {
      if (!hasOnLoadPlugin(BUN_RUNTIME)) {
        // The builtin startup patch only runs with the experimental loader.
        this.skip()
      }
    })

    useSandbox([], false, ['integration-tests/bun/shimmer', 'packages/datadog-plugin-http/test/ssl'])

    it('should emit one request start for HTTPS when both builtin hooks run at startup', async () => {
      await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun', 'shimmer/https.cjs'], {})
    })

    it('should emit one request start when HTTPS loads before HTTP with the legacy hook', async () => {
      await run(BUN_RUNTIME, ['--preload', 'dd-trace/init', 'shimmer/https.cjs'], {})
    })

    it('should instrument a named fs import when the tracer starts first', async () => {
      await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun', 'shimmer/fs.mjs'], { TRACER_PRELOADED: 'true' })
    })

    it('should patch the shared fs object but not an ESM namespace loaded before tracer startup', async () => {
      await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun/register', 'shimmer/fs.mjs'], { TRACER_PRELOADED: 'false' })
    })
  })

  describe('instrumented libraries', () => {
    before(function () {
      if (!hasOnLoadPlugin(BUN_RUNTIME)) {
        // Older Bun releases cannot load CommonJS source from onLoad.
        this.skip()
      }
    })

    useSandbox([
      'graphql', 'ai@6', '@ai-sdk/openai@3', '@langchain/core', '@langchain/openai', 'postgres@3',
      'hono', '@hono/node-server', 'pino', 'undici@7', '@trpc/server@11',
    ], false, fixtures)

    let agent
    let spans

    beforeEach(async () => {
      agent = await new FakeAgent().start()
      spans = []
      agent.on('message', ({ payload }) => spans.push(...payload.flat()))
    })

    afterEach(async () => {
      await agent?.stop()
    })

    describe('Orchestrion', () => {
      const cases = [
        { fixture: 'graphql', name: 'graphql.execute', component: 'graphql', disable: 'graphql' },
        { fixture: 'graphql-esm', name: 'graphql.execute', component: 'graphql', disable: 'graphql' },
        { fixture: 'ai', name: 'ai.generateText', resource: 'ai.generateText' },
        { fixture: 'langchain', name: 'langchain.request', resource: 'langchain.chat_models.openai.ChatOpenAI' },
        { fixture: 'postgres-cjs', name: 'postgres.query', component: 'postgres', error: 1 },
        { fixture: 'postgres-esm', name: 'postgres.query', component: 'postgres', error: 1, disable: 'postgres' },
        // Orchestrion integrations are disabled by package name.
        { fixture: 'trpc', name: 'trpc.procedure', component: 'trpc', disable: '@trpc/server' },
      ]

      for (const { fixture, name, component, resource, error, disable } of cases) {
        it(`should trace ${fixture} exactly once`, async () => {
          await runFixture(fixture)
          const span = getSingleSpan(name)
          if (component) assert.strictEqual(span.meta.component, component)
          if (resource) assert.strictEqual(span.resource, resource)
          if (error) assert.strictEqual(span.error, error)
        })

        if (disable) {
          it(`should not trace ${fixture} with rewriting disabled`, async () => {
            await runFixture(fixture, disable)
            assert.ok(!spans.some(span => span.meta.component === component || span.name === name))
          })
        }
      }

      /**
       * @param {string} fixture
       * @param {string} [disabled]
       */
      async function runFixture (fixture, disabled = '') {
        await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun/register', 'orchestrion/libraries.js'], {
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
          DD_TRACE_DISABLED_INSTRUMENTATIONS: disabled,
          FIXTURE: fixture,
        })
        // The marker confirms that spans were flushed even when rewriting was disabled.
        assert.strictEqual(spans.filter(span => span.name === 'bun.orchestrion.fixture').length, 1)
      }
    })

    describe('shimmer', () => {
      for (const fixture of ['hono.mjs', 'hono-require.cjs']) {
        it(`should trace hono exactly once with ${fixture}`, async () => {
          await runFixture(fixture)
          const request = getSingleSpan('hono.request')
          assert.strictEqual(request.resource, 'GET /hono')
          // One user middleware and the route handler.
          assert.strictEqual(spans.filter(span => span.name === 'hono.middleware').length, 2)
        })
      }

      it('should not trace hono with its instrumentation disabled', async () => {
        await runFixture('hono.mjs', { DD_TRACE_DISABLED_INSTRUMENTATIONS: 'hono' })
        assert.ok(!spans.some(span => span.name.startsWith('hono.')))
      })

      for (const fixture of ['http.mjs', 'http-require.cjs']) {
        it(`should trace a server created by node:http with ${fixture}`, async () => {
          await runFixture(fixture)
          const request = getSingleSpan('web.request')
          assert.strictEqual(request.meta['http.status_code'], '200')
        })
      }

      it('should instrument npm undici files but not Bun\'s own ws and undici builtins', async () => {
        await run(BUN_RUNTIME, ['--preload', './shimmer/record-dispatch.cjs', '--preload', 'dd-trace/bun',
          'shimmer/undici.cjs'], {})
      })

      it('should report packages loaded through the plugin to dependency telemetry', async () => {
        /** @type {Set<string>} */
        const reported = new Set()
        const telemetry = agent.assertTelemetryReceived({
          fn: ({ payload }) => {
            for (const { name } of payload.payload.dependencies ?? []) reported.add(name)
            // @hono/node-server has no hook, so only the plugin reports its require().
            assert.ok(reported.has('@hono/node-server'), `Got ${[...reported]}`)
            assert.ok(reported.has('hono'), `Got ${[...reported]}`)
          },
          requestType: 'app-dependencies-loaded',
          resolveAtFirstSuccess: true,
          timeout: 10_000,
        })

        await Promise.all([runFixture('hono-require.cjs', { DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true' }), telemetry])
      })

      it('should instrument pino imported as CommonJS from ESM once and inject trace context', async () => {
        const stdout = await runFixture('pino.mjs', { DD_LOGS_INJECTION: 'true' })
        const span = getSingleSpan('bun.shimmer.log')
        const record = JSON.parse(stdout.split('\n').find(line => line.startsWith('{')))
        assert.strictEqual(record.msg, 'hello')
        assert.strictEqual(record.dd?.span_id, span.span_id.toString())
      })

      it('should instrument pino statically imported as default and named CommonJS exports', async () => {
        const stdout = await runFixture('pino-static.mjs', { DD_LOGS_INJECTION: 'true' })
        const span = getSingleSpan('bun.shimmer.log')
        const records = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
        assert.strictEqual(records.length, 2)
        assert.strictEqual(records[0].msg, 'hello-default')
        assert.strictEqual(records[0].dd?.span_id, span.span_id.toString())
        assert.strictEqual(records[1].msg, 'hello-named')
        assert.strictEqual(records[1].dd?.span_id, span.span_id.toString())
      })

      /**
       * @param {string} fixture
       * @param {Record<string, string>} [env]
       */
      async function runFixture (fixture, env = {}) {
        const { stdout } = await run(BUN_RUNTIME, ['--preload', 'dd-trace/bun', `shimmer/${fixture}`], {
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
          DD_TRACE_FLUSH_INTERVAL: '0',
          ...env,
        })
        // The marker is the last trace, so its arrival shows that the earlier ones were flushed.
        assert.strictEqual(spans.filter(span => span.name === 'bun.shimmer.fixture').length, 1)
        return stdout
      }
    })

    /**
     * @param {string} name
     */
    function getSingleSpan (name) {
      const matching = spans.filter(span => span.name === name)
      assert.strictEqual(matching.length, 1, `Expected one ${name} span; got ${spans.map(span => span.name)}`)
      return matching[0]
    }
  })
})

/** @type {Map<string, boolean>} */
const onLoadPluginSupport = new Map()

/**
 * @param {string} binary
 */
function hasOnLoadPlugin (binary) {
  let supported = onLoadPluginSupport.get(binary)
  if (supported === undefined) {
    // process.versions.bun (unlike --revision) reports the numeric version on canaries too.
    supported = gte(execFileSync(binary, ['-p', 'process.versions.bun'], { encoding: 'utf8' }).trim(), '1.4.6')
    onLoadPluginSupport.set(binary, supported)
  }
  return supported
}

/**
 * @param {string} binary
 * @param {string[]} args
 * @param {Record<string, string>} env
 */
async function run (binary, args, env) {
  const cwd = sandboxCwd()
  const result = await exec(binary, args, {
    cwd,
    timeout: 20_000,
    env: {
      ...process.env,
      DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
      DD_TRACE_STARTUP_LOGS: 'false',
      ...env,
    },
  })
  assert.match(result.stdout, /^ok$/m)
  return result
}
