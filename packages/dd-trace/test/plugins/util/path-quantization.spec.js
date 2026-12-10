'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')

require('../../setup/core')

describe('plugins/util/path-quantization', () => {
  let quantizePath
  let clientResourceName

  beforeEach(() => {
    ;({ quantizePath, clientResourceName } = require('../../../src/plugins/util/path-quantization'))
  })

  describe('preserved segments', () => {
    it('keeps segments made only of letters', () => {
      assert.strictEqual(quantizePath('/users'), '/users')
      assert.strictEqual(quantizePath('/api/users/profile'), '/api/users/profile')
    })

    it('keeps hyphens and underscores', () => {
      assert.strictEqual(quantizePath('/service-order/lot_details'), '/service-order/lot_details')
    })

    it('keeps API version segments', () => {
      assert.strictEqual(quantizePath('/v1/users'), '/v1/users')
      assert.strictEqual(quantizePath('/v42/users'), '/v42/users')
    })

    it('does not treat an arbitrary letter-digit segment as a version', () => {
      assert.strictEqual(quantizePath('/x1/users'), '/*/users')
      assert.strictEqual(quantizePath('/v1beta/users'), '/*/users')
    })
  })

  describe('replaced segments', () => {
    it('replaces segments containing digits', () => {
      assert.strictEqual(quantizePath('/users/12345'), '/users/*')
      assert.strictEqual(quantizePath('/notes/L/31300769'), '/notes/L/*')
    })

    it('replaces segments containing special characters', () => {
      assert.strictEqual(quantizePath('/users/john.smith@example.com'), '/users/*')
      assert.strictEqual(quantizePath('/search/hello%20world'), '/search/*')
    })

    it('replaces segments containing non-ASCII characters', () => {
      assert.strictEqual(quantizePath('/articles/café'), '/articles/*')
    })

    it('replaces every offending segment independently', () => {
      assert.strictEqual(quantizePath('/v1/lots/8675309/photos/abc123'), '/v1/lots/*/photos/*')
    })
  })

  describe('structure', () => {
    it('returns / for an empty or root path', () => {
      assert.strictEqual(quantizePath(''), '/')
      assert.strictEqual(quantizePath('/'), '/')
      assert.strictEqual(quantizePath(undefined), '/')
    })

    it('roots a relative path', () => {
      assert.strictEqual(quantizePath('users/123'), '/users/*')
    })

    it('preserves a trailing slash', () => {
      assert.strictEqual(quantizePath('/users/123/'), '/users/*/')
    })

    it('preserves empty interior segments', () => {
      assert.strictEqual(quantizePath('/users//123'), '/users//*')
    })
  })

  describe('idempotency', () => {
    it('is a no-op when re-quantizing an already quantized path', () => {
      const once = quantizePath('/v1/lots/8675309/photos/abc123')

      assert.strictEqual(quantizePath(once), once)
    })

    it('treats a literal `?` as an ordinary special character', () => {
      assert.strictEqual(quantizePath('/users/?/view'), '/users/*/view')
    })
  })

  describe('percent-decoding', () => {
    it('keeps a segment that is unremarkable once decoded', () => {
      assert.strictEqual(quantizePath('/%68ello/123'), '/hello/*')
      assert.strictEqual(quantizePath('/user%2dsettings/123'), '/user-settings/*')
      assert.strictEqual(quantizePath('/v1/%41BC'), '/v1/ABC')
      assert.strictEqual(quantizePath('/static/v2/%75sers/%76%31/photos//123/'), '/static/v2/users/v1/photos//*/')
    })

    // Decoding the whole path first would turn this into `/files/a/b`, inventing
    // a segment boundary the request never had and leaving the value unquantized.
    // dd-trace-rb (v2.47.0) does decode the whole path, so this is the one input
    // where the two tracers intentionally differ.
    it('does not let an encoded slash create a segment boundary', () => {
      assert.strictEqual(quantizePath('/files/a%2Fb'), '/files/*')
    })

    it('replaces a segment that is still special once decoded', () => {
      assert.strictEqual(quantizePath('/search/hello%20world'), '/search/*')
      assert.strictEqual(quantizePath('/articles/caf%C3%A9'), '/articles/*')
      assert.strictEqual(quantizePath('/users/%31%32%33'), '/users/*')
    })

    it('decodes later escapes after replacing a segment with an invalid prefix', () => {
      assert.strictEqual(quantizePath('/api/v12x%41/%76%32/%68ealth'), '/api/*/v2/health')
    })

    it('replaces segments containing invalid escapes', () => {
      assert.strictEqual(quantizePath('/a%ZZb/users'), '/*/users')
      assert.strictEqual(quantizePath('/users/%'), '/users/*')
      assert.strictEqual(quantizePath('/users/%4'), '/users/*')
      assert.strictEqual(quantizePath('/users/%2G/%41BC'), '/users/*/ABC')
    })
  })

  describe('clientResourceName', () => {
    it('returns the bare method when disabled', () => {
      assert.strictEqual(clientResourceName('GET', '/users/123', false), 'GET')
      assert.strictEqual(clientResourceName('GET', '/users/123', undefined), 'GET')
    })

    it('appends the quantized path when enabled', () => {
      assert.strictEqual(clientResourceName('POST', '/users/123', true), 'POST /users/*')
      assert.strictEqual(clientResourceName('GET', '/health/status', true), 'GET /health/status')
      assert.strictEqual(clientResourceName('GET', 'users/123', true), 'GET /users/*')
      assert.strictEqual(clientResourceName('GET', 'health/status', true), 'GET /health/status')
      assert.strictEqual(clientResourceName('GET', 'home/status', true), 'GET /home/status')
      assert.strictEqual(clientResourceName('GET', '', true), 'GET /')
    })

    it('uses the raw path from an absolute-form request target', () => {
      assert.strictEqual(clientResourceName('GET', 'HTTPS://[::1]:8443/files/a%2Fb', true), 'GET /files/*')
      assert.strictEqual(clientResourceName('GET', 'http://example.test', true), 'GET /')
    })

    it('omits IP authorities and replaces IP address segments', () => {
      assert.strictEqual(clientResourceName('GET', 'http://192.0.2.1/ip/198.51.100.1', true), 'GET /ip/*')
      assert.strictEqual(clientResourceName('GET', 'http://[2001:db8::1]/ip/2001:db8::2', true), 'GET /ip/*')
      assert.strictEqual(clientResourceName('GET', '/ip/%5B2001%3Adb8%3A%3A2%5D', true), 'GET /ip/*')
      assert.strictEqual(clientResourceName('CONNECT', '[2001:db8::1]:443', true), 'CONNECT')
    })

    it('quantizes the path of an extended CONNECT request', () => {
      assert.strictEqual(clientResourceName('CONNECT', '/tunnel/123', true), 'CONNECT /tunnel/*')
    })
  })
})
