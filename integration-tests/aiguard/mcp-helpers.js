'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const express = require('express')
const { after, afterEach, before, beforeEach } = require('mocha')

const { FakeAgent, sandboxCwd, spawnProc, stopProc, useSandbox } = require('../helpers')
const startApiMock = require('./api-mock')
const { executeRequest } = require('./util')

// Every value that AI Guard must never receive contains this marker. mcp-app.js uses the same value.
const SECRET = 'SECRET-VALUE'
const LOCAL_ID = /^dd_mcp_[0-9a-f]{32}$/
// The URLs of the remote servers of mcp-app.js, without their query and fragment.
const LOCAL_URLS = {
  sse: /^http:\/\/127\.0\.0\.1:\d+\/sse$/,
  streamable_http: /^http:\/\/127\.0\.0\.1:\d+\/mcp\/server$/,
}

/**
 * A chat completions model that calls the first tool with the JSON after "CALL " in the last
 * user message, and answers "done" once it gets the tool result. A streamed request gets the same
 * message in one chunk.
 *
 * @returns {Promise<import('node:http').Server>}
 */
function startModelMock () {
  const app = express()
  app.use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    const { messages = [], tools = [], model, stream } = req.body
    const base = { id: 'chatcmpl-mcp', created: 0, model }
    let message
    let finishReason
    if (messages.at(-1)?.role === 'tool' || tools.length === 0) {
      message = { role: 'assistant', content: 'done' }
      finishReason = 'stop'
    } else {
      const user = messages.findLast(message => message.role === 'user')
      const content = typeof user?.content === 'string' ? user.content : ''
      const args = content.startsWith('CALL ') ? content.slice(5) : '{}'
      message = {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_mcp_1',
          type: 'function',
          function: { name: tools[0].function.name, arguments: args },
        }],
      }
      finishReason = 'tool_calls'
    }

    if (stream) {
      const delta = message.tool_calls
        ? { ...message, tool_calls: message.tool_calls.map((toolCall, index) => ({ index, ...toolCall })) }
        : message
      const chunk = {
        ...base,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }
      res.setHeader('content-type', 'text/event-stream')
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      return
    }

    res.json({
      ...base,
      object: 'chat.completion',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      choices: [{ index: 0, message, finish_reason: finishReason }],
    })
  })
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/**
 * Sets up the sandbox, the AI Guard and model mocks, and a fake agent for each test. The harness
 * starts aiguard/mcp-app.js and reads the evaluate requests that the app sent.
 *
 * @param {string[]} dependencies The packages of the sandbox.
 */
function useMcpApp (dependencies) {
  let api
  let modelApi
  let proc
  let run = 0

  const harness = {
    /** @type {Record<string, string>} */
    envOverrides: {},
    cwd: '',
    sideEffectFile: '',
    url: '',
    /** @type {FakeAgent|undefined} */
    agent: undefined,

    env () {
      return {
        DD_SERVICE: 'ai_guard_mcp_test',
        DD_ENV: 'test',
        DD_TRACE_AGENT_PORT: String(harness.agent?.port),
        DD_AI_GUARD_ENABLED: 'true',
        DD_AI_GUARD_BLOCK: 'true',
        DD_AI_GUARD_ENDPOINT: `http://localhost:${api.address().port}`,
        DD_API_KEY: 'DD_API_KEY',
        DD_APP_KEY: 'DD_APP_KEY',
        OPENAI_BASE_URL: `http://127.0.0.1:${modelApi.address().port}/v1`,
        MCP_SIDE_EFFECT_FILE: harness.sideEffectFile,
        ...harness.envOverrides,
      }
    },

    startApp () {
      return spawnProc(path.join(harness.cwd, 'aiguard/mcp-app.js'), { cwd: harness.cwd, env: harness.env() })
        .then(started => {
          proc = started
          harness.url = started.url
        })
    },

    /**
     * @param {string} route
     */
    get (route) {
      return executeRequest(`${harness.url}${route}`)
    },

    async state () {
      return (await harness.get('/mcp/state')).body
    },

    /**
     * Returns the tool side effects of the servers of a transport kind.
     *
     * @param {string} transport
     */
    async effects (transport) {
      const { inProcess, stdio } = await harness.state()
      return transport === 'stdio' ? stdio : inProcess
    },

    requests () {
      return api.requests
    },

    attributes () {
      return api.requests.map(request => request.data.attributes)
    },

    mcpEvaluations () {
      return harness.attributes().filter(evaluation => evaluation.mcp_servers)
    },

    directCalls () {
      return harness.attributes().filter(evaluation => evaluation.messages.some(message => {
        return message.tool_calls?.some(toolCall => LOCAL_ID.test(toolCall.id))
      }))
    },

    assertNoSecrets () {
      const sent = JSON.stringify(api.requests)
      assert.ok(!sent.includes(SECRET), 'an evaluate request contains a secret')
      assert.ok(!sent.includes('handshake'), 'an evaluate request contains the initialize handshake name')
      assert.ok(!sent.includes('app-client'), 'an evaluate request contains the client name')
    },

    /**
     * Asserts one direct callTool evaluation and returns its server entry.
     *
     * @param {object} evaluation
     * @param {string} text
     */
    assertDirectCall (evaluation, text) {
      const [message] = evaluation.messages
      const toolCall = message.tool_calls[0]
      assert.strictEqual(evaluation.messages.length, 1)
      assert.match(toolCall.id, LOCAL_ID)
      assert.deepStrictEqual(message, {
        role: 'assistant',
        tool_calls: [{
          id: toolCall.id,
          function: { name: 'write_file', arguments: JSON.stringify({ text }) },
          mcp: { server_id: evaluation.mcp_servers[0].id },
        }],
      })
      assert.strictEqual(evaluation.mcp_servers.length, 1)
      return evaluation.mcp_servers[0]
    },
  }

  useSandbox(dependencies)

  before(async () => {
    harness.cwd = sandboxCwd()
    api = await startApiMock()
    modelApi = await startModelMock()
  })

  after(() => {
    api.close()
    modelApi.close()
  })

  beforeEach(async () => {
    api.requests.length = 0
    harness.sideEffectFile = path.join(harness.cwd, `mcp-side-effects-${++run}.txt`)
    harness.agent = await new FakeAgent().start()
  })

  afterEach(async () => {
    await stopProc(proc)
    proc = undefined
    await harness.agent?.stop()
  })

  return harness
}

/**
 * Returns the server entry that a call of the mcp-app.js server of a transport kind must send. A
 * request with one server gives it the ID mcp_1.
 *
 * @param {string} transport
 * @param {{ url?: string }} sent The sent entry. It gives the local port of a remote server.
 */
function expectedServer (transport, sent) {
  // The stdio server runs with the Node.js executable. Only its program name is sent, and the
  // arguments are not a package, so none is sent.
  const server = transport === 'stdio'
    ? { id: 'mcp_1', managed_by: 'client', transport, command: path.basename(process.execPath) }
    : { id: 'mcp_1', managed_by: 'client', transport, url: sent.url }
  if (transport !== 'stdio') assert.match(String(sent.url), LOCAL_URLS[transport])
  return { ...server, tools: { write_file: 'write_file' } }
}

module.exports = {
  LOCAL_ID,
  LOCAL_URLS,
  SECRET,
  expectedServer,
  startModelMock,
  useMcpApp,
}
