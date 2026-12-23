'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const path = require('path')
const agent = require('../../plugins/agent')
const appsec = require('../../../src/appsec')
const getConfig = require('../../../src/config')
const { withVersions } = require('../../setup/mocha')
const HttpRequest = require('../../setup/helpers/http-client')
const { checkRaspExecutedAndNotThreat, checkRaspExecutedAndHasThreat } = require('./utils')

describe('RASP - sql_injection', () => {
  withVersions('mysql2', 'express', expressVersion => {
    withVersions('mysql2', 'mysql2', mysql2Version => {
      describe('sql injection with mysql2', () => {
        const connectionData = {
          host: '127.0.0.1',
          user: 'root',
          database: 'db',
        }
        let server, httpRequest, app, mysql2

        before(async () => {
          await agent.load(['express', 'http', 'mysql2'], { client: false })
          const express = require(`../../../../../versions/express@${expressVersion}`).get()
          mysql2 = require(`../../../../../versions/mysql2@${mysql2Version}`).get()
          const expressApp = express()

          expressApp.get('/', (req, res) => {
            app(req, res)
          })

          appsec.enable(getConfig({
            appsec: {
              enabled: true,
              rules: path.join(__dirname, 'resources', 'rasp_rules.json'),
              rasp: { enabled: true },
            },
          }))

          server = expressApp.listen(0)
          await once(server, 'listening')
          const port = (/** @type {import('net').AddressInfo} */ (server.address())).port
          httpRequest = HttpRequest.create({
            baseURL: `http://localhost:${port}`,
          })
        })

        after(() => {
          appsec.disable()
          server.close()
          return agent.close()
        })

        describe('Test using Connection', () => {
          let connection

          beforeEach(() => {
            connection = mysql2.createConnection(connectionData)
            connection.connect()
          })

          afterEach((done) => {
            connection.end(() => done())
          })

          describe('query', () => {
            it('Should not detect threat', async () => {
              app = (req, res) => {
                connection.query('SELECT ' + req.query.param, (err) => {
                  if (err) {
                    res.statusCode = 500
                  }

                  res.end()
                })
              }

              httpRequest.get('/?param=1')

              await checkRaspExecutedAndNotThreat(agent)
            })

            it('Should block query with callback', async () => {
              app = (req, res) => {
                connection.query(`SELECT * FROM users WHERE id='${req.query.param}'`, (err) => {
                  if (err?.name === 'DatadogRaspAbortError') {
                    res.statusCode = 500
                  }
                  res.end()
                })
              }

              try {
                await httpRequest.get('/?param=\' OR 1 = 1 --')
              } catch {
                return await checkRaspExecutedAndHasThreat(agent, 'rasp-sqli-rule-id-2')
              }

              assert.fail('Request should be blocked')
            })
          })

          describe('execute', () => {
            it('Should not detect threat', async () => {
              app = (req, res) => {
                connection.execute('SELECT ' + req.query.param, (err) => {
                  if (err) {
                    res.statusCode = 500
                  }

                  res.end()
                })
              }

              httpRequest.get('/?param=1')

              await checkRaspExecutedAndNotThreat(agent)
            })

            it('Should block query with callback', async () => {
              app = (req, res) => {
                connection.execute(`SELECT * FROM users WHERE id='${req.query.param}'`, (err) => {
                  if (err?.name === 'DatadogRaspAbortError') {
                    res.statusCode = 500
                  }
                  res.end()
                })
              }

              try {
                await httpRequest.get('/?param=\' OR 1 = 1 --')
              } catch {
                return await checkRaspExecutedAndHasThreat(agent, 'rasp-sqli-rule-id-2')
              }

              assert.fail('Request should be blocked')
            })
          })
        })

        describe('Test using Pool', () => {
          let pool

          beforeEach(() => {
            pool = mysql2.createPool(connectionData)
          })

          describe('query', () => {
            it('Should not detect threat', async () => {
              app = (req, res) => {
                pool.query('SELECT ' + req.query.param, (err) => {
                  if (err) {
                    res.statusCode = 500
                  }

                  res.end()
                })
              }

              httpRequest.get('/?param=1')

              await checkRaspExecutedAndNotThreat(agent)
            })

            it('Should block query with callback', async () => {
              app = (req, res) => {
                pool.query(`SELECT * FROM users WHERE id='${req.query.param}'`, (err) => {
                  if (err?.name === 'DatadogRaspAbortError') {
                    res.statusCode = 500
                  }
                  res.end()
                })
              }

              try {
                await httpRequest.get('/?param=\' OR 1 = 1 --')
              } catch {
                return await checkRaspExecutedAndHasThreat(agent, 'rasp-sqli-rule-id-2')
              }

              assert.fail('Request should be blocked')
            })
          })

          describe('execute', () => {
            it('Should not detect threat', async () => {
              app = (req, res) => {
                pool.execute('SELECT ' + req.query.param, (err) => {
                  if (err) {
                    res.statusCode = 500
                  }

                  res.end()
                })
              }

              httpRequest.get('/?param=1')

              await checkRaspExecutedAndNotThreat(agent)
            })

            it('Should block query with callback', async () => {
              app = (req, res) => {
                pool.execute(`SELECT * FROM users WHERE id='${req.query.param}'`, (err) => {
                  if (err?.name === 'DatadogRaspAbortError') {
                    res.statusCode = 500
                  }
                  res.end()
                })
              }

              try {
                await httpRequest.get('/?param=\' OR 1 = 1 --')
              } catch {
                return await checkRaspExecutedAndHasThreat(agent, 'rasp-sqli-rule-id-2')
              }

              assert.fail('Request should be blocked')
            })

            it('Should release the pool connection after blocking a query', async () => {
              const limitedPool = mysql2.createPool({
                ...connectionData,
                connectionLimit: 1,
                waitForConnections: false,
              })
              const errorNames = []

              app = (req, res) => {
                limitedPool.execute(`SELECT '${req.query.param}' AS value`, (err) => {
                  if (err) {
                    errorNames.push(err.name)
                    res.statusCode = 500
                  }
                  res.end()
                })
              }

              try {
                const blocked = await httpRequest.get('/?param=\' OR 1 = 1 --', { validateStatus: null })
                assert.strictEqual(blocked.status, 500)
                await checkRaspExecutedAndHasThreat(agent, 'rasp-sqli-rule-id-2')

                const next = await httpRequest.get('/?param=1', { validateStatus: null })
                assert.strictEqual(next.status, 200)
                assert.deepStrictEqual(errorNames, ['DatadogRaspAbortError'])
              } finally {
                await new Promise(resolve => limitedPool.end(resolve))
              }
            })
          })
        })
      })
    })
  })
})
