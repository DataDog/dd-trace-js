'use strict'

const { appendFileSync, readFileSync } = require('node:fs')
const path = require('node:path')

const majors = new Map([
  // CI still exercises Node.js 18 and 20 below the shipped engines floor.
  ['oldest', '18'],
  ['maintenance', '20'],
  ['22-pinned', '22'],
  ['active', '24'],
  ['latest', '26'],
])

/**
 * @param {string} selector
 * @param {string} workspace
 */
function resolveNodeVersion (selector, workspace) {
  if (selector === 'eol') return '16'
  const major = majors.get(selector)
  if (major === undefined) return selector

  const manifestPath = path.join(workspace, 'packages/dd-trace/test/plugins/versions/package.json')
  let manifest
  try {
    manifest = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    // Some CI jobs check out only .github and a few root files.
    if (error.code === 'ENOENT') return major
    throw error
  }

  const pin = JSON.parse(manifest).dependencies?.[`node-${major}`]
  const match = typeof pin === 'string' && /^npm:node@(\d+\.\d+\.\d+)$/.exec(pin)
  if (!match) throw new Error(`Missing or invalid node-${major} pin in ${manifestPath}`)
  return match[1]
}

function writeNodeVersion () {
  const { GITHUB_ENV, GITHUB_OUTPUT, GITHUB_WORKSPACE, VERSION, LATEST_VERSION } = process.env
  const override = VERSION === 'latest' ? LATEST_VERSION : undefined
  const version = override || resolveNodeVersion(VERSION, GITHUB_WORKSPACE)
  if (override) {
    // Nightlies can run above the tracer's supported Node.js range.
    appendFileSync(GITHUB_ENV, 'DD_INJECT_FORCE=true\n')
  }
  appendFileSync(GITHUB_OUTPUT, `version=${version}\n`)
}

module.exports = { resolveNodeVersion, writeNodeVersion }
