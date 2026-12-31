'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { join } = require('node:path')

const { describe, it } = require('mocha')

describe('OpenFeature building blocks through the public tracer entrypoints', () => {
  /** @param {boolean} remoteConfig */
  function run (remoteConfig) {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [join(__dirname, 'app/building-blocks.js')], {
        timeout: 15_000,
        env: {
          ...process.env,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
          DD_REMOTE_CONFIG_ENABLED: String(remoteConfig),
          DD_TRACE_STARTUP_LOGS: 'false',
        },
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message))
        else resolve({ stdout })
      })
    })
  }

  it('initializes offline and delivers optional exposure and evaluation tracking', async () => {
    const { stdout } = await run(false)
    assert.deepStrictEqual(JSON.parse(stdout), {
      status: 'READY', exposures: 1, evaluationCount: 10, configurationRequests: 0,
    })
  })

  it('rejects a configuration poll in the offline-only scenario', async () => {
    await assert.rejects(run(true), { message: /AssertionError[\s\S]*\/v0\.7\/config/ })
  })
})
