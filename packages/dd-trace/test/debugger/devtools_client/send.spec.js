'use strict'

const assert = require('node:assert/strict')
const { hostname: getHostname } = require('node:os')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { DEFAULT_QUEUE_MAX_BYTES, MAX_MESSAGE_LENGTH } = require('../../../src/debugger/constants')
const { DROPPED_REASON, EVENT_TYPE, INCOMPLETE_REASON } = require('../../../src/debugger/guardrail-metrics')
const JSONBuffer = require('../../../src/debugger/devtools_client/json-buffer')
const { version: debuggerVersion } = require('../../../../../package.json')
const { getRequestOptions } = require('./utils')

require('../../setup/mocha')

const env = 'my-env'
const version = 'my-version'
const service = 'my-service'
const commitSHA = 'my-commit-sha'
const repositoryUrl = 'my-repository-url'
const url = 'my-url'
const ddsource = 'dd_debugger'
const hostname = getHostname()
const message = 'my-message'
const logger = { logger: true }
const dd = { dd: true }
const snapshot = { snapshot: true, timestamp: 1_700_000_000_000, probe: { id: 'my-probe-id' } }
const MAX_LOG_PAYLOAD_SIZE_BYTES = 1024 * 1024 - 4 * 1024 // Mirrors the limit in send.js

describe('input message http requests', function () {
  /** @type {sinon.SinonFakeTimers} */
  let clock
  /** @type {typeof import('../../../src/debugger/devtools_client/send')} */
  let send
  /** @type {sinon.SinonSpy} */
  let request
  /** @type {sinon.SinonSpy} */
  let jsonBufferWrite
  /** @type {typeof JSONBuffer} */
  let JSONBufferSpy
  /** @type {sinon.SinonStub} */
  let pruneSnapshotStub
  /** @type {{ captureIncomplete: sinon.SinonStub, eventDropped: sinon.SinonStub, '@noCallThru': boolean }} */
  let guardrailMetrics

  beforeEach(function () {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })

    request = sinon.spy()
    request['@noCallThru'] = true

    pruneSnapshotStub = sinon.stub()
    pruneSnapshotStub['@noCallThru'] = true

    guardrailMetrics = { captureIncomplete: sinon.stub(), eventDropped: sinon.stub(), '@noCallThru': true }

    JSONBufferSpy = class JSONBufferSpy extends JSONBuffer {
      /** @param {ConstructorParameters<typeof JSONBuffer>} args */
      constructor (...args) {
        super(...args)
        jsonBufferWrite = sinon.spy(this, 'write')
      }
    }

    send = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock(),
      './json-buffer': JSONBufferSpy,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })
  })

  afterEach(function () {
    clock.restore()
  })

  it('should buffer instead of calling request directly', function () {
    send(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    sinon.assert.notCalled(request)
    sinon.assert.calledOnceWithMatch(jsonBufferWrite, JSON.stringify(getPayload()))
  })

  it('should call request with the expected payload once the buffer is flushed', function (done) {
    send('message-1', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    send('message-2', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    send('message-3', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    sinon.assert.notCalled(request)

    clock.tick(1000)

    sinon.assert.calledOnceWithMatch(request, JSON.stringify([
      getPayload('message-1'),
      getPayload('message-2'),
      getPayload('message-3'),
    ]))

    const opts = getRequestOptions(request)
    assert.strictEqual(opts.method, 'POST')
    assert.strictEqual(opts.path,
      '/debugger/v2/input?ddtags=' +
        `env%3A${env}%2C` +
        `version%3A${version}%2C` +
        `debugger_version%3A${debuggerVersion}%2C` +
        `host_name%3A${hostname}%2C` +
        `git.commit.sha%3A${commitSHA}%2C` +
        `git.repository_url%3A${repositoryUrl}`)

    done()
  })

  it('should drop tag values containing commas', function (done) {
    const logStub = {
      debug: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
      '@noCallThru': true,
    }

    const sendWithInvalidTag = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock({ repositoryUrl: 'my-repository-url,forged:value' }),
      './json-buffer': JSONBuffer,
      './log': logStub,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendWithInvalidTag(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)

    sinon.assert.calledOnce(request)
    sinon.assert.calledOnceWithExactly(logStub.warn,
      '[debugger:devtools_client] Skipping invalid tag value for %s',
      'git.repository_url')

    const opts = getRequestOptions(request)
    assert.strictEqual(opts.path,
      '/debugger/v2/input?ddtags=' +
        `env%3A${env}%2C` +
        `version%3A${version}%2C` +
        `debugger_version%3A${debuggerVersion}%2C` +
        `host_name%3A${hostname}%2C` +
        `git.commit.sha%3A${commitSHA}`)

    done()
  })

  it('should coerce non-string tag values to strings', function (done) {
    const sendWithNumericTag = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock({ commitSHA: 123 }),
      './json-buffer': JSONBuffer,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendWithNumericTag(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)

    sinon.assert.calledOnce(request)
    const opts = getRequestOptions(request)
    assert.ok(
      opts.path.includes('git.commit.sha%3A123'),
      `Expected path to include git.commit.sha%3A123 but got ${opts.path}`
    )

    done()
  })

  it('should use /debugger/v2/input when configured', function (done) {
    // Create a new send module with v2 endpoint configured
    const sendV2 = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock({ inputPath: '/debugger/v2/input' }),
      './json-buffer': JSONBuffer,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendV2(message, logger, dd, snapshot)
    clock.tick(1000)

    sinon.assert.calledOnce(request)
    const opts = getRequestOptions(request)
    assert.strictEqual(opts.method, 'POST')
    assert.match(
      opts.path,
      /^\/debugger\/v2\/input\?ddtags=/,
      `Expected path to start with /debugger/v2/input?ddtags= but got ${opts.path}`
    )

    done()
  })

  it('should send directly to the debugger intake in agentless mode', function () {
    const sendAgentless = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock({
        agentless: true,
        inputPath: '/api/v2/debugger',
        runtimeId: 'test-runtime-id',
        url: new URL('https://debugger-intake.us3.datadoghq.com'),
      }),
      './json-buffer': JSONBuffer,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendAgentless(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)

    sinon.assert.calledOnce(request)
    const options = getRequestOptions(request)
    assert.match(options.path, /^\/api\/v2\/debugger\?ddtags=/)
    assert.match(options.path, /runtime_id%3Atest-runtime-id/)
    assert.strictEqual(/** @type {URL} */ (options.url).href, 'https://debugger-intake.us3.datadoghq.com/')
    assert.strictEqual(Object.hasOwn(options.headers, 'DD-API-KEY'), false)
    assert.strictEqual(options.headers['DD-EVP-ORIGIN'], 'agent-debugger')
    assert.strictEqual(Object.hasOwn(options, 'agent'), false)
  })

  it('should fallback to /debugger/v1/diagnostics on 404 from v2 endpoint', function (done) {
    const queueMaxBytes = Buffer.byteLength(JSON.stringify(getPayload())) + 2
    const configStub = createConfigMock({
      inputPath: '/debugger/v2/input',
      queueMaxBytes,
    })

    // Mock request to return 404 on first call (v2), then succeed on second call (diagnostics)
    let callCount = 0
    const requestWith404 = sinon.spy((payload, opts, callback) => {
      if (++callCount === 1) {
        // First call to v2 - return 404
        callback(new Error('404'), null, 404)
      } else {
        // Second call to diagnostics - succeed
        callback(null)
      }
    })
    requestWith404['@noCallThru'] = true

    const sendV2 = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': configStub,
      './json-buffer': JSONBufferSpy,
      '../../exporters/common/request': requestWith404,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendV2(message, logger, dd, snapshot)
    clock.tick(1000)

    // Should have been called twice: once with v2 (404), once with diagnostics (success)
    sinon.assert.calledTwice(requestWith404)

    const firstCallOpts = requestWith404.getCall(0).args[1]
    assert.match(
      firstCallOpts.path,
      /^\/debugger\/v2\/input\?ddtags=/,
      `First call should use v2 endpoint but got ${firstCallOpts.path}`
    )

    const secondCallOpts = requestWith404.getCall(1).args[1]
    assert.match(
      secondCallOpts.path,
      /^\/debugger\/v1\/diagnostics\?ddtags=/,
      `Second call should fallback to diagnostics endpoint but got ${secondCallOpts.path}`
    )

    // Verify config was updated to diagnostics
    assert.strictEqual(configStub.inputPath, '/debugger/v1/diagnostics')

    // The fallback completion releases the first payload, allowing another maximum-sized payload to be sent
    sendV2(message, logger, dd, snapshot)
    clock.tick(1000)
    sinon.assert.calledThrice(requestWith404)
    sinon.assert.notCalled(guardrailMetrics.eventDropped)

    done()
  })

  it('should stick with diagnostics endpoint after fallback', function (done) {
    const configStub = createConfigMock({ inputPath: '/debugger/v2/input' })

    // Mock request to return 404 on first flush, then succeed on subsequent calls
    let callCount = 0
    const requestWith404 = sinon.spy((payload, opts, callback) => {
      if (++callCount === 1) {
        // First call to v2 - return 404
        callback(new Error('404'), null, 404)
      } else {
        // All subsequent calls succeed
        callback(null)
      }
    })
    requestWith404['@noCallThru'] = true

    const sendV2 = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': configStub,
      './json-buffer': JSONBuffer,
      '../../exporters/common/request': requestWith404,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    // First send - should trigger v2 → diagnostics fallback
    sendV2({ message: 1 }, logger, dd, snapshot)
    clock.tick(1000)

    // Second send - should use diagnostics directly (no fallback)
    sendV2({ message: 2 }, logger, dd, snapshot)
    clock.tick(1000)

    // Should have been called 3 times total:
    // 1. First flush with v2 (404)
    // 2. First flush retry with diagnostics (success)
    // 3. Second flush with diagnostics (success)
    sinon.assert.calledThrice(requestWith404)

    const thirdCallOpts = requestWith404.getCall(2).args[1]
    assert.match(
      thirdCallOpts.path,
      /^\/debugger\/v1\/diagnostics\?ddtags=/,
      `Third call should stick with diagnostics endpoint but got ${thirdCallOpts.path}`
    )

    done()
  })

  it('should resend every payload that was in flight to v2 when the first 404 arrived', function () {
    // Room for exactly two payloads in flight, as every message in this test serializes to the same length
    const queueMaxBytes = 2 * (Buffer.byteLength(JSON.stringify(getPayload('message-1'))) + 2)
    const configStub = createConfigMock({ inputPath: '/debugger/v2/input', queueMaxBytes })
    const logStub = { debug: sinon.stub(), error: sinon.stub(), warn: sinon.stub(), '@noCallThru': true }

    const sendV2 = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': configStub,
      './json-buffer': JSONBuffer,
      './log': logStub,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    // Flush two payloads to v2 before either response arrives
    sendV2('message-1', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)
    sendV2('message-2', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)
    sinon.assert.calledTwice(request)
    assertRequest(0, '/debugger/v2/input', 'message-1')
    assertRequest(1, '/debugger/v2/input', 'message-2')

    request.getCall(0).args[2](new Error('404'), null, 404)
    request.getCall(1).args[2](new Error('404'), null, 404)

    sinon.assert.callCount(request, 4)
    assertRequest(2, '/debugger/v1/diagnostics', 'message-1')
    assertRequest(3, '/debugger/v1/diagnostics', 'message-2')
    sinon.assert.calledOnce(logStub.warn)
    sinon.assert.notCalled(logStub.error)
    assert.strictEqual(configStub.inputPath, '/debugger/v1/diagnostics')

    // Both payloads hold their bytes until their resends complete, then release them
    sendV2('message-3', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    sinon.assert.calledOnceWithExactly(guardrailMetrics.eventDropped, DROPPED_REASON.QUEUE_FULL, EVENT_TYPE.LOG)
    request.getCall(2).args[2](null)
    request.getCall(3).args[2](null)
    sendV2('message-1', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    sendV2('message-2', logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    sinon.assert.calledOnce(guardrailMetrics.eventDropped)

    /**
     * @param {number} index - The index of the request call
     * @param {string} path - The expected input path
     * @param {string} expectedMessage - The message of the payload's only snapshot
     */
    function assertRequest (index, path, expectedMessage) {
      const [payload, opts] = request.getCall(index).args
      assert.strictEqual(opts.path.split('?')[0], path)
      assert.deepStrictEqual(JSON.parse(payload), [getPayload(expectedMessage)])
    }
  })

  it('should not resend a payload when the diagnostics endpoint returns 404', function () {
    const logStub = { debug: sinon.stub(), error: sinon.stub(), warn: sinon.stub(), '@noCallThru': true }

    const sendDiagnostics = proxyquire('../../../src/debugger/devtools_client/send', {
      './config': createConfigMock({ inputPath: '/debugger/v1/diagnostics' }),
      './json-buffer': JSONBuffer,
      './log': logStub,
      '../../exporters/common/request': request,
      './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
      './guardrail-metrics': guardrailMetrics,
    })

    sendDiagnostics(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
    clock.tick(1000)
    const error = new Error('404')
    request.lastCall.args[2](error, null, 404)

    sinon.assert.calledOnce(request)
    sinon.assert.notCalled(logStub.warn)
    sinon.assert.calledOnceWithExactly(logStub.error, '[debugger:devtools_client] Error sending probe payload', error)
  })

  it('should include the snapshot timestamp at root level', function () {
    send(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)

    const written = JSON.parse(jsonBufferWrite.getCall(0).args[0])

    assert.strictEqual(written.timestamp, snapshot.timestamp)
    assert.strictEqual(written.debugger.snapshot.timestamp, snapshot.timestamp)
  })

  it('should include process_tags at root level when provided', function () {
    const processTags = 'entrypoint.name:banana,entrypoint.type:script'
    send(message, logger, dd, snapshot, processTags, EVENT_TYPE.LOG, 0)

    const writtenJson = jsonBufferWrite.getCall(0).args[0]
    const written = JSON.parse(writtenJson)

    assert.strictEqual(written.process_tags, processTags)
    assert.strictEqual(written.debugger.snapshot.process_tags, undefined)
  })

  it('should not include process_tags when not provided', function () {
    send(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)

    const writtenJson = jsonBufferWrite.getCall(0).args[0]
    const written = JSON.parse(writtenJson)

    assert.strictEqual(written.process_tags, undefined)
  })

  describe('snapshot pruning', function () {
    /** @type {object} */
    let largeSnapshot
    const prunedPayload = {
      ...getPayload(message),
      debugger: {
        snapshot: {
          id: '123',
          stack: [{ function: 'test' }],
          captures: {
            lines: {
              10: {
                locals: {
                  largeData: { pruned: true },
                },
              },
            },
          },
        },
      },
    }

    beforeEach(function () {
      // Recreated for each test since the pruning fallback mutates the snapshot in place
      largeSnapshot = {
        id: '123',
        probe: { id: 'my-probe-id' },
        stack: [{ function: 'test' }],
        captures: {
          lines: {
            10: {
              locals: {
                largeData: { type: 'string', value: 'x'.repeat(2 * 1024 * 1024) },
              },
            },
          },
        },
      }
    })

    it('should not attempt to prune if payload is under size limit', function () {
      send(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
      sinon.assert.notCalled(pruneSnapshotStub)
    })

    it('should attempt to prune if payload exceeds the size limit', function () {
      pruneSnapshotStub.returns(JSON.stringify(prunedPayload))

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.calledOnce(pruneSnapshotStub)
      const call = pruneSnapshotStub.getCall(0)
      assert.strictEqual(typeof call.args[0], 'string') // json
      assert.strictEqual(typeof call.args[1], 'number') // currentSize
      assert.strictEqual(call.args[2], MAX_LOG_PAYLOAD_SIZE_BYTES) // maxSize
    })

    it('should not prune a payload exactly at the size limit', function () {
      const atLimit = snapshotOfPayloadSize(MAX_LOG_PAYLOAD_SIZE_BYTES)

      send(message, logger, dd, atLimit, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.notCalled(pruneSnapshotStub)
      sinon.assert.calledOnceWithExactly(
        jsonBufferWrite, payloadJsonOfSize(MAX_LOG_PAYLOAD_SIZE_BYTES), MAX_LOG_PAYLOAD_SIZE_BYTES
      )
      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
    })

    it('should prune a payload one byte over the size limit', function () {
      const overLimit = snapshotOfPayloadSize(MAX_LOG_PAYLOAD_SIZE_BYTES + 1)
      pruneSnapshotStub.returns(JSON.stringify(prunedPayload))

      send(message, logger, dd, overLimit, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.calledOnce(pruneSnapshotStub)
      const call = pruneSnapshotStub.getCall(0)
      assert.strictEqual(call.args[1], MAX_LOG_PAYLOAD_SIZE_BYTES + 1) // currentSize
      assert.strictEqual(call.args[2], MAX_LOG_PAYLOAD_SIZE_BYTES) // maxSize
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.captureIncomplete, INCOMPLETE_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.SNAPSHOT
      )
    })

    it('should use pruned snapshot if pruning succeeds', function () {
      const prunedJson = JSON.stringify(prunedPayload)
      pruneSnapshotStub.returns(prunedJson)

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.calledOnce(pruneSnapshotStub)
      sinon.assert.calledOnceWithMatch(jsonBufferWrite, prunedJson)
    })

    it('should fall back to deleting captures if pruning fails', function () {
      pruneSnapshotStub.returns(undefined)

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.calledOnce(pruneSnapshotStub)

      // Should write fallback payload without captures
      const writtenJson = jsonBufferWrite.getCall(0).args[0]
      const written = JSON.parse(writtenJson)

      assert.deepStrictEqual(written.debugger.snapshot.captures.lines[10], { pruned: true })
      assert.strictEqual(written.message, message)
    })

    it('should drop a snapshot without captures if pruning fails', function () {
      // Log probes don't capture anything, so there's nothing for the fallback to drop
      pruneSnapshotStub.returns(undefined)
      const logSnapshot = {
        id: '123',
        probe: { id: 'probe-id' },
        stack: [{ function: 'x'.repeat(2 * 1024 * 1024) }],
      }

      send(message, logger, dd, logSnapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.calledOnce(pruneSnapshotStub)
      sinon.assert.notCalled(jsonBufferWrite)
      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.eventDropped, DROPPED_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.LOG
      )
    })

    it('should record the snapshot as incomplete due to its size when pruned', function () {
      pruneSnapshotStub.returns(JSON.stringify(prunedPayload))

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.captureIncomplete, INCOMPLETE_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.SNAPSHOT
      )
    })

    it('should record the snapshot as incomplete due to its size when pruning fails', function () {
      pruneSnapshotStub.returns(undefined)

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.SNAPSHOT, INCOMPLETE_REASON.DEPTH)

      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.captureIncomplete,
        INCOMPLETE_REASON.DEPTH | INCOMPLETE_REASON.PAYLOAD_TOO_LARGE,
        EVENT_TYPE.SNAPSHOT
      )
    })

    it('should send a pruned payload that is exactly at the size limit', function () {
      const prunedJson = payloadJsonOfSize(MAX_LOG_PAYLOAD_SIZE_BYTES)
      pruneSnapshotStub.returns(prunedJson)

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.calledOnceWithExactly(jsonBufferWrite, prunedJson, MAX_LOG_PAYLOAD_SIZE_BYTES)
      sinon.assert.notCalled(guardrailMetrics.eventDropped)
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.captureIncomplete, INCOMPLETE_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.SNAPSHOT
      )
    })

    it('should drop a pruned payload that is one byte over the size limit', function () {
      pruneSnapshotStub.returns(payloadJsonOfSize(MAX_LOG_PAYLOAD_SIZE_BYTES + 1))

      send(message, logger, dd, largeSnapshot, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.notCalled(jsonBufferWrite)
      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.eventDropped, DROPPED_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.SNAPSHOT
      )
    })

    it('should drop the event if it is still too large after the pruning fallback', function () {
      // The pruner only replaces leaf nodes deep inside the snapshot and the fallback only drops captures, so bytes
      // spent on the stack can keep the payload oversized no matter what either of them does
      pruneSnapshotStub.returns(undefined)
      const deepStackSnapshot = {
        ...largeSnapshot,
        stack: [{ function: 'x'.repeat(2 * 1024 * 1024) }],
        captures: { lines: { 10: { locals: {} } } },
      }

      send(message, logger, dd, deepStackSnapshot, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.notCalled(jsonBufferWrite)
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.eventDropped, DROPPED_REASON.PAYLOAD_TOO_LARGE, EVENT_TYPE.SNAPSHOT
      )
    })
  })

  describe('upload queue', function () {
    it('should bound the queue using the configured maximum', function () {
      const boundedSend = proxyquire('../../../src/debugger/devtools_client/send', {
        './config': createConfigMock({ queueMaxBytes: 1024 }),
        './json-buffer': JSONBufferSpy,
        '../../exporters/common/request': request,
        './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
        './guardrail-metrics': guardrailMetrics,
      })
      const largeMessage = 'x'.repeat(2048)

      boundedSend(largeMessage, logger, dd, snapshot, undefined, EVENT_TYPE.SNAPSHOT, INCOMPLETE_REASON.DEPTH)

      sinon.assert.calledOnceWithExactly(guardrailMetrics.eventDropped, DROPPED_REASON.QUEUE_FULL, EVENT_TYPE.SNAPSHOT)
      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
      clock.tick(1000)
      sinon.assert.notCalled(request)
    })

    it('should drop probe results while uploads still in flight fill the queue', function () {
      const boundedSend = proxyquire('../../../src/debugger/devtools_client/send', {
        './config': createConfigMock({ queueMaxBytes: 1024 }),
        './json-buffer': JSONBufferSpy,
        '../../exporters/common/request': request,
        './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
        './guardrail-metrics': guardrailMetrics,
      })
      const largeMessage = 'x'.repeat(600)

      boundedSend(largeMessage, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
      clock.tick(1000)
      sinon.assert.calledOnce(request)

      boundedSend(largeMessage, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.calledOnceWithExactly(guardrailMetrics.eventDropped, DROPPED_REASON.QUEUE_FULL, EVENT_TYPE.LOG)

      // Completing the upload releases the queue
      request.lastCall.args[2](null, '', 202)
      boundedSend(largeMessage, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
      clock.tick(1000)

      sinon.assert.calledOnce(guardrailMetrics.eventDropped)
      sinon.assert.calledTwice(request)
    })

    it('should release the payload from the queue when the upload fails', function () {
      const queueMaxBytes = Buffer.byteLength(JSON.stringify(getPayload())) + 2
      const boundedSend = proxyquire('../../../src/debugger/devtools_client/send', {
        './config': createConfigMock({ queueMaxBytes }),
        './json-buffer': JSONBufferSpy,
        '../../exporters/common/request': request,
        './snapshot-pruner': { pruneSnapshot: pruneSnapshotStub },
        './guardrail-metrics': guardrailMetrics,
      })

      boundedSend(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
      clock.tick(1000)
      sinon.assert.calledOnce(request)

      request.lastCall.args[2](new Error('boom'))
      boundedSend(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)
      clock.tick(1000)

      sinon.assert.calledTwice(request)
      sinon.assert.notCalled(guardrailMetrics.eventDropped)
    })
  })

  describe('guardrail metrics', function () {
    it('should not record complete captures', function () {
      send(message, logger, dd, snapshot, undefined, EVENT_TYPE.SNAPSHOT, 0)

      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
    })

    it('should record the enforced capture limits once the event is queued', function () {
      const reasons = INCOMPLETE_REASON.DEPTH | INCOMPLETE_REASON.STRING_LENGTH

      send(message, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, reasons)

      sinon.assert.calledOnce(jsonBufferWrite)
      sinon.assert.calledOnceWithExactly(guardrailMetrics.captureIncomplete, reasons, EVENT_TYPE.LOG)
      assert.ok(
        guardrailMetrics.captureIncomplete.calledAfter(jsonBufferWrite),
        'should record after the event is queued'
      )
    })

    it('should record a truncated message as an enforced string length limit', function () {
      const longMessage = 'x'.repeat(MAX_MESSAGE_LENGTH + 1)

      send(longMessage, logger, dd, snapshot, undefined, EVENT_TYPE.LOG, INCOMPLETE_REASON.DEPTH)

      assert.strictEqual(JSON.parse(jsonBufferWrite.firstCall.args[0]).message, 'x'.repeat(MAX_MESSAGE_LENGTH) + '…')
      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.captureIncomplete, INCOMPLETE_REASON.DEPTH | INCOMPLETE_REASON.STRING_LENGTH, EVENT_TYPE.LOG
      )
    })

    it('should not record a message that fits as truncated', function () {
      send('x'.repeat(MAX_MESSAGE_LENGTH), logger, dd, snapshot, undefined, EVENT_TYPE.LOG, 0)

      sinon.assert.notCalled(guardrailMetrics.captureIncomplete)
    })
  })
})

/**
 * @param {string} [_message] - The message to get the payload for. Defaults to the {@link message} string.
 * @param {object} [_snapshot] - The snapshot to get the payload for. Defaults to the {@link snapshot} object.
 * @returns {object} - The payload.
 */
function getPayload (_message = message, _snapshot = snapshot) {
  return {
    ddsource,
    hostname,
    service,
    timestamp: _snapshot.timestamp,
    message: _message,
    logger,
    dd,
    debugger: { snapshot: _snapshot },
  }
}

/**
 * Build a snapshot whose serialized payload is an exact size, by padding a single stack frame.
 *
 * @param {number} bytes - The size of the serialized payload in bytes
 * @returns {object} - The snapshot
 */
function snapshotOfPayloadSize (bytes) {
  const padded = { id: '123', stack: [''], captures: { pruned: true } }
  const baseline = Buffer.byteLength(JSON.stringify(getPayload(message, padded)))

  padded.stack[0] = 'x'.repeat(bytes - baseline)

  // Guard the padding arithmetic: an off-by-one here would silently defeat the boundary assertions
  assert.strictEqual(Buffer.byteLength(JSON.stringify(getPayload(message, padded))), bytes)

  return padded
}

/**
 * Build a payload-shaped JSON document of an exact size, by padding a single stack frame.
 *
 * @param {number} bytes - The size of the returned document in bytes
 */
function payloadJsonOfSize (bytes) {
  return JSON.stringify(getPayload(message, snapshotOfPayloadSize(bytes)))
}

/**
 * Creates a config mock with default values and optional overrides
 * @param {object} [overrides] - Config properties to override
 * @returns {object} Config mock object
 */
function createConfigMock (overrides = {}) {
  return {
    env,
    version,
    service,
    commitSHA,
    repositoryUrl,
    url,
    inputPath: '/debugger/v2/input',
    maxTotalPayloadSize: 5 * 1024 * 1024,
    queueMaxBytes: DEFAULT_QUEUE_MAX_BYTES,
    dynamicInstrumentation: {
      DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 1,
    },
    ...overrides,
    '@noCallThru': true,
  }
}
