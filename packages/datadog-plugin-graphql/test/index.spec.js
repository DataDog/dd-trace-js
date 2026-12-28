'use strict'

const assert = require('node:assert/strict')
const { AsyncResource } = require('node:async_hooks')
const http = require('node:http')
const { setImmediate: setImmediatePromise } = require('node:timers/promises')
const { inspect } = require('node:util')

const dc = require('dc-polyfill')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../integration-tests/helpers')
const { DD_MAJOR } = require('../../../version')
const { storage } = require('../../datadog-core')
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema, withVersions } = require('../../dd-trace/test/setup/mocha')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { expectedSchema, rawExpectedSchema } = require('./naming')

const legacyStorage = storage('legacy')

function noop () {}

/**
 * @param {{ createResolverInfo: (data: object) => Record<string, Record<string, unknown>> }} message
 * @returns {Record<string, Record<string, unknown>>}
 */
function materializeResolverInfo (message) {
  return message.createResolverInfo(message)
}

/**
 * GraphQL 17 coerces variables through `coerceInputValue`; earlier versions use `parseValue`.
 *
 * @param {object} scalar
 * @param {(value: unknown) => unknown} coerce
 */
function setScalarCoercion (scalar, coerce) {
  scalar.parseValue = coerce
  scalar.coerceInputValue = coerce
}

/**
 * @param {WeakRef<object>} reference
 * @returns {Promise<boolean>}
 */
async function waitForCollection (reference) {
  for (let attempt = 0; attempt < 20; attempt++) {
    global.gc()
    await setImmediatePromise()
    if (reference.deref() === undefined) return true
    await setImmediatePromise()
  }
  return false
}

describe('Plugin', () => {
  let tracer
  let graphql
  let schema
  let sort

  // Mock Mongoose Query that throws if .then() or .exec() is called more than once.
  class Query {
    constructor (value) {
      this._value = value
      this._called = false
    }

    then (onFulfilled, onRejected) {
      if (this._called) {
        throw new Error('This thenable has already been executed.')
      }
      this._called = true
      return Promise.resolve(this._value).then(onFulfilled, onRejected)
    }

    exec () {
      if (this._called) {
        return Promise.reject(new Error('This thenable has already been executed.'))
      }
      this._called = true
      return Promise.resolve(this._value)
    }
  }

  function buildSchema () {
    const Human = new graphql.GraphQLObjectType({
      name: 'Human',
      fields: {
        name: {
          type: graphql.GraphQLString,
          resolve (obj, args) {
            return 'test'
          },
        },
        address: {
          type: new graphql.GraphQLObjectType({
            name: 'Address',
            fields: {
              civicNumber: {
                type: graphql.GraphQLString,
                resolve: () => 123,
              },
              street: {
                type: graphql.GraphQLString,
                resolve: () => 'foo street',
              },
            },
          }),
          resolve (obj, args) {
            return {}
          },
        },
        pets: {
          type: new graphql.GraphQLList(new graphql.GraphQLNonNull(new graphql.GraphQLObjectType({
            name: 'Pet',
            fields: () => ({
              type: {
                type: graphql.GraphQLString,
                resolve: () => 'dog',
              },
              name: {
                type: graphql.GraphQLString,
                resolve: () => 'foo bar',
              },
              owner: {
                type: Human,
                resolve: () => ({}),
              },
              colours: {
                type: new graphql.GraphQLList(new graphql.GraphQLObjectType({
                  name: 'Colour',
                  fields: {
                    code: {
                      type: graphql.GraphQLString,
                      resolve: () => '#ffffff',
                    },
                  },
                })),
                resolve (obj, args) {
                  return [{}, {}]
                },
              },
            }),
          }))),
          resolve (obj, args) {
            return [{}, {}, {}]
          },
        },
        oneTime: {
          type: graphql.GraphQLString,
          resolve: () => new Query('one-time result'),
        },
      },
    })

    schema = new graphql.GraphQLSchema({
      query: new graphql.GraphQLObjectType({
        name: 'RootQueryType',
        fields: {
          hello: {
            type: graphql.GraphQLString,
            args: {
              name: {
                type: graphql.GraphQLString,
              },
              title: {
                type: graphql.GraphQLString,
                defaultValue: null,
              },
            },
            resolve (obj, args) {
              return args.name
            },
          },
          human: {
            type: Human,
            resolve (obj, args) {
              return Promise.resolve({})
            },
          },
          friends: {
            type: new graphql.GraphQLList(Human),
            resolve () {
              return [{ name: 'alice' }, { name: 'bob' }]
            },
          },
        },
      }),

      mutation: new graphql.GraphQLObjectType({
        name: 'RootMutationType',
        fields: {
          human: {
            type: Human,
            resolve () {
              return Promise.resolve({ name: 'human name' })
            },
          },
        },
      }),

      subscription: new graphql.GraphQLObjectType({
        name: 'RootSubscriptionType',
        fields: {
          human: {
            type: Human,
            resolve () {
              return Promise.resolve({ name: 'human name' })
            },
          },
        },
      }),
    })
  }

  describe('graphql', () => {
    withVersions('graphql', 'graphql', (version, moduleName, graphqlVersion) => {
      before(() => {
        sort = spans => spans.sort((a, b) => {
          const order = [
            'graphql.query',
            'graphql.mutation',
            'graphql.subscription',
            'graphql.parse',
            'graphql.validate',
            expectedSchema.server.opName,
            'graphql.field',
            'graphql.resolve',
          ]

          if (a.start.toString() === b.start.toString()) {
            return order.indexOf(a.name) - order.indexOf(b.name)
          }

          return a.start.toString() >= b.start.toString() ? 1 : -1
        })
      })

      describe('graphql-yoga', () => {
        // graphql-yoga 3.x lists graphql as a `^15.2.0 || ^16.0.0` peer and ships no nested copy, so under an
        // older outer graphql version it resolves an incompatible graphql off NODE_PATH and never executes,
        // timing out the assertion. Only register the suite for a graphql release graphql-yoga supports.
        if (!semver.satisfies(graphqlVersion, '^15.2.0 || ^16.0.0')) return

        withVersions('graphql', 'graphql-yoga', version => {
          let graphqlYoga
          let server
          let port

          // A generous hook timeout absorbs the one-off cost of loading the
          // graphql-yoga tree and building the envelop execution pipeline under
          // coverage on CI, keeping the assertion below on a fast hot path.
          before(async function () {
            this.timeout(10000)

            tracer = require('../../dd-trace')
            await agent.load('graphql')

            graphqlYoga = require(`../../../versions/graphql-yoga@${version}`).get()

            const typeDefs = `
              type Query {
                hello(name: String): String
                error: String
              }
              type Subscription {
                count: Int
              }
            `

            const resolvers = {
              Query: {
                hello: (_, { name }) => {
                  return `Hello, ${name || 'world'}!`
                },
                error: async () => {
                  throw new Error('Yoga query failed')
                },
              },
              Subscription: {
                count: {
                  subscribe: async function * () {
                    yield { count: 1 }
                  },
                },
              },
            }

            const schema = graphqlYoga.createSchema({ typeDefs, resolvers })
            const yoga = graphqlYoga.createYoga({ schema })

            server = http.createServer(yoga)
            await new Promise(resolve => server.listen(0, resolve))
            port = (/** @type {import('net').AddressInfo} */ (server.address())).port

            // The first request primes the lazily built execution pipeline so
            // the timed assertion does not race a cold request on CI.
            await httpRequest.post(`http://localhost:${port}/graphql`, {
              query: 'query Warmup { hello(name: "warmup") }',
            })
          })

          after(async () => {
            server.close()
            await agent.close()
          })

          it('should instrument graphql-yoga execution', () => {
            const query = `
              query MyQuery {
                hello(name: "world")
              }
            `

            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                service: expectedSchema.server.serviceName,
                name: expectedSchema.server.opName,
                resource: 'query MyQuery{hello(name:"")}',
                type: 'graphql',
                error: 0,
                meta: {
                  'graphql.operation.type': 'query',
                  'graphql.operation.name': 'MyQuery',
                  component: 'graphql',
                  '_dd.integration': 'graphql',
                },
              })
              assert.ok(!('graphql.source' in spans[0].meta))
              assert.strictEqual(spans.filter(span => span.name === expectedSchema.server.opName).length, 1)
            }, { spanResourceMatch: /MyQuery/ })

            return Promise.all([
              assertion,
              httpRequest.post(`http://localhost:${port}/graphql`, { query }),
            ])
          })

          it('should instrument graphql-yoga async execution errors', () => {
            const query = `
              query ErrorQuery {
                error
              }
            `

            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                name: expectedSchema.server.opName,
                resource: 'query ErrorQuery{error}',
                error: 1,
                meta: {
                  'graphql.operation.type': 'query',
                  'graphql.operation.name': 'ErrorQuery',
                },
              })
            }, { spanResourceMatch: /ErrorQuery/ })

            return Promise.all([
              assertion,
              httpRequest.post(`http://localhost:${port}/graphql`, { query }),
            ])
          })

          it('should instrument graphql-yoga subscriptions', () => {
            const query = `
              subscription CountSubscription {
                count
              }
            `

            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                name: expectedSchema.server.opName,
                resource: 'subscription CountSubscription{count}',
                error: 0,
                meta: {
                  'graphql.operation.type': 'subscription',
                  'graphql.operation.name': 'CountSubscription',
                },
              })
            }, { spanResourceMatch: /CountSubscription/ })

            return Promise.all([
              assertion,
              httpRequest.post(`http://localhost:${port}/graphql`, { query }, {
                headers: {
                  accept: 'text/event-stream',
                },
              }),
            ])
          })
        })
      })

      describe('without configuration', () => {
        before(async () => {
          await agent.load('graphql')
          tracer = require('../../dd-trace')
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        after(() => {
          return agent.close()
        })

        it('releases abandoned execution inputs while a resolver async resource is live', async function () {
          if (!global.gc) this.skip()

          const schema = graphql.buildSchema('scalar Input type Query { outer(input: Input): String }')
          const document = graphql.parse('query ($input: Input) { outer(input: $input) }')
          setScalarCoercion(schema.getType('Input'), () => ({ value: 'coerced' }))
          let resource
          let inputRef
          let rawVariablesRef

          schema.getQueryType().getFields().outer.resolve = (source, args) => {
            resource = new AsyncResource('graphql-test', { requireManualDestroy: true })
            inputRef = new WeakRef(args.input)
            return new Promise(() => {})
          }

          function abandonExecution () {
            const contextValue = {}
            const variableValues = { input: 'raw' }
            rawVariablesRef = new WeakRef(variableValues)
            graphql.execute({ schema, document, contextValue, variableValues })
            return new WeakRef(contextValue)
          }

          const contextRef = abandonExecution()
          try {
            assert.ok(resource)
            const collected = await Promise.all([
              waitForCollection(contextRef),
              waitForCollection(inputRef),
              waitForCollection(rawVariablesRef),
            ])
            assert.deepStrictEqual(collected, [true, true, true])
          } finally {
            resource?.emitDestroy()
          }
        })

        withNamingSchema(
          () => {
            const source = 'query MyQuery { hello(name: "world") }'
            const variableValues = { who: 'world' }
            graphql.graphql({ schema, source, variableValues })
          },
          rawExpectedSchema.server,
          {
            selectSpan: (traces) => {
              const spans = sort(traces[0])
              return spans[0]
            },
          }
        )

        it('should instrument parsing', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const variableValues = { who: 'world' }

          const assertion = agent.assertFirstTraceSpan(span => {
            assertObjectContains(span, {
              service: 'test',
              name: 'graphql.parse',
              resource: 'graphql.parse',
              type: 'graphql',
              error: 0,
              meta: { component: 'graphql' },
            })
            assert.ok(!('graphql.source' in span.meta))
          }, { spanResourceMatch: /^graphql\.parse$/ })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should instrument validation', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const variableValues = { who: 'world' }

          const assertion = agent.assertFirstTraceSpan(span => {
            assertObjectContains(span, {
              service: 'test',
              name: 'graphql.validate',
              resource: 'graphql.validate',
              type: 'graphql',
              error: 0,
              meta: { component: 'graphql' },
            })
            assert.ok(!('graphql.source' in span.meta))
          }, { spanResourceMatch: /^graphql\.validate$/ })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should instrument execution', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const variableValues = { who: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assertObjectContains(spans[0], {
              service: expectedSchema.server.serviceName,
              name: expectedSchema.server.opName,
              resource: 'query MyQuery{hello(name:"")}',
              type: 'graphql',
              error: 0,
              meta: {
                'graphql.operation.type': 'query',
                'graphql.operation.name': 'MyQuery',
                component: 'graphql',
              },
            })
            assert.ok(!('graphql.source' in spans[0].meta))
          }, { spanResourceMatch: /MyQuery/ })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should not add fieldResolver to a frozen caller-owned execute args object', async () => {
          const document = graphql.parse('query MyQuery { hello(name: "world") }')
          const args = Object.freeze({ schema, document, contextValue: {} })

          assert.ok(await graphql.execute(args), 'execute returned a result')
          assert.ok(!Object.hasOwn(args, 'fieldResolver'),
            'instrumentation must not add fieldResolver to caller args')
        })

        it('should attribute aliased resolver errors without rescanning earlier fields', async () => {
          const aliasCount = 16
          let nextResolveFieldReads = 0
          let rootCtx

          /** @type {Array<{ error: Error, reject: (reason?: unknown) => void }>} */
          const pendingResolvers = []
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'AliasedResolverErrorsQuery',
              fields: {
                failure: {
                  type: graphql.GraphQLString,
                  resolve () {
                    rootCtx = legacyStorage.getStore()?.graphqlRootCtx
                    const error = new Error('aliased failure')
                    return new Promise(
                      /**
                       * @param {(value: never) => void} _resolve
                       * @param {(reason?: unknown) => void} reject
                       */
                      (_resolve, reject) => pendingResolvers.push({ error, reject })
                    )
                  },
                },
              },
            }),
          })
          const aliases = []
          for (let index = 0; index < aliasCount; index++) {
            aliases.push(`a${index}: failure`)
          }
          const document = graphql.parse(`query AliasedResolverErrors { ${aliases.join(' ')} }`)
          const assertion = agent.assertSomeTraces(
            /** @param {Array<Array<object>>} traces */
            traces => {
              let errorSpans = 0
              for (const span of traces[0]) {
                if (span.name === 'graphql.resolve' && span.error === 1) errorSpans++
              }
              assert.strictEqual(errorSpans, aliasCount)
            },
            { spanResourceMatch: /AliasedResolverErrors/ }
          )

          const execution = graphql.execute({ schema: localSchema, document })
          assert.strictEqual(pendingResolvers.length, aliasCount)
          assert.ok(rootCtx, 'expected resolver root context')

          const resolveFields = []
          for (let field = rootCtx.resolveFields; field; field = field.nextResolveField) {
            resolveFields.push(field)
          }
          for (const field of resolveFields) {
            const nextResolveField = field.nextResolveField
            Object.defineProperty(field, 'nextResolveField', {
              configurable: true,
              get () {
                nextResolveFieldReads++
                return nextResolveField
              },
            })
          }

          for (const { error, reject } of pendingResolvers) {
            reject(error)
          }
          const [result] = await Promise.all([execution, assertion])

          assert.ok(
            nextResolveFieldReads <= aliasCount * 2,
            `expected at most ${aliasCount * 2} resolver-field link reads, got ${nextResolveFieldReads}`
          )
          assert.strictEqual(result.errors.length, aliasCount)
        })

        it('should release operation inputs retained through resolver timers', async function () {
          if (typeof global.gc !== 'function') this.skip()

          let inputReference
          let timer
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'RetentionQuery',
              fields: {
                retained: {
                  type: graphql.GraphQLString,
                  args: { value: { type: graphql.GraphQLString } },
                  resolve: () => {
                    timer = setTimeout(noop, 60_000)
                    timer.unref()
                    return 'ok'
                  },
                },
              },
            }),
          })
          const document = graphql.parse('query Retention($value: String!) { retained(value: $value) }')

          try {
            await (async () => {
              const variableValues = Object.freeze({ value: 'retained' })
              inputReference = new WeakRef(variableValues)
              const result = await graphql.execute({ schema: localSchema, document, variableValues })

              assert.strictEqual(result.data.retained, 'ok')
            })()

            assert.strictEqual(await waitForCollection(inputReference), true)
          } finally {
            clearTimeout(timer)
          }
        })

        it('should preserve collapsed error attribution after a retained context is released', async () => {
          let lateErrorPromise
          const { locatedError } = graphql.locatedError
            ? graphql
            : require(`../../../versions/graphql@${version}`).get('graphql/error/locatedError')
          const Item = new graphql.GraphQLObjectType({
            name: 'RetainedContextErrorItem',
            fields: {
              value: {
                type: graphql.GraphQLString,
                resolve (source) {
                  if (source.error) return Promise.reject(source.error)
                  return source.value
                },
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'RetainedContextErrorQuery',
              fields: {
                retained: {
                  type: graphql.GraphQLString,
                  resolve: () => {
                    lateErrorPromise = (async () => {
                      await setImmediatePromise()
                      return locatedError(new Error('late failure'), undefined, ['retained'])
                    })()
                    return 'ok'
                  },
                },
                items: {
                  type: new graphql.GraphQLList(Item),
                  resolve: () => [
                    { value: 'first' },
                    { error: new Error('later failure') },
                  ],
                },
              },
            }),
          })
          const document = graphql.parse('query RetainedContext { retained }')
          const firstResult = await graphql.execute({ schema: localSchema, document })

          assert.strictEqual(firstResult.data.retained, 'ok')
          assert.strictEqual((await lateErrorPromise).message, 'late failure')

          const [secondResult] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: 'query AfterRetainedContext { items { value } }' }),
            agent.assertSomeTraces(traces => {
              const span = sort(traces[0]).find(span => {
                return span.meta?.['graphql.field.path'] === 'items.*.value'
              })

              assert.ok(span)
              assert.strictEqual(span.error, 1)
              assert.strictEqual(span.meta[ERROR_MESSAGE], 'later failure')
            }, { spanResourceMatch: /AfterRetainedContext/ }),
          ])

          assert.strictEqual(secondResult.errors.length, 1)
        })

        it('should release collapsed resolver fields retained through copied stores', async function () {
          if (typeof global.gc !== 'function') this.skip()

          let fieldNodeReference
          let result
          let timer

          try {
            await (async () => {
              const localSchema = new graphql.GraphQLSchema({
                query: new graphql.GraphQLObjectType({
                  name: 'CopiedStoreRetentionQuery',
                  fields: {
                    retained: {
                      type: graphql.GraphQLString,
                      resolve: () => {
                        tracer.trace('retention.child', () => {
                          timer = setTimeout(noop, 60_000)
                          timer.unref()
                        })
                        return 'ok'
                      },
                    },
                  },
                }),
              })
              const document = graphql.parse('query CopiedStoreRetention { retained }')
              const fieldNode = document.definitions[0].selectionSet.selections[0]
              fieldNodeReference = new WeakRef(fieldNode)
              result = await graphql.execute({ schema: localSchema, document })
            })()

            assert.strictEqual(await waitForCollection(fieldNodeReference), true)
            assert.strictEqual(result.data.retained, 'ok')
          } finally {
            clearTimeout(timer)
          }
        })

        it('should not overwrite the caller-supplied fieldResolver on the execute args object', async () => {
          const document = graphql.parse('query MyQuery { hello(name: "world") }')
          const callerFieldResolver = (source, args, contextValue, info) => 'caller-resolved'
          const args = { schema, document, contextValue: {}, fieldResolver: callerFieldResolver }

          assert.ok(await graphql.execute(args), 'execute returned a result')
          assert.strictEqual(args.fieldResolver, callerFieldResolver,
            'instrumentation must not overwrite the caller-supplied fieldResolver')
        })

        it('should preserve graphql defaultFieldResolver behavior for primitive sources', async () => {
          const Box = new graphql.GraphQLObjectType({
            name: 'Box',
            fields: {
              length: {
                type: graphql.GraphQLInt,
              },
            },
          })
          const query = new graphql.GraphQLObjectType({
            name: 'Query',
            fields: {
              box: {
                type: Box,
                resolve: () => 'abc',
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({ query })
          const document = graphql.parse('{ box { length } }')

          const result = await graphql.execute({ schema: localSchema, document })

          assert.strictEqual(result.data.box.length, null)
        })

        describe('preserves the caller-supplied contextValue', () => {
          let recordingSchema
          let recordedContext

          beforeEach(() => {
            recordedContext = []
            recordingSchema = new graphql.GraphQLSchema({
              query: new graphql.GraphQLObjectType({
                name: 'Query',
                fields: {
                  ctx: {
                    type: graphql.GraphQLString,
                    resolve: (_source, _args, contextValue) => {
                      recordedContext.push(contextValue)
                      return 'ok'
                    },
                  },
                },
              }),
            })
          })

          for (const contextValue of [false, 0, '', null, undefined, 42, 'request-1', Symbol('ctx')]) {
            const label = String(contextValue) || typeof contextValue

            it(`forwards ${label} to resolvers (object form)`, async () => {
              const document = graphql.parse('{ ctx }')

              const result = await graphql.execute({ schema: recordingSchema, document, contextValue })

              assert.strictEqual(result.data?.ctx, 'ok')
              assert.strictEqual(recordedContext.length, 1)
              assert.strictEqual(recordedContext[0], contextValue,
                'resolver must receive the caller-supplied contextValue unchanged')
            })

            // graphql >=16 dropped positional execute(); see PR 2904 below.
            if (!semver.intersects(version, '>=16')) {
              it(`forwards ${label} to resolvers (positional form)`, async () => {
                const document = graphql.parse('{ ctx }')

                const result = await graphql.execute(recordingSchema, document, undefined, contextValue)

                assert.strictEqual(result.data?.ctx, 'ok')
                assert.strictEqual(recordedContext.length, 1)
                assert.strictEqual(recordedContext[0], contextValue,
                  'resolver must receive the caller-supplied contextValue unchanged')
              })
            }
          }

          it('emits the execute span for a primitive contextValue', () => {
            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              assertObjectContains(spans[0], {
                name: expectedSchema.server.opName,
                error: 0,
              })
            }, { spanResourceMatch: /ctx:String/ })

            return Promise.all([assertion, Promise.resolve(graphql.execute({
              schema: recordingSchema,
              document: graphql.parse('{ ctx }'),
              contextValue: 'request-1',
            }))])
          })

          it('emits resolver spans for a primitive contextValue', () => {
            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const resolveSpan = spans.find(span => span.name === 'graphql.resolve')
              assert.ok(resolveSpan, 'graphql.resolve span should be emitted')
              assert.strictEqual(resolveSpan.meta['graphql.field.name'], 'ctx')
            })

            return Promise.all([assertion, Promise.resolve(graphql.execute({
              schema: recordingSchema,
              document: graphql.parse('{ ctx }'),
              contextValue: 42,
            }))])
          })
        })

        it('should not include variables by default', () => {
          const source = 'query MyQuery($who: String!) { hello(name: $who) }'
          const variableValues = { who: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])
            assert.ok(!('graphql.variables' in spans[0].meta))
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should instrument schema resolvers', () => {
          const source = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assertObjectContains(spans[1], {
              service: 'test',
              name: 'graphql.resolve',
              resource: 'hello:String',
              type: 'graphql',
              error: 0,
              meta: {
                'graphql.field.name': 'hello',
                'graphql.field.path': 'hello',
                'graphql.field.type': 'String',
                component: 'graphql',
              },
            })
            assert.ok(Number(spans[1].duration) > 0, `Expected ${Number(spans[1].duration)} > 0`)
            assert.ok(!('graphql.source' in spans[1].meta))
          }, { spanResourceMatch: /hello:String/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should trace aliased __proto__ fields with default collapsing', async () => {
          const source = '{ hello(name: "world") __proto__: hello(name: "alias") }'

          const [, result] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const resolveSpans = spans.filter(span => span.name === 'graphql.resolve')

              assert.strictEqual(resolveSpans.length, 2)

              const paths = resolveSpans
                .map(span => span.meta['graphql.field.path'])
                .sort()

              assert.deepStrictEqual(paths, ['__proto__', 'hello'])

              for (const span of resolveSpans) {
                assert.strictEqual(span.error, 0)
                assert.strictEqual(span.resource, 'hello:String')
              }
            }),
            graphql.graphql({ schema, source }),
          ])

          assert.ok(
            !result.errors || result.errors.length === 0,
            `Got errors: ${inspect(result.errors)}`
          )
          assert.strictEqual(result.data.hello, 'world')
          // eslint-disable-next-line no-proto
          assert.strictEqual(result.data.__proto__, 'alias')
        })

        it('should instrument each field resolver duration independently', async () => {
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'IndependentDurationsQuery',
              fields: { noop: { type: graphql.GraphQLString } },
            }),
            mutation: new graphql.GraphQLObjectType({
              name: 'IndependentDurationsMutation',
              fields: {
                first: { type: graphql.GraphQLString, resolve: () => 'first' },
                second: {
                  type: graphql.GraphQLString,
                  async resolve () {
                    await setImmediatePromise()
                    return 'second'
                  },
                },
              },
            }),
          })
          const source = 'mutation IndependentDurations { first second }'

          const [, result] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = traces[0].filter(span => span.name === 'graphql.resolve')
              const first = spans.find(span => span.meta['graphql.field.path'] === 'first')
              const second = spans.find(span => span.meta['graphql.field.path'] === 'second')

              assert.ok(first)
              assert.ok(second)
              const firstEnd = BigInt(first.start) + BigInt(first.duration)
              const secondEnd = BigInt(second.start) + BigInt(second.duration)
              assert.ok(firstEnd < secondEnd, `Expected ${firstEnd} < ${secondEnd}`)
            }, { spanResourceMatch: /IndependentDurations/ }),
            graphql.graphql({ schema: localSchema, source }),
          ])

          assert.strictEqual(result.data.first, 'first')
          assert.strictEqual(result.data.second, 'second')
        })

        it('should instrument nested field resolvers', () => {
          const source = `
            {
              human {
                name
                address {
                  civicNumber
                  street
                }
              }
            }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])
            assert.strictEqual(spans.length, 6)

            const execute = spans[0]
            const human = spans[1]
            const humanName = spans[2]
            const address = spans[3]
            const addressCivicNumber = spans[4]
            const addressStreet = spans[5]

            assertObjectContains(execute, {
              name: expectedSchema.server.opName,
              error: 0,
            })

            assertObjectContains(human, {
              name: 'graphql.resolve',
              resource: 'human:Human',
              error: 0,
              meta: {
                'graphql.field.path': 'human',
              },
            })
            assert.strictEqual(human.parent_id.toString(), execute.span_id.toString())

            assertObjectContains(humanName, {
              name: 'graphql.resolve',
              resource: 'name:String',
              error: 0,
              meta: {
                'graphql.field.path': 'human.name',
              },
            })
            assert.strictEqual(humanName.parent_id.toString(), human.span_id.toString())

            assertObjectContains(address, {
              name: 'graphql.resolve',
              resource: 'address:Address',
              error: 0,
              meta: {
                'graphql.field.path': 'human.address',
              },
            })
            assert.strictEqual(address.parent_id.toString(), human.span_id.toString())

            assertObjectContains(addressCivicNumber, {
              name: 'graphql.resolve',
              resource: 'civicNumber:String',
              error: 0,
              meta: {
                'graphql.field.path': 'human.address.civicNumber',
              },
            })
            assert.strictEqual(addressCivicNumber.parent_id.toString(), address.span_id.toString())

            assertObjectContains(addressStreet, {
              name: 'graphql.resolve',
              resource: 'street:String',
              error: 0,
              meta: {
                'graphql.field.path': 'human.address.street',
              },
            })
            assert.strictEqual(addressStreet.parent_id.toString(), address.span_id.toString())
          }, { spanResourceMatch: /human:Human/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('publishes apm:graphql:resolve:start for every sibling of a collapsed list', async () => {
          // The collapse knob dedupes span creation, not channel publishes. Each
          // subscriber invocation receives that resolver call's own args object;
          // skipping siblings would leave downstream consumers with incomplete data.
          const startCh = dc.channel('apm:graphql:resolve:start')
          const resolverArgs = []
          /** @param {{ args: object }} message */
          const handler = ({ args }) => resolverArgs.push(args)
          startCh.subscribe(handler)

          try {
            const source = '{ friends { name } }'
            const [, result] = await Promise.all([
              agent.assertSomeTraces(traces => {
                const spans = sort(traces[0]).filter(span => span.name === 'graphql.resolve')
                const friendsName = spans.find(span => span.meta['graphql.field.path'] === 'friends.*.name')
                assert.ok(friendsName, 'expected one collapsed friends.*.name span')
              }),
              graphql.graphql({ schema, source }),
            ])

            assert.ok(!result.errors || result.errors.length === 0, `Expected [${result.errors}] to be empty`)
            assert.strictEqual(
              resolverArgs.length,
              3,
              'expected one startResolveCh publish for friends and both name resolvers',
            )
            // graphql-js builds a fresh args object per resolver call; siblings
            // share content but not identity. IAST mutates the passed object, so
            // each call needs its own publish.
            assert.strictEqual(new Set(resolverArgs).size, 3)
          } finally {
            startCh.unsubscribe(handler)
          }
        })

        it('parents user spans from every sibling of a collapsed list under a live span', async () => {
          const Item = new graphql.GraphQLObjectType({
            name: 'Item',
            fields: {
              name: {
                type: graphql.GraphQLString,
                /**
                 * @param {{ async?: boolean }} source
                 */
                resolve (source) {
                  if (source.async) {
                    return Promise.resolve().then(() => {
                      tracer.trace('user.work', () => {})
                      return 'value'
                    })
                  }
                  tracer.trace('user.work', () => {})
                  return 'value'
                },
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                items: {
                  type: new graphql.GraphQLList(Item),
                  resolve: () => [{}, { async: true }, { async: true }],
                },
              },
            }),
          })

          const [, result] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const collapsed = spans.find(span => span.meta?.['graphql.field.path'] === 'items.*.name')
              const userSpans = spans.filter(span => span.name === 'user.work')
              const outer = spans.find(span => span.name === 'outer')
              const after = spans.find(span => span.name === 'after')
              const byId = new Map(spans.map(span => [span.span_id.toString(), span]))

              assert.ok(collapsed, 'expected one collapsed items.*.name span')
              assert.ok(outer)
              assert.ok(after)
              assert.strictEqual(after.parent_id.toString(), outer.span_id.toString())
              assert.strictEqual(userSpans.length, 3, 'expected one user span per sibling resolver')

              for (const userSpan of userSpans) {
                assert.strictEqual(
                  userSpan.parent_id.toString(),
                  collapsed.span_id.toString(),
                  'every sibling resolver must run under the shared collapsed span',
                )
                const parent = byId.get(userSpan.parent_id.toString())
                assert.ok(parent, 'user span must parent to a span in the same trace, not an orphaned closed span')
                const parentStart = BigInt(parent.start)
                const parentEnd = parentStart + BigInt(parent.duration)
                const childStart = BigInt(userSpan.start)
                const childEnd = childStart + BigInt(userSpan.duration)
                assert.ok(
                  childStart >= parentStart && childEnd <= parentEnd,
                  'user span must be contained within its live parent, not start after it finished',
                )
              }
            }, { spanResourceMatch: /items:\[Item\]/ }),
            tracer.trace('outer', async () => {
              const result = await graphql.graphql({ schema: localSchema, source: '{ items { name } }' })
              tracer.trace('after', () => {})
              return result
            }),
          ])

          assert.ok(!('errors' in result), `Unexpected per-field errors: ${JSON.stringify(result.errors)}`)
        })

        it('should instrument list field resolvers', () => {
          const source = `{
            friends {
              name
              pets {
                name
              }
            }
          }`

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 5)

            const execute = spans[0]
            const friends = spans[1]
            const friendsName = spans[2]
            const pets = spans[3]
            const petsName = spans[4]

            assert.strictEqual(execute.name, expectedSchema.server.opName)

            assertObjectContains(friends, {
              name: 'graphql.resolve',
              resource: 'friends:[Human]',
              meta: {
                'graphql.field.coordinates': 'RootQueryType.friends',
                'graphql.field.path': 'friends',
                'graphql.field.type': 'Human',
              },
            })
            assert.strictEqual(friends.parent_id.toString(), execute.span_id.toString())

            assertObjectContains(friendsName, {
              name: 'graphql.resolve',
              resource: 'name:String',
              meta: {
                'graphql.field.coordinates': 'Human.name',
                'graphql.field.path': 'friends.*.name',
                'graphql.field.type': 'String',
              },
            })
            assert.strictEqual(friendsName.parent_id.toString(), friends.span_id.toString())

            assertObjectContains(pets, {
              name: 'graphql.resolve',
              resource: 'pets:[Pet!]',
              meta: {
                'graphql.field.coordinates': 'Human.pets',
                'graphql.field.path': 'friends.*.pets',
                'graphql.field.type': 'Pet',
              },
            })
            assert.strictEqual(pets.parent_id.toString(), friends.span_id.toString())

            assertObjectContains(petsName, {
              name: 'graphql.resolve',
              resource: 'name:String',
              meta: {
                'graphql.field.coordinates': 'Pet.name',
                'graphql.field.path': 'friends.*.pets.*.name',
                'graphql.field.type': 'String',
              },
            })
            assert.strictEqual(petsName.parent_id.toString(), pets.span_id.toString())
          }, { spanResourceMatch: /friends:\[Human\]/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('keeps collapsed abstract list fields distinct by schema coordinate', () => {
          /**
           * @param {{ __typename: string }} value
           */
          function resolveType (value) {
            return value.__typename
          }

          const Profile = new graphql.GraphQLInterfaceType({
            name: 'Profile',
            fields: {
              value: { type: graphql.GraphQLString },
            },
            resolveType,
          })
          const Named = new graphql.GraphQLInterfaceType({
            name: 'Named',
            fields: {
              name: { type: graphql.GraphQLString },
              profile: { type: Profile },
            },
            resolveType,
          })

          /**
           * @param {string} name
           */
          function makeProfileType (name) {
            return new graphql.GraphQLObjectType({
              name: `${name}Profile`,
              interfaces: [Profile],
              fields: {
                value: { type: graphql.GraphQLString },
              },
            })
          }

          /**
           * @param {string} name
           */
          function makeNamedType (name) {
            return new graphql.GraphQLObjectType({
              name,
              interfaces: [Named],
              fields: {
                name: { type: graphql.GraphQLString },
                profile: { type: Profile },
              },
            })
          }

          const names = ['Human', 'Pet', 'Robot', 'Alien']
          const namedTypes = names.map(makeNamedType)
          const profileTypes = names.map(makeProfileType)
          const abstractSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                results: {
                  type: new graphql.GraphQLList(Named),
                  resolve: () => [
                    {
                      __typename: 'Human',
                      name: 'alice',
                      profile: { __typename: 'HumanProfile', value: 'person' },
                    },
                    {
                      __typename: 'Pet',
                      name: 'spot',
                      profile: { __typename: 'PetProfile', value: 'animal' },
                    },
                    {
                      __typename: 'Pet',
                      name: 'fido',
                      profile: { __typename: 'PetProfile', value: 'animal' },
                    },
                    {
                      __typename: 'Robot',
                      name: 'r2d2',
                      profile: { __typename: 'RobotProfile', value: 'machine' },
                    },
                    {
                      __typename: 'Alien',
                      name: 'et',
                      profile: { __typename: 'AlienProfile', value: 'visitor' },
                    },
                    {
                      __typename: 'Pet',
                      name: 'rex',
                      profile: { __typename: 'PetProfile', value: 'animal' },
                    },
                    {
                      __typename: 'Robot',
                      name: 'c3po',
                      profile: { __typename: 'RobotProfile', value: 'machine' },
                    },
                    {
                      __typename: 'Human',
                      name: 'bob',
                      profile: { __typename: 'HumanProfile', value: 'person' },
                    },
                  ],
                },
              },
            }),
            types: [...namedTypes, ...profileTypes],
          })

          /**
           * @param {Array<Array<{ name: string, meta: Record<string, string> }>>} traces
           */
          function assertCoordinates (traces) {
            const coordinatesByPath = {
              'results.*.name': [],
              'results.*.profile': [],
              'results.*.profile.value': [],
            }
            for (const span of sort(traces[0])) {
              const coordinates = coordinatesByPath[span.meta['graphql.field.path']]
              if (span.name === 'graphql.resolve' && coordinates) {
                coordinates.push(span.meta['graphql.field.coordinates'])
              }
            }

            assert.deepStrictEqual(coordinatesByPath['results.*.name'].sort(), [
              'Alien.name',
              'Human.name',
              'Pet.name',
              'Robot.name',
            ])
            assert.deepStrictEqual(coordinatesByPath['results.*.profile'].sort(), [
              'Alien.profile',
              'Human.profile',
              'Pet.profile',
              'Robot.profile',
            ])
            assert.deepStrictEqual(coordinatesByPath['results.*.profile.value'].sort(), [
              'AlienProfile.value',
              'HumanProfile.value',
              'PetProfile.value',
              'RobotProfile.value',
            ])

            const spans = sort(traces[0])
            for (const name of names) {
              const profile = spans.find(span => span.meta['graphql.field.coordinates'] === `${name}.profile`)
              const value = spans.find(span =>
                span.meta['graphql.field.coordinates'] === `${name}Profile.value`)
              assert.ok(profile, `expected ${name}.profile span`)
              assert.ok(value, `expected ${name}Profile.value span`)
              assert.strictEqual(value.parent_id.toString(), profile.span_id.toString())
            }
          }

          const assertion = agent.assertSomeTraces(assertCoordinates, { spanResourceMatch: /results:\[Named\]/ })
          return Promise.all([
            assertion,
            graphql.graphql({ schema: abstractSchema, source: '{ results { name profile { value } } }' }),
          ])
        })

        it('attributes errors to the matching collapsed abstract field variant', async function () {
          if (semver.lt(graphqlVersion, '15.0.0')) this.skip()

          function createDeferredRejection () {
            let rejectPromise
            const value = new Promise(
              /**
               * @param {(value: never) => void} _resolve
               * @param {(reason?: unknown) => void} reject
               */
              (_resolve, reject) => {
                rejectPromise = reject
              }
            )
            return { value, reject: rejectPromise }
          }

          const first = createDeferredRejection()
          const second = createDeferredRejection()
          const foreign = createDeferredRejection()
          const firstFailure = new Error('first failure')
          const secondFailure = new Error('second failure')
          const foreignFailure = Object.assign(new Error('foreign failure'), { path: ['results', 0, 'value'] })

          /** @param {{ __typename: string }} value */
          function resolveType (value) {
            return value.__typename
          }

          const FirstResult = new graphql.GraphQLObjectType({
            name: 'FirstForeignErrorResult',
            fields: {
              value: {
                type: graphql.GraphQLString,
                /** @param {{ value: string | Promise<never> }} source */
                resolve (source) {
                  return source.value
                },
              },
            },
          })
          const SecondResult = new graphql.GraphQLObjectType({
            name: 'SecondForeignErrorResult',
            fields: {
              value: {
                type: graphql.GraphQLString,
                /** @param {{ value: string | Promise<never> }} source */
                resolve (source) {
                  return source.value
                },
              },
            },
          })
          const Result = new graphql.GraphQLUnionType({
            name: 'ForeignErrorResult',
            types: [FirstResult, SecondResult],
            resolveType,
          })
          const abstractSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'ForeignAbstractErrorQuery',
              fields: {
                results: {
                  type: new graphql.GraphQLList(Result),
                  resolve: () => [
                    { __typename: 'FirstForeignErrorResult', value: 'first' },
                    { __typename: 'SecondForeignErrorResult', value: 'second' },
                    { __typename: 'FirstForeignErrorResult', value: first.value },
                    { __typename: 'SecondForeignErrorResult', value: second.value },
                  ],
                },
                foreign: {
                  type: graphql.GraphQLString,
                  resolve: () => foreign.value,
                },
              },
            }),
            types: [FirstResult, SecondResult],
          })
          const document = graphql.parse(`
            query ForeignAbstractError {
              results {
                ... on FirstForeignErrorResult { value }
                ... on SecondForeignErrorResult { value }
              }
              foreign
            }
          `)

          /** @param {Array<Array<object>>} traces */
          function assertTrace (traces) {
            let firstSpan
            let secondSpan
            for (const span of traces[0]) {
              const coordinates = span.meta?.['graphql.field.coordinates']
              if (coordinates === 'FirstForeignErrorResult.value') firstSpan = span
              if (coordinates === 'SecondForeignErrorResult.value') secondSpan = span
            }

            assert.ok(firstSpan)
            assert.ok(secondSpan)
            assert.strictEqual(firstSpan.error, 1)
            assert.strictEqual(firstSpan.meta[ERROR_MESSAGE], firstFailure.message)
            assert.strictEqual(secondSpan.error, 1)
            assert.strictEqual(secondSpan.meta[ERROR_MESSAGE], secondFailure.message)
          }

          const assertion = agent.assertSomeTraces(assertTrace, { spanResourceMatch: /ForeignAbstractError/ })
          const execution = graphql.execute({ schema: abstractSchema, document })
          first.reject(firstFailure)
          second.reject(secondFailure)
          foreign.reject(foreignFailure)
          const [result] = await Promise.all([execution, assertion])

          const errorsByMessage = new Map(result.errors.map(error => [error.message, error]))
          assert.strictEqual(result.errors.length, 3)
          assert.deepStrictEqual(errorsByMessage.get(firstFailure.message).path, ['results', 2, 'value'])
          assert.deepStrictEqual(errorsByMessage.get(secondFailure.message).path, ['results', 3, 'value'])
          assert.deepStrictEqual(errorsByMessage.get(foreignFailure.message).path, ['results', 0, 'value'])
          assert.strictEqual(result.data.results[0].value, 'first')
          assert.strictEqual(result.data.results[1].value, 'second')
          assert.strictEqual(result.data.results[2].value, null)
          assert.strictEqual(result.data.results[3].value, null)
          assert.strictEqual(result.data.foreign, null)
        })

        it('attributes a deferred reused error to the first collapsed abstract field variant', async function () {
          if (semver.lt(graphqlVersion, '15.0.0')) this.skip()

          let rejectFirst
          const firstFailure = new Error('first failure')
          const firstValue = new Promise(
            /**
             * @param {(value: never) => void} _resolve
             * @param {(reason?: unknown) => void} reject
             */
            (_resolve, reject) => {
              rejectFirst = reject
            }
          )

          /** @param {{ __typename: string }} value */
          function resolveType (value) {
            return value.__typename
          }

          const Result = new graphql.GraphQLInterfaceType({
            name: 'DeferredErrorResult',
            fields: {
              value: { type: graphql.GraphQLString },
            },
            resolveType,
          })
          const FirstResult = new graphql.GraphQLObjectType({
            name: 'FirstDeferredErrorResult',
            interfaces: [Result],
            fields: {
              value: {
                type: graphql.GraphQLString,
                /** @param {{ value: string | Promise<never> }} source */
                resolve (source) {
                  return source.value
                },
              },
            },
          })
          const SecondResult = new graphql.GraphQLObjectType({
            name: 'SecondDeferredErrorResult',
            interfaces: [Result],
            fields: {
              value: { type: graphql.GraphQLString, resolve: () => 'second' },
            },
          })
          const ThirdResult = new graphql.GraphQLObjectType({
            name: 'ThirdDeferredErrorResult',
            interfaces: [Result],
            fields: {
              value: { type: graphql.GraphQLString, resolve: () => 'third' },
            },
          })
          const abstractSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'DeferredAbstractErrorQuery',
              fields: {
                results: {
                  type: new graphql.GraphQLList(Result),
                  resolve: () => [
                    { __typename: 'FirstDeferredErrorResult', value: 'first' },
                    { __typename: 'SecondDeferredErrorResult' },
                    { __typename: 'ThirdDeferredErrorResult' },
                    { __typename: 'FirstDeferredErrorResult', value: firstValue },
                  ],
                },
              },
            }),
            types: [FirstResult, SecondResult, ThirdResult],
          })
          const document = graphql.parse(`
            query DeferredAbstractError {
              results {
                ... on FirstDeferredErrorResult { value }
                ... on SecondDeferredErrorResult { value }
                ... on ThirdDeferredErrorResult { value }
              }
            }
          `)

          /** @param {Array<Array<object>>} traces */
          function assertTrace (traces) {
            let firstSpan
            let secondSpan
            let thirdSpan
            for (const span of traces[0]) {
              const coordinates = span.meta?.['graphql.field.coordinates']
              if (coordinates === 'FirstDeferredErrorResult.value') firstSpan = span
              if (coordinates === 'SecondDeferredErrorResult.value') secondSpan = span
              if (coordinates === 'ThirdDeferredErrorResult.value') thirdSpan = span
            }

            assert.ok(firstSpan)
            assert.ok(secondSpan)
            assert.ok(thirdSpan)
            assert.strictEqual(firstSpan.error, 1)
            assert.strictEqual(secondSpan.error, 0)
            assert.strictEqual(thirdSpan.error, 0)
          }

          const assertion = agent.assertSomeTraces(assertTrace, { spanResourceMatch: /DeferredAbstractError/ })
          const execution = graphql.execute({ schema: abstractSchema, document })
          rejectFirst(firstFailure)
          const [result] = await Promise.all([execution, assertion])

          assert.strictEqual(result.errors.length, 1)
          assert.strictEqual(result.data.results[0].value, 'first')
          assert.strictEqual(result.data.results[1].value, 'second')
          assert.strictEqual(result.data.results[2].value, 'third')
          assert.strictEqual(result.data.results[3].value, null)
        })

        it('caches path strings across nested list-of-lists items', async () => {
          // `[[Cell]]` puts two synthetic array-index nodes back-to-back; the
          // `friends { pets { name } }` sibling has a `pets` field between.
          const matrixSchema = graphql.buildSchema(`
            type Cell { value: Int }
            type Query { matrix: [[Cell]] }
          `)
          const rootValue = { matrix: () => [[{ value: 42 }]] }
          const source = '{ matrix { value } }'

          const [, result] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const resolveSpans = sort(traces[0]).filter(span => span.name === 'graphql.resolve')
              const paths = resolveSpans.map(span => span.meta['graphql.field.path']).sort()
              assert.deepStrictEqual(paths, ['matrix', 'matrix.*.*.value'])

              const matrix = resolveSpans.find(span => span.meta['graphql.field.path'] === 'matrix')
              const value = resolveSpans.find(span => span.meta['graphql.field.path'] === 'matrix.*.*.value')
              assert.ok(matrix, 'expected matrix span')
              assert.ok(value, 'expected matrix.*.*.value span')
              assert.strictEqual(value.parent_id.toString(), matrix.span_id.toString())
            }),
            graphql.graphql({ schema: matrixSchema, source, rootValue }),
          ])

          assert.ok(!result.errors || result.errors.length === 0)
          assert.strictEqual(result.data?.matrix?.[0]?.[0]?.value, 42)
        })

        it('should instrument mutations', () => {
          const source = 'mutation { human { name } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans[0].meta['graphql.operation.type'], 'mutation')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should instrument subscriptions', () => {
          const source = 'subscription { human { name } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans[0].meta['graphql.operation.type'], 'subscription')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should handle a circular schema', async () => {
          const source = '{ human { pets { owner { name } } } }'

          const result = await graphql.graphql({ schema, source })
          assert.strictEqual(result.data.human.pets[0].owner.name, 'test')
        })

        it('should instrument the default field resolver', () => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'
          const rootValue = { hello: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[1].name, 'graphql.resolve')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, rootValue })])
        })

        it('should instrument the execution field resolver without a rootValue resolver', () => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = { hello: 'world' }

          const fieldResolver = (source, args, contextValue, info) => {
            return source[info.fieldName]
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[1].name, 'graphql.resolve')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, rootValue, fieldResolver })])
        })

        it('should not instrument schema resolvers multiple times', () => {
          const source = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(() => { // skip first call
            const secondAssertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assert.strictEqual(spans.length, 2)
            })

            return Promise.all([secondAssertion, graphql.graphql({ schema, source })])
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should run parsing, validation and execution in the current context', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const variableValues = { who: 'world' }
          const span = tracer.startSpan('test.request')

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 5)

            assert.strictEqual(spans[0].name, 'test.request')

            assertObjectContains(spans[1], {
              service: 'test',
              name: 'graphql.parse',
            })

            assertObjectContains(spans[2], {
              service: 'test',
              name: 'graphql.validate',
            })

            assertObjectContains(spans[3], {
              service: expectedSchema.server.serviceName,
              name: expectedSchema.server.opName,
              resource: 'query MyQuery{hello(name:"")}',
            })

            assertObjectContains(spans[4], {
              service: 'test',
              name: 'graphql.resolve',
              resource: 'hello:String',
            })
          }, { spanResourceMatch: /test\.request/ })

          const action = tracer.scope().activate(span, () => {
            return graphql.graphql({ schema, source, variableValues }).then(() => span.finish())
          })

          return Promise.all([assertion, action])
        })

        it('should run rootValue resolvers in the current context', done => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello () {
              try {
                assert.notStrictEqual(tracer.scope().active(), null)
                done()
              } catch (e) {
                done(e)
              }
            },
          }

          graphql.graphql({ schema, source, rootValue }).catch(done)
        })

        it('should make the resolve span the active scope inside resolvers', async () => {
          const localSchema = graphql.buildSchema(`
            type Query { outer: Outer }
            type Outer { inner: String }
          `)

          const captures = {}
          const captureActive = label => {
            const span = tracer.scope().active()
            captures[label] = {
              name: span?.context()._name,
              resource: span?.context().getTag('resource.name'),
            }
          }

          const rootValue = {
            outer () {
              captureActive('outer')
              return {
                inner () {
                  captureActive('inner')
                  return 'value'
                },
              }
            },
          }

          const result = await graphql.graphql({
            schema: localSchema,
            source: '{ outer { inner } }',
            rootValue,
          })

          assert.strictEqual(result.data?.outer?.inner, 'value')
          assert.deepStrictEqual(captures, {
            outer: { name: 'graphql.resolve', resource: 'outer:Outer' },
            inner: { name: 'graphql.resolve', resource: 'inner:String' },
          })
        })

        it('should run returned promise in the parent context', () => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello () {
              return Promise.resolve('test')
            },
          }

          const span = tracer.startSpan('test')

          return tracer.scope().activate(span, () => {
            return graphql.graphql({ schema, source, rootValue })
              .then(value => {
                assert.strictEqual(value?.data?.hello, 'test')
                assert.strictEqual(tracer.scope().active(), span)
              })
          })
        })

        it('should handle unsupported operations', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const subscription = 'subscription { human { name } }'

          return graphql.graphql({ schema, source })
            .then(() => graphql.graphql({ schema, source: subscription }))
            .then(result => {
              assert.ok(!('errors' in result))
            })
        })

        it('should handle calling low level APIs directly', () => {
          const source = 'query MyQuery { hello(name: "world") }'

          const assertion = Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              assert.strictEqual(spans[0].name, 'graphql.parse')
            }),
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              assert.strictEqual(spans[0].name, 'graphql.validate')
            }),
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              assert.strictEqual(spans[0].name, expectedSchema.server.opName)
              assert.strictEqual(spans[1].name, 'graphql.resolve')
            }),
          ])

          // These are the 3 lower-level steps
          const document = graphql.parse(source)
          graphql.validate(schema, document)
          graphql.execute({ schema, document })

          return assertion
        })

        it('should not re-execute thenables from resolvers', async () => {
          const source = '{ human { oneTime } }'

          const result = await graphql.graphql({ schema, source })
          assert.ok(!('errors' in result))
          assert.strictEqual(result.data.human.oneTime, 'one-time result')
        })

        it('should handle Source objects', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const document = graphql.parse(new graphql.Source(source))

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assertObjectContains(spans[0], {
              service: expectedSchema.server.serviceName,
              name: expectedSchema.server.opName,
              resource: 'query MyQuery{hello(name:"")}',
              meta: { component: 'graphql' },
            })
            assert.ok(!('graphql.source' in spans[0].meta))
          }, { spanResourceMatch: /MyQuery/ })

          graphql.execute({ schema, document })

          return assertion
        })

        it('should handle parsing exceptions', () => {
          let error

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].service, 'test')
            assert.strictEqual(spans[0].name, 'graphql.parse')
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[0].meta.component, 'graphql')
          })

          try {
            graphql.parse('invalid')
          } catch (e) {
            error = e
          }

          return assertion
        })

        it('should handle validation exceptions', () => {
          let error

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].service, 'test')
            assert.strictEqual(spans[0].name, 'graphql.validate')
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[0].meta.component, 'graphql')
          })

          try {
            graphql.validate()
          } catch (e) {
            error = e
          }

          return assertion
        })

        it('should handle validation errors', () => {
          const source = '{ human { address } }'
          const document = graphql.parse(source)

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].service, 'test')
            assert.strictEqual(spans[0].name, 'graphql.validate')
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], errors[0].name)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], errors[0].message)
            assert.strictEqual(spans[0].meta[ERROR_STACK], errors[0].stack)
            assert.strictEqual(spans[0].meta.component, 'graphql')

            const spanEvents = agent.unformatSpanEvents(spans[0])

            assert.strictEqual(spanEvents.length, 1)
            assert.ok(('startTime' in spanEvents[0]))
            assert.strictEqual(spanEvents[0].name, 'dd.graphql.query.error')
            assert.strictEqual(spanEvents[0].attributes.type, 'GraphQLError')
            assert.ok(
              !Object.hasOwn(spanEvents[0].attributes, 'stacktrace'),
              `Available keys: ${inspect(Object.keys(spanEvents[0].attributes))}`
            )
            assert.strictEqual(spanEvents[0].attributes.message, 'Field "address" of ' +
              'type "Address" must have a selection of subfields. Did you mean "address { ... }"?')
            assert.strictEqual(spanEvents[0].attributes.locations.length, 1)
            assert.strictEqual(spanEvents[0].attributes.locations[0], '1:11')
          })

          const errors = graphql.validate(schema, document)

          return assertion
        })

        it('should handle execution exceptions', () => {
          const source = '{ hello }'
          const document = graphql.parse(source)

          let error

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].service, expectedSchema.server.serviceName)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[0].meta.component, 'graphql')
          })

          try {
            graphql.execute({ schema: null, document })
          } catch (e) {
            error = e
          }

          return assertion
        })

        it('should record a non-null violation on the field span', async () => {
          const localSchema = graphql.buildSchema(`
            type Query { inner: Inner }
            type Inner { bad: String! }
          `)
          const rootValue = { inner: () => ({ bad: () => null }) }

          const [result] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: 'query NonNull { inner { bad } }', rootValue }),
            agent.assertSomeTraces(traces => {
              const span = traces[0].find(span => span.meta['graphql.field.path'] === 'inner.bad')

              assert.ok(span)
              assert.strictEqual(span.error, 1)
            }, { spanResourceMatch: /NonNull/ }),
          ])

          assert.strictEqual(result.errors.length, 1)
        })

        it('should not throw from the tracer for a malformed document', () => {
          assert.throws(() => graphql.execute({ schema, document: {} }))
        })

        it('should trace GraphQL\'s own error for an invalid schema', async () => {
          const document = graphql.parse('query InvalidSchema { hello }')
          let error

          // A throw from the tracer would surface as an uncaught exception and leave no span.
          const assertion = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.server.opName)
            assert.strictEqual(traces[0][0].error, 1)
            assert.strictEqual(traces[0][0].meta[ERROR_MESSAGE], error.message)
          }, { spanResourceMatch: /InvalidSchema/ })

          try {
            graphql.execute({ schema: {}, document })
          } catch (error_) {
            error = error_
          }
          assert.ok(error)

          await assertion
        })

        it('should handle execution errors', () => {
          const source = '{ hello }'
          const document = graphql.parse(source)

          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const rootValue = {
            hello: () => {
              throw new Error('test')
            },
          }

          let error

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[0].service, expectedSchema.server.serviceName)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[0].meta.component, 'graphql')

            const spanEvents = agent.unformatSpanEvents(spans[0])

            assert.strictEqual(spanEvents.length, 1)
            assert.ok(
              Object.hasOwn(spanEvents[0], 'startTime'),
              `Available keys: ${inspect(Object.keys(spanEvents[0]))}`
            )
            assert.strictEqual(spanEvents[0].name, 'dd.graphql.query.error')
            assert.strictEqual(spanEvents[0].attributes.type, 'GraphQLError')
            assert.ok(
              Object.hasOwn(spanEvents[0].attributes, 'stacktrace'),
              `Available keys: ${inspect(Object.keys(spanEvents[0].attributes))}`
            )
            assert.strictEqual(spanEvents[0].attributes.message, 'test')
            assert.strictEqual(spanEvents[0].attributes.locations.length, 1)
            assert.strictEqual(spanEvents[0].attributes.locations[0], '1:3')
            assert.strictEqual(spanEvents[0].attributes.path.length, 1)
            assert.strictEqual(spanEvents[0].attributes.path[0], 'hello')
          })

          const action = Promise.resolve(graphql.execute({ schema, document, rootValue }))
            .then(res => {
              error = res.errors[0]
            })

          return Promise.all([assertion, action])
        })

        it('should handle resolver exceptions', () => {
          const error = new Error('test')

          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello: () => {
              throw error
            },
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[1].error, 1)
            assert.strictEqual(spans[1].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[1].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[1].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[1].meta.component, 'graphql')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, rootValue })])
        })

        it('should handle rejected promises', () => {
          const error = new Error('test')

          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello: () => {
              return Promise.reject(error)
            },
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[1].error, 1)
            assert.strictEqual(spans[1].meta[ERROR_TYPE], error.name)
            assert.strictEqual(spans[1].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(spans[1].meta[ERROR_STACK], error.stack)
            assert.strictEqual(spans[1].meta.component, 'graphql')
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, rootValue })])
        })

        it('should support multiple executions with the same contextValue', async () => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello: () => 'world',
          }

          const contextValue = {}

          await graphql.graphql({ schema, source, rootValue, contextValue })
          await graphql.graphql({ schema, source, rootValue, contextValue })
        })

        it('should support multiple executions on a pre-parsed document', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const document = graphql.parse(source)
          graphql.execute({ schema, document })
          graphql.execute({ schema, document })
        })

        it('should not fail without directives in the document ' +
          'and with subscription to datadog:graphql:resolver:start', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const document = graphql.parse(source)
          delete document.definitions[0].directives
          delete document.definitions[0].selectionSet.selections[0].directives

          /** @param {Parameters<typeof materializeResolverInfo>[0]} message */
          const handler = message => materializeResolverInfo(message)
          dc.channel('datadog:graphql:resolver:start').subscribe(handler)

          try {
            graphql.execute({ schema, document })
          } finally {
            dc.channel('datadog:graphql:resolver:start').unsubscribe(handler)
          }
        })

        it('should not fail with an argument-less directive ' +
          'and with subscription to datadog:graphql:resolver:start', async () => {
          const source = 'query MyQuery { hello(name: "world") @cached }'
          const document = graphql.parse(source)
          delete document.definitions[0].selectionSet.selections[0].directives[0].arguments

          const resolverInfo = []
          /** @param {Parameters<typeof materializeResolverInfo>[0]} message */
          const handler = message => resolverInfo.push(materializeResolverInfo(message))
          dc.channel('datadog:graphql:resolver:start').subscribe(handler)

          try {
            await graphql.execute({ schema, document })
          } finally {
            dc.channel('datadog:graphql:resolver:start').unsubscribe(handler)
          }

          assert.deepStrictEqual(resolverInfo, [{ hello: { name: 'world', title: null } }])
        })

        it('should publish empty resolver args with subscription to datadog:graphql:resolver:start', async () => {
          const source = 'query MyQuery { human { name } }'
          const document = graphql.parse(source)
          const resolverInfo = []

          /** @param {Parameters<typeof materializeResolverInfo>[0]} message */
          const handler = message => resolverInfo.push(materializeResolverInfo(message))
          dc.channel('datadog:graphql:resolver:start').subscribe(handler)

          try {
            await graphql.execute({ schema, document })
          } finally {
            dc.channel('datadog:graphql:resolver:start').unsubscribe(handler)
          }

          const humanResolverInfo = resolverInfo.find(info => info?.human)
          assert.deepStrictEqual(humanResolverInfo, { human: {} },
            `Expected empty human resolver args. Got ${inspect(resolverInfo)}`)
        })

        it('should support multiple validations on a pre-parsed document', () => {
          const source = 'query MyQuery { hello(name: "world") }'
          const document = graphql.parse(source)

          graphql.validate(schema, document)
          graphql.validate(schema, document)
        })

        it('should support multi-operations documents', () => {
          const source = `
            query FirstQuery { hello(name: "world") }
            query SecondQuery { hello(name: "world") }
          `

          const operationName = 'SecondQuery'
          const variableValues = { who: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assertObjectContains(spans[0], {
              service: expectedSchema.server.serviceName,
              name: expectedSchema.server.opName,
              resource: 'query SecondQuery{hello(name:"")}',
              meta: {
                'graphql.operation.type': 'query',
                'graphql.operation.name': 'SecondQuery',
                component: 'graphql',
              },
            })
            assert.ok(!('graphql.source' in spans[0].meta))
          }, { spanResourceMatch: /SecondQuery/ })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues, operationName })])
        })

        it('should include used fragments in the source', () => {
          const source = `
            query WithFragments {
              human {
                ...firstFields
              }
            }
            fragment firstFields on Human {
              name
            }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            const resource = 'query WithFragments{human{...firstFields}}fragment firstFields on Human{name}'

            assertObjectContains(spans[0], {
              service: 'test',
              name: expectedSchema.server.opName,
              resource,
              meta: {
                'graphql.operation.type': 'query',
                'graphql.operation.name': 'WithFragments',
                component: 'graphql',
              },
            })
            assert.ok(!('graphql.source' in spans[0].meta))
          }, { spanResourceMatch: /WithFragments/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should handle single fragment definitions', () => {
          const source = `
            fragment firstFields on Human {
              name
            }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assertObjectContains(spans[0], {
              service: 'test',
              name: 'graphql.parse',
              resource: 'graphql.parse',
              meta: { component: 'graphql' },
            })
            assert.ok(!('graphql.source' in spans[0].meta))
            assert.ok(!('graphql.operation.type' in spans[0].meta))
            assert.ok(!('graphql.operation.name' in spans[0].meta))
          }, { spanResourceMatch: /^graphql\.parse$/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        // https://github.com/graphql/graphql-js/pull/2904
        if (!semver.intersects(version, '>=16')) {
          it('should instrument using positional arguments', () => {
            const source = 'query MyQuery { hello(name: "world") }'
            const variableValues = { who: 'world' }

            const assertion = agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                service: expectedSchema.server.serviceName,
                name: expectedSchema.server.opName,
                resource: 'query MyQuery{hello(name:"")}',
                type: 'graphql',
                meta: {
                  'graphql.operation.type': 'query',
                  'graphql.operation.name': 'MyQuery',
                  component: 'graphql',
                },
              })
              assert.ok(!('graphql.source' in spans[0].meta))
            }, { spanResourceMatch: /MyQuery/ })

            return Promise.all([assertion, graphql.graphql(schema, source, null, null, variableValues)])
          })
        } else {
          it('should not support positional arguments', () => {
            const source = 'query MyQuery { hello(name: "world") }'
            const variableValues = { who: 'world' }

            return assert.rejects(() => graphql.graphql(schema, source, null, null, variableValues))
          })
        }

        // it('should not disable signature with invalid arguments', done => {
        //   agent
        //     .assertSomeTraces(traces => {
        //       const spans = sort(traces[0])

        //       console.log(spans.map(span => `${span.name} | ${span.resource}`))
        //       const resource = 'query WithFragments{human{...firstFields}}fragment firstFields on Human{name}'

        //       assert.strictEqual(spans[0].service, 'test')
        //       assert.strictEqual(spans[0].name, expectedSchema.server.opName)
        //       assert.strictEqual(spans[0].resource, resource)
        //       assert.ok(!('graphql.source' in spans[0].meta))
        //       assert.strictEqual(spans[0].meta['graphql.operation.type'], 'query')
        //       assert.strictEqual(spans[0].meta['graphql.operation.name'], 'WithFragments')
        //     })
        //     .then(done)
        //     .catch(done)

        //   const source = `{ human { address } }`

        //   const rootValue = {
        //     hello: () => 'world'
        //   }

        //   const contextValue = {}
        //   const document = graphql.parse(source)

        //   // graphql.graphql({ schema, source, rootValue, contextValue })
        //   //   .then(() => graphql.graphql({ schema, source, rootValue, contextValue }))
        //   //   .then(() => done())
        //   //   .catch(done)

        //   Promise.resolve(graphql.execute(schema, 'invalid', rootValue))
        //     .catch(() => graphql.execute(schema, document, rootValue))
        //     .catch(done)
        // })
      })

      describe('with configuration', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', {
            service: 'custom',
            variables: variables => ({ ...variables, who: 'REDACTED' }),
            source: true,
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should be configured with the correct values', () => {
          const source = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assertObjectContains(spans[0], {
              service: 'custom',
              meta: {
                'graphql.source': '{ hello(name: "world") }',
                component: 'graphql',
              },
            })
            assertObjectContains(spans[1], {
              service: 'custom',
              meta: {
                'graphql.source': 'hello(name: "world")',
                component: 'graphql',
              },
            })
          }, { spanResourceMatch: /hello:String/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should apply the filter callback to the variables', () => {
          const source = `
            query MyQuery($title: String!, $who: String!) {
              hello(title: $title, name: $who)
            }
          `
          const variableValues = { title: 'planet', who: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assertObjectContains(spans[0], {
              meta: {
                'graphql.variables.title': 'planet',
                'graphql.variables.who': 'REDACTED',
              },
            })
            assertObjectContains(spans[1], {
              meta: {
                'graphql.variables.title': 'planet',
                'graphql.variables.who': 'REDACTED',
              },
            })
          }, { spanResourceMatch: /MyQuery/ })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should tag default-resolver fields reached through fragments and aliases', () => {
          const fragmentSchema = graphql.buildSchema(`
            type Item { label(prefix: String): String }
            type Query { item: Item }
          `)
          const rootValue = { item: { label: ({ prefix }) => `${prefix}-label` } }
          const source = `
            query ($who: String) {
              ...Spread
              ... on Query { item { renamed: label(prefix: $who) } }
            }
            fragment Spread on Query { item { label(prefix: $who) } }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = traces[0]
              .filter(span => span.name === 'graphql.resolve' && span.resource === 'label:String')
            const sources = spans.map(span => span.meta['graphql.source']).sort()

            assert.deepStrictEqual(sources, ['label(prefix: $who)', 'renamed: label(prefix: $who)'])
            for (const span of spans) {
              assert.strictEqual(span.meta['graphql.variables.who'], 'REDACTED')
            }
          })

          return Promise.all([assertion, graphql.graphql({
            schema: fragmentSchema,
            source,
            rootValue,
            variableValues: { who: 'world' },
          })])
        })
      })

      describe('with multiple argument-bearing fields in one operation', () => {
        let variableFilterCalls

        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', {
            variables: variables => {
              variableFilterCalls += 1
              return variables
            },
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          variableFilterCalls = 0
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        // graphql coerces variableValues once per execute and hands the same
        // object to every resolver, so the plugin memoizes the user filter on
        // the operation and reuses it across every argument-bearing field. The
        // two sibling fields must each still be tagged only with their own
        // arguments from that shared filtered object, and the filter must not
        // re-run per field.
        it('reuses the filtered variables across sibling resolve spans', () => {
          const source = `
            query TwoFields($name: String!, $title: String!) {
              first: hello(name: $name)
              second: hello(title: $title)
            }
          `
          const variableValues = { name: 'world', title: 'planet' }

          const assertion = agent.assertSomeTraces(traces => {
            const resolveSpans = sort(traces[0]).filter(span => span.name === 'graphql.resolve')

            assert.strictEqual(resolveSpans.length, 2)

            const nameSpan = resolveSpans.find(span => 'graphql.variables.name' in span.meta)
            const titleSpan = resolveSpans.find(span => 'graphql.variables.title' in span.meta)

            assert.ok(nameSpan, 'expected a resolve span tagged with the name variable')
            assert.ok(titleSpan, 'expected a resolve span tagged with the title variable')
            assert.strictEqual(nameSpan.meta['graphql.variables.name'], 'world')
            assert.strictEqual(titleSpan.meta['graphql.variables.title'], 'planet')
            assert.ok(!('graphql.variables.title' in nameSpan.meta))
            assert.ok(!('graphql.variables.name' in titleSpan.meta))
          }, { spanResourceMatch: /TwoFields/ })

          return Promise.all([
            assertion,
            graphql.graphql({ schema, source, variableValues }).then(() => {
              // One call tags the execute span; the second is the memoized
              // resolve-path call shared by both fields. Without the cache the
              // second field would trigger a third call.
              assert.strictEqual(variableFilterCalls, 2)
            }),
          ])
        })
      })

      describe('with nested executions sharing a contextValue', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', {
            variables: variables => variables,
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
        })

        if (semver.major(graphqlVersion) === 15) {
          it('preserves the native executeSync error from a non-callable default resolver', async () => {
            const schema = graphql.buildSchema('type Query { value: String }')
            const result = graphql.executeSync({
              schema,
              document: graphql.parse('{ value }'),
              rootValue: { value: 'unexpected fallback' },
              fieldResolver: false,
            })
            assert.strictEqual(result.data.value, null)
            assert.strictEqual(result.errors.length, 1)
            assert.deepStrictEqual(result.errors[0].path, ['value'])
            assert.ok(result.errors[0].originalError instanceof TypeError)
          })
        }

        it('keeps the resolver frame when a scalar executes a query during coercion', async function () {
          if (typeof graphql.executeSync !== 'function') this.skip()

          const schema = graphql.buildSchema(
            'scalar Input type Query { hold: String, inner: String, main(input: Input): String }'
          )
          const contextValue = Object.freeze({})
          const document = graphql.parse('query Outer($input: Input) { main(input: $input) }')
          const innerDocument = graphql.parse('{ inner }')
          let finishPeer
          const pending = new Promise(resolve => { finishPeer = resolve })
          const fields = schema.getQueryType().getFields()
          fields.hold.resolve = () => pending
          let innerResource
          fields.inner.resolve = () => {
            innerResource = tracer.scope().active()?.context().getTag('resource.name')
            return 'inner'
          }
          let resource
          fields.main.resolve = (source, args) => {
            resource = tracer.scope().active()?.context().getTag('resource.name')
            return args.input
          }
          setScalarCoercion(schema.getType('Input'), value => {
            const result = graphql.executeSync({ schema, document: innerDocument, contextValue })
            assert.strictEqual(result.data.inner, 'inner')
            return value
          })

          const peer = graphql.execute({ schema, document: graphql.parse('{ hold }'), contextValue })
          try {
            const result = await graphql.execute({ schema, document, contextValue, variableValues: { input: 'value' } })
            assert.strictEqual(result.errors, undefined)
            assert.strictEqual(result.data.main, 'value')
            assert.strictEqual(resource, 'main:String')
            assert.strictEqual(innerResource, 'inner:String')
          } finally {
            finishPeer('peer')
            await peer
          }
        })

        it('tags each resolve span with its own operation variables', () => {
          const outerDocument = graphql.parse('query Outer($x: String) { outer(x: $x) }')
          const innerDocument = graphql.parse('query Inner($y: String) { inner(y: $y) }')

          const nestedSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'NestedQuery',
              fields: {
                outer: {
                  type: graphql.GraphQLString,
                  args: { x: { type: graphql.GraphQLString } },
                  resolve (source, args, contextValue) {
                    return graphql.execute({
                      schema: nestedSchema,
                      document: innerDocument,
                      contextValue,
                      variableValues: { y: 'inner' },
                    }).then(result => `outer:${result.data.inner}`)
                  },
                },
                inner: {
                  type: graphql.GraphQLString,
                  args: { y: { type: graphql.GraphQLString } },
                  resolve () {
                    return 'inner-value'
                  },
                },
              },
            }),
          })

          const resolveSpans = new Map()
          const assertion = agent.assertSomeTraces(traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === 'graphql.resolve') resolveSpans.set(span.resource, span)
              }
            }

            const outerSpan = resolveSpans.get('outer:String')
            const innerSpan = resolveSpans.get('inner:String')
            assert.ok(outerSpan, 'expected an outer graphql.resolve span')
            assert.ok(innerSpan,
              `expected an inner graphql.resolve span, got: ${[...resolveSpans.keys()].join(', ')}`)

            assert.strictEqual(outerSpan.meta['graphql.variables.x'], 'outer')
            assert.strictEqual(innerSpan.meta['graphql.variables.y'], 'inner')
          }, { timeoutMs: 3000 })

          const contextValue = {}
          const execution = graphql.execute({
            schema: nestedSchema,
            document: outerDocument,
            contextValue,
            variableValues: { x: 'outer' },
          })

          return Promise.all([assertion, execution])
        })
      })

      describe('with variables named like the GraphQL 17 wrapper', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { variables: variables => variables })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
        })

        it('should tag the resolve spans with both variables', () => {
          const variableSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'VariableQuery',
              fields: {
                echo: {
                  type: graphql.GraphQLString,
                  args: {
                    a: { type: graphql.GraphQLString },
                    b: { type: graphql.GraphQLString },
                  },
                  resolve: () => 'echo',
                },
              },
            }),
          })
          const source = 'query ($sources: String, $coerced: String) { echo(a: $sources, b: $coerced) }'

          const assertion = agent.assertSomeTraces(traces => {
            const span = traces[0].find(span => span.name === 'graphql.resolve')

            assert.ok(span, 'expected a graphql.resolve span')
            assert.strictEqual(span.meta['graphql.variables.sources'], 'one')
            assert.strictEqual(span.meta['graphql.variables.coerced'], 'two')
          })

          return Promise.all([assertion, graphql.graphql({
            schema: variableSchema,
            source,
            variableValues: { sources: 'one', coerced: 'two' },
          })])
        })
      })

      describe('with an array of variable names', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', {
            variables: ['title'],
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should only include the configured variables', () => {
          const source = `
            query MyQuery($title: String!, $who: String!) {
              hello(title: $title, name: $who)
            }
          `
          const variableValues = { title: 'planet', who: 'world' }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans[0].meta['graphql.variables.title'], 'planet')
            assert.ok(!('graphql.variables.who' in spans[0].meta))
          })

          return Promise.all([assertion, graphql.graphql({ schema, source, variableValues })])
        })

        it('should trace an operation without variables', async () => {
          const assertion = agent.assertSomeTraces(traces => {
            assert.ok(traces[0].some(span => span.name === 'graphql.resolve'))
          })

          const [, result] = await Promise.all([
            assertion,
            graphql.graphql({ schema, source: '{ hello(title: "planet") }' }),
          ])

          assert.strictEqual(result.errors, undefined)
        })
      })

      describe('with configured error extensions', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { errorExtensions: ['code', 'extra'] })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('traces with the configured extensions resolved', () => {
          const source = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })
      })

      describe('with invalid configuration', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { depth: 'all', variables: 5, errorExtensions: 'code' })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('falls back to defaults and still traces', () => {
          const source = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })
      })

      describe('with a depth of 0', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { depth: 0 })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should only instrument the execution', () => {
          const source = `
            {
              human {
                name
                address {
                  civicNumber
                  street
                }
              }
            }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should run the resolvers in the execution scope', done => {
          const schema = graphql.buildSchema(`
            type Query {
              hello: String
            }
          `)

          const source = '{ hello }'

          const rootValue = {
            hello () {
              const span = tracer.scope().active()

              try {
                assert.notStrictEqual(span, null)
                assert.ok('_name' in span.context())
                assert.strictEqual(span.context()._name, expectedSchema.server.opName)
                done()
              } catch (e) {
                done(e)
              }
            },
          }

          graphql.graphql({ schema, source, rootValue }).catch(done)
        })

        it('should publish resolver start for depth 0 AppSec subscribers', async () => {
          const startCh = dc.channel('datadog:graphql:resolver:start')
          const fields = []
          /** @param {Parameters<typeof materializeResolverInfo>[0]} message */
          const handler = message => fields.push(...Object.keys(materializeResolverInfo(message)))

          startCh.subscribe(handler)

          try {
            const source = '{ human { name } }'
            const result = await graphql.graphql({ schema, source })

            assert.ok(!result.errors || result.errors.length === 0, `Expected [${result.errors}] to be empty`)
            assert.deepStrictEqual(fields.sort(), ['human', 'name'])
          } finally {
            startCh.unsubscribe(handler)
          }
        })
      })

      describe('with a depth >=1', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { depth: 2 })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        const source = `
          {
            human {
              name
              address {
                civicNumber
                street
              }
            }
            friends {
              name
            }
          }
        `

        // friends.*.name sits two fields deep (friends -> name); the list index
        // between them is an execution artifact, not a query level, so depth: 2
        // reaches it. human.address.civicNumber / human.address.street sit three
        // fields deep and stay gated.
        const v6DepthTest = DD_MAJOR >= 6 ? it : it.skip
        v6DepthTest('counts selection-set depth only, so a collapsed list field resolves at its field depth', () => {
          const assertion = agent.assertSomeTraces(traces => {
            const paths = sort(traces[0])
              .filter(span => span.name === 'graphql.resolve')
              .map(span => span.meta['graphql.field.path'])
              .sort()

            assert.deepStrictEqual(paths, [
              'friends',
              'friends.*.name',
              'human',
              'human.address',
              'human.name',
            ])
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        // v5 counted the collapsed list index toward depth, so friends.*.name sat
        // three segments deep and was gated. Pin that contract on the v5 line.
        const legacyDepthTest = DD_MAJOR < 6 ? it : it.skip
        legacyDepthTest('counts collapsed list indices toward depth on v5', () => {
          const assertion = agent.assertSomeTraces(traces => {
            const paths = sort(traces[0])
              .filter(span => span.name === 'graphql.resolve')
              .map(span => span.meta['graphql.field.path'])
              .sort()

            assert.deepStrictEqual(paths, [
              'friends',
              'human',
              'human.address',
              'human.name',
            ])
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should not record a depth-gated child error on its collapsed parent span', async () => {
          const Nested = new graphql.GraphQLObjectType({
            name: 'DepthGatedResolverErrorNested',
            fields: {
              failure: {
                type: graphql.GraphQLString,
                /** @param {{ error?: Error }} source */
                resolve (source) {
                  return Promise.reject(source.error)
                },
              },
            },
          })
          const Item = new graphql.GraphQLObjectType({
            name: 'DepthGatedResolverErrorItem',
            fields: {
              nested: {
                type: Nested,
                resolve: () => ({}),
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'DepthGatedResolverErrorQuery',
              fields: {
                items: {
                  type: new graphql.GraphQLList(Item),
                  resolve: () => [{}],
                },
              },
            }),
          })
          const operationName = 'DepthGatedResolverError'
          const localSource = `query ${operationName} { items { nested { failure } } }`
          const expectedParentPath = DD_MAJOR >= 6 ? 'items.*.nested' : 'items'

          const [result] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: localSource }),
            agent.assertSomeTraces(traces => {
              const span = sort(traces[0]).find(span => span.meta?.['graphql.field.path'] === expectedParentPath)

              assert.ok(span)
              assert.strictEqual(span.error, 0)
              assert.strictEqual(span.meta[ERROR_MESSAGE], undefined)
            }, { spanResourceMatch: new RegExp(operationName) }),
          ])

          assert.strictEqual(result.errors.length, 1)
        })

        it('should honor resolver abort for fields gated by depth', async () => {
          let streetResolverRan = false
          const startCh = dc.channel('datadog:graphql:resolver:start')
          /** @param {Parameters<typeof materializeResolverInfo>[0] & { abortController: AbortController }} message */
          const handler = (message) => {
            const { abortController } = message
            const resolverInfo = materializeResolverInfo(message)
            if (resolverInfo?.street) abortController.abort()
          }

          const Address = new graphql.GraphQLObjectType({
            name: 'DepthAbortAddress',
            fields: {
              street: {
                type: graphql.GraphQLString,
                resolve () {
                  streetResolverRan = true
                  return 'foo street'
                },
              },
            },
          })
          const Human = new graphql.GraphQLObjectType({
            name: 'DepthAbortHuman',
            fields: {
              address: {
                type: Address,
                resolve: () => ({}),
              },
            },
          })
          const query = new graphql.GraphQLObjectType({
            name: 'DepthAbortQuery',
            fields: {
              human: {
                type: Human,
                resolve: () => ({}),
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({ query })

          startCh.subscribe(handler)

          try {
            const result = await graphql.graphql({
              schema: localSchema,
              source: '{ human { address { street } } }',
            })

            assert.strictEqual(streetResolverRan, false)
            assert.strictEqual(result.errors.length, 1)
            assert.strictEqual(result.errors[0].originalError?.name, 'AbortError')
          } finally {
            startCh.unsubscribe(handler)
          }
        })

        it('publishes apm:graphql:resolve:start for every resolver, including depth-gated ones', async () => {
          // The depth knob caps span creation, not channel publishes.
          // IAST taint-tracking and AppSec WAF subscribers run on every resolver
          // call so user-controlled args at any depth still flow through.
          const startCh = dc.channel('apm:graphql:resolve:start')
          const resolverArgs = []
          /** @param {{ args: object }} message */
          const handler = ({ args }) => resolverArgs.push(args)
          startCh.subscribe(handler)

          try {
            const source = `
              {
                human {
                  name
                  address {
                    civicNumber
                    street
                  }
                }
              }
            `
            const [, result] = await Promise.all([
              agent.assertSomeTraces(traces => {
                const spans = sort(traces[0]).filter(span => span.name === 'graphql.resolve')
                const tracedPaths = spans.map(span => span.meta['graphql.field.path']).sort()
                assert.deepStrictEqual(tracedPaths, ['human', 'human.address', 'human.name'])
              }),
              graphql.graphql({ schema, source }),
            ])

            assert.ok(!result.errors || result.errors.length === 0, `Expected [${result.errors}] to be empty`)
            assert.strictEqual(resolverArgs.length, 5)
            assert.strictEqual(new Set(resolverArgs).size, 5)
          } finally {
            startCh.unsubscribe(handler)
          }
        })

        it('should run depth-gated resolvers in the parent scope and still resolve the data', async () => {
          const localSchema = graphql.buildSchema(`
            type Query { outer: Outer }
            type Outer { middle: Middle }
            type Middle { inner: String }
          `)

          const captures = {}
          const captureActive = label => {
            captures[label] = tracer.scope().active()?.context()._name
          }

          const rootValue = {
            outer () {
              captureActive('outer')
              return {
                middle () {
                  captureActive('middle')
                  return {
                    inner () {
                      captureActive('inner')
                      return 'value'
                    },
                  }
                },
              }
            },
          }

          const result = await graphql.graphql({
            schema: localSchema,
            source: '{ outer { middle { inner } } }',
            rootValue,
          })

          assert.ok(!('errors' in result), `Unexpected per-field errors: ${JSON.stringify(result.errors)}`)
          assert.strictEqual(result.data?.outer?.middle?.inner, 'value')
          assert.deepStrictEqual(captures, {
            outer: 'graphql.resolve',
            middle: 'graphql.resolve',
            inner: expectedSchema.server.opName,
          })
        })
      })

      describe('with collapsing disabled', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { collapse: false })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should leave the finished span of a resolver that throws undefined as it is', async () => {
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'ThrowingQuery',
              fields: {
                plain: { type: graphql.GraphQLString },
                throwing: {
                  type: graphql.GraphQLString,
                  resolve () { throw undefined }, // eslint-disable-line no-throw-literal
                },
              },
            }),
          })

          const [result] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: 'query ThrowsUndefined { plain throwing }' }),
            agent.assertSomeTraces(traces => {
              const span = traces[0].find(span => span.meta['graphql.field.path'] === 'throwing')

              assert.ok(span)
              assert.strictEqual(span.error, 0)
            }, { spanResourceMatch: /ThrowsUndefined/ }),
          ])

          assert.strictEqual(result.errors.length, 1)
        })

        it('should not collapse list field resolvers', () => {
          const source = '{ friends { name } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 4)

            const execute = spans[0]
            const friends = spans[1]
            const friend0Name = spans[2]
            const friend1Name = spans[3]

            assert.strictEqual(execute.name, expectedSchema.server.opName)

            assertObjectContains(friends, {
              name: 'graphql.resolve',
              resource: 'friends:[Human]',
              meta: {
                'graphql.field.path': 'friends',
              },
            })
            assert.strictEqual(friends.parent_id.toString(), execute.span_id.toString())

            assertObjectContains(friend0Name, {
              name: 'graphql.resolve',
              resource: 'name:String',
              meta: {
                'graphql.field.path': 'friends.0.name',
              },
            })
            assert.strictEqual(friend0Name.parent_id.toString(), friends.span_id.toString())

            assertObjectContains(friend1Name, {
              name: 'graphql.resolve',
              resource: 'name:String',
              meta: {
                'graphql.field.path': 'friends.1.name',
              },
            })
            assert.strictEqual(friend1Name.parent_id.toString(), friends.span_id.toString())
          }, { spanResourceMatch: /friends:\[Human\]/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should record resolver errors without the collapsed-field index', async () => {
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'UncollapsedResolverErrorQuery',
              fields: {
                failure: {
                  type: graphql.GraphQLString,
                  resolve: () => Promise.reject(new Error('uncollapsed failure')),
                },
              },
            }),
          })

          /** @param {Array<Array<object>>} traces */
          function assertTrace (traces) {
            let resolveSpan
            for (const span of traces[0]) {
              if (span.name === 'graphql.resolve') {
                resolveSpan = span
                break
              }
            }

            assert.ok(resolveSpan)
            assert.strictEqual(resolveSpan.error, 1)
            assert.strictEqual(resolveSpan.meta[ERROR_MESSAGE], 'uncollapsed failure')
          }

          const [result] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: 'query UncollapsedError { failure }' }),
            agent.assertSomeTraces(assertTrace, { spanResourceMatch: /UncollapsedError/ }),
          ])

          assert.strictEqual(result.errors.length, 1)
        })

        it('should trace aliased __proto__ fields when collapsing is disabled', async () => {
          const source = '{ __proto__: hello(name: "alias") }'

          const [, result] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const resolveSpans = spans.filter(span => span.name === 'graphql.resolve')

              assert.strictEqual(resolveSpans.length, 1)
              assertObjectContains(resolveSpans[0], {
                resource: 'hello:String',
                error: 0,
                meta: {
                  'graphql.field.path': '__proto__',
                },
              })
            }, { spanResourceMatch: /hello:String/ }),
            graphql.graphql({ schema, source }),
          ])

          assert.ok(
            !result.errors || result.errors.length === 0,
            `Got errors: ${inspect(result.errors)}`
          )
          // eslint-disable-next-line no-proto
          assert.strictEqual(result.data.__proto__, 'alias')
        })
      })

      describe('with collapsing disabled and a depth >=1', () => {
        before(async () => {
          tracer = await agent.load('graphql', { collapse: false, depth: 2 })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should count only string segments when collapsing is disabled', () => {
          const source = `
            {
              friends {
                name
                pets {
                  name
                }
              }
            }
          `

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])
            const resolveSpans = spans.filter(span => span.name === 'graphql.resolve')
            const paths = resolveSpans.map(span => span.meta['graphql.field.path']).sort()

            assert.deepStrictEqual(paths, [
              'friends',
              'friends.0.name',
              'friends.0.pets',
              'friends.1.name',
              'friends.1.pets',
            ])

            const execute = spans.find(span => span.name === expectedSchema.server.opName)
            const friends = resolveSpans.find(span => span.meta['graphql.field.path'] === 'friends')
            for (const span of resolveSpans) {
              const parent = span === friends ? execute : friends
              assert.strictEqual(span.parent_id.toString(), parent.span_id.toString())
            }
          })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })
      })

      describe('with signature calculation disabled', () => {
        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', { signature: false })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        it('should fallback to the operation type and name', () => {
          const source = 'query WithoutSignature { friends { name } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assertObjectContains(spans[0], {
              name: expectedSchema.server.opName,
              resource: 'query WithoutSignature',
            })
          }, { spanResourceMatch: /WithoutSignature/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should fallback to the operation type', async () => {
          const source = '{ friends { name } }'

          await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assert.strictEqual(spans[0].name, expectedSchema.server.opName)
              assert.strictEqual(spans[0].resource, 'query')
            }),
            graphql.graphql({ schema, source }),
          ])
        })
      })

      describe('with hooks configuration', () => {
        /**
         * @param {import('../../dd-trace/src/opentracing/span')} span
         * @param {object} context
         * @param {import('graphql').ExecutionResult} [res]
         */
        function executeHook (span, context, res) {
          if (res?.errors?.some(error => error.message === 'Expected failure')) {
            span.setTag('error', false)
          }

          nestedExecute?.()
        }

        /**
         * @param {import('../../dd-trace/src/opentracing/span')} span
         * @param {import('graphql').DocumentNode} document
         * @param {readonly import('graphql').GraphQLError[]} [errors]
         */
        function validateHook (span, document, errors) {
          if (errors?.length) {
            span.setTag('error', false)
          }
        }

        let throwingHook
        /** @type {(() => void) | undefined} */
        let nestedExecute

        /** @param {'execute' | 'parse' | 'resolve' | 'validate'} name */
        function throwHookError (name) {
          if (throwingHook === name) throw new Error(`${name} hook boom`)
        }

        const config = {
          hooks: {
            execute: sinon.spy((span, args, result) => {
              executeHook(span, args, result)
              throwHookError('execute')
            }),
            parse: sinon.spy(() => throwHookError('parse')),
            validate: sinon.spy((span, document, errors) => {
              validateHook(span, document, errors)
              throwHookError('validate')
            }),
            resolve: sinon.spy((span, field) => {
              throwHookError('resolve')
            }),
          },
        }

        const source = `
            fragment queryFields on Query {
              hello(name: "world")
            }
            query MyQuery { ...queryFields }
          `

        before(() => {
          tracer = require('../../dd-trace')

          return agent.load('graphql', config)
        })

        beforeEach(() => {
          graphql = require(`../../../versions/graphql@${version}`).get()
          buildSchema()
        })

        afterEach(() => {
          throwingHook = undefined
          for (const hook of Object.values(config.hooks)) {
            hook.resetHistory()
          }
        })

        after(() => agent.close())

        it('should run the execute hook before graphql.execute span is finished', () => {
          const document = graphql.parse('query MyQuery { hello(name: "world") }')

          graphql.validate(schema, document)

          const params = {
            schema,
            document,
            rootValue: {
              hello: () => 'world',
            },
            contextValue: {},
            variableValues: { who: 'world' },
            operationName: 'MyQuery',
          }

          let result

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.deepStrictEqual(spans.map(span => span.name), [expectedSchema.server.opName, 'graphql.resolve'])
            sinon.assert.calledOnce(config.hooks.execute)

            const span = config.hooks.execute.firstCall.args[0]
            const args = config.hooks.execute.firstCall.args[1]
            const res = config.hooks.execute.firstCall.args[2]

            assert.strictEqual(span.context()._name, expectedSchema.server.opName)

            // These two properties are circular structures.
            assert.deepStrictEqual(args.document, params.document)
            assert.deepStrictEqual(args.schema, params.schema)

            // The helper can not handle circular structures properly.
            assertObjectContains(args, {
              rootValue: params.rootValue,
              contextValue: params.contextValue,
              variableValues: params.variableValues,
              operationName: params.operationName,
            })
            assert.strictEqual(res, result)
            assert.strictEqual(result.data.hello, 'world')
          }, { spanResourceMatch: /MyQuery/ })

          const action = Promise.resolve(graphql.execute(params))
            .then(res => {
              result = res
            })

          return Promise.all([assertion, action])
        })

        it('should trace executions started by the execute hook', () => {
          const localSchema = graphql.buildSchema('type Query { outer: String, nested: String }')
          const outerDocument = graphql.parse('query Outer { outer }')
          const nestedDocument = graphql.parse('query Nested { nested }')
          const contextValue = {}

          nestedExecute = () => {
            nestedExecute = undefined
            graphql.execute({
              schema: localSchema,
              document: nestedDocument,
              contextValue,
              rootValue: { nested: 'nested' },
            })
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])
            const executeSpans = spans.filter(span => span.name === expectedSchema.server.opName)

            assert.strictEqual(executeSpans.length, 2)
            assert.deepStrictEqual(
              executeSpans.map(span => span.resource).sort(),
              ['query Nested{nested}', 'query Outer{outer}']
            )
            sinon.assert.calledTwice(config.hooks.execute)
          }, { spanResourceMatch: /Outer/ })

          graphql.execute({
            schema: localSchema,
            document: outerDocument,
            contextValue,
            rootValue: { outer: 'outer' },
          })

          return assertion
        })

        it('should preserve an execute hook error override for synchronous results', () => {
          const source = '{ expectedFailure }'
          const document = graphql.parse(source)
          const localSchema = graphql.buildSchema('type Query { expectedFailure: String }')
          const rootValue = {
            expectedFailure () {
              throw new Error('Expected failure')
            },
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])
            const executeSpan = spans.find(span => span.name === expectedSchema.server.opName)

            assert.ok(executeSpan, 'expected graphql.execute span')
            assert.strictEqual(executeSpan.error, 0)
            assert.strictEqual(executeSpan.meta[ERROR_TYPE], undefined)
            assert.strictEqual(executeSpan.meta[ERROR_MESSAGE], undefined)
            assert.strictEqual(executeSpan.meta[ERROR_STACK], undefined)

            const spanEvents = agent.unformatSpanEvents(executeSpan)
            assert.strictEqual(spanEvents.length, 1)
            assert.strictEqual(spanEvents[0].name, 'dd.graphql.query.error')
            assert.strictEqual(spanEvents[0].attributes.message, 'Expected failure')
          }, { spanResourceMatch: /expectedFailure/ })

          return Promise.all([
            assertion,
            graphql.execute({ schema: localSchema, document, rootValue }),
          ])
        })

        it('should preserve an execute hook error override for asynchronous results', () => {
          const source = '{ expectedFailure }'
          const document = graphql.parse(source)
          const localSchema = graphql.buildSchema('type Query { expectedFailure: String }')
          const rootValue = {
            expectedFailure () {
              return Promise.reject(new Error('Expected failure'))
            },
          }

          return Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const executeSpan = spans.find(span => span.name === expectedSchema.server.opName)

              assert.ok(executeSpan, 'expected graphql.execute span')
              assert.strictEqual(executeSpan.error, 0)
            }, { spanResourceMatch: /expectedFailure/ }),
            graphql.execute({ schema: localSchema, document, rootValue }),
          ])
        })

        it('should preserve the default error for unmatched execute errors', () => {
          const source = '{ unexpectedFailure }'
          const document = graphql.parse(source)
          const localSchema = graphql.buildSchema('type Query { unexpectedFailure: String }')
          const rootValue = {
            unexpectedFailure () {
              throw new Error('Unexpected failure')
            },
          }

          return Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              const executeSpan = spans.find(span => span.name === expectedSchema.server.opName)

              assert.ok(executeSpan, 'expected graphql.execute span')
              assert.strictEqual(executeSpan.error, 1)
              assert.strictEqual(executeSpan.meta[ERROR_MESSAGE], 'Unexpected failure')
            }, { spanResourceMatch: /unexpectedFailure/ }),
            graphql.execute({ schema: localSchema, document, rootValue }),
          ])
        })

        it('should run the execute hook for synchronous exceptions', () => {
          const document = graphql.parse('{ hello }')

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[0].error, 1)
            sinon.assert.calledOnce(config.hooks.execute)
            assert.strictEqual(config.hooks.execute.firstCall.args[2], undefined)
          })

          assert.throws(() => graphql.execute({ schema: null, document }))

          return assertion
        })

        it('should run the execute hook for a rejected executor result', () => {
          const document = graphql.parse('{ hello }')
          const error = new Error('Executor rejected')
          // Match the Sync orchestrion wrapper around @graphql-tools/executor while providing its rejected result.
          const executeChannel = dc.tracingChannel(
            'orchestrion:@graphql-tools/executor:apm:graphql:execute'
          )
          const context = {
            arguments: [{ schema, document }],
          }

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, expectedSchema.server.opName)
            assert.strictEqual(spans[0].resource, '{hello}')
            assert.strictEqual(spans[0].error, 1)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], error.message)
            sinon.assert.calledOnce(config.hooks.execute)
            assert.strictEqual(config.hooks.execute.firstCall.args[2], undefined)
          }, { spanResourceMatch: /hello/ })

          const execution = executeChannel.traceSync(() => Promise.reject(error), context)

          return Promise.all([
            assertion,
            assert.rejects(execution, error),
          ])
        })

        it('should run the validate hook before graphql.validate span is finished', () => {
          const document = graphql.parse(source)

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, 'graphql.validate')
            sinon.assert.calledOnce(config.hooks.validate)

            const span = config.hooks.validate.firstCall.args[0]
            const hookDocument = config.hooks.validate.firstCall.args[1]
            const hookErrors = config.hooks.validate.firstCall.args[2]

            assert.strictEqual(span.context()._name, 'graphql.validate')

            assert.strictEqual(hookDocument, document)
            assert.strictEqual(hookErrors, errors)
          })

          const errors = graphql.validate(schema, document)

          return assertion
        })

        it('should preserve a validate hook error override', () => {
          const document = graphql.parse('{ human { address } }')

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, 'graphql.validate')
            assert.strictEqual(spans[0].error, 0)
            assert.strictEqual(spans[0].meta[ERROR_TYPE], undefined)
            assert.strictEqual(spans[0].meta[ERROR_MESSAGE], undefined)
            assert.strictEqual(spans[0].meta[ERROR_STACK], undefined)

            const spanEvents = agent.unformatSpanEvents(spans[0])
            assert.strictEqual(spanEvents.length, 1)
            assert.strictEqual(spanEvents[0].name, 'dd.graphql.query.error')
          })

          graphql.validate(schema, document)

          return assertion
        })

        it('should run the parse hook before graphql.parse span is finished', () => {
          let document

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 1)
            assert.strictEqual(spans[0].name, 'graphql.parse')
            sinon.assert.calledOnce(config.hooks.parse)

            const span = config.hooks.parse.firstCall.args[0]
            const hookSource = config.hooks.parse.firstCall.args[1]
            const hookDocument = config.hooks.parse.firstCall.args[2]

            assert.strictEqual(span.context()._name, 'graphql.parse')

            assert.strictEqual(hookSource, source)
            assert.strictEqual(hookDocument, document)
          })

          const action = Promise.resolve(graphql.parse(source))
            .then(res => {
              document = res
            })

          return Promise.all([assertion, action])
        })

        it('should run the resolve hook before graphql.resolve span is finished', () => {
          const resolveSource = '{ hello(name: "world") }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            assert.strictEqual(spans.length, 2)
            assert.strictEqual(spans[1].name, 'graphql.resolve')
            sinon.assert.calledOnce(config.hooks.resolve)

            const span = config.hooks.resolve.firstCall.args[0]
            const field = config.hooks.resolve.firstCall.args[1]

            assert.strictEqual(span.context()._name, 'graphql.resolve')
            assert.strictEqual(field.fieldName, 'hello')
            assert.strictEqual(field.path, 'hello')
            assert.strictEqual(field.error, null)
            assert.strictEqual(field.result, 'world')
          }, { spanResourceMatch: /hello:String/ })

          return Promise.all([
            assertion,
            graphql.graphql({ schema, source: resolveSource }),
          ])
        })

        for (const testCase of [
          {
            name: 'synchronous error',
            item: { error: new Error('sync failure'), throws: true },
            expectedError: 'sync failure',
          },
          {
            name: 'asynchronous error',
            item: { error: new Error('async failure'), rejects: true },
            expectedError: 'async failure',
          },
          {
            name: 'falsy asynchronous error',
            item: { rejects: true },
            expectedError: 'GraphQL resolver rejected without an error',
          },
        ]) {
          it(`should record a reused resolver ${testCase.name} on its collapsed span and hook`, async () => {
            const Item = new graphql.GraphQLObjectType({
              name: 'ResolverErrorItem',
              fields: {
                value: {
                  type: graphql.GraphQLString,
                  /**
                   * @param {{ error?: Error, rejects?: boolean, throws?: boolean, value?: string }} source
                   * @returns {Promise<never> | string | undefined}
                   */
                  resolve (source) {
                    if (source.rejects) return Promise.reject(source.error)
                    if (source.throws) throw source.error
                    return source.value
                  },
                },
              },
            })
            const localSchema = new graphql.GraphQLSchema({
              query: new graphql.GraphQLObjectType({
                name: 'ResolverErrorQuery',
                fields: {
                  items: {
                    type: new graphql.GraphQLList(Item),
                    resolve: () => [
                      { value: 'first' },
                      testCase.item,
                      {
                        error: new Error('later failure'),
                        rejects: testCase.item.rejects,
                        throws: testCase.item.throws,
                      },
                      { value: 'last' },
                    ],
                  },
                },
              }),
            })

            /** @param {Array<Array<object>>} traces */
            const assertTrace = traces => {
              const spans = sort(traces[0])
              let span
              for (const candidate of spans) {
                if (candidate.meta?.['graphql.field.path'] === 'items.*.value') {
                  span = candidate
                  break
                }
              }

              assert.ok(span, 'expected one collapsed items.*.value span')
              assert.strictEqual(span.error, 1)
              assert.strictEqual(span.meta[ERROR_MESSAGE], testCase.expectedError)
            }

            const [result] = await Promise.all([
              graphql.graphql({ schema: localSchema, source: '{ items { value } }' }),
              agent.assertSomeTraces(assertTrace, { spanResourceMatch: /items:\[ResolverErrorItem\]/ }),
            ])

            assert.strictEqual(result.data.items[0].value, 'first')
            assert.strictEqual(result.data.items[1].value, null)
            assert.strictEqual(result.data.items[2].value, null)
            assert.strictEqual(result.data.items[3].value, 'last')
            assert.strictEqual(result.errors.length, 2)

            const valueHookCalls = []
            for (const call of config.hooks.resolve.getCalls()) {
              if (call.args[1].path === 'items.*.value') valueHookCalls.push(call)
            }
            assert.strictEqual(valueHookCalls.length, 1)
            assert.strictEqual(valueHookCalls[0].args[1].error.message, testCase.expectedError)
            assert.strictEqual(valueHookCalls[0].args[1].result, undefined)
            assert.strictEqual(valueHookCalls[0].calledBefore(config.hooks.execute.firstCall), true)
          })
        }

        it('should not record a pre-located foreign error on a reused resolver span', async () => {
          const missingError = Object.assign(new Error('missing path failure'), { path: ['foreign'] })
          const mismatchedError = Object.assign(new Error('mismatched path failure'), { path: ['items'] })
          const Item = new graphql.GraphQLObjectType({
            name: 'PreLocatedResolverErrorItem',
            fields: {
              value: {
                type: graphql.GraphQLString,
                /** @param {{ error?: Error, value?: string }} source */
                resolve (source) {
                  if (source.error) throw source.error
                  return source.value
                },
              },
            },
          })
          const localSchema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'PreLocatedResolverErrorQuery',
              fields: {
                items: {
                  type: new graphql.GraphQLList(Item),
                  resolve: () => [{ value: 'first' }, { error: missingError }, { error: mismatchedError }],
                },
              },
            }),
          })

          const [result] = await Promise.all([
            graphql.graphql({ schema: localSchema, source: '{ items { value } }' }),
            agent.assertSomeTraces(traces => {
              const span = sort(traces[0]).find(span => span.meta?.['graphql.field.path'] === 'items.*.value')

              assert.ok(span)
              assert.strictEqual(span.error, 0)
              assert.strictEqual(span.meta[ERROR_MESSAGE], undefined)
            }, { spanResourceMatch: /items:\[PreLocatedResolverErrorItem\]/ }),
          ])

          const errorPaths = []
          for (const error of result.errors) {
            errorPaths.push(error.path)
          }
          assert.deepStrictEqual(errorPaths, [['foreign'], ['items']])
        })

        it('should finish spans when hooks throw', async () => {
          const rejections = []
          /** @param {unknown} reason */
          const onRejection = reason => rejections.push(reason)
          process.on('unhandledRejection', onRejection)

          try {
            for (const testCase of [
              { hook: 'parse', spanName: 'graphql.parse' },
              { hook: 'validate', spanName: 'graphql.validate' },
              { hook: 'execute', spanName: expectedSchema.server.opName },
              { hook: 'resolve', spanName: 'graphql.resolve' },
            ]) {
              throwingHook = testCase.hook
              const operationName = `${testCase.hook}HookThrows`
              const source = `query ${operationName} { hello(name: "world") }`
              const assertion = agent.assertSomeTraces(traces => {
                const span = traces[0].find(span => span.name === testCase.spanName)
                assert.ok(span, `expected ${testCase.spanName} span`)
                assert.strictEqual(span.error, 0)
              }, testCase.hook === 'execute' || testCase.hook === 'resolve'
                ? { spanResourceMatch: new RegExp(operationName) }
                : undefined)

              let result
              if (testCase.hook === 'parse') {
                ;[, result] = await Promise.all([
                  assertion,
                  (async () => graphql.parse(source))(),
                ])
                assert.strictEqual(result.kind, 'Document')
              } else if (testCase.hook === 'validate') {
                const document = graphql.parse(source)
                ;[, result] = await Promise.all([
                  assertion,
                  (async () => graphql.validate(schema, document))(),
                ])
                assert.deepStrictEqual(result, [])
              } else {
                ;[, result] = await Promise.all([
                  assertion,
                  graphql.graphql({ schema, source }),
                ])
                assert.strictEqual(result.data.hello, 'world')
                assert.strictEqual(result.errors, undefined)
              }
            }
            await new Promise(resolve => setImmediate(resolve))
          } finally {
            process.removeListener('unhandledRejection', onRejection)
          }

          assert.deepStrictEqual(rejections.map(reason => reason?.message), [])
        })
      })

      withVersions('graphql', 'apollo-server-core', apolloVersion => {
        // The precense of graphql@^15.2.0 in the /versions folder causes graphql-tools@3.1.1
        // to break in the before() hook. This test tests a library version that had its release occur 5 years ago
        // updating the test would require using newer version of apollo-core which have a completely different syntax
        // library name, and produce traces that are different then what is expected by this test
        // TODO: this is an outdated test, comeback to it by officially adding support for the newer versions of
        // apollo server
        describe.skip('apollo-server-core', () => {
          let runQuery
          let mergeSchemas
          let makeExecutableSchema

          before(() => {
            tracer = require('../../dd-trace')

            return agent.load('graphql')
              .then(() => {
                graphql = require(`../../../versions/graphql@${version}`).get()

                const apolloCore = require(`../../../versions/apollo-server-core@${apolloVersion}`).get()
                const graphqlTools = require('../../../versions/graphql-tools@3.1.1').get()

                runQuery = apolloCore.runQuery
                mergeSchemas = graphqlTools.mergeSchemas
                makeExecutableSchema = graphqlTools.makeExecutableSchema
              })
          })

          after(() => {
            return agent.close()
          })

          it('should support apollo-server schema stitching', done => {
            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans.length, 3)

                assert.strictEqual(spans[0].name, expectedSchema.server.opName)
                assert.strictEqual(spans[0].resource, 'query MyQuery{hello}')
                assert.ok(!('graphql.source' in spans[0].meta))

                assert.strictEqual(spans[1].name, 'graphql.resolve')
                assert.strictEqual(spans[1].resource, 'hello:String')

                assert.strictEqual(spans[2].name, 'graphql.validate')
                assert.ok(!('graphql.source' in spans[2].meta))
              })
              .then(done)
              .catch(done)

            schema = mergeSchemas({
              schemas: [
                makeExecutableSchema({
                  typeDefs: `
                type Query {
                  hello: String
                }
              `,
                  resolvers: {
                    Query: {
                      hello: () => 'Hello world!',
                    },
                  },
                }),
                makeExecutableSchema({
                  typeDefs: `
                type Query {
                  world: String
                }
              `,
                  resolvers: {
                    Query: {
                      world: () => 'Hello world!',
                    },
                  },
                }),
              ],
            })

            const params = {
              schema,
              query: 'query MyQuery { hello }',
              operationName: 'MyQuery',
            }

            runQuery(params)
              .catch(done)
          })
        })
      })

      // Apollo Federation exposes entity types only through the synthetic
      // `_Entity` union returned by `Query._entities`, and abstract types through
      // interfaces. graphql resolves the concrete type at runtime, so the
      // schema-traversal that wraps resolvers must descend into union members and
      // interface implementations or those resolvers never get a graphql.resolve
      // span. The schemas are built by hand with the same versioned graphql the
      // suite instruments (a separate instance would emit no spans). Regression
      // for https://github.com/DataDog/dd-trace-js/issues/1057.
      describe('federation / abstract types', () => {
        // Apollo Federation (and the abstract-type schema shapes it relies on)
        // targets modern graphql; the pre-1.0 majors still in the matrix predate
        // the schema APIs these fixtures use, so scope the suite to 15+.
        const supported = semver.satisfies(graphqlVersion, '>=15.0.0')

        before(async function () {
          if (!supported) return this.skip()

          tracer = await agent.load('graphql')
        })

        beforeEach(function () {
          if (!supported) return this.skip()
          graphql = require(`../../../versions/graphql@${version}`).get()
        })

        after(() => agent.close())

        function createHealthCheckSchema () {
          return new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                hello: { type: graphql.GraphQLString, resolve: () => 'world' },
              },
            }),
          })
        }

        /**
         * @param {import('graphql').DocumentNode} document
         * @param {string} [operationName]
         * @returns {Promise<{ result: import('graphql').ExecutionResult, spans: number }>}
         */
        async function executeAndCountSpans (document, operationName) {
          let spans = 0
          /** @param {object[][]} traces */
          const collect = traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === expectedSchema.server.opName) spans++
              }
            }
          }
          agent.subscribe(collect)

          try {
            const result = await graphql.execute({
              schema: createHealthCheckSchema(),
              document,
              operationName,
            })

            const assertion = agent.assertSomeTraces(() => {}, { spanResourceMatch: /HealthCheckSentinel/ })
            const sentinel = await graphql.graphql({
              schema: createHealthCheckSchema(),
              source: 'query HealthCheckSentinel { hello }',
            })
            assert.ok(!sentinel.errors, inspect(sentinel.errors))
            await assertion

            return { result, spans: spans - 1 }
          } finally {
            agent.unsubscribe(collect)
          }
        }

        it('should create graphql.resolve spans for fields reached only through a union member', () => {
          // Product is reachable only as a union member (no field returns it
          // directly), mirroring federation's `_Entity` union. Without descending
          // into union members the current traversal never wraps Product.name.
          const Product = new graphql.GraphQLObjectType({
            name: 'Product',
            fields: {
              name: { type: graphql.GraphQLString, resolve: () => 'Table' },
            },
          })

          const Entity = new graphql.GraphQLUnionType({
            name: '_Entity',
            types: [Product],
            resolveType: () => 'Product',
          })

          const schema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                entity: { type: Entity, resolve: () => ({}) },
              },
            }),
          })

          const source = 'query { entity { ... on Product { name } } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            const productName = spans.find(span =>
              span.name === 'graphql.resolve' && span.meta['graphql.field.name'] === 'name')
            assert.ok(productName, 'graphql.resolve span for the field reached via the union should be emitted')
            assert.strictEqual(productName.meta['graphql.field.type'], 'String')
          }, { spanResourceMatch: /name:String/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should create graphql.resolve spans for fields reached only through an interface', () => {
          const Node = new graphql.GraphQLInterfaceType({
            name: 'Node',
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID) },
            },
            resolveType: () => 'Widget',
          })

          // Widget.label is reachable only as an interface implementation, and
          // Widget.next loops back to the Node interface — the recursive-interface
          // shape that must terminate the per-schema descent instead of recursing.
          const Widget = new graphql.GraphQLObjectType({
            name: 'Widget',
            interfaces: [Node],
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID), resolve: () => '1' },
              label: { type: graphql.GraphQLString, resolve: () => 'a widget' },
              next: { type: Node, resolve: () => undefined },
            },
          })

          const schema = new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                node: { type: Node, resolve: () => ({}) },
              },
            }),
            // Widget implements Node but is referenced by no field, so it reaches
            // the type map only through this explicit registration — the shape a
            // federated interface implementation has.
            types: [Widget],
          })

          const source = 'query { node { id ... on Widget { label next { id } } } }'

          const assertion = agent.assertSomeTraces(traces => {
            const spans = sort(traces[0])

            const label = spans.find(span =>
              span.name === 'graphql.resolve' && span.meta['graphql.field.name'] === 'label')
            assert.ok(label, 'graphql.resolve span for the interface implementation field should be emitted')
            assert.strictEqual(label.meta['graphql.field.type'], 'String')
          }, { spanResourceMatch: /label:String/ })

          return Promise.all([assertion, graphql.graphql({ schema, source })])
        })

        it('should create no graphql spans for the federation health-check operation', async () => {
          const schema = createHealthCheckSchema()
          // The sentinel makes absence observable: each graphql span should occur exactly once.
          const graphqlSpans = new Map()
          const collect = traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name.startsWith('graphql.')) {
                  graphqlSpans.set(span.name, (graphqlSpans.get(span.name) ?? 0) + 1)
                }
              }
            }
          }
          agent.subscribe(collect)

          try {
            // The exact operation Apollo Gateway polls subgraphs with.
            const healthCheck = await graphql.graphql({
              schema,
              source: 'query __ApolloServiceHealthCheck__ { __typename }',
            })
            assert.ok(!healthCheck.errors, inspect(healthCheck.errors))

            const sentinel = await graphql.graphql({ schema, source: 'query { hello }' })
            assert.ok(!sentinel.errors, inspect(sentinel.errors))

            await agent.assertSomeTraces(() => {
              assert.strictEqual(graphqlSpans.get('graphql.parse'), 1,
                'only the sentinel query may emit a graphql.parse span')
              assert.strictEqual(graphqlSpans.get('graphql.validate'), 1,
                'only the sentinel query may emit a graphql.validate span')
              assert.strictEqual(graphqlSpans.get(expectedSchema.server.opName), 1,
                'only the sentinel query may emit a graphql.execute span')
              assert.strictEqual(graphqlSpans.get('graphql.resolve'), 1,
                'only the sentinel query may emit a graphql.resolve span')
            })
          } finally {
            agent.unsubscribe(collect)
          }
        })

        it('should skip a health-check document that reaches execute without an instrumented parse', async () => {
          // A cloned AST reproduces Apollo Server's cached path without the parse-side marker.
          const document = JSON.parse(JSON.stringify(
            graphql.parse('query __ApolloServiceHealthCheck__ { __typename }')))
          const { result, spans } = await executeAndCountSpans(document)
          assert.ok(!result.errors, inspect(result.errors))
          assert.strictEqual(spans, 0, 'the cached health-check document must skip its execute span')
        })

        it('should preserve GraphQL errors for a missing health-check document', () => {
          // The error must come from GraphQL itself, not from the health-check detection.
          assert.throws(() => graphql.execute({
            schema: createHealthCheckSchema(),
            operationName: '__ApolloServiceHealthCheck__',
          }), error => /node_modules[\\/]graphql[\\/]/.test(error.stack.split('\n')[1]))
        })

        it('should trace a health-check document changed after parsing', async () => {
          const schema = createHealthCheckSchema()
          const document = graphql.parse('query __ApolloServiceHealthCheck__ { __typename }')
          document.definitions[0].selectionSet.selections[0].name.value = 'hello'

          let validationErrors
          await Promise.all([
            agent.assertFirstTraceSpan({ name: 'graphql.validate' }),
            (async () => {
              validationErrors = graphql.validate(schema, document)
            })(),
          ])
          assert.deepStrictEqual(validationErrors, [])

          const resolverCh = dc.channel('datadog:graphql:resolver:start')
          let resolverStarts = 0
          const resolverHandler = () => { resolverStarts++ }
          resolverCh.subscribe(resolverHandler)

          try {
            const assertion = agent.assertSomeTraces(traces => {
              const execute = traces[0].find(span => span.name === expectedSchema.server.opName)
              assert.ok(execute, 'a changed document must keep its execute span')
            })
            const [, result] = await Promise.all([
              assertion,
              graphql.execute({ schema, document }),
            ])
            assert.ok(!result.errors, inspect(result.errors))
            assert.strictEqual(result.data.hello, 'world')
            assert.strictEqual(resolverStarts, 1, 'a changed document must keep its AppSec resolver channel')
          } finally {
            resolverCh.unsubscribe(resolverHandler)
          }
        })

        it('should trace a cached health-check operation from a larger document', async () => {
          const document = graphql.parse(`
            query __ApolloServiceHealthCheck__ { __typename }
            query Other { hello }
          `)
          const { result, spans } = await executeAndCountSpans(document, '__ApolloServiceHealthCheck__')
          assert.ok(!result.errors, inspect(result.errors))
          assert.strictEqual(spans, 1, 'only Apollo\'s complete document may skip its execute span')
        })

        // execute() accepts cached documents without parsing or validating them.
        const warmPathDivergences = {
          'a variable definition': 'query __ApolloServiceHealthCheck__($unused: Boolean) { __typename }',
          'an operation-level directive': 'query __ApolloServiceHealthCheck__ @cached { __typename }',
        }

        for (const [divergence, source] of Object.entries(warmPathDivergences)) {
          it(`should trace a cached health-check-named document with ${divergence}`, async () => {
            const document = graphql.parse(source)
            const { result, spans } = await executeAndCountSpans(document)
            assert.ok(!result.errors, inspect(result.errors))
            assert.strictEqual(spans, 1,
              'a document diverging from the exact health-check shape must still be traced')
          })
        }

        // The reserved name is client-controlled; every non-Apollo shape must remain traced.
        const spoofedHealthChecks = {
          'a real field instead of __typename': 'query __ApolloServiceHealthCheck__ { hello }',
          'an extra selection alongside __typename': 'query __ApolloServiceHealthCheck__ { __typename hello }',
          'the mutation operation type': 'mutation __ApolloServiceHealthCheck__ { hello }',
        }

        for (const [divergence, source] of Object.entries(spoofedHealthChecks)) {
          it(`should trace an operation that spoofs the health-check name with ${divergence}`, async () => {
            const helloField = { type: graphql.GraphQLString, resolve: () => 'world' }
            const schema = new graphql.GraphQLSchema({
              query: new graphql.GraphQLObjectType({ name: 'Query', fields: { hello: helloField } }),
              mutation: new graphql.GraphQLObjectType({ name: 'Mutation', fields: { hello: helloField } }),
            })

            const assertion = agent.assertSomeTraces(traces => {
              const execute = traces[0].find(span => span.name === expectedSchema.server.opName)
              assert.ok(execute, 'an operation spoofing the health-check name must still be traced')
            })
            const [, spoofed] = await Promise.all([
              assertion,
              graphql.graphql({ schema, source }),
            ])
            assert.ok(!spoofed.errors, inspect(spoofed.errors))
          })
        }

        it('should not let a shared interface hide a second schema\'s implementation fields', async () => {
          // One Node interface instance, reused across two schemas that each
          // register a different implementation. resolveType picks the concrete
          // type off __typename, which the root resolver stamps on the value.
          const Node = new graphql.GraphQLInterfaceType({
            name: 'Node',
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID) },
            },
            resolveType: value => value.__typename,
          })

          // Each impl exposes a distinctly-named field so the graphql.resolve
          // resource identifies which schema's implementation was wrapped —
          // `widgetLabel:String` vs `gadgetLabel:String`. A shared `label` would
          // let the first schema's span satisfy the second schema's assertion.
          const makeImpl = name => new graphql.GraphQLObjectType({
            name,
            interfaces: [Node],
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID), resolve: () => '1' },
              [`${name.toLowerCase()}Label`]: { type: graphql.GraphQLString, resolve: () => `a ${name}` },
            },
          })

          const makeSchema = impl => new graphql.GraphQLSchema({
            query: new graphql.GraphQLObjectType({
              name: 'Query',
              fields: {
                node: { type: Node, resolve: () => ({ __typename: impl.name }) },
              },
            }),
            // Impl reaches the type map only through this explicit registration —
            // the shape a federated interface implementation has.
            types: [impl],
          })

          const firstSchema = makeSchema(makeImpl('Widget'))
          const secondSchema = makeSchema(makeImpl('Gadget'))

          // Walk the first schema so the shared Node interface is recorded; a
          // global one-time guard would then stop the second schema's walk before
          // it reaches Gadget, leaving gadgetLabel unwrapped. getPossibleTypes is
          // schema-specific, so the interface descent must run per schema.
          await graphql.graphql({
            schema: firstSchema,
            source: 'query { node { id ... on Widget { widgetLabel } } }',
          })

          const assertion = agent.assertSomeTraces(traces => {
            const label = sort(traces[0]).find(span =>
              span.name === 'graphql.resolve' && span.meta['graphql.field.name'] === 'gadgetLabel')
            assert.ok(label, 'the second schema\'s interface implementation field should be wrapped')
            assert.strictEqual(label.meta['graphql.field.type'], 'String')
          }, { spanResourceMatch: /gadgetLabel:String/ })

          await Promise.all([
            assertion,
            graphql.graphql({
              schema: secondSchema,
              source: 'query { node { id ... on Gadget { gadgetLabel } } }',
            }),
          ])
        })

        it('should wrap a second schema\'s implementations when both reuse the same parent type', async () => {
          const Node = new graphql.GraphQLInterfaceType({
            name: 'Node',
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID) },
            },
          })

          const makeImpl = name => new graphql.GraphQLObjectType({
            name,
            interfaces: [Node],
            isTypeOf: () => true,
            fields: {
              id: { type: new graphql.GraphQLNonNull(graphql.GraphQLID), resolve: () => '1' },
              [`${name.toLowerCase()}Label`]: { type: graphql.GraphQLString, resolve: () => `a ${name}` },
            },
          })

          // The same Query instance in both schemas is the shared parent that a
          // global walk-guard marks on the first schema, stopping the second
          // schema's walk before it reaches the `node` field's interface.
          const Query = new graphql.GraphQLObjectType({
            name: 'Query',
            fields: {
              node: { type: Node, resolve: () => ({}) },
            },
          })

          const firstSchema = new graphql.GraphQLSchema({ query: Query, types: [makeImpl('Widget')] })
          const secondSchema = new graphql.GraphQLSchema({ query: Query, types: [makeImpl('Gadget')] })

          await graphql.graphql({
            schema: firstSchema,
            source: 'query { node { id ... on Widget { widgetLabel } } }',
          })

          const assertion = agent.assertSomeTraces(traces => {
            const label = sort(traces[0]).find(span =>
              span.name === 'graphql.resolve' && span.meta['graphql.field.name'] === 'gadgetLabel')
            assert.ok(label, 'the second schema\'s interface implementation field should be wrapped')
            assert.strictEqual(label.meta['graphql.field.type'], 'String')
          }, { spanResourceMatch: /gadgetLabel:String/ })

          await Promise.all([
            assertion,
            graphql.graphql({
              schema: secondSchema,
              source: 'query { node { id ... on Gadget { gadgetLabel } } }',
            }),
          ])
        })
      })
    })
  })
})
