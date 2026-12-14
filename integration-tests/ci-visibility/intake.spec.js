'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const sinon = require('sinon')

const { FakeCiVisIntake } = require('../ci-visibility-intake')

describe('FakeCiVisIntake', () => {
  it('should reject with a timeout error and remove the listener', async () => {
    const intake = new FakeCiVisIntake()

    await assert.rejects(
      intake.assertPayloadReceived(() => {}, undefined, 5),
      {
        message: 'Timeout',
      }
    )
    assert.strictEqual(intake.listenerCount('message'), 0)
  })

  it('should resolve when a matching payload satisfies the assertion', async () => {
    const intake = new FakeCiVisIntake()
    const payloadPromise = intake.assertPayloadReceived(({ payload }) => {
      assert.deepStrictEqual(payload, { ok: true })
      return payload.ok
    }, ({ url }) => url === '/expected')

    intake.emit('message', {
      payload: { ok: true },
      url: '/expected',
    })

    assert.strictEqual(await payloadPromise, true)
    assert.strictEqual(intake.listenerCount('message'), 0)
  })

  it('should propagate assertion failures and remove the listener', async () => {
    const intake = new FakeCiVisIntake()
    let calls = 0
    const payloadPromise = intake.assertPayloadReceived(() => {
      calls++
      throw new Error('assertion boom')
    }, ({ url }) => url === '/expected')

    intake.emit('message', { payload: {}, url: '/expected' })
    intake.emit('message', { payload: {}, url: '/expected' })

    await assert.rejects(payloadPromise, { message: 'assertion boom' })
    assert.strictEqual(calls, 1)
    assert.strictEqual(intake.listenerCount('message'), 0)
  })

  it('should cancel pending and post-stop assertPayloadReceived waits without unhandledRejection', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const intake = new FakeCiVisIntake()
    let calls = 0
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      const awaitedWait = intake.assertPayloadReceived(() => { calls++ }, null, 60_000)
      intake.assertPayloadReceived(() => { calls++ }, null, 60_000)

      assert.strictEqual(clock.countTimers(), 2)
      await intake.stop()
      assert.strictEqual(clock.countTimers(), 0)
      assert.strictEqual(intake.listenerCount('message'), 0)

      await assert.rejects(awaitedWait, /FakeCiVisIntake stopped/)
      intake.assertPayloadReceived(() => { calls++ }, null, 60_000)

      await clock.tickAsync(60_000)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(calls, 0)
      assert.deepStrictEqual(unhandledRejections, [])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      clock.restore()
    }
  })

  it('should skip queued assertPayloadReceived callback when cancelled before it runs', async () => {
    const intake = new FakeCiVisIntake()
    let calls = 0
    const waitPromise = intake.assertPayloadReceived(() => {
      calls++
    }, ({ url }) => url === '/expected', 60_000)

    intake.emit('message', { payload: { ok: true }, url: '/expected' })
    intake.cancelPendingWaits()

    await assert.rejects(waitPromise, /FakeCiVisIntake stopped/)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(calls, 0)
    assert.strictEqual(intake.listenerCount('message'), 0)
  })
})
