'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const proxyquire = require('proxyquire')

const { storage } = require('../../datadog-core')
const { setBaggageItem } = require('../../dd-trace/src/baggage')
const id = require('../../dd-trace/src/id')
const TextMapPropagator = require('../../dd-trace/src/opentracing/propagation/text_map')
const SpanContext = require('../../dd-trace/src/opentracing/span_context')
const { getConfigFresh } = require('../../dd-trace/test/helpers/config')

const { saveTraceContextCheckpointIfUpdated } = require('../src/trace-checkpoint')

const injectChannel = channel('dd-trace:span:inject')

describe('trace-checkpoint', () => {
  it('does not save a checkpoint without a trace context', async () => {
    let checkpointed = false
    const checkpointManager = {
      checkpoint () {
        checkpointed = true
      },
    }

    await saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => undefined },
      { checkpoint: checkpointManager },
      undefined,
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: { Operations: [] },
      },
    )

    assert.strictEqual(checkpointed, false)
  })

  it('queues START and SUCCEED before termination flips the manager state', async () => {
    const recordedUpdates = []
    const checkpointManager = {
      isTerminating: false,
      checkpoint (_stepId, update) {
        if (this.isTerminating) {
          return new Promise(() => {})
        }
        recordedUpdates.push(update)
        return Promise.resolve()
      },
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      trace: { started: [], finished: [], tags: {} },
    })

    const savePromise = saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => spanContext },
      { checkpoint: checkpointManager },
      '999',
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: { Operations: [] },
      },
    )

    // Simulate termination starting immediately after save is triggered.
    checkpointManager.isTerminating = true

    await Promise.race([
      savePromise,
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('checkpoint save timed out')), 100)
      }),
    ])

    assert.deepEqual(recordedUpdates.map(update => update.Action), ['START', 'SUCCEED'])
    assert.equal(recordedUpdates[0]?.Name, '_datadog_0')
    assert.equal(recordedUpdates[1]?.Name, '_datadog_0')
  })

  it('does not save a new checkpoint when only x-datadog-parent-id changes', async () => {
    const recordedActions = []
    const checkpointManager = {
      isTerminating: false,
      checkpoint (_stepId, update) {
        recordedActions.push(update.Action)
        return Promise.resolve()
      },
    }

    // Previous checkpoint: same non-parent-id fields the propagator will emit
    // below; only parent-id differs. Key order matches the propagator's
    // emission order (trace-id, parent-id, sampling-priority, tags).
    const previousCheckpointHeaders = {
      'x-datadog-trace-id': '123',
      'x-datadog-parent-id': '111',
      'x-datadog-sampling-priority': '1',
      'x-datadog-tags': '_dd.p.tid=5d89697714596e3',
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      sampling: { priority: 1 },
      trace: { started: [], finished: [], tags: { '_dd.p.tid': '5d89697714596e3' } },
    })

    await saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => spanContext },
      { checkpoint: checkpointManager },
      '999',
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: {
          Operations: [
            {
              Id: 'trace-checkpoint-0',
              Name: '_datadog_0',
              Status: 'SUCCEEDED',
              Payload: JSON.stringify(previousCheckpointHeaders),
            },
          ],
        },
      },
    )

    assert.deepEqual(recordedActions, [])
  })

  it('saves when injected trace tags add a field the prior checkpoint lacked', async () => {
    const recordedUpdates = []
    const checkpointManager = {
      checkpoint (_stepId, update) {
        recordedUpdates.push(update)
        return Promise.resolve()
      },
    }

    const previousCheckpointHeaders = {
      'x-datadog-trace-id': '123',
      'x-datadog-parent-id': '111',
      'x-datadog-sampling-priority': '1',
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      sampling: { priority: 1 },
      trace: { started: [], finished: [], tags: {} },
    })

    /** @param {{ traceTagReplacements?: string[], optionalTraceTagCount?: number }} injection */
    const addTraceTags = (injection) => {
      injection.traceTagReplacements = ['_dd.p.tid', '5d89697714596e3']
      injection.optionalTraceTagCount = 0
    }
    injectChannel.subscribe(addTraceTags)
    try {
      await saveTraceContextCheckpointIfUpdated(
        { _config: getConfigFresh() },
        { context: () => spanContext },
        { checkpoint: checkpointManager },
        '999',
        {
          DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
          InitialExecutionState: {
            Operations: [
              {
                Id: 'trace-checkpoint-0',
                Name: '_datadog_0',
                Status: 'SUCCEEDED',
                Payload: JSON.stringify(previousCheckpointHeaders),
              },
            ],
          },
        },
      )
    } finally {
      injectChannel.unsubscribe(addTraceTags)
    }

    const succeed = recordedUpdates.find(update => update.Action === 'SUCCEED')
    assert.equal(succeed?.Name, '_datadog_1', 'a new x-datadog-tags field must write a new checkpoint')
    assert.strictEqual(JSON.parse(succeed.Payload)['x-datadog-tags'], '_dd.p.tid=5d89697714596e3')
  })

  it('does not save when keys are missing and no new fields are added', async () => {
    const recordedActions = []
    const checkpointManager = {
      checkpoint (_stepId, update) {
        recordedActions.push(update.Action)
        return Promise.resolve()
      },
    }

    // Prior checkpoint carries an extra x-datadog-tags the current span no longer emits; every
    // value the current span DOES emit still matches. Re-saving would only drop the tags the
    // previous checkpoint already holds, so we must skip.
    const previousCheckpointHeaders = {
      'x-datadog-trace-id': '123',
      'x-datadog-parent-id': '111',
      'x-datadog-sampling-priority': '1',
      'x-datadog-tags': '_dd.p.tid=5d89697714596e3',
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      sampling: { priority: 1 },
      trace: { started: [], finished: [], tags: {} },
    })

    await saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => spanContext },
      { checkpoint: checkpointManager },
      '999',
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: {
          Operations: [
            {
              Id: 'trace-checkpoint-0',
              Name: '_datadog_0',
              Status: 'SUCCEEDED',
              Payload: JSON.stringify(previousCheckpointHeaders),
            },
          ],
        },
      },
    )

    assert.deepEqual(recordedActions, [])
  })

  it('injects Datadog checkpoint headers with the tracer tag limit and keeps HTTP propagation settings', async () => {
    const loadCheckpoint = proxyquire.noPreserveCache()
    const { saveTraceContextCheckpointIfUpdated: saveCheckpoint } = loadCheckpoint('../src/trace-checkpoint', {})
    const recordedUpdates = []
    const checkpointManager = {
      checkpoint (_stepId, update) {
        recordedUpdates.push(update)
        return Promise.resolve()
      },
    }

    const config = getConfigFresh()
    config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = 0
    config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext', 'baggage']
    config.baggage.DD_TRACE_LEGACY_BAGGAGE_ENABLED = true

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      baggageItems: { secret: 'do-not-propagate' },
      trace: { started: [], finished: [], tags: { '_dd.p.dm': '-0' } },
    })

    function saveTrace () {
      return saveCheckpoint(
        { _config: config },
        { context: () => spanContext },
        { checkpoint: checkpointManager },
        '999',
        {
          DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
          InitialExecutionState: { Operations: [] },
        },
      )
    }

    const httpCarrier = await storage('baggage').run({}, async () => {
      setBaggageItem('team', 'tracing')
      await saveTrace()
      return new TextMapPropagator(config).inject(spanContext, {})
    })

    const succeed = recordedUpdates.find(update => update.Action === 'SUCCEED')
    assert.ok(succeed, 'expected SUCCEED checkpoint to be recorded')
    const payload = JSON.parse(succeed.Payload)
    assert.strictEqual(payload.traceparent, undefined)
    assert.strictEqual(payload.baggage, undefined)
    assert.strictEqual(payload['ot-baggage-secret'], undefined)
    assert.strictEqual(payload['x-datadog-tags'], undefined)
    assert.equal(payload['x-datadog-trace-id'], '123')

    assert.ok(httpCarrier.traceparent)
    assert.strictEqual(httpCarrier.baggage, 'team=tracing')
    assert.strictEqual(httpCarrier['ot-baggage-secret'], 'do-not-propagate')
    assert.strictEqual(httpCarrier['x-datadog-trace-id'], undefined)

    recordedUpdates.length = 0
    config.tracing.DD_APM_TRACING_ENABLED = false
    await saveTrace()
    assert.deepStrictEqual(recordedUpdates, [])

    spanContext._trace.tags['_dd.p.ts'] = '02'
    await saveTrace()
    const standalone = recordedUpdates.find(update => update.Action === 'SUCCEED')
    assert.ok(standalone)
    assert.strictEqual(JSON.parse(standalone.Payload)['x-datadog-trace-id'], '123')
  })

  it('writes an incrementing _datadog_1 that carries the prior anchor when context changed', async () => {
    const recordedUpdates = []
    const checkpointManager = {
      checkpoint (_stepId, update) {
        recordedUpdates.push(update)
        return Promise.resolve()
      },
    }

    // Prior checkpoint anchored parent-id 111 on a *different* trace (999). The non-parent-id
    // fields differ from what the current span emits, so a brand-new checkpoint must be written —
    // numbered _datadog_1 and reusing the prior anchor rather than the current span id (456).
    const previousCheckpointHeaders = {
      'x-datadog-trace-id': '999',
      'x-datadog-parent-id': '111',
      'x-datadog-sampling-priority': '1',
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      sampling: { priority: 1 },
      trace: { started: [], finished: [], tags: {} },
    })

    await saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => spanContext },
      { checkpoint: checkpointManager },
      '999',
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: {
          Operations: [
            {
              Id: 'trace-checkpoint-0',
              Name: '_datadog_0',
              Status: 'SUCCEEDED',
              Payload: JSON.stringify(previousCheckpointHeaders),
            },
          ],
        },
      },
    )

    const succeed = recordedUpdates.find(update => update.Action === 'SUCCEED')
    assert.equal(succeed?.Name, '_datadog_1')
    const payload = JSON.parse(succeed.Payload)
    assert.deepEqual(
      { traceId: payload['x-datadog-trace-id'], parentId: payload['x-datadog-parent-id'] },
      { traceId: '123', parentId: '111' }
    )
  })

  it('skips the save when the prior checkpoint payload is not valid JSON', async () => {
    const recordedActions = []
    const checkpointManager = {
      checkpoint (_stepId, update) {
        recordedActions.push(update.Action)
        return Promise.resolve()
      },
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      trace: { started: [], finished: [], tags: {} },
    })

    await saveTraceContextCheckpointIfUpdated(
      { _config: getConfigFresh() },
      { context: () => spanContext },
      { checkpoint: checkpointManager },
      '999',
      {
        DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
        InitialExecutionState: {
          Operations: [
            { Id: 'trace-checkpoint-0', Name: '_datadog_0', Status: 'SUCCEEDED', Payload: '{not valid json' },
          ],
        },
      },
    )

    assert.deepEqual(recordedActions, [])
  })

  it('propagates checkpoint-manager errors (the fire-and-forget caller swallows them)', async () => {
    const checkpointManager = {
      checkpoint () { throw new Error('SDK checkpoint failure') },
    }

    const spanContext = new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: false,
      trace: { started: [], finished: [], tags: {} },
    })

    // This helper does not swallow — its caller (handler.js maybeSaveCheckpoint) owns the
    // best-effort boundary. We assert the error surfaces here so that contract stays explicit.
    await assert.rejects(
      saveTraceContextCheckpointIfUpdated(
        { _config: getConfigFresh() },
        { context: () => spanContext },
        { checkpoint: checkpointManager },
        '999',
        {
          DurableExecutionArn: 'arn:aws:lambda:us-east-1:123456789012:durable-execution/test-exec',
          InitialExecutionState: { Operations: [] },
        },
      ),
      { message: 'SDK checkpoint failure' },
    )
  })
})
