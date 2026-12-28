import { test, TestRunner } from 'vitest'

import { captureDeclarations } from './vitest-no-worker-init-annotations.mjs'

captureDeclarations(test, TestRunner.getCurrentSuite)

globalThis[Symbol.for('dd-trace.vitest.browser-context-importer')] = () => import('vitest/browser')
globalThis[Symbol.for('dd-trace.vitest.get-hooks')] = TestRunner.getSuiteHooks || TestRunner.getHooks
globalThis[Symbol.for('dd-trace.vitest.get-current-suite')] = TestRunner.getCurrentSuite
globalThis[Symbol.for('dd-trace.vitest.skip-task')] = skip => skip('Skipped by Datadog Test Optimization')

const { setup } = await import('./vitest-no-worker-init-setup.mjs')
setup()
