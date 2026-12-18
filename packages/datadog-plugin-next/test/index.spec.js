'use strict'

const assert = require('node:assert/strict')

/* eslint import/no-extraneous-dependencies: ["error", {"packageDir": ['./']}] */

const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { cpSync, mkdirSync, readdirSync, statSync, watch, watchFile, unwatchFile } = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const dc = require('dc-polyfill')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const { satisfies } = require('semver')
const { version: semverVersion } = require('semver/package.json')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')

const {
  assertObjectContains,
  FakeAgent,
  sandboxCwd,
  stopProc,
  useSandbox,
} = require('../../../integration-tests/helpers')
const { BUN } = require('../../../integration-tests/helpers/bun')

const { storage } = require('../../datadog-core')
const instrumentations = require('../../datadog-instrumentations/src/helpers/instrumentations')
require('../../datadog-instrumentations/src/next')
const { withNamingSchema, withVersions } = require('../../dd-trace/test/setup/mocha')
const agent = require('../../dd-trace/test/plugins/agent')
const { NODE_MAJOR } = require('../../../version')
const { rawExpectedSchema } = require('./naming')

const min = NODE_MAJOR >= 25 ? '>=13' : '>=10.2'
const compiledRuntimeVersion = '15.4.1'

/**
 * @param {'app-page'|'app-route'|'pages-api'} runtime
 * @param {object} runtimeExports
 */
function applyCompiledRuntimeHook (runtime, runtimeExports) {
  const hook = instrumentations.next.find(hook => hook.filePattern?.includes(`${runtime}[`)).hook
  hook(runtimeExports, compiledRuntimeVersion)
}

/** @param {{ NoFallbackError: typeof Error }} runtimeExports */
function applyNoFallbackErrorHook (runtimeExports) {
  const hook = instrumentations.next.find(hook => hook.file === 'dist/shared/lib/no-fallback-error.external.js').hook
  hook(runtimeExports)
}

function getDisabledRuntimeHooks () {
  const hooks = []
  const channels = new Map()
  const getChannel = name => {
    if (!channels.has(name)) {
      channels.set(name, {
        hasSubscribers: false,
        publish: () => { throw new Error(`unexpected ${name} publish`) },
        runStores: () => { throw new Error(`unexpected ${name} instrumentation`) },
      })
    }
    return channels.get(name)
  }

  const loadNext = proxyquire.noPreserveCache()
  loadNext('../../datadog-instrumentations/src/next', {
    '../../datadog-shimmer': {
      wrap (target, method, wrapper) {
        target[method] = wrapper(target[method])
      },
    },
    '../../dd-trace/src/opentelemetry/span-ending-hook': {},
    './helpers/instrument': {
      channel: getChannel,
      addHook: (metadata, hook) => hooks.push({ ...metadata, hook }),
    },
  })

  return runtime => hooks.find(hook => hook.filePattern?.includes(`${runtime}[`)).hook
}

/**
 * @param {string} version
 * @param {number} port
 * @param {number} width
 * @param {'MISS'|'HIT'|undefined} cacheStatus
 * @param {object} [options]
 * @param {string} [options.parentRoute]
 * @param {boolean} [options.withHttp]
 * @param {boolean} [options.withQuery]
 * @param {'GET'|'HEAD'} [options.method]
 * @param {string} [options.pathname]
 * @param {boolean} [options.standalone]
 * @param {string} [options.source]
 * @param {boolean} [options.sourceError]
 * @param {number} [options.statusCode]
 */
async function assertImageRequest (
  version,
  port,
  width,
  cacheStatus,
  {
    parentRoute = '/_next/image',
    withHttp = true,
    withQuery = true,
    method = 'GET',
    pathname = '/_next/image',
    standalone = false,
    source = '/test.png',
    sourceError = false,
    statusCode = cacheStatus ? 200 : 400,
  } = {}
) {
  let imageSpan
  const tracingPromise = agent.assertSomeTraces(traces => {
    const spans = traces[0]
    const nextSpans = spans.filter(span => span.name === 'next.request')
    assert.strictEqual(nextSpans.length, 1)
    assert.strictEqual(nextSpans[0].resource, `${method} /_next/image`)
    assert.strictEqual(nextSpans[0].meta['next.page'], '/_next/image')

    const httpSpan = spans.find(span => span.name === 'web.request')
    if (withHttp) {
      assert.strictEqual(httpSpan.resource, `${method} ${parentRoute}`)
      assert.strictEqual(httpSpan.meta['http.route'], parentRoute)
    } else {
      assert.strictEqual(httpSpan, undefined)
    }
    imageSpan = nextSpans[0]
  }, { timeoutMs: 4000 })
  const cacheWatchers = []
  const cacheFiles = new Set()
  let cacheWritten
  if (cacheStatus === 'MISS') {
    const distDir = standalone ? '.next/standalone/.next' : '.next'
    const cacheDir = path.join(sandboxCwd(), distDir, 'cache/images')
    mkdirSync(cacheDir, { recursive: true })
    const directories = new Set(readdirSync(cacheDir))
    cacheWritten = new Promise((resolve, reject) => {
      const rootWatcher = watch(cacheDir, (_event, directory) => {
        if (!directory || directories.has(directory)) return
        const imageDir = path.join(cacheDir, directory)
        if (!statSync(imageDir, { throwIfNoEntry: false })?.isDirectory()) return
        directories.add(directory)
        const checkCacheFile = () => {
          for (const filename of readdirSync(imageDir)) {
            if (!filename.endsWith('.png')) continue
            const filePath = path.join(imageDir, filename)
            const file = statSync(filePath, { throwIfNoEntry: false })
            if (file?.size > 0) {
              resolve()
            } else if (!cacheFiles.has(filePath)) {
              cacheFiles.add(filePath)
              // File creation can arrive before the asynchronous cache write completes.
              watchFile(filePath, { interval: 10 }, current => {
                if (current.size > 0) resolve()
              })
            }
          }
        }
        const imageWatcher = watch(imageDir, checkCacheFile)
        imageWatcher.once('error', reject)
        cacheWatchers.push(imageWatcher)
        checkCacheFile()
      })
      rootWatcher.once('error', reject)
      cacheWatchers.push(rootWatcher)
    })
  }
  const headers = parentRoute === '/_next/image' ? {} : { 'x-test-upstream-route': parentRoute }
  const query = withQuery ? `?url=${encodeURIComponent(source)}&w=${width}&q=75` : ''
  const request = (async () => {
    const response = await httpRequest.request(`http://127.0.0.1:${port}${pathname}${query}`, {
      headers,
      method,
      validateStatus: () => true,
      responseType: 'arraybuffer',
    })
    if (sourceError) {
      assert.ok(response.status >= 400)
    } else {
      assert.strictEqual(response.status, statusCode)
    }
    if (cacheStatus) {
      assert.strictEqual(response.headers['x-nextjs-cache'], satisfies(version, '<12') ? undefined : cacheStatus)
      assert.strictEqual(response.headers['content-type'], 'image/png')
      if (method === 'GET') {
        assert.ok(response.data.byteLength > 0)
      } else {
        assert.strictEqual(response.data.byteLength, 0)
      }
    }
    return response
  })()
  try {
    const [response] = await Promise.all([request, tracingPromise, cacheWritten])
    assert.strictEqual(imageSpan.meta['http.status_code'], String(response.status))
    if (response.status >= 500) assert.strictEqual(imageSpan.error, 1)
  } finally {
    for (const watcher of cacheWatchers) watcher.close()
    for (const filePath of cacheFiles) unwatchFile(filePath)
  }
}

describe('Plugin', function () {
  let server
  let port
  let downstreamServer
  let downstreamPort

  // These next versions have a dependency which uses a deprecated node buffer
  describe('next', () => {
    const satisfiesStandalone = version => satisfies(version, '>=12.0.0')

    withVersions('next', 'next', min, (version, _, realVersion) => {
      const pkg = require(require(`../../../versions/next@${version}`).pkgJsonPath())

      before(done => {
        downstreamServer = http.createServer((req, res) => {
          if (req.url === '/image-error') return res.destroy()
          res.writeHead(204)
          res.end()
        }).listen(0, '127.0.0.1', () => {
          downstreamPort = downstreamServer.address().port
          done()
        })
      })

      after(done => downstreamServer.close(done))

      const { dependencies } = require(`../../../versions/next@${version}/package.json`)
      const needsReact19 = satisfies(realVersion, '>=16')
      useSandbox([
        `next@${realVersion}`,
        `react@${needsReact19 ? '^19' : dependencies.react}`,
        `react-dom@${needsReact19 ? '^19' : dependencies['react-dom']}`,
        `semver@${semverVersion}`,
      ], false, [
        'app', 'pages', 'public', 'datadog.js', 'middleware.js', 'next.config.js', 'server.js', 'server-raw.js',
      ].map(file => `./packages/datadog-plugin-next/test/${file}`), undefined, { useCheckoutTracer: true })

      const startServer = (
        {
          withConfig,
          standalone,
          withHttp = true,
          httpResourceRenamingEnabled = false,
          serverFile = 'server',
          httpServerErrorStatuses,
          env,
        },
        schemaVersion = 'v0',
        defaultToGlobalService = false
      ) => {
        before(async () => {
          return agent.load('next')
        })

        const launchServer = () => new Promise((resolve, reject) => {
          const cwd = standalone
            ? path.join(sandboxCwd(), '.next/standalone')
            : sandboxCwd()

          server = spawn('node', [serverFile], {
            cwd,
            env: {
              ...process.env,
              VERSION: version,
              PORT: 0,
              DOWNSTREAM_URL: `http://127.0.0.1:${downstreamPort}/downstream`,
              DOWNSTREAM_PORT: String(downstreamPort),
              DD_TRACE_AGENT_PORT: agent.server.address().port,
              WITH_CONFIG: withConfig,
              WITH_HTTP: String(withHttp),
              WITH_HTTP_RESOURCE_RENAMING: String(httpResourceRenamingEnabled),
              DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: schemaVersion,
              DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED: defaultToGlobalService,
              NODE_OPTIONS: `--require "${path.join(sandboxCwd(), 'datadog.js')}"`,
              HOSTNAME: '127.0.0.1',
              TIMES_HOOK_CALLED: 0,
              ...(httpServerErrorStatuses === undefined
                ? undefined
                : { DD_TRACE_HTTP_SERVER_ERROR_STATUSES: httpServerErrorStatuses }),
              ...env,
            },
          })

          server.once('error', reject)

          function waitUntilServerStarted (chunk) {
            const chunkStr = chunk.toString()
            const match = chunkStr.match(/port:? (\d+)/) ||
              chunkStr.match(/http:\/\/127\.0\.0\.1:(\d+)/)

            if (match) {
              port = Number(match[1])
              server.stdout.off('data', waitUntilServerStarted)
              resolve()
            }
          }
          server.stdout.on('data', waitUntilServerStarted)

          server.stderr.on('data', chunk => process.stderr.write(chunk))
          server.stdout.on('data', chunk => process.stdout.write(chunk))
        })

        before(async function () {
          this.timeout(300 * 1000)
          await launchServer()
        })

        after(async function () {
          this.timeout(30 * 1000)

          await stopProc(server)
          await agent.close()
        })

        return async () => {
          await stopProc(server)
          await launchServer()
        }
      }

      before(async function () {
        this.timeout(240 * 1000) // Webpack is very slow and builds on every test run

        const cwd = sandboxCwd()

        // building in-process makes tests fail for an unknown reason
        // next <12 needs OpenSSL's legacy provider for webpack's MD4 hashing on Node >=17; newer
        // next does not, and from 16 the flag is rejected in a build worker's NODE_OPTIONS.
        const legacyOpenssl = satisfies(realVersion, '<12') ? '--openssl-legacy-provider' : ''
        execFileSync(BUN, ['run', 'next', 'build'], {
          cwd,
          env: {
            ...process.env,
            NODE_OPTIONS: legacyOpenssl,
            VERSION: realVersion,
          },
          stdio: ['pipe', 'ignore', 'pipe'],
        })

        if (satisfiesStandalone(realVersion)) {
          cpSync(path.join(cwd, 'public'), path.join(cwd, '.next/standalone/public'), { recursive: true })
        }
      })

      withNamingSchema(
        (done) => {
          httpRequest
            .get(`http://127.0.0.1:${port}/api/hello/world`)
            // skip catch due to socket hang up when server is killed, unsure if this catch is needed
            // .catch(done)
        },
        rawExpectedSchema.server,
        {
          hooks: (schemaVersion, defaultToGlobalService) => startServer({
            withConfig: false,
            standalone: false,
          }, schemaVersion, defaultToGlobalService),
          selectSpan: traces => traces[0][1],
        }
      )

      describe('without configuration', () => {
        const restartServer = startServer({ withConfig: false, standalone: false })

        describe('for api routes', () => {
          it('should do automatic instrumentation', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  resource: 'GET /api/hello/[name]',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    'http.status_code': '200',
                    component: 'next',
                    '_dd.integration': 'next',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/hello/world`)
              .catch(done)
          })

          const pathTests = [
            ['/api/hello', '/api/hello'],
            ['/api/hello/world', '/api/hello/[name]'],
            ['/api/hello/other', '/api/hello/other'],
          ]
          pathTests.forEach(([url, expectedPath]) => {
            it(`should infer the correct resource path (${expectedPath})`, done => {
              agent
                .assertSomeTraces(traces => {
                  const spans = traces[0]

                  assert.strictEqual(spans[1].resource, `GET ${expectedPath}`)
                })
                .then(done)
                .catch(done)

              httpRequest
                .get(`http://127.0.0.1:${port}${url}`)
                .catch(done)
            })
          })

          it('should propagate context', done => {
            httpRequest
              .get(`http://127.0.0.1:${port}/api/hello/world`)
              .then(res => {
                assert.strictEqual(res.data.name, 'next.request')
                done()
              })
              .catch(done)
          })

          it('should handle routes not found', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    'http.status_code': '404',
                    component: 'next',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/missing`)
              .catch(() => {})
          })

          it('should handle invalid catch all parameters', async () => {
            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  resource: 'GET /_error',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    component: 'next',
                  },
                })

                return spans[1]
              })

            const [span, response] = await Promise.all([
              tracingPromise,
              httpRequest.get(`http://127.0.0.1:${port}/api/invalid/%ff`, { validateStatus: null }),
            ])

            assert.ok(response.status >= 400 && response.status < 600)
            assert.strictEqual(span.meta['http.status_code'], String(response.status))
          })

          it('should pass resource path to parent span', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[0].name, 'web.request')
                assert.strictEqual(spans[0].resource, 'GET /api/hello/[name]')
                assert.strictEqual(spans[0].meta['http.endpoint'], undefined)
                assert.strictEqual(spans[1].name, 'next.request')
                assert.strictEqual(spans[1].parent_id.toString(), spans[0].span_id.toString())
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/hello/world`)
              .catch(done)
          })

          it('should preserve an upstream-established route on the HTTP parent', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[0].name, 'web.request')
                assert.strictEqual(spans[0].resource, 'GET /upstream/[id]')
                assert.strictEqual(spans[0].meta['http.route'], '/upstream/[id]')
                assert.strictEqual(spans[1].name, 'next.request')
                assert.strictEqual(spans[1].resource, 'GET /api/hello/[name]')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/hello/world`, {
                headers: { 'x-test-upstream-route': '/upstream/[id]' },
              })
              .catch(done)
          })

          it('should handle child spans and still find the request object', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                const nextRequestSpan = spans.find(span => span.name === 'next.request')
                assert.ok(nextRequestSpan, 'next.request span should exist')

                assertObjectContains(nextRequestSpan, {
                  resource: 'GET /api/hello/[name]',
                  meta: {
                    'next.page': '/api/hello/[name]',
                    'http.method': 'GET',
                    'http.status_code': '200',
                  },
                })

                const webRequestSpan = spans.find(span => span.name === 'web.request')
                assert.ok(webRequestSpan, 'web.request span should exist')
                assert.strictEqual(webRequestSpan.resource, 'GET /api/hello/[name]')

                const childSpan = spans.find(span => span.name === 'child.operation')
                assert.ok(childSpan, 'child span should exist')
                assert.strictEqual(childSpan.parent_id.toString(), nextRequestSpan.span_id.toString())
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/hello/world?createChildSpan=true`)
              .catch(done)
          })

          if (satisfies(pkg.version, '>=15.4.1')) {
            it('should create one Pages API request span with a downstream HTTP child span', () => {
              const tracingPromise = agent.assertSomeTraces(traces => {
                const spans = traces[0]
                const nextRequestSpans = spans.filter(span => span.name === 'next.request')

                assert.strictEqual(nextRequestSpans.length, 1)

                const nextRequestSpan = nextRequestSpans[0]
                assertObjectContains(nextRequestSpan, {
                  resource: 'GET /api/hello/downstream',
                  meta: {
                    'next.page': '/api/hello/downstream',
                    'http.method': 'GET',
                    'http.status_code': '200',
                  },
                })

                const downstreamSpan = spans.find(span => span.name === 'http.request' &&
                  span.parent_id.toString() === nextRequestSpan.span_id.toString())
                assert.ok(downstreamSpan, 'downstream HTTP client span should be a child of next.request')
              })

              return Promise.all([
                httpRequest.get(`http://127.0.0.1:${port}/api/hello/downstream`),
                tracingPromise,
              ])
            })
          }
        })

        describe('for pages', () => {
          it('should do automatic instrumentation', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  resource: 'GET /hello/[name]',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    'http.status_code': '200',
                    component: 'next',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/hello/world`)
              .catch(done)
          })

          const pathTests = [
            ['/hello', '/hello'],
            ['/hello/world', '/hello/[name]'],
            ['/hello/other', '/hello/other'],
            ['/error/not_found', '/error/not_found', satisfies(pkg.version, '>=10') ? 404 : 500],
            ['/error/get_server_side_props', '/error/get_server_side_props', 500],
          ]
          pathTests.forEach(([url, expectedPath, statusCode]) => {
            it(`should infer the correct resource (${expectedPath})`, done => {
              agent
                .assertSomeTraces(traces => {
                  const spans = traces[0]

                  assertObjectContains(spans[1], {
                    resource: `GET ${expectedPath}`,
                    meta: {
                      'http.status_code': `${statusCode || 200}`,
                    },
                  })
                })
                .then(done)
                .catch(done)

              httpRequest.get(`http://127.0.0.1:${port}${url}`)
            })
          })

          it('should handle pages not found', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    'http.status_code': '404',
                    component: 'next',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/missing`)
              .catch(() => {})
          })

          it('should pass resource path to parent span', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[0].name, 'web.request')
                assert.strictEqual(spans[0].resource, 'GET /hello/[name]')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/hello/world`)
              .catch(done)
          })

          it('should attach errors by default', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  error: 1,
                  meta: {
                    'http.status_code': '500',
                    'error.message': 'fail',
                    'error.type': 'Error',
                  },
                })
                assert.ok(spans[1].meta['error.stack'])
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://127.0.0.1:${port}/error/get_server_side_props`)
          })
        })

        describe('for the image optimizer', () => {
          it('names image optimizer cache misses and hits', async () => {
            await assertImageRequest(pkg.version, port, 64, 'MISS')
            await restartServer()
            await assertImageRequest(pkg.version, port, 64, 'HIT')
          })

          it('names image optimizer HEAD cache hits', async () => {
            await assertImageRequest(pkg.version, port, 384, 'MISS')
            await restartServer()
            await assertImageRequest(pkg.version, port, 384, 'HIT', { method: 'HEAD' })
          })

          it('names rewritten image optimizer requests', async () => {
            await assertImageRequest(pkg.version, port, 640, 'MISS', { pathname: '/image-optimizer' })
            await restartServer()
            await assertImageRequest(pkg.version, port, 640, 'HIT', { pathname: '/image-optimizer' })
          })

          it('preserves the optimizer route when an API route serves the image', async () => {
            await assertImageRequest(pkg.version, port, 32, 'MISS', { source: '/api/image' })
            await restartServer()
            await assertImageRequest(pkg.version, port, 32, 'HIT', { source: '/api/image' })
          })

          it('preserves the optimizer route when its image source fails', async () => {
            await assertImageRequest(pkg.version, port, 32, undefined, {
              source: '/api/image?error=true', sourceError: true,
            })
          })

          it('records the final status when an external image request rejects', async () => {
            await assertImageRequest(pkg.version, port, 32, undefined, {
              source: `http://127.0.0.1:${downstreamPort}/image-error`, statusCode: 500,
            })
          })

          it('finishes rejected image requests after the response is destroyed', async () => {
            const tracingPromise = agent.assertSomeTraces(traces => {
              const nextSpans = traces[0].filter(span => span.name === 'next.request')
              assert.strictEqual(nextSpans.length, 1)
              assert.strictEqual(nextSpans[0].resource, 'GET /_next/image')
              assert.strictEqual(nextSpans[0].error, 1)
            }, { timeoutMs: 4000 })
            const source = encodeURIComponent(`http://127.0.0.1:${downstreamPort}/image-error`)
            const request = httpRequest.get(`http://127.0.0.1:${port}/_next/image?url=${source}&w=32&q=75`, {
              headers: { 'x-test-close-response': 'true' },
            })
            await Promise.all([assert.rejects(request, { code: 'ECONNRESET' }), tracingPromise])
          })

          it('preserves an upstream parent route for image optimizer requests', async () => {
            await assertImageRequest(pkg.version, port, 256, 'MISS', { parentRoute: '/upstream/[id]' })
            await restartServer()
            await assertImageRequest(pkg.version, port, 256, 'HIT', { parentRoute: '/upstream/[id]' })
          })

          it('names image optimizer validation failures', async () => {
            await assertImageRequest(pkg.version, port, 0, undefined)
            await assertImageRequest(pkg.version, port, 0, undefined, { withQuery: false })
          })
        })

        describe('for static files', () => {
          it('should do automatic instrumentation for assets', () => {
            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  service: 'test',
                  type: 'web',
                  resource: 'GET /public/*',
                  meta: {
                    'span.kind': 'server',
                    'http.method': 'GET',
                    'http.status_code': '200',
                    component: 'next',
                  },
                })
              })

            return Promise.all([httpRequest.get(`http://127.0.0.1:${port}/test.txt`), tracingPromise])
          })

          it('should do automatic instrumentation for static chunks', () => {
            // Get first static chunk file programmatically
            const file = readdirSync(path.join(sandboxCwd(), '.next/static/chunks'))[0]

            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  resource: 'GET /_next/static/*',
                  meta: {
                    'http.method': 'GET',
                    'http.status_code': '200',
                    component: 'next',
                  },
                })
              })

            return Promise.all([httpRequest.get(`http://127.0.0.1:${port}/_next/static/chunks/${file}`), tracingPromise])
          })

          it('should pass resource path to parent span', () => {
            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[0].name, 'web.request')
                assert.strictEqual(spans[0].resource, 'GET /public/*')
              })

            return Promise.all([httpRequest.get(`http://127.0.0.1:${port}/test.txt`), tracingPromise])
          })

          it('should not replace an upstream parent route for static files', () => {
            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[0].name, 'web.request')
                assert.strictEqual(spans[0].resource, 'GET /upstream/[id]')
                assert.strictEqual(spans[0].meta['http.route'], '/upstream/[id]')
                assert.strictEqual(spans[1].name, 'next.request')
                assert.strictEqual(spans[1].resource, 'GET /public/*')
              })

            return Promise.all([
              httpRequest.get(`http://127.0.0.1:${port}/test.txt`, {
                headers: { 'x-test-upstream-route': '/upstream/[id]' },
              }),
              tracingPromise,
            ])
          })
        })

        describe('when an error happens', () => {
          it('should attach a Pages API error to the request span', () => {
            const tracingPromise = agent
              .assertSomeTraces(traces => {
                const nextRequestSpans = traces[0].filter(span => span.name === 'next.request')

                assert.strictEqual(nextRequestSpans.length, 1)
                assertObjectContains(nextRequestSpans[0], {
                  resource: 'GET /api/error/[name]',
                  error: 1,
                  meta: {
                    'http.status_code': '500',
                  },
                })

                if (satisfies(pkg.version, '>=15.4.1')) {
                  assertObjectContains(nextRequestSpans[0], {
                    meta: {
                      'error.message': 'oh no',
                      'error.type': 'Error',
                    },
                  })
                  assert.ok(nextRequestSpans[0].meta['error.stack'])
                }
              })

            return Promise.all([
              httpRequest
                .get(`http://127.0.0.1:${port}/api/error/boom`)
                .catch(error => assert.strictEqual(error.response?.status, 500)),
              tracingPromise,
            ])
          })
        })
      })

      if (satisfies(pkg.version, '>=13.4.0')) {
        describe('with app directory', () => {
          startServer({ withConfig: false, standalone: false, httpResourceRenamingEnabled: true })

          it('should infer the correct resource path for appDir routes', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]
                const nextRequestSpans = spans.filter(span => span.name === 'next.request')

                assert.strictEqual(nextRequestSpans.length, 1)
                assert.strictEqual(nextRequestSpans[0].resource, 'GET /api/appDir/[name]')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/appDir/hello`)
              .catch(done)
          })

          it('should infer the correct resource path for appDir pages', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assert.strictEqual(spans[1].resource, 'GET /appDir/[name]')
                assert.strictEqual(spans[1].meta['http.status_code'], '200')
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://127.0.0.1:${port}/appDir/hello`)
          })

          if (satisfies(pkg.version, '>=15.4.1')) {
            it('should trace an app route handler and its downstream request exactly once', () => {
              const tracePromise = agent.assertSomeTraces(traces => {
                const spans = traces[0]
                const requestSpans = spans.filter(span => span.name === 'next.request')
                const routeSpan = requestSpans.find(span => span.resource === 'GET /api/appRouteTrace/[name]')
                const httpSpan = spans.find(span => span.name === 'web.request')
                const downstreamSpan = spans.find(span => span.name === 'http.request' &&
                  span.meta['http.url'] === `http://127.0.0.1:${downstreamPort}/downstream`)

                assert.strictEqual(requestSpans.length, 1)
                assert.ok(routeSpan)
                assert.ok(httpSpan)
                assert.strictEqual(httpSpan.resource, 'GET /api/appRouteTrace/[name]')
                assert.strictEqual(httpSpan.meta['http.route'], '/api/appRouteTrace/[name]')
                assert.strictEqual(httpSpan.meta['http.endpoint'], '/api/appRouteTrace/{param:int}')
                assert.ok(downstreamSpan)
                assert.strictEqual(downstreamSpan.parent_id.toString(), routeSpan.span_id.toString())
              })

              return Promise.all([
                httpRequest.get(`http://127.0.0.1:${port}/api/appRouteTrace/123`),
                tracePromise,
              ])
            })

            it('should trace a server-rendered app page and its downstream request exactly once', () => {
              const tracePromise = agent.assertSomeTraces(traces => {
                const spans = traces[0]
                const requestSpans = spans.filter(span => span.name === 'web.request')
                const nextRequestSpan = spans.find(span => span.name === 'next.request')
                const downstreamSpan = spans.find(span => span.name === 'http.request' &&
                  span.meta['http.url'] === `http://127.0.0.1:${downstreamPort}/app-page-downstream`)

                assert.strictEqual(spans.filter(span => span.parent_id === 0n).length, 1)
                assert.strictEqual(requestSpans.length, 1)
                assert.strictEqual(requestSpans[0].resource, 'GET /appPageTraceShape/[name]')
                assert.strictEqual(nextRequestSpan?.resource, 'GET /appPageTraceShape/[name]')
                assert.ok(downstreamSpan)
                assert.strictEqual(downstreamSpan.parent_id.toString(), nextRequestSpan.span_id.toString())
              })

              return Promise.all([
                httpRequest.get(`http://127.0.0.1:${port}/appPageTraceShape/test`),
                tracePromise,
              ])
            })

            it('should trace a cached app page through the compiled runtime', async () => {
              const tracePromise = agent.assertSomeTraces(traces => {
                const spans = traces[0]
                const nextRequestSpans = spans.filter(span => span.name === 'next.request')

                assert.strictEqual(nextRequestSpans.length, 1)
                assertObjectContains(nextRequestSpans[0], {
                  resource: 'GET /cached',
                  meta: {
                    'http.status_code': '200',
                  },
                })
              })

              const [response] = await Promise.all([
                httpRequest.get(`http://127.0.0.1:${port}/cached`),
                tracePromise,
              ])
              assert.strictEqual(response.headers['x-nextjs-cache'], 'HIT')
            })

            it('should attach a thrown app page error to the request span', done => {
              agent
                .assertSomeTraces(traces => {
                  const spans = traces[0]
                  const nextRequestSpan = spans.find(span => span.name === 'next.request')

                  assert.ok(nextRequestSpan, 'next.request span should exist')
                  assertObjectContains(nextRequestSpan, {
                    resource: 'GET /appDir/page-error',
                    error: 1,
                    meta: {
                      'http.status_code': '500',
                      'error.message': 'thrown app page error',
                      'error.type': 'Error',
                    },
                  })
                  assert.ok(nextRequestSpan.meta['error.stack'])
                })
                .then(done)
                .catch(done)

              httpRequest
                .get(`http://127.0.0.1:${port}/appDir/page-error`)
                .catch(error => {
                  if (error.response?.status !== 500) done(error)
                })
            })
          }
        })
      }

      describe('endpoint collection', () => {
        const pageEndpoints = [
          '/error/get_server_side_props', '/error/not_found', '/hello', '/hello/[name]', '/hello/other',
          '/appDir/[name]', '/appDir/page-error', '/appPageTraceShape/[name]', '/cached',
        ].flatMap(path => [`GET ${path}`, `HEAD ${path}`])
        const pagesApiEndpoints = [
          '/api/error/[name]', '/api/hello', '/api/hello/[name]', '/api/hello/downstream', '/api/hello/other',
          '/api/image', '/api/invalid/[...catchAll]',
        ].map(path => `* ${path}`)
        // A route handler that Next.js loads lazily (16.x) is `*` until its first request refines it.
        const routeHandlerMethods = new Map([
          ['/api/appDir/[name]', ['GET', 'HEAD']],
          ['/api/appDir/error', ['GET', 'HEAD']],
          ['/api/appDir/throw', ['GET', 'HEAD']],
          ['/api/appRouteTrace/[name]', ['GET', 'HEAD']],
          ['/api/endpoints', ['GET', 'HEAD', 'POST']],
        ])

        let fakeAgent
        let proc
        let serverPort
        let endpointMessages
        let heartbeats

        function collectTelemetry ({ payload }) {
          const messages = payload.request_type === 'message-batch' ? payload.payload : [payload]
          for (const message of messages) {
            if (message.request_type === 'app-endpoints') endpointMessages.push(message.payload)
            if (message.request_type === 'app-heartbeat') heartbeats++
          }
        }

        function getEndpoints () {
          return endpointMessages.flatMap(payload => payload.endpoints)
        }

        function getResources () {
          return new Set(getEndpoints().map(endpoint => endpoint.resource_name))
        }

        /**
         * @param {() => boolean} predicate
         */
        function waitForTelemetry (predicate) {
          return new Promise((resolve, reject) => {
            const check = () => {
              if (!predicate()) return
              cleanup()
              resolve()
            }
            const timer = setTimeout(() => {
              cleanup()
              reject(new Error(`Timed out, received endpoints: ${JSON.stringify([...getResources()])}`))
            }, 20_000)
            const cleanup = () => {
              clearTimeout(timer)
              fakeAgent.off('telemetry', check)
            }
            fakeAgent.on('telemetry', check)
            check()
          })
        }

        /**
         * @param {Record<string, string>} env
         */
        async function launch (env = {}) {
          endpointMessages = []
          heartbeats = 0
          fakeAgent = await new FakeAgent().start()
          fakeAgent.on('telemetry', collectTelemetry)

          proc = spawn('node', ['server'], {
            cwd: sandboxCwd(),
            env: {
              ...process.env,
              VERSION: version,
              PORT: 0,
              HOSTNAME: '127.0.0.1',
              DOWNSTREAM_URL: `http://127.0.0.1:${downstreamPort}/downstream`,
              DD_TRACE_AGENT_PORT: fakeAgent.port,
              DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true',
              DD_TELEMETRY_HEARTBEAT_INTERVAL: '1',
              NODE_OPTIONS: `--require "${path.join(sandboxCwd(), 'datadog.js')}"`,
              TIMES_HOOK_CALLED: 0,
              ...env,
            },
          })
          proc.stderr.on('data', chunk => process.stderr.write(chunk))

          await new Promise((resolve, reject) => {
            proc.once('error', reject)
            proc.stdout.on('data', function waitUntilServerStarted (chunk) {
              const match = chunk.toString().match(/port:? (\d+)/)
              if (!match) return
              serverPort = Number(match[1])
              proc.stdout.off('data', waitUntilServerStarted)
              resolve()
            })
          })
        }

        afterEach(async function () {
          this.timeout(30 * 1000)
          await stopProc(proc)
          await fakeAgent?.stop()
        })

        if (satisfies(realVersion, '>=15')) {
          it('reports the routes of the build and refines the route handler methods', async function () {
            this.timeout(60 * 1000)
            await launch()

            const bootEndpoints = [...pageEndpoints, ...pagesApiEndpoints]
            await waitForTelemetry(() => {
              const resources = getResources()
              return bootEndpoints.every(resource => resources.has(resource)) &&
                [...routeHandlerMethods.keys()].every(path => [...resources].some(r => r.endsWith(` ${path}`)))
            })

            const response = await httpRequest.get(`http://127.0.0.1:${serverPort}/api/endpoints`)
            assert.deepStrictEqual(response.data, { method: 'GET' })
            await waitForTelemetry(() => getResources().has('POST /api/endpoints'))

            const endpoints = getEndpoints()
            for (const endpoint of endpoints) {
              assertObjectContains(endpoint, {
                type: 'REST',
                operation_name: 'next.request',
                resource_name: `${endpoint.method} ${endpoint.path}`,
              })
            }
            assert.strictEqual(endpointMessages.filter(payload => payload.is_first === true).length, 1)

            const resources = getResources()
            assert.strictEqual(resources.size, endpoints.length, 'each endpoint is reported once')

            const handlerResources = [...resources].filter(resource =>
              routeHandlerMethods.has(resource.slice(resource.indexOf(' ') + 1)))
            assert.deepStrictEqual(
              [...resources].filter(resource => !handlerResources.includes(resource)).sort(),
              bootEndpoints.sort()
            )

            for (const [path, methods] of routeHandlerMethods) {
              const reported = handlerResources
                .filter(resource => resource.endsWith(` ${path}`))
                .map(resource => resource.slice(0, resource.indexOf(' ')))
              const refined = reported.filter(method => method !== '*')
              assert.ok(reported.length > 0, `${path} is reported`)
              if (refined.length > 0) assert.deepStrictEqual(refined, methods, `${path} methods`)
            }

            const endpointsMethods = handlerResources
              .filter(resource => resource.endsWith(' /api/endpoints'))
              .map(resource => resource.slice(0, resource.indexOf(' ')))
            assert.deepStrictEqual(endpointsMethods.filter(method => method !== '*'), ['GET', 'HEAD', 'POST'])
          })

          it('reports nothing when endpoint collection is disabled', async function () {
            this.timeout(60 * 1000)
            await launch({ DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: 'false' })

            await httpRequest.get(`http://127.0.0.1:${serverPort}/api/hello/world`)
            const seen = heartbeats
            await waitForTelemetry(() => heartbeats > seen)

            assert.deepStrictEqual(endpointMessages, [])
          })
        } else {
          it('reports nothing before Next.js 15', async function () {
            this.timeout(60 * 1000)
            await launch()

            await httpRequest.get(`http://127.0.0.1:${serverPort}/api/hello/world`)
            const seen = heartbeats
            await waitForTelemetry(() => heartbeats > seen)

            assert.deepStrictEqual(endpointMessages, [])
          })
        }
      })

      describe('with configured HTTP server error statuses', () => {
        startServer({
          withConfig: false,
          standalone: false,
          httpServerErrorStatuses: '200',
        })

        it('should mark a configured status code as an error', async () => {
          await Promise.all([
            agent.assertSomeTraces(traces => {
              assertObjectContains(traces[0][1], {
                name: 'next.request',
                error: 1,
                meta: {
                  'http.status_code': '200',
                },
              })
            }),
            httpRequest.get(`http://127.0.0.1:${port}/api/hello/world`),
          ])
        })
      })

      describe('with configuration', () => {
        startServer({ withConfig: true, standalone: false })

        it('should execute the hook and validate the status only once', done => {
          agent
            .assertSomeTraces(traces => {
              const spans = traces[0]

              assertObjectContains(spans[1], {
                name: 'next.request',
                service: 'test',
                type: 'web',
                resource: 'GET /api/hello/[name]',
                error: 1,
                meta: {
                  'span.kind': 'server',
                  'http.method': 'GET',
                  'http.status_code': '200',
                  foo: 'bar',
                  req: 'IncomingMessage',
                  component: 'next',
                  times_hook_called: '1',
                },
              })

              // assert request hook was only called once across the whole request
            })
            .then(done)
            .catch(done)

          httpRequest
            .get(`http://127.0.0.1:${port}/api/hello/world`)
            .catch(done)
        })

        if (satisfies(pkg.version, '>=13.3.0')) {
          it('should attach the error to the span from a NextRequest', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  error: 1,
                  meta: {
                    'error.message': 'error in app dir api route',
                    'error.type': 'Error',
                  },
                })

                assert.ok(spans[1].meta['error.stack'])
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/appDir/error`)
              .catch(err => {
                if (err.response.status !== 500) done(err)
              })
          })
        }

        if (satisfies(pkg.version, '>=15.4.1')) {
          it('should attach a thrown app-route error to the span via onRequestError', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]

                assertObjectContains(spans[1], {
                  name: 'next.request',
                  error: 1,
                  meta: {
                    'error.message': 'thrown app dir error',
                    'error.type': 'Error',
                  },
                })

                assert.ok(spans[1].meta['error.stack'])
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://127.0.0.1:${port}/api/appDir/throw`)
              .catch(err => {
                if (err.response.status !== 500) done(err)
              })
          })
        }
      })

      // Issue with 13.4.13 - 13.4.18 causes process.env not to work properly in standalone mode
      // which affects how the tracer is passed down through NODE_OPTIONS, making tests fail
      // https://github.com/vercel/next.js/issues/53367
      // TODO investigate this further - traces appear in the UI for a small test app
      if (satisfiesStandalone(pkg.version) && !satisfies(pkg.version, '13.4.13 - 13.4.18')) {
        describe('with standalone', () => {
          const restartServer = startServer({ withConfig: false, standalone: true })

          it('names image optimizer cache misses and hits in standalone mode', async () => {
            await assertImageRequest(pkg.version, port, 96, 'MISS', { standalone: true })
            await restartServer()
            await assertImageRequest(pkg.version, port, 96, 'HIT', { standalone: true })
          })

          // testing basic instrumentation between api, pages, static files since standalone still uses `next-server`
          const standaloneTests = [
            ['api', '/api/hello/world', 'GET /api/hello/[name]'],
            ['pages', '/hello/world', 'GET /hello/[name]'],
            ['static files', '/test.txt', 'GET /public/*'],
          ]

          standaloneTests.forEach(([test, resource, expectedResource]) => {
            it(`should do automatic instrumentation for ${test}`, () => {
              const promise = agent
                .assertSomeTraces(traces => {
                  const spans = traces[0]

                  assertObjectContains(spans[1], {
                    name: 'next.request',
                    service: 'test',
                    type: 'web',
                    resource: expectedResource,
                    meta: {
                      'span.kind': 'server',
                      'http.method': 'GET',
                      'http.status_code': '200',
                      component: 'next',
                    },
                  })
                })

              return Promise.all([httpRequest.get(`http://127.0.0.1:${port}${resource}`), promise])
            }).timeout(5000)
            // increase timeout for longer test in CI
            // locally, do not see any slowdowns
          })
        })
      }

      describe('with initial document tracing', () => {
        startServer({
          withConfig: false,
          standalone: false,
          env: { DD_TRACE_EXPERIMENTAL_RUM_SERVER_TIMING_ENABLED: 'true' },
        })

        const SERVER_TIMING = /traceparent;desc="00-([0-9a-f]{32})-([0-9a-f]{16})-01", dd-trace-time;desc="\d+"/
        const documentHeaders = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', accept: 'text/html' }

        const urlPattern = pathname =>
          new RegExp(`${pathname.split('?')[0].replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\?|$)`)

        async function request (pathname, headers) {
          const [response, spans] = await Promise.all([
            httpRequest.get(`http://127.0.0.1:${port}${pathname}`, { headers, validateStatus: () => true }),
            agent.assertSomeTraces(traces => {
              const spans = traces[0]
              const webRequest = spans.find(span => span.name === 'web.request')
              assert.ok(webRequest)
              assert.match(webRequest.meta['http.url'], urlPattern(pathname))
              return spans
            }),
          ])
          return { header: response.headers['server-timing'], webRequest: spans.find(s => s.name === 'web.request') }
        }

        async function assertDocumentTraced (pathname) {
          const { header, webRequest } = await request(pathname, documentHeaders)
          const match = SERVER_TIMING.exec(header)
          assert.ok(match, `expected a Server-Timing trace context, got ${header}`)
          assert.strictEqual(webRequest.trace_id.toString(16).padStart(16, '0'), match[1].slice(16))
          assert.strictEqual(webRequest.parent_id.toString(16).padStart(16, '0'), match[2])
        }

        async function assertNotTraced (pathname, headers = documentHeaders) {
          const { header, webRequest } = await request(pathname, headers)
          assert.strictEqual(header, undefined)
          assert.strictEqual(webRequest.parent_id, 0n)
        }

        it('links a Pages Router document rendered by getServerSideProps', () =>
          assertDocumentTraced('/error/not_found'))

        it('links a Pages Router error page', () => assertDocumentTraced('/error/get_server_side_props'))

        it('does not link a statically optimized Pages Router page', () => assertNotTraced('/hello/world'))

        it('does not link API routes', () => assertNotTraced('/api/hello/world'))

        it('does not link requests that are not document navigations', () =>
          assertNotTraced('/error/not_found', { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', accept: '*/*' }))

        if (satisfies(pkg.version, '>=14.0.0')) {
          it('links a dynamic App Router document', () => assertDocumentTraced('/appDir/hello'))
        }

        if (satisfies(pkg.version, '>=13.4.0')) {
          it('does not link a prerendered App Router page a CDN may cache', () => assertNotTraced('/cached'))

          it('does not link React Server Component requests', () =>
            assertNotTraced('/appDir/hello?_rsc=1', { rsc: '1', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }))
        }
      })

      describe('with a custom server that forwards raw req.url', () => {
        startServer({ withConfig: false, standalone: false, serverFile: 'server-raw' })

        const sendPath = path => new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, res => {
            res.on('data', () => {})
            res.on('end', resolve)
          })
          req.on('error', reject)
          req.end()
        })

        for (const path of ['http://[:::1]', '//[::1']) {
          it(`keeps serving requests after a request with path "${path}"`, async () => {
            await sendPath(path).catch(() => {})
            const response = await httpRequest.get(`http://127.0.0.1:${port}/api/hello/world`)
            assert.strictEqual(response.status, 200)
          })
        }
      })

      describe('without HTTP instrumentation', () => {
        const restartServer = startServer({ withConfig: false, standalone: false, withHttp: false })

        it('names image optimizer cache misses and hits without HTTP instrumentation', async () => {
          await assertImageRequest(pkg.version, port, 128, 'MISS', { withHttp: false })
          await restartServer()
          await assertImageRequest(pkg.version, port, 128, 'HIT', { withHttp: false })
        })

        it('records rejected image requests without HTTP instrumentation', async () => {
          await assertImageRequest(pkg.version, port, 32, undefined, {
            source: `http://127.0.0.1:${downstreamPort}/image-error`, statusCode: 500, withHttp: false,
          })
        })

        it('should continue incoming distributed context', done => {
          agent
            .assertSomeTraces(traces => {
              const spans = traces[0]

              assert.strictEqual(spans.length, 1)
              assert.strictEqual(spans[0].name, 'next.request')
              assert.strictEqual(spans[0].trace_id.toString(), '1234')
              assert.strictEqual(spans[0].parent_id.toString(), '5678')
            })
            .then(done)
            .catch(done)

          httpRequest
            .get(`http://127.0.0.1:${port}/api/hello/world`, {
              headers: {
                'x-datadog-trace-id': '1234',
                'x-datadog-parent-id': '5678',
                'x-datadog-sampling-priority': '1',
              },
            })
            .catch(done)
        })
      })
    })
  })
})

describe('compiled Next runtimes', () => {
  it('bypasses all runtime wrappers without Next subscribers', () => {
    const getHook = getDisabledRuntimeHooks()
    const cases = [
      ['app-route', 'AppRouteRouteModule', 'handle', [{ headers: {}, method: 'GET' }, {}]],
      ['pages-api', 'PagesAPIRouteModule', 'render', [{ headers: {}, method: 'GET' }, { statusCode: 200 }, {}]],
      ['app-page', 'AppPageRouteModule', 'render', [{ headers: {}, method: 'GET' }, { statusCode: 200 }, {}]],
    ]

    for (const [runtime, exportName, method, args] of cases) {
      const returned = {
        handleResponse: {},
        prepare: {},
        route: {},
      }
      class RouteModule {
        prepare (...received) {
          assert.strictEqual(this, routeModule)
          assert.deepStrictEqual(received, args)
          return returned.prepare
        }

        handleResponse (...received) {
          assert.strictEqual(this, routeModule)
          assert.deepStrictEqual(received, args)
          return returned.handleResponse
        }

        [method] (...received) {
          assert.strictEqual(this, routeModule)
          assert.deepStrictEqual(received, args)
          return returned.route
        }
      }
      const routeModule = new RouteModule()

      const hook = getHook(runtime)
      hook({ [exportName]: RouteModule }, compiledRuntimeVersion)

      if (runtime !== 'pages-api') {
        assert.strictEqual(routeModule.prepare(...args), returned.prepare)
        assert.strictEqual(routeModule.handleResponse(...args), returned.handleResponse)
      }
      assert.strictEqual(routeModule[method](...args), returned.route)
    }
  })

  it('bypasses the shared lifecycle when the last subscriber is removed after prepare', async () => {
    class RouteModule {
      prepare () {
        return Promise.resolve({})
      }

      /** @param {{responseGenerator: () => Promise<unknown>}} options */
      handleResponse ({ responseGenerator }) {
        return responseGenerator()
      }
    }

    class AppPageRouteModule extends RouteModule {}
    applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

    const startChannel = dc.channel('apm:next:request:start')
    const onStart = () => {}
    startChannel.subscribe(onStart)
    const routeModule = new AppPageRouteModule()
    const request = { headers: {}, method: 'GET', url: '/disabled-after-prepare' }
    await routeModule.prepare(request, new http.ServerResponse(request), {})
    startChannel.unsubscribe(onStart)

    const result = await routeModule.handleResponse({
      req: request,
      responseGenerator: () => Promise.resolve('response'),
    })
    assert.strictEqual(result, 'response')
  })

  describe('Pages API body blocking', () => {
    const bodyParsedChannel = dc.channel('apm:next:body-parsed')
    /** @type {{ res: object, body?: { key?: string }, abortController: AbortController }[]} */
    let published

    /** @param {{ res: object, body?: { key?: string }, abortController: AbortController }} ctx */
    function blockAttacks (ctx) {
      published.push(ctx)
      if (ctx.body?.key === 'blockattack') ctx.abortController.abort()
    }

    beforeEach(() => {
      published = []
      bodyParsedChannel.subscribe(blockAttacks)
    })

    afterEach(() => {
      bodyParsedChannel.unsubscribe(blockAttacks)
    })

    /**
     * @param {string} version
     * @param {object} runtimeExports
     */
    function applyPagesApiRuntimeHook (version, runtimeExports) {
      instrumentations.next.find(hook => hook.filePattern?.includes('pages-api[')).hook(runtimeExports, version)
    }

    const userlandShapes = {
      'an own property': userland => class PagesAPIRouteModule {
        userland = userland

        /**
         * @param {object} req
         * @param {object} res
         */
        render (req, res) {
          return this.userland.default(req, res)
        }
      },
      'a prototype getter': userland => class PagesAPIRouteModule {
        get userland () {
          return userland
        }

        /**
         * @param {object} req
         * @param {object} res
         */
        render (req, res) {
          return this.userland.default(req, res)
        }
      },
    }

    for (const [shape, createRouteModule] of Object.entries(userlandShapes)) {
      it(`does not run the compiled runtime handler on a blocked body, with userland as ${shape}`, async () => {
        const received = []
        const userland = {
          default: req => { received.push(req.body) },
          config: { api: { bodyParser: true } },
        }
        const PagesAPIRouteModule = createRouteModule(userland)
        applyPagesApiRuntimeHook('13.5.11', { PagesAPIRouteModule })
        const routeModule = new PagesAPIRouteModule()
        const res = {}

        await routeModule.render({ body: { key: 'safe' } }, res)
        await routeModule.render({ body: { key: 'blockattack' } }, res)
        await routeModule.render({ body: { key: 'safe-again' } }, res)

        assert.deepStrictEqual(received, [{ key: 'safe' }, { key: 'safe-again' }])
        assert.deepStrictEqual(published.map(ctx => ctx.body), [
          { key: 'safe' },
          { key: 'blockattack' },
          { key: 'safe-again' },
        ])
        assert.strictEqual(published[1].res, res)
        assert.strictEqual(routeModule.userland.config, userland.config)
      })
    }

    it('does not publish an empty body of the compiled runtime', async () => {
      const received = []
      const PagesAPIRouteModule = userlandShapes['an own property']({ default: req => { received.push(req.body) } })
      applyPagesApiRuntimeHook('13.5.11', { PagesAPIRouteModule })
      const routeModule = new PagesAPIRouteModule()

      await routeModule.render({ body: '' }, {})
      await routeModule.render({}, {})

      assert.deepStrictEqual(received, ['', undefined])
      assert.deepStrictEqual(published, [])
    })

    const apiModules = {
      'an ES module': handler => ({ default: handler, config: { api: { bodyParser: true } } }),
      'a CommonJS module': handler => Object.assign(handler, { config: { api: { bodyParser: true } } }),
    }

    for (const [moduleType, createApiModule] of Object.entries(apiModules)) {
      it(`does not run the API resolver handler of ${moduleType} on a blocked body`, async () => {
        const received = []
        const configs = []
        const apiModule = createApiModule(req => { received.push(req.body) })
        const apiUtils = {
          /**
           * @param {object} req
           * @param {object} res
           * @param {object} query
           * @param {{ default?: Function, config?: object } | Function} resolverModule
           */
          apiResolver (req, res, query, resolverModule) {
            configs.push(resolverModule.config)
            const resolver = /** @type {Function} */ (resolverModule.default || resolverModule)
            return resolver(req, res)
          },
        }
        instrumentations.next.find(hook => hook.file === 'dist/server/api-utils/node.js').hook(apiUtils)

        await apiUtils.apiResolver({ body: { key: 'safe' } }, {}, {}, apiModule)
        await apiUtils.apiResolver({ body: { key: 'blockattack' } }, {}, {}, apiModule)

        assert.deepStrictEqual(received, [{ key: 'safe' }])
        assert.deepStrictEqual(published.map(ctx => ctx.body), [{ key: 'safe' }, { key: 'blockattack' }])
        assert.deepStrictEqual(configs, [apiModule.config, apiModule.config])
      })
    }
  })

  describe('with tracing enabled', () => {
    let tracer
    let requestHookCalls = 0

    function countRequestHook () {
      requestHookCalls++
    }

    class RouteModule {
      prepare () {
        return Promise.resolve({})
      }

      /** @param {{responseGenerator: () => Promise<unknown>}} options */
      handleResponse ({ responseGenerator }) {
        return responseGenerator()
      }
    }

    before(async () => {
      tracer = await agent.load('next', {
        hooks: {
          request: countRequestHook,
        },
      })
      dc.channel('dd-trace:instrumentation:load').publish({ name: 'next' })
    })
    after(() => agent.close())

    it('traces an App Route lifecycle with status and incoming context', async () => {
      class AppRouteRouteModule extends RouteModule {
        definition = { pathname: '/api/first-entry' }

        handle () {
          return Promise.resolve({ status: 201 })
        }
      }
      applyCompiledRuntimeHook('app-route', { AppRouteRouteModule })

      const request = {
        headers: {
          'x-datadog-trace-id': '1234',
          'x-datadog-parent-id': '5678',
          'x-datadog-sampling-priority': '1',
        },
        method: 'GET',
        url: '/api/first-entry',
      }
      const lifecycle = []
      const onStart = () => lifecycle.push('start')
      const onPage = () => lifecycle.push('page')
      const onFinish = () => lifecycle.push('finish')
      dc.channel('apm:next:request:start').subscribe(onStart)
      dc.channel('apm:next:page:load').subscribe(onPage)
      dc.channel('apm:next:request:finish').subscribe(onFinish)
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          name: 'next.request',
          resource: 'GET /api/first-entry',
          meta: {
            'http.status_code': '201',
            'next.page': '/api/first-entry',
          },
        })
        assert.strictEqual(span.trace_id.toString(), '1234')
        assert.strictEqual(span.parent_id.toString(), '5678')
      })

      assert.strictEqual(storage('legacy').getStore(), undefined)
      const nodeResponse = new http.ServerResponse(request)
      const routeModule = new AppRouteRouteModule()
      const nextRequest = { headers: {}, method: 'GET', url: '/api/first-entry' }
      await routeModule.prepare(request, nodeResponse, {})
      const response = await routeModule.handleResponse({
        req: request,
        responseGenerator: async () => {
          const response = await routeModule.handle(nextRequest, {})
          return { value: { status: response.status } }
        },
      })
      assert.strictEqual(response.value.status, 201)
      nodeResponse.emit('finish')
      await trace
      assert.deepStrictEqual(lifecycle, ['start', 'page', 'finish'])
      dc.channel('apm:next:request:start').unsubscribe(onStart)
      dc.channel('apm:next:page:load').unsubscribe(onPage)
      dc.channel('apm:next:request:finish').unsubscribe(onFinish)
    })

    for (const responseBeforeHandler of [false, true]) {
      const completionOrder = responseBeforeHandler ? 'response-first' : 'handler-first'

      it(`does not finish a reused App Page lifecycle for ${completionOrder} completion`, async () => {
        const pathname = `/reused-app-page-${completionOrder}`

        class AppPageRouteModule extends RouteModule {
          definition = { pathname }

          handleResponse () {
            if (responseBeforeHandler) response.emit('finish')
            return Promise.resolve({ value: { status: 200 } })
          }
        }

        applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

        const request = { headers: {}, method: 'GET', url: pathname }
        const response = new http.ServerResponse(request)
        const routeModule = new AppPageRouteModule()
        const parentResource = `reused-app-page-${completionOrder}`
        /** @param {import('../../dd-trace/src/opentracing/span')[][]} traces */
        function assertParentTrace (traces) {
          const [span] = traces[0]
          assert.strictEqual(requestHookCalls, 0)
          assert.strictEqual(span.name, parentResource)
          assert.strictEqual(span.resource, `GET ${pathname}`)
        }
        const tracePromise = agent.assertSomeTraces(assertParentTrace, { spanResourceMatch: new RegExp(pathname) })
        requestHookCalls = 0

        await Promise.all([
          tracer.trace(parentResource, { integrationName: 'next' }, async () => {
            await routeModule.prepare(request, response, {})
            const result = await routeModule.handleResponse({
              req: request,
              responseGenerator: () => Promise.resolve(),
            })
            if (!responseBeforeHandler) response.emit('finish')
            return result
          }),
          tracePromise,
        ])
      })
    }

    it('clears the App Route request association after a synchronous generator error', async () => {
      const nextRequest = {
        error: new Error('unrelated Next request error'),
        headers: {},
        method: 'GET',
        url: '/api/generator-error',
      }

      class AppRouteRouteModule extends RouteModule {
        definition = { pathname: '/api/generator-error' }

        handle () {
          return Promise.resolve({ status: 200 })
        }

        /** @param {{responseGenerator: () => Promise<unknown>}} options */
        async handleResponse ({ responseGenerator }) {
          assert.throws(responseGenerator, /synchronous generator error/)
          const response = await this.handle(nextRequest, {})
          return { value: { status: response.status } }
        }
      }
      applyCompiledRuntimeHook('app-route', { AppRouteRouteModule })

      const request = { headers: {}, method: 'GET', url: '/api/generator-error' }
      const response = new http.ServerResponse(request)
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assert.strictEqual(span.error, 0)
      })
      const routeModule = new AppRouteRouteModule()
      await routeModule.prepare(request, response, {})
      await routeModule.handleResponse({
        req: request,
        responseGenerator: () => { throw new Error('synchronous generator error') },
      })
      response.emit('finish')
      await trace
    })

    it('bypasses the shared lifecycle when prepare was not called', async () => {
      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/without-prepare' }
      }

      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      let starts = 0
      const onStart = () => starts++
      dc.channel('apm:next:request:start').subscribe(onStart)
      const result = await new AppPageRouteModule().handleResponse({
        req: { headers: {}, method: 'GET', url: '/without-prepare' },
        responseGenerator: () => Promise.resolve('response'),
      })
      dc.channel('apm:next:request:start').unsubscribe(onStart)

      assert.strictEqual(result, 'response')
      assert.strictEqual(starts, 0)
    })

    const cachedRuntimeCases = [
      {
        exportName: 'AppRouteRouteModule',
        label: 'App Route',
        method: 'handle',
        pathname: '/api/cached',
        runtime: 'app-route',
      },
      {
        exportName: 'AppPageRouteModule',
        label: 'App Page',
        method: 'render',
        pathname: '/cached',
        runtime: 'app-page',
      },
    ]

    for (const { exportName, label, method, pathname, runtime } of cachedRuntimeCases) {
      it(`traces a cached ${label} response`, async () => {
        class CompiledRouteModule extends RouteModule {
          handleResponse () {
            return Promise.resolve({
              isMiss: false,
              isStale: false,
              value: { status: 202 },
            })
          }

          [method] () {
            assert.fail('a cache hit should not invoke the response generator')
          }

          definition = { pathname }
        }

        applyCompiledRuntimeHook(runtime, { [exportName]: CompiledRouteModule })

        const request = { headers: {}, method: 'GET', url: pathname }
        const response = new http.ServerResponse(request)
        const routeModule = new CompiledRouteModule()
        const parentResource = `cache-hit-${runtime}`
        /** @param {import('../../dd-trace/src/opentracing/span')[][]} traces */
        function assertNextRequestTrace (traces) {
          let httpParentSpan
          let nextRequestSpan
          let nextRequestSpanCount = 0

          for (const span of traces[0]) {
            if (span.name === parentResource) httpParentSpan = span
            if (span.name === 'next.request') {
              nextRequestSpan = span
              nextRequestSpanCount++
            }
          }

          assert.strictEqual(httpParentSpan.resource, `GET ${pathname}`)
          assert.strictEqual(httpParentSpan.meta['http.route'], pathname)
          assert.strictEqual(nextRequestSpanCount, 1)
          assert.strictEqual(nextRequestSpan.resource, `GET ${pathname}`)
          assert.strictEqual(nextRequestSpan.meta['http.status_code'], '202')
        }
        const tracePromise = agent.assertSomeTraces(assertNextRequestTrace, {
          rejectFirst: true,
          spanResourceMatch: new RegExp(pathname),
        })

        await Promise.all([
          tracer.trace(parentResource, { integrationName: 'http' }, async () => {
            await routeModule.prepare(request, response, {})
            const result = await routeModule.handleResponse({
              req: request,
              responseGenerator: () => assert.fail('a cache hit should not invoke the response generator'),
            })
            response.emit('finish')
            return result
          }),
          tracePromise,
        ])
      })

      it(`does not create a request span for stale ${label} background revalidation`, async () => {
        let responseGenerator
        const backgroundResource = `background-work-${runtime}`

        class CompiledRouteModule extends RouteModule {
          /** @param {{responseGenerator: () => Promise<unknown>}} options */
          handleResponse (options) {
            responseGenerator = options.responseGenerator
            return Promise.resolve({ isMiss: false, isStale: true })
          }

          [method] () {
            tracer.trace(backgroundResource, () => {})
            return Promise.reject(new Error(`stale ${label} revalidation error`))
          }

          onRequestError () {
            return Promise.resolve()
          }

          definition = { pathname }
        }

        applyCompiledRuntimeHook(runtime, { [exportName]: CompiledRouteModule })

        const nodeRequest = { headers: {}, method: 'GET', url: pathname }
        const request = runtime === 'app-page' ? { ...nodeRequest, originalRequest: nodeRequest } : nodeRequest
        const response = new http.ServerResponse(nodeRequest)
        const routeModule = new CompiledRouteModule()
        const foregroundTrace = runtime === 'app-page'
          ? agent.assertSomeTraces(traces => {
            const [span] = traces[0]
            assert.strictEqual(span.error, 0)
            assert.strictEqual(span.meta['error.message'], undefined)
          }, { spanResourceMatch: new RegExp(pathname) })
          : undefined
        await routeModule.prepare(request, response, {})
        await routeModule.handleResponse({
          req: request,
          responseGenerator: async () => {
            try {
              return runtime === 'app-route'
                ? await routeModule[method]({ headers: {}, method: 'GET' }, {})
                : await routeModule[method](request, response, { page: pathname })
            } catch (error) {
              await routeModule.onRequestError(request, error)
              throw error
            }
          },
        })
        assert.strictEqual(typeof responseGenerator, 'function')

        /** @param {import('../../dd-trace/src/opentracing/span')[][]} traces */
        function assertNoNextRequestTrace (traces) {
          let nextRequestSpanCount = 0
          for (const span of traces[0]) {
            if (span.name === 'next.request') nextRequestSpanCount++
          }
          assert.strictEqual(nextRequestSpanCount, 0)
        }

        /** @param {import('../../dd-trace/src/opentracing/span')[][]} traces */
        function assertBackgroundTrace (traces) {
          const span = traces[0].find(span => span.resource === backgroundResource)
          assert.ok(span)
          assert.strictEqual(span.parent_id, 0n)
        }

        const parentResource = `stale-revalidation-${runtime}`
        const tracePromise = agent.assertSomeTraces(assertNoNextRequestTrace, {
          rejectFirst: true,
          spanResourceMatch: new RegExp(parentResource),
        })
        const backgroundTrace = agent.assertSomeTraces(assertBackgroundTrace, {
          spanResourceMatch: new RegExp(backgroundResource),
        })
        const revalidate = () => assert.rejects(
          () => responseGenerator({ hasResolved: true }),
          new RegExp(`stale ${label} revalidation error`)
        )

        await Promise.all([
          tracer.trace(parentResource, revalidate),
          tracePromise,
          backgroundTrace,
        ])
        response.emit('finish')
        if (runtime === 'app-page') {
          await foregroundTrace
        }
      })
    }

    for (const { foregroundAfterRevalidation, label, reuseError } of [
      { foregroundAfterRevalidation: false, label: 'while stale revalidation is pending', reuseError: false },
      { foregroundAfterRevalidation: true, label: 'after stale revalidation reports the same error', reuseError: true },
    ]) {
      it(`records a foreground App Page error ${label}`, async () => {
        let responseGenerator
        let continueRevalidation
        let reportForegroundError
        let foregroundErrorReported
        const foregroundError = new Error('foreground postponed render error')
        const backgroundError = reuseError ? foregroundError : new Error('stale revalidation error')
        const foregroundErrorTrigger = new Promise(resolve => { reportForegroundError = resolve })
        const revalidationContinuation = new Promise(resolve => { continueRevalidation = resolve })

        class AppPageRouteModule extends RouteModule {
          definition = { pathname: '/interleaved-error' }

          /** @param {{responseGenerator: () => Promise<unknown>}} options */
          handleResponse (options) {
            responseGenerator = options.responseGenerator
            foregroundErrorReported = (async () => {
              await foregroundErrorTrigger
              await this.onRequestError(options.req, foregroundError)
            })()
            return Promise.resolve({ isMiss: false, isStale: true })
          }

          onRequestError () {
            return Promise.resolve()
          }
        }
        applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

        const nodeRequest = { headers: {}, method: 'GET', url: '/interleaved-error' }
        const request = { ...nodeRequest, originalRequest: nodeRequest }
        const response = new http.ServerResponse(nodeRequest)
        const routeModule = new AppPageRouteModule()
        const trace = agent.assertSomeTraces(traces => {
          const [span] = traces[0]
          assert.strictEqual(span.error, 1)
          assert.strictEqual(span.meta['error.message'], foregroundError.message)
        })

        await routeModule.prepare(request, response, {})
        await routeModule.handleResponse({
          req: request,
          responseGenerator: async () => {
            await revalidationContinuation
            await routeModule.onRequestError(request, backgroundError)
            throw backgroundError
          },
        })

        const revalidation = responseGenerator({ hasResolved: true })
        if (!foregroundAfterRevalidation) {
          reportForegroundError()
          await foregroundErrorReported
        }
        continueRevalidation()
        await assert.rejects(revalidation, backgroundError)
        if (foregroundAfterRevalidation) {
          reportForegroundError()
          await foregroundErrorReported
        }
        response.emit('finish')
        await trace
      })
    }

    it('does not attach nested fallback revalidation errors to the foreground App Page span', async () => {
      let backgroundRevalidation
      let continueRevalidation
      const backgroundError = new Error('nested fallback revalidation error')
      const revalidationContinuation = new Promise(resolve => { continueRevalidation = resolve })

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/nested-fallback' }

        /**
         * @param {object} options
         * @param {boolean} [options.isFallback]
         * @param {(context?: {hasResolved?: boolean}) => Promise<unknown>} options.responseGenerator
         */
        handleResponse (options) {
          if (options.isFallback) {
            backgroundRevalidation = options.responseGenerator({ hasResolved: true })
            return Promise.resolve({ isMiss: false, isStale: true })
          }

          return options.responseGenerator()
        }

        onRequestError () {
          return Promise.resolve()
        }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/nested-fallback' }
      const response = new http.ServerResponse(request)
      const routeModule = new AppPageRouteModule()
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assert.strictEqual(span.error, 0)
        assert.strictEqual(span.meta['error.message'], undefined)
      }, { spanResourceMatch: /nested-fallback/ })

      await routeModule.prepare(request, response, {})
      await routeModule.handleResponse({
        req: request,
        responseGenerator: async () => {
          await routeModule.handleResponse({
            isFallback: true,
            req: request,
            responseGenerator: async () => {
              await revalidationContinuation
              await routeModule.onRequestError(request, backgroundError)
              throw backgroundError
            },
          })
          return { value: { status: 200 } }
        },
      })

      const revalidation = assert.rejects(backgroundRevalidation, backgroundError)
      continueRevalidation()
      await revalidation
      response.emit('finish')
      await trace
    })

    it('retains deferred App Page handler error details after onRequestError reports the same error', async () => {
      const handlerError = new Error('deferred App Page handler error')

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/deferred-handler-error' }

        handleResponse () {
          return Promise.reject(handlerError)
        }

        onRequestError () {
          return Promise.resolve()
        }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/deferred-handler-error' }
      const response = new http.ServerResponse(request)
      const routeModule = new AppPageRouteModule()
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          error: 1,
          meta: {
            'error.message': handlerError.message,
            'error.type': 'Error',
          },
        })
      }, { spanResourceMatch: /deferred-handler-error/ })

      await routeModule.prepare(request, response, {})
      await assert.rejects(routeModule.handleResponse({
        req: request,
        responseGenerator: () => assert.fail('a handler error should not invoke the response generator'),
      }), handlerError)
      await routeModule.onRequestError(request, handlerError)
      response.emit('finish')
      await trace
    })

    it('does not record NoFallbackError when the App Page router handles it as a 404', async () => {
      class NoFallbackError extends Error {}
      applyNoFallbackErrorHook({ NoFallbackError })
      const noFallbackError = new NoFallbackError()

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/without-fallback' }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/without-fallback' }
      const response = new http.ServerResponse(request)
      const routeModule = new AppPageRouteModule()
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          error: 0,
          meta: {
            'http.status_code': '404',
          },
        })
        assert.strictEqual(span.meta['error.message'], undefined)
      }, { spanResourceMatch: /without-fallback/ })

      await routeModule.prepare(request, response, {})
      await assert.rejects(routeModule.handleResponse({
        req: request,
        responseGenerator: () => Promise.reject(noFallbackError),
      }), noFallbackError)
      response.statusCode = 404
      response.emit('finish')
      await trace
    })

    for (const { cacheStatus, label, responseStatus } of [
      { cacheStatus: 307, label: 'RSC redirect', responseStatus: 200 },
      { cacheStatus: 200, label: 'segment-prefetch miss', responseStatus: 204 },
    ]) {
      it(`records the final App Page status for a cached ${label}`, async () => {
        class AppPageRouteModule extends RouteModule {
          definition = { pathname: '/cached-status' }

          handleResponse () {
            return Promise.resolve({ value: { status: cacheStatus } })
          }
        }
        applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

        const request = { headers: {}, method: 'GET', url: '/cached-status' }
        const response = new http.ServerResponse(request)
        const routeModule = new AppPageRouteModule()
        const trace = agent.assertSomeTraces(traces => {
          const [span] = traces[0]
          assert.strictEqual(span.meta['http.status_code'], String(responseStatus))
        })

        await routeModule.prepare(request, response, {})
        await routeModule.handleResponse({
          req: request,
          responseGenerator: () => assert.fail('a cache hit should not invoke the response generator'),
        })
        response.statusCode = responseStatus
        response.emit('finish')
        await trace
      })
    }

    it('waits for App Page response handling after the response closes', async () => {
      let finishHandleResponse
      const handleResponseResult = new Promise(resolve => { finishHandleResponse = resolve })

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/closed-response' }

        handleResponse () {
          return handleResponseResult
        }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/closed-response' }
      const response = new http.ServerResponse(request)
      const routeModule = new AppPageRouteModule()
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assert.strictEqual(span.meta['http.status_code'], '503')
      })

      await routeModule.prepare(request, response, {})
      const result = routeModule.handleResponse({
        req: request,
        responseGenerator: () => assert.fail('a cache hit should not invoke the response generator'),
      })
      response.emit('close')
      finishHandleResponse({ value: { status: 503 } })
      await result
      await trace
    })

    it('records App Page handler errors after the response closes', async () => {
      let finishHandleResponse
      const handlerError = new Error('closed response handler error')
      const handleResponseResult = new Promise(resolve => { finishHandleResponse = resolve })

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/closed-response-error' }

        async handleResponse () {
          await handleResponseResult
          throw handlerError
        }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/closed-response-error' }
      const response = new http.ServerResponse(request)
      const routeModule = new AppPageRouteModule()
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          error: 1,
          meta: {
            'error.message': handlerError.message,
            'error.type': 'Error',
          },
        })
        assert.ok(span.meta['error.stack'])
      }, { spanResourceMatch: /closed-response-error/ })

      await routeModule.prepare(request, response, {})
      const result = assert.rejects(routeModule.handleResponse({
        req: request,
        responseGenerator: () => assert.fail('a cache hit should not invoke the response generator'),
      }), handlerError)
      response.emit('close')
      finishHandleResponse()
      await result
      await trace
    })

    it('records Pages API errors and status without an existing request store', async () => {
      class PagesAPIRouteModule {
        definition = { page: '/api/first-entry' }

        render (_req, res, context) {
          res.statusCode = 503
          context.onError(new Error('Pages API first-entry error'))
          return Promise.resolve()
        }
      }
      applyCompiledRuntimeHook('pages-api', { PagesAPIRouteModule })

      const response = { statusCode: 200 }
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          name: 'next.request',
          resource: 'GET /api/first-entry',
          error: 1,
          meta: {
            'http.status_code': '503',
            'error.message': 'Pages API first-entry error',
            'error.type': 'Error',
          },
        })
      })

      assert.strictEqual(storage('legacy').getStore(), undefined)
      await new PagesAPIRouteModule().render({ headers: {}, method: 'GET', url: '/api/first-entry' }, response, {
        page: '/api/first-entry',
      })
      await trace
    })

    it('records App Page streaming errors after cache handling completes', async () => {
      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/first-entry' }

        render () {
          return Promise.resolve({ value: { status: 200 } })
        }

        onRequestError () {
          return Promise.resolve()
        }
      }
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const request = { headers: {}, method: 'GET', url: '/first-entry' }
      const response = new http.ServerResponse(request)
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          name: 'next.request',
          resource: 'GET /first-entry',
          error: 1,
          meta: {
            'http.status_code': '500',
            'error.message': 'App Page first-entry error',
            'error.type': 'Error',
          },
        })
      })

      assert.strictEqual(storage('legacy').getStore(), undefined)
      const routeModule = new AppPageRouteModule()
      await routeModule.prepare(request, response, {})
      let reportStreamingError
      const streamingErrorTrigger = new Promise(resolve => { reportStreamingError = resolve })
      let streamingError
      await routeModule.handleResponse({
        req: request,
        responseGenerator: () => {
          streamingError = streamingErrorTrigger.then(() => {
            return routeModule.onRequestError(request, new Error('App Page first-entry error'))
          })
          return routeModule.render(request, response, { page: '/first-entry' })
        },
      })
      reportStreamingError()
      await streamingError
      response.statusCode = 500
      response.emit('finish')
      await trace
    })

    it('passes final Node responses to hooks without propagating deferred hook errors', async () => {
      const hookResponses = []
      const hookCacheStatuses = []
      /**
       * @param {import('../../dd-trace/src/opentracing/span')} _span
       * @param {import('node:http').IncomingMessage} request
       * @param {import('node:http').ServerResponse} response
       */
      const requestHook = (_span, request, response) => {
        hookResponses.push(response)
        hookCacheStatuses.push(response.getHeader('x-nextjs-cache'))
        response.getHeader('content-type')
        if (request.url === '/app-page-hook-error') throw new Error('request hook error')
      }
      agent.reload('next', { hooks: { request: requestHook } })

      class AppRouteRouteModule extends RouteModule {
        definition = { pathname: '/api/response-hook' }

        handle () {
          return Promise.resolve({ status: 200 })
        }
      }

      class PagesAPIRouteModule {
        definition = { page: '/api/response-hook-sentinel' }

        render () {
          return Promise.resolve()
        }
      }

      class AppPageRouteModule extends RouteModule {
        definition = { pathname: '/app-page-hook-error' }

        handleResponse () {
          return Promise.reject(new Error('App Page handler error'))
        }
      }

      applyCompiledRuntimeHook('app-route', { AppRouteRouteModule })
      applyCompiledRuntimeHook('pages-api', { PagesAPIRouteModule })
      applyCompiledRuntimeHook('app-page', { AppPageRouteModule })

      const routeRequest = { headers: {}, method: 'GET', url: '/api/response-hook' }
      const routeResponse = new http.ServerResponse(routeRequest)
      const routeModule = new AppRouteRouteModule()
      await routeModule.prepare(routeRequest, routeResponse, {})
      await routeModule.handleResponse({
        req: routeRequest,
        responseGenerator: () => routeModule.handle({ headers: {}, method: 'GET' }, {}),
      })
      routeResponse.setHeader('x-nextjs-cache', 'HIT')
      routeResponse.emit('finish')

      const sentinelRequest = { headers: {}, method: 'GET', url: '/api/response-hook-sentinel' }
      const sentinelResponse = new http.ServerResponse(sentinelRequest)
      /** @param {import('../../dd-trace/src/opentracing/span')[][]} traces */
      function assertNextRequestTrace (traces) {
        let nextRequestSpan
        for (const span of traces[0]) {
          if (span.name === 'next.request') {
            nextRequestSpan = span
            break
          }
        }

        assert.ok(nextRequestSpan, 'next.request span should exist after the App Route hook')
      }
      const tracePromise = agent.assertSomeTraces(assertNextRequestTrace, {
        rejectFirst: true,
        spanResourceMatch: /response-hook-sentinel/,
      })

      await Promise.all([
        tracer.trace('response-hook-sentinel', () => {
          return new PagesAPIRouteModule().render(sentinelRequest, sentinelResponse, {
            page: '/api/response-hook-sentinel',
          })
        }),
        tracePromise,
      ])
      assert.deepStrictEqual(hookResponses, [routeResponse, sentinelResponse])
      assert.deepStrictEqual(hookCacheStatuses, ['HIT', undefined])

      const pageRequest = { headers: {}, method: 'GET', url: '/app-page-hook-error' }
      const pageResponse = new http.ServerResponse(pageRequest)
      const pageRouteModule = new AppPageRouteModule()
      await pageRouteModule.prepare(pageRequest, pageResponse, {})
      await assert.rejects(pageRouteModule.handleResponse({
        req: pageRequest,
        responseGenerator: () => assert.fail('a cache hit should not invoke the response generator'),
      }), /App Page handler error/)
      pageResponse.emit('finish')
    })
  })

  describe('with OTel semantics', () => {
    before(async () => {
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      await agent.load(['http', 'next'], [{ client: false }, undefined])
      dc.channel('dd-trace:instrumentation:load').publish({ name: 'next' })
    })

    after(() => {
      delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
      return agent.close()
    })

    for (const [runtime, exportName] of [
      ['app-page', 'AppPageRouteModule'],
      ['pages-api', 'PagesAPIRouteModule'],
    ]) {
      it(`finishes consecutive ${runtime} requests without a Web request`, async () => {
        for (const status of [200, 503]) {
          const pathname = `/node-request-${status}`
          class RouteModule {
            definition = { pathname, page: pathname }

            prepare () {
              return Promise.resolve()
            }

            /** @param {{responseGenerator: () => Promise<object>}} options */
            handleResponse ({ responseGenerator }) {
              return responseGenerator()
            }

            render () {
              return Promise.resolve()
            }
          }
          applyCompiledRuntimeHook(runtime, { [exportName]: RouteModule })

          const request = { headers: { host: 'example.com' }, method: 'GET', url: pathname }
          const response = new http.ServerResponse(request)
          response.statusCode = status
          const trace = agent.assertSomeTraces(traces => {
            const [span] = traces[0]
            assertObjectContains(span, {
              resource: `GET ${pathname}`,
              error: status >= 500 ? 1 : 0,
              meta: {
                'http.request.method': 'GET',
                'url.path': pathname,
                'server.address': 'example.com',
              },
              metrics: {
                'http.response.status_code': status,
              },
            })
            assert.strictEqual(span.meta['error.type'], status >= 500 ? String(status) : undefined)
          })
          const routeModule = new RouteModule()
          async function handleRequest () {
            if (runtime === 'pages-api') {
              await routeModule.render(request, response, { page: pathname })
            } else {
              await routeModule.prepare(request, response, {})
              await routeModule.handleResponse({
                req: request,
                responseGenerator: () => Promise.resolve({ value: { status } }),
              })
            }
            response.emit('finish')
          }
          await Promise.all([trace, handleRequest()])
        }
      })
    }

    it('preserves Node request attributes through the App Route lifecycle', async () => {
      class AppRouteRouteModule {
        definition = { pathname: '/api/web-request' }

        prepare () {
          return Promise.resolve()
        }

        handleResponse ({ responseGenerator }) {
          return responseGenerator()
        }

        handle (_request, _context) {
          return Promise.resolve({ status: 503 })
        }
      }
      applyCompiledRuntimeHook('app-route', { AppRouteRouteModule })

      const request = new Request('http://n/api/web-request?token=secret', {
        headers: { 'user-agent': 'test-agent/1.0' },
        method: 'PROPFIND',
      })
      const trace = agent.assertSomeTraces(traces => {
        const [span] = traces[0]
        assertObjectContains(span, {
          resource: 'HTTP /api/web-request',
          error: 1,
          meta: {
            'error.type': '503',
            'http.request.method': '_OTHER',
            'http.request.method_original': 'PROPFIND',
            'url.path': '/api/web-request',
            'url.scheme': 'https',
            'server.address': 'example.com',
            'user_agent.original': 'test-agent/1.0',
          },
          metrics: {
            'http.response.status_code': 503,
          },
        })
      })
      const nodeRequest = {
        headers: { host: 'example.com', 'user-agent': 'test-agent/1.0' },
        method: 'PROPFIND',
        url: '/api/web-request?token=secret',
        socket: { encrypted: true },
      }
      const nodeResponse = new http.ServerResponse(nodeRequest)
      const routeModule = new AppRouteRouteModule()

      await routeModule.prepare(nodeRequest, nodeResponse, {})
      const result = await routeModule.handleResponse({
        req: nodeRequest,
        responseGenerator: async () => {
          const response = await routeModule.handle(request, {})
          return { response, value: { status: response.status } }
        },
      })
      nodeResponse.emit('finish')
      assert.strictEqual(result.response.status, 503)
      await trace
    })

    for (const { title, customResource, expectedResource } of [
      {
        title: 'preserves a custom HTTP parent resource through the App Route lifecycle',
        customResource: 'custom-http-resource',
        expectedResource: 'custom-http-resource',
      },
      {
        title: 'updates the HTTP parent resource through the App Route lifecycle',
        expectedResource: 'HTTP /api/web-request',
      },
    ]) {
      it(title, async () => {
        class AppRouteRouteModule {
          definition = { pathname: '/api/web-request' }

          prepare () {
            return Promise.resolve()
          }

          handleResponse ({ responseGenerator }) {
            return responseGenerator()
          }

          handle () {
            return Promise.resolve({ status: 201 })
          }
        }
        applyCompiledRuntimeHook('app-route', { AppRouteRouteModule })
        const routeModule = new AppRouteRouteModule()
        const server = http.createServer(async (req, res) => {
          try {
            if (customResource) {
              storage('legacy').getStore().span.setTag('resource.name', customResource)
            }
            const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method })
            await routeModule.prepare(req, res, {})
            const result = await routeModule.handleResponse({
              req,
              responseGenerator: async () => {
                const response = await routeModule.handle(request, {})
                return { value: { status: response.status } }
              },
            })
            res.statusCode = result.value.status
            res.end()
          } catch (error) {
            res.destroy(error)
          }
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const port = server.address().port
        const trace = agent.assertSomeTraces(traces => {
          const spans = traces.find(trace => trace.some(span => span.meta.component === 'next'))
          assert.ok(spans)
          const nextSpan = spans.find(span => span.meta.component === 'next')
          assert.ok(nextSpan)
          const parentSpan = spans.find(span => span.span_id.toString() === nextSpan.parent_id.toString())
          assert.ok(parentSpan)
          assert.strictEqual(parentSpan.resource, expectedResource)
          assert.strictEqual(nextSpan.resource, 'HTTP /api/web-request')
          assertObjectContains(nextSpan.meta, {
            'network.peer.address': '127.0.0.1',
            'server.address': '127.0.0.1',
            'url.path': '/api/web-request',
            'user_agent.original': 'test-agent/1.0',
          })
        })

        try {
          const [response] = await Promise.all([
            httpRequest({
              method: 'PROPFIND',
              url: `http://127.0.0.1:${port}/api/web-request`,
              headers: { 'user-agent': 'test-agent/1.0' },
            }),
            trace,
          ])
          assert.strictEqual(response.status, 201)
        } finally {
          await new Promise(resolve => server.close(resolve))
        }
      })
    }
  })
})
