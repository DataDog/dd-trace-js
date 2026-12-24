'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')

const { ERROR_MESSAGE, ERROR_STACK, ERROR_TYPE } = require('../../dd-trace/src/constants')
const { getErrorType } = require('../../dd-trace/src/util')
const agent = require('../../dd-trace/test/plugins/agent')
const { breakThen, unbreakThen } = require('../../dd-trace/test/plugins/helpers')
const { withNamingSchema, withPeerService, withVersions } = require('../../dd-trace/test/setup/mocha')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { temporaryWarningExceptions } = require('../../dd-trace/test/setup/core')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { expectedSchema, rawExpectedSchema } = require('./naming')
describe('Plugin', () => {
  let elasticsearch
  let tracer

  withVersions('elasticsearch', ['elasticsearch', '@elastic/elasticsearch'], (version, moduleName) => {
    const metaModule = require(`../../../versions/${moduleName}@${version}`)
    const hasCallbackSupport = !(moduleName === '@elastic/elasticsearch' && metaModule.version().split('.')[0] >= 8)

    describe('elasticsearch', () => {
      beforeEach(() => {
        tracer = require('../../dd-trace')
      })

      describe('without configuration', () => {
        let client

        before(() => {
          return agent.load('elasticsearch')
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          // The legacy `elasticsearch` package emits the deprecated `util._extend` at module load and `util.isArray`
          // at client construction; allow each before its triggering call so the deprecation guard does not throw.
          temporaryWarningExceptions.add('The `util._extend` API is deprecated. Please use Object.assign() instead.')
          elasticsearch = metaModule.get()

          temporaryWarningExceptions.add('The `util.isArray` API is deprecated. Please use `Array.isArray()` instead.')
          client = new elasticsearch.Client({
            node: 'http://localhost:9200',
          })
        })

        afterEach(() => {
          unbreakThen(Promise.prototype)
        })

        it('should sanitize the resource name', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].resource, 'POST /logstash-?.?.?/_search')
            }, { spanResourceMatch: /^POST \/logstash-\?\.\?\.\?\/_search$/ })
            .then(done)
            .catch(done)

          client.search({
            index: 'logstash-2000.01.01',
            body: {},
          }, hasCallbackSupport ? () => {} : undefined)
        })

        describe('with a per-request ID in the path', () => {
          const id = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

          // The update API auto-creates its index, and its unassigned replica would keep the single-node test
          // cluster yellow. Delete it without the traced client so no span leaks into later assertions.
          after(() => httpRequest.delete('http://localhost:9200/updates', { validateStatus: null }))
          const isLegacyClient = moduleName === 'elasticsearch'
          // Clients built for Elasticsearch 6 and earlier require a mapping type and use typed document paths.
          const major = Number(metaModule.version().split('.')[0])
          const type = major < (isLegacyClient ? 16 : 7) ? '_doc' : undefined

          for (const { name, resource, request, isSupported } of [
            {
              name: 'document ID',
              resource: 'GET /logstash-?.?.?/_doc/?',
              request: () => client.get({ index: 'logstash-2000.01.01', type, id }),
            },
            {
              name: 'document ID on update',
              resource: type ? 'POST /updates/_doc/?/_update' : 'POST /updates/_update/?',
              request: () => client.update({ index: 'updates', type, id, body: { doc: {} } }),
            },
            {
              name: 'task ID',
              resource: 'GET /_tasks/?',
              request: () => client.tasks.get(isLegacyClient ? { taskId: `${id}:1` } : { task_id: `${id}:1` }),
              // Legacy clients before 12 have no tasks API.
              isSupported: () => typeof client.tasks?.get === 'function',
            },
          ]) {
            it(`should replace the ${name} in the resource name`, async function () {
              if (isSupported && !isSupported()) this.skip()

              await Promise.all([
                agent.assertFirstTraceSpan({ resource }, { spanResourceMatch: /\/_(?:doc|update|tasks)\// }),
                // The ID does not exist, so the request is expected to fail after the span is created.
                request().catch(() => {}),
              ])
            })
          }
        })

        withPeerService(
          () => tracer,
          'elasticsearch',
          (done) => client.search({
            index: 'docs',
            sort: 'name',
            size: 100,
            body: {
              query: {
                match_all: {},
              },
            },
          // Ignore index_not_found_exception
          }, hasCallbackSupport ? () => done() : undefined)?.catch?.(() => {}),
          'localhost',
          'out.host'
        )

        it('should set the correct tags', done => {
          agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                meta: {
                  component: 'elasticsearch',
                  '_dd.integration': 'elasticsearch',
                  'db.type': 'elasticsearch',
                  'span.kind': 'client',
                  'elasticsearch.method': 'POST',
                  'elasticsearch.url': '/docs/_search',
                  'out.host': 'localhost',
                },
              })

              if (hasCallbackSupport) {
                assertObjectContains(traces[0][0].meta, {
                  'elasticsearch.body': '{"query":{"match_all":{}}}',
                  'elasticsearch.params': '{"sort":"name","size":100}',
                })
              } else {
                assert.ok('elasticsearch.body' in traces[0][0].meta)
                assert.strictEqual(
                  traces[0][0].meta['elasticsearch.body'],
                  '{"query":{"match_all":{}},"sort":"name","size":100}'
                )
              }
            })
            .then(done)
            .catch(done)

          client.search({
            index: 'docs',
            sort: 'name',
            size: 100,
            body: {
              query: {
                match_all: {},
              },
            },
          }, hasCallbackSupport ? () => {} : undefined)
        })

        it('should set the correct tags on msearch', done => {
          agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                meta: {
                  component: 'elasticsearch',
                  'db.type': 'elasticsearch',
                  'span.kind': 'client',
                  'elasticsearch.method': 'POST',
                  'elasticsearch.url': '/_msearch',
                },
              })
              assert.ok('elasticsearch.body' in traces[0][0].meta)
              assert.strictEqual(
                traces[0][0].meta['elasticsearch.body'],
                '[{"index":"docs"},{"query":{"match_all":{}}},{"index":"docs2"},{"query":{"match_all":{}}}]'
              )
            })
            .then(done)
            .catch(done)

          client.msearch({
            body: [
              { index: 'docs' },
              {
                query: {
                  match_all: {},
                },
              },
              { index: 'docs2' },
              {
                query: {
                  match_all: {},
                },
              },
            ],
          }, hasCallbackSupport ? () => {} : undefined)
        })

        it('should skip tags for unavailable fields', done => {
          agent
            .assertSomeTraces(traces => {
              assert.ok(!('elasticsearch.body' in traces[0][0].meta))
            })
            .then(done)
            .catch(done)

          if (hasCallbackSupport) {
            client.ping(err => err && done(err))
          } else {
            client.ping().catch(done)
          }
        })

        if (hasCallbackSupport) {
          describe('when using a callback', () => {
            it('should do automatic instrumentation', done => {
              agent
                .assertSomeTraces(traces => {
                  assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
                  assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
                  assert.strictEqual(traces[0][0].resource, 'HEAD /')
                  assert.strictEqual(traces[0][0].type, 'elasticsearch')
                })
                .then(done)
                .catch(done)

              client.ping(err => err && done(err))
            })

            it('should propagate context', done => {
              agent
                .assertSomeTraces(traces => {
                  assert.ok(
                    Object.hasOwn(traces[0][0], 'parent_id'),
                    `Available keys: ${inspect(Object.keys(traces[0][0]))}`
                  )
                  assert.notStrictEqual(traces[0][0].parent_id, null)
                })
                .then(done)
                .catch(done)

              const span = tracer.startSpan('test')

              tracer.scope().activate(span, () => {
                client.ping(() => span.finish())
              })
            })

            it('should run the callback in the parent context', done => {
              client.ping(error => {
                assert.strictEqual(tracer.scope().active(), null)
                done(error)
              })
            })

            it('should handle errors', done => {
              let error

              agent
                .assertSomeTraces(traces => {
                  assertObjectContains(traces[0][0].meta, {
                    [ERROR_TYPE]: getErrorType(error),
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    component: 'elasticsearch',
                  })
                })
                .then(done)
                .catch(done)

              client.search({ index: 'invalid' }, err => {
                error = err
              })
            })

            it('should support aborting the query', () => {
              client.ping(() => {}).abort()
            })
          })
        }

        describe('when using a promise', () => {
          it('should do automatic instrumentation', done => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
                assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
                assert.strictEqual(traces[0][0].resource, 'HEAD /')
                assert.strictEqual(traces[0][0].type, 'elasticsearch')
              })
              .then(done)
              .catch(done)

            client.ping().catch(done)
          })

          it('should propagate context', done => {
            agent
              .assertSomeTraces(traces => {
                assert.ok(
                  Object.hasOwn(traces[0][0], 'parent_id'),
                  `Available keys: ${inspect(Object.keys(traces[0][0]))}`
                )
                assert.notStrictEqual(traces[0][0].parent_id, null)
              })
              .then(done)
              .catch(done)

            const span = tracer.startSpan('test')

            tracer.scope().activate(span, () => {
              client.ping()
                .then(() => span.finish())
                .catch(done)
            })
          })

          it('should handle errors', done => {
            let error

            agent.assertFirstTraceSpan(span => {
              assert.ok(error)
              assertObjectContains(span, {
                meta: {
                  [ERROR_TYPE]: getErrorType(error),
                  [ERROR_MESSAGE]: error.message,
                  [ERROR_STACK]: error.stack,
                  component: 'elasticsearch',
                },
              })
            })
              .then(done)
              .catch(done)

            client.search({ index: 'invalid' })
              .catch(err => {
                error = err
              })
          })

          it('should support aborting the query', () => {
            const promise = client.ping()
            if (promise.abort) {
              promise.abort()
            }
          })

          it('should work with userland promises', done => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, 'test-elasticsearch')
                assert.strictEqual(traces[0][0].resource, 'HEAD /')
                assert.strictEqual(traces[0][0].type, 'elasticsearch')
              })
              .then(done)
              .catch(done)

            breakThen(Promise.prototype)

            client.ping().catch(done)
          })

          describe('test', () => {
            withNamingSchema(
              () => {
                client.search(
                  { index: 'logstash-2000.01.01', body: {} },
                  hasCallbackSupport ? () => {} : undefined
                )
              },
              rawExpectedSchema.outbound
            )
          })
        })
      })

      describe('with configuration', () => {
        let client

        before(() => {
          return agent.load('elasticsearch', {
            service: 'custom',
            hooks: {
              query: (span, params) => {
                span.addTags({ 'elasticsearch.params': 'foo', 'elasticsearch.method': params.method })
              },
            },
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          elasticsearch = require(`../../../versions/${moduleName}@${version}`).get()
          client = new elasticsearch.Client({
            node: 'http://localhost:9200',
          })
        })

        it('should be configured with the correct values', done => {
          client.search({
            index: 'docs',
            sort: 'name',
            size: 100,
            body: {
              query: {
                match_all: {},
              },
            },
          }, hasCallbackSupport ? () => {} : undefined)

          agent.assertFirstTraceSpan({
            name: expectedSchema.outbound.opName,
            service: 'custom',
            meta: {
              component: 'elasticsearch',
              'elasticsearch.params': 'foo',
              'elasticsearch.method': 'POST',
            },
          })
            .then(done)
            .catch(done)

          if (hasCallbackSupport) {
            client.ping(err => err && done(err))
          } else {
            client.ping().catch(done)
          }
        })

        withNamingSchema(
          () => {
            client.search(
              { index: 'logstash-2000.01.01', body: {} },
              hasCallbackSupport ? () => {} : undefined
            )
          },
          {
            v0: {
              opName: 'elasticsearch.query',
              serviceName: 'custom',
            },
            v1: {
              opName: 'elasticsearch.query',
              serviceName: 'custom',
            },
          }
        )
      })
    })
  })
})
