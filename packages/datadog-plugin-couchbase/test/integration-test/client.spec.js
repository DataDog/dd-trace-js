'use strict'

const assert = require('node:assert/strict')
const { join } = require('node:path')
const { inspect } = require('node:util')

const { before } = require('mocha')

const {
  FakeAgent,
  sandboxCwd,
  useSandbox,
  checkSpansForServiceName,
  spawnPluginIntegrationTestProcAndExpectExit,
  varySandbox,
  stopProc,
} = require('../../../../integration-tests/helpers')
const { withVersions } = require('../../../dd-trace/test/setup/mocha')

describe('esm', () => {
  let agent
  let proc

  // test against later versions because server.mjs uses newer package syntax
  const range = `>=4.0.0 ${process.env.COUCHBASE_TEST_VERSION ?? ''}`
  withVersions('couchbase', 'couchbase', range, (_versionKey, _moduleName, resolvedVersion) => {
    useSandbox([`couchbase@${resolvedVersion}`], false, [
      './packages/datadog-plugin-couchbase/test/integration-test/*'])

    before(() => {
      const { version } = require(join(sandboxCwd(), 'node_modules', 'couchbase', 'package.json'))
      assert.strictEqual(version, resolvedVersion)
    })

    beforeEach(async () => {
      agent = await new FakeAgent().start()
    })

    const variants = varySandbox('server.mjs', {
      bindingName: 'couch',
      packageName: 'couchbase',
      defaultExport: true,
      namedExports: ['connect'],
      namedExportBinding: 'namespace',
    })

    afterEach(async () => {
      await stopProc(proc)
      await agent.stop()
    })

    for (const variant of Object.keys(variants)) {
      it(`is instrumented ${variant}`, async () => {
        const res = agent.assertMessageReceived(({ headers, payload }) => {
          assert.strictEqual(headers.host, `127.0.0.1:${agent.port}`)
          assert.ok(Array.isArray(payload), `Expected array, got ${inspect(payload)}`)
          assert.strictEqual(checkSpansForServiceName(payload, 'couchbase.upsert'), true)
        })

        proc = await spawnPluginIntegrationTestProcAndExpectExit(sandboxCwd(), variants[variant], agent.port)
        await res
      }).timeout(20000)
    }
  })
})
