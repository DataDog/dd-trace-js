import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'

import { getGithubJobMetadata } from './github-job-metadata.js'

/**
 * @param {{ jobId?: string, displayName?: string, orchestrationId?: string }} options
 */
function workerLog ({ jobId, displayName, orchestrationId }) {
  const parts = ['[2026-12-03 10:00:00Z INFO Worker] Job message: {']
  if (orchestrationId) {
    parts.push(`  "variables": { "system.orchestrationId": { "value": ${JSON.stringify(orchestrationId)} } },`)
  }
  if (displayName) {
    parts.push(`  "jobDisplayName": ${JSON.stringify(displayName)},`)
  }
  if (jobId) {
    parts.push(`  "job": { "t": 1, "v": ${jobId} }`)
  }
  parts.push('}')
  return parts.join('\n')
}

describe('github-job-metadata', () => {
  let root

  /**
   * @param {string} relativePath
   * @param {string} content
   */
  function writeFile (relativePath, content) {
    const filePath = join(root, relativePath)
    mkdirSync(join(filePath, '..'), { recursive: true })
    writeFileSync(filePath, content)
    return filePath
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'github-job-metadata-'))
  })

  afterEach(() => {
    rmSync(root, { force: true, recursive: true })
  })

  it('returns undefined metadata outside GitHub Actions', () => {
    assert.deepEqual(getGithubJobMetadata({
      JOB_CHECK_RUN_ID: '123',
      DD_GITHUB_JOB_NAME: 'unit',
    }, { fallbackDiagDirs: [] }), {
      jobId: undefined,
      jobDisplayName: undefined,
    })
  })

  it('prefers explicit env vars over worker logs', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })
    writeFile('_diag/Worker_20261203-100000-utc.log', workerLog({
      jobId: '999',
      displayName: 'from-log',
    }))

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
      JOB_CHECK_RUN_ID: '123',
      DD_GITHUB_JOB_NAME: 'from-env',
    }, { fallbackDiagDirs: [] }), {
      jobId: '123',
      jobDisplayName: 'from-env',
    })
  })

  it('extracts job id and escaped display name from cached versioned _diag logs', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })
    writeFile(
      'actions-runner/cached/2.334.0/_diag/Worker_20261203-100000-utc.log',
      workerLog({ jobId: '144212752868.0', displayName: 'openai ("latest" & node-22)' })
    )

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
    }, { fallbackDiagDirs: [] }), {
      jobId: '144212752868',
      jobDisplayName: 'openai ("latest" & node-22)',
    })
  })

  it('selects the newest worker log by filename when ACTIONS_ORCHESTRATION_ID is absent', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })
    writeFile('_diag/Worker_20261203-090000-utc.log', workerLog({
      jobId: '111',
      displayName: 'older-job',
    }))
    writeFile('_diag/Worker_20261203-100000-utc.log', workerLog({
      jobId: '222',
      displayName: 'newer-job',
    }))

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
    }, { fallbackDiagDirs: [] }), {
      jobId: '222',
      jobDisplayName: 'newer-job',
    })
  })

  it('matches the worker log by ACTIONS_ORCHESTRATION_ID on multi-job runners', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })
    writeFile('_diag/Worker_20261203-090000-utc.log', workerLog({
      jobId: '111',
      displayName: 'target-job',
      orchestrationId: 'plan-1.target.__default',
    }))
    writeFile('_diag/Worker_20261203-100000-utc.log', workerLog({
      jobId: '222',
      displayName: 'other-job',
      orchestrationId: 'plan-1.other.__default',
    }))

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
      ACTIONS_ORCHESTRATION_ID: 'plan-1.target.__default',
    }, { fallbackDiagDirs: [] }), {
      jobId: '111',
      jobDisplayName: 'target-job',
    })
  })

  it('fills only the missing field from worker logs when one env var is already set', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })
    writeFile('_diag/Worker_20261203-100000-utc.log', workerLog({
      jobId: '111',
      displayName: 'from-log',
    }))

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
      JOB_CHECK_RUN_ID: '555',
    }, { fallbackDiagDirs: [] }), {
      jobId: '555',
      jobDisplayName: 'from-log',
    })
  })

  it('returns undefined fields when no worker logs exist', () => {
    const runnerTemp = join(root, '_work', '_temp')
    mkdirSync(runnerTemp, { recursive: true })

    assert.deepEqual(getGithubJobMetadata({
      GITHUB_ACTIONS: 'true',
      RUNNER_TEMP: runnerTemp,
    }, { fallbackDiagDirs: [] }), {
      jobId: undefined,
      jobDisplayName: undefined,
    })
  })
})
