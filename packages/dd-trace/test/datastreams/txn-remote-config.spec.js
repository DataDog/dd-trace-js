'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')

describe('DSM transaction watch rules from Remote Config', () => {
  let rc
  let handler
  let setRules

  beforeEach(() => {
    setRules = sinon.spy()
    rc = {
      updateCapabilities: sinon.spy(),
      setProductHandler: sinon.spy((product, productHandler) => {
        handler = productHandler
      }),
    }
    const { enable } = proxyquire('../../src/datastreams/txn-remote-config', {
      './txn': { setRules },
    })
    enable(rc)
  })

  it('subscribes to DSM_TXN_WATCH without advertising a capability', () => {
    sinon.assert.calledOnceWithMatch(rc.setProductHandler, 'DSM_TXN_WATCH', sinon.match.func)
    sinon.assert.notCalled(rc.updateCapabilities)
  })

  it('applies and modifies the rules of a config', () => {
    const rules = [{ id: 1, attribute: 'kafka.key', op: 'eq', value: 'a' }]

    handler('apply', { rules }, 'datadog/2/DSM_TXN_WATCH/org/config')
    handler('modify', { rules: [] }, 'datadog/2/DSM_TXN_WATCH/org/config')

    assert.deepStrictEqual(setRules.args, [
      ['datadog/2/DSM_TXN_WATCH/org/config', rules],
      ['datadog/2/DSM_TXN_WATCH/org/config', []],
    ])
  })

  it('removes the rules of an unapplied or malformed config', () => {
    handler('unapply', undefined, 'first')
    handler('apply', { rules: 'nope' }, 'second')

    assert.deepStrictEqual(setRules.args, [['first', undefined], ['second', undefined]])
  })
})
