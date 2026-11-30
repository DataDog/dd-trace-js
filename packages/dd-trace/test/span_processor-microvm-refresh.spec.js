'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')

require('./setup/core')

describe('SpanProcessor on a MicroVM identity refresh', function () {
  this.timeout(30_000)

  /**
   * Runs the real tracer in a MicroVM child process across /ready and /run and returns the names
   * of the spans it exported.
   * @param {boolean} [microVm]
   * @returns {string[]}
   */
  function run (microVm = true) {
    const script = `
      const dc = require('dc-polyfill')
      const tracer = require(${JSON.stringify(path.resolve(__dirname, '../../..'))})
      tracer.init({ flushInterval: 0, telemetry: { enabled: false }, remoteConfig: { enabled: false } })
      const exported = []
      tracer._tracer._processor._exporter.export = spans => exported.push(...spans.map(span => span.name))
      const start = dc.channel('http.server.request.start')

      const crossing = tracer.startSpan('crossing')
      const parent = tracer.startSpan('crossing-parent')
      start.publish({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/ready' } })
      start.publish({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      crossing.finish()
      tracer.startSpan('late-child', { childOf: parent }).finish()
      parent.finish()
      tracer.startSpan('post-run').finish()

      process.stdout.write(JSON.stringify(exported), () => process.exit(0))
    `
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
    delete env.AWS_LAMBDA_MICROVM_IMAGE_ARN
    if (microVm) env.AWS_LAMBDA_MICROVM_IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:test'
    env.DD_TRACE_AGENT_URL = 'http://127.0.0.1:1'
    const result = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8', timeout: 20_000, env })

    assert.strictEqual(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }

  it('drops traces started before the snapshot, including spans started after /run', () => {
    assert.deepStrictEqual(run(), ['post-run'])
  })

  it('exports every trace outside a MicroVM', () => {
    assert.deepStrictEqual(run(false), ['crossing', 'crossing-parent', 'late-child', 'post-run'])
  })
})
