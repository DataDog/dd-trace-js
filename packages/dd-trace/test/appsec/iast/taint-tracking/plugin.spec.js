'use strict'

const assert = require('node:assert/strict')

const TaintedUtils = require('@datadog/native-iast-taint-tracking')
const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const iastContextFunctions = require('../../../../src/appsec/iast/iast-context')
const taintTrackingOperations = require('../../../../src/appsec/iast/taint-tracking/operations')
const {
  HTTP_REQUEST_BODY,
  HTTP_REQUEST_COOKIE_VALUE,
  HTTP_REQUEST_HEADER_VALUE,
  HTTP_REQUEST_PATH_PARAM,
  HTTP_REQUEST_URI,
  SQL_ROW_VALUE,
} = require('../../../../src/appsec/iast/taint-tracking/source-types')
const { getConfigFresh } = require('../../../helpers/config')

const middlewareNextChannel = dc.channel('apm:express:middleware:next')
const queryReadFinishChannel = dc.channel('datadog:query:read:finish')
const bodyParserFinishChannel = dc.channel('datadog:body-parser:read:finish')
const cookieParseFinishCh = dc.channel('datadog:cookie:parse:finish')
const processParamsStartCh = dc.channel('datadog:express:process_params:start')
const routerParamStartCh = dc.channel('datadog:router:param:start')
const sequelizeFinish = dc.channel('datadog:sequelize:query:finish')
const pgQueryFinish = dc.channel('apm:pg:query:finish')
const graphqlResolveStartChannel = dc.channel('apm:graphql:resolve:start')

describe('IAST Taint tracking plugin', () => {
  let taintTrackingPlugin

  const store = {}

  const datadogCore = {
    storage: () => {
      return {
        getStore: () => store,
      }
    },
  }

  beforeEach(() => {
    taintTrackingPlugin = proxyquire('../../../../src/appsec/iast/taint-tracking/plugin', {
      './operations': sinon.spy(taintTrackingOperations),
      '../../../../../datadog-core': datadogCore,
    })
    const config = getConfigFresh()
    taintTrackingPlugin.enable(config.iast)
  })

  afterEach(() => {
    taintTrackingPlugin.disable()
    sinon.restore()
  })

  it('Should subscribe to body parser, qs, cookie and process_params channel', () => {
    const expectedChannels = [
      'datadog:body-parser:read:finish',
      'datadog:multer:read:finish',
      'datadog:fastify:body-parser:finish',
      'apm:express:middleware:next',
      'datadog:query:read:finish',
      'datadog:fastify:query-params:finish',
      'datadog:express:query:finish',
      'datadog:cookie:parse:finish',
      'datadog:fastify-cookie:read:finish',
      'datadog:sequelize:query:finish',
      'apm:pg:query:finish',
      'datadog:express:process_params:start',
      'datadog:router:param:start',
      'datadog:fastify:path-params:finish',
      'apm:graphql:resolve:start',
      'datadog:url:parse:finish',
      'datadog:url:getter:finish',
    ]
    assert.strictEqual(taintTrackingPlugin._subscriptions.length, expectedChannels.length)
    for (let i = 0; i < expectedChannels.length; i++) {
      assert.strictEqual(taintTrackingPlugin._subscriptions[i]._channel.name, expectedChannels[i])
    }
  })

  describe('taint sources', () => {
    const transactionId = 'TRANSACTION_ID'
    const originType = 'ORIGIN_TYPE'
    let iastContext

    beforeEach(() => {
      iastContext = { [taintTrackingOperations.IAST_TRANSACTION_ID]: transactionId }

      iastContextFunctions.saveIastContext(
        store,
        {},
        iastContext
      )
    })

    afterEach(() => {
      taintTrackingOperations.removeTransaction(iastContext)
    })

    it('Should taint full object', () => {
      const originType = 'ORIGIN_TYPE'
      const objToBeTainted = {
        foo: {
          bar: 'taintValue',
        },
      }

      taintTrackingPlugin._taintTrackingHandler(originType, objToBeTainted)
      sinon.assert.calledOnceWithExactly(taintTrackingOperations.taintObject, iastContext, objToBeTainted, originType)
    })

    it('Should taint property in object', () => {
      const propertyToBeTainted = 'foo'
      const objToBeTainted = {
        [propertyToBeTainted]: {
          bar: 'taintValue',
        },
      }

      taintTrackingPlugin._taintTrackingHandler(originType, objToBeTainted, propertyToBeTainted)
      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        objToBeTainted[propertyToBeTainted],
        originType
      )
    })

    it('Should taint property in object with circular refs', () => {
      const propertyToBeTainted = 'foo'
      const objToBeTainted = {
        [propertyToBeTainted]: {
          bar: 'taintValue',
        },
      }

      objToBeTainted[propertyToBeTainted].self = objToBeTainted

      taintTrackingPlugin._taintTrackingHandler(originType, objToBeTainted, propertyToBeTainted)
      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        objToBeTainted[propertyToBeTainted],
        originType
      )
    })

    it('Should non fail on null value', () => {
      const propertyToBeTainted = 'invalid'
      const objToBeTainted = {
        [propertyToBeTainted]: null,
      }

      taintTrackingPlugin._taintTrackingHandler(originType, objToBeTainted, propertyToBeTainted)
      sinon.assert.notCalled(taintTrackingOperations.taintObject)
    })

    it('Should taint request parameter when qs event is published', () => {
      const req = {
        query: {
          bar: 'taintValue',
        },
      }

      queryReadFinishChannel.publish({ query: req.query })

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.query,
        'http.request.parameter'
      )
    })

    it('Should taint request body when body-parser event is published', () => {
      const req = {
        body: {
          bar: 'taintValue',
        },
      }

      bodyParserFinishChannel.publish({ req })

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.body,
        'http.request.body'
      )
    })

    it('Should taint request body when express middleware next event is published', () => {
      const req = {
        body: {
          bar: 'taintValue',
        },
      }

      middlewareNextChannel.publish({ req })

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.body,
        'http.request.body'
      )
    })

    it('Should taint request body only once when bodyparser and express events are published', () => {
      const req = {
        body: {
          bar: 'taintValue',
        },
      }

      bodyParserFinishChannel.publish({ req })
      middlewareNextChannel.publish({ req })
      bodyParserFinishChannel.publish({ req })

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.body,
        'http.request.body'
      )
    })

    it('Should taint cookies when cookie parser event is published', () => {
      const cookies = {
        cookie1: 'tainted_cookie',
      }

      cookieParseFinishCh.publish({ cookies })

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        cookies,
        HTTP_REQUEST_COOKIE_VALUE
      )
    })

    it('Should taint request params when process params event is published with processParamsStartCh', () => {
      const req = {
        params: {
          parameter1: 'tainted1',
        },
      }

      processParamsStartCh.publish({ req })
      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.params,
        HTTP_REQUEST_PATH_PARAM
      )
    })

    it('Should taint request params when process params event is published with routerParamStartCh', () => {
      const req = {
        params: {
          parameter1: 'tainted1',
        },
      }

      routerParamStartCh.publish({ req })
      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.params,
        HTTP_REQUEST_PATH_PARAM
      )
    })

    it('Should not taint request params when process params event is published with non params request', () => {
      const req = {}

      processParamsStartCh.publish({ req })
      sinon.assert.notCalled(taintTrackingOperations.taintObject)
    })

    it('Should taint headers and uri from request', () => {
      const req = {
        headers: {
          'x-iast-header': 'header-value',
        },
        url: 'https://testurl',
      }
      taintTrackingPlugin.taintRequest(req, iastContext)

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        req.headers,
        HTTP_REQUEST_HEADER_VALUE
      )

      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.newTaintedString,
        iastContext,
        req.url,
        HTTP_REQUEST_URI,
        HTTP_REQUEST_URI
      )
    })

    it('Should taint GraphQL resolver arguments from the execution source', () => {
      sinon.stub(TaintedUtils, 'getRanges').returns([{ iinfo: { type: HTTP_REQUEST_BODY } }])
      const source = 'query { hello }'
      const args = { name: 'world' }

      graphqlResolveStartChannel.publish({ rootCtx: { source }, args })

      sinon.assert.calledOnceWithExactly(TaintedUtils.getRanges, transactionId, source)
      sinon.assert.calledOnceWithExactly(
        taintTrackingOperations.taintObject,
        iastContext,
        args,
        HTTP_REQUEST_BODY
      )
    })

    it('Should taint delegated GraphQL resolver arguments from the request source', () => {
      const source = 'query { delegated }'
      const requestSource = 'query { original }'
      const args = { name: 'world' }
      const getRanges = sinon.stub(TaintedUtils, 'getRanges')
      getRanges.withArgs(transactionId, source).returns([])
      getRanges.withArgs(transactionId, requestSource).returns([{ iinfo: { type: HTTP_REQUEST_BODY } }])

      graphqlResolveStartChannel.publish({ rootCtx: { source, requestSource }, args })

      sinon.assert.calledOnceWithExactly(taintTrackingOperations.taintObject, iastContext, args, HTTP_REQUEST_BODY)
    })

    it('Should taint delegated GraphQL resolver arguments when the document has no source', () => {
      const requestSource = 'query { original }'
      const args = { name: 'world' }
      const getRanges = sinon.stub(TaintedUtils, 'getRanges')
      getRanges.withArgs(transactionId, requestSource).returns([{ iinfo: { type: HTTP_REQUEST_BODY } }])

      graphqlResolveStartChannel.publish({ rootCtx: { source: undefined, requestSource }, args })

      sinon.assert.calledOnceWithExactly(getRanges, transactionId, requestSource)
      sinon.assert.calledOnceWithExactly(taintTrackingOperations.taintObject, iastContext, args, HTTP_REQUEST_BODY)
    })

    describe('taint database sources', () => {
      it('Should not taint if config is set to 0', () => {
        taintTrackingPlugin.disable()
        const config = getConfigFresh()
        config.DD_IAST_DB_ROWS_TO_TAINT = 0
        taintTrackingPlugin.enable(config)

        const result = [
          {
            id: 1,
            name: 'string value 1',
          },
          {
            id: 2,
            name: 'string value 2',
          }]
        sequelizeFinish.publish({ result })

        sinon.assert.notCalled(taintTrackingOperations.newTaintedString)
      })

      describe('with default config', () => {
        it('Should taint first database row coming from sequelize', () => {
          const result = [
            {
              id: 1,
              name: 'string value 1',
            },
            {
              id: 2,
              name: 'string value 2',
            }]
          sequelizeFinish.publish({ result })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'string value 1',
            '0.name',
            SQL_ROW_VALUE
          )
        })

        it('Should taint whole object', () => {
          const result = { id: 1, description: 'value' }
          sequelizeFinish.publish({ result })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value',
            'description',
            SQL_ROW_VALUE
          )
        })

        it('Should taint first row in nested objects', () => {
          const result = [
            {
              id: 1,
              description: 'value',
              children: [
                {
                  id: 11,
                  name: 'child1',
                },
                {
                  id: 12,
                  name: 'child2',
                },
              ],
            },
            {
              id: 2,
              description: 'value',
              children: [
                {
                  id: 21,
                  name: 'child3',
                },
                {
                  id: 22,
                  name: 'child4',
                },
              ],
            },
          ]
          sequelizeFinish.publish({ result })

          sinon.assert.calledTwice(taintTrackingOperations.newTaintedString)
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value',
            '0.description',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'child1',
            '0.children.0.name',
            SQL_ROW_VALUE
          )
        })
        it('Should taint the other columns of a row with a binary column', () => {
          const data = Buffer.from('raw')
          const result = [{ data, query: 'SELECT 1' }]
          pgQueryFinish.publish({ result, currentStore: store })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'SELECT 1',
            '0.query',
            SQL_ROW_VALUE
          )
          assert.deepStrictEqual(Object.keys(data), ['0', '1', '2'])
        })

        it('Should taint values with circular references', () => {
          const value = { name: 'value' }
          value.self = value
          pgQueryFinish.publish({ result: [{ value }], currentStore: store })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value',
            '0.value.name',
            SQL_ROW_VALUE
          )
        })

        it('Should not taint or copy inherited properties', () => {
          const value = Object.create({ inherited: 'inherited value' })
          value.own = 'own value'
          pgQueryFinish.publish({ result: [{ value }], currentStore: store })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'own value',
            '0.value.own',
            SQL_ROW_VALUE
          )
          assert.deepStrictEqual(Object.keys(value), ['own'])
        })
      })

      describe('with config set to 2', () => {
        beforeEach(() => {
          taintTrackingPlugin.disable()
          const config = getConfigFresh()
          config.DD_IAST_DB_ROWS_TO_TAINT = 2
          taintTrackingPlugin.enable(config)
        })

        it('Should taint first database row coming from sequelize', () => {
          const result = [
            {
              id: 1,
              name: 'string value 1',
            },
            {
              id: 2,
              name: 'string value 2',
            },
            {
              id: 3,
              name: 'string value 2',
            }]
          sequelizeFinish.publish({ result })

          sinon.assert.calledTwice(taintTrackingOperations.newTaintedString)
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'string value 1',
            '0.name',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'string value 2',
            '1.name',
            SQL_ROW_VALUE
          )
        })

        it('Should taint whole object', () => {
          const result = { id: 1, description: 'value' }
          sequelizeFinish.publish({ result })

          sinon.assert.calledOnceWithExactly(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value',
            'description',
            SQL_ROW_VALUE
          )
        })

        it('Should taint first row in nested objects', () => {
          const result = [
            {
              id: 1,
              description: 'value',
              children: [
                {
                  id: 11,
                  name: 'child1',
                },
                {
                  id: 12,
                  name: 'child2',
                },
                {
                  id: 13,
                  name: 'child3',
                },
              ],
            },
            {
              id: 2,
              description: 'value2',
              children: [
                {
                  id: 21,
                  name: 'child4',
                },
                {
                  id: 22,
                  name: 'child5',
                },
                {
                  id: 23,
                  name: 'child6',
                },
              ],
            },
            {
              id: 3,
              description: 'value3',
              children: [
                {
                  id: 31,
                  name: 'child7',
                },
                {
                  id: 32,
                  name: 'child8',
                },
                {
                  id: 33,
                  name: 'child9',
                },
              ],
            },
          ]
          sequelizeFinish.publish({ result })

          sinon.assert.callCount(taintTrackingOperations.newTaintedString, 6)
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value',
            '0.description',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'child1',
            '0.children.0.name',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'child2',
            '0.children.1.name',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'value2',
            '1.description',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'child4',
            '1.children.0.name',
            SQL_ROW_VALUE
          )
          sinon.assert.calledWith(
            taintTrackingOperations.newTaintedString,
            iastContext,
            'child5',
            '1.children.1.name',
            SQL_ROW_VALUE
          )
        })
      })
    })
  })
})
