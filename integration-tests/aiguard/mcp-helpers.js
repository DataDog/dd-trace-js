'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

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
 * Sets up the sandbox, the AI Guard mock, and a fake agent for each test. The harness
 * starts aiguard/mcp-app.js and reads the evaluate requests that the app sent.
 *
 * @param {string[]} dependencies The packages of the sandbox.
 */
function useMcpApp (dependencies) {
  let api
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
  })

  after(() => {
    api.close()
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
  useMcpApp,
}
