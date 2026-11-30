import { mkdirSync, unlinkSync, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { compareArtifactUploads, parseJunitArtifactName } from './junit-artifacts.mjs'
import { Semaphore } from './semaphore.mjs'

/* eslint-disable no-console */

const execFileAsync = promisify(execFile)

// Every sibling workflow's artifacts download at once, and a big run can have 100+ of them; opening
// that many concurrent connections to the GitHub API in one burst has been observed to blow past
// GitHub's connection/rate limits and fail every request for a run with a generic `fetch failed`
// (undici's error for a dropped connection), even though a smaller burst succeeds fine. Capping
// concurrency keeps the burst size sane; retrying absorbs the transient failures that still slip
// through. All Green processes more than one sibling workflow's downloads concurrently (see
// `all-green.mjs`'s `scheduleProcessing`), so the cap has to hold across every in-flight
// `downloadArtifacts` call, not just within one of them — a per-call limit still lets N concurrent
// runs each open their own 10, recreating the exact burst this exists to prevent.
const MAX_CONCURRENT_DOWNLOADS = 10
const DEFAULT_RETRIES = 4
const MAX_RETRY_DELAY_MS = 30_000
const RETRY_JITTER = 0.2
const RETRY_PATTERN = /-retry-\d+$/

// Shared (not per-call) so every concurrently processed sibling workflow's downloads draw from the
// same pool of permits — see the comment above `MAX_CONCURRENT_DOWNLOADS`.
const downloadSemaphore = new Semaphore(MAX_CONCURRENT_DOWNLOADS)

/**
 * @param {string} value
 */
function parseRetryAfter (value) {
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000

  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return
  return Math.max(0, timestamp - Date.now())
}

class ArtifactDownloadError extends Error {
  /**
   * @param {string} message
   * @param {number|undefined} retryAfterMs
   */
  constructor (message, retryAfterMs) {
    super(message)
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * @param {unknown} err
 * @param {number} attempt
 * @param {number} delayMs
 */
function retryDelay (err, attempt, delayMs) {
  if (err instanceof ArtifactDownloadError && err.retryAfterMs !== undefined) return err.retryAfterMs

  const backoff = Math.min(delayMs * (2 ** (attempt - 1)), MAX_RETRY_DELAY_MS)
  const jitter = 1 + ((Math.random() * 2 - 1) * RETRY_JITTER)
  return Math.round(backoff * jitter)
}

/**
 * Download and unzip a single artifact, retrying on failure with a backoff delay.
 *
 * @param {object} opts
 * @param {number} opts.runId
 * @param {{ id: number, name: string }} opts.artifact
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {string} opts.token
 * @param {number} opts.retries
 * @param {number} opts.delayMs
 * @param {number} [attempt]
 * @returns {Promise<boolean>} whether the download succeeded
 */
async function downloadOne ({ runId, artifact, owner, repo, token, retries, delayMs }, attempt = 1) {
  const baseDir = artifact.name.startsWith('junit-') ? 'junit-results' : 'coverage-results'
  const dir = join(baseDir, String(runId), artifact.name)
  const tmpFile = `/tmp/artifact-${artifact.id}.zip`

  try {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${artifact.id}/zip`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
    if (!response.ok) {
      const retryAfterHeader = response.headers?.get('retry-after')
      const retryAfterMs = retryAfterHeader === null || retryAfterHeader === undefined
        ? undefined
        : parseRetryAfter(retryAfterHeader)
      throw new ArtifactDownloadError(`HTTP ${response.status}`, retryAfterMs)
    }
    mkdirSync(dir, { recursive: true })
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmpFile))
    await execFileAsync('unzip', ['-oq', '-d', dir, tmpFile])
    return true
  } catch (err) {
    if (attempt > retries) {
      console.error(`Failed to download ${artifact.name} from run ${runId}: ${err.message}`)
      return false
    }
    const waitMs = retryDelay(err, attempt, delayMs)
    console.log(`[retry ${attempt}/${retries}] ${artifact.name} from run ${runId}: ${err.message}`)
    await sleep(waitMs)
    return downloadOne({ runId, artifact, owner, repo, token, retries, delayMs }, attempt + 1)
  } finally {
    try { unlinkSync(tmpFile) } catch {}
  }
}

/**
 * @param {import('octokit').Octokit} octokit
 * @param {object} opts
 * @param {string} opts.owner
 * @param {string} opts.repo
 * @param {string} opts.token
 * @param {Array<{id: number}>} opts.runs
 * @param {number} [opts.retries]
 * @param {number} [opts.delayMs]
 * @returns {Promise<{ downloaded: number, failed: number }>}
 */
export async function downloadArtifacts (
  octokit,
  { owner, repo, token, runs, retries = DEFAULT_RETRIES, delayMs = 2000 }
) {
  const artifactLists = await Promise.all(
    runs.map(run =>
      octokit.paginate(octokit.rest.actions.listWorkflowRunArtifacts, {
        owner, repo, run_id: run.id, per_page: 100,
      }).then(artifacts => ({ runId: run.id, artifacts }))
    )
  )

  const toDownload = artifactLists.flatMap(({ runId, artifacts }) => {
    const artifactsByName = new Map()
    for (const artifact of artifacts) {
      if (!artifact.name.startsWith('junit-') && !artifact.name.startsWith('coverage-')) {
        continue
      }

      const parsed = parseJunitArtifactName(artifact.name)
      const name = parsed?.name ?? artifact.name.replace(RETRY_PATTERN, '')
      const existing = artifactsByName.get(name)
      const entry = { artifact, id: artifact.id, attempt: parsed?.attempt, uploadRetry: parsed?.uploadRetry }
      if (!existing || compareArtifactUploads(entry, existing) > 0) {
        artifactsByName.set(name, entry)
      }
    }
    return Array.from(artifactsByName.values(), ({ artifact }) => ({ runId, artifact }))
  })

  let failed = 0
  await Promise.all(
    toDownload.map(async ({ runId, artifact }) => {
      await downloadSemaphore.acquire()
      try {
        const ok = await downloadOne({ runId, artifact, owner, repo, token, retries, delayMs })
        if (!ok) failed++
      } finally {
        downloadSemaphore.release()
      }
    })
  )

  return { downloaded: toDownload.length - failed, failed }
}
