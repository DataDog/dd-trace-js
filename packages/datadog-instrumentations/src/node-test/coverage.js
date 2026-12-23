'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const v8 = require('node:v8')

const { getEnvironmentVariable } = require('../../../dd-trace/src/config/helper')
const log = require('../../../dd-trace/src/log')
const { realpath } = require('./configuration')

/**
 * @typedef {{ url: string, functions: Array<{ ranges: Array<{ count: number }> }> }} ScriptCoverage
 */

/** @type {import('node:inspector').Session|undefined} */
let session

/**
 * The files that other processes with the same id left in the directory of the user.
 *
 * @type {Set<string>}
 */
let previousFiles = new Set()

/**
 * The inspector runs the commands of a session in the same thread before `post` returns.
 *
 * @param {import('node:inspector').Session} session
 * @param {string} method
 * @param {object} [params]
 * @returns {{ result?: ScriptCoverage[] }}
 */
function postSync (session, method, params) {
  let response
  session.post(method, params, (error, result) => {
    if (error) throw error
    response = result
  })
  return response ?? {}
}

/** Starts recording which files run. It has to be called before the test file loads. */
function startCoverage () {
  // V8 only has one set of counters. Node.js already collects them for the user when this is set.
  const userDirectory = getEnvironmentVariable('NODE_V8_COVERAGE')

  try {
    if (userDirectory) {
      fs.mkdirSync(userDirectory, { recursive: true })
      previousFiles = new Set(listCoverageFiles(userDirectory))
      return
    }
    const { Session } = require('node:inspector')
    session = new Session()
    session.connect()
    postSync(session, 'Profiler.enable')
    postSync(session, 'Profiler.startPreciseCoverage', { callCount: false, detailed: false })
  } catch (error) {
    session = undefined
    log.warn('Could not start node:test code coverage: %s', error?.message)
  }
}

/**
 * @param {string} directory
 */
function listCoverageFiles (directory) {
  const prefix = `coverage-${process.pid}-`
  return fs.readdirSync(directory).filter(file => file.startsWith(prefix))
}

/**
 * The counters start again every time that something takes the coverage, so this needs every file of the process.
 *
 * @param {string} directory
 * @returns {ScriptCoverage[]}
 */
function readUserCoverage (directory) {
  v8.takeCoverage()

  const result = []
  for (const file of listCoverageFiles(directory)) {
    if (previousFiles.has(file)) continue
    result.push(...JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')).result)
  }
  return result
}

/**
 * @param {ScriptCoverage} script
 */
function hasRun (script) {
  return script.functions.some(({ ranges }) => ranges.some(({ count }) => count > 0))
}

/**
 * @param {string} filename
 * @param {string} repositoryRoot
 */
function isRepositoryFile (filename, repositoryRoot) {
  const relative = path.relative(repositoryRoot, filename)
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..' &&
    !relative.split(path.sep).includes('node_modules')
}

/**
 * Returns the repository files that ran since `startCoverage`.
 *
 * @param {string} repositoryRoot
 * @returns {string[]|undefined}
 */
function takeCoverage (repositoryRoot) {
  const userDirectory = getEnvironmentVariable('NODE_V8_COVERAGE')
  if (!session && !userDirectory) return

  try {
    const scripts = session
      ? postSync(session, 'Profiler.takePreciseCoverage').result ?? []
      : readUserCoverage(userDirectory)

    const files = new Set()
    for (const script of scripts) {
      if (!script.url.startsWith('file://') && !path.isAbsolute(script.url)) continue
      if (!hasRun(script)) continue
      const filename = realpath(script.url.startsWith('file://') ? fileURLToPath(script.url) : script.url)
      if (isRepositoryFile(filename, repositoryRoot)) files.add(filename)
    }
    return [...files]
  } catch (error) {
    log.warn('Could not collect node:test code coverage: %s', error?.message)
  } finally {
    session?.disconnect()
    session = undefined
  }
}

module.exports = { startCoverage, takeCoverage }
