'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage, executionAsyncResource } = require('async_hooks')

const { describe, it, beforeEach, afterEach } = require('mocha')

require('../../dd-trace/test/setup/core')
const { createLegacyScope, forkLegacyMetadata } = require('../src/legacy-scope')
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

describe('legacy store copies', () => {
  const legacyStorage = storage('legacy')

  it('copies an empty or flat store', () => {
    assert.deepStrictEqual(legacyStorage.copyStore(), {})

    const span = {}
    const store = { span }
    legacyStorage.run(store, () => {
      const copy = legacyStorage.copyStore()
      assert.notStrictEqual(copy, store)
      assert.strictEqual(copy.span, span)
    })
  })

  it('copies the active span and enumerable metadata in their visible order', () => {
    const key = Symbol('metadata')
    const span = {}
    const activation = createLegacyScope({ span: {}, request: true, [key]: true }, span)

    legacyStorage.run(activation, () => {
      const copy = legacyStorage.copyStore()
      assert.deepStrictEqual(Reflect.ownKeys(copy), Reflect.ownKeys({ span, request: true, [key]: true }))
      assert.deepStrictEqual(copy, { request: true, span, [key]: true })
      assert.strictEqual(copy.span, span)
      copy.request = false
      assert.strictEqual(legacyStorage.getStore().request, true)
    })
  })

  it('preserves an own undefined span and omits a deleted span', () => {
    const span = {}
    const scope = createLegacyScope({ request: true }, undefined)
    const activation = forkLegacyMetadata(scope, 'request', true)

    legacyStorage.run(activation, () => {
      const view = legacyStorage.getStore()

      legacyStorage.run(view, () => {
        const copy = legacyStorage.copyStore()
        assert.deepStrictEqual(copy, { request: true, span: undefined })
        assert.deepStrictEqual(copy, { ...view })

        delete view.span
        assert.deepStrictEqual(legacyStorage.copyStore(), { request: true })
        view.span = span
        assert.deepStrictEqual(legacyStorage.copyStore(), { request: true, span })
      })
    })
  })
})
