'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const esbuild = require('esbuild')
const semver = require('semver')

const ddPlugin = require('../../esbuild')

async function main () {
  const { version } = require('ai/package.json')
  // Starting with 7.1.15 the core chunk defines all the instrumented functions.
  const corePath = /^ai\/dist\/core-[\w-]+\.js$/
  const activationArgs = semver.gte(version, '7.1.15') ? `1, ${corePath}` : '2'
  const { outputFiles } = await esbuild.build({
    stdin: {
      contents: `
        import { checkActivation, checkStream } from
          '../../packages/datadog-instrumentations/test/fixtures/ai-activation.js'
        const check = checkActivation('dd-trace:bundler:load')
        const ai = await import('ai')
        check(${activationArgs})
        await checkStream(ai)
        check(${activationArgs})
      `,
      resolveDir: __dirname,
      sourcefile: 'ai-app.mjs',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: [ddPlugin],
    write: false,
  })

  // Preload the tracer, but not the ESM loader. `ai` is inside the bundle, so only
  // the bundler's activation publication can load the integration.
  const { error, status, stderr } = spawnSync(
    process.execPath, ['--require', require.resolve('../../init.js'), '--input-type=module'],
    {
      cwd: __dirname,
      env: { ...process.env, DD_TRACE_STARTUP_LOGS: 'false' },
      encoding: 'utf8',
      input: outputFiles[0].text,
      timeout: 15_000,
    }
  )
  assert.ifError(error)
  assert.strictEqual(status, 0, stderr)
}

main().catch(error => {
  // eslint-disable-next-line no-console
  console.error(error)
  process.exitCode = 1
})
