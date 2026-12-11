'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { join } = require('node:path')

const { describe, it } = require('mocha')

describe('OpenFeature building blocks through the public tracer entrypoints', () => {
  it('initializes offline and delivers optional exposure and evaluation tracking', async () => {
    const { stdout } = await new Promise((resolve, reject) => {
      execFile(process.execPath, [join(__dirname, 'app/building-blocks.js')], {
        timeout: 15_000,
        env: {
          ...process.env,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
          DD_REMOTE_CONFIG_ENABLED: 'false',
          DD_TRACE_STARTUP_LOGS: 'false',
        },
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message))
        else resolve({ stdout })
      })
    })
    assert.deepStrictEqual(JSON.parse(stdout), {
      status: 'READY', exposures: 1, evaluationCount: 10, configurationRequests: 0,
    })
  })
})
