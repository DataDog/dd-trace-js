'use strict'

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
      // Older release lines also run this suite on Node.js versions Rolldown does not support.
      this.skip()
    }
  })

  for (const [format, extension] of Object.entries(formats)) {
    it(`traces CJS, ESM and Orchestrion targets in ${extension} output`, async () => {
      const cwd = path.join(sandboxCwd(), 'app')
      build(cwd, 'rolldown', format, undefined, ['-c'])
      await assertAppTraces(path.join(cwd, `dist-${format}`, `server.${extension}`))
    })
  }
})
