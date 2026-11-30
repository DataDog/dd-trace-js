'use strict'

const { afterEach, beforeEach, describe, it } = require('mocha')
const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')
const { createFrozenError } = require('../../../src/microvm-lifecycle')

describe('BaseLLMObsWriter across a MicroVM identity refresh', () => {
  let BaseLLMObsWriter
  let logger
  let request
  let writer

  beforeEach(() => {
    request = sinon.stub()
    logger = { debug: sinon.stub(), warn: sinon.stub(), error: sinon.stub() }
    const load = proxyquire.noPreserveCache()
    BaseLLMObsWriter = load('../../../src/llmobs/writers/base', {
      '../../exporters/common/request': request,
      '../../log': logger,
      './util': load('../../../src/llmobs/writers/util', { '../../log': logger }),
    })
    writer = new BaseLLMObsWriter({
      endpoint: '/endpoint',
      intake: 'intake',
      config: { site: 'site.com', url: new URL('http://localhost:8126'), DD_API_KEY: 'test' },
    })
    writer.makePayload = events => events
    writer._encode = payload => JSON.stringify(payload)
    writer.setAgentless(true)
  })

  afterEach(() => writer.destroy())

  it('drops the events buffered before the snapshot', () => {
    writer.append({ id: 'default-tenant' })
    writer.append({ id: 'other-tenant' }, { apiKey: 'other-key', site: 'site.com' })

    dc.channel('datadog:identity:refresh').publish({})
    writer.flush()

    sinon.assert.notCalled(request)
  })

  it('sends the events appended after the refresh', () => {
    writer.append({ id: 'before' })
    dc.channel('datadog:identity:refresh').publish({})
    writer.append({ id: 'after' })

    writer.flush()

    sinon.assert.calledOnce(request)
    sinon.assert.match(request.firstCall.args[0], JSON.stringify([{ id: 'after' }]))
  })

  it('does not log a send refused while frozen', () => {
    request.callsFake((payload, options, callback) => callback(createFrozenError()))
    writer.append({ id: 'frozen' })

    writer.flush()

    sinon.assert.calledOnce(request)
    sinon.assert.notCalled(logger.error)
  })
})
