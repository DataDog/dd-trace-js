import assert from 'node:assert/strict'
import fs from 'node:fs'

import { describe, it } from 'mocha'
import YAML from 'yaml'

import { RECOVERY_CHECK_SUFFIX } from './test-recovery-evidence.mjs'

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
    primary: expression("format('junit-{0}-attempt-{1}-check-run-{2}-{3}', inputs.id, " +
      'github.run_attempt, job.check_run_id, steps.check.outputs.outcome)'),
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
      assert.strictEqual(uploads[1].with.name, name === 'JUnit'
        ? primary.replace("{3}'", "{3}-retry'")
        : primary + retrySuffix)
      assert.strictEqual(uploads[1].with.overwrite, undefined)
    })
  })
}

describe('JUnit recovery evidence', () => {
  it('records the enclosing composite failure and job identity with one-day retention', () => {
    const action = YAML.parse(fs.readFileSync(new URL(junitActionPath, import.meta.url), 'utf8'))
    const failedDefault = expression("github.action_status == 'failure' && 'true' || 'false'")
    const check = action.runs.steps.find(step => step.id === 'check')
    const uploads = action.runs.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))
    assert.strictEqual(action.inputs.failed.default, failedDefault)
    assert.strictEqual(check.env.OUTCOME, expression("(inputs.failed == 'true' || job.status == 'failure')" +
      " && 'failed' || 'passed'"))
    assert.strictEqual(check.env.JOB_MATRIX, expression('toJSON(matrix)'))
    assert.match(check.run, /"\$GITHUB_JOB" "\$JOB_MATRIX" > junit-job\.txt/)
    assert.deepStrictEqual(uploads.map(step => step.with.path), ['*.xml\njunit-job.txt\n', '*.xml\njunit-job.txt\n'])
    assert.deepStrictEqual(uploads.map(step => step.with['retention-days']), [1, 1])
  })

  it('uses the current-run artifact service and publishes to the check read by the report', () => {
    const caller = YAML.parse(fs.readFileSync(new URL('../.github/workflows/platform.yml', import.meta.url), 'utf8'))
    const job = caller.jobs['test-recoveries']
    const workflow = YAML.parse(fs.readFileSync(new URL('../' + job.uses.slice(2), import.meta.url), 'utf8'))
    const record = workflow.jobs.record
    const download = record.steps.find(step => step.uses?.startsWith('actions/download-artifact@'))

    const checkName = job.name.replace(expression('github.workflow'), caller.name) + ' / ' + record.name
    assert.strictEqual(checkName, caller.name + RECOVERY_CHECK_SUFFIX)
    assert.strictEqual(job.if, "!cancelled() && github.run_attempt != '1'")
    assert.strictEqual(record['continue-on-error'], true)
    assert.strictEqual(download.with['github-token'], undefined)
    assert.strictEqual(download.with['skip-decompress'], true)
    assert.strictEqual(download.with.pattern, 'junit-*-attempt-{*-check-run-*-failed,' +
      expression('github.run_attempt') + '-check-run-*-passed}{,-retry}')
  })
})
