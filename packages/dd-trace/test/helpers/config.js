'use strict'

const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const proxyquire = require('proxyquire')

const { DD_MAJOR } = require('../../../../version')

function getConfigFresh (options, stubs = {}) {
  const childCountBefore = module.children.length
  const loadStartup = proxyquire.noPreserveCache()
  const startup = loadStartup('../../src/config/startup', {})
  const loadHelper = proxyquire.noPreserveCache()
  const helper = loadHelper('../../src/config/helper.js', { './startup': startup })
  const loadDefaults = proxyquire.noPreserveCache()
  const defaults = loadDefaults('../../src/config/defaults.js', { './startup': startup })
  const loadConfig = proxyquire.noPreserveCache()
  const createConfig = loadConfig('../../src/config', {
    './defaults': defaults,
    './helper': helper,
    './startup': startup,
    ...stubs,
  })
  const config = createConfig(options)
  // proxyquire links every freshly loaded module into this module's `children`;
  // `noPreserveCache` clears `require.cache` but not that array, so each
  // re-instrumented config graph stays pinned for the process lifetime. Detaching
  // them lets the fresh graph collect once the returned config is dropped.
  module.children.length = childCountBefore
  return config
}

/**
 * @param {{ localEntries?: Record<string, string>, fleetEntries?: Record<string, string>, isServerless?: boolean }}
 *   [sources]
 * @returns {typeof import('../../src/config/startup')}
 */
function loadStableStartup ({ localEntries = {}, fleetEntries = {}, isServerless = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dd-trace-stable-'))
  const local = join(directory, 'local.yaml')
  const fleet = join(directory, 'fleet.yaml')
  const paths = { DD_TEST_LOCAL_CONFIG_PATH: local, DD_TEST_FLEET_CONFIG_PATH: fleet }
  const previous = process.env
  try {
    writeFileSync(local, JSON.stringify({ apm_configuration_default: localEntries }))
    writeFileSync(fleet, JSON.stringify({ apm_configuration_default: fleetEntries }))
    process.env = { ...previous, ...paths }
    const loadStartup = proxyquire.noPreserveCache()
    const startup = loadStartup('../../src/config/startup', {
      '../serverless': { IS_SERVERLESS: isServerless },
    })
    startup.readStableConfig(DD_MAJOR, () => process.env)
    return startup
  } finally {
    process.env = previous
    rmSync(directory, { recursive: true })
  }
}

const fixture = join(__dirname, '../fixtures/otel-startup.js')

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, unknown>} [options]
 */
function runStartup (env = {}, options = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
  const stdout = execFileSync(process.execPath, [fixture, JSON.stringify(options)], {
    env: { ...inherited, ...env },
    encoding: 'utf8',
    timeout: 15000,
  })
  return JSON.parse(stdout.slice(stdout.lastIndexOf('STARTUP_RESULT ') + 'STARTUP_RESULT '.length))
}

module.exports = {
  fixture,
  runStartup,
  getConfigFresh,
  loadStableStartup,
}
