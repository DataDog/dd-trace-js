'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const { extractHTTPDataFromEvent } = require('../../src/appsec/event-data-extractor')

'use strict'
describe('extractHTTPDataFromEvent', () => {
  describe('non-HTTP events', () => {
    for (const value of [undefined, null, false, 0, 'payload', [],
      { requestContext: null }, { requestContext: false }, { requestContext: 1 }, { requestContext: 'context' }]) {
      it(`returns undefined for an unsupported envelope: ${JSON.stringify(value)}`, () => {
        assert.strictEqual(extractHTTPDataFromEvent(value), undefined)
      })
    }
    it('should return undefined for SQS events', () => {
      const event = { Records: [{ eventSource: 'aws:sqs', body: 'test' }] }
      assert.strictEqual(extractHTTPDataFromEvent(event), undefined)
    })
    it('should return undefined for S3 events', () => {
      const event = { Records: [{ s3: { bucket: { name: 'test' } } }] }
      assert.strictEqual(extractHTTPDataFromEvent(event), undefined)
    })
    it('should return undefined for empty events', () => {
      assert.strictEqual(extractHTTPDataFromEvent({}), undefined)
    })
  })
  describe('API Gateway v1', () => {
    const baseEvent = {
      httpMethod: 'GET',
      path: '/my/path',
      resource: '/my/{param}',
      headers: { Host: 'example.com', Cookie: 'session=abc; lang=en' },
      multiValueHeaders: null,
      queryStringParameters: { foo: 'bar' },
      multiValueQueryStringParameters: null,
      pathParameters: { param: '123' },
      body: null,
      isBase64Encoded: false,
      requestContext: {
        stage: 'prod',
        path: '/prod/my/path',
        identity: { sourceIp: '1.2.3.4' },
      },
    }
    it('should extract HTTP data correctly', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result.method, 'GET')
      assert.strictEqual(result.path, '/prod/my/path')
      assert.strictEqual(result.clientIp, '1.2.3.4')
      assert.strictEqual(result.route, '/my/{param}')
      assert.deepStrictEqual(result.pathParams, { param: '123' })
      assert.deepStrictEqual(result.query, { foo: 'bar' })
      assert.strictEqual(result.isBase64Encoded, false)
    })
    it('should separate cookies from headers', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.headers.cookie, undefined)
      assert.deepStrictEqual(result.cookies, { session: 'abc', lang: 'en' })
    })
    it('should normalize header names to lowercase', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.headers.host, 'example.com')
    })
    it('should decode base64 body', () => {
      const event = {
        ...baseEvent,
        body: Buffer.from('{"key":"value"}').toString('base64'),
        isBase64Encoded: true,
      }
      const result = extractHTTPDataFromEvent(event)
      assert.deepStrictEqual(result.body, { key: 'value' })
      assert.strictEqual(result.isBase64Encoded, true)
    })
    it('should parse JSON body when not base64 encoded', () => {
      const event = {
        ...baseEvent,
        body: '{"key":"value"}',
      }
      const result = extractHTTPDataFromEvent(event)
      assert.deepStrictEqual(result.body, { key: 'value' })
    })
    it('should return raw string body when not JSON', () => {
      const event = {
        ...baseEvent,
        body: 'plain text body',
      }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.body, 'plain text body')
    })
    it('should not include cookies when cookie header is absent', () => {
      const event = {
        ...baseEvent,
        headers: { Host: 'example.com' },
      }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.cookies, undefined)
      assert.strictEqual('cookies' in result, false)
    })
    it('should not include route when resource is empty string', () => {
      const event = { ...baseEvent, resource: '' }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.route, undefined)
      assert.strictEqual('route' in result, false)
    })
    it('should merge multi-value query params', () => {
      const event = {
        ...baseEvent,
        queryStringParameters: { foo: 'bar' },
        multiValueQueryStringParameters: { foo: ['bar', 'baz'], single: ['one'] },
      }
      const result = extractHTTPDataFromEvent(event)
      assert.deepStrictEqual(result.query, { foo: ['bar', 'baz'], single: 'one' })
    })
  })
  for (const kind of ['API Gateway v1', 'ALB']) {
    describe(`${kind} multi-value inputs`, () => {
      const baseEvent = {
        httpMethod: 'GET',
        resource: '/input',
        path: '/input',
        requestContext: kind === 'ALB' ? { elb: { targetGroupArn: 'arn' } } : { stage: 'prod' },
      }

      for (const name of ['Cookie', 'cookie', 'cOoKiE']) {
        it(`preserves cookie boundaries for ${name} and multi-value precedence`, () => {
          const result = extractHTTPDataFromEvent({
            ...baseEvent,
            headers: { cookie: 'ignored=single', 'x-option': 'ignored' },
            multiValueHeaders: { [name]: ['session=abc; theme=dark', 'lang=en'], 'X-Option': ['a', 'b'] },
          })
          assert.deepStrictEqual(result.cookies, { session: 'abc', theme: 'dark', lang: 'en' })
          assert.deepStrictEqual(result.headers, { 'x-option': 'a, b' })
        })
      }

      it('preserves a single multi-value cookie and falls back for an empty cookie array', () => {
        for (const [values, expected] of [[['session=multi'], 'multi'], [[], 'single']]) {
          const result = extractHTTPDataFromEvent({
            ...baseEvent,
            headers: { Cookie: 'session=single' },
            multiValueHeaders: { Cookie: values },
          })
          assert.deepStrictEqual(result.cookies, { session: expected })
          assert.strictEqual(result.headers.cookie, undefined)
        }
      })

      for (const [mode, value] of [['single', 'probe'], ['one', ['probe']], ['many', ['probe', 'second']]]) {
        for (const sibling of [false, true]) {
          it(`preserves an own __proto__ query key from ${mode} values with sibling=${sibling}`, () => {
            const query = JSON.parse('{"__proto__":' + JSON.stringify(value) + '}')
            if (sibling) query.safe = mode === 'single' ? 'yes' : ['yes']
            const input = {
              ...baseEvent,
              [mode === 'single' ? 'queryStringParameters' : 'multiValueQueryStringParameters']: query,
            }
            const result = extractHTTPDataFromEvent(input)
            assert.strictEqual(Object.getPrototypeOf(result.query), Object.prototype)
            assert.deepStrictEqual(Object.getOwnPropertyDescriptor(result.query, '__proto__'), {
              value: mode === 'one' ? 'probe' : value,
              enumerable: true,
              configurable: true,
              writable: true,
            })
            assert.strictEqual(result.query.safe, sibling ? 'yes' : undefined)
            assert.strictEqual(Object.keys(result.query).length, sibling ? 2 : 1)
            if (mode === 'many') {
              assert.strictEqual(Object.getOwnPropertyDescriptor(result.query, '__proto__').value,
                Object.getOwnPropertyDescriptor(query, '__proto__').value)
            }
          })
        }
      }

      it('keeps full-map multi-value precedence and special ordinary query keys', () => {
        const multi = JSON.parse('{"__proto__":["multi"],"constructor":["ctor"],"toString":["text"]}')
        const result = extractHTTPDataFromEvent({
          ...baseEvent,
          queryStringParameters: JSON.parse('{"__proto__":"single","onlySingle":"ignored"}'),
          multiValueQueryStringParameters: multi,
        })
        assert.deepStrictEqual(result.query, JSON.parse('{"__proto__":"multi","constructor":"ctor","toString":"text"}'))
        assert.strictEqual(Object.getPrototypeOf(result.query), Object.prototype)
      })

      it('keeps empty multi-value maps authoritative and filters absent query values', () => {
        for (const multi of [{}, JSON.parse('{"__proto__":[],"empty":[],"missing":null}')]) {
          const result = extractHTTPDataFromEvent({
            ...baseEvent,
            queryStringParameters: { safe: 'ignored' },
            multiValueQueryStringParameters: multi,
          })
          assert.strictEqual(result.query, undefined)
        }
        const result = extractHTTPDataFromEvent({
          ...baseEvent,
          queryStringParameters: { ...JSON.parse('{"__proto__":null}'), absent: undefined, safe: 'yes' },
        })
        assert.deepStrictEqual(result.query, { safe: 'yes' })
      })
    })
  }
  describe('API Gateway v2', () => {
    const baseEvent = {
      version: '2.0',
      rawPath: '/my/path',
      rawQueryString: 'foo=bar',
      headers: { host: 'example.com' },
      queryStringParameters: { foo: 'bar' },
      pathParameters: { id: '456' },
      body: null,
      isBase64Encoded: false,
      cookies: ['session=abc', 'lang=en'],
      routeKey: 'GET /my/{id}',
      requestContext: {
        http: {
          method: 'POST',
          path: '/my/path',
          sourceIp: '5.6.7.8',
        },
        domainName: 'api.example.com',
        apiId: 'abc123',
        stage: '$default',
      },
    }
    it('should extract HTTP data correctly', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result.method, 'POST')
      assert.strictEqual(result.path, '/my/path')
      assert.strictEqual(result.clientIp, '5.6.7.8')
      assert.strictEqual(result.route, '/my/{id}')
      assert.deepStrictEqual(result.pathParams, { id: '456' })
    })
    it('should parse cookies from the cookies array', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.deepStrictEqual(result.cookies, { session: 'abc', lang: 'en' })
    })
    it('should extract route from routeKey', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.route, '/my/{id}')
    })
    it('should not include route when routeKey is absent', () => {
      const event = { ...baseEvent, routeKey: undefined }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.route, undefined)
      assert.strictEqual('route' in result, false)
    })
    it('should not include route when routeKey produces an empty string', () => {
      const event = { ...baseEvent, routeKey: '' }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.route, undefined)
      assert.strictEqual('route' in result, false)
    })
    it('should not include cookies when cookies array is absent', () => {
      const event = { ...baseEvent, cookies: undefined }
      const result = extractHTTPDataFromEvent(event)
      assert.strictEqual(result.cookies, undefined)
      assert.strictEqual('cookies' in result, false)
    })
  })
  describe('ALB', () => {
    const baseEvent = {
      httpMethod: 'GET',
      path: '/alb/path',
      headers: {
        host: 'example.com',
        'x-forwarded-for': '9.8.7.6, 10.0.0.1',
        cookie: 'token=xyz',
      },
      queryStringParameters: { key: 'val' },
      body: null,
      isBase64Encoded: false,
      requestContext: {
        elb: {
          targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789:targetgroup/my-tg/abc',
        },
      },
    }
    it('should extract HTTP data correctly', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result.method, 'GET')
      assert.strictEqual(result.path, '/alb/path')
    })
    it('should extract client IP from x-forwarded-for', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.clientIp, '9.8.7.6')
    })
    it('should parse cookies from the cookie header', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.deepStrictEqual(result.cookies, { token: 'xyz' })
      assert.strictEqual(result.headers.cookie, undefined)
    })
    it('should not have route or pathParams', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.route, undefined)
      assert.strictEqual(result.pathParams, undefined)
    })
  })
  describe('Lambda Function URL', () => {
    const baseEvent = {
      version: '2.0',
      rawPath: '/url/path',
      rawQueryString: '',
      headers: { host: 'abc123.lambda-url.us-east-1.on.aws' },
      queryStringParameters: null,
      body: null,
      isBase64Encoded: false,
      cookies: ['token=xyz'],
      requestContext: {
        domainName: 'abc123.lambda-url.us-east-1.on.aws',
        http: {
          method: 'GET',
          path: '/url/path',
          sourceIp: '11.12.13.14',
        },
      },
    }
    it('should extract HTTP data correctly', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result.method, 'GET')
      assert.strictEqual(result.path, '/url/path')
      assert.strictEqual(result.clientIp, '11.12.13.14')
    })
    it('should parse cookies from the cookies array', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.deepStrictEqual(result.cookies, { token: 'xyz' })
    })
    it('should not have route', () => {
      const result = extractHTTPDataFromEvent(baseEvent)
      assert.strictEqual(result.route, undefined)
    })
  })
})
