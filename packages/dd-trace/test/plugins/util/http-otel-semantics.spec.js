'use strict'

const assert = require('node:assert/strict')

const {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
  applyHttpOtelSemantics,
  otelHttpResourceName,
  setOtelClientUrlTags,
  setOtelRequestMethod,
  setOtelServerRequestUrlTags,
  setOtelServerUrlTags,
} = require('../../../src/plugins/util/http-otel-semantics')

describe('http-otel-semantics', () => {
  describe('otelHttpResourceName', () => {
    for (const { method, route, expected } of [
      { method: 'GET', route: '/users/:id', expected: 'GET /users/:id' },
      { method: 'PROPFIND', route: '/users/:id', expected: 'HTTP /users/:id' },
      { method: 'PROPFIND', expected: 'HTTP' },
    ]) {
      it(`names ${method} with route ${route} as ${expected}`, () => {
        assert.strictEqual(otelHttpResourceName(method, route), expected)
        /** @type {Record<string, string>} */
        const meta = {
          'span.kind': 'server',
          'http.method': method,
          [INSTRUMENTATION_HTTP_RESOURCE]: expected,
        }
        if (route !== undefined) meta['http.route'] = route
        const span = { meta, metrics: {}, error: 0, resource: expected }

        applyHttpOtelSemantics(span)

        assert.strictEqual(span.resource, expected)
        assert.strictEqual(span.meta['http.request.method'], method === 'GET' ? 'GET' : '_OTHER')
        assert.strictEqual(span.meta['http.route'], route)
      })
    }
  })

  describe('applyHttpOtelSemantics', () => {
    const run = (meta, metrics = {}, error = 0) => {
      const span = { meta, metrics, error }
      applyHttpOtelSemantics(span)
      return span
    }

    for (const [url, expectedMeta, expectedMetrics] of [
      ['http://localhost:8200/a/b?demo=1', {
        'url.scheme': 'http', 'server.address': 'localhost', 'url.path': '/a/b', 'url.query': 'demo=1',
      }, { 'server.port': 8200 }],
      ['http://h/p', { 'url.scheme': 'http', 'server.address': 'h', 'url.path': '/p' }, { 'server.port': 80 }],
      ['https://h/p', { 'url.scheme': 'https', 'server.address': 'h', 'url.path': '/p' }, { 'server.port': 443 }],
      ['http://h:80/p', { 'url.scheme': 'http', 'server.address': 'h', 'url.path': '/p' }, { 'server.port': 80 }],
      ['https://h:443/p', { 'url.scheme': 'https', 'server.address': 'h', 'url.path': '/p' }, { 'server.port': 443 }],
      ['http://h:8080/', { 'url.scheme': 'http', 'server.address': 'h', 'url.path': '/' }, { 'server.port': 8080 }],
      ['http://h/x?<redacted>', {
        'url.scheme': 'http', 'server.address': 'h', 'url.path': '/x', 'url.query': '<redacted>',
      }, { 'server.port': 80 }],
      ['http://[::1]/p', { 'url.scheme': 'http', 'server.address': '::1', 'url.path': '/p' }, { 'server.port': 80 }],
      ['http://h:0/p', { 'url.scheme': 'http', 'server.address': 'h', 'url.path': '/p' }, {}],
      ['http://undefined/p', { 'url.scheme': 'http', 'url.path': '/p' }, {}],
      ['http://h/p?', { 'url.scheme': 'http', 'server.address': 'h', 'url.path': '/p' }, { 'server.port': 80 }],
      ['not-a-valid-url?x=1', { 'url.path': '/', 'url.query': 'x=1' }, {}],
      ['/p?x=1', { 'url.path': '/p', 'url.query': 'x=1' }, {}],
    ]) {
      it(`decomposes the server URL ${url} in the formatted span`, () => {
        const { meta, metrics } = run({ 'span.kind': 'server', 'http.url': url })

        assert.deepStrictEqual(meta, { 'span.kind': 'server', ...expectedMeta })
        assert.deepStrictEqual(metrics, expectedMetrics)
      })
    }

    it('renames client attributes and removes the Datadog ones', () => {
      const { meta, metrics } = run(
        {
          'span.kind': 'client',
          'http.method': 'GET',
          'http.url': 'http://localhost:8080/u?x=1',
          'out.host': 'localhost',
          'http.status_code': '200',
        },
        { 'network.destination.port': 8080 }
      )

      assert.strictEqual(meta['http.request.method'], 'GET')
      assert.strictEqual(meta['url.full'], 'http://localhost:8080/u?x=1')
      assert.strictEqual(meta['server.address'], 'localhost')
      assert.strictEqual(metrics['http.response.status_code'], 200)
      assert.strictEqual(metrics['server.port'], 8080)
      assert.ok(!('http.method' in meta))
      assert.ok(!('http.url' in meta))
      assert.ok(!('out.host' in meta))
      assert.ok(!('http.status_code' in meta))
      assert.ok(!('network.destination.port' in metrics))
    })

    it('decomposes the URL and renames attributes for a server span', () => {
      const { meta, metrics } = run(
        {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.url': 'http://localhost:8080/u?x=1',
          'http.status_code': '500',
          'http.useragent': 'ua',
          'http.client_ip': '1.2.3.4',
          'http.endpoint': '/u',
          [HTTP_STATUS_ERROR]: '500',
        },
        {},
        1
      )

      assert.strictEqual(meta['http.request.method'], 'GET')
      assert.strictEqual(meta['url.path'], '/u')
      assert.strictEqual(meta['url.scheme'], 'http')
      assert.strictEqual(meta['url.query'], 'x=1')
      assert.strictEqual(meta['server.address'], 'localhost')
      assert.strictEqual(metrics['server.port'], 8080)
      assert.strictEqual(meta['user_agent.original'], 'ua')
      assert.strictEqual(meta['client.address'], '1.2.3.4')
      assert.strictEqual(metrics['http.response.status_code'], 500)
      assert.strictEqual(meta['error.type'], '500')
      assert.ok(!('http.url' in meta))
      assert.strictEqual(meta['http.endpoint'], '/u')
      assert.ok(!('http.useragent' in meta))
      assert.ok(!('http.client_ip' in meta))
    })

    it('retains http.endpoint, which is Datadog-only with no OTel equivalent', () => {
      // ASM and endpoint aggregation read this key, so it survives the rename on
      // both the agent and the OTLP payload.
      const { meta } = run({
        'span.kind': 'server',
        'http.method': 'GET',
        'http.url': 'http://h/users/1',
        'http.endpoint': '/users/{id}',
      })

      assert.strictEqual(meta['http.endpoint'], '/users/{id}')
    })

    it('remaps ws/wss schemes to http/https', () => {
      assert.strictEqual(run({ 'span.kind': 'server', 'http.url': 'ws://h/chat' }).meta['url.scheme'], 'http')
      assert.strictEqual(run({ 'span.kind': 'server', 'http.url': 'wss://h/chat' }).meta['url.scheme'], 'https')
    })

    it('does not overwrite an exception-derived error.type', () => {
      const { meta } = run(
        { 'span.kind': 'server', 'http.method': 'GET', 'http.status_code': '500', 'error.type': 'Error' },
        {},
        1
      )

      assert.strictEqual(meta['error.type'], 'Error')
    })

    it('preserves non-HTTP meta and metrics keys through the rebuild', () => {
      const { meta, metrics } = run(
        {
          'span.kind': 'server',
          component: 'express',
          '_dd.base_service': 'svc',
          'http.method': 'GET',
          'http.url': 'http://h/p',
          'http.status_code': '200',
        },
        { '_dd.measured': 1, _sampling_priority_v1: 1 }
      )

      assert.strictEqual(meta.component, 'express')
      assert.strictEqual(meta['_dd.base_service'], 'svc')
      assert.strictEqual(metrics['_dd.measured'], 1)
      assert.strictEqual(metrics._sampling_priority_v1, 1)
    })

    it('leaves non-HTTP spans untouched', () => {
      const { meta } = run({ 'span.kind': 'client', 'db.system': 'redis' })

      assert.deepStrictEqual(meta, { 'span.kind': 'client', 'db.system': 'redis' })
    })

    it('removes internal provenance when a hook cleared the HTTP attributes', () => {
      const { meta } = run({
        'span.kind': 'server',
        [INSTRUMENTATION_HTTP_RESOURCE]: 'GET',
        [HTTP_STATUS_ERROR]: 'true',
      })

      assert.deepStrictEqual(meta, { 'span.kind': 'server' })
    })

    it('removes status provenance when a hook cleared every HTTP attribute', () => {
      const { meta } = run({ 'span.kind': 'server', [HTTP_STATUS_ERROR]: 'true' })

      assert.deepStrictEqual(meta, { 'span.kind': 'server' })
    })

    it('normalizes an unknown HTTP method to _OTHER and preserves the original', () => {
      const { meta } = run({ 'span.kind': 'server', 'http.method': 'PROPFIND', 'http.url': 'http://h/p' })

      assert.strictEqual(meta['http.request.method'], '_OTHER')
      assert.strictEqual(meta['http.request.method_original'], 'PROPFIND')
    })

    it('passes a known HTTP method through without method_original', () => {
      const { meta } = run({ 'span.kind': 'server', 'http.method': 'GET', 'http.url': 'http://h/p' })

      assert.strictEqual(meta['http.request.method'], 'GET')
      assert.ok(!('http.request.method_original' in meta))
    })

    it('redacts credentials embedded in a client url.full', () => {
      assert.strictEqual(
        run({ 'span.kind': 'client', 'http.url': 'https://user:pass@h:8443/p?q=1' }).meta['url.full'],
        'https://REDACTED:REDACTED@h:8443/p?q=1'
      )
      assert.strictEqual(
        run({ 'span.kind': 'client', 'http.url': 'http://user@h/p' }).meta['url.full'],
        'http://REDACTED:REDACTED@h/p'
      )
      // userinfo extends to the last '@' in the authority — redact all of it.
      assert.strictEqual(
        run({ 'span.kind': 'client', 'http.url': 'http://user:p@ss@h/p' }).meta['url.full'],
        'http://REDACTED:REDACTED@h/p'
      )
      assert.strictEqual(
        run({ 'span.kind': 'client', 'http.url': 'https://h/p' }).meta['url.full'],
        'https://h/p'
      )
    })

    it('falls back to the scheme default port for a client without an explicit port', () => {
      assert.strictEqual(run({ 'span.kind': 'client', 'http.url': 'https://h/p' }).metrics['server.port'], 443)
      assert.strictEqual(run({ 'span.kind': 'client', 'http.url': 'http://h/p' }).metrics['server.port'], 80)
      assert.strictEqual(run({ 'span.kind': 'client', 'http.url': 'wss://h/p' }).metrics['server.port'], 443)
      assert.strictEqual(run({ 'span.kind': 'client', 'http.url': 'ws://h/p' }).metrics['server.port'], 80)
      assert.strictEqual(
        run({ 'span.kind': 'client', 'http.url': 'http://h:8080/p' }, { 'network.destination.port': 8080 })
          .metrics['server.port'],
        8080
      )
    })

    it('strips IPv6 brackets from a client server.address (matching the server path)', () => {
      const { meta } = run(
        { 'span.kind': 'client', 'http.url': 'http://[::1]:8080/p', 'out.host': '[::1]' },
        { 'network.destination.port': 8080 }
      )

      assert.strictEqual(meta['server.address'], '::1')
    })

    it('uses "HTTP" in the span name for an unknown method', () => {
      const serverSpan = {
        meta: { 'span.kind': 'server', 'http.method': 'PROPFIND', 'http.url': 'http://h/p' },
        metrics: {},
        error: 0,
        resource: 'PROPFIND /p',
      }
      serverSpan.meta[INSTRUMENTATION_HTTP_RESOURCE] = serverSpan.resource
      applyHttpOtelSemantics(serverSpan)
      assert.strictEqual(serverSpan.resource, 'HTTP')

      const clientSpan = {
        meta: { 'span.kind': 'client', 'http.method': 'PROPFIND', 'http.url': 'http://h/p' },
        metrics: {},
        error: 0,
        resource: 'PROPFIND',
      }
      clientSpan.meta[INSTRUMENTATION_HTTP_RESOURCE] = clientSpan.resource
      applyHttpOtelSemantics(clientSpan)
      assert.strictEqual(clientSpan.resource, 'HTTP')
    })

    it('does not use the URL path when a server route is absent', () => {
      const span = {
        meta: { 'span.kind': 'server', 'http.method': 'GET', 'http.url': 'http://h/not/a/route' },
        metrics: {},
        error: 0,
        resource: 'GET /not/a/route',
      }
      span.meta[INSTRUMENTATION_HTTP_RESOURCE] = span.resource
      applyHttpOtelSemantics(span)
      assert.strictEqual(span.resource, 'GET')
    })

    it('uses the route in a known-method server span name', () => {
      const span = {
        meta: {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.route': '/users/{id}',
          'http.url': 'http://h/users/1',
        },
        metrics: {},
        error: 0,
        resource: 'GET',
      }
      span.meta[INSTRUMENTATION_HTTP_RESOURCE] = span.resource
      applyHttpOtelSemantics(span)
      assert.strictEqual(span.resource, 'GET /users/{id}')
    })

    it('preserves a user-defined HTTP resource name', () => {
      const span = {
        meta: {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.route': '/users/{id}',
          'http.url': 'http://h/users/1',
        },
        metrics: {},
        error: 0,
        resource: 'checkout-custom',
      }

      applyHttpOtelSemantics(span)

      assert.strictEqual(span.resource, 'checkout-custom')
    })

    for (const resource of ['GET /custom', 'GET checkout']) {
      it(`preserves a manually assigned method-prefixed resource: ${resource}`, () => {
        const span = {
          meta: {
            'span.kind': 'server',
            'http.method': 'GET',
            'http.route': '/users/{id}',
            'http.url': 'http://h/users/1',
            [INSTRUMENTATION_HTTP_RESOURCE]: 'GET',
          },
          metrics: {},
          error: 0,
          resource,
        }

        applyHttpOtelSemantics(span)

        assert.strictEqual(span.resource, resource)
      })
    }

    for (const kind of ['client', 'server']) {
      for (const status of ['200', '404', '503', '600', 'bogus']) {
        for (const error of [0, 1]) {
          it(`preserves error=${error} for a ${kind} response with status ${status}`, () => {
            const span = run({
              'span.kind': kind,
              'http.method': 'GET',
              'http.status_code': status,
              [HTTP_STATUS_ERROR]: status,
            }, {}, error)

            assert.strictEqual(span.error, error)
            assert.strictEqual(span.meta['error.type'], error && status !== 'bogus' ? status : undefined)
            if (status === 'bogus') assert.strictEqual(span.metrics['http.response.status_code'], undefined)
          })
        }
      }
    }

    it('derives error.type from the error the span already carries', () => {
      const errored = run(
        {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.status_code': '503',
          'http.url': 'http://h/p',
          [HTTP_STATUS_ERROR]: '503',
        },
        {},
        1
      )
      assert.strictEqual(errored.meta['error.type'], '503')
      assert.strictEqual(errored.error, 1)
    })

    it('never turns a non-error span into an error, whatever the status', () => {
      for (const status of ['404', '500', '503']) {
        const span = run(
          { 'span.kind': 'server', 'http.method': 'GET', 'http.status_code': status, 'http.url': 'http://h/p' },
          {},
          0
        )
        assert.strictEqual(span.error, 0, `status ${status} must not flip error`)
        assert.ok(!('error.type' in span.meta), `status ${status} must not set error.type`)
      }
    })

    it('sets error.type on an errored client span', () => {
      for (const status of ['404', '503']) {
        const span = run(
          {
            'span.kind': 'client',
            'http.method': 'GET',
            'http.status_code': status,
            'http.url': 'http://h/p',
            [HTTP_STATUS_ERROR]: status,
          },
          {},
          1
        )
        assert.strictEqual(span.meta['error.type'], status)
      }
    })

    it('still renames what a hook left behind after stripping the method and URL', () => {
      const span = run(
        {
          'span.kind': 'server',
          'http.status_code': '503',
          'http.useragent': 'ua',
          [INSTRUMENTATION_HTTP_RESOURCE]: 'GET',
        },
        {},
        1
      )

      assert.strictEqual(span.metrics['http.response.status_code'], 503)
      assert.strictEqual(span.meta['user_agent.original'], 'ua')
      assert.ok(!Object.hasOwn(span.meta, 'http.status_code'))
      assert.ok(!Object.hasOwn(span.meta, 'http.useragent'))
      assert.ok(!Object.hasOwn(span.meta, INSTRUMENTATION_HTTP_RESOURCE))
    })

    it('does not blame a status a hook replaced after validation', () => {
      const span = run(
        {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.url': 'http://h/p',
          'http.status_code': '200',
          [HTTP_STATUS_ERROR]: '500',
        },
        {},
        1
      )

      assert.strictEqual(span.error, 1)
      assert.ok(!Object.hasOwn(span.meta, 'error.type'))
    })

    it('does not blame the status for an error the application recorded itself', () => {
      for (const kind of ['server', 'client']) {
        for (const status of ['404', '500']) {
          const span = run(
            { 'span.kind': kind, 'http.method': 'GET', 'http.status_code': status, 'http.url': 'http://h/p' },
            {},
            1
          )
          assert.strictEqual(span.error, 1)
          assert.ok(
            !Object.hasOwn(span.meta, 'error.type'),
            `${kind} span with an accepted status ${status} must not set error.type`
          )
        }
      }
    })

    it('sets error.type for a successful status when a validator caused the error', () => {
      const span = run(
        {
          'span.kind': 'client',
          'http.method': 'GET',
          'http.status_code': '200',
          'http.url': 'http://h/p',
          [HTTP_STATUS_ERROR]: '200',
        },
        {},
        1
      )

      assert.strictEqual(span.meta['error.type'], '200')
      assert.ok(!Object.hasOwn(span.meta, HTTP_STATUS_ERROR))
    })

    it('does not describe a manual error on a successful response as a status error', () => {
      const span = run(
        { 'span.kind': 'client', 'http.method': 'GET', 'http.status_code': '200', 'http.url': 'http://h/p' },
        {},
        1
      )

      assert.ok(!Object.hasOwn(span.meta, 'error.type'))
    })
  })

  describe('record-time helpers', () => {
    describe('setOtelServerRequestUrlTags', () => {
      const config = { queryStringObfuscation: /password=[^&]*/gi }

      it('reads an HTTP/1 request from the socket, Host header and request target', () => {
        const tags = {}
        setOtelServerRequestUrlTags(tags, config, {
          headers: { host: 'example.com:8443' },
          socket: { encrypted: true },
          url: '/a?x=1&password=secret',
          originalUrl: '/mount/a?x=1&password=secret',
        })
        assert.deepStrictEqual(tags, {
          'url.path': '/mount/a',
          'url.query': 'x=1&<redacted>',
          'url.scheme': 'https',
          'server.address': 'example.com',
          'server.port': 8443,
        })
      })

      it('reads an HTTP/2 request from the pseudo-headers', () => {
        const tags = {}
        setOtelServerRequestUrlTags(tags, config, {
          stream: {},
          headers: { ':scheme': 'http', ':authority': 'example.com', ':path': '/a?password=secret' },
          url: '/ignored',
        })
        assert.deepStrictEqual(tags, {
          'url.path': '/a',
          'url.query': '<redacted>',
          'url.scheme': 'http',
          'server.address': 'example.com',
          'server.port': 80,
        })
      })
    })

    describe('setOtelRequestMethod', () => {
      it('records a known method as is', () => {
        const tags = {}
        setOtelRequestMethod(tags, 'POST')
        assert.deepStrictEqual(tags, { 'http.request.method': 'POST' })
      })

      it('records an unknown method as _OTHER and keeps the original', () => {
        const tags = {}
        setOtelRequestMethod(tags, 'PROPFIND')
        assert.deepStrictEqual(tags, {
          'http.request.method': '_OTHER',
          'http.request.method_original': 'PROPFIND',
        })
      })
    })

    describe('setOtelServerUrlTags', () => {
      for (const [name, parts, expected] of [
        ['host with port and query', { scheme: 'http', host: 'localhost:8080', target: '/a/b?x=1' }, {
          'url.scheme': 'http',
          'server.address': 'localhost',
          'server.port': 8080,
          'url.path': '/a/b',
          'url.query': 'x=1',
        }],
        ['default http port', { scheme: 'http', host: 'h', target: '/p' }, {
          'url.scheme': 'http', 'server.address': 'h', 'server.port': 80, 'url.path': '/p',
        }],
        ['default https port', { scheme: 'https', host: 'h', target: '/p' }, {
          'url.scheme': 'https', 'server.address': 'h', 'server.port': 443, 'url.path': '/p',
        }],
        ['IPv6 host with port', { scheme: 'http', host: '[::1]:3000', target: '/p' }, {
          'url.scheme': 'http', 'server.address': '::1', 'server.port': 3000, 'url.path': '/p',
        }],
        ['IPv6 host without port', { scheme: 'http', host: '[::1]', target: '/p' }, {
          'url.scheme': 'http', 'server.address': '::1', 'server.port': 80, 'url.path': '/p',
        }],
        ['missing host', { scheme: 'http', host: undefined, target: '/p' }, {
          'url.scheme': 'http', 'url.path': '/p',
        }],
        ['host of "undefined"', { scheme: 'http', host: 'undefined', target: '/p' }, {
          'url.scheme': 'http', 'url.path': '/p',
        }],
        ['port 0', { scheme: 'http', host: 'h:0', target: '/p' }, {
          'url.scheme': 'http', 'server.address': 'h', 'url.path': '/p',
        }],
        ['empty query', { scheme: 'http', host: 'h', target: '/p?' }, {
          'url.scheme': 'http', 'server.address': 'h', 'server.port': 80, 'url.path': '/p',
        }],
        ['ws scheme maps to http', { scheme: 'ws', host: 'h', target: '/p' }, {
          'url.scheme': 'http', 'server.address': 'h', 'server.port': 80, 'url.path': '/p',
        }],
        ['empty target', { scheme: 'http', host: 'h', target: '' }, {
          'url.scheme': 'http', 'server.address': 'h', 'server.port': 80, 'url.path': '/',
        }],
      ]) {
        it(`records ${name}`, () => {
          const tags = {}
          setOtelServerUrlTags(tags, parts)
          assert.deepStrictEqual(tags, expected)
        })
      }
    })

    describe('setOtelClientUrlTags', () => {
      it('records the URL, host and explicit port', () => {
        const tags = {}
        setOtelClientUrlTags(tags, { url: 'http://localhost:8080/u?x=1', hostname: 'localhost', port: 8080 })
        assert.deepStrictEqual(tags, {
          'url.full': 'http://localhost:8080/u?x=1', 'server.address': 'localhost', 'server.port': 8080,
        })
      })

      it('uses the scheme default port, strips IPv6 brackets and redacts credentials', () => {
        const tags = {}
        setOtelClientUrlTags(tags, { url: 'https://user:pw@[::1]/u', hostname: '[::1]' })
        assert.deepStrictEqual(tags, {
          'url.full': 'https://REDACTED:REDACTED@[::1]/u', 'server.address': '::1', 'server.port': 443,
        })
      })

      it('accepts a numeric string port', () => {
        const tags = {}
        setOtelClientUrlTags(tags, { url: 'http://h:81/', hostname: 'h', port: '81' })
        assert.strictEqual(tags['server.port'], 81)
      })
    })
  })

  describe('applyHttpOtelSemantics with recorded OTel attributes', () => {
    const run = (meta, metrics = {}, error = 0, resource) => {
      const span = { meta, metrics, error, resource }
      applyHttpOtelSemantics(span)
      return span
    }

    it('passes through a span that carries only OTel keys', () => {
      const meta = {
        'span.kind': 'server',
        'http.request.method': 'POST',
        'url.path': '/x',
        'url.scheme': 'http',
        'server.address': 'localhost',
        'user_agent.original': 'ua',
        'client.address': '1.2.3.4',
        'http.route': '/x',
        [INSTRUMENTATION_HTTP_RESOURCE]: 'POST /x',
      }
      const span = run(meta, { 'server.port': 8080, 'http.response.status_code': 200 }, 0, 'POST /x')

      assert.deepStrictEqual(span.meta, {
        'span.kind': 'server',
        'http.request.method': 'POST',
        'url.path': '/x',
        'url.scheme': 'http',
        'server.address': 'localhost',
        'user_agent.original': 'ua',
        'client.address': '1.2.3.4',
        'http.route': '/x',
      })
      assert.deepStrictEqual(span.metrics, { 'server.port': 8080, 'http.response.status_code': 200 })
      assert.strictEqual(span.resource, 'POST /x')
    })

    it('lets a Datadog key win over a captured OTel value', () => {
      const span = run({
        'span.kind': 'server',
        'http.request.method': 'GET',
        'http.method': 'POST',
        'url.path': '/old',
        'http.url': 'http://h:81/new?q=1',
        'user_agent.original': 'old',
        'http.useragent': 'new',
      }, { 'server.port': 80 })

      assert.strictEqual(span.meta['http.request.method'], 'POST')
      assert.strictEqual(span.meta['url.path'], '/new')
      assert.strictEqual(span.meta['url.query'], 'q=1')
      assert.strictEqual(span.meta['user_agent.original'], 'new')
      assert.strictEqual(span.metrics['server.port'], 81)
      assert.ok(!('http.method' in span.meta))
      assert.ok(!('http.url' in span.meta))
    })

    it('drops the recorded URL attributes when a hook sets an http.url without them', () => {
      const span = run({
        'span.kind': 'server',
        'http.request.method': 'GET',
        'url.path': '/old',
        'url.query': 'email=a@b.com',
        'url.scheme': 'https',
        'server.address': 'old-host',
        'http.url': 'http://new-host/new',
      }, { 'server.port': 8443 })

      assert.strictEqual(span.meta['url.path'], '/new')
      assert.strictEqual(span.meta['url.scheme'], 'http')
      assert.strictEqual(span.meta['server.address'], 'new-host')
      assert.ok(!('url.query' in span.meta))
      assert.strictEqual(span.metrics['server.port'], 80)
    })

    it('drops a recorded url.full but keeps the destination when a hook sets an http.url on a client span', () => {
      const span = run({
        'span.kind': 'client',
        'http.request.method': 'GET',
        'url.full': 'https://old-host:8443/old?email=a@b.com',
        'server.address': 'old-host',
        'http.url': 'https://old-host:8443/new',
      }, { 'server.port': 8443 })

      assert.strictEqual(span.meta['url.full'], 'https://old-host:8443/new')
      assert.strictEqual(span.meta['server.address'], 'old-host')
      assert.strictEqual(span.metrics['server.port'], 8443)
    })

    it('keeps a recorded explicit client port when the hook URL names the same port', () => {
      const span = run({
        'span.kind': 'client',
        'http.request.method': 'GET',
        'url.full': 'http://h:9000/old',
        'server.address': 'h',
        'http.url': 'http://h:9000/new?x=1',
      }, { 'server.port': 9000 })

      assert.strictEqual(span.meta['url.full'], 'http://h:9000/new?x=1')
      assert.strictEqual(span.metrics['server.port'], 9000)
    })

    it('drops the recorded original method when a hook sets a known http.method', () => {
      const span = run({
        'span.kind': 'server',
        'http.request.method': '_OTHER',
        'http.request.method_original': 'PROPFIND',
        'http.method': 'GET',
      })

      assert.strictEqual(span.meta['http.request.method'], 'GET')
      assert.ok(!('http.request.method_original' in span.meta))
    })

    it('still converts a manual span with http.url and http.method', () => {
      const span = run({ 'span.kind': 'client', 'http.method': 'GET', 'http.url': 'http://h/p' })

      assert.strictEqual(span.meta['http.request.method'], 'GET')
      assert.strictEqual(span.meta['url.full'], 'http://h/p')
      assert.strictEqual(span.metrics['server.port'], 80)
    })

    it('derives error.type from http.response.status_code and the status-error marker', () => {
      const span = run(
        { 'span.kind': 'client', 'http.request.method': 'GET', [HTTP_STATUS_ERROR]: '503' },
        { 'http.response.status_code': 503 },
        1
      )

      assert.strictEqual(span.meta['error.type'], '503')
      assert.ok(!Object.hasOwn(span.meta, HTTP_STATUS_ERROR))
    })

    it('does not set error.type when the marker does not match the recorded status', () => {
      const span = run(
        { 'span.kind': 'client', 'http.request.method': 'GET', [HTTP_STATUS_ERROR]: '503' },
        { 'http.response.status_code': 200 },
        1
      )

      assert.ok(!Object.hasOwn(span.meta, 'error.type'))
    })

    it('names an instrumentation-owned resource from the OTel method and route', () => {
      const span = run({
        'span.kind': 'server',
        'http.request.method': '_OTHER',
        'http.request.method_original': 'PROPFIND',
        'http.route': '/r',
        [INSTRUMENTATION_HTTP_RESOURCE]: 'stale',
      }, {}, 0, 'stale')

      assert.strictEqual(span.resource, 'HTTP /r')
      assert.strictEqual(span.meta['http.request.method_original'], 'PROPFIND')
    })

    it('keeps an application-owned resource', () => {
      const span = run({
        'span.kind': 'server',
        'http.request.method': 'GET',
        [INSTRUMENTATION_HTTP_RESOURCE]: 'GET /r',
      }, {}, 0, 'custom')

      assert.strictEqual(span.resource, 'custom')
    })
  })
})
