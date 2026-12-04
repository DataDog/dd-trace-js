/* eslint-disable no-console */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compareArtifactUploads, parseJunitArtifactName } from './junit-artifacts.mjs'
import { encodeRecoveries } from './test-recovery-evidence.mjs'

/** @typedef {NonNullable<ReturnType<typeof parseJunitArtifactName>> & { directory: string }} Artifact */
const reader = fileURLToPath(new URL('read-junit.py', import.meta.url))

/**
 * @param {string} directory
 * @param {number} attempt
 * @returns {import('./test-recovery-evidence.mjs').RecoveredTest[]}
 */
function collectRecoveries (directory, attempt) {
  /** @type {Map<string, Artifact>} */
  const artifacts = new Map()
  const failedRetries = new Set()
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const parsed = parseJunitArtifactName(entry.name)
    if (!parsed?.outcome || parsed.attempt > attempt ||
        (parsed.attempt < attempt && parsed.outcome !== 'failed')) {
      continue
    }
    if (parsed.attempt === attempt && parsed.outcome === 'failed') {
      failedRetries.add(parsed.jobId)
      continue
    }

    const key = JSON.stringify([parsed.name, parsed.jobId])
    const previous = artifacts.get(key)
    if (!previous || compareArtifactUploads(parsed, previous) > 0) {
      artifacts.set(key, { ...parsed, directory: join(directory, entry.name) })
    }
  }

  const archives = []
  for (const artifact of artifacts.values()) {
    if (failedRetries.has(artifact.jobId)) {
      continue
    }
    const files = readdirSync(artifact.directory, { withFileTypes: true })
    // download-artifact writes each raw ZIP under its artifact name when there are multiple artifacts.
    if (files.length === 1 && files[0].isFile()) {
      archives.push({ path: join(artifact.directory, files[0].name), jobId: artifact.jobId, attempt: artifact.attempt })
    }
  }
  if (!archives.some(archive => archive.attempt < attempt) || !archives.some(archive => archive.attempt === attempt)) {
    return []
  }

  try {
    return JSON.parse(execFileSync('python3', [reader], {
      input: JSON.stringify({ archives, attempt }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'inherit'],
    }))
  } catch (error) {
    console.warn('Could not collect JUnit recoveries (%s).', error.code ?? error.name)
    return []
  }
}

const [, , directory, run, retry] = process.argv
const runId = Number(run)
const attempt = Number(retry)
if (Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(attempt) && attempt > 1 && existsSync(directory)) {
  const recoveries = collectRecoveries(directory, attempt)
  if (recoveries.length > 0) {
    const messages = encodeRecoveries({ runId, attempt, recoveries })
    if (messages) {
      for (const message of messages) {
        console.log('::notice title=Test recoveries::%s', message)
      }
    } else {
      console.warn('Test recoveries exceed the Actions annotation limit for this attempt.')
    }
  }
}
