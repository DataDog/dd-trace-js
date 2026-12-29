'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')

const { channel } = require('dc-polyfill')
const { after, before, describe, it } = require('mocha')
const { satisfies } = require('semver')

const agent = require('../../../dd-trace/test/plugins/agent')
const httpRequest = require('../../../dd-trace/test/setup/helpers/http-client')
const { callViaCallback, callViaPromise, withAwsSdkVersions } = require('../spec_helpers')

const isLambda = process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined
const isNamingSchemaV1 = process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA === 'v1'
const kmsSpanName = isNamingSchemaV1 ? 'aws.kms.request' : 'aws.request'
const httpSpanName = isNamingSchemaV1 ? 'http.client.request' : 'http.request'
const decryptInput = { CiphertextBlob: Buffer.from('encrypted') }
const plaintext = Buffer.from('decrypted')
const responseBody = JSON.stringify({ Plaintext: plaintext.toString('base64') })
const responseHeaders = { 'content-type': 'application/x-amz-json-1.1' }
const clientConfig = {
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
}

describe('Plugin', () => {
  describe('aws-sdk KMS', () => {
    withAwsSdkVersions('@aws-sdk/client-kms', '>=2.3.0', (version, moduleName, resolvedVersion) => {
      let AWS
      let server
      let failuresRemaining = 0
      let beforeResponse
      const clients = []

      before(async () => {
        await agent.load(['aws-sdk', 'http'], [{}, { server: false }])
        AWS = require(`../../../../versions/${moduleName}@${version}`).get()

        server = http.createServer(async (request, response) => {
          request.resume()
          if (beforeResponse) await beforeResponse(request)
          if (failuresRemaining > 0) {
            failuresRemaining--
            response.writeHead(500, responseHeaders)
            response.end(JSON.stringify({ __type: 'DependencyTimeoutException', message: 'retry' }))
            return
          }
          response.writeHead(200, responseHeaders)
          response.end(responseBody)
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
      })

      after(async () => {
        for (const client of clients) client.destroy?.()
        server?.closeAllConnections()
        await Promise.all([agent.close(), server && new Promise(resolve => server.close(resolve))])
      })

      function createClient (config) {
        const client = new AWS.KMS({ ...clientConfig, ...config })
        clients.push(client)
        return client
      }

      const supportsCachedMiddleware = moduleName === '@aws-sdk/client-kms' && satisfies(resolvedVersion, '>=3.785.0')
      if (!isLambda) {
        it('traces KMS without installing inactive endpoint middleware', async () => {
          const endpointChannel = channel('apm:aws:kms:request:endpoint')
          const client = createClient({
            endpoint: `http://127.0.0.1:${server.address().port}`,
            cacheMiddleware: supportsCachedMiddleware,
          })
          const decrypt = () => callViaPromise(client, 'decrypt', decryptInput)

          assert.strictEqual(endpointChannel.hasSubscribers, false)
          await agent.assertFirstTraceSpan({ name: kmsSpanName, resource: 'decrypt' }, { operation: decrypt })
          if (!supportsCachedMiddleware) return

          assert.ok(!client.middlewareStack.identify().some(name => name.startsWith('datadogKmsEndpointMiddleware')))

          const endpoints = []
          const captureEndpoint = ({ hostname }) => endpoints.push(hostname)
          endpointChannel.subscribe(captureEndpoint)
          try {
            await decrypt()
            assert.deepStrictEqual(endpoints, ['127.0.0.1'])
          } finally {
            endpointChannel.unsubscribe(captureEndpoint)
          }
        })
        return
      }

      it('uses each resolved custom hostname for concurrent promise and callback calls', async () => {
        const port = server.address().port
        const numeric = createClient({ endpoint: `http://127.0.0.1:${port}` })
        const named = createClient({ endpoint: `http://localhost:${port}` })

        const calls = Promise.resolve().then(() => Promise.all([
          callViaPromise(numeric, 'decrypt', decryptInput),
          callViaCallback(named, 'decrypt', decryptInput),
        ]))
        const [[promiseResult, callbackResult]] = await Promise.all([
          calls,
          expectKmsTrace('127.0.0.1', ['200'], () => calls),
          expectKmsTrace('localhost', ['200'], () => calls),
        ])
        assert.deepStrictEqual(Buffer.from(promiseResult.Plaintext), plaintext)
        assert.deepStrictEqual(Buffer.from(callbackResult.Plaintext), plaintext)
      })

      it('uses the same peer for the SDK span and both transport attempts on retry', async () => {
        const client = createClient({
          endpoint: `http://localhost:${server.address().port}`,
          maxAttempts: 2,
          maxRetries: 1,
        })
        failuresRemaining = 1

        const trace = expectKmsTrace('localhost', ['200', '500'])
        await Promise.all([trace, callViaPromise(client, 'decrypt', decryptInput)])
        assert.strictEqual(failuresRemaining, 0)
      })

      it('preserves the peer of an unrelated HTTP call in flight alongside KMS', async () => {
        const port = server.address().port
        const client = createClient({ endpoint: `http://localhost:${port}` })
        const gate = new EventEmitter()
        const kmsStarted = once(gate, 'kms-started')
        const releaseKms = once(gate, 'release-kms')
        beforeResponse = request => {
          if (request.url === '/unrelated') return kmsStarted
          gate.emit('kms-started')
          return releaseKms
        }

        try {
          const calls = Promise.resolve().then(() => Promise.all([
            callViaPromise(client, 'decrypt', decryptInput),
            httpRequest.get(`http://127.0.0.1:${port}/unrelated`).finally(() => gate.emit('release-kms')),
          ]))
          await Promise.all([
            calls,
            expectKmsTrace('localhost', ['200'], () => calls),
            agent.assertSomeTraces(traces => {
              const span = traces.flat().find(span => span.meta['http.url']?.endsWith('/unrelated'))
              assert.ok(span, 'missing unrelated HTTP span')
              assert.strictEqual(span.meta['peer.service'], isNamingSchemaV1 ? '127.0.0.1' : undefined)
            }, { operation: () => calls }),
          ])
        } finally {
          gate.emit('release-kms')
          beforeResponse = undefined
        }
      })

      if (supportsCachedMiddleware) {
        for (const [endpointConfig, hostname] of [
          [{ useFipsEndpoint: false, useDualstackEndpoint: false }, 'kms.us-east-1.amazonaws.com'],
          [{ useFipsEndpoint: true }, 'kms-fips.us-east-1.amazonaws.com'],
          [{ useDualstackEndpoint: true }, 'kms.us-east-1.api.aws'],
        ]) {
          it(`uses the SDK-resolved endpoint ${hostname} with cached middleware`, async () => {
            const client = createClient({
              ...endpointConfig,
              cacheMiddleware: true,
              requestHandler: {
                handle (request) {
                  assert.strictEqual(request.hostname, hostname)
                  return Promise.resolve({
                    response: { statusCode: 200, headers: responseHeaders, body: Buffer.from(responseBody) },
                  })
                },
              },
            })

            for (let i = 0; i < 2; i++) {
              await agent.assertFirstTraceSpan({
                name: kmsSpanName,
                resource: 'decrypt',
                meta: { 'peer.service': hostname },
              }, { operation: () => callViaPromise(client, 'decrypt', decryptInput) })
            }
          })
        }
      }
    })
  })
})

function expectKmsTrace (hostname, statuses, operation) {
  const remappedFrom = isNamingSchemaV1 && hostname === 'localhost' ? hostname : undefined
  const peerService = remappedFrom ? 'my-kms' : hostname
  return agent.assertSomeTraces(traces => {
    const trace = traces.find(trace => trace.some(span => {
      return span.name === httpSpanName && span.meta['out.host'] === hostname
    }))
    assert.ok(trace, `missing trace to ${hostname}`)
    const kmsSpans = trace.filter(span => span.meta.component === 'aws-sdk')
    assert.strictEqual(kmsSpans.length, 1)
    const [kmsSpan] = kmsSpans
    assert.strictEqual(kmsSpan.name, kmsSpanName)
    assert.strictEqual(kmsSpan.resource, 'decrypt')
    assert.strictEqual(kmsSpan.meta['aws.operation'], 'decrypt')
    assert.strictEqual(kmsSpan.meta['peer.service'], peerService)
    assert.strictEqual(kmsSpan.meta['_dd.peer.service.remapped_from'], remappedFrom)

    const transports = trace.filter(span => span.name === httpSpanName)
    const directTransport = transports.find(span => span.parent_id === kmsSpan.span_id)
    assert.ok(directTransport, 'missing a direct HTTP child of the KMS span')
    assert.deepStrictEqual(transports.map(span => span.meta['http.status_code']).sort(), statuses)
    for (const span of transports) {
      // AWS SDK v2 retries can run under the preceding HTTP attempt's context.
      assert.ok(span.parent_id === kmsSpan.span_id || span.parent_id === directTransport.span_id)
      assert.strictEqual(span.meta['peer.service'], peerService)
      assert.strictEqual(span.meta['_dd.peer.service.remapped_from'], remappedFrom)
    }
  }, { operation })
}
