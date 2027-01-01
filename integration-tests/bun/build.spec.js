'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { rename } = require('node:fs/promises')
const { join } = require('node:path')
const { promisify } = require('node:util')

const { FakeAgent, sandboxCwd, useSandbox } = require('../helpers')

const exec = promisify(execFile)

describe('Bun build plugin', function () {
  this.timeout(60_000)
  useSandbox([
    'bun@1.5.0', 'express@5', 'hono@4', 'graphql@16', '@aws-sdk/client-s3@3', '@langchain/core@1',
  ], false, ['integration-tests/bun/bundling'])

  for (const [mode, minification] of [
    ['bundle', 'no minification'],
    ['executable', 'identifier minification'],
    ['aot', 'full minification'],
  ]) {
    it(`preserves CommonJS, ESM and rewritten spans with Bun.build (${mode}, ${minification})`, async () => {
      const cwd = sandboxCwd()
      const bun = join(cwd, 'node_modules', '.bin', 'bun')
      await exec(bun, ['bundling/build.mjs', mode], { cwd })
      const modules = join(cwd, 'node_modules')
      const hidden = join(cwd, 'build-dependencies')
      // The executable must not consult the build machine's package.json files.
      await rename(modules, hidden)
      const agent = new FakeAgent()
      try {
        await agent.start()
        const env = {
          ...process.env,
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        }
        const message = agent.assertMessageReceived(({ payload }) => {
          const spans = payload.flat()
          const requests = spans.filter(span => span.name === 'express.request')
          assert.strictEqual(requests.length, 1)
          assert.strictEqual(requests[0].resource, 'GET /hello/:id')
          const trace = spans.filter(span => span.trace_id.toString() === requests[0].trace_id.toString())
          assert.ok(trace.some(span => span.name === 'router.middleware'))
          assert.strictEqual(trace.filter(span => span.name === 'graphql.execute').length, 1)
          const aws = trace.find(span => span.name === 'aws.request')
          assert.strictEqual(aws?.meta['aws.operation'], 'listBuckets')
          assert.strictEqual(aws.resource, 'listBuckets')
          const langchain = trace.find(span => span.name === 'langchain.request')
          assert.strictEqual(langchain?.resource, 'langchain_core.runnables.RunnableSequence')
        }, 20_000)
        const run = mode === 'bundle'
          ? exec(join(hidden, '.bin', 'bun'), ['dist/app.js'], { cwd, env })
          : exec(join(cwd, mode), [], { cwd, env })
        await Promise.all([run, message])
      } finally {
        await Promise.all([agent.stop(), rename(hidden, modules)])
      }
    })
  }

  it('respects explicit minification options and warns only when name preservation is disabled', async () => {
    const cwd = sandboxCwd()
    const bun = join(cwd, 'node_modules', '.bin', 'bun')
    const { stderr } = await exec(bun, ['bundling/minify.mjs'], { cwd })
    assert.strictEqual(stderr.match(/minify\.keepNames: false/g)?.length, 1)
  })

  it('leaves excluded ESM packages to other plugins and preserves application errors', async () => {
    const cwd = sandboxCwd()
    const bun = join(cwd, 'node_modules', '.bin', 'bun')
    await exec(bun, ['bundling/excluded.mjs'], {
      cwd,
      env: { ...process.env, DD_TRACE_DISABLED_INSTRUMENTATIONS: 'hono' },
    })
  })
})
