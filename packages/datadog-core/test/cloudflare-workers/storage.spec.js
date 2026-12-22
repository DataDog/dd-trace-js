'use strict'

const assert = require('node:assert/strict')
const { setImmediate } = require('node:timers/promises')

const { beforeEach, describe, it } = require('mocha')

require('../../../dd-trace/test/setup/core')

const { WorkersStorage, runInOwnContext, withOwnContext } = require('../../src/cloudflare-workers/storage')

describe('cloudflare-workers/storage', () => {
  let storage

  beforeEach(() => {
    storage = new WorkersStorage()
  })

  describe('WorkersStorage', () => {
    it('runs a function with a store, its arguments and its result', async () => {
      const result = storage.run('foo', (...args) => [storage.getStore(), ...args], 1, 2)

      assert.deepStrictEqual(result, ['foo', 1, 2])
      assert.strictEqual(storage.getStore(), undefined)
    })

    it('keeps the store across asynchronous operations', async () => {
      await storage.run('foo', async () => {
        await setImmediate()
        assert.strictEqual(storage.getStore(), 'foo')
      })
    })

    it('replaces the store of the active context', async () => {
      await storage.run('foo', async () => {
        storage.enterWith('bar')
        assert.strictEqual(storage.getStore(), 'bar')

        await setImmediate()
        assert.strictEqual(storage.getStore(), 'bar')

        storage.enterWith(undefined)
        assert.strictEqual(storage.getStore(), undefined)
      })
    })

    it('restores the previous store after a nested run', () => {
      storage.run('foo', () => {
        assert.throws(() => storage.run('bar', () => {
          storage.enterWith('baz')
          throw new Error('boom')
        }), { message: 'boom' })

        assert.strictEqual(storage.getStore(), 'foo')
      })
    })

    it('does nothing when entering a store outside of a run', () => {
      storage.enterWith('foo')

      assert.strictEqual(storage.getStore(), undefined)
    })

    it('keeps the stores of every storage apart', () => {
      const other = new WorkersStorage()

      storage.run('foo', () => {
        other.run('bar', () => {
          storage.enterWith('baz')

          assert.strictEqual(storage.getStore(), 'baz')
          assert.strictEqual(other.getStore(), 'bar')
        })

        assert.strictEqual(storage.getStore(), 'foo')
        assert.strictEqual(other.getStore(), undefined)
      })
    })

    it('recovers a store through its handle from another context', () => {
      const store = {}
      const handle = storage.run(store, () => storage.getHandle())

      assert.strictEqual(storage.getStore(handle), store)
      storage.run({}, () => assert.strictEqual(storage.getStore(handle), store))
    })
  })

  describe('runInOwnContext', () => {
    it('starts with the current stores and keeps later ones from crossing', async () => {
      const other = new WorkersStorage()

      await storage.run('foo', () => other.run('bar', async () => {
        const inner = runInOwnContext(async () => {
          assert.strictEqual(storage.getStore(), 'foo')
          assert.strictEqual(other.getStore(), 'bar')

          storage.enterWith('inner')
          await setImmediate()
          assert.strictEqual(storage.getStore(), 'inner')
        })
        assert.strictEqual(storage.getStore(), 'foo')

        storage.enterWith('outer')
        await inner
        assert.strictEqual(storage.getStore(), 'outer')
      }))
    })

    it('creates a context where there is none', () => {
      runInOwnContext(() => {
        storage.enterWith('foo')
        assert.strictEqual(storage.getStore(), 'foo')
      })

      assert.strictEqual(storage.getStore(), undefined)
    })
  })

  it('wraps a function to run every call in a context of its own', () => {
    const receiver = {
      name: 'receiver',
      enter: withOwnContext(function (store, suffix) {
        const previous = storage.getStore()
        storage.enterWith(store)
        return [this.name, previous, storage.getStore() + suffix]
      }),
    }

    storage.run('foo', () => {
      assert.deepStrictEqual(receiver.enter('bar', '!'), ['receiver', 'foo', 'bar!'])
      assert.deepStrictEqual(receiver.enter('baz', '?'), ['receiver', 'foo', 'baz?'])
      assert.strictEqual(storage.getStore(), 'foo')
    })
  })
})
