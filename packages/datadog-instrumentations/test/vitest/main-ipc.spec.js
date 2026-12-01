'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const proxyquire = require('proxyquire').noPreserveCache()

const { VITEST_WORKER_TRACE_PAYLOAD_CODE } = require('../../../dd-trace/src/plugins/util/test')

describe('vitest main IPC guards', () => {
  it('ignores non-object IPC messages in TinyPool and pool worker listeners', async () => {
    const hooks = []
    const reportedTraces = []
    const realInstrument = require('../../src/helpers/instrument')
    const realVitestUtil = require('../../src/vitest-util')

    proxyquire('../../src/vitest-main', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
      './vitest-util': {
        ...realVitestUtil,
        workerReportTraceCh: {
          publish (payload) { reportedTraces.push(payload) },
        },
      },
    })

    // TinyPool threadHandler path (Vitest <4)
    class TinyPool {
      constructor () {
        this.threads = []
      }

      async run () {
        return 'ok'
      }
    }
    const tinyPoolHook = hooks.find(({ target }) => target.name === 'tinypool').hook
    const DatadogTinyPool = tinyPoolHook(TinyPool)
    const workerProcess = new EventEmitter()
    const pool = new DatadogTinyPool()
    pool.threads.push({ runtime: 'child_process', process: workerProcess })
    await pool.run()

    for (const invalidMessage of [null, undefined, 'hello', 42, true]) {
      workerProcess.emit('message', invalidMessage)
    }
    workerProcess.emit('message', {
      __tinypool_worker_message__: true,
      interprocessCode: VITEST_WORKER_TRACE_PAYLOAD_CODE,
      data: [{ name: 'vitest.test' }],
    })
    assert.strictEqual(reportedTraces.length, 1)

    // ForksPoolWorker/ThreadsPoolWorker getWrappedOn path (Vitest >=4)
    class ForksPoolWorker extends EventEmitter {
      start () {}
    }
    class ThreadsPoolWorker extends EventEmitter {
      start () {}
    }
    const poolWorkerHook = hooks.find(({ target }) =>
      target.filePattern === 'dist/chunks/index.*' && target.versions[0] === '>=5.0.0'
    ).hook
    poolWorkerHook({ ForksPoolWorker, ThreadsPoolWorker }, '5.0.4')

    const forksWorker = new ForksPoolWorker()
    const forwarded = []
    forksWorker.on('message', message => forwarded.push(message))

    for (const nonDatadogMessage of [null, undefined, 'hello', 42, { type: 'Buffer', data: [1, 2] }]) {
      forksWorker.emit('message', nonDatadogMessage)
    }
    assert.strictEqual(forwarded.length, 5)

    forksWorker.emit('message', [VITEST_WORKER_TRACE_PAYLOAD_CODE, [{ name: 'vitest.test.v5' }]])
    assert.strictEqual(forwarded.length, 5)
    assert.strictEqual(reportedTraces.length, 2)
  })
})
