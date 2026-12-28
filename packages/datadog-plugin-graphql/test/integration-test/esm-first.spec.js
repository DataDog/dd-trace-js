'use strict'

const assert = require('node:assert/strict')
const Module = require('node:module')

const semver = require('semver')

const { engines, nodeMaxMajor } = require('../../../../package.json')
const {
  FakeAgent,
  sandboxCwd,
  spawnPluginIntegrationTestProcAndExpectExit,
  useSandbox,
} = require('../../../../integration-tests/helpers')
const { isTrue } = require('../../../dd-trace/src/guardrails/util')
const { isSyncLoaderHookVersionSupported } = require('../../../dd-trace/src/register-loader')

// GraphQL 17 selects its module-sync export only when require(esm) is enabled.
const supportedRuntime = isTrue(process.env.DD_INJECT_FORCE) ||
  semver.satisfies(process.version, `${engines.node} <${nodeMaxMajor}`)
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- Feature detection skips unsupported runtimes.
const describeEsmFirst = supportedRuntime && process.features.require_module ? describe : describe.skip
// Earlier loaders can instrument import(), but cannot observe GraphQL's ESM internals loaded through require().
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- Feature detection for require(esm) hooks.
const hasRequireEsmHooks = typeof Module.registerHooks === 'function'

// The spawn helper adds its own loader unless NODE_OPTIONS has an import, so import an empty module.
const NO_LOADER = '--import data:text/javascript,'

describeEsmFirst('GraphQL ESM-first exports', () => {
  for (const version of ['16.14.2', '17.0.2']) {
    describe(`graphql@${version}`, () => {
      let agent

      useSandbox([`graphql@${version}`], false, [
        './packages/datadog-plugin-graphql/test/integration-test/esm-first.mjs',
        './packages/datadog-plugin-graphql/test/integration-test/subpath.mjs',
      ])

      beforeEach(async () => {
        agent = await new FakeAgent().start()
      })

      afterEach(async () => {
        await agent.stop()
      })

      for (const [mode, nodeOptions] of [
        ['import', '--import dd-trace/register.js'],
        ['require', '--import dd-trace/register.js'],
        ['require', NO_LOADER],
        ['require subpaths', NO_LOADER],
      ]) {
        const hasHooks = nodeOptions === NO_LOADER ? isSyncLoaderHookVersionSupported() : hasRequireEsmHooks
        for (const outcome of ['success', 'error', 'disabled']) {
          const needsRequireEsmHooks = mode !== 'import' && semver.gte(version, '17.0.0') && outcome !== 'disabled'
          const test = needsRequireEsmHooks && !hasHooks ? it.skip : it

          test(`traces ${mode}${nodeOptions === NO_LOADER ? ' without a loader' : ''} with ${outcome}`, async () => {
            const received = agent.assertMessageReceived(({ payload }) => {
              const spans = payload.flat()
              const graphqlSpans = spans.filter(span => span.name.startsWith('graphql.'))
              if (outcome === 'disabled') {
                assert.equal(graphqlSpans.length, 0)
                assert.ok(spans.some(span => span.name === 'test.graphql'))
                return
              }

              const counts = {}
              for (const span of graphqlSpans) counts[span.name] = (counts[span.name] || 0) + 1
              assert.deepEqual(counts, {
                'graphql.parse': 2,
                'graphql.validate': 1,
                'graphql.execute': 1,
                'graphql.resolve': 1,
              })

              const execute = graphqlSpans.find(span => span.name === 'graphql.execute')
              const resolve = graphqlSpans.find(span => span.name === 'graphql.resolve')
              assert.equal(execute.resource, 'query Hello{hello(name:"")}')
              assert.equal(execute.meta['graphql.source'], 'query Hello { greeting: hello(name: "world") }')
              assert.equal(resolve.resource, 'hello:String')
              assert.equal(execute.error, outcome === 'error' ? 1 : 0)
              assert.equal(resolve.error, outcome === 'error' ? 1 : 0)
              if (outcome === 'error') {
                assert.equal(execute.meta['error.message'], 'resolver failed')
                assert.equal(resolve.meta['error.message'], 'resolver failed')
              }
            })

            await Promise.all([
              received,
              spawnPluginIntegrationTestProcAndExpectExit(sandboxCwd(), 'esm-first.mjs', agent.port, {
                NODE_OPTIONS: nodeOptions,
                GRAPHQL_VERSION: version,
                LOAD_MODE: mode,
                OUTCOME: outcome,
              }),
            ])
          }).timeout(50000)
        }
      }

      const itSubpath = semver.gte(version, '17.0.0') && !isSyncLoaderHookVersionSupported() ? it.skip : it
      for (const [subpath, spanName] of [
        ['graphql/execution', 'graphql.execute'],
        ['graphql/graphql', 'graphql.execute'],
        ['graphql/language', 'graphql.parse'],
        ['graphql/validation', 'graphql.validate'],
      ]) {
        itSubpath(`traces an application that requires only ${subpath}`, async () => {
          await Promise.all([
            agent.assertMessageReceived(({ payload }) => {
              assert.ok(payload.flat().some(span => span.name === spanName))
            }),
            spawnPluginIntegrationTestProcAndExpectExit(sandboxCwd(), 'subpath.mjs', agent.port, {
              NODE_OPTIONS: NO_LOADER,
              SUBPATH: subpath,
            }),
          ])
        }).timeout(50000)
      }
    })
  }
})
