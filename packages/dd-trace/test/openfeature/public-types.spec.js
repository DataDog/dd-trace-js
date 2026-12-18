'use strict'

const assert = require('node:assert/strict')
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')
const ts = require('typescript')

const repoRoot = path.resolve(__dirname, '../../../..')

// Copy only shipped declarations so the consumer cannot resolve the tracer's devDependencies.
const declarationPaths = [
  'openfeature.d.ts',
  'openfeature/rules-based.d.ts',
  'vendor/dist/@datadog/openfeature-node-server/index.d.ts',
  'vendor/dist/@datadog/openfeature-node-server/rules-based/index.d.ts',
]

describe('standalone OpenFeature public types', function () {
  this.timeout(10000)

  let directory

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'dd-trace-openfeature-types-'))
    const packageRoot = path.join(directory, 'node_modules/dd-trace')
    for (const filename of declarationPaths) {
      const target = path.join(packageRoot, filename)
      mkdirSync(path.dirname(target), { recursive: true })
      copyFileSync(path.join(repoRoot, filename), target)
    }
    writeFileSync(path.join(directory, 'consumer.ts'), `
      import {
        configurationToString,
        DatadogCoreProvider,
        fetchRulesConfiguration,
        createDatadogExposureLoggingHook,
        createDatadogEvaluationLoggingHook,
        composeDatadogTrackingHooks,
      } from 'dd-trace/openfeature/rules-based';
      import type { DatadogTrackingHooks } from 'dd-trace/openfeature/rules-based';

      const tracking = composeDatadogTrackingHooks(
        createDatadogExposureLoggingHook(), createDatadogEvaluationLoggingHook()
      );
      const hooks: DatadogCoreProvider['hooks'] = [...tracking.hooks];
      const valid: DatadogTrackingHooks['hooks'] = [{ before: () => ({ targetingKey: 'subject' }) }];
      // @ts-expect-error A hook cannot return a number from before, even with skipLibCheck enabled.
      const invalid: DatadogTrackingHooks['hooks'] = [{ before: () => 42 }];
      async function serialize() {
        return configurationToString(await fetchRulesConfiguration({ apiKey: 'key', env: 'test' }));
      }
    `)
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  for (const skipLibCheck of [false, true]) {
    it(`keeps codecs and hooks typed without the OpenFeature SDK (skipLibCheck=${skipLibCheck})`, () => {
      const consumer = path.join(directory, 'consumer.ts')
      const options = {
        noEmit: true,
        strict: true,
        skipLibCheck,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.Node16,
        moduleResolution: ts.ModuleResolutionKind.Node16,
        types: ['node'],
        typeRoots: [path.join(repoRoot, 'node_modules/@types')],
      }
      const sdk = ts.resolveModuleName('@openfeature/server-sdk', consumer, options, ts.sys)
      assert.strictEqual(sdk.resolvedModule, undefined)
      const program = ts.createProgram([consumer], options)
      const errors = ts.getPreEmitDiagnostics(program).map(diagnostic =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      assert.deepStrictEqual(errors, [])
    })
  }
})
