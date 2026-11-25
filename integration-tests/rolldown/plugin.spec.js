'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const { sandboxCwd, useSandbox } = require('../helpers')
const { assertAppTraces, build, fixtureDependencies, formats, supportsNode } = require('../vite/helpers')

const rolldownVersion = process.env.ROLLDOWN_PLUGIN_TEST_VERSION || 'latest'

describe(`Rolldown plugin with Rolldown ${rolldownVersion}`, function () {
  this.timeout(180_000)

  useSandbox([`rolldown@${rolldownVersion}`, ...fixtureDependencies], false, [
    path.join(__dirname, 'app'),
    path.join(__dirname, '../vite/plugin'),
  ])

  before(function () {
    if (!supportsNode(['rolldown'])) {
      // Older Node.js release lines may not meet Rolldown's engine requirements.
      this.skip()
    }
  })

  for (const [format, extension] of Object.entries(formats)) {
    describe(`${extension} output`, () => {
      let cwd

      before(() => {
        cwd = path.join(sandboxCwd(), 'app')
        build(cwd, 'rolldown', format, undefined, ['-c'])
      })

      it('traces CJS, ESM and Orchestrion targets', async () => {
        await assertAppTraces(path.join(cwd, `dist-${format}`, `server.${extension}`))
      })

      it('defines require, __filename and __dirname for bundled CommonJS modules', () => {
        const entry = fs.realpathSync(path.join(cwd, `dist-${format}`, `globals.${extension}`))
        const globals = JSON.parse(execFileSync(process.execPath, [entry], {
          cwd,
          env: { ...process.env, NODE_OPTIONS: '' },
          encoding: 'utf8',
        }))

        assert.deepStrictEqual(globals, {
          dirname: path.dirname(entry),
          filename: entry,
          separator: path.sep,
          tracer: fs.realpathSync(path.join(sandboxCwd(), 'node_modules', 'dd-trace', 'index.js')),
        })
      })
    })
  }
})
