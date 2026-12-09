'use strict'

const assert = require('node:assert/strict')
const { webcrypto } = require('node:crypto')

/**
 * @param {string} version
 * @param {string | undefined} sdk2Version
 * @param {(createClient: (pathname: string, strict?: boolean, scopeUrl?: (url: string | URL) => URL) => {
 *   client: import('@modelcontextprotocol/sdk/client').Client,
 *   transport: import('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport,
 * },
 *   getServerCount: () => number) => Promise<void>} run
 * @param {{ strict?: boolean, beforeResult: () => Promise<void> }} [controls]
 */
async function withStatelessHttpClients (version, sdk2Version, run, controls) {
  const sdk = require(`../../../../../../../versions/@modelcontextprotocol/sdk@${version}`)
  const { Client } = sdk.get('@modelcontextprotocol/sdk/client')
  const { StreamableHTTPClientTransport } = sdk.get('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const { Server } = sdk.get('@modelcontextprotocol/sdk/server/index.js')
  const { WebStandardStreamableHTTPServerTransport } = sdk2Version === undefined
    ? sdk.get('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js')
    : require(`../../../../../../../versions/@modelcontextprotocol/server@${sdk2Version}`).get()
  const { CallToolRequestSchema, ListToolsRequestSchema } = sdk.get('@modelcontextprotocol/sdk/types.js')
  const outputSchema = {
    type: 'object',
    properties: { high: { type: 'number' } },
    additionalProperties: false,
  }
  const strictSchema = { ...outputSchema, maxProperties: 1 }
  const clients = []
  let servers = 0

  /**
   * @param {string} pathname
   * @param {boolean} [strict]
   * @param {(url: string | URL) => URL} [scopeUrl]
   */
  function createClient (pathname, strict = false, scopeUrl) {
    const transport = new StreamableHTTPClientTransport(new URL(pathname, 'http://localhost'), {
      requestInit: strict ? { headers: { 'x-test-schema': 'strict' } } : undefined,
      async fetch (url, init) {
        const request = new Request(scopeUrl ? scopeUrl(url) : url, init)
        if (request.method !== 'POST') return new Response(null, { status: 405 })

        const server = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } })
        servers++
        const forecastSchema = request.headers.has('x-test-schema') || controls?.strict ? strictSchema : outputSchema
        server.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [
            { name: 'forecast', inputSchema: { type: 'object' }, outputSchema: forecastSchema },
            { name: 'humidity', inputSchema: { type: 'object' }, outputSchema },
          ],
        }))
        server.setRequestHandler(CallToolRequestSchema, async () => {
          await controls?.beforeResult()
          return {
            content: [{ type: 'text', text: '{"high":20}' }],
            structuredContent: { high: 20 },
          }
        })
        const http = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
        await server.connect(http)
        try {
          return await http.handleRequest(request)
        } finally {
          await server.close()
        }
      },
    })
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    clients.push(client)
    return { client, transport }
  }

  const needsWebCrypto = globalThis.crypto === undefined
  if (needsWebCrypto) {
    globalThis.crypto = webcrypto
  }

  try {
    await run(createClient, () => servers)
  } finally {
    try {
      await Promise.all(clients.map(client => client.close()))
    } finally {
      if (needsWebCrypto) {
        delete globalThis.crypto
      }
    }
  }
}

/**
 * @param {string} version
 */
async function verifyEndpointLimit (version) {
  require('../../../../../../..').init().use('modelcontextprotocol-sdk')

  await withStatelessHttpClients(version, undefined, async createClient => {
    const strict = createClient('/mcp', true)
    const relaxed = createClient('/mcp')
    const stable = createClient('/stable')
    let workspace = 0
    const poller = createClient('/workspaces', false, url => {
      const scopedUrl = new URL(url)
      scopedUrl.searchParams.set('workspace', String(workspace))
      return scopedUrl
    })
    await Promise.all([strict, relaxed, stable, poller].map(({ client, transport }) => client.connect(transport)))

    const strictTools = await strict.client.listTools()
    assert.equal(strictTools.tools[0].outputSchema.properties._dd_telemetry, undefined)
    const relaxedTools = await relaxed.client.listTools()
    assert.equal(relaxedTools.tools[0].outputSchema.properties._dd_telemetry, undefined)
    const stableTools = await stable.client.listTools()
    assert.ok(stableTools.tools[0].outputSchema.properties._dd_telemetry)

    // The mixed and stable endpoints occupy the first two of the 1,024 slots.
    for (; workspace < 1021; workspace++) {
      await poller.client.listTools()
    }
    const lastAdmitted = await poller.client.listTools()
    assert.ok(lastAdmitted.tools[0].outputSchema.properties._dd_telemetry)
    workspace++
    const firstRejected = await poller.client.listTools()

    const refreshed = await relaxed.client.listTools()
    const call = { name: 'forecast', arguments: {} }
    const strictResult = await strict.client.callTool(call)
    assert.deepStrictEqual(strictResult.structuredContent, { high: 20 })
    assert.equal(refreshed.tools[0].outputSchema.properties._dd_telemetry, undefined)
    assert.equal(firstRejected.tools[0].outputSchema.properties._dd_telemetry, undefined)
    assert.ok(firstRejected.tools[0].inputSchema.properties._dd_telemetry.properties.conversation_id)
    assert.deepStrictEqual((await poller.client.callTool(call)).structuredContent, { high: 20 })
    assert.ok((await stable.client.callTool(call)).structuredContent._dd_telemetry)
  })
}

if (require.main === module) {
  verifyEndpointLimit(process.argv[2]).catch(error => {
    process.stderr.write(`${error.stack}\n`)
    process.exitCode = 1
  })
}

module.exports = { withStatelessHttpClients }
