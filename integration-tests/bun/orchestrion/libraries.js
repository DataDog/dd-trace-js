'use strict'

const tracer = require('dd-trace').init({ startupLogs: false, flushInterval: 10 })

const assert = require('node:assert/strict')
const net = require('node:net')
const { once } = require('node:events')
const { join } = require('node:path')

const startOpenAIServer = require('./openai-server')

const fixture = process.env.FIXTURE

tracer.trace('bun.orchestrion.fixture', async () => {
  switch (fixture) {
    case 'graphql': {
      const { buildSchema, graphql } = require('graphql')
      const schema = buildSchema('type Query { hello: String }')
      const result = await graphql({ schema, source: '{ hello }', rootValue: { hello: () => 'world' } })
      assert.strictEqual(result.data.hello, 'world')
      break
    }
    case 'graphql-esm': {
      // Bun resolves the bare specifier to the CommonJS build. The ESM build loads through an
      // import-in-the-middle facade around the rewritten original.
      // eslint-disable-next-line n/no-missing-import -- Installed in the sandbox.
      const { buildSchema, graphql } = await import('graphql/index.mjs')
      const schema = buildSchema('type Query { hello: String }')
      const result = await graphql({ schema, source: '{ hello }', rootValue: { hello: () => 'world' } })
      assert.strictEqual(result.data.hello, 'world')
      break
    }
    case 'trpc': {
      // tRPC >=11.4 ships `.cjs` chunks that only export through `Object.defineProperty(exports, ...)`.
      assert.match(require.resolve('@trpc/server'), /\.cjs$/)
      const { initTRPC } = require('@trpc/server')
      const t = initTRPC.create()
      const router = t.router({ hello: t.procedure.query(() => 'world') })
      assert.strictEqual(await router.createCaller({}).hello(), 'world')
      break
    }
    case 'ai':
    case 'langchain':
      await chat(fixture)
      break
    case 'postgres-cjs':
    case 'postgres-esm':
      await query(fixture === 'postgres-esm')
      break
    default:
      throw new Error(`Unknown fixture: ${fixture}`)
  }
}).then(() => {
  // Let the regular exporter flush; do not force an exit before it can drain.
  // eslint-disable-next-line no-console
  console.log('ok')
})

/**
 * @param {string} library
 */
async function chat (library) {
  const { baseURL, server } = await startOpenAIServer()
  try {
    if (library === 'ai') {
      const { createOpenAI } = require('@ai-sdk/openai')
      const { generateText } = require('ai')
      const openai = createOpenAI({ baseURL, apiKey: 'test' })
      const result = await generateText({ model: openai.chat('gpt-4o-mini'), prompt: 'Hello' })
      assert.strictEqual(result.text, 'Hello')
    } else {
      const { ChatOpenAI } = require('@langchain/openai')
      const chatModels = require.resolve('@langchain/core/language_models/chat_models')
      assert.ok(chatModels.endsWith('.cjs') && require.cache[chatModels], 'Expected LangChain to load its .cjs build')
      const model = new ChatOpenAI({ model: 'gpt-4o-mini', apiKey: 'test', configuration: { baseURL } })
      const result = await model.invoke('Hello')
      assert.strictEqual(result.content, 'Hello')
    }
  } finally {
    server.close()
  }
}

/**
 * @param {boolean} esm
 */
async function query (esm) {
  // Bun selects the ESM build through the bare specifier's `bun` export condition.
  assert.match(require.resolve('postgres').replaceAll('\\', '/'), /\/postgres\/src\/index\.js$/)
  const postgres = esm
    ? (await import('postgres')).default // eslint-disable-line n/no-missing-import -- Installed in the sandbox.
    : require(join(__dirname, '..', 'node_modules', 'postgres', 'cjs', 'src', 'index.js'))

  // A closed local port runs the full query lifecycle without a Postgres server.
  const server = net.createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
  const closed = once(server, 'close')
  server.close()
  await closed

  const sql = postgres({ host: '127.0.0.1', port, connect_timeout: 1, max_lifetime: 1 })
  try {
    await assert.rejects(async () => sql`select 1`, { code: 'ECONNREFUSED' })
  } finally {
    await sql.end({ timeout: 0 })
  }
}
