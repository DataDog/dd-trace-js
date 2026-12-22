'use strict'

const assert = require('node:assert/strict')
const dc = require('node:diagnostics_channel')
const net = require('node:net')
const { inspect, promisify } = require('node:util')

const { afterEach, beforeEach, describe, it } = require('mocha')
const { version: ddpv } = require('mocha/package.json')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const semver = require('semver')
const { withNamingSchema, withPeerService, withVersions } = require('../../dd-trace/test/setup/mocha')
const agent = require('../../dd-trace/test/plugins/agent')
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const { getErrorType } = require('../../dd-trace/src/util')
const { ANY_STRING, assertObjectContains, useEnv } = require('../../../integration-tests/helpers')
const { withFakeNow, withoutImmediateClockRead } = require('./helpers')
const { expectedSchema, rawExpectedSchema } = require('./naming')

// https://github.com/mariadb-corporation/mariadb-connector-nodejs/commit/0a90b71ab20ab4e8b6a86a77ba291bba8ba6a34e
const lowerBound = semver.gte(process.version, '15.0.0') ? '>=2.5.1' : '>=2'
// MariaDB 3.5.1 and 3.5.2 are ESM-only, so they are exercised by the ESM integration test below.
const range = `${lowerBound} <3.5.1`

// A pool created inside an active span must not attach its connection-setup
// `tcp.connect` span to that trace. Accumulate span names across every payload
// and assert once the root `test` span flushed: a single trace from one payload
// lets a late partial flush (a lone `mariadb.query`) pass while the leaked
// `tcp.connect` rode an earlier payload — the source of this test's flakiness.
function assertNoConnectionSpanLeak () {
  const names = new Set()

  return agent.assertSomeTraces(traces => {
    for (const trace of traces) {
      for (const span of trace) {
        names.add(span.name)
      }
    }

    assert.ok(names.has('test'), 'root span has not flushed yet')
    assert.strictEqual(names.has('tcp.connect'), false, 'tcp.connect leaked into the request trace')
  })
}

/**
 * @returns {Promise<number>}
 */
async function getClosedPort () {
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

/**
 * @param {string} sql
 * @param {() => Promise<unknown>} run
 * @param {Record<string, unknown>} [expectedSpan]
 */
function assertSingleQueryTrace (sql, run, expectedSpan) {
  return Promise.all([
    agent.assertSomeTraces(traces => {
      const trace = traces.find(trace => trace.some(span => span.name === 'test' && span.resource === sql))
      assert.ok(trace, `completed query trace missing for ${sql}`)
      assert.strictEqual(trace.filter(span => span.meta.component === 'mariadb').length, 1)
      if (expectedSpan) {
        assertObjectContains(trace.find(span => span.meta.component === 'mariadb'), expectedSpan)
      }
    }),
    global._ddtrace.trace('test', { resource: sql }, run),
  ])
}

describe('Plugin', () => {
  describe('mariadb', () => {
    withVersions('mariadb', 'mariadb', range, (version, _, resolvedVersion) => {
      let tracer

      describe('without configuration - callbacks', () => {
        let mariadb
        let connection

        afterEach((done) => {
          connection.end(() => {
            agent.close().then(done)
          })
        })

        beforeEach(async () => {
          tracer = await agent.load('mariadb')
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')

          connection = mariadb.createConnection({
            host: 'localhost',
            user: 'root',
            database: 'db',
          })

          return new Promise((resolve, reject) => {
            connection.connect(err => {
              if (err) {
                reject(err)
              } else {
                resolve(connection)
              }
            })
          })
        })

        withNamingSchema(
          done => connection.query('SELECT 1', (_) => { }),
          rawExpectedSchema.outbound
        )

        withPeerService(
          () => tracer,
          'mariadb',
          done => connection.query('SELECT 1', done),
          'db',
          'db.name'
        )

        it('should propagate context to callbacks, with correct callback args', done => {
          const span = tracer.startSpan('test')

          tracer.scope().activate(span, () => {
            const span = tracer.scope().active()

            connection.query('SELECT 1 + 1 AS solution', (err, results, fields) => {
              try {
                assert.notStrictEqual(results, null)
                assert.notStrictEqual(fields, null)
                assert.strictEqual(tracer.scope().active(), span)
              } catch (e) {
                done(e)
              }
              done()
            })
          })
        })

        it('should run the callback in the parent context', done => {
          connection.query('SELECT 1 + 1 AS solution', () => {
            assert.strictEqual(tracer.scope().active(), null)
            done()
          })
        })

        it('should run event listeners in the parent context', done => {
          const query = connection.query('SELECT 1 + 1 AS solution')

          query.on('end', () => {
            assert.strictEqual(tracer.scope().active(), null)
            done()
          })
        })

        it('should do automatic instrumentation', done => {
          agent.assertFirstTraceSpan({
            name: expectedSchema.outbound.opName,
            service: expectedSchema.outbound.serviceName,
            resource: 'SELECT 1 + 1 AS solution',
            type: 'sql',
            meta: {
              'span.kind': 'client',
              'db.name': 'db',
              'db.user': 'root',
              'db.type': 'mariadb',
              component: 'mariadb',
              '_dd.integration': 'mariadb',
            },
          }, { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ })
            .then(done)
            .catch(done)

          connection.query('SELECT 1 + 1 AS solution', (error, results, fields) => {
            if (error) throw error
          })
        })

        if (semver.intersects(version, '>=3')) {
          it('should support prepared statement shorthand', done => {
            agent.assertFirstTraceSpan({
              name: expectedSchema.outbound.opName,
              service: expectedSchema.outbound.serviceName,
              resource: 'SELECT ? + ? AS solution',
              type: 'sql',
              meta: {
                'span.kind': 'client',
                'db.name': 'db',
                'db.user': 'root',
                'db.type': 'mariadb',
                component: 'mariadb',
              },
            }, { spanResourceMatch: /SELECT \? \+ \? AS solution/ })
              .then(done)
              .catch(done)

            connection.execute('SELECT ? + ? AS solution', [1, 1], (error, results, fields) => {
              if (error) throw error
            })
          })

          it('should support prepared statements', done => {
            agent.assertFirstTraceSpan({
              name: expectedSchema.outbound.opName,
              service: expectedSchema.outbound.serviceName,
              resource: 'SELECT ? + ? AS solution',
              type: 'sql',
              meta: {
                'span.kind': 'client',
                'db.name': 'db',
                'db.user': 'root',
                'db.type': 'mariadb',
                component: 'mariadb',
              },
            }, { spanResourceMatch: /SELECT \? \+ \? AS solution/ })
              .then(done)
              .catch(done)

            connection.prepare('SELECT ? + ? AS solution', (err, statement) => {
              if (err) throw err

              statement.execute([1, 1], (error, rows, columns) => {
                if (error) throw error
              })

              statement.close()
            })
          })
        }

        it('should handle errors', done => {
          let error

          agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0].meta, {
                [ERROR_TYPE]: getErrorType(error),
                [ERROR_MESSAGE]: error.message,
                [ERROR_STACK]: error.stack,
                component: 'mariadb',
              })
            })
            .then(done)
            .catch(done)

          connection.query('INVALID', (err, results, fields) => {
            error = err
          })
        })

        it('should work without a callback', done => {
          agent
            .assertFirstTraceSpan({ resource: 'SELECT 1 + 1 AS solution' },
              { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ })
            .then(done)
            .catch(done)

          connection.query('SELECT 1 + 1 AS solution')
        })
      })

      if (semver.intersects(version, '>=3')) {
        describe('without configuration - promises', () => {
          let mariadb
          let connection

          afterEach(async () => {
            await connection.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load('mariadb')
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')

            connection = await mariadb.createConnection({
              host: 'localhost',
              user: 'root',
              database: 'db',
            })
          })

          withNamingSchema(
            () => connection.query('SELECT 1'),
            rawExpectedSchema.outbound
          )

          withPeerService(
            () => tracer,
            'mariadb',
            () => connection.query('SELECT 1'),
            'db',
            'db.name'
          )

          it('should propagate context to promise continuations', async () => {
            const span = tracer.startSpan('test')

            await tracer.scope().activate(span, () => {
              return connection.query('SELECT 1 + 1 AS solution').then((results) => {
                assert.notStrictEqual(results, null)
                assert.strictEqual(tracer.scope().active(), span)
              })
            })
          })

          it('should run promise continuations in the parent context', async () => {
            await connection.query('SELECT 1 + 1 AS solution').then(() => {
              assert.strictEqual(tracer.scope().active(), null)
            })
          })

          it('should run event listeners in the parent context', done => {
            if (typeof connection.queryStream !== 'function') return this.skip()

            const stream = connection.queryStream('SELECT 1 + 1 AS solution')

            stream.once('error', done)
            stream.once('end', () => {
              assert.strictEqual(tracer.scope().active(), null)
              done()
            })

            stream.resume()
          })

          it('should do automatic instrumentation', async () => {
            await Promise.all([
              agent.assertFirstTraceSpan({
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'SELECT 1 + 1 AS solution',
                type: 'sql',
                meta: {
                  'span.kind': 'client',
                  'db.name': 'db',
                  'db.user': 'root',
                  'db.type': 'mariadb',
                  component: 'mariadb',
                  '_dd.integration': 'mariadb',
                },
              }, { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ }),
              connection.query('SELECT 1 + 1 AS solution'),
            ])
          })

          it('should work without a callback', async () => {
            await Promise.all([
              agent.assertFirstTraceSpan({ resource: 'SELECT 1 + 1 AS solution' }),
              connection.query('SELECT 1 + 1 AS solution'),
            ])
          })

          it('should support prepared statement shorthand', async () => {
            await Promise.all([
              agent.assertFirstTraceSpan({
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'SELECT ? + ? AS solution',
                type: 'sql',
                meta: {
                  'span.kind': 'client',
                  'db.name': 'db',
                  'db.user': 'root',
                  'db.type': 'mariadb',
                  component: 'mariadb',
                },
              }, { spanResourceMatch: /SELECT \? \+ \? AS solution/ }),
              connection.execute('SELECT ? + ? AS solution', [1, 1]),
            ])
          })

          it('should support prepared statements', async () => {
            const statement = await connection.prepare('SELECT ? + ? AS solution')

            await Promise.all([
              agent.assertFirstTraceSpan({
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'SELECT ? + ? AS solution',
                type: 'sql',
                meta: {
                  'span.kind': 'client',
                  'db.name': 'db',
                  'db.user': 'root',
                  'db.type': 'mariadb',
                  component: 'mariadb',
                },
              }, { spanResourceMatch: /SELECT \? \+ \? AS solution/ }),
              statement.execute([1, 1]),
            ])

            await statement.close()
          })

          it('should handle errors', async () => {
            const queryPromise = connection.query('SELECT * FROM definitely_missing_table').catch(() => {})

            await Promise.all([
              agent.assertFirstTraceSpan({
                resource: 'SELECT * FROM definitely_missing_table',
                meta: {
                  component: 'mariadb',
                  [ERROR_TYPE]: ANY_STRING,
                  [ERROR_MESSAGE]: ANY_STRING,
                  [ERROR_STACK]: ANY_STRING,
                },
              }, { spanResourceMatch: /definitely_missing_table/ }),
              queryPromise,
            ])
          })
        })
      }

      if (semver.intersects(version, '>=2.5.2 <3')) {
        describe('without configuration - promise rejection tagging (<3)', () => {
          let mariadb
          let connection

          afterEach(async () => {
            await connection.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load('mariadb')
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')
            connection = await mariadb.createConnection({
              host: 'localhost',
              user: 'root',
              database: 'db',
            })
          })

          it('should tag promise rejections with error details', async () => {
            let error

            const assertion = agent.assertSomeTraces(traces => {
              if (!error) throw new Error('Expected error to be set')

              assertObjectContains(traces[0][0].meta, {
                [ERROR_TYPE]: getErrorType(error),
                [ERROR_MESSAGE]: error.message,
                [ERROR_STACK]: error.stack,
                component: 'mariadb',
              })
            }, { spanResourceMatch: /definitely_missing_table/ })

            // For >=2.5.2 <3, mariadb uses `_queryPromise` internally for promise queries.
            await connection._queryPromise('SELECT * FROM definitely_missing_table').catch((e) => { error = e })

            await assertion
          })
        })
      }

      describe('with configuration - callbacks', () => {
        let connection
        let mariadb

        afterEach((done) => {
          connection.end(() => {
            agent.close().then(done)
          })
        })

        beforeEach(async () => {
          tracer = await agent.load('mariadb', { service: 'custom' })
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')

          connection = mariadb.createConnection({
            host: 'localhost',
            user: 'root',
            database: 'db',
          })

          return new Promise((resolve, reject) => {
            connection.connect(err => {
              if (err) {
                reject(err)
              } else {
                resolve(connection)
              }
            })
          })
        })

        it('should be configured with the correct values', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, 'custom')
            })
            .then(done)
            .catch(done)

          connection.query('SELECT 1 + 1 AS solution')
        })

        withNamingSchema(
          () => connection.query('SELECT 1 + 1 AS solution'),
          {
            v0: {
              opName: 'mariadb.query',
              serviceName: 'custom',
            },
            v1: {
              opName: 'mariadb.query',
              serviceName: 'custom',
            },
          }
        )
      })

      if (semver.intersects(version, '>=3')) {
        describe('with configuration - promises', () => {
          let connection
          let mariadb

          afterEach(async () => {
            await connection.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load('mariadb', { service: 'custom' })
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')

            connection = await mariadb.createConnection({
              host: 'localhost',
              user: 'root',
              database: 'db',
            })
          })

          it('should be configured with the correct values', async () => {
            await Promise.all([
              agent.assertFirstTraceSpan({ service: 'custom' }, { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ }),
              connection.query('SELECT 1 + 1 AS solution'),
            ])
          })

          withNamingSchema(
            () => connection.query('SELECT 1 + 1 AS solution'),
            {
              v0: {
                opName: 'mariadb.query',
                serviceName: 'custom',
              },
              v1: {
                opName: 'mariadb.query',
                serviceName: 'custom',
              },
            }
          )
        })
      }

      describe('with service configured as function - callbacks', () => {
        const serviceSpy = sinon.stub().returns('custom')
        let connection
        let mariadb

        afterEach((done) => {
          connection.end(() => {
            agent.close().then(done)
          })
        })

        beforeEach(async () => {
          tracer = await agent.load('mariadb', { service: serviceSpy })
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')

          connection = mariadb.createConnection({
            host: 'localhost',
            user: 'root',
            database: 'db',
          })

          return new Promise((resolve, reject) => {
            connection.connect(err => {
              if (err) {
                reject(err)
              } else {
                resolve(connection)
              }
            })
          })
        })

        withNamingSchema(
          () => connection.query('SELECT 1 + 1 AS solution', () => {}),
          {
            v0: {
              opName: 'mariadb.query',
              serviceName: 'custom',
            },
            v1: {
              opName: 'mariadb.query',
              serviceName: 'custom',
            },
          }
        )

        it('should be configured with the correct values', done => {
          agent.assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].service, 'custom')
            sinon.assert.calledWith(serviceSpy, sinon.match({
              host: 'localhost',
              user: 'root',
              database: 'db',
            }))
            done()
          })

          connection.query('SELECT 1 + 1 AS solution', () => {})
        })
      })

      if (semver.intersects(version, '>=3')) {
        describe('with service configured as function - promises', () => {
          const serviceSpy = sinon.stub().returns('custom')
          let connection
          let mariadb

          afterEach(async () => {
            await connection.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load('mariadb', { service: serviceSpy })
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')

            connection = await mariadb.createConnection({
              host: 'localhost',
              user: 'root',
              database: 'db',
            })
          })

          withNamingSchema(
            () => connection.query('SELECT 1 + 1 AS solution'),
            {
              v0: {
                opName: 'mariadb.query',
                serviceName: 'custom',
              },
              v1: {
                opName: 'mariadb.query',
                serviceName: 'custom',
              },
            }
          )

          it('should be configured with the correct values', async () => {
            await Promise.all([
              agent.assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, 'custom')
                sinon.assert.calledWith(serviceSpy, sinon.match({
                  host: 'localhost',
                  user: 'root',
                  database: 'db',
                }))
              }, { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ }),
              connection.query('SELECT 1 + 1 AS solution'),
            ])
          })
        })
      }

      describe('with DBM propagation enabled', () => {
        let connection
        let mariadb

        /**
         * Reads back the statement the server actually received, comment included, from the general log.
         * The driver has no public hook on the encoded packet, so the server log is the source of truth.
         *
         * @param {string} marker
         * @param {boolean} [prepare]
         * @returns {Promise<string>}
         */
        async function receivedQuery (marker, prepare) {
          const rows = await connection.query(
            'SELECT argument FROM mysql.general_log ' +
            `WHERE command_type IN (${prepare ? "'Prepare'" : "'Query', 'Execute'"}) ` +
            "AND argument LIKE ? AND argument NOT LIKE '%general_log%' " +
            'ORDER BY event_time DESC LIMIT 1',
            [`%${marker}%`]
          )

          return rows[0].argument.toString()
        }

        async function connect (config, tracerConfig) {
          await agent.load('mariadb', config, tracerConfig)
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')

          connection = await mariadb.createConnection({
            host: 'localhost',
            user: 'root',
            database: 'db',
          })

          await connection.query("SET GLOBAL log_output = 'TABLE'")
          await connection.query("SET GLOBAL general_log = 'ON'")
        }

        afterEach(async () => {
          await connection.query("SET GLOBAL general_log = 'OFF'")
          await connection.end()
          await agent.close()
        })

        if (semver.intersects(version, '>=3')) {
          it('should escape process metadata in prepared SQL comments', async () => {
            await connect({ dbmPropagationMode: 'service' }, { service: 'svc*/name', version: 'v*/tag' })
            const sql = 'SELECT ? AS dbm_process_metadata'
            const [, rows] = await assertSingleQueryTrace(sql, () => connection.execute(sql, [23]))
            assert.strictEqual(Number(rows[0].dbm_process_metadata), 23)
            assert.match(await receivedQuery('dbm_process_metadata', true),
              /ddps='svc\*%2Fname',ddpv='v\*%2Ftag'\*\/ SELECT \? AS dbm_process_metadata$/)
          })

          describe('with a tracer logger', () => {
            useEnv({ DD_TRACE_DEBUG: 'true' })

            it('should not propagate into queries started from a suppressed execute', async () => {
              const message = 'execute from the tracer logger'
              const sql = 'SELECT 42 AS dbm_suppressed_execute'
              const nestedSql = 'SELECT 43 AS dbm_suppressed_nested'
              let execution
              let nested
              await connect({ dbmPropagationMode: 'service' }, {
                logger: {
                  debug () {},
                  error (error) {
                    if (error.message === message) {
                      execution = client.execute(sql)
                    }
                  },
                },
              })

              const client = await mariadb.createConnection({
                host: 'localhost',
                user: 'root',
                database: 'db',
                prepareCacheLength: 0,
                logger: {
                  query (statement) {
                    if (statement.startsWith('EXECUTE:') && statement.includes(sql)) {
                      nested = connection.query(nestedSql)
                    }
                  },
                },
              })
              try {
                require('../../dd-trace/src/log').error(message)
                assert.ok(execution)
                await execution
                assert.ok(nested)
                await nested
                assert.strictEqual(await receivedQuery('dbm_suppressed_nested'), nestedSql)
              } finally {
                await client.end()
              }
            })
          })
        }

        describe('with service mode using plugin configurations', () => {
          beforeEach(() => connect({ dbmPropagationMode: 'service', service: 'serviced' }))

          /**
           * @param {(connection: import('mariadb/callback').Connection) => Promise<void>} run
           * @param {import('mariadb').ConnectionConfig} [options]
           */
          async function withCallbackConnection (run, options = {}) {
            const callbackDriver = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')
            const callbackConnection = callbackDriver.createConnection({
              host: 'localhost',
              user: 'root',
              database: 'db',
              ...options,
            })
            const connect = promisify(callbackConnection.connect).bind(callbackConnection)
            const end = promisify(callbackConnection.end).bind(callbackConnection)

            await connect()
            try {
              await run(callbackConnection)
            } finally {
              await end()
            }
          }

          it('should send the comment to the server in the query text', async () => {
            const marker = `dbm_service_${Date.now()}`

            await connection.query(`SELECT 1 + 1 AS ${marker}`)

            assert.strictEqual(
              await receivedQuery(marker),
              `/*dddb='db',dddbs='serviced',dde='tester',ddh='localhost',ddps='test',ddpv='${ddpv}'*/ ` +
              `SELECT 1 + 1 AS ${marker}`
            )
          })

          it('should send the comment when the query is an object', async () => {
            const marker = `dbm_object_${Date.now()}`

            await connection.query({ sql: `SELECT 1 + 1 AS ${marker}` })

            assert.strictEqual(
              await receivedQuery(marker),
              `/*dddb='db',dddbs='serviced',dde='tester',ddh='localhost',ddps='test',ddpv='${ddpv}'*/ ` +
              `SELECT 1 + 1 AS ${marker}`
            )
          })

          it('should keep placeholders working after the comment', async () => {
            const marker = `dbm_params_${Date.now()}`

            const rows = await connection.query(`SELECT ? AS ${marker}`, [42])

            assert.strictEqual(Number(rows[0][marker]), 42)
            assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
          })

          it('should preserve embedded values in a frozen query options object', async () => {
            const marker = `dbm_embedded_${Date.now()}`
            const sql = `SELECT ? AS ${marker}`
            const command = Object.freeze({ sql, values: [42] })

            const [, rows] = await assertSingleQueryTrace(sql, () => connection.query(command, [99]))

            assert.strictEqual(Number(rows[0][marker]), 42)
            assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
          })

          if (semver.intersects(version, '>=3')) {
            for (const callback of [false, true]) {
              it(`should activate the query span in the ${callback ? 'callback' : 'promise'} execute logger`,
                async () => {
                  const sql = 'SELECT ? AS dbm_execute_logger'
                  const components = []
                  const options = {
                    host: 'localhost',
                    user: 'root',
                    database: 'db',
                    pipelining: false,
                    logger: {
                      query (message) {
                        if (message.startsWith('EXECUTE:') && message.includes('dbm_execute_logger')) {
                          const span = global._ddtrace.scope().active()
                          components.push(span?.context().getTags().component)
                        }
                      },
                    },
                  }
                  if (callback) {
                    await withCallbackConnection(client => {
                      const execute = promisify(client.execute).bind(client)
                      return assertSingleQueryTrace(sql, () => execute(sql, [23]))
                    }, options)
                  } else {
                    const client = await mariadb.createConnection(options)
                    try {
                      await assertSingleQueryTrace(sql, () => client.execute(sql, [23]))
                    } finally {
                      await client.end()
                    }
                  }
                  assert.deepStrictEqual(components, ['mariadb'])
                })
            }

            if (semver.intersects(version, '>=3 <3.3.0')) {
              for (const callback of [false, true]) {
                const api = callback ? 'callback' : 'promise'
                it(`should preserve embedded values for ${api} execute`, async () => {
                  const marker = `dbm_embedded_execute_${callback}`
                  const sql = `SELECT ? AS ${marker}`
                  const command = { sql, values: [42] }
                  const check = async execute => {
                    const [, rows] = await assertSingleQueryTrace(sql, () => execute(command, [99]))
                    assert.strictEqual(Number(rows[0][marker]), 42)
                    assert.match(await receivedQuery(marker, true), /^\/\*dddb='db',dddbs='serviced',/)
                  }
                  if (callback) {
                    await withCallbackConnection(client => check(promisify(client.execute).bind(client)))
                  } else {
                    await check(connection.execute.bind(connection))
                  }
                })
              }

              it('should not propagate into an explicit prepare started alongside execute', async () => {
                const explicitSql = 'SELECT 42 AS dbm_explicit_prepare'
                const [rows, statement] = await Promise.all([
                  connection.execute('SELECT ? AS dbm_concurrent_execute', [43]),
                  connection.prepare(explicitSql),
                ])
                try {
                  assert.strictEqual(Number(rows[0].dbm_concurrent_execute), 43)
                  assert.strictEqual(Number((await statement.execute())[0].dbm_explicit_prepare), 42)
                  assert.strictEqual(await receivedQuery('dbm_explicit_prepare', true), explicitSql)
                } finally {
                  statement.close()
                }
              })
            }

            if (semver.intersects(version, '>=3.3.0')) {
              it('should preserve named placeholders set on execute options', async () => {
                const client = await mariadb.createConnection({
                  host: 'localhost', user: 'root', database: 'db', pipelining: false, prepareCacheLength: 0,
                })
                try {
                  const sql = 'SELECT :value AS dbm_named_execute'
                  const command = { sql, namedPlaceholders: true }
                  const [, rows] = await assertSingleQueryTrace(sql, () => client.execute(command, { value: 42 }))
                  assert.strictEqual(Number(rows[0].dbm_named_execute), 42)
                  const logged = await receivedQuery('dbm_named_execute', true)
                  assert.match(logged, /^\/\*dddb='db',dddbs='serviced',/)
                  assert.match(logged, / SELECT \? AS dbm_named_execute$/)
                } finally {
                  await client.end()
                }
              })

              it('should preserve callback timing for missing execute SQL', async () => {
                const command = { sql: '', rowsAsArray: true }
                await withCallbackConnection(async client => {
                  let returned = false
                  const { error, returned: calledAfterReturn } = await new Promise(resolve => {
                    assert.strictEqual(client.execute(command, error => {
                      resolve({ error, returned })
                    }), undefined)
                    returned = true
                  })
                  assert.strictEqual(error?.code, 'ER_UNDEFINED_SQL')
                  assert.strictEqual(calledAfterReturn, semver.intersects(version, '<3.4.1'))
                })
              })
            }

            if (semver.intersects(version, '>=3.4.1')) {
              it('should finish execute when the prepare logger throws', async () => {
                const sql = 'SELECT 1 AS dbm_throwing_logger'
                const failure = new Error('query logger failed')
                const client = await mariadb.createConnection({
                  host: 'localhost',
                  user: 'root',
                  database: 'db',
                  pipelining: false,
                  logger: {
                    query (message) {
                      if (message.includes(sql)) throw failure
                    },
                  },
                })
                try {
                  await assertSingleQueryTrace(
                    sql,
                    () => assert.rejects(client.execute(sql), error => error === failure),
                    { error: 1, meta: { [ERROR_MESSAGE]: failure.message } }
                  )
                } finally {
                  client.destroy()
                }
              })

              it('should finish only once when a synchronous error callback throws', async () => {
                const failure = new Error('execute callback failed')
                const events = []
                let executing = false
                const subscriptions = ['start', 'error', 'finish'].map(event => {
                  const channel = dc.channel(`apm:mariadb:query:${event}`)
                  const onEvent = () => { if (executing) events.push(event) }
                  channel.subscribe(onEvent)
                  return () => channel.unsubscribe(onEvent)
                })
                try {
                  await withCallbackConnection(async client => {
                    executing = true
                    try {
                      assert.throws(() => client.execute('', () => { throw failure }), error => error === failure)
                    } finally {
                      executing = false
                    }
                  })
                  assert.deepStrictEqual(events, ['start', 'error', 'finish'])
                } finally {
                  for (const unsubscribe of subscriptions) unsubscribe()
                }
              })

              for (const invalid of [false, true]) {
                it(`should forward a late ${invalid ? 'error' : 'result'} without finishing twice`, async () => {
                  const marker = `dbm_late_execute_${invalid}`
                  const sql = invalid ? `INVALID ${marker}` : `SELECT 42 AS ${marker}`
                  const failure = new Error('network logger failed')
                  const events = []
                  const subscriptions = ['start', 'error', 'finish'].map(event => {
                    const channel = dc.channel(`apm:mariadb:query:${event}`)
                    const onEvent = context => { if (context.sql?.includes(marker)) events.push(event) }
                    channel.subscribe(onEvent)
                    return () => channel.unsubscribe(onEvent)
                  })
                  let armed = false
                  try {
                    await withCallbackConnection(async client => {
                      armed = true
                      const { error, rows } = await new Promise(resolve => {
                        assert.throws(() => client.execute(sql, (error, rows) => resolve({ error, rows })),
                          error => error === failure)
                      })
                      if (invalid) {
                        assert.strictEqual(error?.errno, 1064)
                      } else {
                        assert.ifError(error)
                        assert.strictEqual(Number(rows[0][marker]), 42)
                      }
                      assert.deepStrictEqual(events, ['start', 'error', 'finish'])
                    }, {
                      debug: true,
                      pipelining: false,
                      prepareCacheLength: 0,
                      logger: {
                        network (message) {
                          if (armed && message.startsWith('==>') && message.includes(' Prepare(')) {
                            armed = false
                            throw failure
                          }
                        },
                      },
                    })
                  } finally {
                    for (const unsubscribe of subscriptions) unsubscribe()
                  }
                })
              }
            }

            for (const pipelining of [false, true]) {
              for (const prepareCacheLength of [0, 8]) {
                it(`should inject execute before preparation (pipeline=${pipelining}, cache=${prepareCacheLength})`,
                  async () => {
                    const options = { host: 'localhost', user: 'root', database: 'db', pipelining, prepareCacheLength }
                    const freshConnection = !pipelining && prepareCacheLength === 0
                    const valuesPerConnection = freshConnection ? [[41], [42]] : [[41, 42]]
                    for (const callback of [false, true]) {
                      for (const object of [false, true]) {
                        const marker = `dbm_execute_${callback}_${object}_${Date.now()}`
                        const sql = `SELECT ? AS ${marker}`
                        const command = object ? { sql } : sql
                        const check = async (execute, values) => {
                          for (const value of values) {
                            const [, rows] = await assertSingleQueryTrace(sql, () => execute(command, [value]))
                            assert.strictEqual(Number(rows[0][marker]), value)
                            assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
                          }
                        }
                        for (const values of valuesPerConnection) {
                          if (callback) {
                            await withCallbackConnection(
                              client => check(promisify(client.execute).bind(client), values), options
                            )
                          } else {
                            const client = await mariadb.createConnection(options)
                            try {
                              await check(client.execute.bind(client), values)
                            } finally {
                              await client.end()
                            }
                          }
                        }
                        if (object) assert.strictEqual(command.sql, sql)
                        const commands = await connection.query(
                          'SELECT command_type, COUNT(*) AS count FROM mysql.general_log ' +
                          "WHERE command_type IN ('Prepare', 'Execute') AND argument LIKE ? " +
                          "AND argument NOT LIKE '%general_log%' GROUP BY command_type",
                          [`%${marker}%`]
                        )
                        assert.deepStrictEqual(Object.fromEntries(commands.map(row => [
                          row.command_type, Number(row.count),
                        ])), { Prepare: prepareCacheLength ? 1 : 2, Execute: 2 })
                      }
                    }
                  })
              }
            }

            it('should preserve execute validation and callback option mutations', async () => {
              const invalid = [undefined, null, 0, false, '', NaN]
              const commands = [...invalid.filter(sql => sql !== null), ...invalid.map(sql => ({ sql }))]
              assert.throws(() => connection.execute(null), TypeError)
              for (const sql of commands) {
                await assert.rejects(connection.execute(sql), { errno: 45049 })
              }
              await withCallbackConnection(async callbackConnection => {
                const resource = `dbm_invalid_execute_${Date.now()}`
                await Promise.all([
                  agent.assertSomeTraces(traces => {
                    const trace = traces.find(trace => trace.some(span => span.resource === resource))
                    assert.ok(trace)
                    assert.strictEqual(trace.length, 1)
                  }),
                  global._ddtrace.trace('test', { resource }, () => {
                    assert.throws(() => connection.execute(null), TypeError)
                    assert.throws(() => callbackConnection.execute(null, () => {}), TypeError)
                  }),
                ])
                for (const sql of commands) {
                  const completion = new Promise((resolve, reject) => {
                    const result = callbackConnection.execute(sql, error => {
                      if (error) reject(error)
                      else resolve()
                    })
                    assert.strictEqual(result, undefined)
                    if (sql && typeof sql === 'object') {
                      assert.strictEqual(sql.metaAsArray, semver.intersects(version, '>=3.3.0') ? true : undefined)
                    }
                  })
                  await assert.rejects(completion, { errno: 45049 })
                }
              })
            })

            it('should report preparation failures once', async () => {
              const sql = `INVALID dbm_prepare_error_${Date.now()}`
              const expectedSpan = {
                error: 1,
                resource: sql,
                meta: {
                  [ERROR_TYPE]: ANY_STRING,
                  [ERROR_MESSAGE]: ANY_STRING,
                  [ERROR_STACK]: ANY_STRING,
                },
              }
              await assertSingleQueryTrace(sql, () => assert.rejects(connection.execute(sql), { errno: 1064 }),
                expectedSpan)
              await withCallbackConnection(async callbackConnection => {
                const execute = promisify(callbackConnection.execute).bind(callbackConnection)
                await assertSingleQueryTrace(sql, () => assert.rejects(execute(sql), { errno: 1064 }), expectedSpan)
              })
            })

            if (semver.intersects(version, '<3.4.1')) {
              it('should keep pooled execute successful when its callback throws', async () => {
                const callbackDriver = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')
                const pool = callbackDriver.createPool({ host: 'localhost', user: 'root', database: 'db' })
                const sql = 'SELECT 42 AS dbm_callback_throw'
                const failure = new Error('application callback failed')
                let result
                try {
                  const [, error] = await assertSingleQueryTrace(sql, () => new Promise(resolve => {
                    pool.execute(sql, (error, rows) => {
                      if (error) {
                        resolve(error)
                        return
                      }
                      result = rows
                      throw failure
                    })
                  }), { error: 0 })
                  assert.strictEqual(error, failure)
                  assert.strictEqual(Number(result[0].dbm_callback_throw), 42)
                } finally {
                  const end = promisify(pool.end)
                  await end.call(pool)
                }
              })
            }

            if (semver.intersects(version, '>=3.1.0 <3.4.1')) {
              it('should not change callback pool options when preparation fails', async () => {
                const callbackDriver = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')
                const pool = callbackDriver.createPool({ host: 'localhost', user: 'root', database: 'db' })
                const execute = promisify(pool.execute).bind(pool)
                const end = promisify(pool.end).bind(pool)
                try {
                  const sql = 'INVALID dbm_failed_callback_pool'
                  const command = { sql, metaAsArray: false }
                  await assertSingleQueryTrace(sql, () => assert.rejects(execute(command), { errno: 1064 }), {
                    error: 1,
                  })
                  assert.strictEqual(command.metaAsArray, false)
                } finally {
                  await end()
                }
              })
            }

            it('should inject pooled execute before preparation', async () => {
              const module = proxyquire(`../../../versions/mariadb@${version}`, {})
              const callbackDriver = module.get('mariadb/callback')
              const options = { host: 'localhost', user: 'root', database: 'db', connectionLimit: 1 }
              const pool = mariadb.createPool(options)
              const callbackPool = callbackDriver.createPool(options)
              const callbackExecute = promisify(callbackPool.execute).bind(callbackPool)
              const callbackEnd = promisify(callbackPool.end).bind(callbackPool)
              try {
                for (const callback of [false, true]) {
                  for (const object of [false, true]) {
                    const marker = `dbm_pool_execute_${callback}_${object}_${Date.now()}`
                    const sql = `SELECT ? AS ${marker}`
                    const command = object ? { sql } : sql
                    const execute = callback ? callbackExecute : pool.execute.bind(pool)
                    const [, rows] = await assertSingleQueryTrace(sql, () => execute(command, [42]))
                    assert.strictEqual(Number(rows[0][marker]), 42)
                    assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
                    if (object) {
                      assert.strictEqual(command.sql, sql)
                      if (callback) {
                        assert.strictEqual(command.metaAsArray, semver.intersects(version, '>=3.1.0 <3.4.1')
                          ? true
                          : undefined)
                      }
                    }
                  }
                }
              } finally {
                await Promise.all([pool.end(), callbackEnd()])
              }
            })

            it('should keep concurrent execute contexts separate', async () => {
              await Promise.all([51, 52].map(async value => {
                const marker = `dbm_concurrent_${value}_${Date.now()}`
                const sql = `SELECT ? AS ${marker}`
                const [, rows] = await assertSingleQueryTrace(sql, () => connection.execute(sql, [value]))
                assert.strictEqual(Number(rows[0][marker]), value)
                assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
              }))
            })

            it('should finish execute without an application callback', async () => {
              await withCallbackConnection(async callbackConnection => {
                for (const callback of [undefined, null]) {
                  const marker = `dbm_no_callback_${callback}_${Date.now()}`
                  const sql = `SELECT 42 AS ${marker}`
                  await assertSingleQueryTrace(sql, () => {
                    assert.strictEqual(callbackConnection.execute(sql, undefined, callback), undefined)
                    return Promise.resolve()
                  })
                  assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
                }
              })
            })

            it('should forward execute without subscribers', async () => {
              global._ddtrace.use('mariadb', false)
              try {
                const marker = `dbm_untraced_execute_${Date.now()}`
                const command = Object.freeze({ sql: `SELECT ? AS ${marker}`, values: [42] })
                const rows = await connection.execute(command)
                assert.strictEqual(Number(rows[0][marker]), 42)
                assert.strictEqual(await receivedQuery(marker), `SELECT 42 AS ${marker}`)
                await withCallbackConnection(async callbackConnection => {
                  const sql = `SELECT 43 AS ${marker}_callback`
                  const execute = promisify(callbackConnection.execute).bind(callbackConnection)
                  const rows = await execute(sql)
                  assert.strictEqual(Number(rows[0][`${marker}_callback`]), 43)
                  assert.strictEqual(await receivedQuery(`${marker}_callback`), sql)
                })
              } finally {
                global._ddtrace.use('mariadb', { dbmPropagationMode: 'service', service: 'serviced' })
              }
            })
          }

          it('should send the comment through the callback API', async () => {
            await withCallbackConnection(async callbackConnection => {
              const query = promisify(callbackConnection.query).bind(callbackConnection)
              for (const object of [false, true]) {
                const marker = `dbm_callback_${object}_${Date.now()}`
                const sql = `SELECT ? AS ${marker}`
                const command = object ? { sql } : sql
                const rows = await query(command, [42])

                assert.strictEqual(Number(rows[0][marker]), 42)
                assert.match(await receivedQuery(marker), /^\/\*dddb='db',dddbs='serviced',/)
                if (object) assert.strictEqual(command.sql, sql)
              }
            })
          })

          it('should preserve native callback errors for invalid SQL', async () => {
            for (const sql of [undefined, null, 0, false, NaN]) {
              await withCallbackConnection(async callbackConnection => {
                const error = sql === undefined || sql === null
                  ? TypeError
                  : { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }
                // MariaDB 3.2.7 catches command-start errors and delivers them through the callback.
                if (sql !== null && semver.satisfies(resolvedVersion, '>=3.2.7 <3.3.0')) {
                  let returned = false
                  const query = promisify((sql, callback) => {
                    callbackConnection.query(sql, callback)
                    returned = true
                  })
                  await assert.rejects(query(sql), error)
                  assert.strictEqual(returned, true, 'query must report the error through its callback')
                } else {
                  assert.throws(() => callbackConnection.query(sql, () => {}), error)
                }
              })
            }
            await withCallbackConnection(async callbackConnection => {
              const query = promisify(callbackConnection.query).bind(callbackConnection)
              await assert.rejects(query(''), { errno: 1065 })
            })
          })

          it('should preserve native errors for invalid SQL', async () => {
            assert.throws(() => connection.query(null), TypeError)

            const legacy = semver.intersects(version, '<3')
            for (const sql of [undefined, 0, false, NaN]) {
              await assert.rejects(connection.query(sql), legacy ? TypeError : { errno: 45049 })
            }
            await assert.rejects(connection.query(''), { errno: legacy ? 1065 : 45049 })
          })

          it('should not change the span resource', async () => {
            const marker = `dbm_resource_${Date.now()}`
            await Promise.all([
              agent.assertFirstTraceSpan({ resource: `SELECT 1 + 1 AS ${marker}` }, {
                spanResourceMatch: new RegExp(marker),
              }),
              connection.query(`SELECT 1 + 1 AS ${marker}`),
            ])
          })
        })

        describe('with full mode using tracer configurations', () => {
          beforeEach(async () => {
            await connect({ dbmPropagationMode: 'full', service: 'post' })
            global._ddtrace._tracer.configure({
              resource: { DD_ENV: 'tester' },
              sampling: { DD_TRACE_SAMPLE_RATE: 1 },
              dataStreams: global._ddtrace._tracer._config.dataStreams,
            })
          })

          it('should send the trace context to the server in the query text', async () => {
            const marker = `dbm_full_${Date.now()}`

            await connection.query(`SELECT 1 + 1 AS ${marker}`)

            const received = await receivedQuery(marker)
            const [, traceparent] = received.match(/traceparent='([^']+)'/) ?? []

            assert.ok(traceparent, `traceparent missing from ${inspect(received)}`)
            assert.match(traceparent, /^00-[\da-f]{32}-[\da-f]{16}-01$/)
            assert.strictEqual(
              received,
              `/*dddb='db',dddbs='post',dde='tester',ddh='localhost',ddps='test',ddpv='${ddpv}',` +
              `traceparent='${traceparent}'*/ SELECT 1 + 1 AS ${marker}`
            )
          })

          it('should tag the span with _dd.dbm_trace_injected', async () => {
            const marker = `dbm_injected_${Date.now()}`
            await Promise.all([
              agent.assertFirstTraceSpan({ meta: { '_dd.dbm_trace_injected': 'true' } }, {
                spanResourceMatch: new RegExp(marker),
              }),
              connection.query(`SELECT 1 + 1 AS ${marker}`),
            ])
          })

          if (semver.intersects(version, '>=3')) {
            it('should prepare each execute with its own trace context', async () => {
              const marker = `dbm_full_execute_${Date.now()}`
              const sql = `SELECT ? AS ${marker}`
              const traceparents = []

              for (const value of [71, 72]) {
                let spanId
                const [, rows] = await Promise.all([
                  agent.assertSomeTraces(traces => {
                    const span = traces.flat().find(span => span.resource === sql)
                    assert.ok(span)
                    assert.strictEqual(span.meta['_dd.dbm_trace_injected'], 'true')
                    spanId = span.span_id.toString(16).padStart(16, '0')
                  }, { spanResourceMatch: new RegExp(marker) }),
                  connection.execute(sql, [value]),
                ])
                assert.strictEqual(Number(rows[0][marker]), value)
                const received = await receivedQuery(marker)
                const [, traceparent] = received.match(/traceparent='([^']+)'/) ?? []
                assert.match(traceparent, /^00-[\da-f]{32}-[\da-f]{16}-01$/)
                assert.strictEqual(traceparent.split('-')[2], spanId)
                traceparents.push(traceparent)
              }

              assert.notStrictEqual(traceparents[0], traceparents[1])
              const prepared = await connection.query(
                "SELECT COUNT(*) AS count FROM mysql.general_log WHERE command_type = 'Prepare' " +
                "AND argument LIKE ? AND argument NOT LIKE '%general_log%'",
                [`%${marker}%`]
              )
              assert.strictEqual(Number(prepared[0].count), 2)
            })
          }
        })
      })

      describe('with a connection pool - callbacks', () => {
        let pool
        let mariadb

        afterEach((done) => {
          pool.end(() => {
            agent.close().then(done)
          })
        })

        beforeEach(async () => {
          tracer = await agent.load('mariadb')
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')

          pool = mariadb.createPool({
            connectionLimit: 1,
            host: 'localhost',
            user: 'root',
          })
        })

        it('should do automatic instrumentation', done => {
          agent.assertFirstTraceSpan({
            name: expectedSchema.outbound.opName,
            service: expectedSchema.outbound.serviceName,
            resource: 'SELECT 1 + 1 AS solution',
            type: 'sql',
            meta: {
              'span.kind': 'client',
              'db.user': 'root',
              'db.type': 'mariadb',
              component: 'mariadb',
            },
          })
            .then(done)
            .catch(done)

          pool.query('SELECT 1 + 1 AS solution')
        })

        it('should run the callback in the parent context', done => {
          pool.query('SELECT 1 + 1 AS solution', () => {
            assert.strictEqual(tracer.scope().active(), null)
            done()
          })
        })

        it('should propagate context to callbacks', done => {
          const span1 = tracer.startSpan('test1')
          const span2 = tracer.startSpan('test2')

          tracer.trace('test', () => {
            tracer.scope().activate(span1, () => {
              pool.query('SELECT 1 + 1 AS solution', () => {
                assert.deepStrictEqual(tracer.scope().active() === span1, true)
                tracer.scope().activate(span2, () => {
                  pool.query('SELECT 1 + 1 AS solution', () => {
                    assert.deepStrictEqual(tracer.scope().active() === span2, true)
                    done()
                  })
                })
              })
            })
          })
        })

        it('runs a queued pool query callback in its own caller context', done => {
          const span1 = tracer.startSpan('test1')
          const span2 = tracer.startSpan('test2')
          let pending = 2

          const check = expected => error => {
            if (error) {
              done(error)
              return
            }
            try {
              assert.strictEqual(tracer.scope().active(), expected)
            } catch (assertionError) {
              done(assertionError)
              return
            }
            if (--pending === 0) {
              done()
            }
          }

          // Both queries are dispatched in the same tick with `connectionLimit: 1`, so the second
          // waits in the pool's connection queue and its callback fires from the first query's
          // release flow — the async context that drops without the getConnection wrap.
          tracer.trace('test', () => {
            tracer.scope().activate(span1, () => {
              pool.query('SELECT 1 AS one', check(span1))
            })
            tracer.scope().activate(span2, () => {
              pool.query('SELECT 2 AS two', check(span2))
            })
          })
        })

        if (semver.intersects(version, '>=3.4.1')) {
          it('records the pool acquire wait time on a callback pooled query span', async () => {
            await Promise.all([
              agent.assertSomeTraces(traces => {
                const span = traces[0][0]

                assert.strictEqual(typeof span.metrics['mariadb.pool.wait_time'], 'number')
                assert.ok(span.metrics['mariadb.pool.wait_time'] >= 0)
                assert.strictEqual(traces[0].find(span => span.name === 'mariadb.pool.acquire'), undefined)
              }, { spanResourceMatch: /^SELECT 4 AS callback_pool_wait$/ }),
              new Promise((resolve, reject) => {
                pool.query('SELECT 4 AS callback_pool_wait', error => error ? reject(error) : resolve())
              }),
            ])
          })

          it('creates a dedicated acquire span for an explicit callback getConnection', async () => {
            const parent = tracer.startSpan('callback-acquire-parent')

            await Promise.all([
              agent.assertSomeTraces(traces => {
                const acquireSpan = traces[0].find(span => span.name === 'mariadb.pool.acquire')

                assert.ok(acquireSpan, `missing acquire span: ${inspect(traces[0].map(span => span.name))}`)
                assert.strictEqual(acquireSpan.resource, 'mariadb.pool.acquire')
                assert.strictEqual(acquireSpan.parent_id.toString(), parent.context().toSpanId())
                assert.strictEqual(typeof acquireSpan.metrics['mariadb.pool.wait_time'], 'number')
              }, { spanResourceMatch: /^mariadb\.pool\.acquire$/ }),
              tracer.scope().activate(parent, () => new Promise((resolve, reject) => {
                pool.getConnection((error, connection) => {
                  if (error) {
                    reject(error)
                    return
                  }
                  connection.release()
                  parent.finish()
                  resolve()
                })
              })),
            ])
          })
        }
      })

      if (semver.intersects(version, '>=3')) {
        describe('with a connection pool - promises', () => {
          let pool
          let mariadb

          afterEach(async () => {
            await pool.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load('mariadb')
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')

            pool = mariadb.createPool({
              connectionLimit: 1,
              host: 'localhost',
              user: 'root',
            })
          })

          it('should do automatic instrumentation', async () => {
            await Promise.all([
              agent.assertFirstTraceSpan({
                name: expectedSchema.outbound.opName,
                service: expectedSchema.outbound.serviceName,
                resource: 'SELECT 1 + 1 AS solution',
                type: 'sql',
                meta: {
                  'span.kind': 'client',
                  'db.user': 'root',
                  'db.type': 'mariadb',
                  component: 'mariadb',
                },
              }, { spanResourceMatch: /SELECT 1 \+ 1 AS solution/ }),
              pool.query('SELECT 1 + 1 AS solution'),
            ])
          })

          it('should run promise continuations in the parent context', async () => {
            await pool.query('SELECT 1 + 1 AS solution').then(() => {
              assert.strictEqual(tracer.scope().active(), null)
            })
          })

          it('should propagate context to promise continuations', async () => {
            const span1 = tracer.startSpan('test1')
            const span2 = tracer.startSpan('test2')

            await tracer.trace('test', () => {
              return tracer.scope().activate(span1, () => {
                return pool.query('SELECT 1 + 1 AS solution').then(() => {
                  assert.deepStrictEqual(tracer.scope().active() === span1, true)
                  return tracer.scope().activate(span2, () => {
                    return pool.query('SELECT 1 + 1 AS solution').then(() => {
                      assert.deepStrictEqual(tracer.scope().active() === span2, true)
                    })
                  })
                })
              })
            })
          })

          if (semver.intersects(version, '>=3.4.1')) {
            for (const [method, sql] of [
              ['query', 'SELECT 5 AS promise_pool_wait'],
              ['execute', 'SELECT 6 AS execute_pool_wait'],
            ]) {
              it(`records the pool acquire wait time on the pooled ${method} span`, async () => {
                await Promise.all([
                  agent.assertSomeTraces(traces => {
                    const span = traces[0][0]

                    assert.strictEqual(typeof span.metrics['mariadb.pool.wait_time'], 'number')
                    assert.ok(span.metrics['mariadb.pool.wait_time'] >= 0)
                    assert.strictEqual(traces[0].find(span => span.name === 'mariadb.pool.acquire'), undefined)
                  }, { spanResourceMatch: new RegExp(`^${sql}$`) }),
                  pool[method](sql),
                ])
              })
            }

            it('uses zero wait without clock reads for a recent idle connection', async () => {
              const recentPool = mariadb.createPool({
                connectionLimit: 1,
                host: 'localhost',
                minDelayValidation: Number.MAX_SAFE_INTEGER,
                user: 'root',
              })

              try {
                await recentPool.query('SELECT 1')

                const tracePromise = agent.assertSomeTraces(traces => {
                  assert.strictEqual(traces[0][0].metrics['mariadb.pool.wait_time'], 0)
                }, { spanResourceMatch: /^SELECT 12 AS recent_idle_probe$/ })

                const queryPromise = withoutImmediateClockRead(() => {
                  return recentPool.query('SELECT 12 AS recent_idle_probe')
                })

                await Promise.all([tracePromise, queryPromise])
              } finally {
                await recentPool.end()
              }
            })

            it('includes idle-connection validation in the pool wait time', async () => {
              const validationPool = mariadb.createPool({
                connectionLimit: 1,
                host: 'localhost',
                minDelayValidation: 0,
                user: 'root',
              })

              try {
                await validationPool.query('SELECT 1')

                const tracePromise = agent.assertSomeTraces(traces => {
                  assert.strictEqual(traces[0][0].metrics['mariadb.pool.wait_time'], 50)
                }, { spanResourceMatch: /^SELECT 7 AS validation_probe$/ })

                await withFakeNow(100, async advanceTo => {
                  const queryPromise = validationPool.query('SELECT 7 AS validation_probe')
                  advanceTo(150)

                  await Promise.all([tracePromise, queryPromise])
                })
              } finally {
                await validationPool.end()
              }
            })

            it('does not classify sibling pool operations as query acquires', async () => {
              const batchPool = mariadb.createPool({
                connectionLimit: 1,
                database: 'db',
                host: 'localhost',
                minDelayValidation: 0,
                user: 'root',
              })

              try {
                await batchPool.query('CREATE TEMPORARY TABLE dd_batch_probe (value INT)')

                await withoutImmediateClockRead(() => {
                  return batchPool.batch('INSERT INTO dd_batch_probe VALUES (?)', [[1], [2]])
                })
              } finally {
                await batchPool.end()
              }
            })

            describe('when sibling pool operations are reentrant', () => {
              let batchPool

              beforeEach(async () => {
                batchPool = mariadb.createPool({
                  connectionLimit: 1,
                  database: 'db',
                  host: 'localhost',
                  minDelayValidation: Number.MAX_SAFE_INTEGER,
                  user: 'root',
                })
                await batchPool.query('CREATE TEMPORARY TABLE dd_reentrant_batch_probe (value INT)')
              })

              afterEach(async () => {
                await batchPool.end()
              })

              it('does not classify a sibling batch as an explicit acquire', async () => {
                const acquireStart = sinon.spy()
                const acquireFinish = sinon.spy()
                const acquireStartChannel = dc.channel('apm:mariadb:pool:acquire:start')
                const acquireFinishChannel = dc.channel('apm:mariadb:pool:acquire:finish')
                acquireStartChannel.subscribe(acquireStart)
                acquireFinishChannel.subscribe(acquireFinish)

                try {
                  let nestedBatch
                  batchPool.once('acquire', () => {
                    nestedBatch = batchPool.batch('INSERT INTO dd_reentrant_batch_probe VALUES (?)', [[1]])
                  })

                  const connection = await batchPool.getConnection()
                  await connection.release()
                  assert.ok(nestedBatch, 'nested batch did not start')
                  await nestedBatch

                  assert.strictEqual(acquireStart.callCount, 1)
                  assert.strictEqual(acquireFinish.callCount, 1)
                } finally {
                  acquireStartChannel.unsubscribe(acquireStart)
                  acquireFinishChannel.unsubscribe(acquireFinish)
                }
              })

              it('does not time a sibling batch as a pool query acquire', async () => {
                let nestedBatch
                batchPool.once('acquire', () => {
                  nestedBatch = withoutImmediateClockRead(() => {
                    return batchPool.batch('INSERT INTO dd_reentrant_batch_probe VALUES (?)', [[1]])
                  })
                })

                await batchPool.query('SELECT 15 AS reentrant_batch_probe')
                assert.ok(nestedBatch, 'nested batch did not start')
                await nestedBatch
              })
            })

            it('forwards pool operations without subscribers', async () => {
              tracer.use('mariadb', false)
              try {
                const rows = await pool.query('SELECT 11 AS untraced_pool_query')
                const connection = await pool.getConnection()

                await connection.release()
                assert.strictEqual(rows[0].untraced_pool_query, 11)
              } finally {
                tracer.use('mariadb', true)
              }
            })

            it('creates a dedicated acquire span for an explicit promise getConnection', async () => {
              const parent = tracer.startSpan('promise-acquire-parent')

              await Promise.all([
                agent.assertSomeTraces(traces => {
                  const acquireSpan = traces[0].find(span => span.name === 'mariadb.pool.acquire')
                  const querySpan = traces[0].find(span => span.resource === 'SELECT 8 AS acquired_probe')

                  assert.ok(acquireSpan, `missing acquire span: ${inspect(traces[0].map(span => span.name))}`)
                  assert.strictEqual(acquireSpan.resource, 'mariadb.pool.acquire')
                  assert.strictEqual(acquireSpan.parent_id.toString(), parent.context().toSpanId())
                  assert.strictEqual(typeof acquireSpan.metrics['mariadb.pool.wait_time'], 'number')
                  assert.ok(querySpan, `missing query span: ${inspect(traces[0].map(span => span.resource))}`)
                  assert.strictEqual(querySpan.metrics['mariadb.pool.wait_time'], undefined)
                }, { spanResourceMatch: /^mariadb\.pool\.acquire$/ }),
                tracer.scope().activate(parent, async () => {
                  const connection = await pool.getConnection()
                  await connection.query('SELECT 8 AS acquired_probe')
                  await connection.release()
                  parent.finish()
                }),
              ])
            })

            it('does not classify a nested pool query as an explicit acquire', async () => {
              await pool.query('SELECT 1')

              const acquireStart = sinon.spy()
              const acquireFinish = sinon.spy()
              const acquireStartChannel = dc.channel('apm:mariadb:pool:acquire:start')
              const acquireFinishChannel = dc.channel('apm:mariadb:pool:acquire:finish')
              acquireStartChannel.subscribe(acquireStart)
              acquireFinishChannel.subscribe(acquireFinish)

              try {
                let nestedQuery
                pool.once('acquire', () => {
                  nestedQuery = pool.query('SELECT 13 AS nested_acquire_query')
                })

                const connection = await pool.getConnection()
                await connection.release()
                const rows = await nestedQuery

                assert.strictEqual(rows[0].nested_acquire_query, 13)
                assert.strictEqual(acquireStart.callCount, 1)
                assert.strictEqual(acquireFinish.callCount, 1)
              } finally {
                acquireStartChannel.unsubscribe(acquireStart)
                acquireFinishChannel.unsubscribe(acquireFinish)
              }
            })

            it('does not classify a nested explicit acquire as a pool query', async () => {
              const nestedPool = mariadb.createPool({
                connectionLimit: 1,
                host: 'localhost',
                minDelayValidation: Number.MAX_SAFE_INTEGER,
                user: 'root',
              })

              try {
                await nestedPool.query('SELECT 1')

                const parent = tracer.startSpan('nested-explicit-acquire-parent')

                await Promise.all([
                  agent.assertSomeTraces(traces => {
                    const acquireSpan = traces[0].find(span => span.name === 'mariadb.pool.acquire')
                    const querySpan = traces[0].find(span => span.resource === 'SELECT 14 AS nested_explicit_acquire')

                    assert.ok(acquireSpan, `missing acquire span: ${inspect(traces[0].map(span => span.name))}`)
                    assert.ok(querySpan, `missing query span: ${inspect(traces[0].map(span => span.resource))}`)
                  }, { spanResourceMatch: /^nested-explicit-acquire-parent$/ }),
                  tracer.scope().activate(parent, async () => {
                    try {
                      let nestedAcquire
                      nestedPool.once('acquire', () => {
                        nestedAcquire = nestedPool.getConnection()
                      })

                      await nestedPool.query('SELECT 14 AS nested_explicit_acquire')
                      const connection = await nestedAcquire
                      await connection.release()
                    } finally {
                      parent.finish()
                    }
                  }),
                ])
              } finally {
                await nestedPool.end()
              }
            })

            it('records an error on explicit and pooled-query acquire failures', async () => {
              const failingPool = mariadb.createPool({
                acquireTimeout: 500,
                connectTimeout: 100,
                host: '127.0.0.1',
                port: await getClosedPort(),
                user: 'root',
              })
              failingPool.on('error', () => {})

              try {
                for (const [method, args] of [
                  ['getConnection', []],
                  ['query', ['SELECT 9 AS query_acquire_failure']],
                  ['execute', ['SELECT 10 AS execute_acquire_failure']],
                ]) {
                  await Promise.all([
                    agent.assertSomeTraces(traces => {
                      const acquireSpan = traces[0].find(span => span.name === 'mariadb.pool.acquire')

                      assert.ok(acquireSpan, `missing acquire span: ${inspect(traces[0].map(span => span.name))}`)
                      assert.strictEqual(acquireSpan.error, 1)
                      assert.strictEqual(typeof acquireSpan.metrics['mariadb.pool.wait_time'], 'number')
                    }),
                    assert.rejects(failingPool[method](...args)),
                  ])
                }
              } finally {
                await failingPool.end()
              }
            })
          }
        })
      }

      describe('with a connection pool started during a request - callbacks', () => {
        let pool
        let mariadb

        afterEach((done) => {
          pool.end(() => {
            agent.close().then(done)
          })
        })

        beforeEach(async () => {
          tracer = await agent.load(['mariadb', 'net'])
          mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb/callback')
        })

        it('should not instrument connections to avoid leaks from internal queue', done => {
          assertNoConnectionSpanLeak().then(done, done)

          const span = tracer.startSpan('test')

          tracer.scope().activate(span, () => {
            pool = pool || mariadb.createPool({
              host: 'localhost',
              user: 'root',
              database: 'db',
              connectionLimit: 3,
              idleTimeout: 1,
              minimumIdle: 1,
            })

            pool.getConnection((err, conn) => {
              if (err) return done(err)
              conn.query('SELECT 1 + 1 AS solution', (err, results) => {
                if (err) return done(err)
                conn.end()
                span.finish()
              })
            })
          })
        })
      })

      if (semver.intersects(version, '>=3')) {
        describe('with a connection pool started during a request - promises', () => {
          let pool
          let mariadb

          afterEach(async () => {
            await pool.end()
            await agent.close()
          })

          beforeEach(async () => {
            tracer = await agent.load(['mariadb', 'net'])
            mariadb = proxyquire(`../../../versions/mariadb@${version}`, {}).get('mariadb')
          })

          it('should not instrument connections to avoid leaks from internal queue', async () => {
            const span = tracer.startSpan('test')

            const assertion = assertNoConnectionSpanLeak()

            await tracer.scope().activate(span, async () => {
              pool = pool || mariadb.createPool({
                host: 'localhost',
                user: 'root',
                database: 'db',
                connectionLimit: 3,
                idleTimeout: 1,
                minimumIdle: 1,
              })

              const conn = await pool.getConnection()
              await conn.query('SELECT 1 + 1 AS solution')
              await conn.end()
              span.finish()
            })

            await assertion
          })
        })
      }
    })
  })
})
