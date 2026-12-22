'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const { gte } = require('semver')

const { sandboxCwd, useSandbox } = require('../helpers')
const { BUN } = require('../helpers/bun')

const exec = promisify(execFile)
const runtime = process.env.DD_TEST_BUN || BUN

describe('Experimental Bun ESM/CJS instrumentation: onLoad', function () {
  this.timeout(30_000)

  before(async function () {
    const { stdout } = await exec(runtime, ['-p', 'process.versions.bun'])
    if (!gte(stdout.trim(), '1.5.0')) {
      // Older Bun releases cannot load CommonJS source from onLoad.
      this.skip()
    }
  })

  useSandbox(['hono@4'], false, ['integration-tests/bun/onload'])

  for (const [scenario, description] of Object.entries({
    directory: 'instrument Hono under a middleware-service directory',
    prisma: 'instrument Prisma clients generated outside node_modules',
    facade: 'load the original ESM exports when facade creation throws',
    rewrite: 'load the original source when transformer initialization throws',
    hook: 'preserve CommonJS exports when a hook throws',
    application: 'propagate the original application error through import and require',
  })) {
    it(`should ${description}`, async () => {
      const { stdout } = await exec(runtime, ['--preload', 'dd-trace/bun', 'onload/app.mjs', scenario], {
        cwd: sandboxCwd(),
        timeout: 20_000,
        env: { ...process.env, DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false', DD_TRACE_STARTUP_LOGS: 'false' },
      })
      assert.match(stdout, /^ok$/m)
    })
  }
})
