'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')
const priority = require('../../../../../ext/priority')
const tagsExt = require('../../../../../ext/tags')
const {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
} = require('../../../src/plugins/util/http-otel-semantics')
const PrioritySampler = require('../../../src/priority_sampler')

const ERROR = tagsExt.ERROR
const HTTP_CLIENT_IP = tagsExt.HTTP_CLIENT_IP
const HTTP_ENDPOINT = tagsExt.HTTP_ENDPOINT
const HTTP_REQUEST_HEADERS = tagsExt.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tagsExt.HTTP_RESPONSE_HEADERS
const HTTP_ROUTE = tagsExt.HTTP_ROUTE
const RESOURCE_NAME = tagsExt.RESOURCE_NAME
const USER_KEEP = priority.USER_KEEP

describe('plugins/util/web', () => {
  let web
  let tracer
  let span
  let req
  let res
  let end
  let config
  let tags

  beforeEach(() => {
    req = {
      method: 'GET',
      headers: {
        host: 'localhost',
        date: 'now',
      },
    }
    end = sinon.stub()
    res = {
      statusCode: 200,
      end,
      getHeader: sinon.stub(),
      setHeader: sinon.spy(),
      writeHead: () => {},
    }
    res.getHeader.withArgs('server').returns('test')
    config = { hooks: {} }

    tracer = require('../../..').init({ plugins: false })
    web = require('../../../src/plugins/util/web')
    config = web.normalizeConfig(config)
  })

  describe('normalizeConfig', () => {
    it('should set the correct defaults', () => {
      const config = web.normalizeConfig({})

      assert.ok(Object.hasOwn(config, 'headers'))
      assert.ok(Array.isArray(config.headers))
      assert.ok(Object.hasOwn(config, 'validateStatus'))
      assert.strictEqual(typeof config.validateStatus, 'function')
      assert.strictEqual(config.validateStatus(200), true)
      assert.strictEqual(config.validateStatus(499), true)
      assert.strictEqual(config.validateStatus(500), false)
      assert.strictEqual(config.validateStatus(599), false)
      assert.ok(Object.hasOwn(config, 'hooks'))
      assert.ok(typeof config.hooks === 'object' && config.hooks !== null)
      assert.ok(Object.hasOwn(config.hooks, 'request'))
      assert.strictEqual(typeof config.hooks.request, 'function')
      assert.strictEqual(config.queryStringObfuscation, true)
    })

    it('should use the shared config if set', () => {
      const config = web.normalizeConfig({
        headers: ['test'],
        DD_TRACE_HTTP_SERVER_ERROR_STATUSES: '200',
        validateStatus: code => code === 200,
        hooks: {
          request: () => 'test',
        },
      })

      assert.deepStrictEqual(config.headers, [['test', undefined]])
      assert.strictEqual(config.validateStatus(200), true)
      assert.ok(Object.hasOwn(config, 'hooks'))
      assert.strictEqual(config.hooks.request(), 'test')
    })

    it('should mark configured HTTP server status codes as errors', () => {
      const config = web.normalizeConfig({
        DD_TRACE_HTTP_SERVER_ERROR_STATUSES: ' 200 - 201, 202, 250-249 ',
      })

      assert.strictEqual(config.validateStatus(199), true)
      assert.strictEqual(config.validateStatus(200), false)
      assert.strictEqual(config.validateStatus(201), false)
      assert.strictEqual(config.validateStatus(202), false)
      assert.strictEqual(config.validateStatus(203), true)
      assert.strictEqual(config.validateStatus(248), true)
      assert.strictEqual(config.validateStatus(249), false)
      assert.strictEqual(config.validateStatus(250), false)
      assert.strictEqual(config.validateStatus(251), true)
      assert.strictEqual(config.validateStatus(500), true)
    })

    it('should combine overlapping HTTP server status code ranges', () => {
      const config = web.normalizeConfig({
        DD_TRACE_HTTP_SERVER_ERROR_STATUSES: '250-300,420,240-260',
      })

      assert.strictEqual(config.validateStatus(239), true)
      assert.strictEqual(config.validateStatus(240), false)
      assert.strictEqual(config.validateStatus(255), false)
    })

    it('should only configure valid HTTP status codes', () => {
      const config = web.normalizeConfig({ DD_TRACE_HTTP_SERVER_ERROR_STATUSES: '100,599' })

      assert.strictEqual(config.validateStatus(100), false)
      assert.strictEqual(config.validateStatus(599), false)
    })

    for (const value of ['500-599', ' 500 - 599 ']) {
      it(`should apply the explicit default-shaped range ${JSON.stringify(value)}`, () => {
        const config = web.normalizeConfig({ DD_TRACE_HTTP_SERVER_ERROR_STATUSES: value })

        assert.strictEqual(config.validateStatus(499), true)
        assert.strictEqual(config.validateStatus(500), false)
        assert.strictEqual(config.validateStatus(599), false)
        assert.strictEqual(config.validateStatus(600), true)
      })
    }

    for (const value of ['', '99', '600', '99-100', '599-600', '600-599', '200,,202', '200-']) {
      it(`should use the default HTTP server error statuses for ${JSON.stringify(value)}`, () => {
        const config = web.normalizeConfig({ DD_TRACE_HTTP_SERVER_ERROR_STATUSES: value })

        assert.strictEqual(config.validateStatus(499), true)
        assert.strictEqual(config.validateStatus(500), false)
        assert.strictEqual(config.validateStatus(599), false)
      })
    }

    it('should use the default HTTP server error statuses for a non-string value', () => {
      const config = web.normalizeConfig({ DD_TRACE_HTTP_SERVER_ERROR_STATUSES: 200 })

      assert.strictEqual(config.validateStatus(499), true)
      assert.strictEqual(config.validateStatus(500), false)
    })

    it('should apply configured HTTP server error statuses when validateStatus is invalid', () => {
      const config = web.normalizeConfig({
        DD_TRACE_HTTP_SERVER_ERROR_STATUSES: '200',
        validateStatus: true,
      })

      assert.strictEqual(config.validateStatus(200), false)
      assert.strictEqual(config.validateStatus(500), true)
    })

    describe('queryStringObfuscation', () => {
      it('should keep booleans as is', () => {
        const config = web.normalizeConfig({
          queryStringObfuscation: false,
        })

        assert.strictEqual(config.queryStringObfuscation, false)
      })

      it('should change to false when passed empty string', () => {
        const config = web.normalizeConfig({
          queryStringObfuscation: '',
        })

        assert.strictEqual(config.queryStringObfuscation, false)
      })

      it('should change to true when passed ".*"', () => {
        const config = web.normalizeConfig({
          queryStringObfuscation: '.*',
        })

        assert.strictEqual(config.queryStringObfuscation, true)
      })

      it('should convert to regex when passed valid string', () => {
        const config = web.normalizeConfig({
          queryStringObfuscation: 'a*',
        })

        assert.ok('queryStringObfuscation' in config)
        assert.deepStrictEqual(config.queryStringObfuscation, /a*/gi)
      })

      it('should default to true when passed a bad regex', () => {
        const config = web.normalizeConfig({
          queryStringObfuscation: '(?)',
        })

        assert.strictEqual(config.queryStringObfuscation, true)
      })
    })

    describe('clientIpEnabled', () => {
      it('leaves extractIp undefined when clientIpEnabled is not set', () => {
        const config = web.normalizeConfig({})

        assert.strictEqual(config.extractIp, undefined)
      })

      it('resolves extractIp to the ip_extractor implementation when clientIpEnabled is true', () => {
        const config = web.normalizeConfig({ clientIpEnabled: true })
        const { extractIp } = require('../../../src/plugins/util/ip_extractor')

        assert.strictEqual(config.extractIp, extractIp)
      })
    })
  })

  describe('startSpan client IP extraction', () => {
    it('tags the span with the extracted client IP when clientIpEnabled is set', () => {
      const config = web.normalizeConfig({ clientIpEnabled: true })
      req.headers['x-forwarded-for'] = '8.8.8.8'

      const span = web.startSpan(tracer, config, req, res, 'test.request')

      assert.strictEqual(span.context().getTag(HTTP_CLIENT_IP), '8.8.8.8')
    })

    describe('with OTel semantics', () => {
      let otelConfig

      beforeEach(() => {
        otelConfig = web.normalizeConfig({ clientIpEnabled: true, DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
        req.headers['x-forwarded-for'] = '8.8.8.8'
      })

      it('records client.address and not http.client_ip', () => {
        const span = web.startSpan(tracer, otelConfig, req, res, 'test.request')

        assert.strictEqual(span.context().getTag('client.address'), '8.8.8.8')
        assert.strictEqual(span.context().hasTag(HTTP_CLIENT_IP), false)
      })

      it('sets client.address once when AppSec has already set it', () => {
        const root = tracer.startSpan('test.request', { tags: { 'client.address': '1.1.1.1' } })
        const setTag = sinon.spy(root, 'setTag')
        web.patch(req)
        const context = web.getContext(req)
        Object.assign(context, { span: root, req, res, config: otelConfig })

        web.finishAll(context)

        assert.strictEqual(root.context().getTag('client.address'), '1.1.1.1')
        assert.strictEqual(root.context().hasTag(HTTP_CLIENT_IP), false)
        sinon.assert.neverCalledWith(setTag, 'client.address')
      })

      it('leaves an AppSec http.client_ip untouched', () => {
        const root = tracer.startSpan('test.request', { tags: { [HTTP_CLIENT_IP]: '1.1.1.1' } })
        web.patch(req)
        const context = web.getContext(req)
        Object.assign(context, { span: root, req, res, config: otelConfig })

        web.finishAll(context)

        assert.strictEqual(root.context().hasTag('client.address'), false)
      })
    })

    it('leaves the client IP tag unset when clientIpEnabled is not set', () => {
      const config = web.normalizeConfig({})
      req.headers['x-forwarded-for'] = '8.8.8.8'

      const span = web.startSpan(tracer, config, req, res, 'test.request')

      assert.strictEqual(span.context().hasTag(HTTP_CLIENT_IP), false)
    })

    // Regression for the per-plugin scoping fix: a later normalizeConfig call
    // for a different plugin must not disable IP extraction on the earlier
    // plugin's config. Used to fail because extractIp lived on the module.
    it('keeps extraction enabled on the first config after a second plugin normalizes without clientIpEnabled',
      () => {
        const enabledConfig = web.normalizeConfig({ clientIpEnabled: true })
        web.normalizeConfig({})
        req.headers['x-forwarded-for'] = '8.8.8.8'

        const span = web.startSpan(tracer, enabledConfig, req, res, 'test.request')

        assert.strictEqual(span.context().getTag(HTTP_CLIENT_IP), '8.8.8.8')
      })
  })

  describe('extractIncomingServerContext', () => {
    it('passes propagation headers to the configured tracer extractor', () => {
      const headers = {
        traceparent: '00-00000000000000000000000000000001-0000000000000002-01',
      }
      const context = {}
      const tracer = {
        extract: sinon.stub().returns(context),
      }

      assert.strictEqual(web.extractIncomingServerContext(tracer, headers), context)
      sinon.assert.calledOnceWithExactly(tracer.extract, 'http_headers', headers)
    })

    it('returns the configured extractor result', () => {
      const headers = {
        traceparent: '00-00000000000000000000000000000001-0000000000000002-01',
      }
      const tracer = {
        extract: sinon.stub(),
      }

      assert.strictEqual(web.extractIncomingServerContext(tracer, headers), undefined)
      sinon.assert.calledOnceWithExactly(tracer.extract, 'http_headers', headers)
    })

    it('normalizes Web Headers before extraction', () => {
      const entries = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        traceparent: '00-00000000000000000000000000000001-0000000000000002-01',
      }
      const headers = {
        get: name => entries[name.toLowerCase()],
        [Symbol.iterator]: function * () {
          yield * Object.entries(entries)
        },
      }
      const context = {}
      const tracer = {
        extract: sinon.stub().returns(context),
      }

      assert.strictEqual(web.extractIncomingServerContext(tracer, headers), context)
      sinon.assert.calledOnceWithExactly(tracer.extract, 'http_headers', entries)
    })
  })

  describe('OTel semantics request-start tags', () => {
    it('sets network.peer.address from the socket when OTel semantics are enabled', () => {
      const otelConfig = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
      req.method = 'PROPFIND'
      req.socket = { remoteAddress: '10.0.0.1' }

      const span = web.startSpan(tracer, otelConfig, req, res, 'test.request')

      assert.strictEqual(span.context().getTag('network.peer.address'), '10.0.0.1')
      assert.strictEqual(span.context().getTag('resource.name'), 'HTTP')
      assert.strictEqual(span.context().getTag(INSTRUMENTATION_HTTP_RESOURCE), 'HTTP')
    })

    describe('OTel names recorded at span start', () => {
      let otelConfig

      beforeEach(() => {
        otelConfig = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true, queryStringObfuscation: false })
        req.method = 'POST'
        req.url = '/x?a=1'
        req.headers.host = 'localhost:8080'
        req.headers['user-agent'] = 'ua'
      })

      it('records the OTel request attributes and not the Datadog ones', () => {
        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['http.request.method'], 'POST')
        assert.strictEqual(live['url.path'], '/x')
        assert.strictEqual(live['url.query'], 'a=1')
        assert.strictEqual(live['url.scheme'], 'http')
        assert.strictEqual(live['server.address'], 'localhost')
        assert.strictEqual(live['server.port'], 8080)
        assert.strictEqual(live['user_agent.original'], 'ua')
        assert.strictEqual(live['span.kind'], 'server')
        assert.strictEqual(live['span.type'], 'web')
        for (const key of ['http.method', 'http.url', 'http.useragent']) {
          assert.ok(!Object.hasOwn(live, key), `${key} must not be recorded`)
        }
      })

      it('uses req.originalUrl and obfuscates the query like the full URL', () => {
        otelConfig = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
        req.originalUrl = '/mounted/x?a=1'

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['url.path'], '/mounted/x')
        assert.ok(!Object.hasOwn(live, 'url.query'))
      })

      it('records https and the default port for an encrypted socket', () => {
        req.socket = { encrypted: true }
        req.headers.host = 'example.com'

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['url.scheme'], 'https')
        assert.strictEqual(live['server.address'], 'example.com')
        assert.strictEqual(live['server.port'], 443)
      })

      it('strips the brackets of an IPv6 Host', () => {
        req.headers.host = '[::1]:3000'

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['server.address'], '::1')
        assert.strictEqual(live['server.port'], 3000)
      })

      it('omits server.address and server.port without a Host header', () => {
        delete req.headers.host

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['url.path'], '/x')
        assert.ok(!Object.hasOwn(live, 'server.address'))
        assert.ok(!Object.hasOwn(live, 'server.port'))
      })

      it('records an unknown method as _OTHER with the original method', () => {
        req.method = 'PROPFIND'

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['http.request.method'], '_OTHER')
        assert.strictEqual(live['http.request.method_original'], 'PROPFIND')
      })

      it('reads the HTTP/2 pseudo-headers', () => {
        req.stream = {}
        req.headers = {
          ':scheme': 'https',
          ':authority': 'example.com:8443',
          ':path': '/h2?q=1',
          'user-agent': 'ua',
        }

        const live = web.startSpan(tracer, otelConfig, req, res, 'test.request').context().getTags()

        assert.strictEqual(live['url.scheme'], 'https')
        assert.strictEqual(live['server.address'], 'example.com')
        assert.strictEqual(live['server.port'], 8443)
        assert.strictEqual(live['url.path'], '/h2')
        assert.strictEqual(live['url.query'], 'q=1')
      })

      it('records the request attributes once when the span is finished', () => {
        const span = web.startSpan(tracer, otelConfig, req, res, 'test.request')
        const addTags = sinon.spy(span, 'addTags')

        web.finishAll(web.getContext(req))

        for (const [added] of addTags.args) {
          assert.ok(!Object.hasOwn(added, 'url.path'))
          assert.ok(!Object.hasOwn(added, 'http.request.method'))
        }
        assert.strictEqual(span.context().getTag('http.response.status_code'), 200)
        assert.ok(!Object.hasOwn(span.context().getTags(), 'http.status_code'))
      })

      it('finds migrated and unmigrated server spans from a descendant', () => {
        const migrated = web.startSpan(tracer, otelConfig, req, res, 'test.request')
        const child = tracer.startSpan('child', { childOf: migrated })
        assert.strictEqual(web.rootFromSpan(child), migrated)

        const unmigrated = tracer.startSpan('legacy.request')
        unmigrated.addTags({ 'span.kind': 'server', 'http.url': 'http://localhost/legacy' })
        const legacyChild = tracer.startSpan('child', { childOf: unmigrated })
        assert.strictEqual(web.rootFromSpan(legacyChild), unmigrated)
      })

      for (const [name, tagName, tagValue] of [
        ['a migrated span', 'url.path', '/api/orders/12345/items'],
        ['an unmigrated span', 'http.url', 'http://localhost/api/orders/12345/items?foo=bar'],
      ]) {
        it(`derives the http.endpoint fallback for ${name}`, () => {
          otelConfig = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true, resourceRenamingEnabled: true })
          const root = tracer.startSpan('test.request')
          root.addTags({ [tagName]: tagValue, 'span.kind': 'server' })
          web.patch(req)
          const context = web.getContext(req)
          Object.assign(context, { span: root, req, res, config: otelConfig })

          web.finishAll(context)

          assert.strictEqual(root.context().getTag(HTTP_ENDPOINT), '/api/orders/{param:int}/items')
        })
      }
    })

    it('does not set network.peer.address when OTel semantics are disabled', () => {
      req.socket = { remoteAddress: '10.0.0.1' }

      const span = web.startSpan(tracer, config, req, res, 'test.request')

      assert.strictEqual(span.context().hasTag('network.peer.address'), false)
    })
  })

  describe('root', () => {
    it('should return null when not yet instrumented', () => {
      assert.strictEqual(web.root(req), null)
    })
  })

  describe('active', () => {
    it('should return null when not yet instrumented', () => {
      assert.strictEqual(web.active(req), null)
    })
  })

  describe('setRoute', () => {
    it('should ignore a patched request without a span', () => {
      const context = web.patch(req)

      web.setRoute(req, '/users/:id')
      assert.deepStrictEqual(context.paths, [])
    })

    it('should preserve an upstream-established route', () => {
      const context = web.patch(req)
      span = tracer.startSpan('test.request')
      context.span = span
      span.setTag(HTTP_ROUTE, '/upstream/:id')

      web.setRoute(req, '/users/:id')

      assert.strictEqual(span.context().getTag(HTTP_ROUTE), '/upstream/:id')
      assert.deepStrictEqual(context.paths, ['/users/:id'])
    })
  })

  describe('addError', () => {
    beforeEach(() => {
      span = tracer.startSpan('test.request')
      tags = span.context().getTags()

      web.patch(req)
      const context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('should add an error to the request span', () => {
      const error = new Error('boom')

      web.addError(req, error)
      web.addStatusError(req, 500)

      assert.strictEqual(tags[ERROR], error)
    })

    it('should override an existing error', () => {
      const error = new Error('boom')

      web.addError(req, new Error('prrr'))
      web.addError(req, error)
      web.addStatusError(req, 500)

      assert.strictEqual(tags[ERROR], error)
    })
  })

  describe('addStatusError', () => {
    beforeEach(() => {
      span = tracer.startSpan('test.request')
      tags = span.context().getTags()

      web.patch(req)
      const context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('should flag the request as an error', () => {
      web.addStatusError(req, 500)

      assert.strictEqual(tags[ERROR], true)
    })

    it('should only flag requests as an error for configured status codes', () => {
      config.validateStatus = () => true

      web.addStatusError(req, 500)

      assert.ok(!(ERROR in tags))
    })

    it('should record when a custom validator causes a successful status error', () => {
      config.DD_TRACE_OTEL_SEMANTICS_ENABLED = true
      config.validateStatus = () => false

      web.addStatusError(req, 200)

      assert.strictEqual(tags[ERROR], true)
      // The marker carries the rejected status, so a later rewrite cannot be blamed for it.
      assert.strictEqual(tags[HTTP_STATUS_ERROR], '200')
    })

    it('should not assign status provenance to an existing manual error', () => {
      config.DD_TRACE_OTEL_SEMANTICS_ENABLED = true
      config.validateStatus = () => false
      span.setTag(ERROR, true)

      web.addStatusError(req, 200)

      assert.strictEqual(tags[HTTP_STATUS_ERROR], undefined)
    })
  })

  describe('setConfig service', () => {
    const SVC_SRC_KEY = '_dd.svc_src'

    beforeEach(() => {
      req.url = '/'
      web.plugin = null
    })

    it('writes service.name from config.service onto the span', () => {
      const customConfig = web.normalizeConfig({ service: 'integration-svc' })

      const span = web.startSpan(tracer, customConfig, req, res, 'test.request')
      const spanContext = span.context()

      assert.strictEqual(spanContext.getTag('service.name'), 'integration-svc')
    })

    it('stamps the integration claim so a user override is flagged manual at finish', () => {
      const customConfig = web.normalizeConfig({ service: 'integration-svc' })

      const span = web.startSpan(tracer, customConfig, req, res, 'test.request')
      const spanContext = span.context()

      span.setTag('service.name', 'user-override')
      span.finish()

      assert.strictEqual(spanContext.getTag('service.name'), 'user-override')
      assert.strictEqual(spanContext.getTag(SVC_SRC_KEY), 'm')
    })

    it('does not stamp manual when the user does not override the integration service', () => {
      const customConfig = web.normalizeConfig({ service: 'integration-svc' })

      const span = web.startSpan(tracer, customConfig, req, res, 'test.request')
      const spanContext = span.context()

      span.finish()

      assert.strictEqual(spanContext.getTag('service.name'), 'integration-svc')
      assert.strictEqual(spanContext.getTag(SVC_SRC_KEY), undefined)
    })
  })

  describe('allowlistFilter', () => {
    beforeEach(() => {
      config = { allowlist: ['/_okay'] }
      config = web.normalizeConfig(config)
    })

    it('should not filter the url', () => {
      const filtered = config.filter('/_okay')
      assert.strictEqual(filtered, true)
    })

    it('should filter the url', () => {
      const filtered = config.filter('/_notokay')
      assert.strictEqual(filtered, false)
    })
  })

  describe('whitelistFilter', () => {
    beforeEach(() => {
      config = { whitelist: ['/_okay'] }
      config = web.normalizeConfig(config)
    })

    it('should not filter the url', () => {
      const filtered = config.filter('/_okay')
      assert.strictEqual(filtered, true)
    })

    it('should filter the url', () => {
      const filtered = config.filter('/_notokay')
      assert.strictEqual(filtered, false)
    })
  })

  describe('blocklistFilter', () => {
    beforeEach(() => {
      config = { blocklist: ['/_notokay'] }
      config = web.normalizeConfig(config)
    })

    it('should not filter the url', () => {
      const filtered = config.filter('/_okay')
      assert.strictEqual(filtered, true)
    })

    it('should filter the url', () => {
      const filtered = config.filter('/_notokay')
      assert.strictEqual(filtered, false)
    })
  })

  describe('blacklistFilter', () => {
    beforeEach(() => {
      config = { blacklist: ['/_notokay'] }
      config = web.normalizeConfig(config)
    })

    it('should not filter the url', () => {
      const filtered = config.filter('/_okay')
      assert.strictEqual(filtered, true)
    })

    it('should filter the url', () => {
      const filtered = config.filter('/_notokay')
      assert.strictEqual(filtered, false)
    })
  })

  describe('http.endpoint tagging', () => {
    beforeEach(() => {
      span = tracer.startSpan('test.request')
      tags = span.context().getTags()

      req.url = '/'

      web.patch(req)
      const context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('should derive http.endpoint when no framework route is available', () => {
      config = web.normalizeConfig({ resourceRenamingEnabled: true })
      req.method = 'GET'
      req.url = '/api/orders/12345/items?foo=bar'

      const context = web.getContext(req)
      context.config = config

      web.finishAll(context)

      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))
      assert.strictEqual(tags[HTTP_ENDPOINT], '/api/orders/{param:int}/items')
    })

    it('should not set http.endpoint when resource renaming is disabled', () => {
      config = web.normalizeConfig({ resourceRenamingEnabled: false })
      req.method = 'GET'
      req.url = '/api/orders/12345/items'

      const context = web.getContext(req)
      context.config = config

      web.finishAll(context)

      assert.ok(!Object.hasOwn(tags, HTTP_ENDPOINT))
      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))
      assert.strictEqual(tags[RESOURCE_NAME], 'GET')
    })
  })

  describe('security testing headers', () => {
    const SCAN_TAG = 'http.request.headers.x-datadog-endpoint-scan'
    const TEST_TAG = 'http.request.headers.x-datadog-security-test'

    beforeEach(() => {
      span = tracer.startSpan('test.request')
      tags = span.context().getTags()

      req.url = '/'

      web.patch(req)
      const context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('should tag x-datadog-endpoint-scan and x-datadog-security-test on the entry span', () => {
      req.headers['x-datadog-endpoint-scan'] = 'scan-uuid-1'
      req.headers['x-datadog-security-test'] = 'test-uuid-2'
      req.headers['x-other-header'] = 'ignored'

      web.finishAll(web.getContext(req))

      assert.deepStrictEqual(
        { scan: tags[SCAN_TAG], test: tags[TEST_TAG], other: tags['http.request.headers.x-other-header'] },
        { scan: 'scan-uuid-1', test: 'test-uuid-2', other: undefined }
      )
    })

    it('should not set tags when the headers are not in the request', () => {
      web.finishAll(web.getContext(req))

      assert.deepStrictEqual(
        { scan: tags[SCAN_TAG], test: tags[TEST_TAG] },
        { scan: undefined, test: undefined }
      )
    })

    it('should tag the headers even when DD_TRACE_HEADER_TAGS is set to unrelated headers', () => {
      config = web.normalizeConfig({ headers: ['x-other-header'] })
      const context = web.getContext(req)
      context.config = config

      req.headers['x-datadog-endpoint-scan'] = 'scan-uuid'
      req.headers['x-datadog-security-test'] = 'test-uuid'
      req.headers['x-other-header'] = 'other'

      web.finishAll(context)

      assert.deepStrictEqual(
        {
          scan: tags[SCAN_TAG],
          test: tags[TEST_TAG],
          other: tags['http.request.headers.x-other-header'],
        },
        { scan: 'scan-uuid', test: 'test-uuid', other: 'other' }
      )
    })

    it('should tag the headers even when their value is an empty string', () => {
      req.headers['x-datadog-endpoint-scan'] = ''
      req.headers['x-datadog-security-test'] = 'ok'

      web.finishAll(web.getContext(req))

      assert.deepStrictEqual(
        { scan: tags[SCAN_TAG], test: tags[TEST_TAG] },
        { scan: '', test: 'ok' }
      )
    })
  })

  describe('setRouteOrEndpointTag http.route fast path', () => {
    let context

    beforeEach(() => {
      span = tracer.startSpan('test.request')
      tags = span.context().getTags()

      req.url = '/'

      web.patch(req)
      context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('leaves http.route unset when no segments were collected', () => {
      context.paths = []

      web.setRouteOrEndpointTag(req)

      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))
    })

    it('uses the single segment directly without entering Array.join', () => {
      context.paths = ['/users/:id']

      web.setRouteOrEndpointTag(req)

      assert.strictEqual(tags[HTTP_ROUTE], '/users/:id')
    })

    it('leaves http.route unset for a single empty-string segment', () => {
      context.paths = ['']

      web.setRouteOrEndpointTag(req)

      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))
    })

    it('joins two segments byte-identical to the legacy join shape', () => {
      context.paths = ['/api', '/users/:id']

      web.setRouteOrEndpointTag(req)

      assert.strictEqual(tags[HTTP_ROUTE], '/api/users/:id')
    })

    it('joins three segments byte-identical to the legacy join shape', () => {
      context.paths = ['/api', '/users', '/:id/items']

      web.setRouteOrEndpointTag(req)

      assert.strictEqual(tags[HTTP_ROUTE], '/api/users/:id/items')
    })
  })

  describe('route resolved after the AppSec pre-finish endpoint fallback', () => {
    let context

    beforeEach(() => {
      config = web.normalizeConfig({ resourceRenamingEnabled: true })
      req.method = 'GET'
      req.url = '/users/123'

      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()
      context = web.getContext(req)
    })

    it('keeps http.route when the framework resolves the route after http.endpoint was stamped', () => {
      // AppSec's incomingHttpRequestEnd hook stamps http.endpoint while the
      // framework route is still unresolved.
      web.setRouteOrEndpointTag(req)
      assert.ok(Object.hasOwn(tags, HTTP_ENDPOINT))
      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))

      // The framework resolves the route between the pre-finish hook and finish.
      web.setRoute(req, '/users/:id')

      web.finishAll(context)

      assert.strictEqual(tags[HTTP_ROUTE], '/users/:id')
      assert.strictEqual(tags[RESOURCE_NAME], 'GET /users/:id')
    })

    it('uses http.route alone when the route resolves before the pre-finish hook', () => {
      web.setRoute(req, '/users/:id')

      web.setRouteOrEndpointTag(req)
      assert.ok(!Object.hasOwn(tags, HTTP_ENDPOINT))

      web.finishAll(context)

      assert.strictEqual(tags[HTTP_ROUTE], '/users/:id')
      assert.ok(!Object.hasOwn(tags, HTTP_ENDPOINT))
      assert.strictEqual(tags[RESOURCE_NAME], 'GET /users/:id')
    })

    it('keeps the http.endpoint fallback when no route ever resolves', () => {
      web.setRouteOrEndpointTag(req)
      const endpoint = tags[HTTP_ENDPOINT]
      assert.ok(endpoint)

      web.finishAll(context)

      assert.strictEqual(tags[HTTP_ENDPOINT], endpoint)
      assert.ok(!Object.hasOwn(tags, HTTP_ROUTE))
      assert.strictEqual(tags[RESOURCE_NAME], 'GET')
    })

    it('updates the OTel instrumentation resource when the route resolves', () => {
      config = web.normalizeConfig({
        DD_TRACE_OTEL_SEMANTICS_ENABLED: true,
        resourceRenamingEnabled: true,
      })
      req.method = 'PROPFIND'
      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()
      context = web.getContext(req)

      web.setRoute(req, '/users/:id')

      assert.strictEqual(tags[RESOURCE_NAME], 'HTTP /users/:id')
      assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], 'HTTP /users/:id')

      const prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0,
        DD_TRACE_SAMPLING_RULES: [{ sampleRate: 1, resource: 'HTTP /users/:id' }],
      })
      prioritySampler.sample(span.context())
      assert.strictEqual(span.context()._sampling.priority, USER_KEEP)

      const setTag = sinon.spy(span, 'setTag')
      web.finishAll(context)

      sinon.assert.neverCalledWith(setTag, RESOURCE_NAME)
      sinon.assert.neverCalledWith(setTag, INSTRUMENTATION_HTTP_RESOURCE)
      assert.strictEqual(tags[RESOURCE_NAME], 'HTTP /users/:id')
      assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], 'HTTP /users/:id')
    })

    it('updates the OTel instrumentation resource when finish resolves an entered route', () => {
      config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()

      web.enterRoute(req, '/users/:id')
      web.finishAll(web.getContext(req))

      assert.strictEqual(tags[HTTP_ROUTE], '/users/:id')
      assert.strictEqual(tags[RESOURCE_NAME], 'GET /users/:id')
      assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], 'GET /users/:id')
    })

    for (const method of ['GET', 'PROPFIND']) {
      it(`samples the preserved upstream route for ${method} before finish`, () => {
        config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
        req.method = method
        span = web.startSpan(tracer, config, req, res, 'test.request')
        tags = span.context().getTags()
        span.setTag(HTTP_ROUTE, '/upstream/:id')

        web.setRoute(req, '/users/:id')

        const resource = `${method === 'GET' ? 'GET' : 'HTTP'} /upstream/:id`
        assert.strictEqual(tags[HTTP_ROUTE], '/upstream/:id')
        assert.strictEqual(tags[RESOURCE_NAME], resource)
        assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], resource)

        const prioritySampler = new PrioritySampler('test', {
          DD_TRACE_SAMPLE_RATE: 0,
          DD_TRACE_SAMPLING_RULES: [{ sampleRate: 1, resource }],
        })
        prioritySampler.sample(span.context())
        assert.strictEqual(span.context()._sampling.priority, USER_KEEP)
      })
    }

    it('updates an OTel route assembled from multiple framework segments', () => {
      config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
      req.method = 'PROPFIND'
      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()

      web.enterRoute(req, '/api')
      web.enterRoute(req, '/users/:id')
      span.setTag(HTTP_ROUTE, '/api/users/:id')

      web.setRoute(req, '/users/:id')

      assert.strictEqual(tags[HTTP_ROUTE], '/users/:id')
      assert.strictEqual(tags[RESOURCE_NAME], 'HTTP /users/:id')
      assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], 'HTTP /users/:id')
    })

    it('preserves a user resource when the route resolves under OTel semantics', () => {
      config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()
      context = web.getContext(req)
      span.setTag(INSTRUMENTATION_HTTP_RESOURCE, 'GET')
      span.setTag(RESOURCE_NAME, 'user-resource')

      web.setRoute(req, '/users/:id')
      web.finishAll(context)

      assert.strictEqual(tags[RESOURCE_NAME], 'user-resource')
      assert.strictEqual(tags[INSTRUMENTATION_HTTP_RESOURCE], 'GET')
    })

    it('preserves an application resource when request tags first run at finish', () => {
      // Serverless callers (Azure Functions) build the web context themselves and never call
      // `web.startSpan`, so `addRequestTags` first runs from `web.finishAll`, after the handler
      // returned. A resource already on the span there belongs to the application.
      config = web.normalizeConfig({ DD_TRACE_OTEL_SEMANTICS_ENABLED: true })
      const serverlessContext = web.patch(req)
      serverlessContext.config = config
      serverlessContext.tracer = tracer
      serverlessContext.paths = ['/users']
      serverlessContext.res = res
      span = tracer.startSpan('azure.functions.invoke')
      serverlessContext.span = span
      tags = span.context().getTags()

      span.setTag(RESOURCE_NAME, 'user-resource')

      web.finishAll(serverlessContext, 'serverless')

      assert.strictEqual(tags[RESOURCE_NAME], 'user-resource')
      assert.ok(!Object.hasOwn(tags, INSTRUMENTATION_HTTP_RESOURCE))
    })

    it('preserves an application resource when OTel semantics are disabled', () => {
      span = web.startSpan(tracer, config, req, res, 'test.request')
      tags = span.context().getTags()
      span.setTag(RESOURCE_NAME, 'user-resource')

      web.finishAll(web.getContext(req))

      assert.strictEqual(tags[RESOURCE_NAME], 'user-resource')
    })
  })

  describe('configured header tagging across the request lifecycle', () => {
    const USER_AGENT_TAG = `${HTTP_REQUEST_HEADERS}.user-agent`
    const SERVER_TAG = `${HTTP_RESPONSE_HEADERS}.server`

    beforeEach(() => {
      req.url = '/users'
      req.headers['user-agent'] = 'test'
    })

    it('honours headers added to the plugin config after startSpan', () => {
      const httpConfig = web.normalizeConfig({})
      const frameworkConfig = web.normalizeConfig({ headers: ['user-agent', 'server'] })

      web.startSpan(tracer, httpConfig, req, res, 'test.request')
      span = web.root(req)
      tags = span.context().getTags()

      assert.ok(Object.hasOwn(tags, 'http.url'))
      assert.ok(!Object.hasOwn(tags, USER_AGENT_TAG))

      web.setFramework(req, 'test-framework', frameworkConfig)

      web.finishAll(web.getContext(req))

      assert.strictEqual(tags[USER_AGENT_TAG], 'test')
      assert.strictEqual(tags[SERVER_TAG], 'test')
    })

    it('still tags headers when the http-side config already lists them', () => {
      const httpConfig = web.normalizeConfig({ headers: ['user-agent'] })

      web.startSpan(tracer, httpConfig, req, res, 'test.request')
      span = web.root(req)
      tags = span.context().getTags()

      web.finishAll(web.getContext(req))

      assert.strictEqual(tags[USER_AGENT_TAG], 'test')
    })

    it('tags response headers that hold several values', () => {
      const httpConfig = web.normalizeConfig({ headers: ['set-cookie', 'x-multi:custom.multi'] })
      res.getHeader.withArgs('set-cookie').returns(['a=1', 'b=2'])
      res.getHeader.withArgs('x-multi').returns(['p', 'q'])

      web.startSpan(tracer, httpConfig, req, res, 'test.request')
      span = web.root(req)
      tags = span.context().getTags()

      web.finishAll(web.getContext(req))

      assert.strictEqual(tags[`${HTTP_RESPONSE_HEADERS}.set-cookie`], 'a=1,b=2')
      assert.strictEqual(tags['custom.multi'], 'p,q')
    })
  })

  describe('normalizeConfig clientIpEnabled', () => {
    beforeEach(() => {
      req.url = '/'
      req.headers['x-forwarded-for'] = '203.0.113.5'
    })

    it('does not tag http.client_ip when clientIpEnabled is not set', () => {
      const httpConfig = web.normalizeConfig({})

      web.startSpan(tracer, httpConfig, req, res, 'test.request')
      span = web.root(req)

      web.finishAll(web.getContext(req))

      assert.ok(!span.context().hasTag(HTTP_CLIENT_IP))
    })

    it('tags http.client_ip when clientIpEnabled is true', () => {
      const httpConfig = web.normalizeConfig({ clientIpEnabled: true })

      web.startSpan(tracer, httpConfig, req, res, 'test.request')
      span = web.root(req)

      web.finishAll(web.getContext(req))

      assert.strictEqual(span.context().getTag(HTTP_CLIENT_IP), '203.0.113.5')
    })
  })

  describe('wrapWriteHead', () => {
    const ALLOW_HEADERS = 'access-control-allow-headers'
    const ALLOW_ORIGIN = 'access-control-allow-origin'
    let context

    beforeEach(() => {
      span = tracer.startSpan('test.request')

      web.patch(req)
      context = web.getContext(req)
      context.span = span
      context.req = req
      context.res = res
      context.config = config
    })

    it('does not touch CORS headers for non-OPTIONS requests', () => {
      req.method = 'GET'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.notCalled)
    })

    it('skips allow-header tagging on OPTIONS when the origin is not allowed', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://evil.example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('https://good.example.com')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.notCalled)
    })

    it('merges datadog allow-headers on OPTIONS when allow-origin is *', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] =
        'x-datadog-trace-id, x-datadog-parent-id, x-other'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.calledOnce)
      assert.deepStrictEqual(
        res.setHeader.firstCall.args,
        [ALLOW_HEADERS, 'x-datadog-parent-id,x-datadog-trace-id']
      )
    })

    it('merges W3C tracing allow-headers on OPTIONS when allow-origin is *', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'baggage, traceparent, tracestate, x-other'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.calledOnce)
      assert.deepStrictEqual(
        res.setHeader.firstCall.args,
        [ALLOW_HEADERS, 'baggage,traceparent,tracestate']
      )
    })

    it('honours headers passed as the second writeHead argument', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id'
      res.writeHead = sinon.spy()

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200, { [ALLOW_ORIGIN]: 'https://example.com' })

      assert.ok(res.setHeader.notCalled)
      assert.ok(res.writeHead.calledOnce)
      assert.deepStrictEqual(
        res.writeHead.firstCall.args,
        [200, { [ALLOW_ORIGIN]: 'https://example.com', [ALLOW_HEADERS]: 'x-datadog-trace-id' }]
      )
    })

    it('honours headers passed as the third writeHead argument with a status message', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id'
      res.writeHead = sinon.spy()

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200, 'OK', { [ALLOW_ORIGIN]: '*' })

      assert.ok(res.setHeader.notCalled)
      assert.ok(res.writeHead.calledOnce)
      assert.deepStrictEqual(
        res.writeHead.firstCall.args,
        [200, 'OK', { [ALLOW_ORIGIN]: '*', [ALLOW_HEADERS]: 'x-datadog-trace-id' }]
      )
    })

    it('treats lowercase req.method "options" as OPTIONS', () => {
      req.method = 'options'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.calledOnce)
      assert.deepStrictEqual(
        res.setHeader.firstCall.args,
        [ALLOW_HEADERS, 'x-datadog-trace-id']
      )
    })

    it('preserves existing allow-headers and de-duplicates datadog additions', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'x-datadog-trace-id, x-datadog-trace-id'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')
      res.getHeader.withArgs(ALLOW_HEADERS).returns('content-type, x-datadog-trace-id')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.calledOnce)
      assert.deepStrictEqual(
        res.setHeader.firstCall.args,
        [ALLOW_HEADERS, 'content-type,x-datadog-trace-id']
      )
    })

    it('leaves allow-headers untouched when no supported tracing header was requested', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = 'content-type, x-other'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.notCalled)
    })

    it('delegates to the original writeHead with the same arguments', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')
      res.writeHead = sinon.spy()

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 204, 'No Content', { 'x-test': '1' })

      assert.ok(res.writeHead.calledOnce)
      assert.deepStrictEqual(
        res.writeHead.firstCall.args,
        [204, 'No Content', { 'x-test': '1' }]
      )
    })

    it('trims whitespace surrounding each requested header entry', () => {
      req.method = 'OPTIONS'
      req.headers.origin = 'https://example.com'
      req.headers['access-control-request-headers'] = '  x-datadog-parent-id  ,x-datadog-trace-id  '
      res.getHeader.withArgs(ALLOW_ORIGIN).returns('*')

      const wrapped = web.wrapWriteHead(context)
      wrapped.call(res, 200)

      assert.ok(res.setHeader.calledOnce)
      assert.deepStrictEqual(
        res.setHeader.firstCall.args,
        [ALLOW_HEADERS, 'x-datadog-parent-id,x-datadog-trace-id']
      )
    })
  })
})
