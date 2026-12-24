import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'

import tracer from 'dd-trace/bun/init'
import { ListBucketsCommand, S3Client } from '@aws-sdk/client-s3'
import { RunnableSequence } from '@langchain/core/runnables'
import express from 'express'
import { buildSchema, graphqlSync } from 'graphql/index.mjs'
import { Hono } from 'hono'

let routes = 0
channel('apm:hono:request:route').subscribe(() => { routes++ })
const hono = new Hono()
hono.get('/ok', context => context.text('ok'))
const response = await hono.request('/ok', {}, { incoming: {} })
assert.strictEqual(await response.text(), 'ok')
assert.strictEqual(routes, 1)

const schema = buildSchema('type Query { hello: String }')
const client = new S3Client({ region: 'us-east-1' })
// Exercise the real command and client without signing or sending a network request.
client.middlewareStack.add(() => async () => ({
  output: { $metadata: { httpStatusCode: 200 }, Buckets: [] },
}), { step: 'initialize', priority: 'high' })
const sequence = RunnableSequence.from([value => value + 1, value => value * 2])
const app = express()
app.get('/hello/:id', async (req, res) => {
  await client.send(new ListBucketsCommand({}))
  assert.strictEqual(await sequence.invoke(1), 4)
  const result = graphqlSync({ schema, source: '{ hello }', rootValue: { hello: 'world' } })
  assert.strictEqual(result.data.hello, 'world')
  res.send(`${req.params.id}:${tracer.scope().active()?.context().toTraceId()}`)
})

const server = app.listen(0, '127.0.0.1', async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/hello/42`)
    assert.match(await response.text(), /^42:[1-9]\d*$/)
  } finally {
    server.close()
  }
})
