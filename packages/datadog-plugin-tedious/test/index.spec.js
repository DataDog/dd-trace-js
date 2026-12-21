'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const semver = require('semver')

const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const { getErrorType } = require('../../dd-trace/src/util')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema, withPeerService, withVersions } = require('../../dd-trace/test/setup/mocha')
const { expectedSchema, rawExpectedSchema } = require('./naming')
const MSSQL_USERNAME = 'sa'
const MSSQL_PASSWORD = 'DD_HUNTER2'

describe('Plugin', () => {
  let tds
  let tracer
  let connection

  withVersions('tedious', 'tedious', version => {
    describe('without configuration', () => {
      let config

      beforeEach(async () => {
        tracer = await agent.load('tedious')
        tds = require(`../../../versions/tedious@${version}`).get()
      })

      afterEach(() => {
        return agent.close()
      })

      beforeEach((done) => {
        config = {
          server: 'localhost',
          options: {
            database: 'master',
            trustServerCertificate: true,
          },
        }
        if (semver.intersects(version, '>=4.0.0')) {
          config.authentication = {
            options: {
              userName: MSSQL_USERNAME,
              password: MSSQL_PASSWORD,
            },
            type: 'default',
          }
        } else {
          config.userName = MSSQL_USERNAME
          config.password = MSSQL_PASSWORD
        }

        connection = new tds.Connection(config)
          .on('connect', done)

        // see https://github.com/tediousjs/tedious/releases/tag/v10.0.0
        if (semver.intersects(version, '>=10.0.0')) {
          connection.connect()
        }
      })

      afterEach(function (done) {
        connection.on('end', () => done())
        connection.close()
      })

      withNamingSchema(
        done => {
          const query = 'SELECT 1 + 1 AS solution'
          const request = new tds.Request(query, (err) => {
            if (err) return done(err)
          })
          connection.execSql(request)
        },
        rawExpectedSchema.outbound
      )

      withPeerService(
        () => tracer,
        'tedious',
        (done) => connection.execSql(new tds.Request('SELECT 1', done)),
        'master',
        'db.name'
      )

      describe('with tedious disabled', () => {
        beforeEach(() => {
          tracer.use('tedious', false)
        })

        afterEach(() => {
          tracer.use('tedious', true)
        })

        it('should successfully finish a valid query', done => {
          const query = 'SELECT 1 + 1 AS solution'

          const request = new tds.Request(query, (err) => {
            if (err) return done(err)
            done()
          })
          connection.execSql(request)
        })
      })

      describe('diagnostic channels', () => {
        let events
        let observers

        beforeEach(() => {
          events = []
          observers = ['start', 'error', 'finish'].map(event => {
            const ch = channel(`apm:tedious:request:${event}`)
            const observe = context => events.push({ event, context, active: tracer.scope().active() })
            ch.subscribe(observe)
            return { ch, observe }
          })
        })

        afterEach(() => {
          for (const { ch, observe } of observers) ch.unsubscribe(observe)
        })

        for (const method of ['execSql', 'execSqlBatch']) {
          for (const fails of [false, true]) {
            it(`should preserve ${fails ? 'error' : 'success'} channels and context for ${method}`, async () => {
              const query = fails ? 'SELECT missing_channel_column' : 'SELECT 1 AS solution'
              const parent = tracer.startSpan('channel-parent')
              let request
              let callback
              let receivedError
              let receiver
              let restoredCallback
              await tracer.scope().activate(parent, () => new Promise(resolve => {
                request = new tds.Request(query, function (error) {
                  receivedError = error
                  receiver = this
                  restoredCallback = request.callback
                  events.push({ event: 'callback', active: tracer.scope().active() })
                  resolve()
                })
                callback = request.callback
                connection[method](request)
              }))
              parent.finish()

              assert.deepEqual(events.map(({ event }) => event),
                fails ? ['start', 'error', 'finish', 'callback'] : ['start', 'finish', 'callback'])
              const context = events[0].context
              assert.equal(context.queryOrProcedure, query)
              assert.equal(context.connectionConfig, connection.config)
              assert.equal(context.sql, query)
              assert.equal(events[0].active, context.currentStore.span)
              for (const event of events.slice(0, -1)) assert.equal(event.context, context)
              assert.equal(events.at(-2).active, parent)
              assert.equal(events.at(-1).active, parent)
              assert.equal(receiver, request)
              assert.equal(restoredCallback, callback)
              if (fails) {
                assert.equal(receivedError.code, 'EREQUEST')
                assert.equal(context.error, receivedError)
              } else {
                assert.ifError(receivedError)
                assert.equal(context.error, undefined)
              }
            })
          }
        }

        it('should publish one lifecycle per callback-triggered Request reuse', async () => {
          let calls = 0
          await new Promise((resolve, reject) => {
            const request = new tds.Request('SELECT 1', error => {
              if (error) return reject(error)
              events.push({ event: 'callback' })
              if (++calls === 3) resolve()
              else connection.execSqlBatch(request)
            })
            connection.execSqlBatch(request)
          })
          assert.deepEqual(events.map(({ event }) => event), Array(3).fill(['start', 'finish', 'callback']).flat())
          const starts = events.filter(({ event }) => event === 'start')
          assert.equal(new Set(starts.map(({ context }) => context)).size, 3)
          for (let i = 0; i < events.length; i += 3) assert.equal(events[i].context, events[i + 1].context)
        })

        // Before version 10, construction starts connecting and there is no idle Connection to exercise.
        if (semver.intersects(version, '>=10')) {
          it('should preserve the database error lifecycle when the application callback throws', () => {
            const disconnected = new tds.Connection(config)
            const failure = new Error('application callback')
            let databaseError
            const request = new tds.Request('SELECT 1', error => {
              databaseError = error
              events.push({ event: 'callback' })
              throw failure
            })
            const callback = request.callback
            try {
              assert.throws(() => disconnected.execSql(request), error => error === failure)
              assert.deepEqual(events.map(({ event }) => event), ['start', 'error', 'finish', 'callback'])
              assert.equal(databaseError.code, 'EINVALIDSTATE')
              assert.equal(events[0].context, events[1].context)
              assert.equal(events[0].context, events[2].context)
              assert.equal(events[1].context.error, databaseError)
              assert.equal(request.callback, callback)
            } finally {
              disconnected.close()
            }
          })
        }

        // Match the DBM tests' supported version range for server-observed SQL changes.
        if (semver.intersects(version, '>=10')) {
          for (const method of ['execSql', 'execSqlBatch']) {
            it(`should preserve subscriber SQL changes through ${method} with tracing disabled`, async () => {
              tracer.use('tedious', false)
              const query = 'SELECT text FROM sys.dm_exec_requests ' +
              'CROSS APPLY sys.dm_exec_sql_text(sql_handle) WHERE session_id = @@SPID'
              const sql = `/* channel subscriber */ ${query}`
              const start = channel('apm:tedious:request:start')
              const inject = context => { context.sql = sql }
              start.subscribe(inject)
              try {
                const rows = []
                await new Promise((resolve, reject) => {
                  const request = new tds.Request(query, error => error ? reject(error) : resolve())
                  request.on('row', columns => rows.push(columns[0].value))
                  connection[method](request)
                })
                assert.deepEqual(rows, [sql])
                assert.deepEqual(events.map(({ event }) => event), ['start', 'finish'])
                assert.equal(events[0].context.queryOrProcedure, query)
                assert.equal(events[0].context.connectionConfig, connection.config)
                assert.equal(events[1].context, events[0].context)
              } finally {
                start.unsubscribe(inject)
              }
            })
          }
        }
      })

      it('should run the Request callback in the parent context', done => {
        const span = tracer.startSpan('test')

        tracer.scope().activate(span, () => {
          const request = new tds.Request('SELECT 1 + 1 AS solution', (err) => {
            assert.strictEqual(tracer.scope().active(), span)
            done(err)
          })
          connection.execSql(request)
        })
      })

      it('should run the Request event listeners in the parent context', done => {
        const span = tracer.startSpan('test')

        tracer.scope().activate(span, () => {
          const request = new tds.Request('SELECT 1 + 1 AS solution', (err) => {
            if (err) done(err)
          })
          request.on('requestCompleted', () => {
            assert.strictEqual(tracer.scope().active(), span)
            done()
          })
          connection.execSql(request)
        })
      })

      it('should do automatic instrumentation', done => {
        const query = 'SELECT 1 + 1 AS solution'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
            assert.strictEqual(traces[0][0].type, 'sql')
            assert.strictEqual(traces[0][0].meta.component, 'tedious')
            assert.strictEqual(traces[0][0].meta['_dd.integration'], 'tedious')
            assert.strictEqual(traces[0][0].meta['db.name'], 'master')
            assert.strictEqual(traces[0][0].meta['db.user'], 'sa')
            assert.strictEqual(traces[0][0].meta['db.type'], 'mssql')
            assert.strictEqual(traces[0][0].meta['out.host'], 'localhost')
            assert.strictEqual(traces[0][0].meta['span.kind'], 'client')
            assert.strictEqual(traces[0][0].metrics['network.destination.port'], 1433)
          })

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        })
        connection.execSql(request)
      })

      it('should handle parameterized queries', done => {
        const query = 'SELECT 1 + @num AS solution'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
          })

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        })
        request.addParameter('num', tds.TYPES.Int, 1)
        connection.execSql(request)
      })

      it('should handle batch queries', done => {
        const query = 'SELECT 1 + 1 AS solution1;\n' +
                      'SELECT 1 + 2 AS solution2'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
          })

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        })
        connection.execSqlBatch(request)
      })

      it('should handle prepare requests', done => {
        const query = 'SELECT 1 + @num AS solution'

        agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
          })
          .then(done)
          .catch(done)

        const request = new tds.Request(query)

        request.addParameter('num', tds.TYPES.Int, 1)
        connection.prepare(request)
      })

      it('should handle execute requests', done => {
        const query = 'SELECT 1 + @num AS solution'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
          })

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        }).on('prepared', () => {
          connection.execute(request, { num: 5 })
        })

        request.addParameter('num', tds.TYPES.Int)
        connection.prepare(request)
      })

      it('should handle unprepare requests', done => {
        const query = 'SELECT 1 + @num AS solution'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, query)
          })

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        }).on('prepared', () => {
          connection.unprepare(request)
        })

        request.addParameter('num', tds.TYPES.Int, 1)
        connection.prepare(request)
      })

      it('should handle stored procedure calls', done => {
        const procedure = 'dbo.ddTestProc'

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
            assert.strictEqual(traces[0][0].service, expectedSchema.outbound.serviceName)
            assert.strictEqual(traces[0][0].resource, procedure)
          })

        const request = new tds.Request(procedure, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        })

        request.addParameter('num', tds.TYPES.Int, 1)
        connection.callProcedure(request)
      })

      it('should handle errors', done => {
        let error

        agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].meta[ERROR_TYPE], getErrorType(error))
            assert.strictEqual(traces[0][0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(traces[0][0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(traces[0][0].meta.component, 'tedious')
          })
          .then(done)
          .catch(done)

        const request = new tds.Request('INVALID', (err) => {
          error = err
        })
        connection.execSql(request)
      })

      it('should handle cancelled requests', done => {
        const query = "SELECT 1 + 1 AS solution;waitfor delay '00:00:01'"

        let error

        agent
          .assertSomeTraces(traces => {
            assert.strictEqual(error.message, 'Canceled.')
            assert.strictEqual(traces[0][0].meta[ERROR_TYPE], getErrorType(error))
            assert.strictEqual(traces[0][0].meta[ERROR_STACK], error.stack)
            assert.strictEqual(traces[0][0].meta[ERROR_MESSAGE], error.message)
            assert.strictEqual(traces[0][0].meta.component, 'tedious')
          })
          .then(done)
          .catch(done)

        const request = new tds.Request(query, (err) => {
          error = err
        })

        connection.execSql(request)
        setTimeout(() => connection.cancel(), 0)
      })

      if (semver.intersects(version, '>=1.5.4')) {
        describe('instrument BulkLoad', () => {
          const tableName = 'TEST_TABLE'

          function buildBulkLoad () {
            let bulkLoad

            // newBulkLoad function definition changed in v2.2.0
            if (semver.intersects(version, '>=2.2.0')) {
              bulkLoad = connection.newBulkLoad(tableName, { keepNulls: true }, () => {})
            } else {
              bulkLoad = connection.newBulkLoad(tableName, () => {})
            }

            bulkLoad.addColumn('num', tds.TYPES.Int, { nullable: false })
            return bulkLoad
          }

          beforeEach(done => {
            const dropTestTable = new tds.Request(`DROP TABLE IF EXISTS ${tableName}`, (err) => {
              if (err) return done(err)

              const tableCreationSql = `CREATE TABLE ${tableName} ([num] int NOT NULL)`
              const createTestTable = new tds.Request(tableCreationSql, done)
              connection.execSql(createTestTable)
            })
            connection.execSql(dropTestTable)
          })

          it('should handle bulkload requests', done => {
            const bulkLoad = buildBulkLoad()

            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
                assert.strictEqual(traces[0][0].resource, bulkLoad.getBulkInsertSql())
              })
              .then(done)
              .catch(done)

            connection.execBulkLoad(bulkLoad, [{ num: 5 }])
          })

          // `getRowStream()` is deprecated in tedious 13.1.0 and removed in 14. The shared test setup
          // (setup/core.js) rethrows DeprecationWarnings, so calling it on >=13 aborts the process; only
          // exercise the streaming row input on the majors below 13.
          if (semver.intersects(version, '>=4.2.0') && !semver.intersects(version, '>=13')) {
            it('should handle streaming BulkLoad requests', done => {
              const bulkLoad = buildBulkLoad()
              const rowStream = bulkLoad.getRowStream()

              const promise = agent
                .assertSomeTraces(traces => {
                  assert.strictEqual(traces[0][0].name, expectedSchema.outbound.opName)
                  assert.strictEqual(traces[0][0].resource, bulkLoad.getBulkInsertSql())
                })

              connection.execBulkLoad(bulkLoad)
              rowStream.write([5], (err) => {
                if (err) return done(err)
                rowStream.end()
                promise.then(done, done)
              })
            })

            it('should run the BulkLoad stream event listeners in the parent context', done => {
              const span = tracer.startSpan('test')
              const bulkLoad = buildBulkLoad()
              const rowStream = bulkLoad.getRowStream()

              tracer.scope().activate(span, () => {
                rowStream.on('finish', () => {
                  assert.strictEqual(tracer.scope().active(), span)
                  done()
                })
              })

              connection.execBulkLoad(bulkLoad)
              rowStream.write([5], (err) => {
                rowStream.end()
                if (err) done(err)
              })
            })
          }
        })
      }
    })

    // it's a pretty old version with a different enough API that I don't think it's worth supporting
    const testDbm = semver.intersects(version, '<10') ? describe.skip : describe
    testDbm('with configuration and DBM enabled', () => {
      let config
      let tds
      let connection

      beforeEach(async () => {
        // Pin the service version so the injected `ddpv` is deterministic; without it the tag falls back
        // to `pkg.version` (the nearest package.json to mocha), which drifts on every mocha bump.
        tracer = await agent.load('tedious', { dbmPropagationMode: 'service', service: 'custom' }, { version: '1.0.0' })
        tds = require(`../../../versions/tedious@${version}`).get()
      })

      afterEach(() => {
        return agent.close()
      })

      beforeEach((done) => {
        config = {
          server: 'localhost',
          options: {
            database: 'master',
            trustServerCertificate: true,
          },
          authentication: {
            options: {
              userName: MSSQL_USERNAME,
              password: MSSQL_PASSWORD,
            },
            type: 'default',
          },
        }

        connection = new tds.Connection(config)
          .on('connect', done)

        connection.connect()
      })

      afterEach(function (done) {
        connection.on('end', () => done())
        connection.close()
      })

      const currentSql = 'SELECT text FROM sys.dm_exec_requests ' +
        'CROSS APPLY sys.dm_exec_sql_text(sql_handle) WHERE session_id = @@SPID'
      const comment = "/*dddb='master',dddbs='custom',dde='tester'," +
        "ddh='localhost',ddps='test',ddpv='1.0.0'*/ "

      function run (method, query, parameters = []) {
        return new Promise((resolve, reject) => {
          const rows = []
          const request = new tds.Request(query, error => error ? reject(error) : resolve(rows))
          for (const [name, type, value] of parameters) request.addParameter(name, type, value)
          request.on('row', columns => rows.push(columns.map(column => column.value)))
          connection[method](request)
        })
      }

      for (const mode of ['service', 'full', 'disabled']) {
        for (const method of ['execSql', 'execSqlBatch']) {
          it(`should send ${mode} DBM SQL through ${method} without changing the span resource`, async () => {
            tracer.use('tedious', { dbmPropagationMode: mode, service: 'custom' })
            const traces = agent.assertSomeTraces(traces => {
              assert.equal(traces[0][0].resource, currentSql)
            })
            const [rows] = await Promise.all([run(method, currentSql), traces])
            assert.equal(rows.length, 1)
            assert.equal(rows[0][0], (mode === 'disabled' ? '' : comment) + currentSql)
          })
        }
      }

      for (const name of ['stmt', 'statement', 'other']) {
        it(`should preserve the user parameter ${name}`, async () => {
          const query = `${currentSql} AND @${name} = N'hello'`
          const rows = await run('execSql', query, [[name, tds.TYPES.NVarChar, 'hello']])
          assert.equal(rows.length, 1)
          assert.equal(rows[0][0].slice(-(comment + query).length), comment + query)
        })
      }

      it('should preserve ordinary stored procedure names and SQL-like user parameters', async () => {
        await run('execSqlBatch', 'CREATE PROCEDURE #ddDbmValues @stmt nvarchar(5), @statement nvarchar(5) ' +
          'AS SELECT @stmt, @statement')
        const rows = await run('callProcedure', '#ddDbmValues', [
          ['stmt', tds.TYPES.NVarChar, 'hello'],
          ['statement', tds.TYPES.NVarChar, 'world'],
        ])
        assert.deepEqual(rows, [['hello', 'world']])
      })

      for (const method of semver.intersects(version, '>=11.0.10') ? ['execSql', 'execSqlBatch'] : ['execSqlBatch']) {
        it(`should preserve SQL and callback ownership when a Request is reused through ${method}`, async () => {
          const query = currentSql
          const rows = []
          const traces = agent.assertSomeTraces(traces => {
            const spans = traces.flat()
            const parent = spans.find(span => span.name === 'parent')
            assert.ok(parent)
            const requests = spans.filter(span => span.name === expectedSchema.outbound.opName)
            assert.equal(requests.length, 3)
            assert.equal(new Set(requests.map(span => span.span_id)).size, 3)
            for (const span of requests) {
              assert.equal(span.parent_id, parent.span_id)
              assert.equal(span.resource, query)
              assert.equal(span.error, 0)
            }
          })
          const parent = tracer.startSpan('parent')
          await new Promise((resolve, reject) => {
            let count = 0
            const request = new tds.Request(query, function (error) {
              if (error) return reject(error)
              try {
                assert.equal(tracer.scope().active(), parent)
                assert.equal(request.callback, callback)
                assert.equal(request.sqlTextOrProcedure, query)
                if (++count === 3) return resolve()
                connection[method](request)
              } catch (error) {
                reject(error)
              }
            })
            const callback = request.callback
            request.on('row', columns => rows.push(columns[0].value))
            tracer.scope().activate(parent, () => connection[method](request))
          })
          parent.finish()
          await traces
          assert.deepEqual(rows, Array(3).fill(comment + query))
        })
      }

      for (const length of [4000, 4001]) {
        it(`should resolve injected Unicode SQL at ${length} characters`, async () => {
          const query = `${currentSql} /*${'界'.repeat(length - comment.length - currentSql.length - 5)}*/`
          const rows = await run('execSql', query)
          assert.equal(rows.length, 1)
          assert.equal(rows[0][0].slice(-(comment + query).length), comment + query)
        })
      }

      it('should preserve invalid parameter errors', async () => {
        await assert.rejects(run('execSql', 'SELECT @num', [['num', tds.TYPES.Int, 'invalid']]), { code: 'EPARAM' })
      })

      it('should restore callback ownership when an invalid-state callback throws synchronously', async () => {
        const disconnected = new tds.Connection(config)
        const failure = new Error('application callback')
        let calls = 0
        const request = new tds.Request('SELECT 1', function (error) {
          calls++
          assert.equal(this, request)
          assert.equal(error.code, 'EINVALIDSTATE')
          throw failure
        })
        const callback = request.callback
        const trace = agent.assertSomeTraces(traces => {
          assert.equal(traces[0][0].meta[ERROR_MESSAGE].includes('Requests can only be made'), true)
          assert.equal(traces[0][0].error, 1)
        })
        assert.throws(() => disconnected.execSql(request), error => error === failure)
        assert.equal(calls, 1)
        assert.equal(request.callback, callback)
        disconnected.close()
        await trace
      })

      it('should propagate DBM SQL through native prepare, execute, and unprepare', async () => {
        const query = `${currentSql} AND @stmt = N'hello'`
        const traces = agent.assertSomeTraces(traces => {
          const spans = traces.flat()
          const parent = spans.find(span => span.name === 'prepared-parent')
          assert.ok(parent)
          const requests = spans.filter(span => span.name === expectedSchema.outbound.opName)
          assert.equal(requests.length, 3)
          for (const span of requests) {
            assert.equal(span.parent_id, parent.span_id)
            assert.equal(span.resource, query)
            assert.equal(span.error, 0)
          }
        })
        const parent = tracer.startSpan('prepared-parent')
        const rows = []
        let complete
        const request = new tds.Request(query, error => complete(error))
        request.addParameter('stmt', tds.TYPES.NVarChar)
        request.on('row', columns => rows.push(columns[0].value))
        await tracer.scope().activate(parent, async () => {
          await new Promise((resolve, reject) => {
            request.once('prepared', resolve)
            request.once('error', reject)
            connection.prepare(request)
          })
          await new Promise((resolve, reject) => {
            complete = error => error ? reject(error) : resolve()
            connection.execute(request, { stmt: 'hello' })
          })
          await new Promise((resolve, reject) => {
            complete = error => error ? reject(error) : resolve()
            connection.unprepare(request)
          })
        })
        parent.finish()
        await traces
        assert.equal(rows.length, 1)
        assert.equal(rows[0].slice(-(comment + query).length), comment + query)
      })
    })
  })
})
