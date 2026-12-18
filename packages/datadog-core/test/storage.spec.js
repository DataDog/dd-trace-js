'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage, executionAsyncResource } = require('node:async_hooks')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')

require('../../dd-trace/test/setup/core')
const { storage, isACFActive } = require('../src/storage')

describe('storage', () => {
  let testStorage
  let testStorage2

  beforeEach(() => {
    testStorage = storage('test')
    testStorage2 = storage('test2')
  })

  afterEach(() => {
    testStorage.enterWith(undefined)
    testStorage2.enterWith(undefined)
  })

  it('should enter a store', done => {
    const store = 'foo'

    testStorage.enterWith(store)

    setImmediate(() => {
      assert.strictEqual(testStorage.getStore(), store)
      done()
    })
  })

  it('should enter stores by namespace', done => {
    const store = 'foo'
    const store2 = 'bar'

    testStorage.enterWith(store)
    testStorage2.enterWith(store2)

    setImmediate(() => {
      assert.strictEqual(testStorage.getStore(), store)
      assert.strictEqual(testStorage2.getStore(), store2)
      done()
    })
  })

  it('should return the same storage for a namespace', () => {
    assert.strictEqual(storage('test'), testStorage)
  })

  it('should not have its store referenced by the underlying async resource', () => {
    const resource = executionAsyncResource()

    testStorage.enterWith({ internal: 'internal' })

    for (const sym of Object.getOwnPropertySymbols(resource)) {
      if (sym.toString() === 'Symbol(kResourceStore)' && resource[sym]) {
        assert.ok(!('internal' in resource[sym]))
      }
    }
  })

  it('should recover a stashed store via its handle from another context', () => {
    const store = { span: 'first' }

    testStorage.enterWith(store)
    const handle = testStorage.getHandle()
    testStorage.enterWith({ span: 'second' })

    assert.strictEqual(testStorage.getStore(handle), store)
    assert.deepStrictEqual(testStorage.getStore(), { span: 'second' })
  })

  it('should expose the entered store noop flag through the handle', () => {
    testStorage.enterWith({ noop: true })
    assert.strictEqual(testStorage.getHandle()?.noop, true)

    testStorage.enterWith({ span: 'x' })
    assert.strictEqual(testStorage.getHandle()?.noop, undefined)
  })

  it('keeps an async_hooks store private and resolves only its own handles', function () {
    if (isACFActive) {
      this.skip()
    }

    const store = { noop: true, requestMarker: 'private request data' }
    testStorage.enterWith(store)
    const handle = testStorage.getHandle()
    store.noop = false

    assert.deepStrictEqual(Reflect.ownKeys(handle), ['noop'])
    assert.strictEqual(handle.noop, true)
    assert.doesNotMatch(inspect(handle, { showHidden: true }), /requestMarker|private request data/)
    assert.strictEqual(testStorage2.getStore(handle), store)
    assert.strictEqual(testStorage.getStore(() => {}), undefined)
    assert.strictEqual(testStorage.getStore(Object.create(Object.getPrototypeOf(handle))), undefined)
    const proxy = new Proxy(handle, {
      get () { assert.fail('reading an unknown handle') },
      getPrototypeOf () { assert.fail('inspecting an unknown handle') },
    })
    assert.strictEqual(testStorage.getStore(proxy), undefined)

    Object.setPrototypeOf(handle, null)
    assert.strictEqual(testStorage.getStore(handle), store)
  })

  it('should report no store once entered with undefined', () => {
    testStorage.enterWith({ span: 'x' })
    testStorage.enterWith(undefined)

    assert.strictEqual(testStorage.getStore(), undefined)
  })

  it('should guard missing trigger resources for every legacy AsyncLocalStorage', () => {
    assert.strictEqual(Object.hasOwn(testStorage.constructor.prototype, '_propagate'), false)

    if (isACFActive) {
      assert.strictEqual(testStorage._propagate, AsyncLocalStorage.prototype._propagate)
      return
    }

    const nativeStorage = new AsyncLocalStorage()
    nativeStorage.enterWith('native')

    testStorage._propagate({}, undefined, 'PROMISE')
    nativeStorage._propagate({}, undefined, 'PROMISE')
  })
})
