'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../dd-trace/test/setup/core')

const { storage } = require('../../datadog-core')

const peerServerlessStorage = storage('peerServerless')

describe('BaseAwsSdkPlugin peer.service in serverless environments', () => {
  /**
   * @param {boolean} isCloudflareWorkers
   */
  function runRequest (isCloudflareWorkers) {
    const BaseAwsSdkPlugin = proxyquire('../src/base', {
      '../../datadog-core/src/cloudflare-workers': { IS_CLOUDFLARE_WORKERS: isCloudflareWorkers },
      '../../dd-trace/src/serverless': { IS_SERVERLESS: true },
    })
    const plugin = new (class S3 extends BaseAwsSdkPlugin { static id = 's3' })({}, {})
    const span = { setTag: sinon.stub() }

    plugin.configure({ enabled: true })
    try {
      return peerServerlessStorage.run(undefined, () => {
        channel('apm:aws:request:start:s3').publish({
          awsRegion: 'us-east-1',
          awsService: 'S3',
          currentStore: { span },
          request: { params: { Bucket: 'bucket' } },
        })
        return { span, store: peerServerlessStorage.getStore() }
      })
    } finally {
      plugin.configure({ enabled: false })
    }
  }

  it('is shared with the HTTP span below the request', () => {
    const { span, store } = runRequest(false)

    sinon.assert.calledOnceWithExactly(span.setTag, 'peer.service', 'bucket.s3.us-east-1.amazonaws.com')
    assert.deepStrictEqual(store, { peerHostname: 'bucket.s3.us-east-1.amazonaws.com' })
  })

  it('is left out on Cloudflare Workers, where every later span of the request would get it', () => {
    const { span, store } = runRequest(true)

    sinon.assert.notCalled(span.setTag)
    assert.strictEqual(store, undefined)
  })
})
