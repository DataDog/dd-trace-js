/* eslint-disable no-console */

import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_REPORT_BYTES = 64 * 1024 * 1024
const reader = fileURLToPath(new URL('read-junit.py', import.meta.url))

/**
 * @typedef {{ id: number, name: string, jobId: number, attempt: number, size: number }} JunitArtifact
 * @typedef {{ file: string, suite: string, name: string, status: 'fail' | 'pass' | 'skip' }} TestResult
 * @typedef {TestResult & { nodeVersion: string | null }} XmlTestResult
 */

/**
 * @param {string} artifactName
 */
export function parseJunitArtifactName (artifactName) {
  const match = /^(junit-.+)-attempt-(\d+)-check-run-(\d+)(?:-retry)?$/.exec(artifactName)
  if (match) return { name: match[1], attempt: Number(match[2]), jobId: Number(match[3]) }
}

/**
 * @param {import('octokit').Octokit} octokit
 * @param {number} runId
 * @param {number} attempt
 */
export async function listJunitArtifacts (octokit, runId, attempt) {
  const artifacts = await octokit.paginate(octokit.rest.actions.listWorkflowRunArtifacts, {
    owner: 'DataDog', repo: 'dd-trace-js', run_id: runId, per_page: 100,
  })
  /** @type {Map<number, Map<string, JunitArtifact>>} */
  const byJob = new Map()
  /** @type {Map<string, JunitArtifact>} */
  const latestByName = new Map()
  for (const artifact of artifacts) {
    const parsed = parseJunitArtifactName(artifact.name)
    if (!parsed || artifact.expired || parsed.attempt > attempt) continue

    const entry = { ...parsed, id: artifact.id, size: artifact.size_in_bytes }
    if (!byJob.has(entry.jobId)) byJob.set(entry.jobId, new Map())
    const jobArtifacts = byJob.get(entry.jobId)
    if (entry.id > (jobArtifacts.get(entry.name)?.id ?? 0)) jobArtifacts.set(entry.name, entry)

    const latest = latestByName.get(entry.name)
    if (!latest || entry.attempt > latest.attempt || (entry.attempt === latest.attempt && entry.id > latest.id)) {
      latestByName.set(entry.name, entry)
    }
  }
  return { byJob, latestByName }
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
