'use strict'

const assert = require('node:assert/strict')
const { join } = require('node:path')

const { assertObjectContains, FakeAgent, sandboxCwd, spawnProcAndExpectExit, useSandbox } = require('./helpers')

describe('OTLP Log Export', () => {
  let agent
  let cwd
  const timeout = 10000

  useSandbox(['@opentelemetry/api-logs', '@opentelemetry/api', 'winston'])

  before(async () => {
    cwd = sandboxCwd()
    agent = await new FakeAgent().start()
  })

  after(async () => {
    await agent.stop()
  })

  it('should export logs in OTLP JSON format via dd-trace', async () => {
    const received = []
    const onExport = received.push.bind(received)
    agent.once('otlp-logs', onExport)
    try {
      await spawnProcAndExpectExit(join(cwd, 'opentelemetry/otlp-logs.js'), {
        cwd,
        env: {
          DD_TRACE_AGENT_PORT: agent.port,
          DD_LOGS_OTEL_ENABLED: 'true',
          OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${agent.port}/v1/logs`,
          OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '2',
          DD_SERVICE: 'otlp-logs-test-service',
          DD_ENV: 'test',
          DD_VERSION: '1.0.0',
        },
      }, undefined, undefined, timeout)
    } finally {
      agent.off('otlp-logs', onExport)
    }

    assert.strictEqual(received.length, 1, 'Expected an OTLP logs request')
    const [{ headers, payload }] = received

    // dd-trace serializes traceId/spanId as Buffer even under http/json, so the JSON parser
    // re-hydrates them as `{ type: 'Buffer', data: [...] }`.
    const traceIdBytes = Array.from(Buffer.from('1234567890abcdef1234567890abcdef', 'hex'))
    const spanIdBytes = Array.from(Buffer.from('1234567890abcdef', 'hex'))

    assertObjectContains({ headers, payload }, {
      headers: { 'content-type': 'application/json' },
      payload: {
        resourceLogs: [{
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'otlp-logs-test-service' } },
              { key: 'service.version', value: { stringValue: '1.0.0' } },
              { key: 'deployment.environment.name', value: { stringValue: 'test' } },
            ],
          },
          scopeLogs: [{
            scope: { name: 'otlp-logs-test', version: '1.0.0' },
            schemaUrl: 'https://opentelemetry.io/schemas/1.27.0',
            logRecords: [
              {
                severityText: 'INFO',
                body: { stringValue: 'plain message' },
                attributes: [{ key: 'test.key', value: { stringValue: 'test.value' } }],
              },
              {
                severityText: 'ERROR',
                severityNumber: 17,
                body: { stringValue: 'correlated error message' },
                traceId: { type: 'Buffer', data: traceIdBytes },
                spanId: { type: 'Buffer', data: spanIdBytes },
              },
            ],
          }],
        }],
      },
    })

    assert.strictEqual(payload.resourceLogs[0].scopeLogs[0].logRecords.length, 2)
  })

  it('should keep log injection in native logger output without adding dd attributes to OTLP records', async () => {
    const received = []
    const onExport = received.push.bind(received)
    let stdout = ''
    agent.on('otlp-logs', onExport)
    try {
      await spawnProcAndExpectExit(join(cwd, 'opentelemetry/otlp-logs-winston.js'), {
        cwd,
        env: {
          DD_TRACE_AGENT_PORT: agent.port,
          DD_LOGS_OTEL_ENABLED: 'true',
          DD_LOGS_INJECTION: 'true',
          OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${agent.port}/v1/logs`,
          OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '1',
        },
      }, data => { stdout += data }, undefined, timeout)
    } finally {
      agent.off('otlp-logs', onExport)
    }

    const winstonLine = stdout.split('\n').find(line => line.includes('winston message'))
    assert.ok(winstonLine, 'Expected the winston line on stdout')
    const { dd } = JSON.parse(winstonLine)
    assert.match(dd.trace_id, /^[0-9a-f]{32}$/)
    assert.match(dd.span_id, /^\d+$/)

    // Native logger output is never bridged to OTLP: only the OTel Logs API record is exported,
    // and it carries the trace context in its own fields, not as dd.* attributes.
    const logRecords = received.flatMap(({ payload }) =>
      payload.resourceLogs.flatMap(({ scopeLogs }) => scopeLogs.flatMap(({ logRecords }) => logRecords))
    )
    assert.strictEqual(logRecords.length, 1)
    const [record] = logRecords
    assert.deepStrictEqual(record.body, { stringValue: 'otel message' })
    assert.strictEqual(Buffer.from(record.traceId.data).toString('hex'), dd.trace_id)
    assert.ok(!record.attributes?.some(({ key }) => key.startsWith('dd.')), 'Expected no dd.* attributes')
  })
})
