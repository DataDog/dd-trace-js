'use strict'

const assert = require('node:assert/strict')
const agent = require('../../dd-trace/test/plugins/agent')
const { withVersions } = require('../../dd-trace/test/setup/mocha')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { setup, teardown } = require('./cosmos-helpers')

describe('Plugin', () => {
  describe('azure-cosmos', () => {
    withVersions('azure-cosmos', '@azure/cosmos', (version) => {
      let client
      let container

      beforeEach(async () => {
        // Provision DB/container without emitting azure-cosmos spans (plugin subscriptions stay off).
        await agent.load('azure-cosmos', { enabled: false }, { spanComputePeerService: true })
        ; ({ client, container } = await setup(version))
        agent.reload('azure-cosmos', { enabled: true })
      })

      afterEach(async () => {
        await teardown(client)
        return agent.close()
      })

      it('should create a span', async () => {
        const expectedSpanPromise = agent.assertFirstTraceSpan({
          name: 'cosmosdb.query',
          service: 'test-azure-cosmos',
          type: 'cosmosdb',
          resource: 'create /dbs/testDatabase/colls/testContainer/docs',
          meta: {
            component: 'azure_cosmos',
            'db.system': 'cosmosdb',
            'db.name': 'testDatabase',
            'peer.service': 'testDatabase',
            '_dd.peer.service.source': 'db.name',
            'cosmosdb.container': 'testContainer',
            'cosmosdb.connection.mode': 'gateway',
            'span.kind': 'client',
          },
        })

        await container.items.create({
          id: 'item1',
          productName: 'Test Product',
          productModel: 'Model 1',
        })

        await expectedSpanPromise
      })

      it('should create spans with callback assertion', async () => {
        const expectedResources = [
          'upsert /dbs/testDatabase/colls/testContainer/docs',
          'read /dbs/testDatabase/colls/testContainer/docs',
          'query /dbs/testDatabase/colls/testContainer/docs',
          'delete /dbs/testDatabase/colls/testContainer/docs/?',
        ]

        const validatedResources = new Set()
        const expectedSpanPromise = agent.assertSomeTraces(
          traces => {
            const allSpans = traces.filter(Array.isArray).flat()
            for (const span of allSpans) {
              const resource = span?.resource
              if (!expectedResources.includes(resource) || validatedResources.has(resource)) continue

              assertObjectContains(span, {
                name: 'cosmosdb.query',
                service: 'test-azure-cosmos',
                type: 'cosmosdb',
                meta: {
                  component: 'azure_cosmos',
                  'db.system': 'cosmosdb',
                  'db.name': 'testDatabase',
                  'cosmosdb.container': 'testContainer',
                  'cosmosdb.connection.mode': 'gateway',
                },
              })

              assert(span.meta['http.useragent'].includes('azure-cosmos-js/'), 'expected http.useragent in span meta')
              assert(parseInt(span.meta['db.response.status_code'], 10) >= 200 &&
                parseInt(span.meta['db.response.status_code'], 10) < 300,
                `expected 2xx status code, got ${span.meta['db.response.status_code']}`)

              validatedResources.add(resource)
            }

            const missing = expectedResources.filter(r => !validatedResources.has(r))
            assert.strictEqual(
              missing.length,
              0,
              `still waiting for spans: ${missing.join(', ')}; validated: ${[...validatedResources].join(', ')}`
            )
          }
        )

        await container.items.upsert({ id: 'item1', productName: 'Test Product', productModel: 'Model 1' })

        await container.items
          .query(
            { query: 'SELECT * FROM testContainer p WHERE p.productModel = "Model 1"' },
            { enableCrossPartitionQuery: true }
          )
          .fetchAll()

        await container.item('item1', 'Test Product').delete()

        await expectedSpanPromise
      })

      it('does not create cosmosdb or http spans for empty-path read requests', async () => {
        agent.reload('http', { enabled: true })

        const seenSpans = []
        const collect = (payload) => {
          if (!Array.isArray(payload)) return
          for (const trace of payload) {
            if (!Array.isArray(trace)) continue
            for (const span of trace) seenSpans.push(span)
          }
        }
        agent.subscribe(collect)

        try {
          await client.getDatabaseAccount()

          const markerSeen = agent.assertSomeTraces(traces => {
            const flat = traces.filter(Array.isArray).flat()
            assert.ok(
              flat.some(s => s?.resource === 'upsert /dbs/testDatabase/colls/testContainer/docs'),
              'waiting for marker upsert span'
            )
          })
          await container.items.upsert({ id: 'marker', productName: 'Test Product', productModel: 'Model 1' })
          await markerSeen

          const readSpan = seenSpans.find(
            s => s?.name === 'cosmosdb.query' && s?.resource === 'read '
          )
          assert.equal(readSpan, undefined, 'unexpected cosmosdb read span for empty-path request')

          // Account read uses an empty SDK path, so the http client plugin records
          // http.url ending with the bare endpoint root. The upsert marker hits
          // /dbs/testDatabase/colls/testContainer/docs, so it won't match.
          const accountHttp = seenSpans.find(s =>
            s?.name === 'http.request' && s?.meta?.['http.url']?.endsWith(':8081/')
          )
          assert.equal(accountHttp, undefined, 'unexpected http span for empty-path account read')
        } finally {
          agent.unsubscribe(collect)
          agent.reload('http', { enabled: false })
        }
      })

      it('should create spans if an error occurs', async () => {
        const expectedSpanPromise = agent.assertSomeTraces(
          traces => {
            const allSpans = traces.filter(Array.isArray).flat()
            const conflictCreate = allSpans.find(
              s =>
                s?.resource === 'create /dbs/testDatabase/colls/testContainer/docs' &&
                s?.meta?.['db.response.status_code'] === '409'
            )
            assert.ok(
              conflictCreate,
              'expected 409 create span in payload'
            )

            assertObjectContains(conflictCreate, {
              name: 'cosmosdb.query',
              service: 'test-azure-cosmos',
              type: 'cosmosdb',
              resource: 'create /dbs/testDatabase/colls/testContainer/docs',
              error: 1,
              meta: {
                component: 'azure_cosmos',
                'db.system': 'cosmosdb',
                'db.name': 'testDatabase',
                'db.response.status_code': '409',
                'cosmosdb.container': 'testContainer',
                'cosmosdb.connection.mode': 'gateway',
                'error.message': 'The document already exists in the collection.',
                'error.type': 'ErrorResponse',
              },
            })

            assert(conflictCreate.meta['http.useragent'].includes('azure-cosmos-js/'),
              `expected http.useragent to include 'azure-cosmos-js/', got ${conflictCreate.meta['http.useragent']}`)
          }
        )

        await container.items.upsert({ id: 'item1', productName: 'Test Product', productModel: 'Model 1' })
        void container.items.create({ id: 'item1', productName: 'Test Product', productModel: 'Model 1' })
          .catch(() => { })

        await expectedSpanPromise
      })
    })
  })
})
