'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { afterEach, describe, it } = require('mocha')
const sinon = require('sinon')

const log = require('../../../dd-trace/src/log')
const { extractHTTPDataFromEvent } = require('../../src/appsec/event-data-extractor')

const maxBytes = 1024 * 1024
const skipMessage = '[ASM] Lambda request body larger than %d bytes, skipping body inspection'

/** @param {unknown} value */
function arrayDepth (value) {
  let depth = 0
  for (; Array.isArray(value); value = value[0]) depth++
  return depth
}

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

        it('omits a body one byte over the limit and logs the skip', () => {
          const debug = sinon.spy(log, 'debug')
          assert.strictEqual(extract(' '.repeat(maxBytes)), ' '.repeat(maxBytes))
          sinon.assert.notCalled(debug)
          assert.strictEqual(extract(' '.repeat(maxBytes + 1)) === undefined, true)
          sinon.assert.calledOnceWithExactly(debug, skipMessage, maxBytes)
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

        it('parses nesting of any depth within the byte limit, leaving truncation to the WAF', () => {
          const objects = '{"key":'.repeat(21) + '0' + '}'.repeat(21)
          assert.deepStrictEqual(extract(objects), JSON.parse(objects))
          for (const depth of [21, maxBytes / 2]) {
            assert.strictEqual(arrayDepth(extract('['.repeat(depth) + ']'.repeat(depth))), depth)
          }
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
    const debug = sinon.spy(log, 'debug')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.notCalled(decode)
    sinon.assert.notCalled(parse)
    sinon.assert.calledOnceWithExactly(debug, skipMessage, maxBytes)
  })

  it('checks decoded bytes when the encoded length rounds to the same base64 block', () => {
    const body = Buffer.alloc(maxBytes + 1, 32).toString('base64')
    assert.strictEqual(body.length, 4 * Math.ceil(maxBytes / 3))
    const input = { ...httpEvent('url'), body, isBase64Encoded: true }
    const parse = sinon.spy(JSON, 'parse')
    const debug = sinon.spy(log, 'debug')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.notCalled(parse)
    sinon.assert.calledOnceWithExactly(debug, skipMessage, maxBytes)
  })

  it('checks UTF-8 replacement characters after decoding non-UTF-8 input', () => {
    const body = Buffer.alloc(Math.floor(maxBytes / 2), 255).toString('base64')
    const input = { ...httpEvent('url'), body, isBase64Encoded: true }
    const debug = sinon.spy(log, 'debug')
    assert.strictEqual(extractHTTPDataFromEvent(input).body === undefined, true)
    sinon.assert.calledOnceWithExactly(debug, skipMessage, maxBytes)
  })

  it('contains the reported attack and parses the densest accepted bodies under a small heap', function () {
    this.timeout(20000)
    const script = [
      "const assert = require('node:assert/strict')",
      'const { extractHTTPDataFromEvent: extract } = require(' +
        JSON.stringify(require.resolve('../../src/appsec/event-data-extractor')) + ')',
      'const events = ' + JSON.stringify(['v1', 'v2', 'alb', 'url'].map(httpEvent)),
      'const oversized = [',
      "  '['.repeat(2500000) + '0' + ']'.repeat(2500000),",
      "  '['.repeat(2000000) + '0' + ']'.repeat(2000000),",
      "  '[' + '0,'.repeat(600000) + '0]',",
      ']',
      // The deepest and the most object-dense JSON at exactly the byte limit.
      'const accepted = [',
      "  '['.repeat(" + maxBytes / 2 + ") + ']'.repeat(" + maxBytes / 2 + '),',
      "  '[' + '{},'.repeat(" + (maxBytes - 4) / 3 + ") + '{}]',",
      ']',
      'for (const body of accepted) assert.strictEqual(Buffer.byteLength(body), ' + maxBytes + ')',
      'for (const event of events) {',
      "  for (const [bodies, type] of [[oversized, 'undefined'], [accepted, 'object']]) {",
      '    for (const body of bodies) {',
      '      for (const encoded of [false, true]) {',
      '        const input = { ...event,',
      "          headers: { 'content-type': 'text/plain' },",
      "          body: encoded ? Buffer.from(body).toString('base64') : body,",
      '          isBase64Encoded: encoded,',
      '        }',
      '        assert.strictEqual(typeof extract(input).body, type)',
      '      }',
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
