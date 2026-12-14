'use strict'

require('../../').init() // dd-trace

const assert = require('node:assert/strict')
const dc = require('node:diagnostics_channel')
const http = require('node:http')

const { ListQueuesCommand, SQSClient } = require('@aws-sdk/client-sqs')

const requests = []
dc.channel('apm:aws:request:start:sqs').subscribe((ctx) => requests.push(ctx))

const server = http.createServer((req, res) => {
  req.resume()
  res.setHeader('content-type', 'application/x-amz-json-1.0')
  res.end('{}')
})

server.listen(0, '127.0.0.1', async () => {
  try {
    // Constructing a client fails when the bundle holds two copies of `@smithy/core/client`.
    const client = new SQSClient({
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${server.address().port}`,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    })
    await client.send(new ListQueuesCommand({}))

    // The hooked client file must be the copy the rest of the bundle uses, otherwise nothing is published.
    assert.equal(requests.length, 1, 'the bundled aws-sdk v3 client is not instrumented')
    assert.match(requests[0].operation, /^listQueues/) // esbuild may rename the class, e.g. ListQueuesCommand2
  } catch (err) {
    console.error(err) // eslint-disable-line no-console
    process.exitCode = 1
  } finally {
    // Keep-alive connections would hold `server.close()` open on Node 18.
    process.exit()
  }
})
