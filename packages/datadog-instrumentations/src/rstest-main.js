'use strict'

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const workerThreads = require('node:worker_threads')

const { channel } = require('dc-polyfill')

const { EMPTY_EFD_RETRY_POLICY } = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const log = require('../../dd-trace/src/log')
const {
  DYNAMIC_NAME_RE,
  TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE,
  getIsFaultyEarlyFlakeDetection,
  getTestSuitePath,
  isMarkedAsUnskippable,
  logAttemptToFixTestExecution,
  logTestOptimizationSummary,
  recordAttemptToFixExecution,
  recordTestManagementExecution,
} = require('../../dd-trace/src/plugins/util/test')
const {
  coverageReportCh,
  createSourceMapCoverageResolver,
  getRstestCommand,
  getRstestTestName,
  globPatternToRegExp,
  isRstestWorkerEntry,
  itrSkippedSuitesCh,
  knownTestsCh,
  libraryConfigCh,
  mapRstestStatus,
  modifiedFilesCh,
  normalizeFilePath,
  normalizeRstestError,
  parseWorkerInvalidExecArgvError,
  realpath,
  sessionConfigCh,
  sessionFinishCh,
  sessionStartCh,
  skippableSuitesCh,
  stripDatadogBootstrapFromExecArgv,
  stripDatadogBootstrapFromNodeOptions,
  stripFlagsFromExecArgv,
  stripFlagsFromNodeOptions,
  testErrorCh,
  testManagementTestsCh,
  testPassCh,
  testSkipCh,
  testStartCh,
  testSuiteErrorCh,
  testSuiteFinishCh,
  testSuiteStartCh,
} = require('./rstest-util')

const RSTEST_SETUP_FILE = path.join(__dirname, '..', '..', '..', 'ci', 'rstest-setup.mjs')
const RSTEST_WORKER_ENV = 'DD_RSTEST_WORKER'
const RSTEST_CONFIG_FILE_ENV = 'DD_RSTEST_CONFIG_FILE'
const RSTEST_SOURCEMAP_PLUGIN_NAME = 'datadog:rstest-tia-coverage-sourcemaps'
const KNOWN_BROWSER_NAMES = new Set(['chromium', 'firefox', 'webkit'])
const FATAL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGTSTP']
const MAX_WORKER_FLAG_STRIP_RETRIES = 32

const childProcessStartCh = channel('tracing:datadog:child_process:execution:start')

/** @type {WeakMap<object, object>} */
const activeRunStateByContext = new WeakMap()

let workerEnvRefCount = 0
let originalWorkerCtor = null
let wrappedWorkerCtor = null

/**
 * Returns the live process environment object for constructing worker launch environments.
 */
function getProcessEnv () {
  // eslint-disable-next-line eslint-rules/eslint-process-env
  return process.env
}

/**
 * Builds sanitized launch options for an Rstest worker (fork or worker_thread), stripping
 * Datadog preload flags from `NODE_OPTIONS` / `execArgv` and setting `DD_RSTEST_WORKER=1`
 * without mutating the host `process.env`.
 *
 * @param {Record<string, unknown>} existingOptions
 * @returns {{ options: Record<string, unknown>, rewroteNodeOptions: boolean, rewroteExecArgv: boolean }}
 */
function sanitizeRstestWorkerOptions (existingOptions) {
  const baseEnv = existingOptions.env && typeof existingOptions.env === 'object'
    ? /** @type {Record<string, string|undefined>} */ (existingOptions.env)
    : getProcessEnv()

  const nextEnv = { ...baseEnv }
  const originalNodeOptions = nextEnv.NODE_OPTIONS
  const strippedNodeOptions = stripDatadogBootstrapFromNodeOptions(originalNodeOptions)
  const rewroteNodeOptions = strippedNodeOptions !== originalNodeOptions
  if (strippedNodeOptions !== undefined) {
    nextEnv.NODE_OPTIONS = strippedNodeOptions
  }
  nextEnv[RSTEST_WORKER_ENV] = '1'

  const nextOptions = {
    ...existingOptions,
    env: nextEnv,
  }
  let rewroteExecArgv = false
  if (Array.isArray(existingOptions.execArgv)) {
    const strippedExecArgv = stripDatadogBootstrapFromExecArgv(existingOptions.execArgv)
    nextOptions.execArgv = strippedExecArgv
    rewroteExecArgv = strippedExecArgv !== existingOptions.execArgv
  } else if (Array.isArray(process.execArgv)) {
    const strippedHostExecArgv = stripDatadogBootstrapFromExecArgv(process.execArgv)
    if (strippedHostExecArgv.length !== process.execArgv.length) {
      nextOptions.execArgv = strippedHostExecArgv
      rewroteExecArgv = true
    }
  }
  return {
    options: nextOptions,
    rewroteNodeOptions,
    rewroteExecArgv,
  }
}

/**
 * Scopes `dd-trace` preload stripping exclusively to Rstest test worker launches
 * (`@rstest/core/dist/worker.*`) without mutating the host `process.env`, so
 * `globalSetup` and any Node services it spawns retain inherited preloads.
 *
 * @param {{ file?: string, callArgs?: unknown[], options?: object }} ctx
 */
function onChildProcessStart (ctx) {
  if (!ctx || !Array.isArray(ctx.callArgs) || !isRstestWorkerEntry(ctx.file)) {
    return
  }

  const optionsIndex = Array.isArray(ctx.callArgs[1]) ? 2 : 1
  const existingOptions = ctx.callArgs[optionsIndex] && typeof ctx.callArgs[optionsIndex] === 'object'
    ? /** @type {Record<string, unknown>} */ (ctx.callArgs[optionsIndex])
    : {}
  const { options: nextOptions } = sanitizeRstestWorkerOptions(existingOptions)

  ctx.callArgs[optionsIndex] = nextOptions
  ctx.options = nextOptions
}

function installWorkerThreadsIsolation () {
  if (wrappedWorkerCtor || typeof workerThreads.Worker !== 'function') return
  const BaseWorker = workerThreads.Worker
  originalWorkerCtor = BaseWorker
  wrappedWorkerCtor = new Proxy(BaseWorker, {
    construct (Target, args, newTarget) {
      const ctorTarget = newTarget === wrappedWorkerCtor ? Target : newTarget
      if (workerEnvRefCount > 0 && args.length > 0 && isRstestWorkerEntry(args[0])) {
        const existingOptions = args[1] && typeof args[1] === 'object'
          ? /** @type {Record<string, unknown>} */ (args[1])
          : {}
        const sanitized = sanitizeRstestWorkerOptions(existingOptions)
        let currentOptions = sanitized.options
        for (let attempt = 0; attempt <= MAX_WORKER_FLAG_STRIP_RETRIES; attempt++) {
          try {
            const nextArgs = [args[0], currentOptions, ...args.slice(2)]
            return Reflect.construct(Target, nextArgs, ctorTarget)
          } catch (err) {
            const rejected = parseWorkerInvalidExecArgvError(err)
            if (!rejected || attempt === MAX_WORKER_FLAG_STRIP_RETRIES) {
              throw err
            }
            if (
              rejected.target === 'nodeOptions' &&
              sanitized.rewroteNodeOptions &&
              currentOptions.env &&
              typeof currentOptions.env === 'object'
            ) {
              const currentEnv = /** @type {Record<string, string|undefined>} */ (currentOptions.env)
              const stripped = stripFlagsFromNodeOptions(currentEnv.NODE_OPTIONS, rejected.flags)
              if (!stripped.removed) throw err
              currentOptions = {
                ...currentOptions,
                env: { ...currentEnv, NODE_OPTIONS: stripped.value },
              }
              continue
            }
            if (
              rejected.target === 'execArgv' &&
              sanitized.rewroteExecArgv &&
              Array.isArray(currentOptions.execArgv)
            ) {
              const stripped = stripFlagsFromExecArgv(currentOptions.execArgv, rejected.flags)
              if (!stripped.removed) throw err
              currentOptions = {
                ...currentOptions,
                execArgv: stripped.value,
              }
              continue
            }
            throw err
          }
        }
      }
      return Reflect.construct(Target, args, ctorTarget)
    },
  })
  workerThreads.Worker = wrappedWorkerCtor
  syncBuiltinESMExports()
}

function uninstallWorkerThreadsIsolation () {
  if (!wrappedWorkerCtor || !originalWorkerCtor) return
  if (workerThreads.Worker === wrappedWorkerCtor) {
    workerThreads.Worker = originalWorkerCtor
    syncBuiltinESMExports()
  }
  wrappedWorkerCtor = null
  originalWorkerCtor = null
}

function enterWorkerEnvIsolation () {
  if (workerEnvRefCount === 0) {
    childProcessStartCh.subscribe(onChildProcessStart)
    installWorkerThreadsIsolation()
  }
  workerEnvRefCount++
}

function exitWorkerEnvIsolation () {
  workerEnvRefCount = Math.max(0, workerEnvRefCount - 1)
  if (workerEnvRefCount === 0) {
    childProcessStartCh.unsubscribe(onChildProcessStart)
    uninstallWorkerThreadsIsolation()
  }
}

/**
 * Promisifies a diagnostic-channel request/response call expecting an `onDone` callback.
 *
 * @template T
 * @param {{ hasSubscribers: boolean, publish: (payload: object) => void }} ch
 * @param {object} [payload]
 * @returns {Promise<T|undefined>}
 */
function publishAsync (ch, payload = {}) {
  if (!ch.hasSubscribers) return Promise.resolve()
  return new Promise((resolve) => {
    ch.publish({ ...payload, onDone: resolve })
  })
}

/**
 * Checks whether a glob pattern is negated (`!...`).
 *
 * @param {string} pattern
 */
function isNegatedPattern (pattern) {
  return typeof pattern === 'string' && pattern.startsWith('!')
}

/**
 * Recursively walks `rootDir`, collecting POSIX-relative file paths while skipping
 * excluded directories such as `node_modules` and `.git`.
 *
 * @param {string} rootDir
 * @param {RegExp[]} excludeRegexes
 * @returns {string[]}
 */
function walkProjectFiles (rootDir, excludeRegexes) {
  const results = []
  const stack = ['']

  while (stack.length > 0) {
    const relDir = stack.pop()
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir
    let entries
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      const name = entry.name
      if (name === 'node_modules' || name === '.git' || name === '.rstest-temp') continue
      const relPath = relDir ? `${relDir}/${name}` : name
      if (excludeRegexes.some(re => re.test(relPath))) continue
      if (entry.isDirectory()) {
        stack.push(relPath)
      } else if (entry.isFile()) {
        results.push(relPath)
      }
    }
  }

  return results
}

/**
 * Discovers candidate test files for a single Rstest project.
 *
 * @param {object} project
 * @param {string} rootPath
 * @param {string[]} [fileFilters]
 * @returns {string[]}
 */
function discoverProjectTestFiles (project, rootPath, fileFilters) {
  const projectRoot = project.rootPath || project.normalizedConfig?.root || rootPath
  const includePatterns = project.normalizedConfig?.include || []
  const includeSourcePatterns = project.normalizedConfig?.includeSource || []
  const excludePatterns = project.normalizedConfig?.exclude?.patterns || []

  const positiveIncludes = includePatterns.filter(p => typeof p === 'string' && !isNegatedPattern(p))
  const positiveSources = includeSourcePatterns.filter(p => typeof p === 'string' && !isNegatedPattern(p))
  if (!positiveIncludes.length && !positiveSources.length) return []

  const negatedIncludes = includePatterns
    .filter(p => typeof p === 'string' && isNegatedPattern(p))
    .map(p => globPatternToRegExp(p.slice(1)))
  const negatedSources = includeSourcePatterns
    .filter(p => typeof p === 'string' && isNegatedPattern(p))
    .map(p => globPatternToRegExp(p.slice(1)))

  const includeRegexes = positiveIncludes.map(globPatternToRegExp)
  const sourceRegexes = positiveSources.map(globPatternToRegExp)
  const excludeRegexes = excludePatterns
    .filter(p => typeof p === 'string' && !isNegatedPattern(p))
    .map(globPatternToRegExp)

  const files = new Set()
  for (const rel of walkProjectFiles(projectRoot, excludeRegexes)) {
    const absPath = path.resolve(projectRoot, rel)
    if (includeRegexes.some(re => re.test(rel)) && !negatedIncludes.some(re => re.test(rel))) {
      files.add(absPath)
      continue
    }
    if (sourceRegexes.some(re => re.test(rel)) && !negatedSources.some(re => re.test(rel))) {
      try {
        const content = fs.readFileSync(absPath, 'utf8')
        if (content.includes('import.meta.rstest')) {
          files.add(absPath)
        }
      } catch {}
    }
  }

  let discovered = [...files]
  if (Array.isArray(fileFilters) && fileFilters.length > 0) {
    const normalizedFilters = fileFilters.map(f => normalizeFilePath(f).toLowerCase())
    discovered = discovered.filter((absPath) => {
      const rel = normalizeFilePath(path.relative(rootPath, absPath)).toLowerCase()
      const full = normalizeFilePath(absPath).toLowerCase()
      return normalizedFilters.some(filter => rel.includes(filter) || full.includes(filter))
    })
  }

  return discovered
}

/**
 * Writes the per-run worker setup config JSON to a private temp directory.
 *
 * @param {object} payload
 * @returns {{ tempDir: string, configPath: string } | null}
 */
function writeWorkerConfigFile (payload) {
  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-'))
    const configPath = path.join(tempDir, 'config.json')
    fs.writeFileSync(configPath, JSON.stringify(payload), { mode: 0o600 })
    return { tempDir, configPath }
  } catch (err) {
    log.debug('Could not write Rstest setup config file: %s', err)
    return null
  }
}

/**
 * Removes the temporary directory holding the worker setup config file.
 *
 * @param {string|undefined} tempDir
 */
function cleanupTempDir (tempDir) {
  if (!tempDir) return
  try {
    fs.rmSync(tempDir, { recursive: true, force: true })
  } catch {}
}

let workerConfigUpdateSeq = 0

/**
 * Atomically replaces the existing worker config file via a sibling temporary file and
 * rename so concurrent workers calling `loadConfigSync()` never observe empty or truncated
 * JSON while EFD admission is refined mid-run.
 *
 * @param {string} configPath
 * @param {object} payload
 */
function updateWorkerConfigFile (configPath, payload) {
  if (!configPath) return
  const tmpPath = `${configPath}.${process.pid}.${++workerConfigUpdateSeq}.tmp`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 })
    fs.renameSync(tmpPath, configPath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {}
    log.debug('Could not update Rstest setup config file: %s', err)
  }
}

/**
 * Writes a tiny per-project setup marker file into the per-run temp directory so
 * `ci/rstest-setup.mjs` knows the exact active project index even when multiple
 * projects share the same root directory.
 *
 * @param {string} tempDir
 * @param {number} projectIndex
 * @returns {string | null}
 */
function writeProjectMarkerFile (tempDir, projectIndex) {
  if (!tempDir) return null
  try {
    const markerPath = path.join(tempDir, `dd-project-${projectIndex}.mjs`)
    fs.writeFileSync(
      markerPath,
      `globalThis[Symbol.for('dd-trace:rstest-project-index')] = ${projectIndex}\n`,
      { mode: 0o600 }
    )
    return markerPath
  } catch (err) {
    log.debug('Could not write Rstest project marker file: %s', err)
    return null
  }
}

/**
 * Writes a per-project setup orchestrator for `sequence.setupFiles: 'parallel'` that installs
 * Datadog wrappers before starting user setup files concurrently with `Promise.allSettled`.
 *
 * @param {string} tempDir
 * @param {number} projectIndex
 * @param {string} setupFilePath
 * @param {string[]} userSetupFiles
 * @returns {string | null}
 */
function writeParallelSetupOrchestratorFile (tempDir, projectIndex, setupFilePath, userSetupFiles) {
  if (!tempDir) return null
  try {
    const orchestratorPath = path.join(tempDir, `dd-parallel-setup-${projectIndex}.mjs`)
    let importLines = ''
    for (const filePath of userSetupFiles) {
      importLines += `  import(${JSON.stringify(filePath)}),\n`
    }
    const source = `globalThis[Symbol.for('dd-trace:rstest-project-index')] = ${projectIndex}\n` +
      `await import(${JSON.stringify(setupFilePath)})\n` +
      'const results = await Promise.allSettled([\n' +
      importLines +
      '])\n' +
      "const failure = results.find(r => r.status === 'rejected')\n" +
      'if (failure) throw failure.reason\n'
    fs.writeFileSync(orchestratorPath, source, { mode: 0o600 })
    return orchestratorPath
  } catch (err) {
    log.debug('Could not write Rstest parallel setup orchestrator file: %s', err)
    return null
  }
}

/**
 * Collects normalized paths of setup and globalSetup entries so entry-level TIA filtering
 * only inspects real test suite entries.
 *
 * @param {object} context
 * @param {object[]} projects
 * @param {Set<string>} extraNonTestPaths
 * @returns {Set<string>}
 */
function collectNonTestEntryPaths (context, projects, extraNonTestPaths) {
  const nonTestPaths = new Set(extraNonTestPaths)
  const addFiles = (files, baseDir) => {
    if (!files) return
    const list = Array.isArray(files) ? files : [files]
    for (const item of list) {
      if (typeof item !== 'string' || !item || item.startsWith('data:')) continue
      const resolved = path.isAbsolute(item) ? item : path.resolve(baseDir, item)
      nonTestPaths.add(normalizeFilePath(resolved))
    }
  }
  const rootDir = context.rootPath || process.cwd()
  addFiles(context.normalizedConfig?.setupFiles, rootDir)
  addFiles(context.normalizedConfig?.globalSetup, rootDir)
  for (const project of projects) {
    if (!project) continue
    const projRoot = project.rootPath || project.normalizedConfig?.root || rootDir
    addFiles(project.normalizedConfig?.setupFiles, projRoot)
    addFiles(project.normalizedConfig?.globalSetup, projRoot)
  }
  return nonTestPaths
}

/**
 * Extracts the filesystem entry path from an Rspack `config.entry` value.
 *
 * @param {unknown} entryValue
 * @returns {string | null}
 */
function extractEntryPath (entryValue) {
  if (typeof entryValue === 'string') return entryValue
  if (Array.isArray(entryValue) && typeof entryValue[0] === 'string') return entryValue[0]
  if (entryValue && typeof entryValue === 'object') {
    const imp = /** @type {{ import?: unknown }} */ (entryValue).import
    if (typeof imp === 'string') return imp
    if (Array.isArray(imp) && typeof imp[0] === 'string') return imp[0]
  }
  return null
}

/**
 * Returns whether Rstest's `--onlyFailures` selection is active for this run.
 * Mirrors Rstest's `runTests` / `nodeExecutor` scope guards.
 *
 * @param {object} context
 */
function isOnlyFailuresActive (context) {
  return Boolean(
    context?.normalizedConfig?.onlyFailures &&
    context.command !== 'watch' &&
    !context.relatedMode &&
    !context.normalizedConfig.testNamePattern &&
    (!Array.isArray(context.fileFilters) || context.fileFilters.length === 0)
  )
}

/**
 * Filters candidate per-project test entries using Rstest's sequence cache
 * (`node_modules/.cache/.rstest-results/results.json`), matching Rstest's
 * `applyOnlyFailuresSelection` semantics. Used on Rstest 0.12 where
 * `onTestRunStart` is invoked without a selected-files payload.
 *
 * @param {Map<string, Set<string>>} entriesByProject
 * @param {string} rootPath
 * @returns {string[]}
 */
function selectOnlyFailuresFromCache (entriesByProject, rootPath) {
  const allPaths = []
  for (const paths of entriesByProject.values()) {
    for (const p of paths) allPaths.push(p)
  }
  if (!rootPath || allPaths.length === 0) return allPaths

  let parsed
  try {
    const cacheFile = path.join(rootPath, 'node_modules', '.cache', '.rstest-results', 'results.json')
    parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  } catch {
    return allPaths
  }

  if (
    !parsed ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.files !== 'object' ||
    parsed.files === null
  ) {
    return allPaths
  }

  let failedCount = 0
  const selected = []
  for (const [projectName, paths] of entriesByProject.entries()) {
    let covered = false
    const failedForProject = []
    for (const absPath of paths) {
      const rel = path.relative(rootPath, absPath).replaceAll('\\', '/')
      const hint = parsed.files[`${projectName}\0${rel}`]
      if (hint !== undefined) {
        covered = true
        if (hint && hint.failed === true) {
          failedForProject.push(absPath)
        }
      }
    }
    if (covered) {
      failedCount += failedForProject.length
      for (const p of failedForProject) selected.push(p)
    } else {
      for (const p of paths) selected.push(p)
    }
  }

  return failedCount > 0 ? selected : allPaths
}

function isJsAssetFilename (file) {
  return typeof file === 'string' &&
    (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs'))
}

function addGroupJsFiles (group, target) {
  if (typeof group.getFiles === 'function') {
    for (const file of group.getFiles()) {
      if (isJsAssetFilename(file)) target.add(file)
    }
  } else if (group.chunks) {
    for (const chunk of group.chunks) {
      if (!chunk?.files) continue
      for (const file of chunk.files) {
        if (isJsAssetFilename(file)) target.add(file)
      }
    }
  }
}

/**
 * Collects JS/MJS/CJS asset filenames reachable from a compiled Rspack entrypoint,
 * separating initial (eagerly evaluated) entrypoint files from transitively imported
 * async chunks (while avoiding the shared runtime chunk's cross-entrypoint async chunks).
 *
 * @param {object} entrypoint
 * @returns {{ initialFiles: string[], asyncFiles: string[] }}
 */
function collectEntrypointJsFiles (entrypoint) {
  const initialFiles = new Set()
  const asyncFiles = new Set()

  if (entrypoint) {
    addGroupJsFiles(entrypoint, initialFiles)
  }

  const visited = new Set([entrypoint])
  const queue = []
  const enqueueChildren = (group) => {
    const children = typeof group?.getChildren === 'function'
      ? group.getChildren()
      : group?.childrenIterable
    if (children) {
      for (const child of children) {
        if (child && !visited.has(child)) {
          visited.add(child)
          queue.push(child)
        }
      }
    }
  }
  enqueueChildren(entrypoint)

  while (queue.length > 0) {
    const group = queue.shift()
    if (!group) continue
    addGroupJsFiles(group, asyncFiles)
    enqueueChildren(group)
  }

  const epChunk = typeof entrypoint?.getEntrypointChunk === 'function'
    ? entrypoint.getEntrypointChunk()
    : null
  const rtChunk = typeof entrypoint?.getRuntimeChunk === 'function'
    ? entrypoint.getRuntimeChunk()
    : null
  if (epChunk && epChunk !== rtChunk && typeof epChunk.getAllAsyncChunks === 'function') {
    for (const asyncChunk of epChunk.getAllAsyncChunks()) {
      if (!asyncChunk?.files) continue
      for (const file of asyncChunk.files) {
        if (isJsAssetFilename(file)) asyncFiles.add(file)
      }
    }
  }

  for (const file of initialFiles) {
    asyncFiles.delete(file)
  }

  return {
    initialFiles: [...initialFiles],
    asyncFiles: [...asyncFiles],
  }
}

/**
 * Resolves the compiled output roots (`output.distPath.root`) configured across the run
 * so worker V8 coverage filtering can retain compiled test bundles even when emitted
 * under `node_modules`.
 *
 * @param {object} context
 * @param {object[]} projects
 * @returns {string[]}
 */
function collectCompiledOutputRoots (context, projects) {
  const roots = new Set()
  const addRoot = (distPath, baseDir) => {
    const raw = typeof distPath === 'string' ? distPath : distPath?.root
    if (typeof raw !== 'string' || !raw) return
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw)
    roots.add(normalizeFilePath(resolved))
  }
  const rootDir = context.rootPath || process.cwd()
  addRoot(context.normalizedConfig?.output?.distPath, rootDir)
  for (const project of projects) {
    if (!project) continue
    const projRoot = project.rootPath || project.normalizedConfig?.root || rootDir
    addRoot(project.normalizedConfig?.output?.distPath, projRoot)
  }
  return [...roots]
}

function doesEnvironmentBelongToProject (envName, ownerProject, context) {
  if (!ownerProject || !envName) return true
  const ownerEnv = ownerProject.environmentName || ownerProject.name || ''
  const ownerName = ownerProject.name || ''
  if ((ownerEnv && envName === ownerEnv) || (ownerName && envName === ownerName)) {
    return true
  }
  const liveProjects = Array.isArray(context?.projects) ? context.projects : []
  const matched = liveProjects.find(
    p => p && (p.environmentName === envName || p.name === envName)
  )
  if (matched) {
    const srcEnv = matched._environmentGroup?.sourceEnvironmentName
    const srcName = matched._environmentGroup?.sourceProjectName
    return Boolean((ownerEnv && srcEnv === ownerEnv) || (ownerName && srcName === ownerName))
  }
  return Boolean(ownerEnv && envName.startsWith(`${ownerEnv}-environment-`))
}

function getCoverageScopesForProject (project, reportedProjectName) {
  const scopes = []
  const add = (value) => {
    if (typeof value === 'string' && value && !scopes.includes(value)) {
      scopes.push(value)
    }
  }
  add(project?.environmentName)
  add(project?.name)
  add(reportedProjectName)
  add(project?._environmentGroup?.sourceEnvironmentName)
  add(project?._environmentGroup?.sourceProjectName)
  return scopes
}

/**
 * Creates an Rsbuild plugin that:
 * 1. Filters TIA-skippable suites directly out of Rstest's resolved `config.entry`
 *    (preserving native sharding, `includeSource`, `blob` reporter, and literal filenames).
 * 2. Refines the EFD faulty-session threshold from Rstest's authoritative shard entries
 *    before workers spawn.
 * 3. Captures compiled JS assets and source maps for TIA V8 code coverage resolution.
 *
 * @param {{
 *   context: object,
 *   projects: object[],
 *   runState: object,
 *   coverageResolver: ReturnType<typeof createSourceMapCoverageResolver>,
 *   nonTestPaths: Set<string>,
 *   parallelWrappedSetupByProject?: Map<object, Set<string>>,
 *   tempConfig: { tempDir: string, configPath: string } | null,
 *   workerConfigPayload: object,
 *   earlyFlakeDetectionFaultyThreshold?: number,
 * }} opts
 */
function createTestOptimizationPlugin ({
  context,
  projects,
  runState,
  coverageResolver,
  nonTestPaths,
  parallelWrappedSetupByProject,
  tempConfig,
  workerConfigPayload,
  earlyFlakeDetectionFaultyThreshold,
}) {
  return {
    name: RSTEST_SOURCEMAP_PLUGIN_NAME,
    setup (api) {
      if (
        parallelWrappedSetupByProject &&
        parallelWrappedSetupByProject.size > 0 &&
        typeof api.transform === 'function'
      ) {
        for (const [ownerProject, pathSet] of parallelWrappedSetupByProject.entries()) {
          if (!pathSet || pathSet.size === 0) continue
          api.transform({
            test: (resourcePath) => {
              if (typeof resourcePath !== 'string' || !resourcePath) return false
              if (pathSet.has(normalizeFilePath(resourcePath))) return true
              return pathSet.has(normalizeFilePath(realpath(resourcePath)))
            },
          }, ({ code, environment }) => {
            if (environment?.name && !doesEnvironmentBelongToProject(environment.name, ownerProject, context)) {
              return { code }
            }
            return {
              code: `${code}\n` +
                'if (typeof __webpack_require__ !== \'undefined\' && ' +
                'typeof __webpack_require__.rstest_register_setup_id === \'function\' && ' +
                'typeof __webpack_module__ !== \'undefined\' && __webpack_module__.id != null) {\n' +
                '  __webpack_require__.rstest_register_setup_id(__webpack_module__.id);\n' +
                '}\n',
            }
          })
        }
      }
      if (runState.isSuitesSkippingEnabled || runState.isEarlyFlakeDetectionEnabled) {
        api.modifyRspackConfig({
          order: 'post',
          handler: (config, { environment }) => {
            try {
              const liveProjects = Array.isArray(context.projects) && context.projects.length > 0
                ? context.projects
                : projects
              const envName = environment?.name || '__default__'
              const matchedProject = liveProjects.find(
                p => p && (p.environmentName === envName || p.name === envName)
              ) || projects.find(
                p => p && (p.environmentName === envName || p.name === envName)
              )
              const projectName = matchedProject?.name ||
                (envName === '__default__' ? '' : envName) ||
                (liveProjects.length === 1 ? liveProjects[0]?.name : '') ||
                envName
              const entry = config?.entry
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return

              for (const [entryKey, entryValue] of Object.entries(entry)) {
                const absPath = extractEntryPath(entryValue)
                if (!absPath) continue
                const normalized = normalizeFilePath(absPath)
                if (
                  nonTestPaths.has(normalized) ||
                  normalized.includes('/.rstest-temp/') ||
                  normalized.includes('/.rstest-virtual/')
                ) {
                  continue
                }

                const envEntryKey = `${envName}\0${entryKey}`
                const isFirstSeen = !runState.seenEntryKeys.has(envEntryKey)
                const projectStatsKey = matchedProject || projectName || envName
                let projectStats = runState.tiaProjectStats.get(projectStatsKey)
                if (!projectStats) {
                  projectStats = { project: matchedProject || null, candidates: 0, skipped: 0 }
                  runState.tiaProjectStats.set(projectStatsKey, projectStats)
                }
                if (isFirstSeen) {
                  runState.seenEntryKeys.add(envEntryKey)
                  runState.totalShardCandidateFiles++
                  projectStats.candidates++
                }

                const suitePath = getTestSuitePath(absPath, runState.repositoryRoot)

                if (
                  runState.isSuitesSkippingEnabled &&
                  !context.normalizedConfig?.onlyFailures &&
                  runState.skippableSuitesSet.size > 0
                ) {
                  const isUnskippable = isMarkedAsUnskippable({ path: absPath })
                  if (isUnskippable) {
                    runState.unskippableSuites.add(absPath)
                  }
                  if (runState.skippableSuitesSet.has(suitePath)) {
                    if (isUnskippable) {
                      runState.forcedToRunSuites.add(absPath)
                    } else {
                      delete entry[entryKey]
                      if (isFirstSeen) {
                        runState.skippedSuitesList.push(suitePath)
                        projectStats.skipped++
                      }
                      continue
                    }
                  }
                }

                runState.selectedShardSuites.add(suitePath)
                let projectEntries = runState.selectedEntriesByProject.get(projectName)
                if (!projectEntries) {
                  projectEntries = new Set()
                  runState.selectedEntriesByProject.set(projectName, projectEntries)
                }
                projectEntries.add(absPath)
              }

              if (runState.isEarlyFlakeDetectionEnabled && runState.selectedShardSuites.size > 0) {
                const candidateSuites = isOnlyFailuresActive(context)
                  ? [
                      ...new Set(
                        selectOnlyFailuresFromCache(runState.selectedEntriesByProject, context.rootPath)
                          .map(p => getTestSuitePath(p, runState.repositoryRoot))
                      ),
                    ]
                  : [...runState.selectedShardSuites]
                const faulty = getIsFaultyEarlyFlakeDetection(
                  candidateSuites,
                  runState.knownTests,
                  earlyFlakeDetectionFaultyThreshold
                )
                if (faulty !== runState.isEarlyFlakeDetectionFaulty) {
                  runState.isEarlyFlakeDetectionFaulty = faulty
                  workerConfigPayload.isEarlyFlakeDetectionFaulty = faulty
                  if (tempConfig) {
                    updateWorkerConfigFile(tempConfig.configPath, workerConfigPayload)
                  }
                }
              }
            } catch (err) {
              log.debug('Failed to apply Rstest entry-level Test Optimization filtering: %s', err)
            }
          },
        })

        api.onBeforeCreateCompiler(() => {
          if (runState.skippedSuitesList.length === 0) return

          const liveProjects = Array.isArray(context.projects) && context.projects.length > 0
            ? context.projects
            : projects
          const hasBrowserProjects = liveProjects.some(p => p?.normalizedConfig?.browser?.enabled)
          let hasUnmatchedAllSkippedProject = false

          for (const stats of runState.tiaProjectStats.values()) {
            if (stats.candidates > 0 && stats.skipped >= stats.candidates) {
              const targetProject = stats.project
              if (targetProject) {
                if (!targetProject.normalizedConfig?.browser?.enabled) {
                  if (targetProject.normalizedConfig) {
                    targetProject.normalizedConfig.passWithNoTests = true
                  }
                  if (targetProject.runtimeConfig) {
                    targetProject.runtimeConfig.passWithNoTests = true
                  }
                }
              } else {
                hasUnmatchedAllSkippedProject = true
              }
            }
          }

          if (runState.skippedSuitesList.length > runState.publishedSkippedSuiteCount) {
            const newSkippedSuites = runState.skippedSuitesList.slice(runState.publishedSkippedSuiteCount)
            runState.publishedSkippedSuiteCount = runState.skippedSuitesList.length
            runState.numSkippedSuites = runState.skippedSuitesList.length
            runState.isSuitesSkipped = true
            itrSkippedSuitesCh.publish({
              skippedSuites: newSkippedSuites,
              itrCorrelationId: runState.itrCorrelationId,
              frameworkVersion: runState.frameworkVersion,
              testCommand: runState.testCommand,
              testSessionSpan: runState.testSessionSpan,
              testModuleSpan: runState.testModuleSpan,
              checkoutContext: runState.checkoutContext,
            })
          }

          if (
            !hasBrowserProjects &&
            runState.totalShardCandidateFiles > 0 &&
            runState.skippedSuitesList.length >= runState.totalShardCandidateFiles
          ) {
            const wasAlreadyAllSkipped = runState.allSuitesSkippedByTia
            runState.allSuitesSkippedByTia = true
            if (context.normalizedConfig) {
              context.normalizedConfig.passWithNoTests = true
            }
            if (hasUnmatchedAllSkippedProject) {
              for (const project of liveProjects) {
                if (project?.normalizedConfig?.browser?.enabled) continue
                if (project?.normalizedConfig) {
                  project.normalizedConfig.passWithNoTests = true
                }
                if (project?.runtimeConfig) {
                  project.runtimeConfig.passWithNoTests = true
                }
              }
            }
            if (!wasAlreadyAllSkipped) {
              // eslint-disable-next-line no-console
              console.log(TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE)
            }
          }
        })
      }

      if (runState.isCodeCoverageEnabled) {
        api.onAfterEnvironmentCompile(({ stats, environment }) => {
          try {
            const compilation = stats?.compilation
            const outputPath = compilation?.outputOptions?.path
            const assets = compilation?.assets
            if (!outputPath || !assets) return
            const envScope = environment?.name || compilation?.name || undefined
            const liveProjects = Array.isArray(context.projects) && context.projects.length > 0
              ? context.projects
              : projects
            const matchedProject = envScope
              ? (
                  liveProjects.find(p => p && (p.environmentName === envScope || p.name === envScope)) ||
                  projects.find(p => p && (p.environmentName === envScope || p.name === envScope))
                )
              : (liveProjects.length === 1 ? liveProjects[0] : undefined)
            const compilerContext =
              (typeof compilation?.compiler?.context === 'string' && compilation.compiler.context) ||
              (typeof compilation?.options?.context === 'string' && compilation.options.context) ||
              (typeof environment?.config?.root === 'string' && environment.config.root) ||
              matchedProject?.rootPath ||
              matchedProject?.normalizedConfig?.root ||
              context?.rootPath ||
              undefined

            const assetNames = Object.keys(assets)
            for (const assetName of assetNames) {
              if (!assetName.endsWith('.js') && !assetName.endsWith('.mjs') && !assetName.endsWith('.cjs')) {
                continue
              }
              const jsAsset = assets[assetName]
              if (!jsAsset || typeof jsAsset.source !== 'function') continue
              const rawCode = jsAsset.source()
              const code = typeof rawCode === 'string' ? rawCode : rawCode.toString('utf8')

              let rawMap = null
              const mapAsset = assets[`${assetName}.map`]
              if (mapAsset && typeof mapAsset.source === 'function') {
                const mapContent = mapAsset.source()
                rawMap = typeof mapContent === 'string' ? mapContent : mapContent.toString('utf8')
              }

              const distPath = path.join(outputPath, assetName)
              coverageResolver.registerAsset(distPath, code, rawMap, compilerContext)
            }

            // Map each compiled test entrypoint to its emitted JS assets (keeping eager initial
            // chunks separate from async chunks so runtime V8 coverage excludes unexecuted lazy imports).
            const entryOptions = compilation?.options?.entry
            const entrypoints = compilation?.entrypoints
            if (entryOptions && entrypoints && typeof entrypoints.entries === 'function') {
              for (const [entryName, entrypoint] of entrypoints.entries()) {
                const entryDesc = entryOptions[entryName]
                const imports = Array.isArray(entryDesc?.import)
                  ? entryDesc.import
                  : typeof entryDesc === 'string'
                    ? [entryDesc]
                    : []
                const testFilePath = imports[0]
                if (typeof testFilePath !== 'string') continue
                const { initialFiles, asyncFiles } = collectEntrypointJsFiles(entrypoint)
                const initialDistPaths = initialFiles.map(f => path.join(outputPath, f))
                const asyncDistPaths = asyncFiles.map(f => path.join(outputPath, f))
                coverageResolver.registerEntryAssets(testFilePath, initialDistPaths, envScope, asyncDistPaths)
              }
            }
          } catch (err) {
            log.debug('Failed to capture Rstest source maps for TIA coverage: %s', err)
          }
        })
      }
    },
  }
}

/**
 * Extracts the browser name from a browser instance config object (supporting both
 * Rstest 1.0 `browserName` and legacy `browser` fields).
 *
 * @param {object|undefined} instance
 * @returns {string|undefined}
 */
function getInstanceBrowserName (instance) {
  if (typeof instance?.browserName === 'string' && instance.browserName) {
    return instance.browserName
  }
  if (typeof instance?.browser === 'string' && instance.browser) {
    return instance.browser
  }
}

/**
 * Resolves the effective instance label (`instances[].name`, defaulting to `browserName`).
 *
 * @param {object|undefined} instance
 * @returns {string|undefined}
 */
function getInstanceLabel (instance) {
  if (typeof instance?.name === 'string' && instance.name) {
    return instance.name
  }
  return getInstanceBrowserName(instance)
}

/**
 * Builds browser context tags for a matched browser project and optional instance.
 *
 * @param {object|undefined} project
 * @param {{ instance?: object, reportedProjectName?: string, fallbackBrowserName?: string }} [opts]
 */
function getBrowserContextForProject (project, opts = {}) {
  const browserCfg = project?.normalizedConfig?.browser
  if (!browserCfg?.enabled) {
    return { isBrowserMode: false }
  }
  const driver = typeof browserCfg.provider === 'string'
    ? browserCfg.provider
    : browserCfg.provider?.name || 'playwright'
  const firstInstance = Array.isArray(browserCfg.instances) ? browserCfg.instances[0] : undefined
  const browserName = getInstanceBrowserName(opts.instance) ||
    opts.fallbackBrowserName ||
    getInstanceBrowserName(firstInstance || browserCfg) ||
    'chromium'

  return {
    isBrowserMode: true,
    browserDriver: driver,
    browserName,
    browserProjectName: opts.reportedProjectName || project?.name,
  }
}

/**
 * Resolves the owning project and browser context from a reported Rstest project label
 * (such as `'web'` or `'web (firefox)'` / `'web (mobile)'` for multi-browser projects),
 * never falling back to a Node project when a browser instance label is reported.
 *
 * @param {string|undefined} reportedProjectName
 * @param {object} context
 * @param {Map<string, object>} projectsByName
 */
function resolveBrowserContextForReportedProject (reportedProjectName, context, projectsByName) {
  const liveProjects = Array.isArray(context.projects) ? context.projects : []
  for (const project of liveProjects) {
    if (project?.name && !projectsByName.has(project.name)) {
      projectsByName.set(project.name, project)
    }
  }

  if (reportedProjectName) {
    const exactProject = projectsByName.get(reportedProjectName) ||
      liveProjects.find(p => p?.name === reportedProjectName)
    if (exactProject) {
      return getBrowserContextForProject(exactProject, { reportedProjectName })
    }

    // Rstest formats named or multi-instance browser labels as `<projectName> (<instanceName>)`.
    if (reportedProjectName.endsWith(')')) {
      for (const project of liveProjects) {
        if (!project?.name || !project.normalizedConfig?.browser?.enabled) continue
        const prefix = `${project.name} (`
        if (!reportedProjectName.startsWith(prefix)) continue
        const instanceLabel = reportedProjectName.slice(prefix.length, -1)
        const instances = Array.isArray(project.normalizedConfig.browser.instances) &&
          project.normalizedConfig.browser.instances.length > 0
          ? project.normalizedConfig.browser.instances
          : [project.normalizedConfig.browser]
        const matchedInstance = instances.find(inst => getInstanceLabel(inst) === instanceLabel)
        if (matchedInstance) {
          return getBrowserContextForProject(project, {
            instance: matchedInstance,
            reportedProjectName,
          })
        }
        const fallbackBrowserName = KNOWN_BROWSER_NAMES.has(instanceLabel) ? instanceLabel : undefined
        return getBrowserContextForProject(project, {
          reportedProjectName,
          fallbackBrowserName,
        })
      }
    }

    // Unknown project name: only treat as browser if every project in the run is a browser project.
    if (liveProjects.length > 0 && liveProjects.every(p => p?.normalizedConfig?.browser?.enabled)) {
      return getBrowserContextForProject(liveProjects[0], { reportedProjectName })
    }
    return { isBrowserMode: false }
  }

  return getBrowserContextForProject(liveProjects[0])
}

/**
 * Computes the `test.final_status` for an attempt in a multi-attempt sequence.
 *
 * @param {Array<{ status: string }>} attempts
 * @param {{
 *   mode?: string,
 *   runnerFailed?: boolean,
 *   isQuarantined?: boolean,
 *   isDisabled?: boolean,
 *   isAttemptToFix?: boolean,
 *   mustFail?: boolean,
 * }} props
 */
function computeFinalStatus (attempts, props) {
  if (props.isDisabled && !props.isAttemptToFix && !props.mustFail) {
    return 'skip'
  }
  if (!attempts.length) return 'pass'

  const lastStatus = attempts.at(-1).status
  const anyPassed = attempts.some(a => a.status === 'pass')
  const allPassed = attempts.every(a => a.status === 'pass')

  if (props.isAttemptToFix) {
    return allPassed ? 'pass' : 'fail'
  }
  if (props.mode === 'efd' || props.mode === 'atr') {
    if (anyPassed && !props.runnerFailed) return 'pass'
  } else if (lastStatus === 'pass' && !props.runnerFailed) {
    return 'pass'
  }
  if (props.isQuarantined && !props.mustFail && (lastStatus === 'fail' || props.runnerFailed)) {
    return 'skip'
  }
  return props.runnerFailed ? 'fail' : lastStatus
}

/**
 * Normalizes a `knownTests` response for the `rstest` module into `{ [suite]: string[] }`.
 *
 * @param {Record<string, Record<string, string[]>> | undefined} knownTestsByModule
 */
function extractKnownTestsForRstest (knownTestsByModule) {
  if (!knownTestsByModule || typeof knownTestsByModule !== 'object') return {}
  return knownTestsByModule.rstest || {}
}

/**
 * Normalizes a `testManagementTests` response for the `rstest` module into
 * `{ [suite]: { [testName]: { isQuarantined, isDisabled, isAttemptToFix } } }`.
 *
 * @param {Record<string, Record<string, Record<string, object>>> | undefined} tmTestsByModule
 */
function extractTestManagementForRstest (tmTestsByModule) {
  if (!tmTestsByModule || typeof tmTestsByModule !== 'object') return {}
  const moduleEntry = tmTestsByModule.rstest
  if (!moduleEntry || typeof moduleEntry !== 'object') return {}
  const suites = moduleEntry.suites && typeof moduleEntry.suites === 'object'
    ? moduleEntry.suites
    : moduleEntry

  const normalized = {}
  for (const [suite, suiteObj] of Object.entries(suites)) {
    if (!suiteObj || typeof suiteObj !== 'object') continue
    const tests = suiteObj.tests && typeof suiteObj.tests === 'object'
      ? suiteObj.tests
      : suiteObj
    const suiteEntry = {}
    for (const [testName, props] of Object.entries(tests)) {
      if (!props || typeof props !== 'object') continue
      suiteEntry[testName] = {
        isQuarantined: Boolean(props.properties?.quarantined),
        isDisabled: Boolean(props.properties?.disabled),
        isAttemptToFix: Boolean(props.properties?.attempt_to_fix),
      }
    }
    normalized[suite] = suiteEntry
  }
  return normalized
}

/**
 * Builds a lookup map of `{ [relativeSuitePath]: true }` from modified files returned by git diff.
 *
 * @param {Record<string, unknown> | string[] | undefined} modifiedFiles
 * @param {string} repositoryRoot
 */
function normalizeModifiedFilesMap (modifiedFiles, repositoryRoot) {
  const result = {}
  if (!modifiedFiles) return result
  if (Array.isArray(modifiedFiles)) {
    for (const file of modifiedFiles) {
      if (typeof file === 'string' && file) {
        const resolved = path.isAbsolute(file) ? file : path.resolve(repositoryRoot, file)
        result[getTestSuitePath(resolved, repositoryRoot)] = true
      }
    }
    return result
  }
  if (typeof modifiedFiles === 'object') {
    for (const file of Object.keys(modifiedFiles)) {
      const resolved = path.isAbsolute(file) ? file : path.resolve(repositoryRoot, file)
      result[getTestSuitePath(resolved, repositoryRoot)] = true
    }
  }
  return result
}

function getRetryReasonForAttempt (mode, attemptIdx) {
  if (attemptIdx <= 0) return
  if (mode === 'atf') return 'attempt_to_fix'
  if (mode === 'efd') return 'early_flake_detection'
  if (mode === 'atr') return 'auto_test_retry'
  return 'external'
}

function normalizedErrorMessage (err) {
  if (!err) return ''
  if (typeof err === 'string') return err
  if (typeof err.message === 'string') return err.message
  return ''
}

function runnerErrorsMatch (recordedErr, runnerErr) {
  if (!recordedErr || !runnerErr) return false
  const recMsg = normalizedErrorMessage(recordedErr)
  const runMsg = normalizedErrorMessage(runnerErr)
  if (!recMsg || !runMsg || recMsg !== runMsg) return false
  const recName = typeof recordedErr.name === 'string' ? recordedErr.name : ''
  const runName = typeof runnerErr.name === 'string' ? runnerErr.name : ''
  return !recName || !runName || recName === runName
}

function applyMatchedRetryError (group, retryIdx, matchedErr, mode, firstRecordedStart, synthesizeWhenMissing = false) {
  if (!matchedErr && !synthesizeWhenMissing) return false
  const existing = group.byRetry.get(retryIdx)
  if (!existing) {
    const synthesized = {
      startTime: group.attempts[0]?.startTime ?? firstRecordedStart,
      finishTime: group.attempts[0]?.startTime ?? firstRecordedStart,
      status: 'fail',
      error: matchedErr,
      retryIndex: retryIdx,
      runnerRetryCount: retryIdx,
      retryReason: getRetryReasonForAttempt(mode, retryIdx),
    }
    group.attempts.push(synthesized)
    group.byRetry.set(retryIdx, synthesized)
    return true
  }
  if (existing.status !== 'fail') {
    existing.status = 'fail'
    if (matchedErr) {
      existing.error = matchedErr
    }
    return true
  }
  return false
}

function getAttemptRetryKey (attempt, fallbackIdx) {
  if (Number.isInteger(attempt.runnerRetryCount)) return attempt.runnerRetryCount
  return Number.isInteger(attempt.retryIndex) ? attempt.retryIndex : fallbackIdx
}

/**
 * Reconciles worker-recorded body/hook attempt entries with runner-level `retryErrors` /
 * `errors` (e.g. setup failures from unwrapped hooks/fixtures before a passing native retry,
 * or post-body `onTestFinished` failures after a passing body) scoped per native repeat so
 * earlier repeats do not mask later repeats' retry indices.
 *
 * @param {Array<object>} recordedAttempts
 * @param {object} result
 * @param {string} mode
 * @param {boolean} runnerFailed
 * @returns {Array<object>}
 */
function reconcileRunnerRetryAttempts (recordedAttempts, result, mode, runnerFailed) {
  const runnerRetryErrors = Array.isArray(result.retryErrors) ? result.retryErrors : []
  const runnerErrors = Array.isArray(result.errors) ? result.errors : []
  const indexedRunnerErrors = runnerFailed
    ? runnerErrors.filter(e => e && typeof e.retryCount === 'number' && Number.isInteger(e.retryCount))
    : []
  const unindexedTerminalError = runnerFailed
    ? runnerErrors.find(e => e && !(typeof e.retryCount === 'number' && Number.isInteger(e.retryCount)))
    : undefined
  const sourceErrors = runnerFailed
    ? [...runnerRetryErrors, ...indexedRunnerErrors]
    : runnerRetryErrors

  if (sourceErrors.length === 0 && !unindexedTerminalError) {
    return recordedAttempts
  }

  const hasExplicitRepeatIndex = recordedAttempts.some(a => Number.isInteger(a.repeatIndex))
  /** @type {Array<{ attempts: Array<object>, byRetry: Map<number, object>, maxRetry: number }>} */
  const groups = []
  let prevRetryKey = -1
  let prevRepeatIndex = null

  for (let i = 0; i < recordedAttempts.length; i++) {
    const attempt = { ...recordedAttempts[i] }
    const retryKey = getAttemptRetryKey(attempt, i)
    const repeatIndex = Number.isInteger(attempt.repeatIndex) ? attempt.repeatIndex : null
    const startsNewGroup = groups.length === 0 || (
      hasExplicitRepeatIndex
        ? repeatIndex !== prevRepeatIndex
        : retryKey <= prevRetryKey
    )
    if (startsNewGroup) {
      groups.push({ attempts: [], byRetry: new Map(), maxRetry: -1 })
    }
    const group = groups.at(-1)
    group.attempts.push(attempt)
    if (!group.byRetry.has(retryKey)) {
      group.byRetry.set(retryKey, attempt)
    }
    if (retryKey > group.maxRetry) {
      group.maxRetry = retryKey
    }
    prevRetryKey = retryKey
    prevRepeatIndex = repeatIndex
  }

  const indexedErrors = []
  const unindexedErrors = []
  for (const err of sourceErrors) {
    if (!err) continue
    if (typeof err.retryCount === 'number' && Number.isInteger(err.retryCount)) {
      indexedErrors.push(err)
    } else {
      unindexedErrors.push(err)
    }
  }

  // Dynamic ATR / EFD / quarantined runs intentionally short-circuit surplus runner retries
  // after exhausting their budget (rethrowing the saved error so Rstest marks the task failed).
  // Never synthesize those surplus retries as extra Datadog test attempts.
  const isShortCircuitStopped = Boolean(result.meta?.__ddTestOptStopAfterCurrentAttempt)
  const firstRecordedStart = recordedAttempts[0]?.startTime ?? Date.now()
  let mutated = false

  if (runnerFailed) {
    // When the runner failed, `result.errors` belongs solely to the final (failing) repeat.
    const lastGroup = groups.at(-1)
    const lastAttempt = lastGroup?.attempts.at(-1)
    const lastGroupCleanlyPassed = Boolean(
      lastAttempt &&
      lastAttempt.status === 'pass' &&
      lastAttempt.hasOnTestFailedHook &&
      indexedErrors.length > 0
    )

    const targetGroup = lastGroupCleanlyPassed
      ? (() => {
          const newGroup = { attempts: [], byRetry: new Map(), maxRetry: -1 }
          groups.push(newGroup)
          return newGroup
        })()
      : lastGroup

    if (targetGroup) {
      const seenErrorRetries = new Set()
      for (const err of indexedErrors) {
        const retryIdx = err.retryCount
        if (seenErrorRetries.has(retryIdx)) continue
        seenErrorRetries.add(retryIdx)

        if (!lastGroupCleanlyPassed && isShortCircuitStopped && retryIdx > targetGroup.maxRetry) {
          continue
        }

        const existing = targetGroup.byRetry.get(retryIdx)
        if (!existing) {
          const synthesized = {
            startTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
            finishTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
            status: 'fail',
            error: err,
            retryIndex: retryIdx,
            runnerRetryCount: retryIdx,
            retryReason: getRetryReasonForAttempt(mode, retryIdx),
          }
          targetGroup.attempts.push(synthesized)
          targetGroup.byRetry.set(retryIdx, synthesized)
          if (retryIdx > targetGroup.maxRetry) targetGroup.maxRetry = retryIdx
          mutated = true
        } else if (existing.status !== 'fail') {
          existing.status = 'fail'
          existing.error = err
          mutated = true
        }
      }

      if (!isShortCircuitStopped) {
        const runnerRetryCount = typeof result.retryCount === 'number' && result.retryCount > 0 ? result.retryCount : 0
        if (unindexedTerminalError && runnerRetryCount > 0 && !targetGroup.byRetry.has(runnerRetryCount)) {
          const synthesizedTerminal = {
            startTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
            finishTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
            status: 'fail',
            error: unindexedTerminalError,
            retryIndex: runnerRetryCount,
            runnerRetryCount,
            retryReason: getRetryReasonForAttempt(mode, runnerRetryCount),
          }
          targetGroup.attempts.push(synthesizedTerminal)
          targetGroup.byRetry.set(runnerRetryCount, synthesizedTerminal)
          if (runnerRetryCount > targetGroup.maxRetry) targetGroup.maxRetry = runnerRetryCount
          mutated = true
        }

        if (unindexedErrors.length > 0) {
          const totalCurrentCount = groups.reduce((acc, g) => acc + g.attempts.length, 0)
          const expectedMinCount = groups.length + runnerRetryCount
          const remainingGap = Math.max(0, expectedMinCount - totalCurrentCount)
          const toAdd = Math.min(remainingGap, unindexedErrors.length)
          let nextIdx = 0
          for (let i = 0; i < toAdd; i++) {
            while (targetGroup.byRetry.has(nextIdx)) nextIdx++
            const selectedError = unindexedErrors.length === runnerRetryCount && nextIdx < unindexedErrors.length
              ? unindexedErrors[nextIdx]
              : unindexedErrors[i]
            const synthesized = {
              startTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
              finishTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
              status: 'fail',
              error: selectedError,
              retryIndex: nextIdx,
              runnerRetryCount: nextIdx,
              retryReason: getRetryReasonForAttempt(mode, nextIdx),
            }
            targetGroup.attempts.push(synthesized)
            targetGroup.byRetry.set(nextIdx, synthesized)
            if (nextIdx > targetGroup.maxRetry) targetGroup.maxRetry = nextIdx
            nextIdx++
            mutated = true
          }
        }
      }
    }
  } else {
    // Runner passed: every repeat `g` ended with a pass at `g.maxRetry`, so every prior retry
    // index `0 .. g.maxRetry - 1` within repeat `g` necessarily failed at the runner level.
    // Partition `indexedErrors` into monotonic chunks (starting a new chunk whenever `retryCount`
    // returns to 0 after seeing a `retryCount > 0`) and align them against failing repeat groups
    // so duplicate errors emitted by one repeat never consume another repeat's error.
    /** @type {Array<{ zeros: Array<object>, byRetry: Map<number, Array<object>> }>} */
    const errorChunks = []
    for (const err of indexedErrors) {
      const retryIdx = err.retryCount
      if (retryIdx === 0) {
        const lastChunk = errorChunks.at(-1)
        if (!lastChunk || lastChunk.byRetry.size > 0) {
          errorChunks.push({ zeros: [err], byRetry: new Map() })
        } else {
          lastChunk.zeros.push(err)
        }
      } else {
        let lastChunk = errorChunks.at(-1)
        if (!lastChunk) {
          lastChunk = { zeros: [], byRetry: new Map() }
          errorChunks.push(lastChunk)
        }
        let bucket = lastChunk.byRetry.get(retryIdx)
        if (!bucket) {
          bucket = []
          lastChunk.byRetry.set(retryIdx, bucket)
        }
        bucket.push(err)
      }
    }

    /** @type {Array<Array<object>>} */
    const groupSlices = []
    let currentSlice = []
    for (const group of groups) {
      if (group.maxRetry <= 0) continue
      currentSlice.push(group)
      if (group.maxRetry > 1) {
        groupSlices.push(currentSlice)
        currentSlice = []
      }
    }
    if (currentSlice.length > 0) {
      groupSlices.push(currentSlice)
    }

    for (let s = 0; s < groupSlices.length && s < errorChunks.length; s++) {
      const slice = groupSlices[s]
      const chunk = errorChunks[s]
      const zeros = chunk.zeros
      const kCount = slice.length
      const mCount = zeros.length

      // Anchor any repeat whose worker-recorded retry-0 failure matches an error in `zeros`,
      // accounting for where the recorded error sits in that attempt's error list so extra
      // cleanup errors do not shift into subsequent repeats and a non-initial recorded error
      // (such as a cleanup error after a body timeout) never consumes the next repeat's error.
      const anchorStarts = new Array(kCount).fill(-1)
      const anchorEnds = new Array(kCount).fill(-1)
      let minPos = 0
      for (let j = 0; j < kCount; j++) {
        const maxPos = mCount - (kCount - j)
        const existing = slice[j].byRetry.get(0)
        if (existing?.status === 'fail' && existing.error && minPos <= maxPos) {
          const hasExplicitOffset = Number.isInteger(existing.errorOffset) && existing.errorOffset >= 0
          const recordedOffset = hasExplicitOffset ? existing.errorOffset : 0
          const searchStart = Math.min(mCount, minPos + recordedOffset)
          let found = -1
          for (let pos = searchStart; pos <= maxPos; pos++) {
            if (runnerErrorsMatch(existing.error, zeros[pos])) {
              found = pos
              break
            }
          }
          if (found === -1 && hasExplicitOffset && recordedOffset > 0) {
            const fallbackEnd = Math.min(maxPos, searchStart - 1)
            for (let pos = minPos; pos <= fallbackEnd; pos++) {
              if (runnerErrorsMatch(existing.error, zeros[pos])) {
                found = pos
                break
              }
            }
          }
          if (found !== -1) {
            const recordedSpan = Number.isInteger(existing.errorCount) && existing.errorCount > 0
              ? existing.errorCount
              : 1
            const remainingRepeats = kCount - 1 - j
            let spanStart
            let remainingFromFound
            if (hasExplicitOffset) {
              spanStart = Math.max(minPos, found - recordedOffset)
              remainingFromFound = Math.max(1, recordedSpan - recordedOffset)
            } else {
              // Without an explicit offset, only consume the full `errorCount` when the matched
              // error starts this attempt's error list (`found === minPos`). Otherwise earlier
              // errors before `found` may belong to this same attempt (e.g. a primary timeout
              // error followed by a preserved cleanup error), so subtract the preceding gap.
              spanStart = found
              const precedingGap = found - minPos
              remainingFromFound = precedingGap === 0
                ? recordedSpan
                : Math.max(1, recordedSpan - precedingGap)
            }
            const consumedFromFound = Math.min(
              remainingFromFound,
              Math.max(1, mCount - found - remainingRepeats)
            )
            anchorStarts[j] = spanStart
            anchorEnds[j] = found + consumedFromFound
            minPos = anchorEnds[j]
            continue
          }
        }
        minPos = Math.min(minPos + 1, mCount)
      }

      const matchedZeroErrors = new Array(kCount).fill(null)
      const synthesizeAmbiguousZero = new Array(kCount).fill(false)
      let prevAnchorIdx = -1
      let prevAnchorEnd = 0
      for (let j = 0; j <= kCount; j++) {
        const isEnd = j === kCount
        if (!isEnd && anchorStarts[j] === -1) continue
        const nextAnchorStart = isEnd ? mCount : anchorStarts[j]
        if (!isEnd) {
          matchedZeroErrors[j] = zeros[nextAnchorStart]
        }
        const unanchoredStart = prevAnchorIdx + 1
        const unanchoredCount = j - unanchoredStart
        const availStart = prevAnchorEnd
        const availCount = Math.max(0, nextAnchorStart - availStart)
        if (unanchoredCount === 1 && availCount >= 1) {
          matchedZeroErrors[unanchoredStart] = zeros[availStart]
        } else if (availCount <= unanchoredCount) {
          for (let u = 0; u < availCount; u++) {
            matchedZeroErrors[unanchoredStart + u] = zeros[availStart + u]
          }
        } else if (unanchoredCount > 1) {
          // Rstest flattens `retryErrors` across repeats without a repeat index. When multiple
          // consecutive repeats lacked worker-recorded retry-0 failures and extra errors exist
          // (e.g. a primary + cleanup error on one of those repeats), only the first repeat's
          // primary error (`zeros[availStart]`) is unambiguous. Synthesize the remaining retry-0
          // failure spans without guessing which repeat emitted the extra error.
          matchedZeroErrors[unanchoredStart] = zeros[availStart]
          for (let u = 1; u < unanchoredCount; u++) {
            synthesizeAmbiguousZero[unanchoredStart + u] = true
          }
        }
        prevAnchorIdx = j
        prevAnchorEnd = isEnd ? mCount : anchorEnds[j]
      }

      for (let j = 0; j < kCount; j++) {
        if (applyMatchedRetryError(
          slice[j],
          0,
          matchedZeroErrors[j],
          mode,
          firstRecordedStart,
          synthesizeAmbiguousZero[j]
        )) {
          mutated = true
        }
      }

      const finalGroup = slice.at(-1)
      if (finalGroup && finalGroup.maxRetry > 1) {
        for (let r = 1; r < finalGroup.maxRetry; r++) {
          const matchedErr = chunk.byRetry.get(r)?.[0]
          if (applyMatchedRetryError(finalGroup, r, matchedErr, mode, firstRecordedStart)) {
            mutated = true
          }
        }
      }
    }

    const totalCurrentCount = groups.reduce((acc, g) => acc + g.attempts.length, 0)
    const expectedMinCount = groups.length +
      (typeof result.retryCount === 'number' && result.retryCount > 0 ? result.retryCount : 0)
    const remainingGap = Math.max(0, expectedMinCount - totalCurrentCount)
    if (remainingGap > 0 && unindexedErrors.length > 0 && groups.length > 0) {
      const targetGroup = groups.at(-1)
      const toAdd = Math.min(remainingGap, unindexedErrors.length)
      for (let i = 0; i < toAdd; i++) {
        targetGroup.attempts.push({
          startTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
          finishTime: targetGroup.attempts[0]?.startTime ?? firstRecordedStart,
          status: 'fail',
          error: unindexedErrors[i],
          retryIndex: -toAdd + i,
          runnerRetryCount: -toAdd + i,
          retryReason: undefined,
        })
      }
      mutated = true
    }
  }

  if (!mutated) {
    return recordedAttempts
  }

  const merged = []
  for (const group of groups) {
    const sorted = [...group.attempts].sort((a, b) => {
      const aKey = getAttemptRetryKey(a, 0)
      const bKey = getAttemptRetryKey(b, 0)
      return aKey - bKey
    })
    for (const attempt of sorted) {
      merged.push(attempt)
    }
  }

  return merged.map((attempt, idx) => ({
    ...attempt,
    retryIndex: idx,
    retryReason: attempt.retryReason || getRetryReasonForAttempt(mode, idx),
  }))
}

/**
 * Emits all `rstest.test` spans for a single `TestResult` within an active suite store.
 *
 * @param {object} result - Rstest `TestResult`
 * @param {object} testSuiteStore
 * @param {object} runState
 * @param {object} browserCtx
 */
function emitTestResultSpans (result, testSuiteStore, runState, browserCtx) {
  const {
    repositoryRoot,
    knownTests,
    modifiedFiles,
    testManagementTests,
    isKnownTestsEnabled,
    isImpactedTestsEnabled,
    isTestManagementTestsEnabled,
    requestErrorTags,
  } = runState

  const testSuiteAbsolutePath = result.testPath
  const suitePath = getTestSuitePath(testSuiteAbsolutePath, repositoryRoot)
  const testName = getRstestTestName(result.name, result.parentNames)
  const taskMeta = result.meta || {}
  const testStartLine = result.location?.line || taskMeta.__ddTestOptStartLine || 1
  const optMeta = taskMeta.__ddTestOptMeta || {}
  const recordedAttempts = Array.isArray(taskMeta.__ddTestOptAttempts)
    ? taskMeta.__ddTestOptAttempts
    : null
  const normalizedResultStatus = mapRstestStatus(result.status)

  const applyTestManagement = isTestManagementTestsEnabled && !browserCtx?.isBrowserMode
  const tmProps = applyTestManagement
    ? (testManagementTests[suitePath]?.[testName] || {})
    : {}
  const isAttemptToFix = applyTestManagement && Boolean(optMeta.isAttemptToFix ?? tmProps.isAttemptToFix)
  const isQuarantined = applyTestManagement && Boolean(optMeta.isQuarantined ?? tmProps.isQuarantined)
  const isDisabled = applyTestManagement &&
    Boolean(taskMeta.__ddTestOptDisabled || optMeta.isDisabled || tmProps.isDisabled)
  const annotations = optMeta.annotations
  const mustFail = Boolean(annotations?.mustFail)

  const isKnown = Array.isArray(knownTests[suitePath]) && knownTests[suitePath].includes(testName)
  const isNew = Boolean(optMeta.isNew ?? (isKnownTestsEnabled && !isKnown))
  const hasDynamicName = Boolean(optMeta.hasDynamicName ?? (isNew && DYNAMIC_NAME_RE.test(testName)))
  const isModified = Boolean(optMeta.isModified ?? (isImpactedTestsEnabled && modifiedFiles[suitePath]))

  // Track counters for EFD faulty threshold & session status.
  runState.totalTestCount++
  if (isNew) {
    runState.newTestCount++
    if (hasDynamicName) {
      runState.newTestsWithDynamicNames.add(`${suitePath} › ${testName}`)
    }
  }

  const effectiveIsAttemptToFix = isAttemptToFix && !annotations?.noAutoRetry
  const effectiveIsDisabled = isDisabled && !mustFail
  const effectiveIsQuarantined = isQuarantined && !mustFail

  // Disabled test skipped by Test Management (only when worker actually disabled it or runner skipped it).
  const workerDisabled = Boolean(taskMeta.__ddTestOptDisabled || optMeta.mode === 'disabled')
  if (isDisabled && !isAttemptToFix && !mustFail && (workerDisabled || normalizedResultStatus === 'skip')) {
    recordTestManagementExecution({
      testSuite: suitePath,
      testName,
      status: 'skip',
      isAttemptToFix: false,
      isDisabled: true,
      isQuarantined: effectiveIsQuarantined,
    }, runState.testManagementExecutions)
    const now = Date.now()
    const startCtx = {
      testName,
      testSuiteAbsolutePath,
      isRetry: false,
      isNew,
      hasDynamicName,
      isAttemptToFix: false,
      isQuarantined,
      isDisabled: true,
      annotations,
      isModified,
      requestErrorTags,
      testStartLine,
      startTime: now,
      ...browserCtx,
      currentStore: testSuiteStore,
    }
    testStartCh.runStores(startCtx, () => {
      const span = startCtx.currentStore?.span
      testSkipCh.publish({
        span,
        skipReason: 'Flaky test is disabled by Datadog',
        finalStatus: 'skip',
        finishTime: now,
      })
    })
    return { status: 'skip', failedNonQuarantined: false, quarantinedSuppressedFailure: false }
  }

  // Multi-attempt path when setup file recorded individual attempts.
  if (recordedAttempts && recordedAttempts.length > 0) {
    // Reconcile with runner-level result so failures outside the wrapped test callback
    // (such as afterEach hook throws, setup retryErrors, or assertion count failures) are never lost.
    const runnerFailed = normalizedResultStatus === 'fail' || (Array.isArray(result.errors) && result.errors.length > 0)
    const mode = optMeta.mode || 'normal'
    let reconciledAttempts = reconcileRunnerRetryAttempts(recordedAttempts, result, mode, runnerFailed)
    const lastRecorded = reconciledAttempts.at(-1)
    if (runnerFailed && lastRecorded && lastRecorded.status !== 'fail') {
      reconciledAttempts = [
        ...reconciledAttempts.slice(0, -1),
        {
          ...lastRecorded,
          status: 'fail',
          error: result.errors?.[0] || lastRecorded.error || new Error('Test failed'),
        },
      ]
    }

    const isSkippedAttemptToFix = isAttemptToFix && normalizedResultStatus === 'skip' && !runnerFailed &&
      reconciledAttempts.every(a => a.status !== 'fail')
    const finalStatus = isSkippedAttemptToFix
      ? 'skip'
      : computeFinalStatus(reconciledAttempts, {
        mode,
        runnerFailed,
        isQuarantined,
        isDisabled: workerDisabled,
        isAttemptToFix,
        mustFail,
      })
    const allFailed = reconciledAttempts.every(a => a.status === 'fail')
    const hasRetries = reconciledAttempts.length > 1
    let atfPassed
    if (isAttemptToFix && finalStatus !== 'skip') {
      const allReconciledPassed = reconciledAttempts.every(a => a.status === 'pass')
      atfPassed = Boolean(allReconciledPassed && taskMeta.__ddTestOptAtfPassed !== false)
    }
    if (effectiveIsAttemptToFix && finalStatus !== 'skip') {
      logAttemptToFixTestExecution(suitePath, testName, runState.loggedAttemptToFixTests)
      for (const attempt of reconciledAttempts) {
        recordAttemptToFixExecution(runState.attemptToFixExecutions, {
          testSuite: suitePath,
          testName,
          status: attempt.status,
          isDisabled: effectiveIsDisabled,
          isQuarantined: effectiveIsQuarantined,
        })
      }
    } else if (effectiveIsDisabled || effectiveIsQuarantined) {
      const tmStatus = reconciledAttempts.at(-1)?.status || finalStatus
      recordTestManagementExecution({
        testSuite: suitePath,
        testName,
        status: tmStatus,
        isAttemptToFix: false,
        isDisabled: effectiveIsDisabled,
        isQuarantined: effectiveIsQuarantined,
      }, runState.testManagementExecutions)
    }

    for (let i = 0; i < reconciledAttempts.length; i++) {
      const attempt = reconciledAttempts[i]
      const isLast = i === reconciledAttempts.length - 1
      const isRetry = i > 0
      const startCtx = {
        testName,
        testSuiteAbsolutePath,
        isRetry,
        isNew,
        hasDynamicName,
        isAttemptToFix,
        isQuarantined,
        isDisabled,
        annotations,
        isRetryReasonAttemptToFix: attempt.retryReason === 'attempt_to_fix',
        isRetryReasonEfd: attempt.retryReason === 'early_flake_detection',
        isRetryReasonAtr: attempt.retryReason === 'auto_test_retry',
        isModified,
        requestErrorTags,
        testStartLine,
        startTime: attempt.startTime,
        ...browserCtx,
        currentStore: testSuiteStore,
      }

      testStartCh.runStores(startCtx, () => {
        const span = startCtx.currentStore?.span
        const attemptFinalStatus = isLast ? finalStatus : undefined
        if (attempt.status === 'pass') {
          testPassCh.publish({
            span,
            efdAbortReason: isLast ? optMeta.efdAbortReason : undefined,
            attemptToFixPassed: isLast ? atfPassed : undefined,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        } else if (attempt.status === 'skip') {
          testSkipCh.publish({
            span,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        } else {
          const isQuarantinedFailure = isLast && isQuarantined && !isAttemptToFix && !mustFail && finalStatus === 'skip'
          testErrorCh.publish({
            span,
            error: normalizeRstestError(attempt.error || result.errors?.[0]),
            efdAbortReason: isLast ? optMeta.efdAbortReason : undefined,
            hasFailedAllRetries: isLast && hasRetries && allFailed ? true : undefined,
            attemptToFixPassed: isLast ? atfPassed : undefined,
            failureSuppressionReason: isQuarantinedFailure ? 'quarantine' : undefined,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        }
      })
    }

    const failedNonQuarantined = finalStatus === 'fail'
    const quarantinedSuppressedFailure = Boolean(
      runnerFailed && isQuarantined && !isAttemptToFix && !mustFail && finalStatus === 'skip'
    )
    return { status: finalStatus, failedNonQuarantined, quarantinedSuppressedFailure }
  }

  // Fallback path (test.skip, test.todo, unwrapped hook failure, or browser test).
  const mappedStatus = taskMeta.__ddTestOptQuarantinedFailed && isQuarantined && !isAttemptToFix && !mustFail
    ? 'fail'
    : normalizedResultStatus
  const runnerFailed = normalizedResultStatus === 'fail' || (Array.isArray(result.errors) && result.errors.length > 0)
  const finishTime = Date.now()
  const duration = typeof result.duration === 'number' && result.duration >= 0 ? result.duration : 0
  const startTime = Math.max(0, finishTime - duration)
  const finalStatus = mappedStatus === 'fail' && isQuarantined && !isAttemptToFix && !mustFail
    ? 'skip'
    : mappedStatus

  // Emit failed prior attempts when Rstest reports native retry errors without worker records.
  const retryCount = typeof result.retryCount === 'number' && result.retryCount > 0 ? result.retryCount : 0
  const priorErrors = []
  let terminalError = result.errors?.[0]
  if (retryCount > 0 && mappedStatus === 'pass' && Array.isArray(result.retryErrors) && result.retryErrors.length > 0) {
    const seen = new Set()
    for (const err of result.retryErrors) {
      const idx = typeof err?.retryCount === 'number' ? err.retryCount : priorErrors.length
      if (!seen.has(idx)) {
        seen.add(idx)
        priorErrors.push(err)
      }
    }
  } else if (retryCount > 0 && mappedStatus === 'fail') {
    const runnerRetryErrors = Array.isArray(result.retryErrors) ? result.retryErrors : []
    const runnerErrors = Array.isArray(result.errors) ? result.errors : []
    const byIdx = new Map()
    const unindexedRetryErrors = []
    for (const err of runnerRetryErrors) {
      if (!err) continue
      if (typeof err.retryCount === 'number' && Number.isInteger(err.retryCount)) {
        if (!byIdx.has(err.retryCount)) byIdx.set(err.retryCount, err)
      } else {
        unindexedRetryErrors.push(err)
      }
    }
    let maxResultErrorIdx = -1
    for (const err of runnerErrors) {
      if (!err) continue
      if (typeof err.retryCount === 'number' && Number.isInteger(err.retryCount)) {
        if (!byIdx.has(err.retryCount)) byIdx.set(err.retryCount, err)
        if (err.retryCount > maxResultErrorIdx) {
          maxResultErrorIdx = err.retryCount
          terminalError = err
        }
      }
    }
    if (byIdx.size > 0) {
      const sorted = [...byIdx].sort((a, b) => a[0] - b[0])
      const terminalIdx = maxResultErrorIdx >= 0 ? maxResultErrorIdx : retryCount
      for (const [idx, err] of sorted) {
        if (idx < terminalIdx) {
          priorErrors.push(err)
        }
      }
    }
    if (priorErrors.length < retryCount && unindexedRetryErrors.length > 0) {
      const remaining = Math.min(retryCount - priorErrors.length, unindexedRetryErrors.length)
      for (let i = 0; i < remaining; i++) {
        priorErrors.push(unindexedRetryErrors[i])
      }
    }
  }

  for (let i = 0; i < priorErrors.length; i++) {
    const priorStartCtx = {
      testName,
      testSuiteAbsolutePath,
      isRetry: i > 0,
      isNew,
      hasDynamicName,
      isAttemptToFix,
      isQuarantined,
      isDisabled,
      annotations,
      isModified,
      requestErrorTags,
      testStartLine,
      startTime,
      ...browserCtx,
      currentStore: testSuiteStore,
    }
    testStartCh.runStores(priorStartCtx, () => {
      const span = priorStartCtx.currentStore?.span
      testErrorCh.publish({
        span,
        error: normalizeRstestError(priorErrors[i]),
        finishTime: startTime,
      })
    })
  }

  let fallbackAtfPassed
  if (isAttemptToFix && mappedStatus !== 'skip') {
    fallbackAtfPassed = mappedStatus === 'pass'
  }
  if (effectiveIsAttemptToFix && mappedStatus !== 'skip') {
    logAttemptToFixTestExecution(suitePath, testName, runState.loggedAttemptToFixTests)
    for (let i = 0; i < priorErrors.length; i++) {
      recordAttemptToFixExecution(runState.attemptToFixExecutions, {
        testSuite: suitePath,
        testName,
        status: 'fail',
        isDisabled: effectiveIsDisabled,
        isQuarantined: effectiveIsQuarantined,
      })
    }
    recordAttemptToFixExecution(runState.attemptToFixExecutions, {
      testSuite: suitePath,
      testName,
      status: mappedStatus,
      isDisabled: effectiveIsDisabled,
      isQuarantined: effectiveIsQuarantined,
    })
  } else if (effectiveIsDisabled || effectiveIsQuarantined) {
    recordTestManagementExecution({
      testSuite: suitePath,
      testName,
      status: mappedStatus,
      isAttemptToFix: false,
      isDisabled: effectiveIsDisabled,
      isQuarantined: effectiveIsQuarantined,
    }, runState.testManagementExecutions)
  }

  const startCtx = {
    testName,
    testSuiteAbsolutePath,
    isRetry: retryCount > 0,
    isNew,
    hasDynamicName,
    isAttemptToFix,
    isQuarantined,
    isDisabled,
    annotations,
    isModified,
    requestErrorTags,
    testStartLine,
    startTime,
    ...browserCtx,
    currentStore: testSuiteStore,
  }

  testStartCh.runStores(startCtx, () => {
    const span = startCtx.currentStore?.span
    if (mappedStatus === 'pass') {
      testPassCh.publish({
        span,
        attemptToFixPassed: fallbackAtfPassed,
        finalStatus,
        finishTime,
      })
    } else if (mappedStatus === 'skip') {
      testSkipCh.publish({
        span,
        finalStatus,
        finishTime,
      })
    } else {
      const isQuarantinedFailure = isQuarantined && !isAttemptToFix && !mustFail && finalStatus === 'skip'
      testErrorCh.publish({
        span,
        error: normalizeRstestError(terminalError),
        hasFailedAllRetries: priorErrors.length > 0 ? true : undefined,
        attemptToFixPassed: fallbackAtfPassed,
        failureSuppressionReason: isQuarantinedFailure ? 'quarantine' : undefined,
        finalStatus,
        finishTime,
      })
    }
  })

  const quarantinedSuppressedFailure = Boolean(
    runnerFailed && isQuarantined && !isAttemptToFix && !mustFail && finalStatus === 'skip'
  )
  return { status: finalStatus, failedNonQuarantined: finalStatus === 'fail', quarantinedSuppressedFailure }
}

function getFileKey (projectName, testPath) {
  return `${projectName || ''}\0${testPath}`
}

function getContextExitCode (context) {
  if (typeof context?.exitCode?.current === 'number') return context.exitCode.current
  if (typeof context?.exitCode?.value === 'number') return context.exitCode.value
  return 0
}

/**
 * Snapshots file metadata under `rootDir` so we can identify reports newly created or
 * updated by the active Rstest run when `coverage.clean` is `false`.
 *
 * @param {string} rootDir
 * @returns {Map<string, { mtimeNs: bigint, ctimeNs: bigint, ino: bigint, size: bigint }>}
 */
function snapshotDirectoryFiles (rootDir) {
  const snapshot = new Map()
  if (!rootDir) return snapshot
  let resolvedRoot
  try {
    resolvedRoot = fs.realpathSync(rootDir)
  } catch {
    return snapshot
  }
  const stack = [resolvedRoot]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath, { bigint: true })
          snapshot.set(fullPath, {
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
            ino: stat.ino,
            size: stat.size,
          })
        } catch {}
      }
    }
  }
  return snapshot
}

/**
 * Returns files under `rootDir` created or modified since `beforeSnapshot`.
 *
 * @param {Map<string, { mtimeNs: bigint, ctimeNs: bigint, ino: bigint, size: bigint }>} beforeSnapshot
 * @param {string} rootDir
 * @returns {string[]}
 */
function diffDirectoryFiles (beforeSnapshot, rootDir) {
  const afterSnapshot = snapshotDirectoryFiles(rootDir)
  const changed = []
  for (const [filePath, stat] of afterSnapshot.entries()) {
    const prev = beforeSnapshot.get(filePath)
    if (
      !prev ||
      prev.mtimeNs !== stat.mtimeNs ||
      prev.ctimeNs !== stat.ctimeNs ||
      prev.ino !== stat.ino ||
      prev.size !== stat.size
    ) {
      changed.push(filePath)
    }
  }
  return changed
}

function countRunnerFailedTests (context, payload) {
  if (typeof context?.stateManager?.getCountOfFailedTests === 'function') {
    return context.stateManager.getCountOfFailedTests()
  }
  const results = Array.isArray(payload?.results) ? payload.results : []
  let failed = 0
  for (const fileResult of results) {
    if (!fileResult) continue
    const cases = Array.isArray(fileResult.results) ? fileResult.results : []
    if (cases.length > 0) {
      for (const testCase of cases) {
        if (mapRstestStatus(testCase?.status) === 'fail') failed++
      }
    } else if (mapRstestStatus(fileResult.status) === 'fail') {
      failed++
    }
  }
  return failed
}

function resolveProjectForReportedName (reportedProjectName, context, projectsByName) {
  const liveProjects = Array.isArray(context?.projects) ? context.projects : []
  for (const project of liveProjects) {
    if (project?.name && !projectsByName.has(project.name)) {
      projectsByName.set(project.name, project)
    }
  }
  if (reportedProjectName) {
    const exact = projectsByName.get(reportedProjectName) ||
      liveProjects.find(p => p && (p.name === reportedProjectName || p.environmentName === reportedProjectName))
    if (exact) return exact
  }
  if (liveProjects.length === 1) {
    return liveProjects[0]
  }
  return null
}

function findOriginalSetupFilesForProject (project, runState) {
  const map = runState?.originalProjectSetupFiles
  if (!project || !map || map.size === 0) return null
  const direct = map.get(project)
  if (direct) return direct
  const srcEnv = project._environmentGroup?.sourceEnvironmentName
  const srcName = project._environmentGroup?.sourceProjectName
  if (!srcEnv && !srcName) return null
  for (const [ownerProject, setupFiles] of map.entries()) {
    if (!ownerProject) continue
    if (
      (srcEnv && ownerProject.environmentName === srcEnv) ||
      (srcName && ownerProject.name === srcName)
    ) {
      return setupFiles
    }
  }
  return null
}

function getProjectSetupEntryPaths (project, context, runState) {
  const paths = new Set()
  const baseRoot = project?.rootPath || project?.normalizedConfig?.root || context?.rootPath || process.cwd()
  const addRaw = (rawList) => {
    const list = Array.isArray(rawList) ? rawList : (typeof rawList === 'string' ? [rawList] : [])
    for (const entry of list) {
      if (typeof entry !== 'string' || !entry || entry.startsWith('data:')) continue
      paths.add(path.isAbsolute(entry) ? entry : path.resolve(baseRoot, entry))
    }
  }
  if (project) {
    addRaw(project.normalizedConfig?.setupFiles)
    addRaw(findOriginalSetupFilesForProject(project, runState))
  } else {
    addRaw(context?.normalizedConfig?.setupFiles)
  }
  return [...paths]
}

function collectRunnableTestIds (nodes, out) {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || node.runMode === 'skip' || node.runMode === 'todo') continue
    if (node.type === 'suite') {
      collectRunnableTestIds(node.tests, out)
    } else if (node.type === 'case') {
      out.push(node.testId ?? node.name)
    }
  }
}

function hasUnrunTestsFromBail (context, runState, payload) {
  const results = Array.isArray(payload?.results) ? payload.results : []
  const reportedFileKeys = new Set()
  const reportedTestPaths = new Set()

  for (const fileResult of results) {
    if (!fileResult?.testPath) continue
    const fileKey = getFileKey(fileResult.project, fileResult.testPath)
    reportedFileKeys.add(fileKey)
    reportedTestPaths.add(normalizeFilePath(fileResult.testPath))
    reportedTestPaths.add(normalizeFilePath(realpath(fileResult.testPath)))

    const cases = Array.isArray(fileResult.results) ? fileResult.results : []
    // Pool-level bail returns `{ status: 'skip', results: [] }` before loading or calling onTestFileReady.
    if (mapRstestStatus(fileResult.status) === 'skip' && cases.length === 0 && !runState.readyFiles.has(fileKey)) {
      return true
    }

    const expectedIds = runState.expectedRunnableTestIdsByFile.get(fileKey)
    if (Array.isArray(expectedIds) && expectedIds.length > 0) {
      if (cases.length < expectedIds.length) {
        return true
      }
      const reportedIds = new Set()
      let hasIds = false
      for (const tc of cases) {
        if (tc?.testId !== undefined) {
          hasIds = true
          reportedIds.add(tc.testId)
        } else if (typeof tc?.name === 'string') {
          reportedIds.add(tc.name)
        }
      }
      if (hasIds) {
        for (const expectedId of expectedIds) {
          if (!reportedIds.has(expectedId)) {
            return true
          }
        }
      }
    }
  }

  for (const fileKey of runState.readyFiles) {
    const expectedIds = runState.expectedRunnableTestIdsByFile.get(fileKey)
    if (Array.isArray(expectedIds) && expectedIds.length > 0 && !reportedFileKeys.has(fileKey)) {
      return true
    }
  }

  if (!runState.isWatchMode && !isOnlyFailuresActive(context)) {
    const selectedFiles = context?.stateManager?.testFiles
    if (Array.isArray(selectedFiles) && selectedFiles.length > 0) {
      const skippedByTia = new Set(runState.skippedSuitesList)
      for (const entryPath of selectedFiles) {
        if (typeof entryPath !== 'string' || !entryPath) continue
        const norm = normalizeFilePath(entryPath)
        const realNorm = normalizeFilePath(realpath(entryPath))
        if (reportedTestPaths.has(norm) || reportedTestPaths.has(realNorm)) continue
        const suitePath = getTestSuitePath(entryPath, runState.repositoryRoot)
        if (!skippedByTia.has(suitePath)) {
          return true
        }
      }
    }
  }

  return false
}

/**
 * Resets Rstest's exit code when every failure in the run cycle was suppressed by Datadog
 * quarantine and no unrelated runner, bail, file, or coverage errors occurred.
 *
 * @param {object} context
 * @param {object} runState
 * @param {object} [payload]
 */
function reconcileQuarantineExitCode (context, runState, payload) {
  const unhandledErrors = Array.isArray(payload?.unhandledErrors) ? payload.unhandledErrors : []
  if (unhandledErrors.length > 0) {
    runState.hasUnhandledRunnerErrors = true
  }
  if (
    !runState.hasAnyQuarantinedSuppressedFailure ||
    runState.hasAnyFailedSuite ||
    runState.hasUnhandledRunnerErrors ||
    runState.hasCoverageError ||
    runState.hasCoverageThresholdError
  ) {
    return
  }

  // If Rstest's `bail` threshold was reached AND actually prevented selected tests from
  // running, preserve the failure exit code so CI never reports green on an aborted run.
  const bail = context?.normalizedConfig?.bail
  if (
    typeof bail === 'number' &&
    bail > 0 &&
    countRunnerFailedTests(context, payload) >= bail &&
    hasUnrunTestsFromBail(context, runState, payload)
  ) {
    return
  }

  // Verify every failing file in the runner snapshot was reported and reconciled as non-failing.
  const results = Array.isArray(payload?.results) ? payload.results : []
  for (const fileResult of results) {
    if (!fileResult?.testPath) continue
    if (mapRstestStatus(fileResult.status) === 'fail') {
      const fileKey = getFileKey(fileResult.project, fileResult.testPath)
      if (!runState.reportedFiles.has(fileKey)) {
        return
      }
      if (Array.isArray(fileResult.errors) && fileResult.errors.length > 0) {
        return
      }
    }
  }

  const exitCode = getContextExitCode(context)
  if (exitCode !== 0 && exitCode !== 1) {
    return
  }

  if (exitCode === 1) {
    context.exitCode?.reset?.()
    if (!context.embedded && runState.initialProcessExitCode !== 1 && process.exitCode === 1) {
      process.exitCode = 0
    }
  }

  if (payload && typeof payload === 'object') {
    if (payload.status === 'failed') {
      payload.status = 'passed'
    } else if (payload.status === 'fail') {
      payload.status = 'pass'
    } else if (
      payload.status === undefined &&
      payload.summary?.files &&
      typeof payload.summary.files.failed === 'number' &&
      payload.summary.files.failed > 0
    ) {
      const suppressedFiles = payload.summary.files.failed
      payload.summary.files.failed = 0
      if (typeof payload.summary.files.passed === 'number') {
        payload.summary.files.passed += suppressedFiles
      }
    }
  }
}

/**
 * Creates the main-process Datadog reporter attached to an Rstest run.
 *
 * @param {object} context
 * @param {object} runState
 * @param {{
 *   tempConfig?: { tempDir: string, configPath: string } | null,
 *   workerConfigPayload?: object,
 *   earlyFlakeDetectionFaultyThreshold?: number,
 *   onExitSession?: () => Promise<void>,
 * }} [options]
 */
function createDatadogRstestReporter (context, runState, options = {}) {
  const {
    tempConfig,
    workerConfigPayload,
    earlyFlakeDetectionFaultyThreshold,
    onExitSession,
  } = options
  const fileStartTimes = new Map()
  const projectsByName = new Map()
  if (Array.isArray(context.projects)) {
    for (const project of context.projects) {
      if (project?.name) {
        projectsByName.set(project.name, project)
      }
    }
  }

  const reporter = {
    onTestFileStart (test) {
      if (test?.testPath) {
        const fileKey = getFileKey(test.project, test.testPath)
        fileStartTimes.set(fileKey, Date.now())
        // Allow watch-mode reruns of the same file to be reported in the new cycle.
        runState.reportedFiles.delete(fileKey)
        runState.readyFiles.delete(fileKey)
        runState.expectedRunnableTestIdsByFile.delete(fileKey)
      }
    },

    onTestFileReady (test) {
      if (!test?.testPath) return
      const fileKey = getFileKey(test.project, test.testPath)
      runState.readyFiles.add(fileKey)
      if (Array.isArray(test.tests)) {
        const runnableIds = []
        collectRunnableTestIds(test.tests, runnableIds)
        runState.expectedRunnableTestIdsByFile.set(fileKey, runnableIds)
      }
    },

    onTestFileResult (fileResult) {
      if (!fileResult?.testPath) return
      const testSuiteAbsolutePath = fileResult.testPath
      const fileKey = getFileKey(fileResult.project, testSuiteAbsolutePath)
      if (runState.reportedFiles.has(fileKey)) return
      runState.reportedFiles.add(fileKey)
      runState.reportedSuitePaths.add(testSuiteAbsolutePath)

      const browserCtx = resolveBrowserContextForReportedProject(fileResult.project, context, projectsByName)
      const fileStartTime = fileStartTimes.get(fileKey)
      const fileDuration = typeof fileResult.duration === 'number' && fileResult.duration >= 0
        ? fileResult.duration
        : 0
      const now = Date.now()
      const suiteFinishTime = now
      const suiteStartTime = fileStartTime ?? Math.max(0, suiteFinishTime - fileDuration)

      const isUnskippable = runState.unskippableSuites.has(testSuiteAbsolutePath)
      const isForcedToRun = runState.forcedToRunSuites.has(testSuiteAbsolutePath)

      const suiteStartCtx = {
        codeOwnersEntries: runState.codeOwnersEntries,
        repositoryRoot: runState.repositoryRoot,
        checkoutContext: runState.checkoutContext,
        testSessionSpan: runState.testSessionSpan,
        testModuleSpan: runState.testModuleSpan,
        requestErrorTags: runState.requestErrorTags,
        testSuiteAbsolutePath,
        frameworkVersion: runState.frameworkVersion,
        testCommand: runState.testCommand,
        testSessionId: runState.testSessionId,
        testModuleId: runState.testModuleId,
        disableTestImpactAnalysis: runState.disableTestImpactAnalysis,
        isBrowserOnlyRun: runState.isBrowserOnlyRun,
        isCodeCoverageEnabled: runState.isCodeCoverageEnabled,
        coverageLibrary: 'v8',
        itrCorrelationId: runState.itrCorrelationId,
        isUnskippable,
        isForcedToRun,
        startTime: suiteStartTime,
        ...browserCtx,
      }

      testSuiteStartCh.runStores(suiteStartCtx, () => {
        const testSuiteStore = suiteStartCtx.currentStore
        const testSuiteSpan = testSuiteStore?.testSuiteSpan
        const results = Array.isArray(fileResult.results) ? fileResult.results : []

        let hasFailedTest = false
        let hasPassedTest = false
        let hasSkippedTest = false
        let hasQuarantinedSuppressed = false

        for (const testResult of results) {
          const outcome = emitTestResultSpans(testResult, testSuiteStore, runState, browserCtx)
          if (outcome.failedNonQuarantined) {
            hasFailedTest = true
          } else if (outcome.status === 'pass') {
            hasPassedTest = true
          } else if (outcome.status === 'skip') {
            hasSkippedTest = true
          }
          if (outcome.quarantinedSuppressedFailure) {
            hasQuarantinedSuppressed = true
          }
        }

        const fileErrors = Array.isArray(fileResult.errors) ? fileResult.errors : []
        if (fileErrors.length > 0) {
          hasFailedTest = true
          testSuiteErrorCh.runStores({
            error: normalizeRstestError(fileErrors[0]),
            currentStore: testSuiteStore,
          }, () => {})
        }

        if (hasQuarantinedSuppressed && !hasFailedTest) {
          runState.hasAnyQuarantinedSuppressedFailure = true
        }

        const fileStatus = fileResult.status ? mapRstestStatus(fileResult.status) : undefined
        let suiteStatus = 'pass'
        if (hasFailedTest || (fileStatus === 'fail' && results.length === 0)) {
          suiteStatus = 'fail'
          runState.hasAnyFailedSuite = true
        } else if (!hasPassedTest && (hasSkippedTest || fileStatus === 'skip')) {
          suiteStatus = 'skip'
        } else {
          runState.hasAnyPassedSuite = true
        }

        let coverageFiles
        if (runState.isCodeCoverageEnabled && !browserCtx.isBrowserMode) {
          const rawV8 = fileResult.meta?.__ddTestOptV8Coverage
          const hasRuntimeV8 = Array.isArray(rawV8) && rawV8.length > 0
          const activeProject = resolveProjectForReportedName(fileResult.project, context, projectsByName)
          const isIsolated = activeProject?.normalizedConfig?.isolate ??
            activeProject?.runtimeConfig?.isolate ??
            context.normalizedConfig?.isolate ??
            true
          const staticOptions = { includeAsync: !hasRuntimeV8 || isIsolated === false }
          const coverageScopes = getCoverageScopesForProject(activeProject, fileResult.project)
          const mergedFiles = new Set(
            runState.coverageResolver.getStaticEntryFiles(testSuiteAbsolutePath, coverageScopes, staticOptions)
          )
          for (const setupPath of getProjectSetupEntryPaths(activeProject, context, runState)) {
            for (const file of runState.coverageResolver.getStaticEntryFiles(
              setupPath,
              coverageScopes,
              staticOptions
            )) {
              mergedFiles.add(file)
            }
          }
          if (hasRuntimeV8) {
            for (const file of runState.coverageResolver.resolveCoverageEntries(rawV8)) {
              mergedFiles.add(file)
            }
          }
          coverageFiles = [...mergedFiles]
        }

        testSuiteFinishCh.publish({
          testSuiteSpan,
          status: suiteStatus,
          coverageFiles,
          coverageLibrary: 'v8',
          testSuiteAbsolutePath,
          repositoryRoot: runState.repositoryRoot,
          finishTime: suiteFinishTime,
          deferFlush: !runState.isWatchMode,
        })
      })
    },

    async onTestRunEnd (payload) {
      reconcileQuarantineExitCode(context, runState, payload)
      if (runState.isWatchMode) {
        if (
          runState.isCoverageReportUploadEnabled &&
          context.normalizedConfig?.coverage?.enabled &&
          runState.coverageGeneratedInRun &&
          runState.generatedCoverageFiles.length > 0
        ) {
          const generatedFiles = runState.generatedCoverageFiles
          runState.coverageGeneratedInRun = false
          runState.generatedCoverageFiles = []
          await publishAsync(coverageReportCh, {
            rootDir: getCoverageReportRootDir(context),
            generatedFiles,
            isCoverageReportUploadEnabled: runState.isCoverageReportUploadEnabled,
            testEnvironmentMetadata: runState.checkoutContext?.testEnvironmentMetadata,
          })
        }
        runState.reportedFiles.clear()
      }
    },

    async onExit () {
      if (typeof onExitSession === 'function') {
        await onExitSession()
      }
    },
  }

  // Attach `onTestRunStart` in watch mode (to reset per-cycle tracking) or when
  // `--onlyFailures` is active (to refine EFD faulty-session admission from final selected
  // files), leaving ordinary single-run multi-project runs free to keep build-and-test overlap.
  const needsOnlyFailuresRefinement = runState.isEarlyFlakeDetectionEnabled && isOnlyFailuresActive(context)
  if (runState.isWatchMode || needsOnlyFailuresRefinement) {
    reporter.onTestRunStart = function onTestRunStart (payload) {
      if (runState.isWatchMode) {
        runState.reportedFiles.clear()
        runState.readyFiles.clear()
        runState.expectedRunnableTestIdsByFile.clear()
        runState.hasAnyFailedSuite = false
        runState.hasAnyPassedSuite = false
        runState.hasAnyQuarantinedSuppressedFailure = false
        runState.hasUnhandledRunnerErrors = false
        runState.hasCoverageError = false
        runState.hasCoverageThresholdError = false
        runState.coverageGeneratedInRun = false
        runState.generatedCoverageFiles = []
      }
      if (!needsOnlyFailuresRefinement) return
      try {
        const files = Array.isArray(payload?.files) ? payload.files : []
        const selectedSuites = new Set()
        if (files.length > 0) {
          for (const file of files) {
            if (typeof file?.testPath !== 'string' || !file.testPath) continue
            selectedSuites.add(getTestSuitePath(file.testPath, runState.repositoryRoot))
          }
        } else if (runState.selectedEntriesByProject.size > 0) {
          for (const absPath of selectOnlyFailuresFromCache(runState.selectedEntriesByProject, context.rootPath)) {
            selectedSuites.add(getTestSuitePath(absPath, runState.repositoryRoot))
          }
        }
        if (selectedSuites.size === 0) return
        const faulty = getIsFaultyEarlyFlakeDetection(
          [...selectedSuites],
          runState.knownTests,
          earlyFlakeDetectionFaultyThreshold
        )
        if (faulty !== runState.isEarlyFlakeDetectionFaulty) {
          runState.isEarlyFlakeDetectionFaulty = faulty
          if (workerConfigPayload) {
            workerConfigPayload.isEarlyFlakeDetectionFaulty = faulty
          }
          if (tempConfig) {
            updateWorkerConfigFile(tempConfig.configPath, workerConfigPayload)
          }
        }
      } catch (err) {
        log.debug('Failed to refine Rstest EFD admission on test run start: %s', err)
      }
    }
  }

  return reporter
}

/**
 * Matches Rstest's deterministic SHA-1 sharding algorithm (`utils/shard.ts`).
 *
 * @template {{ testPath: string }} T
 * @param {T[]} files
 * @param {{ count: number, index: number }} shard
 * @param {string} rootPath
 * @returns {T[]}
 */
function getShardedEntries (files, shard, rootPath) {
  const { count, index } = shard
  if (!count || count <= 1) return files
  const size = Math.floor(files.length / count)
  const remainder = files.length % count
  const start = (index - 1) * size + Math.min(index - 1, remainder)
  const end = start + size + (index <= remainder ? 1 : 0)

  return files
    .map(file => ({
      file,
      hash: createHash('sha1')
        .update(normalizeFilePath(path.relative(rootPath, file.testPath)))
        .digest('hex'),
    }))
    .sort((a, b) => a.hash.localeCompare(b.hash, 'en'))
    .slice(start, end)
    .map(({ file }) => file)
}

/**
 * Resolves the expected empty-session reason when no tests ran in the session.
 *
 * @param {object} context
 * @param {object} runState
 * @param {boolean} hasErrors
 * @returns {string|undefined}
 */
function resolveEmptySessionReason (context, runState, hasErrors) {
  if (hasErrors || runState.hasAnyPassedSuite || runState.hasAnyFailedSuite) {
    return
  }
  if (runState.totalTestCount > 0 || runState.numSkippedSuites > 0) {
    return 'all_tests_skipped'
  }
  if (context.normalizedConfig?.shard) {
    return 'zero_test_shard'
  }
  if (runState.reportedFiles.size === 0) {
    return 'zero_tests'
  }
}

/**
 * Resolves the coverage report output directory configured on the Rstest context.
 *
 * @param {object} context
 */
function getCoverageReportRootDir (context) {
  const reportsDirectory = context.normalizedConfig?.coverage?.reportsDirectory
  if (typeof reportsDirectory === 'string' && reportsDirectory) {
    return path.isAbsolute(reportsDirectory)
      ? reportsDirectory
      : path.resolve(context.rootPath || process.cwd(), reportsDirectory)
  }
  return path.resolve(context.rootPath || process.cwd(), 'coverage')
}

/**
 * Wraps `@rstest/core`'s `runTests(context)` to instrument the full Rstest lifecycle.
 *
 * @param {object} exports
 */
function instrumentRunTests (exports) {
  if (!exports || typeof exports.runTests !== 'function') return exports

  const originalRunTests = exports.runTests

  exports.runTests = async function wrappedRunTests (context) {
    if (!context || context.command === 'list' || !sessionStartCh.hasSubscribers) {
      return originalRunTests.apply(this, arguments)
    }

    const frameworkVersion = context.version || '1.0.0'
    const testCommand = getRstestCommand()
    const isWatchMode = context.command === 'watch'
    const projects = Array.isArray(context.projects) ? context.projects : []
    const isBrowserOnlyRun = projects.length > 0 && projects.every(p => p?.normalizedConfig?.browser?.enabled)
    const disableTestImpactAnalysis = isWatchMode || isBrowserOnlyRun

    const sessionStartCtx = {
      command: testCommand,
      frameworkVersion,
      checkoutDir: context.rootPath,
      deferLibraryConfig: true,
    }
    sessionStartCh.publish(sessionStartCtx)

    const runSessionSpan = sessionStartCtx.testSessionSpan
    const runModuleSpan = sessionStartCtx.testModuleSpan
    const runCheckoutContext = sessionStartCtx.checkoutContext

    const [libConfigRes, sessionConfigRes] = await Promise.all([
      publishAsync(libraryConfigCh, {
        frameworkVersion,
        disableTestImpactAnalysis,
        isBrowserOnlyRun,
        testSessionSpan: runSessionSpan,
        testModuleSpan: runModuleSpan,
        checkoutContext: runCheckoutContext,
      }),
      publishAsync(sessionConfigCh, {
        testSessionSpan: runSessionSpan,
        testModuleSpan: runModuleSpan,
        checkoutContext: runCheckoutContext,
      }),
    ])

    const testSessionSpan = sessionConfigRes?.testSessionSpan || runSessionSpan
    const testModuleSpan = sessionConfigRes?.testModuleSpan || runModuleSpan
    const checkoutContext = sessionConfigRes?.checkoutContext || runCheckoutContext
    const libraryConfig = libConfigRes?.libraryConfig || {}
    const repositoryRoot = checkoutContext?.repositoryRoot ||
      libConfigRes?.repositoryRoot ||
      sessionConfigRes?.repositoryRoot ||
      context.rootPath ||
      process.cwd()
    const codeOwnersEntries = checkoutContext
      ? checkoutContext.codeOwnersEntries
      : (libConfigRes?.codeOwnersEntries || sessionConfigRes?.codeOwnersEntries)
    const requestErrorTags = { ...libConfigRes?.requestErrorTags }

    const isCodeCoverageEnabled = Boolean(
      libraryConfig.isItrEnabled && libraryConfig.isCodeCoverageEnabled
    ) && !disableTestImpactAnalysis
    const isSuitesSkippingEnabled = Boolean(
      libraryConfig.isItrEnabled && libraryConfig.isSuitesSkippingEnabled
    ) && !disableTestImpactAnalysis
    const isImpactedTestsEnabled = Boolean(libraryConfig.isImpactedTestsEnabled)
    const isTestManagementTestsEnabled = Boolean(libraryConfig.isTestManagementEnabled) && !isBrowserOnlyRun
    const isFlakyTestRetriesEnabled = Boolean(libraryConfig.isFlakyTestRetriesEnabled) && !isBrowserOnlyRun

    const runChannelContext = {
      checkoutContext,
      testSessionSpan,
      testModuleSpan,
    }
    const [skippableRes, knownRes, modifiedRes, tmRes] = await Promise.all([
      isSuitesSkippingEnabled
        ? publishAsync(skippableSuitesCh, { ...runChannelContext, libraryConfig })
        : Promise.resolve(),
      ((libraryConfig.isEarlyFlakeDetectionEnabled && !isBrowserOnlyRun) ||
        libraryConfig.isKnownTestsEnabled ||
        isImpactedTestsEnabled)
        ? publishAsync(knownTestsCh, runChannelContext)
        : Promise.resolve(),
      isImpactedTestsEnabled ? publishAsync(modifiedFilesCh, runChannelContext) : Promise.resolve(),
      isTestManagementTestsEnabled ? publishAsync(testManagementTestsCh, runChannelContext) : Promise.resolve(),
    ])

    const hasKnownTestsData = Boolean(knownRes?.knownTests) && !knownRes?.err
    const isKnownTestsEnabled = hasKnownTestsData && Boolean(libraryConfig.isKnownTestsEnabled)
    const isEarlyFlakeDetectionEnabled = hasKnownTestsData &&
      Boolean(libraryConfig.isEarlyFlakeDetectionEnabled) &&
      !isBrowserOnlyRun
    const knownTests = extractKnownTestsForRstest(knownRes?.knownTests)
    const modifiedFiles = normalizeModifiedFilesMap(modifiedRes?.modifiedFiles, repositoryRoot)
    const testManagementTests = extractTestManagementForRstest(tmRes?.testManagementTests)
    const skippableSuitesSet = new Set(
      Array.isArray(skippableRes?.skippableSuites) ? skippableRes.skippableSuites : []
    )
    const itrCorrelationId = skippableRes?.itrCorrelationId

    const excludedCoveragePaths = new Set([normalizeFilePath(RSTEST_SETUP_FILE)])
    const coverageResolver = createSourceMapCoverageResolver(repositoryRoot, excludedCoveragePaths)

    const runState = {
      frameworkVersion,
      testCommand,
      repositoryRoot,
      codeOwnersEntries,
      checkoutContext,
      testSessionSpan,
      testModuleSpan,
      testSessionId: sessionConfigRes?.testSessionId,
      testModuleId: sessionConfigRes?.testModuleId,
      requestErrorTags,
      isWatchMode,
      disableTestImpactAnalysis,
      isBrowserOnlyRun,
      isCodeCoverageEnabled,
      isCoverageReportUploadEnabled: Boolean(libraryConfig.isCoverageReportUploadEnabled),
      isSuitesSkippingEnabled,
      isSuitesSkipped: false,
      numSkippedSuites: 0,
      allSuitesSkippedByTia: false,
      itrCorrelationId,
      skippableSuitesSet,
      unskippableSuites: new Set(),
      forcedToRunSuites: new Set(),
      knownTests,
      modifiedFiles,
      testManagementTests,
      isKnownTestsEnabled,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty: false,
      isImpactedTestsEnabled,
      isTestManagementTestsEnabled,
      isFlakyTestRetriesEnabled,
      coverageResolver,
      reportedFiles: new Set(),
      reportedSuitePaths: new Set(),
      seenEntryKeys: new Set(),
      tiaProjectStats: new Map(),
      selectedShardSuites: new Set(),
      selectedEntriesByProject: new Map(),
      skippedSuitesList: [],
      totalShardCandidateFiles: 0,
      publishedSkippedSuiteCount: 0,
      hasAnyFailedSuite: false,
      hasAnyPassedSuite: false,
      hasAnyQuarantinedSuppressedFailure: false,
      hasUnhandledRunnerErrors: false,
      hasCoverageError: false,
      hasCoverageThresholdError: false,
      coverageGeneratedInRun: false,
      generatedCoverageFiles: [],
      originalProjectSetupFiles: new Map(),
      readyFiles: new Set(),
      expectedRunnableTestIdsByFile: new Map(),
      initialProcessExitCode: process.exitCode,
      totalTestCount: 0,
      newTestCount: 0,
      coverageLinesPct: undefined,
      testManagementExecutions: new Map(),
      attemptToFixExecutions: new Map(),
      loggedAttemptToFixTests: new Set(),
      newTestsWithDynamicNames: new Set(),
    }

    activeRunStateByContext.set(context, runState)

    // Evaluate the initial EFD faulty-session threshold on the current shard's suites
    // (refined authoritatively from Rstest's resolved entries before workers spawn).
    if (isEarlyFlakeDetectionEnabled) {
      const discoveredEntries = []
      for (const project of projects) {
        if (!project) continue
        for (const absPath of discoverProjectTestFiles(project, context.rootPath, context.fileFilters)) {
          discoveredEntries.push({ project, testPath: absPath })
        }
      }
      const shard = context.normalizedConfig?.shard
      const targetEntries = shard && shard.count > 1
        ? getShardedEntries(discoveredEntries, shard, context.rootPath)
        : discoveredEntries
      let candidatePaths
      if (isOnlyFailuresActive(context)) {
        const entriesByProject = new Map()
        for (const entry of targetEntries) {
          const projectName = entry.project?.name || ''
          let set = entriesByProject.get(projectName)
          if (!set) {
            set = new Set()
            entriesByProject.set(projectName, set)
          }
          set.add(entry.testPath)
        }
        candidatePaths = selectOnlyFailuresFromCache(entriesByProject, context.rootPath)
      } else {
        candidatePaths = targetEntries.map(entry => entry.testPath)
      }
      const discoveredSuitePaths = new Set(
        candidatePaths.map(testPath => getTestSuitePath(testPath, repositoryRoot))
      )
      if (discoveredSuitePaths.size > 0) {
        runState.isEarlyFlakeDetectionFaulty = getIsFaultyEarlyFlakeDetection(
          [...discoveredSuitePaths],
          knownTests,
          libraryConfig.earlyFlakeDetectionFaultyThreshold
        )
      }
    }

    const userCoverageConfig = context.normalizedConfig?.coverage
    const isUserV8CoverageEnabled = Boolean(
      userCoverageConfig?.enabled && (userCoverageConfig.provider === 'v8' || !userCoverageConfig.provider)
    )

    // Write setup config file for worker processes.
    const defaultRetry = typeof context.normalizedConfig?.retry === 'number' ? context.normalizedConfig.retry : 0
    const defaultRepeats = typeof context.normalizedConfig?.repeats === 'number' ? context.normalizedConfig.repeats : 0
    const activeProjects = projects.filter(Boolean)
    const projectDefaults = activeProjects.map(project => ({
      name: project.name || '',
      rootPath: normalizeFilePath(project.rootPath || project.normalizedConfig?.root || context.rootPath || ''),
      retry: typeof project.normalizedConfig?.retry === 'number' ? project.normalizedConfig.retry : defaultRetry,
      repeats: typeof project.normalizedConfig?.repeats === 'number'
        ? project.normalizedConfig.repeats
        : defaultRepeats,
    }))
    const workerConfigPayload = {
      frameworkVersion,
      repositoryRoot,
      compiledOutputRoots: collectCompiledOutputRoots(context, activeProjects),
      isCodeCoverageEnabled,
      isUserV8CoverageEnabled,
      isKnownTestsEnabled,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty: runState.isEarlyFlakeDetectionFaulty,
      earlyFlakeDetectionRetryPolicy: libraryConfig.earlyFlakeDetectionRetryPolicy || EMPTY_EFD_RETRY_POLICY,
      isFlakyTestRetriesEnabled,
      flakyTestRetriesCount: libraryConfig.flakyTestRetriesCount || 0,
      isDynamicAtrEnabled: Boolean(libraryConfig.isDynamicAtrEnabled),
      dynamicAtrBuckets: libraryConfig.dynamicAtrBuckets || null,
      isImpactedTestsEnabled,
      isTestManagementTestsEnabled,
      attemptToFixRetries: libraryConfig.testManagementAttemptToFixRetries || 0,
      knownTests,
      modifiedFiles,
      testManagementTests,
      projectRetry: defaultRetry,
      projectRepeats: defaultRepeats,
      projectDefaults,
    }

    const tempConfig = writeWorkerConfigFile(workerConfigPayload)
    if (tempConfig) {
      context.workerEnv ||= {}
      context.workerEnv[RSTEST_CONFIG_FILE_ENV] = tempConfig.configPath
    }

    // Enable task declaration locations so Datadog reports accurate test.source.start lines
    // even when users keep Rstest's default `includeTaskLocation: false`.
    if (context.normalizedConfig) {
      context.normalizedConfig.includeTaskLocation = true
    }

    const parallelUserSetupPaths = new Set()
    /** @type {Map<object, Set<string>>} */
    const parallelWrappedSetupByProject = new Map()
    const addParallelWrappedSetupPath = (ownerProject, filePath) => {
      if (!ownerProject || typeof filePath !== 'string' || !filePath) return
      let set = parallelWrappedSetupByProject.get(ownerProject)
      if (!set) {
        set = new Set()
        parallelWrappedSetupByProject.set(ownerProject, set)
      }
      set.add(normalizeFilePath(filePath))
      set.add(normalizeFilePath(realpath(filePath)))
    }

    const injectSetupFiles = (cfg, filesToPrepend, parallelOpts) => {
      if (!cfg || cfg.browser?.enabled) return
      const setupFiles = Array.isArray(cfg.setupFiles)
        ? cfg.setupFiles
        : (typeof cfg.setupFiles === 'string' ? [cfg.setupFiles] : [])

      // Under `sequence.setupFiles: 'parallel'`, Rstest runs every setup file concurrently via
      // `Promise.allSettled`, which can race user setup calling `test.extend()` against Datadog's
      // wrapper installation. Wrap user setup files in a tiny orchestrator that installs Datadog's
      // wrappers first and then runs all user setup files in parallel.
      const setupOrder = cfg.sequence?.setupFiles || context.normalizedConfig?.sequence?.setupFiles
      const isParallelSetup = setupOrder === 'parallel'
      if (
        isParallelSetup &&
        parallelOpts &&
        tempConfig &&
        setupFiles.length > 0 &&
        setupFiles.every(f => typeof f === 'string' && f && !f.startsWith('data:'))
      ) {
        const resolvedUserSetupFiles = setupFiles.map(f =>
          path.isAbsolute(f) ? f : path.resolve(parallelOpts.projectRoot, f)
        )
        const orchestratorPath = writeParallelSetupOrchestratorFile(
          tempConfig.tempDir,
          parallelOpts.projectIndex,
          RSTEST_SETUP_FILE,
          resolvedUserSetupFiles
        )
        if (orchestratorPath) {
          excludedCoveragePaths.add(normalizeFilePath(orchestratorPath))
          addParallelWrappedSetupPath(parallelOpts.project, RSTEST_SETUP_FILE)
          for (const userPath of resolvedUserSetupFiles) {
            parallelUserSetupPaths.add(normalizeFilePath(userPath))
            addParallelWrappedSetupPath(parallelOpts.project, userPath)
          }
          if (parallelOpts.project) {
            runState.originalProjectSetupFiles.set(parallelOpts.project, [...setupFiles])
          }
          cfg.setupFiles = [orchestratorPath]
          return
        }
      }

      const missing = filesToPrepend.filter(filePath => filePath && !setupFiles.includes(filePath))
      if (missing.length > 0) {
        cfg.setupFiles = [...missing, ...setupFiles]
      }
    }

    injectSetupFiles(context.normalizedConfig, [RSTEST_SETUP_FILE])
    for (let i = 0; i < activeProjects.length; i++) {
      const project = activeProjects[i]
      if (project.normalizedConfig) {
        project.normalizedConfig.includeTaskLocation = true
      }
      if (project.runtimeConfig) {
        project.runtimeConfig.includeTaskLocation = true
      }
      if (!project.normalizedConfig?.browser?.enabled) {
        const projRoot = project.rootPath || project.normalizedConfig?.root || context.rootPath || process.cwd()
        const isParallelProject = (
          project.normalizedConfig?.sequence?.setupFiles ||
          context.normalizedConfig?.sequence?.setupFiles
        ) === 'parallel'
        const hasUserSetup = Array.isArray(project.normalizedConfig?.setupFiles) &&
          project.normalizedConfig.setupFiles.length > 0
        const markerPath = tempConfig && !(isParallelProject && hasUserSetup)
          ? writeProjectMarkerFile(tempConfig.tempDir, i)
          : null
        if (markerPath) {
          excludedCoveragePaths.add(normalizeFilePath(markerPath))
        }
        injectSetupFiles(
          project.normalizedConfig,
          markerPath ? [markerPath, RSTEST_SETUP_FILE] : [RSTEST_SETUP_FILE],
          { project, projectIndex: i, projectRoot: projRoot }
        )
      }
    }

    const nonTestPaths = collectNonTestEntryPaths(
      context,
      activeProjects,
      new Set([...excludedCoveragePaths, ...parallelUserSetupPaths])
    )
    const needsGlobalTestOptPlugin = isCodeCoverageEnabled ||
      isSuitesSkippingEnabled ||
      isEarlyFlakeDetectionEnabled
    for (const project of activeProjects) {
      if (project.normalizedConfig?.browser?.enabled || !project.normalizedConfig) continue
      const projectParallelPaths = parallelWrappedSetupByProject.get(project)
      if (!needsGlobalTestOptPlugin && (!projectParallelPaths || projectParallelPaths.size === 0)) {
        continue
      }
      if (!Array.isArray(project.normalizedConfig.plugins)) {
        project.normalizedConfig.plugins = []
      }
      const alreadyAdded = project.normalizedConfig.plugins.some(
        p => p && p.name === RSTEST_SOURCEMAP_PLUGIN_NAME
      )
      if (!alreadyAdded) {
        const scopedParallelMap = projectParallelPaths && projectParallelPaths.size > 0
          ? new Map([[project, projectParallelPaths]])
          : undefined
        project.normalizedConfig.plugins.push(createTestOptimizationPlugin({
          context,
          projects: activeProjects,
          runState,
          coverageResolver,
          nonTestPaths,
          parallelWrappedSetupByProject: scopedParallelMap,
          tempConfig,
          workerConfigPayload,
          earlyFlakeDetectionFaultyThreshold: libraryConfig.earlyFlakeDetectionFaultyThreshold,
        }))
      }
    }

    let interruptedSignal = null
    let signalObserversInstalled = false
    const removeSignalObservers = () => {
      if (!signalObserversInstalled) return
      signalObserversInstalled = false
      for (const sig of FATAL_SIGNALS) {
        process.off(sig, onFatalSignalObserved)
      }
    }
    const onFatalSignalObserved = (sig) => {
      interruptedSignal = sig
      // If Rstest has not installed its own signal handler (e.g. early startup), restore
      // default signal termination instead of swallowing the signal.
      if (process.listenerCount(sig) <= 1) {
        removeSignalObservers()
        try {
          process.kill(process.pid, sig)
        } catch {}
      }
    }

    let finalizePromise
    const finalizeRun = (runError) => {
      if (finalizePromise) return finalizePromise
      finalizePromise = (async () => {
        removeSignalObservers()
        exitWorkerEnvIsolation()
        if (tempConfig) {
          cleanupTempDir(tempConfig.tempDir)
        }

        if (
          isEarlyFlakeDetectionEnabled &&
          !runState.isEarlyFlakeDetectionFaulty &&
          runState.reportedSuitePaths.size > 0
        ) {
          const projectSuites = [...runState.reportedSuitePaths].map(
            filePath => getTestSuitePath(filePath, repositoryRoot)
          )
          runState.isEarlyFlakeDetectionFaulty = getIsFaultyEarlyFlakeDetection(
            projectSuites,
            knownTests,
            libraryConfig.earlyFlakeDetectionFaultyThreshold
          )
        }

        // Upload coverage reports only when the active Rstest run generated them.
        if (
          libraryConfig.isCoverageReportUploadEnabled &&
          context.normalizedConfig?.coverage?.enabled &&
          runState.coverageGeneratedInRun &&
          runState.generatedCoverageFiles.length > 0
        ) {
          const generatedFiles = runState.generatedCoverageFiles
          runState.coverageGeneratedInRun = false
          runState.generatedCoverageFiles = []
          await publishAsync(coverageReportCh, {
            rootDir: getCoverageReportRootDir(context),
            generatedFiles,
            isCoverageReportUploadEnabled: runState.isCoverageReportUploadEnabled,
            testEnvironmentMetadata: runState.checkoutContext?.testEnvironmentMetadata,
          })
        }

        const exitCodeValue = getContextExitCode(context)
        const hasErrors = Boolean(runError || interruptedSignal || runState.hasAnyFailedSuite || exitCodeValue !== 0)
        const emptyReason = resolveEmptySessionReason(context, runState, hasErrors)
        let sessionStatus = 'pass'
        if (hasErrors) {
          sessionStatus = 'fail'
        } else if (emptyReason) {
          sessionStatus = 'skip'
        }

        await publishAsync(sessionFinishCh, {
          testSessionSpan: runState.testSessionSpan,
          testModuleSpan: runState.testModuleSpan,
          status: sessionStatus,
          error: runError ? normalizeRstestError(runError) : undefined,
          testCodeCoverageLinesTotal: runState.coverageLinesPct,
          isEarlyFlakeDetectionEnabled,
          isEarlyFlakeDetectionFaulty: runState.isEarlyFlakeDetectionFaulty,
          isTestManagementTestsEnabled,
          isCodeCoverageEnabled,
          isSuitesSkippingEnabled,
          isSuitesSkipped: runState.isSuitesSkipped,
          numSkippedSuites: runState.numSkippedSuites,
          hasUnskippableSuites: runState.unskippableSuites.size > 0,
          hasForcedToRunSuites: runState.forcedToRunSuites.size > 0,
          requestErrorTags: runState.requestErrorTags,
          testSessionEmptyReason: emptyReason,
        })

        logTestOptimizationSummary({
          attemptToFixExecutions: runState.attemptToFixExecutions,
          testManagementExecutions: runState.testManagementExecutions,
          newTestsWithDynamicNames: runState.newTestsWithDynamicNames,
        })

        activeRunStateByContext.delete(context)
      })()
      return finalizePromise
    }

    let keepAliveForWatch = false
    let closeWatchWrapperDepth = 0

    // Register main-process Datadog reporter ahead of built-in reporters (such as Rstest's
    // programmatic result reporter) so quarantine reconciliation runs before results are captured.
    const reporter = createDatadogRstestReporter(context, runState, {
      tempConfig,
      workerConfigPayload,
      earlyFlakeDetectionFaultyThreshold: libraryConfig.earlyFlakeDetectionFaultyThreshold,
      onExitSession: async () => {
        // When closing through `wrappedCloseWatchSession`, defer finalization to the wrapper's
        // `finally` so any globalTeardown rejection from `watchTeardown.close()` is captured on
        // the session span. Still finalize here for direct watch teardown or signal-interrupted
        // one-shot CLI shutdown (where Rstest calls `process.exit()` right after `onExit()`).
        if (closeWatchWrapperDepth > 0) {
          return
        }
        if (keepAliveForWatch || interruptedSignal || getContextExitCode(context) >= 128) {
          await finalizeRun()
        }
      },
    })
    if (!Array.isArray(context.reporters)) {
      context.reporters = []
    }
    context.reporters.unshift(reporter)

    let runError
    enterWorkerEnvIsolation()
    if (!isWatchMode && !context.embedded) {
      signalObserversInstalled = true
      for (const sig of FATAL_SIGNALS) {
        process.on(sig, onFatalSignalObserved)
      }
    }
    try {
      const result = await originalRunTests.apply(this, arguments)
      if (isWatchMode && typeof context.closeWatchSession === 'function') {
        keepAliveForWatch = true
        const originalCloseWatchSession = context.closeWatchSession
        context.closeWatchSession = async function wrappedCloseWatchSession () {
          closeWatchWrapperDepth++
          let closeError
          try {
            return await originalCloseWatchSession.apply(this, arguments)
          } catch (err) {
            closeError = err
            throw err
          } finally {
            closeWatchWrapperDepth--
            await finalizeRun(closeError)
          }
        }
      }
      return result
    } catch (err) {
      runError = err
      throw err
    } finally {
      if (!keepAliveForWatch) {
        await finalizeRun(runError)
      }
    }
  }

  return exports
}

/**
 * Wraps `@rstest/core`'s `generateCoverage(context, coverageMap, coverageProvider, ...)` to:
 * 1. Capture the session-level line coverage percentage (`test.code_coverage.lines_pct`).
 * 2. Track whether reports were actually generated by the active run and which files changed.
 * 3. Distinguish coverage report/threshold errors from quarantined test failures.
 *
 * @param {object} exports
 */
function instrumentGenerateCoverage (exports) {
  if (!exports || typeof exports.generateCoverage !== 'function') return exports

  const originalGenerateCoverage = exports.generateCoverage

  exports.generateCoverage = async function wrappedGenerateCoverage (context, coverageMap, coverageProvider) {
    const runState = context ? activeRunStateByContext.get(context) : undefined
    const rootDir = context ? getCoverageReportRootDir(context) : ''
    const trackFiles = Boolean(runState?.isCoverageReportUploadEnabled && rootDir)
    const beforeSnapshot = trackFiles ? snapshotDirectoryFiles(rootDir) : null
    const exitCodeBefore = getContextExitCode(context)

    // Restore original user setupFiles on normalizedConfig during coverage filtering so
    // Rstest's `getSetupCoverageExcludes` excludes user setup files wrapped by our parallel orchestrator.
    const swappedSetupFiles = []
    if (runState?.originalProjectSetupFiles?.size > 0) {
      const candidateProjects = new Set(runState.originalProjectSetupFiles.keys())
      if (Array.isArray(context?.projects)) {
        for (const proj of context.projects) {
          if (proj) candidateProjects.add(proj)
        }
      }
      for (const project of candidateProjects) {
        const originalSetup = findOriginalSetupFilesForProject(project, runState)
        if (originalSetup && project?.normalizedConfig && Array.isArray(project.normalizedConfig.setupFiles)) {
          swappedSetupFiles.push([project, project.normalizedConfig.setupFiles])
          project.normalizedConfig.setupFiles = [...project.normalizedConfig.setupFiles, ...originalSetup]
        }
      }
    }

    let coverageRaisedExitCode = false
    let wrappedExitCodeRaise = false
    const origExitCodeRaise = context?.exitCode && typeof context.exitCode.raise === 'function'
      ? context.exitCode.raise
      : null

    if (origExitCodeRaise) {
      try {
        context.exitCode.raise = function trackedExitCodeRaise (code) {
          if (code === undefined || code !== 0) {
            coverageRaisedExitCode = true
          }
          return origExitCodeRaise.apply(this, arguments)
        }
        wrappedExitCodeRaise = true
      } catch {}
    }

    let reportsSucceeded = false
    let wrappedGenerateReports = false
    const origGenerateReports = coverageProvider && typeof coverageProvider.generateReports === 'function'
      ? coverageProvider.generateReports
      : null

    if (origGenerateReports) {
      wrappedGenerateReports = true
      coverageProvider.generateReports = async function trackedGenerateReports () {
        const res = await origGenerateReports.apply(this, arguments)
        reportsSucceeded = true
        return res
      }
    }

    try {
      const result = await originalGenerateCoverage.apply(this, arguments)
      const exitCodeAfter = getContextExitCode(context)
      const coverageSignaledFailure = coverageRaisedExitCode || exitCodeAfter > exitCodeBefore
      if (runState) {
        const generated = wrappedGenerateReports ? reportsSucceeded : !coverageSignaledFailure
        if (generated) {
          runState.coverageGeneratedInRun = true
          if (trackFiles && beforeSnapshot) {
            runState.generatedCoverageFiles = diffDirectoryFiles(beforeSnapshot, rootDir)
          }
          if (coverageSignaledFailure) {
            runState.hasCoverageThresholdError = true
          }
        } else if (coverageSignaledFailure || wrappedGenerateReports) {
          runState.hasCoverageError = true
        }
        try {
          if (coverageMap && typeof coverageMap.getCoverageSummary === 'function') {
            const summary = coverageMap.getCoverageSummary()
            const linesPct = summary?.lines?.pct
            if (typeof linesPct === 'number' && !Number.isNaN(linesPct)) {
              runState.coverageLinesPct = linesPct
            }
          }
        } catch (err) {
          log.debug('Failed to extract Rstest code coverage lines percentage: %s', err)
        }
      }
      return result
    } catch (err) {
      if (runState) {
        runState.hasCoverageError = true
      }
      throw err
    } finally {
      if (wrappedExitCodeRaise) {
        context.exitCode.raise = origExitCodeRaise
      }
      if (wrappedGenerateReports) {
        coverageProvider.generateReports = origGenerateReports
      }
      for (const [project, previousSetup] of swappedSetupFiles) {
        project.normalizedConfig.setupFiles = previousSetup
      }
    }
  }

  return exports
}

module.exports = {
  instrumentGenerateCoverage,
  instrumentRunTests,
}
