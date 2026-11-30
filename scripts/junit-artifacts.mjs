/* eslint-disable no-console */

import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_REPORT_BYTES = 64 * 1024 * 1024
const reader = fileURLToPath(new URL('read-junit.py', import.meta.url))

/**
 * @typedef {{ id: number, attempt?: number, uploadRetry?: boolean }} ArtifactUpload
 * @typedef {ArtifactUpload & { jobId: number, attempt: number, size: number }} JunitArtifact
 * @typedef {{ file: string, suite: string, name: string, status: 'fail' | 'pass' | 'skip' }} TestResult
 * @typedef {TestResult & { nodeVersion: string | null }} XmlTestResult
 */

/**
 * @param {string} artifactName
 */
export function parseJunitArtifactName (artifactName) {
  const match = /^(junit-.+)-attempt-(\d+)-check-run-(\d+)(-retry)?$/.exec(artifactName)
  if (match) {
    return { name: match[1], attempt: Number(match[2]), jobId: Number(match[3]), uploadRetry: match[4] !== undefined }
  }
}

/**
 * @param {ArtifactUpload} left
 * @param {ArtifactUpload} right
 */
export function compareArtifactUploads (left, right) {
  return (left.attempt ?? 0) - (right.attempt ?? 0) ||
    Number(left.uploadRetry ?? false) - Number(right.uploadRetry ?? false) ||
    left.id - right.id
}

/**
 * @param {import('octokit').Octokit} octokit
 * @param {number} runId
 * @param {number} maxAttempt
 */
export async function listJunitArtifacts (octokit, runId, maxAttempt) {
  const artifacts = await octokit.paginate(octokit.rest.actions.listWorkflowRunArtifacts, {
    owner: 'DataDog', repo: 'dd-trace-js', run_id: runId, per_page: 100,
  })
  /** @type {Map<string, Map<number, JunitArtifact>>} */
  const reportsByName = new Map()
  for (const artifact of artifacts) {
    const parsed = parseJunitArtifactName(artifact.name)
    if (!parsed || artifact.expired || parsed.attempt > maxAttempt) {
      continue
    }

    const { name, jobId, attempt, uploadRetry } = parsed
    if (!reportsByName.has(name)) {
      reportsByName.set(name, new Map())
    }
    const reports = reportsByName.get(name)
    const existing = reports.get(jobId)
    const entry = { id: artifact.id, jobId, attempt, uploadRetry, size: artifact.size_in_bytes }
    if (!existing || compareArtifactUploads(entry, existing) > 0) {
      reports.set(jobId, entry)
    }
  }
  return reportsByName
}

/**
 * @param {import('octokit').Octokit} octokit
 * @param {JunitArtifact} artifact
 */
export async function readJunitArtifact (octokit, artifact) {
  if (artifact.size > MAX_REPORT_BYTES) {
    console.warn(`JUnit artifact ${artifact.id} exceeds the report size limit.`)
    return
  }

  let records
  try {
    const { data } = await octokit.rest.actions.downloadArtifact({
      owner: 'DataDog', repo: 'dd-trace-js', artifact_id: artifact.id, archive_format: 'zip',
    })
    records = JSON.parse(execFileSync('python3', [reader, String(MAX_REPORT_BYTES)], {
      input: Buffer.from(/** @type {ArrayBuffer} */ (data)),
      encoding: 'utf8',
      maxBuffer: MAX_REPORT_BYTES,
      timeout: 15_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }))
  } catch (error) {
    console.warn('Could not read JUnit artifact %d (%s).', artifact.id, error.status ?? error.code ?? error.name)
    return
  }

  /** @type {Map<string, TestResult | undefined>} */
  const results = new Map()
  for (const result of /** @type {XmlTestResult[]} */ (records)) {
    const file = posix.normalize(result.file.replaceAll('\\', '/'))
    if (file === '.' || file === '..' || file.startsWith('../') || posix.isAbsolute(file) || /^[a-z]:/i.test(file)) {
      continue
    }
    const key = JSON.stringify([result.nodeVersion, file, result.suite, result.name])
    if (!results.has(key)) {
      results.set(key, { ...result, file })
    } else if (results.get(key)?.status !== result.status) {
      results.set(key, undefined)
    }
  }
  return results
}
