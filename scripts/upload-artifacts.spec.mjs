import assert from 'node:assert/strict'
import fs from 'node:fs'

import { describe, it } from 'mocha'
import YAML from 'yaml'

/**
 * @param {string} value
 */
function expression (value) {
  return '$' + `{{ ${value} }}`
}

const actions = [
  {
    name: 'coverage',
    path: '../.github/actions/upload-coverage-artifact/action.yml',
    primary: `coverage-${expression('inputs.flags')}__${expression('github.job')}-${expression('strategy.job-index')}`,
    retrySuffix: `-retry-${expression('github.run_attempt')}`,
  },
  {
    name: 'JUnit',
    path: '../.github/actions/upload-junit-artifacts/action.yml',
    primary: `junit-${expression('inputs.id')}-attempt-${expression('github.run_attempt')}-` +
      `check-run-${expression('job.check_run_id')}`,
    retrySuffix: '-retry',
  },
]

for (const { name, path, primary, retrySuffix } of actions) {
  describe(`${name} artifact upload`, () => {
    const action = YAML.parse(fs.readFileSync(new URL(path, import.meta.url), 'utf8'))

    it('retries under a distinct name after a failed upload', () => {
      const uploads = action.runs.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))

      assert.strictEqual(uploads.length, 2)
      assert.strictEqual(uploads[0]['continue-on-error'], true)
      assert.strictEqual(uploads[1].if.includes("steps.upload.outcome == 'failure'"), true)
      assert.strictEqual(uploads[1]['continue-on-error'], undefined)
      assert.strictEqual(uploads[0].with.name, primary)
      assert.strictEqual(uploads[1].with.name, primary + retrySuffix)
      assert.strictEqual(uploads[1].with.overwrite, undefined)
    })
  })
}

describe('JUnit artifact retention', () => {
  const callers = [
    'instrumentations/test',
    'plugins/integration-test',
    'plugins/integration-test-newest-lts',
    'plugins/test',
    'plugins/test-and-upstream',
    'plugins/upstream',
  ]
  for (const path of callers) {
    it(`passes failure status from the ${path} composite`, () => {
      const action = YAML.parse(
        fs.readFileSync(new URL(`../.github/actions/${path}/action.yml`, import.meta.url), 'utf8')
      )
      const upload = action.runs.steps.find(step => step.uses === './.github/actions/upload-junit-artifacts')
      assert.strictEqual(upload.with.failed, expression("github.action_status == 'failure'"))
    })
  }
})
