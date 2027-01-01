'use strict'

const assert = require('node:assert')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')

const { storage } = require('../../datadog-core')
const { channel } = require('../../datadog-instrumentations/src/helpers/instrument')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { ERROR_MESSAGE, ERROR_TYPE } = require('../../dd-trace/src/constants')
const { getErrorType } = require('../../dd-trace/src/util')
const agent = require('../../dd-trace/test/plugins/agent')
const { breakThen, unbreakThen } = require('../../dd-trace/test/plugins/helpers')
const { withNamingSchema, withPeerService, withVersions } = require('../../dd-trace/test/setup/mocha')
const { expectedSchema, rawExpectedSchema } = require('./naming')

describe('Plugin', () => {
  describe('redis', () => {
    withVersions('redis', ['@node-redis/client', '@redis/client'], (version, moduleName) => {
      let redis
      let client
      let tracer
      describe('client basics', () => {
        beforeEach(async () => {
          tracer = require('../../dd-trace')
          redis = require(`../../../versions/${moduleName}@${version}`).get()
        })

        it('should support queue options', async () => {
          tracer = require('../../dd-trace')
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          const client = redis.createClient({ url: 'redis://127.0.0.1:6379', commandsQueueMaxLength: 5 })
          await client.connect()
          const passingPromise = client.get('foo')
          await assert.rejects(Promise.all([
            passingPromise,
            client.get('a'),
            client.get('b'),
            client.get('c'),
            client.get('d'),
            client.get('e'),
          ]), {
            message: /queue/,
          })
          await passingPromise
          await client.quit()
        })
      })

      describe('without configuration', () => {
        before(() => {
          return agent.load('redis')
        })

        after(() => {
          return agent.close()
        })

        beforeEach(async () => {
          tracer = require('../../dd-trace')
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          client = redis.createClient({ url: 'redis://127.0.0.1:6379' })

          await client.connect()
        })

        afterEach(async () => {
          unbreakThen(Promise.prototype)
          await client.quit()
        })

        it('should do automatic instrumentation when using callbacks', async () => {
          const promise = agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'GET',
                type: 'redis',
                meta: {
                  'db.type': 'redis',
                  'span.kind': 'client',
                  'redis.raw_command': 'GET foo',
                  component: 'redis',
                  '_dd.integration': 'redis',
                  'out.host': '127.0.0.1',
                },
                metrics: {
                  'network.destination.port': 6379,
                },
              })
            }, { spanResourceMatch: /^GET$/ })

          await Promise.all([client.get('foo'), promise])
        })

        it('keeps every arg when formatting a multi-arg command', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].meta['redis.raw_command'], 'SET multi-arg-key multi-arg-value')
          }, { spanResourceMatch: /^SET$/ })

          await Promise.all([client.set('multi-arg-key', 'multi-arg-value'), promise])
        })

        it('trims string args at the retention threshold boundaries', async () => {
          const promise = agent.assertSomeTraces(traces => {
            const rawCommand = traces[0][0].meta['redis.raw_command']
            assert.strictEqual(rawCommand, [
              'MSET',
              'at-limit', 'a'.repeat(100),
              'first-truncated', `${'b'.repeat(97)}...`,
              'last-sliced', `${'c'.repeat(97)}...`,
              'first-copied', `${'d'.repeat(97)}...`,
            ].join(' '))
          }, { spanResourceMatch: /^MSET$/ })

          await Promise.all([
            client.sendCommand([
              'MSET',
              'at-limit', 'a'.repeat(100),
              'first-truncated', 'b'.repeat(101),
              'last-sliced', 'c'.repeat(256),
              'first-copied', 'd'.repeat(257),
            ]),
            promise,
          ])
        })

        it('redacts the AUTH password from the raw command', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].meta['redis.raw_command'], 'AUTH')
          }, { spanResourceMatch: /^AUTH$/ })

          await Promise.all([
            client.sendCommand(['AUTH', 'super-secret-password']).catch(() => {}),
            promise,
          ])
        })

        it('caps the joined raw command at 1000 chars across many args', async () => {
          const args = []
          for (let index = 0; index < 200; index++) {
            args.push(`key${index}`, `value${index}`)
          }
          const promise = agent.assertSomeTraces(traces => {
            const rawCommand = traces[0][0].meta['redis.raw_command']
            assert.strictEqual(rawCommand.length, 1000)
            assert.match(rawCommand, /^MSET /)
            assert.match(rawCommand, /\.\.\.$/)
          }, { spanResourceMatch: /^MSET$/ })

          await Promise.all([client.sendCommand(['MSET', ...args]), promise])
        })

        withPeerService(
          () => tracer,
          'redis',
          () => client.get('bar'),
          '127.0.0.1',
          'out.host'
        )

        it('should handle errors', async () => {
          let error

          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].meta[ERROR_TYPE], getErrorType(error))
            assert.strictEqual(traces[0][0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(traces[0][0].meta.component, 'redis')
            // stack trace is not available in newer versions
          })

          const commandPromise = client.sendCommand('invalid').then(
            () => { },
            (e) => { error = e }
          )

          await Promise.all([commandPromise, promise])
        })

        it('should work with userland promises', async () => {
          const promise = agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'GET',
                type: 'redis',
                meta: {
                  'db.type': 'redis',
                  'span.kind': 'client',
                  'redis.raw_command': 'GET foo',
                  component: 'redis',
                },
              })
            })

          breakThen(Promise.prototype)

          await Promise.all([client.get('foo'), promise])
        })

        withNamingSchema(
          async () => client.get('foo'),
          rawExpectedSchema.outbound
        )

        it('restores the parent span and its metadata after a command', async () => {
          await tracer.trace('parent', async span => {
            const parent = storage('legacy').getStore()
            parent.request = {}
            let commandStore
            const start = channel('apm:redis:command:start')
            const onStart = () => { commandStore = storage('legacy').getStore() }
            start.subscribe(onStart)
            try {
              await client.get('foo')
            } finally {
              start.unsubscribe(onStart)
            }
            assert.ok(commandStore.span)
            assert.notStrictEqual(commandStore.span, span)
            assert.strictEqual(commandStore.request, parent.request)
            assert.strictEqual(tracer.scope().active(), span)
            assert.strictEqual(storage('legacy').getStore(), parent)
          })
        })
      })

      describe('with configuration', () => {
        before(() => {
          return agent.load('redis', {
            service: 'custom',
            allowlist: ['GET'],
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(async () => {
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          client = redis.createClient()

          await client.connect()
        })

        afterEach(async () => {
          await client.quit()
        })

        it('should be configured with the correct values', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].service, 'custom')
            assert.strictEqual(traces[0][0].meta['out.host'], 'localhost')
            assert.strictEqual(traces[0][0].metrics['network.destination.port'], 6379)
          })

          await Promise.all([client.get('foo'), promise])
        })

        withPeerService(
          () => tracer,
          'redis',
          () => client.get('bar'),
          'localhost', 'out.host')

        it('should be able to filter commands', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].resource, 'GET')
          })

          await Promise.all([client.get('foo'), promise])
        })

        withNamingSchema(
          async () => client.get('foo'),
          {
            v0: {
              opName: 'redis.command',
              serviceName: 'custom',
            },
            v1: {
              opName: 'redis.command',
              serviceName: 'custom',
            },
          }
        )
      })

      describe('with splitByInstance configuration', () => {
        before(() => {
          return agent.load('redis', {
            service: 'custom',
            splitByInstance: true,
            allowlist: ['GET'],
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(async () => {
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          client = redis.createClient({ name: 'test' })

          await client.connect()
        })

        afterEach(async () => {
          await client.quit()
        })

        it('should set service name based on connection name', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].service, 'custom-test')
          })

          await Promise.all([client.get('foo'), promise])
        })

        it('should set service source tag to split-by-instance', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].meta['_dd.svc_src'], 'opt.split_by_instance')
          })

          await Promise.all([client.get('foo'), promise])
        })

        withNamingSchema(
          async () => client.get('foo'),
          {
            v0: {
              opName: 'redis.command',
              serviceName: 'custom-test',
            },
            v1: {
              opName: 'redis.command',
              serviceName: 'custom',
            },
          }
        )
      })

      describe('with blocklist', () => {
        before(() => {
          return agent.load('redis', {
            blocklist: [
              'Set', // this should block set and SET commands
              'FOO',
            ],
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(async () => {
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          client = redis.createClient()

          await client.connect()
        })

        afterEach(async () => {
          await client.quit()
        })

        it('should be able to filter commands on a case-insensitive basis', async () => {
          const promise = agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].resource, 'GET')
          })

          await client.set('turtle', 'like')
          await Promise.all([client.get('turtle'), promise])
        })
      })

      describe('with filter', () => {
        before(() => {
          return agent.load('redis', {
            filter: (command) => {
              return command !== 'SET' && command !== 'CLIENT' && command !== 'HELLO'
            },
          })
        })

        after(() => {
          return agent.close()
        })

        beforeEach(async () => {
          redis = require(`../../../versions/${moduleName}@${version}`).get()
          client = redis.createClient()

          await client.connect()
        })

        it('should be able to filter commands', (done) => {
          agent
            .assertNoTraces(() => {
              throw new Error('Filtered commands should not be recorded.')
            }, { timeoutMs: 200 })
            .then(done, done)

          client.set('turtle', 'like')
        })
      })
    })
  })
})
