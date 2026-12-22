'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { on, once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')

const { FakeAgent, assertObjectContains, sandboxCwd, spawnProc, useSandbox } = require('../helpers')

const ESBUILD_HONO = 'dist/hono.js'
const ESBUILD_EXPRESS = 'dist/express.js'
const VITE_HONO = '.cloudflare/output/v1/workers/default/bundle/index.mjs'

// The first date with all the Node.js modules that the tracer loads, and a recent one.
const COMPATIBILITY_DATES = ['2026-03-17', '2026-12-01']

const SPAN_KIND_SERVER = 2
const SPAN_KIND_CLIENT = 3
const STATUS_CODE_ERROR = 2

/**
 * @typedef {object} Span
 * @property {Record<string, unknown>} attributes
 * @property {number} kind
 * @property {string} [parentSpanId]
 * @property {string} spanId
 * @property {{ code: number, message?: string }} status
 * @property {string} traceId
 */
/** @typedef {[operationName: unknown, ...children: Tree[]]} Tree */

describe('Cloudflare Workers', function () {
  this.timeout(30_000)

  useSandbox(
    ['@ai-sdk/openai', '@cloudflare/vite-plugin', 'ai', 'esbuild', 'express', 'hono', 'openai', 'vite'],
    false,
    [path.join(__dirname, 'app')]
  )

  let agent
  let appDirectory
  let upstream
  let worker

  before(() => {
    appDirectory = path.join(sandboxCwd(), 'app')
  })

  beforeEach(async () => {
    agent = await new FakeAgent().start()
    upstream = http.createServer(answer).listen(0, '127.0.0.1')
    await once(upstream, 'listening')
  })

  afterEach(async () => {
    worker?.kill()
    upstream.close()
    await agent.stop()
  })

  for (const compatibilityDate of COMPATIBILITY_DATES) {
    describe(`on ${compatibilityDate}`, () => {
      before(() => {
        const options = {
          cwd: appDirectory,
          env: { ...process.env, COMPATIBILITY_DATE: compatibilityDate, NODE_OPTIONS: '' },
          stdio: 'inherit',
        }
        execFileSync(process.execPath, ['build.mjs'], options)
        execFileSync(path.join(sandboxCwd(), 'node_modules/.bin/vite'), ['build'], options)
      })

      for (const [bundler, bundle] of [['esbuild', ESBUILD_HONO], ['Vite', VITE_HONO]]) {
        it(`traces requests to a Worker built with ${bundler}`, async () => {
          worker = await startWorker(bundle, compatibilityDate)
          const traces = receiveTraces(1)

          const response = await fetch(`${worker.url}/users/1`)

          assert.strictEqual(await response.text(), 'Hello /users/1')
          const [spans] = await traces
          assert.deepStrictEqual(toTrees(spans), [
            ['hono.request', ['hono.middleware', ['hono.middleware', ['http.request'], ['greet']]]],
          ])
          assertObjectContains(spans, [{
            attributes: {
              component: 'hono',
              'http.method': 'GET',
              'http.route': '/users/:id',
              'http.status_code': '200',
              'http.url': `${worker.url}/users/1`,
              'resource.name': 'GET /users/:id',
              'service.name': 'worker',
              'span.type': 'web',
            },
            kind: SPAN_KIND_SERVER,
          }, {}, {}, {
            attributes: {
              component: 'fetch',
              'http.status_code': '200',
              'http.url': `http://127.0.0.1:${upstream.address().port}/users/1`,
            },
            kind: SPAN_KIND_CLIENT,
          }, {
            attributes: { 'resource.name': 'greet' },
          }])
        })
      }

      it('traces requests to a Node.js HTTP server', async () => {
        worker = await startWorker(ESBUILD_EXPRESS, compatibilityDate)
        const traces = receiveTraces(1)

        const response = await fetch(`${worker.url}/users/1`)

        assert.deepStrictEqual(await response.json(), { name: '/users/1' })
        const [spans] = await traces
        assert.deepStrictEqual(toTrees(spans), [
          ['express.request', ['router.middleware'], ['router.middleware', ['router.middleware', ['http.request']]]],
        ])
        assertObjectContains(spans[0].attributes, {
          component: 'express',
          'http.route': '/users/:id',
          'http.status_code': '200',
          'resource.name': 'GET /users/:id',
        })
      })

      // Vite moves these to a file of their own. Workers evaluate it when a request imports it, but still forbid
      // everything that is forbidden while a Worker starts, such as timers.
      for (const [bundler, bundle] of [['esbuild', ESBUILD_HONO], ['Vite', VITE_HONO]]) {
        it(`traces libraries imported on demand in a Worker built with ${bundler}`, async () => {
          worker = await startWorker(bundle, compatibilityDate, { DD_API_KEY: 'test' })
          const traces = receiveTraces(1)

          const response = await fetch(`${worker.url}/chat`)

          assert.strictEqual(await response.text(), 'Hello')
          const [spans] = await traces
          assert.deepStrictEqual(toTrees(spans), [
            ['hono.request', ['hono.middleware', ['hono.middleware', ['openai.request', ['http.request']]]]],
          ])
          assertObjectContains(findSpan(spans, 'openai.request').attributes, {
            'openai.request.model': 'gpt-4o',
            'openai.response.model': 'gpt-4o',
            'resource.name': 'createChatCompletion',
          })
        })
      }

      // The AI SDK gets diagnostics channels from `process.getBuiltinModule()`, which bundler plugins can't replace.
      it('traces libraries that publish on channels of their own', async () => {
        worker = await startWorker(ESBUILD_HONO, compatibilityDate)
        const traces = receiveTraces(1)

        const response = await fetch(`${worker.url}/generate`)

        assert.strictEqual(await response.text(), 'Hello')
        const [spans] = await traces
        assert.deepStrictEqual(toTrees(spans), [
          ['hono.request', ['hono.middleware', ['hono.middleware',
            ['generateText', ['step', ['languageModelCall', ['http.request']]]],
          ]]],
        ])
        assertObjectContains(findSpan(spans, 'generateText').attributes, {
          'ai.request.model': 'gpt-4o',
          'ai.request.model_provider': 'openai',
        })
      })

      it('reports errors', async () => {
        worker = await startWorker(ESBUILD_HONO, compatibilityDate)
        const traces = receiveTraces(1)

        const response = await fetch(`${worker.url}/error`)

        assert.strictEqual(response.status, 500)
        const [spans] = await traces
        const { attributes, status } = findSpan(spans, 'hono.request')
        assertObjectContains(attributes, {
          'error.message': 'boom',
          'error.type': 'Error',
          'http.status_code': '500',
          'resource.name': 'GET /error',
        })
        assert.match(String(attributes['error.stack']), /^Error: boom\n +at /)
        assert.strictEqual(status.code, STATUS_CODE_ERROR)
      })

      // Workers are only told about it since then.
      if (compatibilityDate >= '2026-11-17') {
        it('traces requests whose client disconnects', async () => {
          worker = await startWorker(ESBUILD_HONO, compatibilityDate)
          const traces = receiveTraces(1)

          const response = await fetch(`${worker.url}/stream`)
          await response.body.cancel()

          const [spans] = await traces
          assert.deepStrictEqual(toTrees(spans), [
            ['hono.request', ['hono.middleware', ['hono.middleware', ['stream', ['background']]]]],
          ])
          // The runtime doesn't cancel the request before the work passed to `waitUntil()` is done.
          assert.strictEqual(findSpan(spans, 'background').attributes.completed, 'yes')
        })
      }

      it('keeps concurrent requests apart', async () => {
        worker = await startWorker(ESBUILD_HONO, compatibilityDate)
        const urls = Array.from({ length: 10 }, (_, id) => `/users/${id}`)
        const traces = receiveTraces(urls.length)
        // Answers once every request is waiting, so that all of them are in progress at the same time.
        const waiting = []
        upstream.removeAllListeners('request').on('request', (...args) => {
          if (waiting.push(args) === urls.length) {
            for (const args of waiting) answer(...args)
          }
        })

        await Promise.all(urls.map(url => fetch(worker.url + url)))

        const tracedUrls = []
        for (const spans of await traces) {
          assert.deepStrictEqual(toTrees(spans), [
            ['hono.request', ['hono.middleware', ['hono.middleware', ['http.request'], ['greet']]]],
          ])
          const [serverPath, clientPath] = ['hono.request', 'http.request']
            .map(name => new URL(String(findSpan(spans, name).attributes['http.url'])).pathname)
          assert.strictEqual(clientPath, serverPath)
          tracedUrls.push(serverPath)
        }
        assert.deepStrictEqual(tracedUrls.sort(), urls)
      })

      it('continues the trace of the caller and passes it on', async () => {
        worker = await startWorker(ESBUILD_HONO, compatibilityDate)
        const traces = receiveTraces(1)
        const upstreamRequest = once(upstream, 'request')

        await fetch(`${worker.url}/users/1`, {
          headers: { 'x-datadog-trace-id': '1234', 'x-datadog-parent-id': '5678', 'x-datadog-sampling-priority': '2' },
        })

        const [spans] = await traces
        assertObjectContains(findSpan(spans, 'hono.request'), {
          parentSpanId: '000000000000162e',
          traceId: '000000000000000000000000000004d2',
        })
        const [{ headers }] = await upstreamRequest
        assertObjectContains(headers, {
          'x-datadog-parent-id': BigInt(`0x${findSpan(spans, 'http.request').spanId}`).toString(),
          'x-datadog-sampling-priority': '2',
          'x-datadog-trace-id': '1234',
        })
      })

      // Bundler plugins only run in builds. Without them, libraries aren't instrumented and diagnostics channels are
      // the native ones, which behave differently.
      it('traces what it can in development', async () => {
        worker = await spawnProc(path.join(appDirectory, 'dev.mjs'), {
          cwd: appDirectory,
          env: { ...process.env, ...getEnvironment(), COMPATIBILITY_DATE: compatibilityDate, NODE_OPTIONS: '' },
        })
        const traces = receiveTraces(1)

        const response = await fetch(`${worker.url}/users/1`)

        assert.strictEqual(await response.text(), 'Hello /users/1')
        const [spans] = await traces
        assert.deepStrictEqual(toTrees(spans), [['web.request', ['http.request'], ['greet']]])
      })

      for (const bundle of [ESBUILD_HONO, ESBUILD_EXPRESS]) {
        it(`serves ${bundle} without tracing when disabled`, async () => {
          worker = await startWorker(bundle, compatibilityDate, { DD_TRACE_ENABLED: 'false' })
          const upstreamRequest = once(upstream, 'request')

          const response = await fetch(`${worker.url}/users/1`)

          assert.strictEqual(response.status, 200)
          const [{ headers }] = await upstreamRequest
          assert.strictEqual(headers['x-datadog-trace-id'], undefined)
        })
      }
    })
  }

  /**
   * @returns {Record<string, string>} The settings of the Worker under test
   */
  function getEnvironment () {
    return {
      DD_SERVICE: 'worker',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${agent.port}/v1/traces`,
      UPSTREAM_URL: `http://127.0.0.1:${upstream.address().port}`,
    }
  }

  /**
   * Runs a bundle in workerd, the runtime of Cloudflare Workers.
   *
   * @param {string} bundle
   * @param {string} compatibilityDate
   * @param {Record<string, string>} [environment]
   */
  async function startWorker (bundle, compatibilityDate, environment) {
    const bindings = Object.entries({ ...getEnvironment(), ...environment })
    const filename = path.join(appDirectory, `${bundle}.capnp`)
    // Vite can split a bundle into several files.
    const assets = path.join(path.dirname(filename), 'assets')
    const chunks = fs.existsSync(assets) ? fs.readdirSync(assets).map(name => `assets/${name}`) : []
    const modules = [['worker', path.basename(bundle)], ...chunks.map(name => [name, name])]
    // On by default since then.
    const flags = compatibilityDate < '2026-08-04' ? '"nodejs_compat"' : ''
    fs.writeFileSync(filename, `
      using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (
        services = [
          (name = "main", worker = (
            modules = [${modules.map(([name, file]) => `(name = "${name}", esModule = embed "${file}")`).join(', ')}],
            bindings = [${bindings.map(([name, value]) => `(name = "${name}", text = "${value}")`).join(', ')}],
            compatibilityDate = "${compatibilityDate}",
            compatibilityFlags = [${flags}],
          )),
          (name = "internet", network = (allow = ["private"])),
        ],
        sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
      );
    `)

    const sandboxRequire = createRequire(filename)
    const { default: workerd } = sandboxRequire('workerd')
    const child = spawn(workerd, ['serve', '--control-fd=3', filename], {
      stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
    })
    const [message] = await Promise.race([
      once(child.stdio[3], 'data'),
      once(child, 'exit').then(([code]) => { throw new Error(`workerd exited with status code ${code}.`) }),
    ])
    child.url = `http://127.0.0.1:${JSON.parse(message).port}`
    return child
  }

  /**
   * @param {number} count
   * @returns {Promise<Span[][]>} The spans of the next traces the agent receives, by trace
   */
  async function receiveTraces (count) {
    const traces = new Map()
    for await (const [{ payload }] of on(agent, 'otlp-traces')) {
      for (const { scopeSpans } of payload.resourceSpans) {
        for (const span of scopeSpans.flatMap(({ spans }) => spans)) {
          const attributes = Object.fromEntries(span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]))
          if (!traces.has(span.traceId)) traces.set(span.traceId, [])
          traces.get(span.traceId).push({ ...span, attributes })
        }
      }
      if (traces.size === count) return [...traces.values()]
    }
  }
})

/**
 * Stands in for the services that the Workers call.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
function answer (request, response) {
  const body = request.url === '/chat/completions'
    ? { choices: [{ index: 0, message: { content: 'Hello', role: 'assistant' } }], model: 'gpt-4o' }
    : { name: request.url }
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(body))
}

/**
 * @param {Span[]} spans
 * @param {string} operationName
 */
function findSpan (spans, operationName) {
  const span = spans.find(({ attributes }) => attributes['operation.name'] === operationName)
  assert.ok(span, `No ${operationName} span`)
  return span
}

/**
 * @param {Span[]} spans
 * @param {string} [parentSpanId]
 * @returns {Tree[]}
 */
function toTrees (spans, parentSpanId) {
  return spans
    .filter(span => span.parentSpanId === parentSpanId)
    .map(span => [span.attributes['operation.name'], ...toTrees(spans, span.spanId)])
}
