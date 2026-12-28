import * as vitest from 'vitest'

import { captureDeclarations } from './vitest-no-worker-init-annotations.mjs'

const vitestRunner = vitest.TestRunner || await import('vitest/suite')
globalThis[Symbol.for('dd-trace.vitest.set-fn')] =
  vitestRunner.setTestFn && vitestRunner.setTestFn !== vitestRunner.getTestFn
    ? vitestRunner.setTestFn
    : vitestRunner.setFn
globalThis[Symbol.for('dd-trace.vitest.get-hooks')] = vitestRunner.getSuiteHooks || vitestRunner.getHooks
globalThis[Symbol.for('dd-trace.vitest.get-current-suite')] = vitestRunner.getCurrentSuite
captureDeclarations(vitest.test, vitestRunner.getCurrentSuite)
globalThis[Symbol.for('dd-trace.vitest.browser-context-importer')] = () => import('@vitest/browser/context')

const { setup } = await import('./vitest-no-worker-init-setup.mjs')
setup()
