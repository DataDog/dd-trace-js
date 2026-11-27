'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const path = require('node:path')
const { promisify } = require('node:util')

const { describe, it } = require('mocha')

const { storage } = require('../../../datadog-core')
const {
  RequestServers,
  activeTrace,
  consumeMark,
  createClientServer,
  linkMcpTools,
  recordListedTools,
} = require('../../src/aiguard/mcp')

/** @typedef {import('../../src/aiguard/mcp').ClientServer} ClientServer */
/** @typedef {import('../../src/aiguard/mcp').TransportInfo} TransportInfo */

const exec = promisify(execFile)
const legacyStorage = storage('legacy')

/**
 * Creates a span double whose context belongs to the given local trace.
 *
 * @param {{ started: object[] }} trace
 */
function fakeSpan (trace) {
  const span = { context: () => ({ _trace: trace }) }
  trace.started.push(span)
  return span
}

/**
 * Creates a local trace whose root is an outer operation, and a model request span inside it.
 */
function outerTrace () {
  const trace = { started: /** @type {object[]} */ ([]) }
  const root = fakeSpan(trace)
  const requestSpan = fakeSpan(trace)
  return { trace, root, requestSpan, interceptCtx: { tracingContext: { currentStore: { span: requestSpan } } } }
}

/**
 * @param {{ type?: string, function?: object }} tool
 */
function chatFunction (tool) {
  return tool.type === 'function' ? tool.function : undefined
}

/**
 * Selects every tool call, as a filter for tests that do not check the filter.
 */
function anyToolCall () {
  return true
}

/**
 * Links the request tools and fails the test when no tool links.
 *
 * @param {Parameters<typeof linkMcpTools>} args
 */
function mustLink (...args) {
  const link = linkMcpTools(...args)
  assert.ok(link)
  return link
}

/**
 * Runs the callback that an evaluation which allows the outputs runs.
 *
 * @param {import('../../src/aiguard/mcp').McpToolLink} link
 * @param {Array<object>} outputs
 */
function allow (link, outputs) {
  const evaluation = link.evaluation(outputs, outputs)
  assert.ok(evaluation?.onAllowed)
  evaluation.onAllowed()
}

describe('AI Guard MCP helpers', () => {
  describe('URL of a remote server', () => {
    for (const [url, expected] of [
      // The cross-tracer vectors of the RFC.
      ['http://2130706433/mcp', 'http://127.0.0.1/mcp'],
      ['http://127.0.0.1:8080/mcp', 'http://127.0.0.1:8080/mcp'],
      ['http://[0:0::1]:9000/mcp', 'http://[::1]:9000/mcp'],
      ['http://%65xample.com/mcp', 'http://example.com/mcp'],
      ['http://my_server.example/mcp', 'http://my_server.example/mcp'],
      ['http://bücher.example/mcp', undefined],
      ['https://u:p@mcp.example.com/mcp?token=t#f', 'https://mcp.example.com/mcp'],
      // The path stays, with the dot segments resolved and the WHATWG path percent-encoding.
      ['https://mcp.example.com/mcp', 'https://mcp.example.com/mcp'],
      ['HTTPS://MCP.Example.COM:443/Mcp/', 'https://mcp.example.com/Mcp/'],
      ['http://mcp.example.com:80/sse', 'http://mcp.example.com/sse'],
      ['http://mcp.example.com:8080/sse', 'http://mcp.example.com:8080/sse'],
      ['https://mcp.example.com/api/./v1/../mcp', 'https://mcp.example.com/api/mcp'],
      ['https://mcp.example.com/a b/ü', 'https://mcp.example.com/a%20b/%C3%BC'],
      ['https://mcp.example.com/mcp;params?q=1', 'https://mcp.example.com/mcp;params'],
      ['https://mcp.example.com', 'https://mcp.example.com/'],
      ['https://mcp.example.com?token=t', 'https://mcp.example.com/'],
      // A backslash in the path reads as a slash.
      ['https://mcp.example.com/api\\mcp', 'https://mcp.example.com/api/mcp'],
      // A backslash in the authority: WHATWG ends the authority there, and RFC 3986 clients do not.
      ['http://evil.example\\@mcp.example.com/mcp', undefined],
      ['http://mcp.example.com\\mcp', undefined],
      ['http:\\\\mcp.example.com/mcp', undefined],
      ['http:/\\mcp.example.com/mcp', undefined],
      // The checks read the URL after the WHATWG preprocessing: no leading or trailing C0 control or
      // space characters, and no ASCII tab or newline.
      ['\x01http://evil.com\\@good.com/', undefined],
      [' \x00http://evil.com\\@good.com/ ', undefined],
      ['ht\ttp://evil.com\\@good.com/', undefined],
      ['h\nttp://evil.com\\@good.com/', undefined],
      ['http://evil.com\r\\@good.com/', undefined],
      ['\x01 http://mcp.example.com/mcp \x1f', 'http://mcp.example.com/mcp'],
      ['ht\ttp://mcp.exa\nmple.com/m\rcp', 'http://mcp.example.com/mcp'],
      ['foo://h/a\tb', 'foo://h/ab'],
      ['https://mcp.example.com:notaport/mcp', undefined],
      ['/relative/path', undefined],
      ['not a url', undefined],
      ['', undefined],
      ['ws://MCP.Example.com:80/ws?token=abc', 'ws://mcp.example.com/ws'],
      ['ws://mcp.example.com:8080/ws', 'ws://mcp.example.com:8080/ws'],
      ['wss://user:secret@mcp.example.com:443/ws', 'wss://mcp.example.com/ws'],
      ['wss://mcp.example.com:8443/ws', 'wss://mcp.example.com:8443/ws'],
      // A default port of another scheme is not dropped.
      ['http://mcp.example.com:443/mcp', 'http://mcp.example.com:443/mcp'],
      // Other schemes keep their port and the path as written, and their host is lowercased too.
      ['custom://User@MCP.Example.com:7000/Path', 'custom://mcp.example.com:7000/Path'],
      ['custom://mcp.example.com', 'custom://mcp.example.com'],
      ['foo://Host.Example/Path/../x', 'foo://host.example/Path/../x'],
      ['foo://h/a b', 'foo://h/a b'],
      ['foo://h/a%2Fb/./c?token=t#f', 'foo://h/a%2Fb/./c'],
      ['foo://h#f/x', 'foo://h'],
      ['custom://bücher.example/mcp', undefined],
      ['custom://xn--bcher-kva.example/mcp', undefined],
      ['file:///tmp/server.sock', undefined],
      // Each number form of an IPv4 address becomes a dotted quad.
      ['http://0x7f.1/mcp', 'http://127.0.0.1/mcp'],
      ['http://127.1/mcp', 'http://127.0.0.1/mcp'],
      ['http://0177.0.0.1/mcp', 'http://127.0.0.1/mcp'],
      // An IPv4 address that is not valid, or a host character that the parser rejects, gives no URL.
      ['http://256.256.256.256/mcp', undefined],
      ['http://1.2.3.4.5/mcp', undefined],
      ['http://mcp example.com/mcp', undefined],
      ['http://mcp<example.com/mcp', undefined],
      ['http://[::1/mcp', undefined],
      // An IPv6 address gets the compressed form with lowercase hex.
      ['http://[2001:DB8:0:0:0:0:0:1]/mcp', 'http://[2001:db8::1]/mcp'],
      // A host with an IDN label gets no URL, also in Unicode or percent-encoded form.
      ['http://xn--bcher-kva.example/mcp', undefined],
      ['http://MCP.XN--BCHER-KVA.example/mcp', undefined],
      ['http://b%C3%BCcher.example/mcp', undefined],
      ['http://mcp.example.xn--p1ai/mcp', undefined],
      // Only a label that starts with xn-- is an IDN label.
      ['http://axn--b.example/mcp', 'http://axn--b.example/mcp'],
      // The WHATWG domain mapping gives ASCII for these hosts.
      ['http://MCP.EXAMPLE.COM./mcp', 'http://mcp.example.com./mcp'],
      ['http://ｍｃｐ.example.com/mcp', 'http://mcp.example.com/mcp'],
    ]) {
      it(`keeps ${expected} of ${JSON.stringify(url)}`, () => {
        const server = createClientServer({ type: 'streamable_http', url })

        if (expected === undefined) {
          assert.strictEqual(server, undefined)
        } else {
          assert.deepStrictEqual(server, { managed_by: 'client', transport: 'streamable_http', url: expected })
        }
      })
    }

    it('uses the parsed path of a URL object with another scheme, because the written path is gone', () => {
      const server = createClientServer({ type: 'sse', url: new URL('foo://Host.Example/Path/../x') })

      assert.strictEqual(server?.url, 'foo://host.example/x')
    })

    it('reads the URL object that the SDK keeps', () => {
      const server = createClientServer({ type: 'sse', url: new URL('https://user:secret@MCP.example.com/sse?t=1#f') })

      assert.strictEqual(server?.url, 'https://mcp.example.com/sse')
    })

    it('reads a URL object that WHATWG already parsed, so its authority has no backslash', () => {
      // The parser already ended the authority at the backslash, so the URL object has the WHATWG host.
      const url = new URL('http://evil.example\\@mcp.example.com/mcp')

      assert.strictEqual(createClientServer({ type: 'sse', url })?.url, 'http://evil.example/@mcp.example.com/mcp')
    })

    it('reads no URL from a URL object with a Unicode host, and uses the name', () => {
      const url = new URL('http://bücher.example/mcp')

      assert.strictEqual(createClientServer({ type: 'streamable_http', url }), undefined)
      assert.deepStrictEqual(createClientServer({ type: 'streamable_http', url }, 'atlassian'), {
        managed_by: 'client',
        name: 'atlassian',
        transport: 'streamable_http',
      })
      // A stdio transport uses its command, and never a URL.
      const stdio = /** @type {TransportInfo} */ ({ type: 'stdio', command: 'uvx', args: ['mcp-example'], url })
      assert.deepStrictEqual(createClientServer(stdio), {
        managed_by: 'client',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-example'],
      })
    })

    it('reports a WebSocket server as an unknown transport with its URL', () => {
      const server = createClientServer({ type: 'websocket', url: 'wss://mcp.example.com/ws?token=abc' })

      assert.deepStrictEqual(server, { managed_by: 'client', transport: 'unknown', url: 'wss://mcp.example.com/ws' })
    })

    it('keeps the URL, the command and the name of a server together', () => {
      const byUrl = createClientServer({ type: 'streamable_http', url: 'https://mcp.example.com/mcp' }, 'atlassian')
      const byCommand = createClientServer({ type: 'stdio', command: 'uvx', args: ['mcp-example'] }, 'atlassian')

      assert.deepStrictEqual(byUrl, {
        managed_by: 'client',
        name: 'atlassian',
        transport: 'streamable_http',
        url: 'https://mcp.example.com/mcp',
      })
      assert.deepStrictEqual(byCommand, {
        managed_by: 'client',
        name: 'atlassian',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-example'],
      })
    })
  })

  describe('stdio command and arguments', () => {
    for (const [command, args, program, expected] of /** @type {Array<[string, unknown, string, string[]]>} */ ([
      // The example of the RFC.
      ['/Users/alice/.nvm/versions/node/v22.1.0/bin/npx', ['-y', '@acme/docs'], 'npx', ['@acme/docs']],
      ['npx', ['-y', '@scope/pkg@1.2.3', '--api-key', 'secret'], 'npx', ['@scope/pkg@1.2.3']],
      ['npx', ['--yes', '-q', 'mcp-server-fetch'], 'npx', ['mcp-server-fetch']],
      ['/usr/local/bin/NPX.CMD', ['--quiet', 'pkg'], 'NPX.CMD', ['pkg']],
      ['C:\\Program Files\\nodejs\\npx.cmd', ['-y', 'pkg'], 'npx.cmd', ['pkg']],
      ['bunx', ['pkg@latest'], 'bunx', ['pkg@latest']],
      ['pnpx', ['@modelcontextprotocol/server-everything'], 'pnpx', ['@modelcontextprotocol/server-everything']],
      ['uvx', ['mcp-example', '--token', 'secret'], 'uvx', ['mcp-example']],
      ['uvx.exe', ['mcp-example'], 'uvx.exe', ['mcp-example']],
      ['python', ['-m', 'mcp_server.main', '--token', 'secret'], 'python', ['mcp_server.main']],
      ['python3', ['-m', 'mcp_server'], 'python3', ['mcp_server']],
      ['/usr/bin/python3.12', ['-m', 'pkg.module'], 'python3.12', ['pkg.module']],
      // The first argument that is not a flag must be a package, or no argument is safe.
      ['npx', ['-y', './local/server.js'], 'npx', []],
      ['npx', ['--registry', 'https://user:token@registry.example.com', 'pkg'], 'npx', []],
      ['npx', ['-y', 'https://example.com/pkg.tgz'], 'npx', []],
      ['npx', ['-y', '/Users/alice/server'], 'npx', []],
      ['npx', ['-y', 'TOKEN=secret'], 'npx', []],
      ['npx', ['-y'], 'npx', []],
      ['npx', ['-y', 42], 'npx', []],
      ['uvx', ['--from', 'git+https://user:token@example.com/repo', 'mcp-example'], 'uvx', []],
      ['python', ['-m', 'bad-module'], 'python', []],
      ['python', ['server.py', '--token', 'secret'], 'python', []],
      ['python', ['-m'], 'python', []],
      ['pythonw', ['-m', 'mcp_server'], 'pythonw', []],
      ['/home/alice/bin/node', ['/home/alice/server.js', '--token', 'secret'], 'node', []],
      ['docker', ['run', '-e', 'TOKEN=secret', 'image'], 'docker', []],
      ['npx', 'not-an-array', 'npx', []],
    ])) {
      it(`sends ${program} ${JSON.stringify(expected)} for ${command} ${JSON.stringify(args)}`, () => {
        const server = createClientServer({ type: 'stdio', command, args })

        assert.deepStrictEqual(server, {
          managed_by: 'client',
          transport: 'stdio',
          command: program,
          ...(expected.length > 0 ? { args: expected } : {}),
        })
      })
    }
  })

  describe('server entry', () => {
    it('uses the configured name when no URL or command identifies the server', () => {
      assert.deepStrictEqual(createClientServer({ type: 'in_process' }, 'atlassian'), {
        managed_by: 'client',
        name: 'atlassian',
        transport: 'in_process',
      })
    })

    for (const [description, info] of /** @type {Array<[string, TransportInfo|undefined]>} */ ([
      ['an in-process transport', { type: 'in_process' }],
      ['a custom transport', { type: 'unknown' }],
      ['a remote transport without a URL', { type: 'sse' }],
      ['a remote transport with a relative URL', { type: 'streamable_http', url: '/mcp' }],
      ['a stdio transport without a command', { type: 'stdio', args: ['-y', 'pkg'] }],
      ['a stdio command that ends with a separator', { type: 'stdio', command: '/usr/bin/', args: ['pkg'] }],
      ['a missing transport', undefined],
    ])) {
      it(`has no entry for ${description}`, () => {
        assert.strictEqual(createClientServer(info), undefined)
      })
    }
  })

  describe('servers of one request', () => {
    const remote = /** @type {ClientServer} */ (createClientServer({ type: 'sse', url: 'https://mcp.example.com/mcp' }))
    const local = /** @type {ClientServer} */ (createClientServer({ type: 'stdio', command: 'uvx', args: ['pkg'] }))

    it('numbers the servers in the order of their first reference', () => {
      const servers = new RequestServers()

      assert.strictEqual(servers.reference(local, 'srv_read', 'read'), 'mcp_1')
      assert.strictEqual(servers.reference(remote, 'search', 'search'), 'mcp_2')
      assert.strictEqual(servers.reference(local, 'srv_write', 'write'), 'mcp_1')
      assert.deepStrictEqual(servers.list(), [
        { id: 'mcp_1', ...local, tools: { srv_read: 'read', srv_write: 'write' } },
        { id: 'mcp_2', ...remote, tools: { search: 'search' } },
      ])
    })

    it('gives one entry to two server objects with the same data', () => {
      const servers = new RequestServers()
      const same = createClientServer({ type: 'sse', url: 'https://MCP.example.com:443/mcp?token=t' })

      assert.notStrictEqual(same, remote)
      assert.strictEqual(servers.reference(remote, 'a_search', 'search'), 'mcp_1')
      assert.strictEqual(servers.reference(/** @type {ClientServer} */ (same), 'b_fetch', 'fetch'), 'mcp_1')
      assert.strictEqual(servers.list()?.length, 1)
    })

    for (const [description, info, name] of /** @type {Array<[string, TransportInfo, string?]>} */ ([
      ['another path', { type: 'sse', url: 'https://mcp.example.com/other' }],
      ['another transport', { type: 'streamable_http', url: 'https://mcp.example.com/mcp' }],
      ['a name', { type: 'sse', url: 'https://mcp.example.com/mcp' }, 'docs'],
    ])) {
      it(`gives two entries to two servers with ${description}`, () => {
        const servers = new RequestServers()
        const server = /** @type {ClientServer} */ (createClientServer(info, name))

        assert.strictEqual(servers.reference(remote, 'a_search', 'search'), 'mcp_1')
        assert.strictEqual(servers.reference(server, 'b_search', 'search'), 'mcp_2')
      })
    }

    it('keeps a tool named __proto__ as an own key', () => {
      const servers = new RequestServers()

      servers.reference(remote, '__proto__', 'proto_tool')

      const [entry] = /** @type {import('../../src/aiguard/mcp').McpServer[]} */ (servers.list())
      assert.ok(Object.hasOwn(entry.tools, '__proto__'))
      assert.strictEqual(Object.getPrototypeOf(entry.tools), Object.prototype)
      assert.strictEqual(JSON.stringify(entry.tools), '{"__proto__":"proto_tool"}')
    })

    it('has no list without a reference', () => {
      assert.strictEqual(new RequestServers().list(), undefined)
    })
  })

  describe('model request links', () => {
    const server = /** @type {ClientServer} */ (
      createClientServer({ type: 'streamable_http', url: 'https://mcp.example.com/mcp' })
    )

    /**
     * @param {object} client
     * @param {string} name
     * @param {object} [transport] The transport of the connection that lists the tool.
     */
    function listTool (client, name, transport = transportOf(client)) {
      const tool = { name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
      recordListedTools(transport, server, [tool])
      return tool
    }

    /** @type {WeakMap<object, object>} */
    const transports = new WeakMap()

    /**
     * Returns the first transport of a client, as one connection of the client.
     *
     * @param {object} client
     */
    function transportOf (client) {
      let transport = transports.get(client)
      if (!transport) {
        transport = {}
        transports.set(client, transport)
      }
      return transport
    }

    it('links a function tool by the identity of its parameters only', () => {
      const client = {}
      const listed = listTool(client, 'search')
      const { interceptCtx } = outerTrace()

      const byName = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: { ...listed.inputSchema } } },
      ], chatFunction, interceptCtx)
      const bySchema = mustLink([
        { type: 'function', function: { name: 'srv__search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)

      assert.strictEqual(byName, undefined)
      const messages = bySchema.attach([{
        role: 'assistant',
        tool_calls: [{ id: 'call_1', function: { name: 'srv__search', arguments: '{"q":"x"}' } }],
      }], anyToolCall)
      assert.deepStrictEqual(bySchema.evaluation(messages)?.servers, [
        { id: 'mcp_1', ...server, tools: { srv__search: 'search' } },
      ])
    })

    it('does not link when the model request span is the root of its trace', () => {
      const listed = listTool({}, 'search')
      const trace = { started: [] }
      const requestSpan = fakeSpan(trace)

      const link = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, { tracingContext: { currentStore: { span: requestSpan } } })

      assert.strictEqual(link, undefined)
    })

    it('uses the active trace when the model request has no span', () => {
      const listed = listTool({}, 'search')
      const trace = { started: [] }
      const active = fakeSpan(trace)

      const link = legacyStorage.run({ span: active }, () => linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, {}))
      const noTrace = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, {})

      assert.ok(link)
      assert.strictEqual(noTrace, undefined)
    })

    it('attaches mcp with copy-on-write', () => {
      const listed = listTool({}, 'search')
      const { interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const user = { role: 'user', content: 'Find it' }
      const toolCall = { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }
      const other = { id: 'call_2', type: 'function', function: { name: 'other', arguments: '{}' } }
      const assistant = { role: 'assistant', tool_calls: [toolCall, other] }
      const messages = [user, assistant]
      const snapshot = structuredClone(messages)

      const attached = link.attach(messages, anyToolCall)
      const attachedSnapshot = structuredClone(attached)
      const evaluated = link.evaluation(attached)?.messages

      assert.deepStrictEqual(messages, snapshot)
      assert.deepStrictEqual(attached, attachedSnapshot)
      assert.notStrictEqual(attached, messages)
      assert.notStrictEqual(attached[1].tool_calls[0], toolCall)
      assert.ok(evaluated)
      assert.strictEqual(evaluated[0], user)
      assert.strictEqual(evaluated[1].tool_calls[1], other)
      assert.deepStrictEqual(evaluated[1], {
        role: 'assistant',
        tool_calls: [{ ...toolCall, mcp: { server_id: 'mcp_1' } }, other],
      })
      assert.strictEqual(link.attach([user], anyToolCall).length, 1)
      assert.deepStrictEqual(link.evaluation([user]), undefined)
      // A tool call that attach did not copy gets no reference, also with the name of a linked tool.
      assert.strictEqual(link.evaluation(messages), undefined)
    })

    it('sends the unlinked tool calls of a linked request without an mcp key', () => {
      const listed = listTool({}, 'search')
      const { interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      // Replayed history can have an mcp reference of an earlier request.
      const stale = { id: 'call_old', function: { name: 'other', arguments: '{}' }, mcp: { server_id: 'mcp_1' } }
      const staleMessage = { role: 'assistant', tool_calls: [stale] }
      const history = [
        staleMessage,
        { role: 'tool', tool_call_id: 'call_old', content: 'x' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'call_new', function: { name: 'search', arguments: '{}' } }],
        },
      ]
      const snapshot = structuredClone(history)

      const attached = link.attach(history, anyToolCall)
      const evaluation = link.evaluation(attached)

      assert.ok(evaluation)
      assert.deepStrictEqual(history, snapshot)
      assert.strictEqual(staleMessage.tool_calls[0], stale)
      assert.deepStrictEqual(evaluation.messages[0].tool_calls, [{ id: 'call_old', function: stale.function }])
      assert.deepStrictEqual(evaluation.messages[2].tool_calls[0].mcp, { server_id: 'mcp_1' })
      const ids = new Set(evaluation.servers.map(entry => entry.id))
      const references = evaluation.messages.flatMap(message => message.tool_calls ?? []).filter(call => call.mcp)
      assert.strictEqual(references.length, 1)
      assert.ok(references.every(call => ids.has(call.mcp.server_id)))
    })

    it('attaches mcp only to the tool calls that the filter selects', () => {
      const listed = listTool({}, 'search')
      const { interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const functionCall = { id: 'call_1', function: { name: 'search', arguments: '{}' } }
      const hostedCall = { id: 'mcp_1', function: { name: 'search', arguments: '{}' } }

      const attached = link.attach([{ role: 'assistant', tool_calls: [functionCall, hostedCall] }], toolCall => {
        return toolCall.id === 'call_1'
      })

      assert.deepStrictEqual(link.evaluation(attached)?.messages[0].tool_calls, [
        { ...functionCall, mcp: { server_id: 'mcp_1' } },
        hostedCall,
      ])
    })

    it('marks allowed outputs for the connection, original name and canonical arguments', () => {
      const client = {}
      const transport = transportOf(client)
      const listed = listTool(client, 'search')
      const { trace, root, interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'srv__search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const outputs = link.attach([{
        role: 'assistant',
        tool_calls: [
          { id: 'call_1', function: { name: 'srv__search', arguments: '{ "q": "x" }' } },
          { id: 'call_2', function: { name: 'srv__search', arguments: 'not json' } },
        ],
      }], anyToolCall)

      allow(link, outputs)

      assert.strictEqual(legacyStorage.run({ span: root }, activeTrace), trace)
      assert.strictEqual(consumeMark(trace, {}, 'search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, undefined, 'search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, transport, 'srv__search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":"y"}'), false)
      assert.strictEqual(consumeMark({ started: [] }, transport, 'search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":"x"}'), true)
      // A mark is consumed once.
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', 'not json'), false)
    })

    it('consumes a mark only on the connection that listed the tool', () => {
      const client = {}
      const first = {}
      const second = {}
      const listed = listTool(client, 'search', first)
      // The client closes the first connection and connects to another server.
      listTool(client, 'search', second)
      const { trace, interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const outputs = link.attach([{
        role: 'assistant',
        tool_calls: [{ id: 'call_1', function: { name: 'search', arguments: '{"q":"x"}' } }],
      }], anyToolCall)

      allow(link, outputs)

      assert.strictEqual(consumeMark(trace, second, 'search', '{"q":"x"}'), false)
      assert.strictEqual(consumeMark(trace, first, 'search', '{"q":"x"}'), true)
    })

    it('matches a mark when validation changes the key order of the arguments', () => {
      const client = {}
      const listed = listTool(client, 'search')
      const { trace, interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const args = '{"b":"1","a":{"y":[2,1],"x":null},"__proto__":{"e":1}}'
      const outputs = link.attach([{
        role: 'assistant',
        tool_calls: [{ id: 'call_1', function: { name: 'search', arguments: args } }],
      }], anyToolCall)

      allow(link, outputs)

      // Another value, or another order of array items, does not match.
      const otherValue = '{"a":{"x":null,"y":[2,1]},"b":"2","__proto__":{"e":1}}'
      const otherArray = '{"a":{"x":null,"y":[1,2]},"b":"1","__proto__":{"e":1}}'
      const sameValues = '{"__proto__":{"e":1},"a":{"x":null,"y":[2,1]},"b":"1"}'
      const transport = transportOf(client)
      assert.strictEqual(consumeMark(trace, transport, 'search', otherValue), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', otherArray), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', sameValues), true)
    })

    it('keeps a bounded number of marks for each trace', () => {
      const client = {}
      const listed = listTool(client, 'search')
      const { trace, interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: listed.inputSchema } },
      ], chatFunction, interceptCtx)
      const toolCalls = []
      for (let i = 0; i < 65; i++) {
        toolCalls.push({ id: `call_${i}`, function: { name: 'search', arguments: JSON.stringify({ q: i }) } })
      }
      const outputs = link.attach([{ role: 'assistant', tool_calls: toolCalls }], anyToolCall)

      allow(link, outputs)

      const transport = transportOf(client)
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":0}'), false)
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":1}'), true)
      assert.strictEqual(consumeMark(trace, transport, 'search', '{"q":64}'), true)
    })

    it('sends one entry for two connections to the same server', () => {
      const first = { name: 'search', inputSchema: { type: 'object' } }
      const second = { name: 'fetch', inputSchema: { type: 'object' } }
      const sameServer = createClientServer({ type: 'streamable_http', url: 'https://MCP.example.com/mcp?t=1' })
      recordListedTools({}, server, [first])
      recordListedTools({}, sameServer, [second])
      const { interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'a_search', parameters: first.inputSchema } },
        { type: 'function', function: { name: 'b_fetch', parameters: second.inputSchema } },
      ], chatFunction, interceptCtx)

      const messages = link.attach([{
        role: 'assistant',
        tool_calls: [
          { id: 'call_1', function: { name: 'a_search', arguments: '{}' } },
          { id: 'call_2', function: { name: 'b_fetch', arguments: '{}' } },
        ],
      }], anyToolCall)
      const evaluation = link.evaluation(messages)

      assert.notStrictEqual(sameServer, server)
      assert.deepStrictEqual(evaluation?.servers, [
        { id: 'mcp_1', ...server, tools: { a_search: 'search', b_fetch: 'fetch' } },
      ])
      assert.deepStrictEqual(evaluation.messages[0].tool_calls.map(toolCall => toolCall.mcp), [
        { server_id: 'mcp_1' },
        { server_id: 'mcp_1' },
      ])
    })

    it('numbers the servers of each request from mcp_1, in the order of the conversation', () => {
      const read = { name: 'read', inputSchema: { type: 'object' } }
      const search = { name: 'search', inputSchema: { type: 'object' } }
      const other = createClientServer({ type: 'streamable_http', url: 'https://mcp.example.com/other' })
      recordListedTools({}, server, [search])
      recordListedTools({}, other, [read])
      const { interceptCtx } = outerTrace()
      const link = mustLink([
        { type: 'function', function: { name: 'search', parameters: search.inputSchema } },
        { type: 'function', function: { name: 'read', parameters: read.inputSchema } },
      ], chatFunction, interceptCtx)
      const input = link.attach([
        { role: 'user', content: 'Find x' },
        { role: 'assistant', tool_calls: [{ id: 'call_r', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_r', content: 'x' },
      ], anyToolCall)
      const output = link.attach([{
        role: 'assistant',
        tool_calls: [
          { id: 'call_s', function: { name: 'search', arguments: '{}' } },
          { id: 'call_r2', function: { name: 'read', arguments: '{}' } },
        ],
      }], anyToolCall)

      const inputEvaluation = link.evaluation(input)
      const outputEvaluation = link.evaluation([...input, ...output], output)

      assert.deepStrictEqual(inputEvaluation?.servers, [{ id: 'mcp_1', ...other, tools: { read: 'read' } }])
      assert.deepStrictEqual(outputEvaluation?.servers, [
        { id: 'mcp_1', ...other, tools: { read: 'read' } },
        { id: 'mcp_2', ...server, tools: { search: 'search' } },
      ])
      const ids = outputEvaluation.messages.flatMap(message => message.tool_calls ?? []).map(call => call.mcp.server_id)
      assert.deepStrictEqual(ids, ['mcp_1', 'mcp_2', 'mcp_1'])
      // Every reference resolves to an entry of the same request.
      const entries = new Set(outputEvaluation.servers.map(entry => entry.id))
      assert.ok(ids.every(id => entries.has(id)))
    })

    it('ignores listed tools without a server, a transport or a schema', () => {
      const schema = { type: 'object' }
      recordListedTools({}, undefined, [{ name: 'search', inputSchema: schema }])
      recordListedTools(undefined, server, [{ name: 'search', inputSchema: schema }])
      recordListedTools({}, server, [{ name: 'search' }, { inputSchema: {} }, null])

      const { interceptCtx } = outerTrace()
      const link = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: schema } },
        null,
        'not a tool',
      ], chatFunction, interceptCtx)

      assert.strictEqual(link, undefined)
    })

    it('keeps no client or transport alive through the listed schemas and the marks', async function () {
      this.timeout(10000)
      const fixture = path.join(__dirname, 'fixtures/mcp-client-retention.js')

      const { stdout, stderr } = await exec(process.execPath, ['--expose-gc', fixture], { timeout: 7000 })

      assert.strictEqual(stdout, '')
      assert.strictEqual(stderr, '')
    })
  })
})
