'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { afterEach, describe, it } = require('mocha')
const sinon = require('sinon')

const { extractHTTPDataFromEvent } = require('../../src/appsec/event-data-extractor')

const maxBytes = 1024 * 1024

/** @param {string} kind */
function httpEvent (kind) {
  if (kind === 'v1') return { httpMethod: 'POST', resource: '/', requestContext: { stage: 'prod' } }
  if (kind === 'alb') return { httpMethod: 'POST', requestContext: { elb: {} } }
  return {
    version: '2.0',
    rawQueryString: '',
    requestContext: {
      domainName: kind === 'url' ? 'test.lambda-url.us-east-1.on.aws' : 'example.com',
      http: { method: 'POST' },
    },
  }
}

describe('Lambda AppSec request body limits', () => {
  afterEach(() => sinon.restore())

  for (const kind of ['v1', 'v2', 'alb', 'url']) {
    for (const encoded of [false, true]) {
      describe(kind + (encoded ? ' base64' : ' raw'), () => {
        /** @param {string|null|undefined} body */
        function extract (body) {
          const event = {
            ...httpEvent(kind),
            headers: { 'Content-Type': 'text/plain' },
            body: encoded && typeof body === 'string' ? Buffer.from(body).toString('base64') : body,
            isBase64Encoded: encoded,
          }
          const result = extractHTTPDataFromEvent(event)
          assert.strictEqual(result.headers['content-type'], 'text/plain')
          return result.body
        }

        it('parses JSON at the byte limit, including without a JSON content type', () => {
          const value = 'a'.repeat(maxBytes - 2)
          assert.strictEqual(extract(JSON.stringify(value)), value)
        })

        it('omits a body one byte over the limit', () => {
          assert.strictEqual(extract(' '.repeat(maxBytes + 1)) === undefined, true)
        })

        for (const character of ['é', '😀']) {
          it('counts UTF-8 bytes for ' + character, () => {
            const count = Math.floor((maxBytes - 2) / Buffer.byteLength(character))
            const value = character.repeat(count) + 'a'.repeat((maxBytes - 2) % Buffer.byteLength(character))
            const json = JSON.stringify(value)
            assert.strictEqual(Buffer.byteLength(json), maxBytes)
            assert.strictEqual(extract(json), value)
            assert.strictEqual(extract(json + ' ') === undefined, true)
          })
        }

        it('accepts twenty nested containers and omits the twenty-first', () => {
          const allowed = '['.repeat(20) + '0' + ']'.repeat(20)
          assert.deepStrictEqual(extract(allowed), JSON.parse(allowed))
          assert.strictEqual(extract('[' + allowed + ']') === undefined, true)
          const objects = '{"key":'.repeat(20) + '0' + '}'.repeat(20)
          assert.deepStrictEqual(extract(objects), JSON.parse(objects))
          assert.strictEqual(extract('[' + objects + ']') === undefined, true)
        })

        it('ignores brackets and escaped quotes inside JSON strings', () => {
          const value = { text: '[{ "quoted": "a\\\\\\"b" } ]'.repeat(100) }
          assert.deepStrictEqual(extract(JSON.stringify(value)), value)
          const nested = '['.repeat(19) + JSON.stringify(value) + ']'.repeat(19)
          assert.deepStrictEqual(extract(nested), JSON.parse(nested))
        })

        it('retains small scalars, malformed JSON and plain-text fallback', () => {
          for (const body of ['null', 'true', 'false', '42', '"hello"', '{}', '[]']) {
            assert.deepStrictEqual(extract(body), JSON.parse(body))
          }
          for (const body of ['', 'plain text', '{"broken":', '["escaped\\\\', '[}']) {
            assert.strictEqual(extract(body), body)
          }
          assert.strictEqual(extract(null), undefined)
          assert.strictEqual(extract(undefined), undefined)
        })
      })
    }
  }

  it('rejects an oversized base64 input before decoding or parsing', () => {
    const input = {
      ...httpEvent('url'),
      body: 'A'.repeat(4 * Math.ceil(maxBytes / 3) + 1),
      isBase64Encoded: true,
    }
    const decode = sinon.spy(Buffer, 'from')
    const parse = sinon.spy(JSON, 'parse')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.notCalled(decode)
    sinon.assert.notCalled(parse)
  })

  it('checks decoded bytes when the encoded length rounds to the same base64 block', () => {
    const body = Buffer.alloc(maxBytes + 1, 32).toString('base64')
    assert.strictEqual(body.length, 4 * Math.ceil(maxBytes / 3))
    const input = { ...httpEvent('url'), body, isBase64Encoded: true }
    const parse = sinon.spy(JSON, 'parse')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.notCalled(parse)
  })

  it('checks UTF-8 replacement characters after decoding non-UTF-8 input', () => {
    const body = Buffer.alloc(Math.floor(maxBytes / 2), 255).toString('base64')
    const input = { ...httpEvent('url'), body, isBase64Encoded: true }
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
  })

  it('rejects excessive depth before parsing', () => {
    const input = { ...httpEvent('url'), body: '['.repeat(100000) + '0' + ']'.repeat(100000) }
    const parse = sinon.spy(JSON, 'parse')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.notCalled(parse)
  })

  it('contains the reported attack and wide arrays under a small heap', function () {
    this.timeout(20000)
    const script = [
      "const assert = require('node:assert/strict')",
      'const { extractHTTPDataFromEvent: extract } = require(' +
        JSON.stringify(require.resolve('../../src/appsec/event-data-extractor')) + ')',
      'const events = ' + JSON.stringify(['v1', 'v2', 'alb', 'url'].map(httpEvent)),
      'const bodies = [',
      "  '['.repeat(2500000) + '0' + ']'.repeat(2500000),",
      "  '['.repeat(2000000) + '0' + ']'.repeat(2000000),",
      "  '[' + '0,'.repeat(600000) + '0]',",
      "  '['.repeat(100000) + '0' + ']'.repeat(100000),",
      ']',
      'for (const event of events) {',
      '  for (const body of bodies) {',
      '    for (const encoded of [false, true]) {',
      '      const input = { ...event,',
      "        headers: { 'content-type': 'text/plain' },",
      "        body: encoded ? Buffer.from(body).toString('base64') : body,",
      '        isBase64Encoded: encoded,',
      '      }',
      '      assert.strictEqual(extract(input).body === undefined, true)',
      '    }',
      '  }',
      '  assert.deepStrictEqual(extract({ ...event, body: \'{"safe":true}\' }).body, { safe: true })',
      '}',
    ].join('\n')
    const result = spawnSync(process.execPath, ['--max-old-space-size=96', '--eval', script], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    assert.strictEqual(result.error, undefined)
    assert.strictEqual(result.signal, null, result.stderr)
    assert.strictEqual(result.status, 0, result.stderr)
  })
})
