import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'

import {
  buildJunitReportOverride,
  collectRunJunitReports,
  junitUploadEnv,
  stageRunJunitReports,
} from './upload-junit.mjs'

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
  let dir
  let runDir

  /**
   * @param {string} relativePath
   * @param {string} content
   */
  function writeReport (relativePath, content) {
    const path = join(runDir, relativePath)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
    return path
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'upload-junit-'))
    runDir = join(dir, '111')
  })

  afterEach(() => {
    rmSync(dir, { force: true, recursive: true })
  })

  describe('collectRunJunitReports', () => {
    it('returns an empty array when the run directory does not exist', () => {
      assert.deepEqual(collectRunJunitReports(join(dir, 'missing'), '111'), [])
    })

    it('collects stamped reports and decodes XML-escaped metadata', () => {
      const a1 = writeReport('junit-a/node-20.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1001',
        DD_GITHUB_JOB_NAME: 'openai (&quot;latest&quot; &amp; esm)',
        'ci.job.name': 'openai',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))
      const b = writeReport('junit-b/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '2',
        JOB_CHECK_RUN_ID: '2002',
        DD_GITHUB_JOB_NAME: 'typesafe',
        'ci.job.name': 'typesafe',
        'ci.pipeline.name': 'LLMObs &amp; AI',
        'ci.pipeline.number': '33946',
      }))

      const reports = collectRunJunitReports(runDir, '111')

      assert.deepEqual(new Set(reports), new Set([
        {
          path: a1,
          reportName: 'node-20.0.0-junit',
          runId: '111',
          runAttempt: '1',
          jobId: '1001',
          jobDisplayName: 'openai ("latest" & esm)',
          jobName: 'openai',
          workflowName: 'LLMObs & AI',
          runNumber: '33946',
        },
        {
          path: b,
          reportName: 'node-22.0.0-junit',
          runId: '111',
          runAttempt: '2',
          jobId: '2002',
          jobDisplayName: 'typesafe',
          jobName: 'typesafe',
          workflowName: 'LLMObs & AI',
          runNumber: '33946',
        },
      ]))
    })

    it('keeps reports without a job id or run attempt with undefined missing fields', () => {
      const attemptOnly = writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        'ci.job.name': 'container-job',
      }))
      const unstamped = writeReport('junit-b/node-20.0.0-junit.xml', report({
        JOB_CHECK_RUN_ID: '9999',
      }))

      const reports = collectRunJunitReports(runDir, '111')

      assert.deepEqual(new Set(reports), new Set([
        {
          path: attemptOnly,
          reportName: 'node-22.0.0-junit',
          runId: '111',
          runAttempt: '1',
          jobId: undefined,
        },
        {
          path: unstamped,
          reportName: 'node-20.0.0-junit',
          runId: '111',
          runAttempt: undefined,
          jobId: undefined,
        },
      ]))
    })

    it('ignores files that are not junit reports', () => {
      const junit = writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
      }))
      writeReport('junit-a/coverage.xml', report({ GITHUB_RUN_ATTEMPT: '1' }))
      writeReport('junit-a/notes.txt', 'not a report')

      assert.deepEqual(collectRunJunitReports(runDir, '111'), [
        {
          path: junit,
          reportName: 'node-22.0.0-junit',
          runId: '111',
          runAttempt: '1',
          jobId: undefined,
        },
      ])
    })
  })

  describe('buildJunitReportOverride', () => {
    const githubEnv = {
      GITHUB_SERVER_URL: 'https://github.com/',
      GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
    }

    it('builds full originating job metadata and base xpath tags when run attempt and job id are stamped', () => {
      assert.deepEqual(buildJunitReportOverride({
        reportName: 'node-22.0.0-junit',
        runId: '111',
        runAttempt: '2',
        jobId: '144212752868',
        jobDisplayName: 'openai (latest)',
        jobName: 'openai',
        workflowName: 'LLMObs',
        runNumber: '33946',
      }, githubEnv), {
        reportName: 'node-22.0.0-junit',
        metadata: {
          'ci.pipeline.id': '111',
          'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/attempts/2',
          'ci.pipeline.name': 'LLMObs',
          'ci.pipeline.number': '33946',
          'ci.job.name': 'openai',
          'ci.job.id': '144212752868',
          'ci.job.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/144212752868',
          '_dd.ci.env_vars': JSON.stringify({
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
            GITHUB_RUN_ID: '111',
            GITHUB_RUN_ATTEMPT: '2',
            DD_GITHUB_JOB_NAME: 'openai (latest)',
          }),
        },
        xpathTags: {
          'test.node_version': "/testcase/..//property[@name='node_version']/@value",
        },
      })
    })

    it('omits optional job/pipeline tags when only run attempt and job id are stamped', () => {
      const override = buildJunitReportOverride({
        reportName: 'node-22.0.0-junit',
        runId: '111',
        runAttempt: '2',
        jobId: '144212752868',
      }, githubEnv)

      assert.deepEqual(override.metadata, {
        'ci.pipeline.id': '111',
        'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/attempts/2',
        'ci.job.id': '144212752868',
        'ci.job.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/144212752868',
        '_dd.ci.env_vars': JSON.stringify({
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
          GITHUB_RUN_ID: '111',
          GITHUB_RUN_ATTEMPT: '2',
          DD_GITHUB_JOB_NAME: '',
        }),
      })
      assert.deepEqual(override.xpathTags, {
        'test.node_version': "/testcase/..//property[@name='node_version']/@value",
      })
    })

    it('sets pipeline metadata and fallback xpath tags when job id is missing', () => {
      const override = buildJunitReportOverride({
        reportName: 'node-22.0.0-junit',
        runId: '111',
        runAttempt: '2',
        jobId: undefined,
      }, githubEnv)

      assert.deepEqual(override.metadata, {
        'ci.pipeline.id': '111',
        'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/attempts/2',
        '_dd.ci.env_vars': JSON.stringify({
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
          GITHUB_RUN_ID: '111',
          GITHUB_RUN_ATTEMPT: '2',
          DD_GITHUB_JOB_NAME: '',
        }),
      })
      assert.equal(Object.keys(override.xpathTags).length, 6)
    })

    it('removes incomplete ci.pipeline.url and uses fallback xpath tags when run attempt is missing', () => {
      const override = buildJunitReportOverride({
        reportName: 'node-22.0.0-junit',
        runId: '111',
        runAttempt: undefined,
        jobId: '144212752868',
      }, githubEnv)

      assert.equal(override.metadata, undefined)
      assert.deepEqual(override.removeMetadataKeys, ['ci.pipeline.url'])
      assert.equal(Object.keys(override.xpathTags).length, 6)
    })
  })

  describe('stageRunJunitReports and junitUploadEnv', () => {
    it('stages identically named reports under unique names and rewrites them via the preload hook', () => {
      writeReport('junit-a/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1001',
        DD_GITHUB_JOB_NAME: 'openai (latest)',
        'ci.job.name': 'openai',
        'ci.pipeline.name': 'LLMObs',
        'ci.pipeline.number': '33946',
      }))
      writeReport('junit-b/node-22.0.0-junit.xml', report({
        GITHUB_RUN_ATTEMPT: '1',
        JOB_CHECK_RUN_ID: '1002',
        DD_GITHUB_JOB_NAME: 'anthropic (latest)',
        'ci.job.name': 'anthropic',
        'ci.pipeline.name': 'LLMObs',
        'ci.pipeline.number': '33946',
      }))

      const reports = collectRunJunitReports(runDir, '111')
      const { stagingDir, metadataMapPath } = stageRunJunitReports(runDir, '111', reports, {
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
      })

      const stagedXmlFiles = readdirSync(stagingDir).filter(file => file.endsWith('.xml')).sort()
      assert.deepEqual(stagedXmlFiles, ['report-0.xml', 'report-1.xml'])
      const metadataMap = JSON.parse(readFileSync(metadataMapPath, 'utf8'))
      assert.deepEqual(Object.keys(metadataMap).sort(), ['report-0', 'report-1'])

      const uploadEnv = junitUploadEnv(metadataMapPath, { NODE_OPTIONS: '--max-old-space-size=4096' })
      assert.equal(uploadEnv.GITHUB_RUN_ID, '')
      assert.equal(uploadEnv.GITHUB_RUN_ATTEMPT, '')
      assert.equal(uploadEnv.JOB_CHECK_RUN_ID, '')
      assert.equal(uploadEnv.DD_GITHUB_JOB_NAME, '')
      assert.equal(uploadEnv.DD_JUNIT_METADATA_MAP, metadataMapPath)
      assert.match(
        uploadEnv.NODE_OPTIONS,
        /^--max-old-space-size=4096 --require=".*datadog-ci-junit-metadata-hook\.js"$/
      )

      const child = spawnSync(process.execPath, ['-e', `
        const fs = require('node:fs')
        const path = require('node:path')
        const dir = process.argv[1]
        const baseSpanTags = {
          'ci.provider.name': 'github',
          'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/',
          'ci.job.url': 'https://github.com/DataDog/dd-trace-js/commit/deadbeef/checks',
          service: 'dd-trace-js-tests',
        }
        const events = fs.readdirSync(dir)
          .filter(file => file.endsWith('.xml'))
          .sort()
          .map(file => JSON.parse(JSON.stringify({
            metadata: baseSpanTags,
            '_dd.cireport_version': '3',
            '_dd.report_name': path.parse(file).name,
            '_dd.junitxml_xpath_tags': { 'test.node_version': 'base' },
          })))
        process.stdout.write(JSON.stringify(events))
      `, stagingDir], {
        encoding: 'utf8',
        env: { ...process.env, ...junitUploadEnv(metadataMapPath, {}) },
      })

      assert.equal(child.status, 0, child.stderr)
      const events = JSON.parse(child.stdout)
      assert.equal(events.length, 2)
      assert.deepEqual(new Set(events.map(event => event['_dd.report_name'])), new Set(['node-22.0.0-junit']))
      assert.deepEqual(new Set(events.map(event => event.metadata['ci.job.id'])), new Set(['1001', '1002']))
      assert.deepEqual(new Set(events.map(event => event.metadata['ci.job.url'])), new Set([
        'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/1001',
        'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/1002',
      ]))
    })
  })
})
