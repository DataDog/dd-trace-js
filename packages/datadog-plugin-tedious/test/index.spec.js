'use strict'

const assert = require('node:assert/strict')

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
        await agent.load('tedious', { dbmPropagationMode: 'service', service: 'custom' }, { version: '1.0.0' })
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

      it('should inject the correct DBM comment into query but not into trace', done => {
        const query = 'SELECT 1 + 1 AS solution'

        const request = new tds.Request(query, (err) => {
          if (err) return done(err)
          promise.then(done, done)
        })

        const promise = agent
          .assertSomeTraces(traces => {
            assert.strictEqual(traces[0][0].resource, 'SELECT 1 + 1 AS solution')
            // Some tedious majors route `execSql` through `sp_executesql`, so the injected query lands in
            // the `statement`/`stmt` parameter instead of `sqlTextOrProcedure`; read it where the
            // instrumentation wrote it (see `getQueryOrProcedure`).
            const injectedQuery = request.parametersByName?.statement?.value ??
              request.parametersByName?.stmt?.value ??
              request.sqlTextOrProcedure
            assert.strictEqual(injectedQuery, "/*dddb='master',dddbs='custom',dde='tester'," +
              "ddh='localhost',ddps='test',ddpv='1.0.0'*/ SELECT 1 + 1 AS solution")
          })

        connection.execSql(request)
      })
    })
  })
})
