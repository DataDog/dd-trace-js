'use strict'

// Source assertions from datadog-lambda-js src/utils/tag-object.spec.ts at da9fc3c0.

const assert = require('node:assert/strict')

const { afterEach, describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')

const log = require('../../dd-trace/src/log')
const { tagObject } = require('../src/payload')
describe('tagObject', () => {
  const setTag = sinon.stub()
  beforeEach(() => {
    setTag.resetHistory()
  })
  it('tags something simple', () => {
    const span = {
      setTag,
    }
    tagObject(span, 'lambda_payload', { request: { myKey: 'myValue' } })
    sinon.assert.calledWithExactly(setTag, 'lambda_payload.request.myKey', 'myValue')
  })
  it('tags complex objects', () => {
    const span = {
      setTag,
    }
    tagObject(span, 'lambda_payload', {
      request: {
        keyOne: 'foobar',
        myObject: {
          anotherKey: ['array', 'of', 'values'],
          nestedBoolean: false,
        },
        val: null,
        number: 1,
        aBoolean: true,
      },
    })
    assert.deepStrictEqual(setTag.args, [
      ['lambda_payload.request.keyOne', 'foobar'],
      ['lambda_payload.request.myObject.anotherKey.0', 'array'],
      ['lambda_payload.request.myObject.anotherKey.1', 'of'],
      ['lambda_payload.request.myObject.anotherKey.2', 'values'],
      ['lambda_payload.request.myObject.nestedBoolean', 'false'],
      ['lambda_payload.request.val', null],
      ['lambda_payload.request.number', '1'],
      ['lambda_payload.request.aBoolean', 'true'],
    ])
  })
  it('tags arrays of objects', () => {
    const span = {
      setTag,
    }
    tagObject(span, 'lambda_payload', {
      request: {
        vals: [{ thingOne: 1 }, { thingTwo: 2 }],
      },
    })
    assert.deepStrictEqual(setTag.args, [
      ['lambda_payload.request.vals.0.thingOne', '1'],
      ['lambda_payload.request.vals.1.thingTwo', '2'],
    ])
  })
  it('tags reach max depth', () => {
    const span = {
      setTag,
    }
    tagObject(span, 'function.request', {
      hello: 'world',
      level1_undefined: undefined, //  payload won't include this
      level1_empty_func: () => { }, //  payload won't include this
      level2_empty_obj: {},
      level1_null: null,
      level1: {
        level2_dict: {
          level3: 3,
        },
        level2_list: [null, true, 'nice', { l3: 'v3' }],
        level2_bool: true,
        level2_int: 2,
        level2_undefined: undefined, //  payload won't include this
        level2_empty_func: () => { }, //  payload won't include this
        level2_null: null,
        level2_empty_obj: {},
      },
      vals: [{ thingOne: 1 }, { thingTwo: 2 }],
    }, 0, 2)
    assert.deepStrictEqual(setTag.args, [
      ['function.request.hello', 'world'],
      ['function.request.level1_null', null],
      ['function.request.level1.level2_dict', '{"level3":3}'],
      ['function.request.level1.level2_list', '[null,true,"nice",{"l3":"v3"}]'],
      ['function.request.level1.level2_bool', 'true'],
      ['function.request.level1.level2_int', '2'],
      ['function.request.level1.level2_null', null],
      ['function.request.level1.level2_empty_obj', '{}'],
      ['function.request.vals.0', '{"thingOne":1}'],
      ['function.request.vals.1', '{"thingTwo":2}'],
    ])
  })
  it('handles circular objects', () => {
    const span = {
      setTag,
    }
    const obj = {
      key: 'value',
      array: [],
    }
    obj.array.push(obj)
    tagObject(span, 'lambda_payload', { request: obj }, 1)
    assert.deepStrictEqual(setTag.args, [
      ['lambda_payload.request.key', 'value'],
      ['lambda_payload.request.array.0.key', 'value'],
      ['lambda_payload.request.array.0.array.0.key', 'value'],
      ['lambda_payload.request.array.0.array.0.array.0.key', 'value'],
    ])
  })
  it('redacts common secret keys', () => {
    const span = {
      setTag,
    }
    tagObject(span, 'lambda_payload', { request: { headers: { authorization: 'myValue' } } })
    sinon.assert.calledWithExactly(setTag, 'lambda_payload.request.headers.authorization', 'redacted')
  })
  for (const [length, expectedLength] of [[4999, 4999], [5000, 5000], [5001, 5000]]) {
    it(`preserves the source truncation boundary at ${length} characters`, () => {
      const span = { setTag }
      tagObject(span, 'function.request.value', 'x'.repeat(length))
      sinon.assert.calledOnceWithExactly(setTag, 'function.request.value', 'x'.repeat(expectedLength))
    })
  }
  describe('oversized strings', () => {
    const maxBytes = 1024 * 1024
    const field = 'a'.repeat(maxBytes - '{"password":"hunter2","field":""}'.length)
    const body = JSON.stringify({ password: 'hunter2', field })
    afterEach(() => sinon.restore())
    it('parses and redacts a JSON string at the byte limit', () => {
      assert.strictEqual(Buffer.byteLength(body), maxBytes)
      tagObject({ setTag }, 'function.request.body', body)
      assert.deepStrictEqual(setTag.args, [
        ['function.request.body.password', 'redacted'],
        ['function.request.body.field', field.slice(0, 5000)],
      ])
    })
    it('omits a string one byte over the limit without parsing it', () => {
      const parse = sinon.spy(JSON, 'parse')
      const debug = sinon.spy(log, 'debug')
      tagObject({ setTag }, 'function.request.body', body + ' ')
      sinon.assert.notCalled(parse)
      sinon.assert.notCalled(setTag)
      sinon.assert.calledOnceWithExactly(debug,
        'Lambda payload string larger than %d bytes, omitting it from span tags', maxBytes)
    })
    it('keeps tagging the fields beside an omitted string', () => {
      tagObject({ setTag }, 'function.request', { body: body + ' ', headers: { authorization: 'Bearer abc' } })
      assert.deepStrictEqual(setTag.args, [['function.request.headers.authorization', 'redacted']])
    })
  })
})
