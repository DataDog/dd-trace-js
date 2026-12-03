import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'

import { groupRunJunitReports, junitUploadEnv, junitUploadXpathTags, summarizeJunitUploads } from './upload-junit.mjs'

/**
 * @param {Record<string, string | undefined>} [props]
 */
function report (props = {}) {
  const properties = [
    '<property name="node_version" value="22.0.0"/>',
    ...Object.entries(props)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `<property name="${name}" value="${value}"/>`),
  ].join('')
  return `<testsuites><testsuite name="suite"><properties>${properties}</properties>` +
    '<testcase name="test"/></testsuite></testsuites>'
}

describe('upload-junit', () => {
  describe('groupRunJunitReports', () => {
    let dir

    /**
     * @param {string} relativePath
     * @param {string} content
     */
    function writeReport (relativePath, content) {
      const path = join(dir, relativePath)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, content)
      return path
    }

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'upload-junit-'))
    })

    afterEach(() => {
      rmSync(dir, { force: true, recursive: true })
    })

    it('returns an empty array when the run directory does not exist', () => {
      assert.deepEqual(groupRunJunitReports(join(dir, 'missing'), '111'), [])
    })

    it('groups reports by run attempt and job id and decodes XML-escaped metadata', () => {
      const a1 = writeReport('junit-a/node-20.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1001',
        DD_GITHUB_JOB_NAME: 'openai (&quot;latest&quot; &amp; esm)',
        'ci.job.name': 'openai',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))
      const a2 = writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1001',
        DD_GITHUB_JOB_NAME: 'openai (&quot;latest&quot; &amp; esm)',
        'ci.job.name': 'openai',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))
      const b = writeReport('junit-b/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1002',
        DD_GITHUB_JOB_NAME: 'typesafe',
        'ci.job.name': 'typesafe',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))
      const rerun = writeReport('junit-b-retry-2/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '2',
        JOB_CHECK_RUN_ID: '2002',
        DD_GITHUB_JOB_NAME: 'typesafe',
        'ci.job.name': 'typesafe',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))

      const groups = groupRunJunitReports(dir, '111')

      assert.deepEqual(new Set(groups.map(group => ({ ...group, files: new Set(group.files) }))), new Set([
        {
          runId: '111',
          runAttempt: '1',
          jobId: '1001',
          jobDisplayName: 'openai ("latest" & esm)',
          jobName: 'openai',
          workflowName: 'LLMObs & AI',
          runNumber: '33946',
          files: new Set([a1, a2]),
        },
        {
          runId: '111',
          runAttempt: '1',
          jobId: '1002',
          jobDisplayName: 'typesafe',
          jobName: 'typesafe',
          workflowName: 'LLMObs & AI',
          runNumber: '33946',
          files: new Set([b]),
        },
        {
          runId: '111',
          runAttempt: '2',
          jobId: '2002',
          jobDisplayName: 'typesafe',
          jobName: 'typesafe',
          workflowName: 'LLMObs & AI',
          runNumber: '33946',
          files: new Set([rerun]),
        },
      ]))
    })

    it('groups reports without a stamped job id by run attempt and keeps unstamped reports separate', () => {
      const attemptOnly = writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        'ci.job.name': 'container-job',
      }))
      const unstamped = writeReport('junit-b/node-20.0.0-junit.xml', report({
        JOB_CHECK_RUN_ID: '9999',
      }))

      const groups = groupRunJunitReports(dir, '111')

      assert.deepEqual(new Set(groups), new Set([
        { runId: '111', runAttempt: '1', jobId: undefined, files: [attemptOnly] },
        { runId: '111', runAttempt: undefined, jobId: undefined, files: [unstamped] },
      ]))
    })

    it('ignores files that are not junit reports', () => {
      const junit = writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
      }))
      writeReport('junit-a/coverage.xml', report({ GITHUB_RUN_ATTEMPT: '1' }))
      writeReport('junit-a/notes.txt', 'not a report')

      assert.deepEqual(groupRunJunitReports(dir, '111'), [
        { runId: '111', runAttempt: '1', jobId: undefined, files: [junit] },
      ])
    })
  })

  describe('junitUploadEnv', () => {
    it('sets originating run and job metadata when run attempt and job id are stamped', () => {
      assert.deepEqual(junitUploadEnv({
        runId: '111',
        runAttempt: '2',
        jobId: '144212752868',
        jobDisplayName: 'openai (latest)',
        jobName: 'openai',
        workflowName: 'LLMObs',
        runNumber: '33946',
      }), {
        GITHUB_WORKFLOW: 'LLMObs',
        GITHUB_JOB: 'openai',
        GITHUB_RUN_ID: '111',
        GITHUB_RUN_NUMBER: '33946',
        JOB_CHECK_RUN_ID: '144212752868',
        DD_GITHUB_JOB_NAME: 'openai (latest)',
        GITHUB_RUN_ATTEMPT: '2',
      })
    })

    it('keeps optional job fields blank when only run attempt and job id are stamped', () => {
      assert.deepEqual(junitUploadEnv({
        runId: '111',
        runAttempt: '2',
        jobId: '144212752868',
      }), {
        GITHUB_WORKFLOW: '',
        GITHUB_JOB: '',
        GITHUB_RUN_ID: '111',
        GITHUB_RUN_NUMBER: '',
        JOB_CHECK_RUN_ID: '144212752868',
        DD_GITHUB_JOB_NAME: '',
        GITHUB_RUN_ATTEMPT: '2',
      })
    })

    it('sets only the run id and attempt when job id is missing', () => {
      assert.deepEqual(junitUploadEnv({ runId: '111', runAttempt: '2', jobId: undefined }), {
        GITHUB_WORKFLOW: '',
        GITHUB_JOB: '',
        GITHUB_RUN_ID: '111',
        GITHUB_RUN_NUMBER: '',
        JOB_CHECK_RUN_ID: '',
        DD_GITHUB_JOB_NAME: '',
        GITHUB_RUN_ATTEMPT: '2',
      })
    })

    it('leaves the run id blank for a group without a stamped attempt', () => {
      assert.deepEqual(junitUploadEnv({ runId: '111', runAttempt: undefined, jobId: '144212752868' }), {
        GITHUB_WORKFLOW: '',
        GITHUB_JOB: '',
        GITHUB_RUN_ID: '',
        GITHUB_RUN_NUMBER: '',
        JOB_CHECK_RUN_ID: '',
        DD_GITHUB_JOB_NAME: '',
      })
    })
  })

  describe('junitUploadXpathTags', () => {
    it('passes only test.node_version when originating job env metadata is stamped', () => {
      assert.deepEqual(junitUploadXpathTags({ runAttempt: '1', jobId: '144212752868' }), [
        "test.node_version=/testcase/..//property[@name='node_version']/@value",
      ])
    })

    it('includes fallback ci.* xpath tags when job id or run attempt is missing', () => {
      assert.equal(junitUploadXpathTags({ runAttempt: '1', jobId: undefined }).length, 6)
      assert.equal(junitUploadXpathTags({ runAttempt: undefined, jobId: '144212752868' }).length, 6)
    })
  })

  describe('summarizeJunitUploads', () => {
    it('returns an empty array when there are no results', () => {
      assert.deepEqual(summarizeJunitUploads([], '0.0'), [])
    })

    it('summarizes successful uploads into a single timing entry', () => {
      assert.deepEqual(summarizeJunitUploads([
        { step: 'datadog-ci junit', seconds: '1.1', code: 0, output: 'ok' },
        { step: 'datadog-ci junit', seconds: '1.4', code: 0, output: 'ok' },
      ], '2.5'), [{
        step: 'datadog-ci junit (2 group(s))',
        seconds: '2.5',
        code: 0,
        output: '',
      }])
    })

    it('preserves the first non-zero exit code and concatenates failed outputs', () => {
      assert.deepEqual(summarizeJunitUploads([
        { step: 'datadog-ci junit', seconds: '1.0', code: 0, output: 'ok' },
        { step: 'datadog-ci junit', seconds: '1.2', code: 2, output: 'err one' },
        { step: 'datadog-ci junit', seconds: '1.3', code: 1, output: 'err two' },
      ], '3.5'), [{
        step: 'datadog-ci junit (3 group(s))',
        seconds: '3.5',
        code: 2,
        output: 'err one\nerr two',
      }])
    })
  })
})
