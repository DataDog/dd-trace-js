import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { captureDeclarations } from './vitest-no-worker-init-annotations.mjs'

const worker = globalThis.__vitest_worker__
// This setup file runs without dd-trace, so config/helper.js is unavailable.
// eslint-disable-next-line eslint-rules/eslint-process-env
const { DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, VITEST_VM_POOL } = process.env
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

  const { setup } = await import('./vitest-no-worker-init-setup.mjs')
  setup()
}
