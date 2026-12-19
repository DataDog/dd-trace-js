'use strict'

const assert = require('node:assert/strict')
const { Agent } = require('node:http')

const { describe, it, afterEach, beforeEach } = require('mocha')

require('../../setup/core')
const agent = require('../agent')
const { assertObjectContains } = require('../../../../../integration-tests/helpers')
const { createInferredProxySpan } = require('../../../src/plugins/util/inferred_proxy')
const httpRequest = require('../../setup/helpers/http-client')
const { USER_KEEP } = require('../../../../../ext/priority')
const PrioritySampler = require('../../../src/priority_sampler')

// Create httpRequest instance with no connection pooling
const httpClient = httpRequest.create({
  httpAgent: new Agent({ keepAlive: false }),
  timeout: 5000,
})

// Configuration for each proxy type
const proxyConfigs = {
  'aws-apigateway': {
    headers: {
      'x-dd-proxy': 'aws-apigateway',
      'x-dd-proxy-request-time-ms': '1729780025473',
      'x-dd-proxy-path': '/test',
      'x-dd-proxy-httpmethod': 'GET',
      'x-dd-proxy-domain-name': 'example.com',
      'x-dd-proxy-stage': 'dev',
    },
    expectedSpanName: 'aws.apigateway',
    expectedService: 'example.com',
    expectedComponent: 'aws-apigateway',
    expectedUrl: 'https://example.com/test',
    expectedStartTime: '1729780025472999936',
  },
  'azure-apim': {
    headers: {
      'x-dd-proxy': 'azure-apim',
      'x-dd-proxy-request-time-ms': '1729780025473',
      'x-dd-proxy-path': '/test',
      'x-dd-proxy-httpmethod': 'GET',
      'x-dd-proxy-domain-name': 'azure-example.com',
      // Add any other Azure-specific headers here
    },
    expectedSpanName: 'azure.apim',
    expectedService: 'azure-example.com',
    expectedComponent: 'azure-apim',
    expectedUrl: 'https://azure-example.com/test',
    expectedStartTime: '1729780025472999936',
  },
  'azure-gw': {
    headers: {
      'x-dd-proxy': 'azure-gw',
      'x-dd-proxy-request-time-ms': '1729780025473',
      'x-dd-proxy-path': '/test',
      'x-dd-proxy-httpmethod': 'GET',
      'x-dd-proxy-domain-name': 'azure-example.com',
      // Add any other Azure-specific headers here
    },
    expectedSpanName: 'azure.app-gateway',
    expectedService: 'azure-example.com',
    expectedComponent: 'azure-gw',
    expectedUrl: 'https://azure-example.com/test',
    expectedStartTime: '1729780025472999936',
  },
  'azure-fd': {
    headers: {
      'x-dd-proxy': 'azure-fd',
      'x-dd-proxy-request-time-ms': '1729780025473',
      'x-dd-proxy-path': '/test',
      'x-dd-proxy-httpmethod': 'GET',
      'x-dd-proxy-domain-name': 'myapp.azure-fd.org',
      // Add any other Azure-specific headers here
    },
    expectedSpanName: 'azure.frontdoor',
    expectedService: 'myapp.azure-fd.org',
    expectedComponent: 'azure-fd',
    expectedUrl: 'https://myapp.azure-fd.org/test',
    expectedStartTime: '1729780025472999936',
  },
}

Object.entries(proxyConfigs).forEach(([proxyType, config]) => {
  describe(`Inferred Proxy Spans - ${proxyType}`, function () {
    let http
    let appListener
    let controller
    let port

    // Timeout errors occurred when trying to use hooks like `before`, so instead we just use this function
    // and call before the test starts
    const loadTest = async function ({ inferredProxyServicesEnabled = true } = {}) {
      const options = {
        inferredProxyServicesEnabled,
        service: 'aws-server',
      }

      await agent.load(
        ['http', 'dns', 'net'],
        [{ client: false }, { enabled: false }, { enabled: false }],
        options
      )

      const tracer = require('../../../../dd-trace').init(options)
      tracer._tracer._config.tracing.DD_TRACE_INFERRED_PROXY_SERVICES_ENABLED = inferredProxyServicesEnabled

      http = require('http')

      const server = new http.Server(async (req, res) => {
        controller && await controller(req, res)
        if (req.url === '/error') {
          res.statusCode = 500
          res.end(JSON.stringify({ message: 'ERROR' }))
        } else {
          res.writeHead(200)
          res.end(JSON.stringify({ message: 'OK' }))
        }
      })

      const connections = new Set()
      server.on('connection', (connection) => {
        connections.add(connection)
        connection.on('close', () => {
          connections.delete(connection)
        })
      })

      return new Promise(/** @type {() => void} */(resolve, reject) => {
        appListener = server.listen(0, '127.0.0.1', () => {
          port = (/** @type {import('net').AddressInfo} */ (server.address())).port
          appListener._connections = connections
          resolve()
        })
      })
    }

    const cleanupTest = async function () {
      controller = null

      if (appListener) {
        // Force close all existing connections
        if (appListener._connections) {
          for (const connection of appListener._connections) {
            connection.destroy()
          }
        }

        await new Promise(/** @type {() => void} */(resolve, reject) => {
          appListener.close((err) => {
            if (err) {
              reject(err)
            } else {
              resolve()
            }
          })
        })
        appListener = null
      }

      await agent.close()
    }

    // Additional test cases for specific scenarios
    const additionalTestCases = {
      'aws-httpapi': {
        headers: {
          'x-dd-proxy': 'aws-httpapi',
          'x-dd-proxy-request-time-ms': '1729780025473',
          'x-dd-proxy-path': '/test',
          'x-dd-proxy-httpmethod': 'GET',
          'x-dd-proxy-domain-name': 'example.com',
          'x-dd-proxy-stage': 'dev',
        },
        expectedSpanName: 'aws.httpapi',
        expectedService: 'example.com',
        expectedResource: 'GET /test',
        expectedUrl: 'https://example.com/test',
        expectedComponent: 'aws-httpapi',
        expectedStartTime: '1729780025472999936',
      },
      'aws-missingtimestamp': {
        headers: {
          'x-dd-proxy': 'aws-httpapi',
          'x-dd-proxy-path': '/test',
          'x-dd-proxy-httpmethod': 'GET',
          'x-dd-proxy-domain-name': 'example.com',
          'x-dd-proxy-stage': 'dev',
        },
        expectedSpanName: 'aws.httpapi',
        expectedService: 'example.com',
        expectedResource: 'GET /test',
        expectedUrl: 'https://example.com/test',
        expectedComponent: 'aws-httpapi',
      },
      'azure-missingtimestamp': {
        headers: {
          'x-dd-proxy': 'azure-gw',
          'x-dd-proxy-path': '/test',
          'x-dd-proxy-httpmethod': 'GET',
          'x-dd-proxy-domain-name': 'example.com',
          'x-dd-proxy-stage': 'dev',
        },
        expectedSpanName: 'azure.app-gateway',
        expectedService: 'example.com',
        expectedResource: 'GET /test',
        expectedUrl: 'https://example.com/test',
        expectedComponent: 'azure-gw',
      },
      'with-route': {
        headers: {
          'x-dd-proxy': 'aws-apigateway',
          'x-dd-proxy-request-time-ms': '1729780025473',
          'x-dd-proxy-path': '/users/123',
          'x-dd-proxy-httpmethod': 'GET',
          'x-dd-proxy-domain-name': 'example.com',
          'x-dd-proxy-stage': 'dev',
          'x-dd-proxy-resource-path': '/users/{id}',
        },
        expectedSpanName: 'aws.apigateway',
        expectedService: 'example.com',
        expectedResource: 'GET /users/{id}',
        expectedUrl: 'https://example.com/users/123',
        expectedComponent: 'aws-apigateway',
        expectedRoute: '/users/{id}',
      },
      'with-optional-tags': {
        headers: {
          'x-dd-proxy': 'aws-apigateway',
          'x-dd-proxy-request-time-ms': '1729780025473',
          'x-dd-proxy-path': '/users/123',
          'x-dd-proxy-httpmethod': 'GET',
          'x-dd-proxy-domain-name': 'example.com',
          'x-dd-proxy-stage': 'prod',
          'x-dd-proxy-resource-path': '/users/{id}',
          'x-dd-proxy-account-id': '123456789012',
          'x-dd-proxy-api-id': 'abc123def4',
          'x-dd-proxy-region': 'us-east-1',
          'x-dd-proxy-user': 'arn:aws:iam::123456789012:user/testuser',
        },
        expectedSpanName: 'aws.apigateway',
        expectedOptionalTags: {
          account_id: '123456789012',
          apiid: 'abc123def4',
          region: 'us-east-1',
          aws_user: 'arn:aws:iam::123456789012:user/testuser',
          dd_resource_key: 'arn:aws:apigateway:us-east-1::/restapis/abc123def4',
        },
      },
    }

    afterEach(async () => {
      await cleanupTest()
    })

    describe('with OTel semantics enabled', () => {
      beforeEach(() => {
        process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      })

      afterEach(() => {
        delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
      })

      it('emits OpenTelemetry attributes on the inferred proxy span', async () => {
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: { ...config.headers, 'x-dd-proxy-httpmethod': 'PROPFIND' },
        })

        await agent.assertSomeTraces(traces => {
          const proxySpan = traces[0][0]

          assert.strictEqual(proxySpan.type, undefined)
          assert.strictEqual(Object.hasOwn(proxySpan.meta, 'operation.name'), false)
          assert.strictEqual(Object.hasOwn(proxySpan.meta, 'span.type'), false)
          assertObjectContains(proxySpan, {
            name: 'HTTP',
            resource: 'HTTP',
            service: 'aws-server',
            meta: {
              'span.kind': 'server',
              'http.request.method': '_OTHER',
              'http.request.method_original': 'PROPFIND',
              'url.path': '/test',
              'url.scheme': 'https',
              'server.address': config.expectedService,
            },
            metrics: {
              'http.response.status_code': 200,
            },
          })
          assert.ok(!Object.hasOwn(proxySpan.meta, 'http.url'))
          assert.ok(!Object.hasOwn(proxySpan.meta, 'http.method'))
          assert.ok(!Object.hasOwn(proxySpan.meta, 'http.status_code'))
        })
      })

      it('sets error.type from a failing proxy response', async () => {
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/error`, {
          headers: config.headers,
          validateStatus: () => true,
        })

        await agent.assertSomeTraces(traces => {
          assertObjectContains(traces[0][0], {
            error: 1,
            meta: { 'error.type': '500' },
            metrics: { 'http.response.status_code': 500 },
          })
        })
      })
    })

    describe('without configuration', () => {
      it('should create a parent span and a child span for a 200', async () => {
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: config.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 2)

          assert.strictEqual(spans[0].name, config.expectedSpanName)
          assert.strictEqual(spans[0].service, config.expectedService)
          assert.strictEqual(spans[0].resource, 'GET /test')
          assert.strictEqual(spans[0].type, 'web')
          assertObjectContains(spans[0], {
            meta: {
              'span.kind': 'server',
              'http.url': config.expectedUrl,
              'http.method': 'GET',
              'http.status_code': '200',
              component: config.expectedComponent,
              '_dd.integration': config.expectedComponent,
            },
            metrics: {
              '_dd.inferred_span': 1,
            },
          })

          assert.strictEqual(spans[0].start.toString(), config.expectedStartTime)

          assert.strictEqual(spans[0].span_id.toString(), spans[1].parent_id.toString())

          assertObjectContains(spans[1], {
            name: 'web.request',
            service: 'aws-server',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })
        })
      })

      it('should fall back to the tracer service when the proxy domain is missing', async () => {
        const headers = { ...config.headers }
        delete headers['x-dd-proxy-domain-name']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, { headers })

        await agent.assertSomeTraces(traces => {
          assert.strictEqual(traces[0][0].service, 'aws-server')
          assert.strictEqual(traces[0][0].meta.service, 'aws-server')
        })
      })

      it('should create a parent span with aws.httpapi for API Gateway v2', async () => {
        const testCase = additionalTestCases['aws-httpapi']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: testCase.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 2)

          assert.strictEqual(spans[0].name, testCase.expectedSpanName)
          assert.strictEqual(spans[0].service, testCase.expectedService)
          assert.strictEqual(spans[0].resource, testCase.expectedResource)
          assert.strictEqual(spans[0].type, 'web')
          assertObjectContains(spans[0], {
            meta: {
              'span.kind': 'server',
              'http.url': testCase.expectedUrl,
              'http.method': 'GET',
              'http.status_code': '200',
              component: testCase.expectedComponent,
              '_dd.integration': testCase.expectedComponent,
            },
            metrics: {
              '_dd.inferred_span': 1,
            },
          })
          assert.strictEqual(spans[0].start.toString(), testCase.expectedStartTime)

          assert.strictEqual(spans[0].span_id.toString(), spans[1].parent_id.toString())

          assertObjectContains(spans[1], {
            name: 'web.request',
            service: 'aws-server',
            type: 'web',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })
        })
      })

      it('should create a timestamp if it is an Azure Application Gateway proxy', async () => {
        const testCase = additionalTestCases['azure-missingtimestamp']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: testCase.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 2)

          assert.strictEqual(spans[0].name, testCase.expectedSpanName)
          assert.strictEqual(spans[0].service, testCase.expectedService)
          assert.strictEqual(spans[0].resource, testCase.expectedResource)
          assert.strictEqual(spans[0].type, 'web')
          assertObjectContains(spans[0], {
            meta: {
              'span.kind': 'server',
              'http.url': testCase.expectedUrl,
              'http.method': 'GET',
              'http.status_code': '200',
              component: testCase.expectedComponent,
              '_dd.integration': testCase.expectedComponent,
            },
            metrics: {
              '_dd.inferred_span': 1,
            },
          })
          assert.match(spans[0].start.toString(), /^\d+$/)
          assert.strictEqual(spans[0].span_id.toString(), spans[1].parent_id.toString())

          assertObjectContains(spans[1], {
            name: 'web.request',
            service: 'aws-server',
            type: 'web',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })
        })
      })
      it('should not create a span if timestamp is missing from headers', async () => {
        const testCase = additionalTestCases['aws-missingtimestamp']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: testCase.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 1)

          assertObjectContains(spans[0], {
            name: 'web.request',
            service: 'aws-server',
            type: 'web',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })
        })
      })
      it('should include http.route when x-dd-proxy-resource-path header is present', async () => {
        const testCase = additionalTestCases['with-route']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: testCase.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 2)

          assert.strictEqual(spans[0].name, testCase.expectedSpanName)
          assert.strictEqual(spans[0].service, testCase.expectedService)
          assert.strictEqual(spans[0].resource, testCase.expectedResource)
          assert.strictEqual(spans[0].type, 'web')
          assertObjectContains(spans[0], {
            meta: {
              'span.kind': 'server',
              'http.url': testCase.expectedUrl,
              'http.method': 'GET',
              'http.route': testCase.expectedRoute,
              'http.status_code': '200',
              component: testCase.expectedComponent,
            },
            metrics: {
              '_dd.inferred_span': 1,
            },
          })
        })
      })

      it('should include optional tags when corresponding headers are present', async () => {
        const testCase = additionalTestCases['with-optional-tags']
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/`, {
          headers: testCase.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 2)
          assert.strictEqual(spans[0].name, testCase.expectedSpanName)

          assertObjectContains(spans[0], {
            meta: testCase.expectedOptionalTags,
          })
        })
      })

      it('should create a parent span and a child span for an error', async () => {
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/error`, {
          headers: config.headers,
          validateStatus: function (status) {
            return status === 500
          },
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]
          assert.strictEqual(spans.length, 2)

          assertObjectContains(spans[0], {
            name: config.expectedSpanName,
            service: config.expectedService,
            resource: 'GET /test',
            type: 'web',
            meta: {
              'span.kind': 'server',
              'http.url': config.expectedUrl,
              'http.method': 'GET',
              'http.status_code': '500',
              component: config.expectedComponent,
            },
          })

          assert.strictEqual(spans[0].error, 1)
          assert.strictEqual(spans[0].start.toString(), config.expectedStartTime)
          assert.strictEqual(spans[0].span_id.toString(), spans[1].parent_id.toString())

          assertObjectContains(spans[1], {
            name: 'web.request',
            service: 'aws-server',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/error`,
              'http.method': 'GET',
              'http.status_code': '500',
            },
          })

          assert.strictEqual(spans[1].error, 1)
        })
      })

      it('should not create a proxy span if all necessary headers are missing', async () => {
        await loadTest({})

        await httpClient.get(`http://127.0.0.1:${port}/no-proxy-headers`, {
          headers: {},
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]
          assert.strictEqual(spans.length, 1)

          assertObjectContains(spans[0], {
            name: 'web.request',
            service: 'aws-server',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/no-proxy-headers`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })

          assert.strictEqual(spans[0].error, 0)
        })
      })

      it('should not create a proxy span if missing the proxy system header', async () => {
        await loadTest({})

        // remove x-dd-proxy from headers
        const { 'x-dd-proxy': _, ...newHeaders } = config.headers

        await httpClient.get(`http://127.0.0.1:${port}/a-few-proxy-headers`, {
          headers: newHeaders,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]
          assert.strictEqual(spans.length, 1)

          assertObjectContains(spans[0], {
            name: 'web.request',
            service: 'aws-server',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/a-few-proxy-headers`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })

          assert.strictEqual(spans[0].error, 0)
        })
      })
    })

    describe('with configuration', function () {
      it('should not create a span when configured to be off', async () => {
        await loadTest({ inferredProxyServicesEnabled: false })

        await httpClient.get(`http://127.0.0.1:${port}/configured-off`, {
          headers: config.headers,
        })

        await agent.assertSomeTraces(traces => {
          const spans = traces[0]

          assert.strictEqual(spans.length, 1)

          assertObjectContains(spans[0], {
            name: 'web.request',
            service: 'aws-server',
            resource: 'GET',
            meta: {
              component: 'http',
              'span.kind': 'server',
              'http.url': `http://127.0.0.1:${port}/configured-off`,
              'http.method': 'GET',
              'http.status_code': '200',
            },
          })
        })
      })
    })
  })
})

describe('Inferred Proxy Spans - various edge case tests', function () {
  it('does not create an inferred span when headers are absent', () => {
    assert.strictEqual(createInferredProxySpan(undefined), null)
  })

  let http
  let appListener
  let port

  const loadTest = async function ({ inferredProxyServicesEnabled = true } = {}) {
    const options = {
      inferredProxyServicesEnabled,
      service: 'aws-server',
    }

    await agent.load(
      ['http', 'dns', 'net'],
      [{ client: false }, { enabled: false }, { enabled: false }],
      options
    )

    const tracer = require('../../../../dd-trace').init(options)
    tracer._tracer._config.tracing.DD_TRACE_INFERRED_PROXY_SERVICES_ENABLED = inferredProxyServicesEnabled

    http = require('http')

    const server = new http.Server(async (req, res) => {
      res.writeHead(200)
      res.end(JSON.stringify({ message: 'OK' }))
    })

    const connections = new Set()
    server.on('connection', (connection) => {
      connections.add(connection)
      connection.on('close', () => {
        connections.delete(connection)
      })
    })

    return new Promise(/** @type {() => void} */(resolve, reject) => {
      appListener = server.listen(0, '127.0.0.1', () => {
        port = (/** @type {import('net').AddressInfo} */ (server.address())).port
        appListener._connections = connections
        resolve()
      })
    })
  }

  const cleanupTest = async function () {
    if (appListener) {
      if (appListener._connections) {
        for (const connection of appListener._connections) {
          connection.destroy()
        }
      }

      await new Promise(/** @type {() => void} */(resolve, reject) => {
        appListener.close((err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })
      appListener = null
    }

    await agent.close()
  }

  afterEach(async () => {
    await cleanupTest()
  })

  it('should not create a proxy span if the timestamp header is present but empty', async () => {
    await loadTest({})

    await httpClient.get(`http://127.0.0.1:${port}/`, {
      headers: {
        'x-dd-proxy': 'aws-apigateway',
        'x-dd-proxy-request-time-ms': '',
        'x-dd-proxy-path': '/test',
        'x-dd-proxy-httpmethod': 'GET',
        'x-dd-proxy-domain-name': 'example.com',
        'x-dd-proxy-stage': 'dev',
      },
    })

    await agent.assertSomeTraces(traces => {
      const spans = traces[0]

      assert.strictEqual(spans.length, 1)

      assertObjectContains(spans[0], {
        name: 'web.request',
        service: 'aws-server',
        type: 'web',
        resource: 'GET',
        meta: {
          component: 'http',
          'span.kind': 'server',
          'http.url': `http://127.0.0.1:${port}/`,
          'http.method': 'GET',
          'http.status_code': '200',
        },
      })
    })
  })

  it('should not create a proxy span if the proxy system header is not present in the supported list', async () => {
    await loadTest({})

    await httpClient.get(`http://127.0.0.1:${port}/`, {
      headers: {
        'x-dd-proxy': 'dummy-proxy',
        'x-dd-proxy-request-time-ms': '',
        'x-dd-proxy-path': '/test',
        'x-dd-proxy-httpmethod': 'GET',
        'x-dd-proxy-domain-name': 'example.com',
        'x-dd-proxy-stage': 'dev',
      },
    })

    await agent.assertSomeTraces(traces => {
      const spans = traces[0]

      assert.strictEqual(spans.length, 1)

      assertObjectContains(spans[0], {
        name: 'web.request',
        service: 'aws-server',
        type: 'web',
        resource: 'GET',
        meta: {
          component: 'http',
          'span.kind': 'server',
          'http.url': `http://127.0.0.1:${port}/`,
          'http.method': 'GET',
          'http.status_code': '200',
        },
      })
    })
  })

  it('should not create a proxy span if the proxy system header is present but empty', async () => {
    await loadTest({})

    await httpClient.get(`http://127.0.0.1:${port}/`, {
      headers: {
        'x-dd-proxy': '',
        'x-dd-proxy-request-time-ms': '',
        'x-dd-proxy-path': '/test',
        'x-dd-proxy-httpmethod': 'GET',
        'x-dd-proxy-domain-name': 'example.com',
        'x-dd-proxy-stage': 'dev',
      },
    })

    await agent.assertSomeTraces(traces => {
      const spans = traces[0]

      assert.strictEqual(spans.length, 1)

      assertObjectContains(spans[0], {
        name: 'web.request',
        service: 'aws-server',
        type: 'web',
        resource: 'GET',
        meta: {
          component: 'http',
          'span.kind': 'server',
          'http.url': `http://127.0.0.1:${port}/`,
          'http.method': 'GET',
          'http.status_code': '200',
        },
      })
    })
  })

  it('should prepend a forward-slash to path if one is not provided.', async () => {
    await loadTest({})

    await httpClient.get(`http://127.0.0.1:${port}/`, {
      headers: {
        'x-dd-proxy': 'azure-gw',
        'x-dd-proxy-request-time-ms': '',
        'x-dd-proxy-path': 'test',
        'x-dd-proxy-httpmethod': 'GET',
        'x-dd-proxy-domain-name': 'example.com',
        'x-dd-proxy-stage': 'dev',
      },
    })

    await agent.assertSomeTraces(traces => {
      const spans = traces[0]

      assert.strictEqual(spans.length, 2)

      assertObjectContains(spans[0], {
        name: 'azure.app-gateway',
        service: 'example.com',
        resource: 'GET /test',
        meta: {
          'http.url': 'https://example.com/test',
        },
      })

      assertObjectContains(spans[1], {
        name: 'web.request',
      })
    })
  })
})

describe('Inferred Proxy Spans - OTel attributes at span start', () => {
  let tracer
  let web
  let config
  let req
  let res

  beforeEach(() => {
    tracer = require('../../../../dd-trace').init({ plugins: false })._tracer
    tracer._config.tracing.DD_TRACE_INFERRED_PROXY_SERVICES_ENABLED = true
    web = require('../../../src/plugins/util/web')
    config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true, clientIpEnabled: true })
    req = {
      method: 'GET',
      url: '/test',
      headers: {
        host: 'localhost',
        'x-forwarded-for': '8.8.8.8',
        'x-dd-proxy': 'aws-apigateway',
        'x-dd-proxy-request-time-ms': '1729780025473',
        'x-dd-proxy-path': '/test',
        'x-dd-proxy-httpmethod': 'POST',
        'x-dd-proxy-domain-name': 'example.com',
        'x-dd-proxy-stage': 'dev',
      },
    }
    res = {
      statusCode: 200,
      end () {},
      getHeader () {},
      setHeader () {},
      writeHead () {},
    }
  })

  it('records the OTel attributes on the inferred span at creation and not the Datadog ones', () => {
    web.startSpan(tracer, config, req, res, 'test.request')
    const tags = web.getContext(req).inferredProxySpan.context().getTags()

    assertObjectContains(tags, {
      'span.kind': 'server',
      'http.request.method': 'POST',
      'url.scheme': 'https',
      'server.address': 'example.com',
      'server.port': 443,
      'url.path': '/test',
    })
    for (const key of ['http.method', 'http.url', 'http.client_ip', 'http.status_code']) {
      assert.ok(!Object.hasOwn(tags, key), `${key} must not be recorded in OTel mode`)
    }
  })

  it('records the root path when the proxy request has no path header', () => {
    delete req.headers['x-dd-proxy-path']
    web.startSpan(tracer, config, req, res, 'test.request')
    const tags = web.getContext(req).inferredProxySpan.context().getTags()

    assertObjectContains(tags, { 'http.request.method': 'POST', 'url.path': '/', 'server.address': 'example.com' })
  })

  it('records client.address and http.response.status_code on the inferred span', () => {
    web.startSpan(tracer, config, req, res, 'test.request')
    const context = web.getContext(req)
    const tags = context.inferredProxySpan.context().getTags()
    assert.strictEqual(tags['client.address'], '8.8.8.8')

    web.finishAll(context)

    assert.strictEqual(tags['http.response.status_code'], 200)
    assert.ok(!Object.hasOwn(tags, 'http.client_ip'))
    assert.ok(!Object.hasOwn(tags, 'http.status_code'))
  })

  it('matches a sampling rule on http.request.method when the inferred span is the root', () => {
    const span = web.startSpan(tracer, config, req, res, 'test.request')
    const sampler = new PrioritySampler('test', {
      DD_TRACE_SAMPLE_RATE: 0,
      DD_TRACE_SAMPLING_RULES: [{ sampleRate: 1, tags: { 'http.request.method': 'POST' } }],
    })

    sampler.sample(span.context())

    assert.strictEqual(span.context()._trace.started[0], web.getContext(req).inferredProxySpan)
    assert.strictEqual(span.context()._sampling.priority, USER_KEEP)
  })
})
