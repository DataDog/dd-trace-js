'use strict'

const { isIPv6 } = require('node:net')

let defaultAgentKey
let getProxyForUrl
let proxyAgents
let noProxyRulesSource
let noProxyRules

/**
 * Compiles global-agent's NO_PROXY rules: hostname wildcards, a leading dot for subdomains, and an optional port.
 *
 * @param {string} noProxy
 * @returns {Array<{ hostname: RegExp, port: string | undefined }>}
 */
function getNoProxyRules (noProxy) {
  if (noProxy !== noProxyRulesSource) {
    noProxyRulesSource = noProxy
    noProxyRules = []
    for (const rule of noProxy.split(/[\s,]+/)) {
      const match = /^(.+?)(?::(\d+))?$/.exec(rule.replace(/^\./, '*'))
      if (!match) continue
      const pattern = match[1].replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`).replaceAll('*', '.*')
      noProxyRules.push({ hostname: new RegExp(`^${pattern}$`, 'i'), port: match[2] })
    }
  }
  return noProxyRules
}

/**
 * @param {unknown} noProxy global-agent's NO_PROXY value
 * @param {string} hostname
 * @param {string} port
 */
function isExcludedByNoProxy (noProxy, hostname, port) {
  if (!noProxy || typeof noProxy !== 'string') return false
  for (const rule of getNoProxyRules(noProxy)) {
    if ((rule.port === undefined || rule.port === port) && rule.hostname.test(hostname)) return true
  }
  return false
}

/**
 * Returns the proxy that global-agent routes an HTTPS target through, when global-agent is running.
 *
 * @param {string|URL|object} url
 * @returns {string|undefined}
 */
function getGlobalAgentProxyUrl (url) {
  const controller = globalThis.GLOBAL_AGENT
  const proxyUrl = controller?.HTTPS_PROXY ?? controller?.HTTP_PROXY
  if (!proxyUrl || typeof proxyUrl !== 'string') return

  if (controller.NO_PROXY) {
    const target = typeof url === 'string' ? new URL(url) : url
    const hostname = target.hostname ?? target.host?.replace(/:\d*$/, '')
    const port = target.port === undefined ? '' : String(target.port)
    if (isExcludedByNoProxy(controller.NO_PROXY, hostname, port)) return
  }
  return proxyUrl
}

/**
 * Routes a plain HTTP request through global-agent's HTTP proxy, as its patched functions do, when global-agent is
 * running and its NO_PROXY rules do not exclude the target. The request then asks the proxy for the absolute URL.
 *
 * @param {{ protocol?: string, hostname?: string, host?: string, port?: string|number, path?: string,
 *   socketPath?: string, headers: Record<string, unknown> }} options Request options, updated in place.
 */
function applyGlobalAgentHttpProxy (options) {
  if (options.socketPath || options.protocol === 'https:') return

  const controller = globalThis.GLOBAL_AGENT
  const proxyUrl = controller?.HTTP_PROXY
  if (!proxyUrl || typeof proxyUrl !== 'string') return

  const hostname = options.hostname ?? options.host?.replace(/:\d*$/, '') ?? 'localhost'
  const port = options.port === undefined || options.port === null ? '' : String(options.port)
  if (isExcludedByNoProxy(controller.NO_PROXY, hostname, port)) return

  const proxy = new URL(proxyUrl)
  const authority = port ? `${hostname}:${port}` : hostname
  options.path = `http://${authority}${options.path ?? '/'}`
  options.headers.Host ??= authority
  if (proxy.username) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    options.headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
  }
  options.hostname = proxy.hostname
  options.port = proxy.port || '80'
  delete options.host
}

/**
 * Selects a proxy agent for an HTTPS target while preserving the direct agent's pool boundaries.
 *
 * @param {string|URL|object} url
 * @param {import('node:http').Agent|false} [directAgent]
 * @param {boolean} [bypassInterceptors] Whether the request skips patched HTTP functions, such as global-agent's,
 *   and must apply their proxy route itself.
 * @returns {import('node:http').Agent|false|undefined}
 */
function getHttpsProxyAgent (url, directAgent, bypassInterceptors = false) {
  getProxyForUrl ??= require('../../../../../vendor/dist/proxy-from-env').getProxyForUrl

  // global-agent forces its proxy onto requests through the functions it patches, ahead of HTTPS_PROXY.
  let proxyUrl = bypassInterceptors ? getGlobalAgentProxyUrl(url) : undefined
  if (!proxyUrl) {
    const host = typeof url === 'string' ? undefined : url.host ?? url.hostname
    const isUnbracketedIPv6 = typeof host === 'string' && host.includes(':') && isIPv6(host)
    const target = typeof url === 'string'
      ? url
      : { protocol: url.protocol, host: isUnbracketedIPv6 ? `[${host}]` : host, port: url.port }
    proxyUrl = getProxyForUrl(target)
  }
  if (!proxyUrl) return directAgent

  directAgent ??= require('node:https').globalAgent

  if (proxyAgents === undefined) {
    defaultAgentKey = {}
    proxyAgents = new WeakMap()
  }
  const cacheKey = directAgent || defaultAgentKey
  let agents = proxyAgents.get(cacheKey)
  if (agents === undefined) {
    agents = new Map()
    proxyAgents.set(cacheKey, agents)
  }

  let agent = agents.get(proxyUrl)
  if (agent === undefined) {
    const { HttpsProxyAgent } = require('../../../../../vendor/dist/https-proxy-agent')
    const options = directAgent
      ? { keepAlive: directAgent.keepAlive, maxSockets: directAgent.maxSockets }
      : undefined
    agent = new HttpsProxyAgent(proxyUrl, options)
    // AgentBase normally infers this from the node:https call stack. Interceptors such as MSW
    // construct http.ClientRequest directly, so identify the target protocol explicitly.
    agent.protocol = 'https:'
    agents.set(proxyUrl, agent)
  }
  return agent
}

module.exports = { applyGlobalAgentHttpProxy, getHttpsProxyAgent }
