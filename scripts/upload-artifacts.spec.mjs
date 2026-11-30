import assert from 'node:assert/strict'
import fs from 'node:fs'

import { describe, it } from 'mocha'
import YAML from 'yaml'

const junitActionPath = '../.github/actions/upload-junit-artifacts/action.yml'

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
    path: junitActionPath,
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
  it('defaults to the enclosing composite failure status', () => {
    const action = YAML.parse(fs.readFileSync(new URL(junitActionPath, import.meta.url), 'utf8'))
    const failedDefault = expression("github.action_status == 'failure' && 'true' || 'false'")
    const retention = expression(
      "(inputs.failed == 'true' || job.status == 'failure' || github.run_attempt != '1') && 14 || 1"
    )
    const check = action.runs.steps.find(step => step.id === 'check')
    const uploads = action.runs.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))
    const retentionOutput = expression('steps.check.outputs.retention_days')

    assert.strictEqual(action.inputs.failed.default, failedDefault)
    assert.strictEqual(check.env.RETENTION_DAYS, retention)
    assert.match(check.run, /echo "retention_days=\$RETENTION_DAYS" >> "\$GITHUB_OUTPUT"/)
    assert.deepStrictEqual(uploads.map(step => step.with['retention-days']), [retentionOutput, retentionOutput])
  })
})
