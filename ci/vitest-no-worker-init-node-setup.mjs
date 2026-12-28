import fs from 'node:fs'
import inspector from 'node:inspector'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import v8 from 'node:v8'

import { captureDeclarations } from './vitest-no-worker-init-annotations.mjs'

// Every test file has its own VM context, but they share the worker's process object.
const COVERAGE_SESSION = Symbol.for('dd-trace.vitest.coverage-session')
const BUILTIN_VITEST_ENVIRONMENTS = new Set(['node', 'jsdom', 'happy-dom', 'edge-runtime'])
const worker = globalThis.__vitest_worker__
// This setup file runs without dd-trace, so config/helper.js is unavailable.
// eslint-disable-next-line eslint-rules/eslint-process-env
const { DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, NODE_V8_COVERAGE, VITEST_VM_POOL } = process.env
const isNoWorkerInitActive =
  DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE === '1' ||
  DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE === 'true'
const isVmWorker = VITEST_VM_POOL === '1' ||
  worker?.ctx?.pool === 'vmForks' ||
  worker?.ctx?.pool === 'vmThreads'

if (worker && (isNoWorkerInitActive || isVmWorker)) {
  // Vitest's resolver selects the running installation even when config.root contains another copy.
  // Vitest 3 uses Vite Node's resolveId RPC; Vitest 4+ uses Vite's named environments.
  const { id } = worker.moduleCache
    ? await worker.rpc.resolveId('vitest', undefined, 'ssr')
    : await worker.rpc.resolve('vitest', undefined, '__vitest__')
  const vitestUrl = id.startsWith('file:') ? id : pathToFileURL(id).href
  const vitestRequire = createRequire(vitestUrl)
  const vitest = await import(vitestUrl)
  const vitestRunner = vitest.TestRunner || await import(pathToFileURL(vitestRequire.resolve('vitest/suite')).href)

  globalThis[Symbol.for('dd-trace.vitest.api')] = vitest
  globalThis[Symbol.for('dd-trace.vitest.set-fn')] =
    vitestRunner.setTestFn && vitestRunner.setTestFn !== vitestRunner.getTestFn
      ? vitestRunner.setTestFn
      : vitestRunner.setFn
  globalThis[Symbol.for('dd-trace.vitest.get-hooks')] = vitestRunner.getSuiteHooks || vitestRunner.getHooks
  globalThis[Symbol.for('dd-trace.vitest.get-current-suite')] = vitestRunner.getCurrentSuite
  globalThis[Symbol.for('dd-trace.vitest.skip-task')] = skip => skip('Skipped by Datadog Test Optimization')
  captureDeclarations(vitest.test, vitestRunner.getCurrentSuite)

  const { parseProvidedContextValue, setup } = await import('./vitest-no-worker-init-setup.mjs')
  if (isVmWorker) {
    collectVmCoverage(vitest, parseProvidedContextValue)
  }
  setup()
}

/**
 * Collects the files a VM pool test suite covers and reports them through the suite task metadata.
 *
 * VM pool workers run without dd-trace, so the main-process reporter turns the file list into TIA coverage.
 *
 * @param {typeof import('vitest')} vitest
 * @param {(value: object | string | undefined) => object | string} parseProvidedContextValue
 */
function collectVmCoverage (vitest, parseProvidedContextValue) {
  let isCodeCoverageEnabled = false
  let repositoryRoot
  try {
    isCodeCoverageEnabled = vitest.inject('_ddIsCodeCoverageEnabled') === true
    repositoryRoot = parseProvidedContextValue(vitest.inject('_ddRepositoryRoot'))
  } catch {}
  // Setup files evaluated in parallel, custom VM environments, custom runners, or custom coverage providers can execute
  // repository code outside the suite's coverage window or own V8 counters, so skip VM coverage collection.
  // The main process does not skip these suites either.
  // The environment object can declare any name, so use the one Vitest resolved it from.
  const environmentName = worker.ctx?.environment?.name
  const coverageOptions = worker.config?.coverage
  if (!isCodeCoverageEnabled || typeof repositoryRoot !== 'string' ||
    worker.config?.sequence?.setupFiles === 'parallel' ||
    Boolean(worker.config?.runner) ||
    (coverageOptions?.enabled === true && coverageOptions.provider === 'custom') ||
    (typeof environmentName === 'string' && !BUILTIN_VITEST_ENVIRONMENTS.has(environmentName))) return

  // Node.js (NODE_V8_COVERAGE) and Vitest's V8 provider can already own precise coverage. Only read their counters.
  const usesVitestV8Coverage = coverageOptions?.enabled === true && coverageOptions.provider === 'v8'
  const usesExternalV8Coverage = usesVitestV8Coverage || Boolean(NODE_V8_COVERAGE)
  // Starting precise coverage walks the whole heap, so every suite in the worker shares one session.
  let session = process[COVERAGE_SESSION]
  try {
    if (!session) {
      session = new inspector.Session()
      session.connect()
      if (!usesExternalV8Coverage) {
        session.post('Profiler.enable')
        // Without call counts, V8 reports each function once per session and later suites would miss shared files.
        session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
      }
      process[COVERAGE_SESSION] = session
    } else if (!usesExternalV8Coverage) {
      // Reading resets the counters, which drops what ran since the previous suite, even if that one failed to load.
      session.post('Profiler.takePreciseCoverage')
    } else if (!usesVitestV8Coverage) {
      // Node.js writes its counters before resetting them, so its report stays complete. Vitest resets its own.
      v8.takeCoverage()
    }
  } catch {
    disconnect(session)
    return
  }

  // The first aroundAll hook is the outermost one, so it resumes after every user hook and teardown has run.
  // eslint-disable-next-line no-empty-pattern
  vitest.aroundAll(async function (runSuite, {}, suite) {
    try {
      await runSuite()
    } finally {
      try {
        const coverage = await new Promise((resolve, reject) => {
          session.post(
            usesExternalV8Coverage ? 'Profiler.getBestEffortCoverage' : 'Profiler.takePreciseCoverage',
            (error, result) => error ? reject(error) : resolve(result)
          )
        })
        const file = suite?.file || suite
        if (file) {
          file.meta ||= {}
          file.meta.__ddTestOptCoverageFiles = getCoveredFiles(coverage, repositoryRoot)
        }
      } catch {
        // Incomplete coverage would let TIA skip suites it must run, so report none.
      }
    }
  })
}

/**
 * Returns the repository files with executed code, resolving symlinks like the worker instrumentation does.
 *
 * @param {{ result: Array<{ url: string, functions: Array<{ ranges: Array<{ count: number }> }> }> }} coverage
 * @param {string} repositoryRoot
 * @returns {string[]}
 */
function getCoveredFiles (coverage, repositoryRoot) {
  const files = new Set()
  for (const { functions, url } of coverage.result) {
    if (!url || !functions.some(({ ranges }) => ranges.some(({ count }) => count > 0))) continue

    let filename
    if (url.startsWith('file://')) {
      try {
        filename = fileURLToPath(url)
      } catch {
        continue
      }
    } else if (path.isAbsolute(url)) {
      filename = url
    } else {
      continue
    }

    try {
      filename = fs.realpathSync(filename)
    } catch {}

    const relativeFilename = path.relative(repositoryRoot, filename)
    if (relativeFilename !== '..' &&
      !relativeFilename.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeFilename) &&
      !relativeFilename.startsWith(`node_modules${path.sep}`) &&
      !relativeFilename.includes(`${path.sep}node_modules${path.sep}`)) {
      files.add(filename)
    }
  }
  return [...files]
}

/**
 * @param {import('node:inspector').Session | undefined} session
 */
function disconnect (session) {
  process[COVERAGE_SESSION] = undefined
  try {
    session?.disconnect()
  } catch {}
}
