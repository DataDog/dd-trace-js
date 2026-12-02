'use strict'

const { isDeepStrictEqual } = require('node:util')

const { storage } = require('../../../datadog-core')

/**
 * @typedef {import('../../../../index').aiguard.McpServer} McpServer
 */

/**
 * @typedef {Omit<McpServer, 'id' | 'tools'>} ClientServer The data of a client-managed server, without the
 *   request-local ID and the tools.
 */

/**
 * @typedef {object} TransportInfo The raw transport values that the instrumentation reads.
 * @property {string} type
 * @property {unknown} [command]
 * @property {unknown} [args]
 * @property {unknown} [url]
 */

/**
 * @typedef {object} ListedTool
 * @property {number} connectionId The ID of the client connection that listed the tool.
 * @property {ClientServer} server The server of the client, without ID and tools.
 * @property {string} originalName
 */

/**
 * @typedef {object} Mark
 * @property {number} connectionId The ID of the client connection of the listed tool.
 * @property {string} name The original MCP tool name.
 * @property {unknown} args The parsed JSON arguments of the model tool call.
 */

/**
 * @typedef {{ context: () => { _trace: { started: unknown[] } } }} TraceSpan
 */

// The WHATWG URL Standard parses the host of these schemes as a domain or an IP address.
const SPECIAL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:'])
// A host label that starts with xn-- is the punycode form of an IDN label.
const IDN_LABEL = /(?:^|\.)xn--/
// A percent-encoded byte of a non-ASCII character, in the opaque host of other schemes.
const ENCODED_NON_ASCII = /%[89a-f][0-9a-f]/i
// The scheme and the authority of a URL string, as a parser that follows RFC 3986 reads them. Such a
// parser does not stop the authority at a backslash. The WHATWG parser does.
const RAW_AUTHORITY = /^[a-z][a-z0-9+.-]*:([/\\]*)([^/?#]*)/i
// The ASCII tab and newline characters, which the WHATWG parser removes from a URL.
const TAB_OR_NEWLINE = /[\t\n\r]/g
// The characters that start the query and the fragment, and so end the path of a URL.
const PATH_END = /[?#]/
const TRANSPORTS = new Set(['streamable_http', 'sse', 'stdio', 'in_process'])

// Package runners run the package of their first argument that is not a flag.
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx'])
const RUNNER_FLAGS = new Set(['-y', '--yes', '-q', '--quiet'])
const PACKAGE_ID = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[a-z0-9][a-z0-9._+-]*)?$/i
const PYTHON = /^python(\d+(\.\d+)?)?$/
const PYTHON_MODULE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

// A trace keeps a small number of marks. When the limit is reached, the oldest mark goes first and
// its tool call gets its own check.
const MAX_MARKS_PER_TRACE = 64

/** @type {WeakMap<object, ListedTool>} */
const toolsBySchema = new WeakMap()
let hasListedTools = false

/** @type {WeakMap<object, Mark[]>} */
const marksByTrace = new WeakMap()

// A transport is one connection to one server. A client can close its connection and connect to
// another server, so a mark of one transport must not skip the check of another transport.
// Records keep a small ID of the transport and not the transport itself. An application can keep
// listed schemas or traces for a long time, and a closed connection must not stay in memory because
// of them.
/** @type {WeakMap<object, number>} */
const connectionIds = new WeakMap()
let lastConnectionId = 0

/**
 * Returns the URL of a remote server that is safe to send: the scheme, the host, the port when it
 * is not the default port of the scheme, and the path. It never keeps the user information, the
 * query or the fragment.
 *
 * The rules follow the WHATWG URL Standard, which the URL class of Node.js implements. For http,
 * https, ws and wss, the parser percent-decodes the host and maps it to ASCII, writes an IPv4
 * address as a dotted quad and an IPv6 address in the compressed form, rejects an IPv4 address that
 * is not valid and a host character that is not permitted, resolves the dot segments of the path,
 * reads a backslash in the path as a slash, and writes / for an empty path. Other schemes keep the
 * host in lowercase, and the path as written in a string or as the parser writes it in a URL object.
 *
 * The MCP SDK can keep the URL as a string or as a URL object. A URL object was already parsed, so
 * it is read as it is: its original authority is gone and the rule for a backslash in the authority
 * applies only to a string.
 *
 * There is no URL when the URL is not a string or a URL object, is not valid, is relative, has no
 * host, has a backslash in the authority, has an internationalized domain name, or is a file URL.
 *
 * @param {unknown} url
 */
function canonicalizeServerUrl (url) {
  let parsed
  // The path as written, for a string with a scheme that is not special.
  let writtenPath
  if (url instanceof URL) {
    parsed = url
  } else if (typeof url === 'string') {
    // The same preprocessing as the WHATWG parser, so that the checks read the same characters.
    const href = preprocessUrl(url)
    const authority = RAW_AUTHORITY.exec(href)
    // A client that follows RFC 3986 can read another host from this authority than WHATWG does.
    if (authority && (authority[1].includes('\\') || authority[2].includes('\\'))) return
    if (authority) writtenPath = getWrittenPath(href, authority[0].length)
    try {
      parsed = new URL(href)
    } catch {
      return
    }
  } else {
    return
  }

  const { protocol, hostname, port, pathname } = parsed
  // A file URL names a local or shared file, not an MCP server.
  if (!hostname || protocol === 'file:') return

  // The parser lowercases the scheme, and the host of special schemes only.
  const host = hostname.toLowerCase()
  // The parser converts a Unicode domain of a special scheme to punycode, so each IDN label starts
  // with xn--. The opaque host of other schemes keeps a non-ASCII character percent-encoded.
  if (IDN_LABEL.test(host)) return
  if (!SPECIAL_SCHEMES.has(protocol) && ENCODED_NON_ASCII.test(host)) return

  // The parser removes the default port of a special scheme. Other schemes have no default port.
  const authority = port === '' ? host : `${host}:${port}`
  if (SPECIAL_SCHEMES.has(protocol)) return `${protocol}//${authority}${pathname || '/'}`

  // Other schemes keep the path as written. A URL object was already parsed, so its written path is
  // not available, and its parsed path is the nearest value.
  return `${protocol}//${authority}${writtenPath ?? pathname}`
}

/**
 * Removes the characters that the WHATWG parser removes before it parses: the leading and trailing
 * C0 control or space characters, and each ASCII tab or newline.
 *
 * @param {string} url
 */
function preprocessUrl (url) {
  // Loops and not a trailing regex: a regex for the trailing characters takes quadratic time on a long
  // run of spaces that is not at the end.
  let start = 0
  let end = url.length
  while (start < end && url.charCodeAt(start) <= 0x20) start++
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end--
  return url.slice(start, end).replaceAll(TAB_OR_NEWLINE, '')
}

/**
 * Returns the part of a URL string from an index to the first query or fragment.
 *
 * @param {string} href
 * @param {number} start
 */
function getWrittenPath (href, start) {
  return href.slice(start).split(PATH_END, 1)[0]
}

/**
 * Returns the program name of a command: its last path segment, after a slash or a backslash
 * because a Windows command path uses backslashes. The name is lowercase and has no .exe or .cmd
 * suffix, so that all tracers and platforms send the same name. It is empty when the command ends
 * with a separator.
 *
 * @param {string} command
 */
function getProgramName (command) {
  const start = Math.max(command.lastIndexOf('/'), command.lastIndexOf('\\')) + 1
  let program = command.slice(start).toLowerCase()
  if (program.endsWith('.exe')) program = program.slice(0, -4)
  if (program.endsWith('.cmd')) program = program.slice(0, -4)
  return program
}

/**
 * Returns the stdio arguments that are safe to send: the package that a package runner starts,
 * or the module that python -m starts. Other arguments can contain paths, tokens or secrets.
 *
 * @param {string} program The program name, see getProgramName.
 * @param {unknown} args
 * @returns {string[]}
 */
function pickSafeStdioArgs (program, args) {
  if (!Array.isArray(args)) return []

  if (PACKAGE_RUNNERS.has(program)) {
    for (const arg of args) {
      if (RUNNER_FLAGS.has(arg)) continue
      return typeof arg === 'string' && PACKAGE_ID.test(arg) ? [arg] : []
    }
    return []
  }

  if (PYTHON.test(program) && args.length >= 2 && args[0] === '-m') {
    const module = args[1]
    return typeof module === 'string' && PYTHON_MODULE.test(module) ? [module] : []
  }

  return []
}

/**
 * Builds the data of a client-managed server from raw transport values. It keeps only the safe URL,
 * the program name and the safe stdio arguments. The data has no ID and no tools: each request
 * gives its servers their IDs and adds the tools that it calls.
 *
 * @param {TransportInfo|undefined} info
 * @param {unknown} [configuredName] The configured server name. Only a non-empty string is a name.
 * @returns {ClientServer|undefined} undefined when no URL, command or name identifies the server.
 *   Then no policy can identify the server, and its tool calls get the evaluation of ordinary tool
 *   calls.
 */
function createClientServer (info, configuredName) {
  const name = typeof configuredName === 'string' && configuredName !== '' ? configuredName : undefined
  const type = info?.type
  let url
  let command
  let args = []

  if (info?.type === 'stdio') {
    const stdioCommand = info.command
    if (typeof stdioCommand === 'string' && stdioCommand !== '') {
      command = getProgramName(stdioCommand) || undefined
      if (command) args = pickSafeStdioArgs(command, info.args)
    }
  } else if (type !== 'in_process') {
    url = canonicalizeServerUrl(info?.url)
  }

  if (!url && !command && !name) return

  const transport = type && TRANSPORTS.has(type)
    ? /** @type {ClientServer['transport']} */ (type)
    : 'unknown'
  /** @type {ClientServer} */
  const server = { managed_by: 'client', transport }
  if (name) server.name = name
  if (url) server.url = url
  if (command) {
    server.command = command
    if (args.length > 0) server.args = args
  }
  return server
}

/**
 * Builds the data of a server that the model provider runs, from the label and the URL of its
 * request tool. The data has no ID and no tools, as for createClientServer.
 *
 * @param {unknown} label The server label. Only a non-empty string is a name.
 * @param {unknown} [url]
 * @returns {ClientServer|undefined} undefined when the label is not a name.
 */
function createProviderServer (label, url) {
  if (typeof label !== 'string' || label === '') return

  /** @type {ClientServer} */
  const server = { managed_by: 'provider', transport: 'unknown', name: label }
  const canonicalUrl = canonicalizeServerUrl(url)
  if (canonicalUrl) server.url = canonicalUrl
  return server
}

/**
 * Returns the key of a server inside one request. Two servers with the same data are the same
 * server for a policy, so they get one entry and one ID.
 *
 * @param {ClientServer} server
 */
function getServerKey (server) {
  return JSON.stringify([
    server.managed_by,
    server.transport,
    server.name,
    server.url,
    server.command,
    server.args,
  ])
}

/**
 * Collects the servers of one request. It gives each server an ID in the order of its first
 * reference: mcp_1, mcp_2 and so on. The IDs only join the tool calls of the request to their entry.
 */
class RequestServers {
  /** @type {Map<string, McpServer>} */
  #entries = new Map()

  /**
   * Returns the ID of a server, and adds the server and the tool to the entries of the request.
   *
   * @param {ClientServer} server
   * @param {string} functionName The name of the tool that the model or the application calls.
   * @param {string} originalName The original MCP tool name.
   */
  reference (server, functionName, originalName) {
    const key = getServerKey(server)
    let entry = this.#entries.get(key)
    if (!entry) {
      entry = { id: `mcp_${this.#entries.size + 1}`, ...server, tools: {} }
      this.#entries.set(key, entry)
    }
    if (functionName === '__proto__') {
      // An assignment would call the prototype setter: define the tool as an own key, as JSON.parse does.
      Object.defineProperty(entry.tools, functionName, {
        value: originalName,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    } else {
      entry.tools[functionName] = originalName
    }
    return entry.id
  }

  /**
   * @returns {McpServer[]|undefined} undefined when no tool call references a server.
   */
  list () {
    return this.#entries.size > 0 ? [...this.#entries.values()] : undefined
  }
}

/**
 * Returns the connection ID of a transport, and makes one for a new transport.
 *
 * @param {object} transport
 */
function getConnectionId (transport) {
  let id = connectionIds.get(transport)
  if (id === undefined) {
    id = ++lastConnectionId
    connectionIds.set(transport, id)
  }
  return id
}

/**
 * Records the input schema of each listed tool, so that a model request can link a function tool
 * to its MCP server by schema identity.
 *
 * @param {object} transport The transport of the connection that listed the tools.
 * @param {ClientServer|undefined} server
 * @param {unknown} tools
 */
function recordListedTools (transport, server, tools) {
  if (!server || !Array.isArray(tools)) return

  const connectionId = getConnectionId(transport)
  for (const tool of tools) {
    const schema = tool?.inputSchema
    if (schema === null || typeof schema !== 'object' || typeof tool.name !== 'string') continue

    toolsBySchema.set(schema, { connectionId, server, originalName: tool.name })
    hasListedTools = true
  }
}

/**
 * Returns the local trace of the active span.
 *
 * @returns {object|undefined}
 */
function activeTrace () {
  const span = /** @type {TraceSpan|undefined} */ (storage('legacy').getStore()?.span)
  return span?.context()._trace
}

/**
 * Returns the local trace that a later callTool of a model request shares, or undefined when there
 * is no outer operation. A model request span at the root of its trace has no outer operation.
 *
 * @param {{ tracingContext?: { currentStore?: { span?: TraceSpan } } }} interceptCtx
 * @returns {object|undefined}
 */
function getRequestTrace (interceptCtx) {
  const requestSpan = interceptCtx?.tracingContext?.currentStore?.span
  if (!requestSpan) return activeTrace()

  const trace = requestSpan.context()._trace
  return trace.started[0] === requestSpan ? undefined : trace
}

/**
 * Links the function tools of one model request to the MCP tools that a client listed. A function
 * tool links only when its parameters object is the listed input schema, never by its name alone.
 *
 * @param {unknown} requestTools
 * @param {(tool: object) => { name?: unknown, parameters?: unknown }|undefined} getFunction
 * @param {object} interceptCtx
 * @returns {McpToolLink|undefined} undefined when no tool links, or when no outer trace exists.
 */
function linkMcpTools (requestTools, getFunction, interceptCtx) {
  if (!hasListedTools || !Array.isArray(requestTools)) return

  let tools
  for (const requestTool of requestTools) {
    const fn = requestTool && getFunction(requestTool)
    const listed = fn && toolsBySchema.get(/** @type {object} */ (fn.parameters))
    if (listed && typeof fn.name === 'string') {
      tools ??= new Map()
      tools.set(fn.name, listed)
    }
  }
  if (!tools) return

  const trace = getRequestTrace(interceptCtx)
  return trace ? new McpToolLink(tools, trace) : undefined
}

/**
 * @param {object} trace
 * @param {Mark} mark
 */
function addMark (trace, mark) {
  let marks = marksByTrace.get(trace)
  if (!marks) {
    marks = []
    marksByTrace.set(trace, marks)
  }
  if (marks.length >= MAX_MARKS_PER_TRACE) marks.shift()
  marks.push(mark)
}

/**
 * Removes the mark of a tool call that a model response evaluation already checked. It returns
 * true when a mark matched. A mark matches only a call on the connection that listed the tool, with
 * deeply equal arguments. Validation can change the key order of the arguments before callTool, and
 * deep equality does not depend on it.
 *
 * @param {object|undefined} trace The local trace of the active span.
 * @param {object} transport The transport of the call.
 * @param {string} name The original MCP tool name.
 * @param {unknown} args The arguments that the evaluation of the call checks.
 */
function consumeMark (trace, transport, name, args) {
  const marks = trace && marksByTrace.get(trace)
  if (!marks) return false
  const connectionId = connectionIds.get(transport)

  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]
    if (mark.connectionId === connectionId && mark.name === name && isDeepStrictEqual(mark.args, args)) {
      marks.splice(i, 1)
      return true
    }
  }
  return false
}

/**
 * The client-managed MCP tools of one model request, by model-visible name.
 */
class McpToolLink {
  #tools
  #trace

  /**
   * @param {Map<string, ListedTool>} tools
   * @param {object} trace The local trace that keeps the marks of the request.
   */
  constructor (tools, trace) {
    this.#tools = tools
    this.#trace = trace
  }

  /**
   * @param {unknown} functionName The name of the function that the model calls.
   * @returns {ListedTool|undefined} undefined when the function is not a listed MCP tool.
   */
  get (functionName) {
    return this.#tools.get(/** @type {string} */ (functionName))
  }

  /**
   * Marks the MCP tool calls of a model output that an evaluation checked. A later callTool on the
   * same connection, with the same tool and arguments in the same trace, then skips its own check.
   *
   * @param {Array<{ function: { name: string, arguments: string } }>} toolCalls The tool calls of
   *   linked tools.
   */
  mark (toolCalls) {
    for (const toolCall of toolCalls) {
      const listed = /** @type {ListedTool} */ (this.#tools.get(toolCall.function.name))
      let args
      try {
        args = JSON.parse(toolCall.function.arguments)
      } catch {
        // A call with arguments that are not JSON gets its own check.
        continue
      }
      addMark(this.#trace, { connectionId: listed.connectionId, name: listed.originalName, args })
    }
  }
}

module.exports = {
  McpToolLink,
  RequestServers,
  activeTrace,
  consumeMark,
  createClientServer,
  createProviderServer,
  linkMcpTools,
  recordListedTools,
}
