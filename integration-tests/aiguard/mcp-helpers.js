'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const express = require('express')
const { after, before, beforeEach } = require('mocha')

const { FakeAgent, sandboxCwd, spawnProc, stopProc, useSandbox } = require('../helpers')
const startApiMock = require('./api-mock')
const { executeRequest } = require('./util')

// Every value that AI Guard must never receive contains this marker. mcp-app.js uses the same value.
const SECRET = 'SECRET-VALUE'
// The program name of the stdio server, the Node.js executable, as AI Guard sends it: lowercase and
// without a .exe or .cmd suffix, so that node.exe on Windows is sent as node.
const STDIO_PROGRAM = path.basename(process.execPath).toLowerCase().replace(/\.(exe|cmd)$/, '')
// The URLs of the remote servers of mcp-app.js, without their query and fragment.
const LOCAL_URLS = {
  sse: /^http:\/\/127\.0\.0\.1:\d+\/sse$/,
  streamable_http: /^http:\/\/127\.0\.0\.1:\d+\/mcp\/server$/,
}

const CALL_PREFIX = 'CALL '

/**
 * Returns the JSON after "CALL " in the text of a user message, or an empty object.
 *
 * @param {unknown} content
 */
function getCallArguments (content) {
  return typeof content === 'string' && content.startsWith(CALL_PREFIX) ? content.slice(CALL_PREFIX.length) : '{}'
}

/**
 * A model that calls each tool of the request with the JSON after "CALL " in the last user message,
 * and answers "done" once it gets the tool results. It serves chat completions and the Responses API.
 * A streamed request gets the same output in one chunk.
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
      const args = getCallArguments(messages.findLast(entry => entry.role === 'user')?.content)
      message = {
        role: 'assistant',
        content: null,
        tool_calls: tools.map((tool, index) => ({
          id: `call_mcp_${index + 1}`,
          type: 'function',
          function: { name: tool.function.name, arguments: args },
        })),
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
  app.post('/v1/responses', (req, res) => {
    const { input, tools = [], model, stream } = req.body
    const items = typeof input === 'string' ? [{ role: 'user', content: input }] : input
    let output
    if (items.some(item => item.type === 'function_call_output') || tools.length === 0) {
      output = [{
        id: 'msg_mcp',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }],
      }]
    } else {
      const args = getCallArguments(items.findLast(item => item.role === 'user')?.content)
      output = tools.map((tool, index) => ({
        id: `fc_mcp_${index + 1}`,
        type: 'function_call',
        status: 'completed',
        call_id: `call_mcp_${index + 1}`,
        name: tool.name,
        arguments: args,
      }))
    }
    const response = {
      id: 'resp_mcp',
      object: 'response',
      created_at: 0,
      status: 'completed',
      model,
      output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }

    if (stream) {
      const created = { ...response, status: 'in_progress', output: [], usage: null }
      res.setHeader('content-type', 'text/event-stream')
      res.end([
        ['response.created', { type: 'response.created', response: created, sequence_number: 0 }],
        ['response.completed', { type: 'response.completed', response, sequence_number: 1 }],
      ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
      return
    }

    res.json(response)
  })
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/**
 * Sets up the sandbox, the AI Guard and model mocks, and one fake agent for all the tests. The harness
 * starts aiguard/mcp-app.js and reads the evaluate requests that the app sent.
 *
 * @param {string[]} dependencies The packages of the sandbox.
 */
function useMcpApp (dependencies) {
  let api
  let modelApi
  let proc

  const harness = {
    cwd: '',
    sideEffectFile: '',
    url: '',
    /** @type {FakeAgent|undefined} */
    agent: undefined,

    /**
     * @param {Record<string, string>} [overrides]
     */
    env (overrides) {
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
        // The environment replaces the one of the test process, and the CI sets this flag to run the tracer
        // on a runtime it does not support yet.
        ...(process.env.DD_INJECT_FORCE && { DD_INJECT_FORCE: process.env.DD_INJECT_FORCE }),
        ...overrides,
      }
    },

    /**
     * Starts one app for the tests of a describe block. Each test starts from no side effects and no
     * evaluate requests, and the app keeps its MCP clients between tests.
     *
     * @param {Record<string, string>} [overrides] The environment of the app.
     */
    async startApp (overrides) {
      proc = await spawnProc(path.join(harness.cwd, 'aiguard/mcp-app.js'), {
        cwd: harness.cwd,
        env: harness.env(overrides),
      })
      harness.url = proc.url
    },

    async stopApp () {
      await stopProc(proc)
      proc = undefined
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

    assertNoSecrets () {
      const sent = JSON.stringify(api.requests)
      assert.ok(!sent.includes(SECRET), 'an evaluate request contains a secret')
      assert.ok(!sent.includes('handshake'), 'an evaluate request contains the initialize handshake name')
      assert.ok(!sent.includes('app-client'), 'an evaluate request contains the client name')
    },
  }

  useSandbox(dependencies)

  before(async () => {
    harness.cwd = sandboxCwd()
    harness.sideEffectFile = path.join(harness.cwd, 'mcp-side-effects.txt')
    api = await startApiMock()
    modelApi = await startModelMock()
    harness.agent = await new FakeAgent().start()
  })

  after(async () => {
    api.close()
    modelApi.close()
    await harness.agent?.stop()
  })

  beforeEach(async () => {
    api.requests.length = 0
    // The stdio server appends to the file, and recreates it.
    fs.rmSync(harness.sideEffectFile, { force: true })
    if (proc) await harness.get('/mcp/reset')
  })

  return harness
}

/**
 * Returns the server entry that a tool call of the mcp-app.js server of a transport kind must send. A
 * request with one server gives it the ID mcp_1.
 *
 * @param {string} transport
 * @param {{ url?: string }} sent The sent entry. It gives the local port of a remote server.
 */
function expectedServer (transport, sent) {
  // Only the program name of the stdio server is sent, and its arguments are not a package, so none
  // is sent.
  const server = transport === 'stdio'
    ? { id: 'mcp_1', managed_by: 'client', transport, command: STDIO_PROGRAM }
    : { id: 'mcp_1', managed_by: 'client', transport, url: sent.url }
  if (transport !== 'stdio') assert.match(String(sent.url), LOCAL_URLS[transport])
  return { ...server, tools: { write_file: 'write_file' } }
}

module.exports = {
  LOCAL_URLS,
  SECRET,
  expectedServer,
  startModelMock,
  useMcpApp,
}
