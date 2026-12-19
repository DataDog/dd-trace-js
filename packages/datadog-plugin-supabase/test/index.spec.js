'use strict'

const assert = require('node:assert/strict')
const { appendFileSync, writeFileSync } = require('node:fs')
const sinon = require('sinon')

const { ANY_STRING, assertObjectContains } = require('../../../integration-tests/helpers')
const log = require('../../dd-trace/src/log')
const { createIntegrationTestSuite } = require('../../dd-trace/test/setup/helpers/plugin-test-helpers')
const { withPeerService } = require('../../dd-trace/test/setup/mocha')
const getHostAndPort = require('../src/url')
const TestSetup = require('./test-setup')

const serverlessClassification = 'serverless-child'
const serverlessRootName = 'serverless.test.invocation'
const serverlessEvidencePath = process.env.DD_APM_SERVERLESS_LOCAL_EVIDENCE

if (serverlessEvidencePath) writeFileSync(serverlessEvidencePath, '')

function recordServerlessEvidence (observation) {
  if (serverlessEvidencePath) {
    appendFileSync(serverlessEvidencePath, JSON.stringify(observation) + '\n')
  }
}

function assertReturnBehavior ({ operationName, scenario, returned, thrown, shouldReject }) {
  if (shouldReject) {
    assert.ok(thrown, 'instrumentation must preserve SDK rejection behavior')
    return
  }

  assert.ifError(thrown)

  if (operationName === 'supabase.messaging.send') {
    if (scenario === 'happy') {
      assert.strictEqual(returned, 'ok', 'instrumentation must preserve the Realtime success result')
    } else {
      assert.match(returned, /^(?:error|timed out)$/, 'instrumentation must preserve the Realtime error result')
    }
    return
  }

  assert.ok(returned && typeof returned === 'object', 'instrumentation must preserve the SDK result object')
  assert.ok(Object.hasOwn(returned, 'data'), 'instrumentation must preserve the SDK data field')
  assert.ok(Object.hasOwn(returned, 'error'), 'instrumentation must preserve the SDK error field')

  if (scenario === 'happy') {
    assert.strictEqual(returned.error, null, 'instrumentation must preserve the successful SDK result')
  } else {
    assert.ok(returned.error, 'instrumentation must preserve the SDK error result')
  }
}

async function runServerlessContract ({
  agent,
  tracer,
  operationName,
  scenario,
  expectedSpan,
  expectedThrown,
  run,
  shouldReject = false,
}) {
  let returned
  let thrown
  const spanName = expectedSpan.name
  const rootTraceOptions = serverlessClassification === 'serverless-child'
    ? { spanResourceMatch: new RegExp(serverlessRootName.replaceAll('.', '\\.')) }
    : undefined
  const operationTraceOptions = expectedSpan.resource
    ? { spanResourceMatch: new RegExp(expectedSpan.resource) }
    : undefined
  const receivedTraces = []
  const collectTraces = traces => receivedTraces.push(...traces)
  agent.subscribe(collectTraces)

  const rootTraceAssertion = agent.assertSomeTraces((traces) => {
    assert.ok(traces.flat().some(span => span.name === serverlessRootName))
  }, rootTraceOptions)
  const operationTraceAssertion = agent.assertSomeTraces((traces) => {
    assert.ok(traces.flat().some(span => span.name === spanName))
  }, operationTraceOptions)

  try {
    returned = await (serverlessClassification === 'serverless-child'
      ? tracer.trace(serverlessRootName, async () => run())
      : run())
  } catch (error) {
    thrown = error
  }

  try {
    await Promise.all([rootTraceAssertion, operationTraceAssertion])
  } finally {
    agent.unsubscribe(collectTraces)
  }

  const spans = receivedTraces.flat()
  const operationSpans = spans.filter(span => span.name === spanName)
  const supabaseSpans = spans.filter(span => span.meta?.component === 'supabase')
  const rootSpans = serverlessClassification === 'serverless-child'
    ? spans.filter(span => span.name === serverlessRootName)
    : operationSpans

  assert.strictEqual(rootSpans.length, 1, 'expected exactly one serverless root span')
  assert.strictEqual(operationSpans.length, 1, 'expected exactly one operation span')
  assert.strictEqual(supabaseSpans.length, 1, 'expected exactly one Supabase span')

  const rootSpan = rootSpans[0]
  const operationSpan = operationSpans[0]
  const ownershipVerified = serverlessClassification === 'serverless-child'
    ? operationSpan.parent_id.toString() === rootSpan.span_id.toString()
    : !operationSpan.parent_id || operationSpan.parent_id.toString() === '0'
  assertReturnBehavior({
    operationName,
    scenario,
    returned,
    thrown,
    shouldReject,
  })

  assert.strictEqual(ownershipVerified, true, 'span ownership must match the serverless route')
  if (expectedThrown) {
    assert.strictEqual(thrown, expectedThrown, 'instrumentation must preserve the caller-visible error')
  }
  assertObjectContains(operationSpan, expectedSpan)

  recordServerlessEvidence({
    operation_name: operationName,
    scenario,
    span_name: spanName,
    root_span_count: rootSpans.length,
    operation_span_count: operationSpans.length,
    root_span_id: rootSpan.span_id.toString(),
    operation_span_id: operationSpan.span_id.toString(),
    operation_parent_id: operationSpan.parent_id && operationSpan.parent_id.toString(),
    hook_executed: true,
    plugin_context_received: Boolean(operationSpan.meta && operationSpan.meta['span.kind']),
    expected_span_created: true,
    ownership_verified: ownershipVerified,
    error_behavior_verified: scenario !== 'error' || operationSpan.error === 1,
    exactly_once_finish: operationSpans.length === 1,
    no_duplicate_spans: operationSpans.length === 1,
    return_behavior_preserved: true,
    fake_agent_delivery: true,
  })

  return returned
}

describe('serverless return behavior evidence', () => {
  it('rejects malformed SDK and Realtime results', () => {
    assert.throws(() => assertReturnBehavior({
      operationName: 'supabase.storage.request',
      scenario: 'happy',
      returned: { data: [] },
    }), /SDK error field/)

    assert.throws(() => assertReturnBehavior({
      operationName: 'supabase.messaging.send',
      scenario: 'happy',
      returned: 'timed out',
    }), /Realtime success result/)
  })
})

describe('getHostAndPort', () => {
  it('extracts valid hosts without throwing for malformed URLs', () => {
    assert.deepStrictEqual(getHostAndPort('https://project.supabase.co/auth/v1/user'), {
      hostname: 'project.supabase.co',
      port: undefined,
    })
    assert.deepStrictEqual(getHostAndPort('http://localhost:54321/auth/v1/user'), {
      hostname: 'localhost',
      port: '54321',
    })
    assert.deepStrictEqual(getHostAndPort('not a URL'), {})
  })
})

const testSetup = new TestSetup()

createIntegrationTestSuite('supabase', '@supabase/supabase-js', {
  category: 'cloud-provider',
}, (meta) => {
  const { agent } = meta

  before(async () => {
    await testSetup.setup(meta.mod)
  })

  after(async () => {
    await testSetup.teardown()
  })

  for (const [desc, resource, run] of [
    ['Storage', 'POST object/list', () => testSetup.storageFileList()],
    ['Auth', 'GET /auth/v1/user', () => testSetup.goTrueClientGetUser()],
    ['Functions', 'POST /functions/v1/hello', () => testSetup.functionsClientInvoke()],
  ]) {
    withPeerService(
      () => meta.tracer,
      'supabase',
      run,
      'project.supabase.co',
      'out.host',
      { resource, desc: `for ${desc} requests` }
    )
  }

  describe('storage file requests - supabase.storage.request', () => {
    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.storage.request',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.storage.request',
          service: 'test',
          resource: 'POST object/list',
          type: 'storage',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'POST',
            'http.url': 'https://project.supabase.co/storage/v1/object/list/files',
          },
          metrics: {},
        },
        run: () => testSetup.storageFileList(),
      })
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.storage.request',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.storage.request',
          service: 'test',
          resource: 'POST object/list',
          type: 'storage',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'POST',
            'http.url': 'https://project.supabase.co/storage/v1/object/list/files',
            'http.status_code': '500',
            'error.type': 'StorageApiError',
            'error.message': 'Storage unavailable',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.storageFileListError(),
      })
    })

    for (const path of ['avatars/user-1.png', 'documents/report.pdf']) {
      it(`normalizes the object path for ${path}`, async () => {
        return runServerlessContract({
          agent,
          tracer: meta.tracer,
          operationName: 'supabase.storage.request',
          scenario: 'happy',
          expectedSpan: {
            name: 'supabase.storage.request',
            service: 'test',
            resource: 'GET object/info',
            type: 'storage',
            meta: {
              component: 'supabase',
              'span.kind': 'client',
              'http.method': 'GET',
              'http.url': `https://project.supabase.co/storage/v1/object/info/files/${path}`,
            },
            metrics: {},
          },
          run: () => testSetup.storageFileInfo(path),
        })
      })
    }
  })

  describe('GoTrueClient.getUser() - supabase.http.getuser', () => {
    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.getuser',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.http.getuser',
          service: 'test',
          resource: 'GET /auth/v1/user',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/auth/v1/user',
            'http.status_code': '200',
          },
          metrics: {},
        },
        run: () => testSetup.goTrueClientGetUser(),
      })
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.getuser',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.http.getuser',
          service: 'test',
          resource: 'GET /auth/v1/user',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/auth/v1/user',
            'http.status_code': '401',
            'error.type': 'AuthApiError',
            'error.message': 'Invalid token',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.goTrueClientGetUserError(),
      })
    })
  })

  describe('StorageBucketApi.listBuckets() - supabase.storage.request', () => {
    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.storage.request',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.storage.request',
          service: 'test',
          resource: 'GET bucket',
          type: 'storage',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/storage/v1/bucket',
          },
          metrics: {},
        },
        run: () => testSetup.storageBucketApiListBuckets(),
      })
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.storage.request',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.storage.request',
          service: 'test',
          resource: 'GET bucket',
          type: 'storage',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/storage/v1/bucket',
            'http.status_code': '500',
            'error.type': 'StorageApiError',
            'error.message': 'Storage unavailable',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.storageBucketApiListBucketsError(),
      })
    })
  })

  describe('RealtimeChannel.send() - supabase.messaging.send', () => {
    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.messaging.send',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.messaging.send',
          service: 'test',
          resource: 'test-room',
          type: 'messaging',
          meta: {
            component: 'supabase',
            'span.kind': 'producer',
            'messaging.system': 'supabase',
            'messaging.destination.name': 'test-room',
            'messaging.destination.kind': 'topic',
            'messaging.operation': 'send',
          },
          metrics: {},
        },
        run: () => testSetup.realtimeChannelSend(),
      })
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.messaging.send',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.messaging.send',
          service: 'test',
          resource: 'test-room',
          type: 'messaging',
          meta: {
            component: 'supabase',
            'span.kind': 'producer',
            'messaging.system': 'supabase',
            'messaging.destination.name': 'test-room',
            'messaging.destination.kind': 'topic',
            'messaging.operation': 'send',
            'error.type': 'RealtimeSendError',
            'error.message': 'Realtime send returned error',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.realtimeChannelSendError(),
      })
    })
  })

  describe('FunctionsClient.invoke() - supabase.http.invoke', () => {
    it('omits the query and fragment from the legacy URL', async () => {
      const assertion = agent.assertFirstTraceSpan({
        name: 'supabase.http.invoke',
        resource: 'POST /functions/v1/hello',
        meta: { 'http.url': 'https://project.supabase.co/functions/v1/hello' },
      })

      const [, result] = await Promise.all([
        assertion,
        testSetup.createSupabaseClient().functions.invoke('hello?name=test#fragment', { region: 'us-east-1' }),
      ])
      assert.ifError(result.error)
    })

    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.invoke',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.http.invoke',
          service: 'test',
          resource: 'POST /functions/v1/hello',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'POST',
            'http.url': 'https://project.supabase.co/functions/v1/hello',
            'http.status_code': '200',
            'faas.invoked_name': 'hello',
          },
          metrics: {},
        },
        run: () => testSetup.functionsClientInvoke(),
      })
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.invoke',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.http.invoke',
          service: 'test',
          resource: 'POST /functions/v1/hello',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'POST',
            'http.url': 'https://project.supabase.co/functions/v1/hello',
            'http.status_code': '500',
            'faas.invoked_name': 'hello',
            'error.type': 'FunctionsHttpError',
            'error.message': 'Edge Function returned a non-2xx status code',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.functionsClientInvokeError(),
      })
    })

    it('captures an explicit HTTP method', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.invoke',
        scenario: 'happy',
        expectedSpan: {
          name: 'supabase.http.invoke',
          service: 'test',
          resource: 'DELETE /functions/v1/hello',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'DELETE',
            'http.url': 'https://project.supabase.co/functions/v1/hello',
            'http.status_code': '200',
            'faas.invoked_name': 'hello',
          },
          metrics: {},
        },
        run: () => testSetup.functionsClientInvokeDelete(),
      })
    })
  })

  describe('PostgrestBuilder.then() - supabase.database.query', () => {
    it('should satisfy the serverless ownership contract (happy path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.database.query',
        scenario: 'happy',
        expectedSpan:
        {
          name: 'supabase.database.query',
          service: 'test',
          resource: 'SELECT items',
          type: 'sql',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'db.type': 'postgres',
            'db.name': 'public',
            'db.operation': 'SELECT',
            'out.host': 'project.supabase.co',
          },
          metrics: {},
        },
        run: () => testSetup.postgrestBuilderThen(),
      })
    })

    it('does not attribute fulfillment callback errors to a successful query', async () => {
      let parentSpan

      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.database.query',
        scenario: 'happy',
        expectedSpan: {
          name: 'supabase.database.query',
          service: 'test',
          resource: 'SELECT items',
          type: 'sql',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'db.type': 'postgres',
            'db.name': 'public',
            'db.operation': 'SELECT',
            'out.host': 'project.supabase.co',
          },
          metrics: {},
          error: 0,
        },
        run: () => {
          parentSpan = meta.tracer.scope().active()
          return testSetup.postgrestBuilderThenWithCallback(async () => {
            assert.strictEqual(meta.tracer.scope().active(), parentSpan)
            await Promise.resolve()
            assert.strictEqual(meta.tracer.scope().active(), parentSpan)
            throw new Error('Application callback failed')
          })
        },
        shouldReject: true,
      })
    })

    it('does not attribute rejection callback errors to a failed query', async () => {
      let parentSpan
      const applicationError = new Error('Application rejection callback failed')

      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.database.query',
        scenario: 'error',
        expectedSpan: {
          name: 'supabase.database.query',
          service: 'test',
          resource: 'SELECT items',
          type: 'sql',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'db.type': 'postgres',
            'db.name': 'public',
            'db.operation': 'SELECT',
            'out.host': 'project.supabase.co',
            'error.type': 'Error',
            'error.message': 'Supabase request failed',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        expectedThrown: applicationError,
        run: () => {
          parentSpan = meta.tracer.scope().active()
          return testSetup.postgrestBuilderThenWithRejectionCallback(async (error) => {
            assert.strictEqual(error.message, 'Supabase request failed')
            assert.strictEqual(meta.tracer.scope().active(), parentSpan)
            await Promise.resolve()
            assert.strictEqual(meta.tracer.scope().active(), parentSpan)
            throw applicationError
          })
        },
        shouldReject: true,
      })
    })

    it('preserves the fulfillment callback when tracing finalization throws', async () => {
      const plugin = meta.tracer._pluginManager._pluginsByName.supabase.SupabasePostgrestBuilderThenPlugin
      const tracingError = new Error('tracing failure')
      const finishStub = sinon.stub(plugin, 'finish').callThrough()
      const configureStub = sinon.stub(plugin, 'configure')
      const errorLogStub = sinon.stub(log, 'error')
      const infoLogStub = sinon.stub(log, 'info')
      finishStub.onFirstCall().throws(tracingError)

      try {
        const result = await testSetup.postgrestBuilderThenWithCallback(result => result.data)

        assert.deepStrictEqual(result, [])
        sinon.assert.calledWithExactly(errorLogStub, 'Error in plugin handler:', tracingError)
        sinon.assert.calledWithExactly(infoLogStub, 'Disabling plugin: %s', plugin.constructor.name)
        sinon.assert.calledWithExactly(configureStub, false)
      } finally {
        infoLogStub.restore()
        errorLogStub.restore()
        configureStub.restore()
        finishStub.restore()
      }
    })

    it('preserves the rejection callback when tracing error handling throws', async () => {
      const plugin = meta.tracer._pluginManager._pluginsByName.supabase.SupabasePostgrestBuilderThenPlugin
      const tracingError = new Error('tracing failure')
      const errorStub = sinon.stub(plugin, 'error').callThrough()
      const configureStub = sinon.stub(plugin, 'configure')
      const errorLogStub = sinon.stub(log, 'error')
      const infoLogStub = sinon.stub(log, 'info')
      errorStub.onFirstCall().throws(tracingError)

      try {
        const result = await testSetup.postgrestBuilderThenWithRejectionCallback(error => error.message)

        assert.strictEqual(result, 'Supabase request failed')
        sinon.assert.calledWithExactly(errorLogStub, 'Error in plugin handler:', tracingError)
        sinon.assert.calledWithExactly(infoLogStub, 'Disabling plugin: %s', plugin.constructor.name)
        sinon.assert.calledWithExactly(configureStub, false)
      } finally {
        infoLogStub.restore()
        errorLogStub.restore()
        configureStub.restore()
        errorStub.restore()
      }
    })

    it('should satisfy the serverless ownership contract (error path)', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.database.query',
        scenario: 'error',
        expectedSpan:
        {
          name: 'supabase.database.query',
          service: 'test',
          resource: 'SELECT items',
          type: 'sql',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'db.type': 'postgres',
            'db.name': 'public',
            'db.operation': 'SELECT',
            'out.host': 'project.supabase.co',
            'error.type': 'PostgrestError',
            'error.message': 'Database unavailable',
            'error.stack': ANY_STRING,
          },
          metrics: {},
          error: 1,
        },
        run: () => testSetup.postgrestBuilderThenError(),
      })
    })

    const operationCases = [
      ['HEAD requests', 'SELECT', 'SELECT items', () => testSetup.postgrestBuilderThenHead()],
      ['inserts', 'INSERT', 'INSERT items', () => testSetup.postgrestBuilderThenInsert()],
      ['updates', 'UPDATE', 'UPDATE items', () => testSetup.postgrestBuilderThenUpdate()],
      ['deletes', 'DELETE', 'DELETE items', () => testSetup.postgrestBuilderThenDelete()],
      ['RPC calls', 'CALL', 'CALL refresh_items', () => testSetup.postgrestBuilderThenRpc()],
    ]

    for (const [name, operation, resource, run] of operationCases) {
      it(`maps ${name} to database metadata`, async () => {
        return runServerlessContract({
          agent,
          tracer: meta.tracer,
          operationName: 'supabase.database.query',
          scenario: 'happy',
          expectedSpan: {
            name: 'supabase.database.query',
            service: 'test',
            resource,
            type: 'sql',
            meta: {
              component: 'supabase',
              'span.kind': 'client',
              'db.type': 'postgres',
              'db.name': 'public',
              'db.operation': operation,
              'out.host': 'project.supabase.co',
            },
            metrics: {},
          },
          run,
        })
      })
    }
  })

  describe('transport rejections', () => {
    const cases = [
      {
        name: 'GoTrueClient.getUser() returns an AuthRetryableFetchError',
        operationName: 'supabase.http.getuser',
        expectedSpan: {
          name: 'supabase.http.getuser',
          service: 'test',
          resource: 'GET /auth/v1/user',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/auth/v1/user',
            'error.type': 'AuthRetryableFetchError',
            'error.message': 'Supabase request failed',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.goTrueClientGetUserTransportError(),
      },
      {
        name: 'StorageBucketApi.listBuckets() returns a StorageUnknownError',
        operationName: 'supabase.storage.request',
        expectedSpan: {
          name: 'supabase.storage.request',
          service: 'test',
          resource: 'GET bucket',
          type: 'storage',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/storage/v1/bucket',
            'error.type': 'StorageUnknownError',
            'error.message': 'Supabase request failed',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.storageBucketApiListBucketsTransportError(),
      },
      {
        name: 'RealtimeChannel.send() returns error',
        operationName: 'supabase.messaging.send',
        expectedSpan: {
          name: 'supabase.messaging.send',
          service: 'test',
          resource: 'test-room',
          type: 'messaging',
          meta: {
            component: 'supabase',
            'span.kind': 'producer',
            'messaging.system': 'supabase',
            'messaging.destination.name': 'test-room',
            'messaging.destination.kind': 'topic',
            'messaging.operation': 'send',
            'error.type': 'RealtimeSendError',
            'error.message': 'Realtime send returned error',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.realtimeChannelSendTransportError(),
      },
      {
        name: 'FunctionsClient.invoke() returns a FunctionsFetchError',
        operationName: 'supabase.http.invoke',
        expectedSpan: {
          name: 'supabase.http.invoke',
          service: 'test',
          resource: 'POST /functions/v1/hello',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'POST',
            'http.url': 'https://project.supabase.co/functions/v1/hello',
            'faas.invoked_name': 'hello',
            'error.type': 'FunctionsFetchError',
            'error.message': 'Failed to send a request to the Edge Function',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.functionsClientInvokeTransportError(),
      },
      {
        name: 'PostgrestBuilder.then() returns a PostgrestError',
        operationName: 'supabase.database.query',
        expectedSpan: {
          name: 'supabase.database.query',
          service: 'test',
          resource: 'SELECT items',
          type: 'sql',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'db.type': 'postgres',
            'db.name': 'public',
            'db.operation': 'SELECT',
            'out.host': 'project.supabase.co',
            'error.type': 'PostgrestError',
            'error.message': 'Error: Supabase request failed',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.postgrestBuilderThenTransportError(),
      },
      {
        name: 'RealtimeChannel.send() returns timed out',
        operationName: 'supabase.messaging.send',
        expectedSpan: {
          name: 'supabase.messaging.send',
          service: 'test',
          resource: 'test-room',
          type: 'messaging',
          meta: {
            component: 'supabase',
            'span.kind': 'producer',
            'messaging.system': 'supabase',
            'messaging.destination.name': 'test-room',
            'messaging.destination.kind': 'topic',
            'messaging.operation': 'send',
            'error.type': 'RealtimeSendError',
            'error.message': 'Realtime send returned timed out',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.realtimeChannelSendTimeout(),
      },
    ]

    for (const testCase of cases) {
      it(testCase.name, async () => {
        return runServerlessContract({
          agent,
          tracer: meta.tracer,
          operationName: testCase.operationName,
          scenario: 'error',
          expectedSpan: testCase.expectedSpan,
          run: testCase.run,
        })
      })
    }

    it('preserves GoTrueClient.getUser() opt-in rejection behavior', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.getuser',
        scenario: 'error',
        expectedSpan: cases[0].expectedSpan,
        run: () => testSetup.goTrueClientGetUserRejected(),
        shouldReject: true,
      })
    })

    it('records the HTTP status when GoTrueClient.getUser() rejects an API error', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.http.getuser',
        scenario: 'error',
        expectedSpan: {
          name: 'supabase.http.getuser',
          service: 'test',
          resource: 'GET /auth/v1/user',
          type: 'http',
          meta: {
            component: 'supabase',
            'span.kind': 'client',
            'http.method': 'GET',
            'http.url': 'https://project.supabase.co/auth/v1/user',
            'http.status_code': '401',
            'error.type': 'AuthApiError',
            'error.message': 'Invalid token',
            'error.stack': ANY_STRING,
          },
          error: 1,
        },
        run: () => testSetup.goTrueClientGetUserApiErrorRejected(),
        shouldReject: true,
      })
    })

    it('preserves StorageBucketApi.listBuckets() opt-in rejection behavior', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.storage.request',
        scenario: 'error',
        expectedSpan: cases[1].expectedSpan,
        run: () => testSetup.storageBucketApiListBucketsRejected(),
        shouldReject: true,
      })
    })

    it('preserves PostgrestBuilder.then() opt-in rejection behavior', async () => {
      return runServerlessContract({
        agent,
        tracer: meta.tracer,
        operationName: 'supabase.database.query',
        scenario: 'error',
        expectedSpan: {
          ...cases[4].expectedSpan,
          meta: {
            ...cases[4].expectedSpan.meta,
            'error.type': 'Error',
            'error.message': 'Supabase request failed',
          },
        },
        run: () => testSetup.postgrestBuilderThenRejected(),
        shouldReject: true,
      })
    })
  })

  describe('configuration', () => {
    it('preserves behavior when disabled', async () => {
      const receivedTraces = []
      const collectTraces = traces => receivedTraces.push(...traces)
      agent.reload('supabase', false)
      agent.subscribe(collectTraces)

      const rootTraceAssertion = agent.assertSomeTraces((traces) => {
        assert.ok(traces.flat().some(span => span.name === serverlessRootName))
      }, { spanResourceMatch: new RegExp(serverlessRootName.replaceAll('.', '\\.')) })

      try {
        const result = await meta.tracer.trace(serverlessRootName, async () => testSetup.storageFileList())
        await rootTraceAssertion

        assert.strictEqual(result.error, null)
        assert.strictEqual(receivedTraces.flat().some(span => span.meta?.component === 'supabase'), false)
      } finally {
        agent.unsubscribe(collectTraces)
        agent.reload('supabase', {})
      }
    })
  })
})

describe('with OpenTelemetry HTTP semantics', () => {
  const otelTestSetup = new TestSetup()
  let originalEnv

  before(() => {
    originalEnv = process.env
    process.env = {
      ...originalEnv,
      DD_TRACE_OTEL_SEMANTICS_ENABLED: 'true',
      DD_TRACE_SAMPLING_RULES: JSON.stringify([
        { resource: 'GET', sample_rate: 1 },
        { resource: 'POST', sample_rate: 1 },
        { resource: 'HTTP', sample_rate: 1 },
        { sample_rate: 0 },
      ]),
    }
  })

  after(() => {
    process.env = originalEnv
  })

  createIntegrationTestSuite('supabase', '@supabase/supabase-js', {
    category: 'cloud-provider',
  }, (meta) => {
    before(async () => {
      await otelTestSetup.setup(meta.mod)
    })

    after(async () => {
      await otelTestSetup.teardown()
    })

    for (const { queryStringObfuscation, query } of [
      { queryStringObfuscation: 'width=[^&]*', query: '?<redacted>&height=200' },
      { queryStringObfuscation: '', query: '?width=100&height=200' },
      { queryStringObfuscation: '.*', query: '' },
    ]) {
      it(`applies Storage query obfuscation ${JSON.stringify(queryStringObfuscation)} to url.full`, async () => {
        meta.tracer.use('supabase', { queryStringObfuscation })
        const assertion = meta.agent.assertFirstTraceSpan({
          name: 'GET',
          meta: {
            'url.full': 'https://project.supabase.co/storage/v1/render/image/authenticated/files/avatar.png' + query,
          },
        })

        try {
          const [, result] = await Promise.all([assertion, otelTestSetup.storageFileDownloadWithTransform()])
          assert.ifError(result.error)
        } finally {
          meta.tracer.use('supabase')
        }
      })
    }

    for (const { plugin, method, url, run } of [
      {
        plugin: '@supabase/storage-js:handleRequest',
        method: 'POST',
        url: 'https://project.supabase.co/storage/v1/object/list/files',
        run: () => otelTestSetup.storageFileList(),
      },
      {
        plugin: '@supabase/auth-js:GoTrueClient_getUser',
        method: 'GET',
        url: 'https://project.supabase.co/auth/v1/user',
        run: () => otelTestSetup.goTrueClientGetUser(),
      },
      {
        plugin: '@supabase/functions-js:FunctionsClient_invoke',
        method: 'POST',
        url: 'https://project.supabase.co/functions/v1/hello',
        run: () => otelTestSetup.functionsClientInvoke(),
      },
    ]) {
      it(`records the OTel attributes when the ${plugin} span starts`, async () => {
        const channel = require('dc-polyfill').channel(`tracing:orchestrion:${plugin}:start`)
        let live
        const onStart = ctx => { live = { ...ctx.currentStore.span.context().getTags() } }
        channel.subscribe(onStart)
        try {
          const [, result] = await Promise.all([
            meta.agent.assertFirstTraceSpan({ name: method }),
            run(),
          ])
          assert.ifError(result.error)
        } finally {
          channel.unsubscribe(onStart)
        }

        assertObjectContains(live, {
          'http.request.method': method,
          'url.full': url,
          'server.address': 'project.supabase.co',
          'server.port': 443,
        })
        for (const key of ['http.method', 'http.url', 'out.host', 'http.status_code']) {
          assert.ok(!Object.hasOwn(live, key), `${key} must not be recorded in OTel mode`)
        }
      })
    }

    it('preserves Functions invalid URL errors', async () => {
      const { FunctionsClient } = meta.versionMod.get('@supabase/functions-js')
      const fetch = sinon.stub()
      const client = new FunctionsClient('invalid', { customFetch: fetch })
      const assertion = meta.agent.assertFirstTraceSpan({
        name: 'POST',
        resource: 'POST',
        error: 1,
        meta: { 'url.full': 'invalid/hello' },
      })

      const [, result] = await Promise.all([assertion, client.invoke('hello')])
      assert.strictEqual(fetch.called, false)
      assert.strictEqual(result.error.code, 'ERR_INVALID_URL')
      assert.strictEqual(result.data, null)
    })

    for (const {
      description, functionName = 'hello', region, clientRegion, query = '', requestQuery = query,
      queryStringObfuscation,
    } of [
        { description: 'invocation region', region: 'us-east-1', query: '?forceFunctionRegion=us-east-1' },
        { description: 'client region', clientRegion: 'eu-west-1', query: '?forceFunctionRegion=eu-west-1' },
        {
          description: 'invocation region override',
          clientRegion: 'eu-west-1',
          region: 'us-east-1',
          query: '?forceFunctionRegion=us-east-1',
        },
        { description: 'any region override', clientRegion: 'eu-west-1', region: 'any' },
        { description: 'default region' },
        {
          description: 'existing query and fragment',
          functionName: 'hello?name=test#fragment',
          region: 'us-east-1',
          query: '?name=test&forceFunctionRegion=us-east-1',
          requestQuery: '?name=test&forceFunctionRegion=us-east-1#fragment',
        },
        {
          description: 'existing region replacement',
          functionName: 'hello?forceFunctionRegion=eu-west-1',
          region: 'us-east-1',
          query: '?forceFunctionRegion=us-east-1',
        },
        {
          description: 'query without a region',
          functionName: 'hello?name=test#fragment',
          query: '?name=test',
          requestQuery: '?name=test#fragment',
        },
        {
          description: 'custom query obfuscation',
          region: 'us-east-1',
          queryStringObfuscation: 'forceFunctionRegion=[^&]*',
          query: '?<redacted>',
          requestQuery: '?forceFunctionRegion=us-east-1',
        },
        {
          description: 'disabled query obfuscation',
          region: 'us-east-1',
          queryStringObfuscation: '',
          query: '?forceFunctionRegion=us-east-1',
        },
        {
          description: 'full query obfuscation',
          region: 'us-east-1',
          queryStringObfuscation: '.*',
          requestQuery: '?forceFunctionRegion=us-east-1',
        },
      ]) {
      it(`uses the Functions ${description} in url.full`, async () => {
        const { FunctionsClient } = meta.versionMod.get('@supabase/functions-js')
        const fetch = sinon.stub().resolves(new Response('{"ok":true}', {
          headers: { 'content-type': 'application/json' },
        }))
        const client = new FunctionsClient('https://project.supabase.co/functions/v1', {
          customFetch: fetch,
          region: clientRegion,
        })
        meta.tracer.use('supabase', queryStringObfuscation === undefined ? {} : { queryStringObfuscation })
        const assertion = meta.agent.assertFirstTraceSpan({
          name: 'POST',
          resource: 'POST',
          meta: { 'url.full': 'https://project.supabase.co/functions/v1/hello' + query },
        })

        try {
          const [, result] = await Promise.all([assertion, client.invoke(functionName, { region })])
          assert.strictEqual(fetch.firstCall.args[0], 'https://project.supabase.co/functions/v1/hello' + requestQuery)
          assert.deepStrictEqual(result.data, { ok: true })
          assert.ifError(result.error)
        } finally {
          meta.tracer.use('supabase')
        }
      })
    }

    for (const { operationName, resource, method, url, run } of [
      {
        operationName: 'supabase.storage.request',
        resource: 'POST',
        method: 'POST',
        url: 'https://project.supabase.co/storage/v1/object/list/files',
        run: () => otelTestSetup.storageFileList(),
      },
      {
        operationName: 'supabase.http.getuser',
        resource: 'GET',
        method: 'GET',
        url: 'https://project.supabase.co/auth/v1/user',
        run: () => otelTestSetup.goTrueClientGetUser(),
      },
      {
        operationName: 'supabase.http.invoke',
        resource: 'POST',
        method: 'POST',
        url: 'https://project.supabase.co/functions/v1/hello',
        run: () => otelTestSetup.functionsClientInvoke(),
      },
      {
        operationName: 'supabase.http.invoke',
        resource: 'HTTP',
        method: '_OTHER',
        url: 'https://project.supabase.co/functions/v1/hello',
        run: () => otelTestSetup.functionsClientInvokeUnknownMethod(),
      },
    ]) {
      it(`uses the OTel ${resource} resource before sampling ${operationName}`, async () => {
        const assertion = meta.agent.assertFirstTraceSpan(span => {
          assert.strictEqual(Object.hasOwn(span.meta, 'http.method'), false)
          assert.strictEqual(Object.hasOwn(span.meta, '_dd.otel.instrumentation_http_resource'), false)
          assertObjectContains(span, {
            name: resource,
            resource,
            meta: { 'http.request.method': method, 'url.full': url, 'server.address': 'project.supabase.co' },
            metrics: { _sampling_priority_v1: 2, '_dd.rule_psr': 1, 'server.port': 443 },
          })
          for (const key of ['http.url', 'out.host', 'http.status_code']) {
            assert.strictEqual(Object.hasOwn(span.meta, key), false)
          }
          if (method === '_OTHER') {
            assert.strictEqual(span.meta['http.request.method_original'], 'PROPFIND')
          }
        })

        const [, result] = await Promise.all([assertion, run()])
        assert.ifError(result.error)
      })
    }
  })
})
