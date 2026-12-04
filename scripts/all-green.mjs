import { setTimeout } from 'timers/promises'
import { summary } from '@actions/core'
import { context } from '@actions/github'
import { Octokit } from 'octokit'
import {
  canPropagateCancellation,
  getAllGreenOutcome,
  shouldRetryConclusion,
} from './all-green-outcome.mjs'
import {
  hasPendingWorkflowRuns,
  markWorkflowRunsForRetry,
  mergeWorkflowRuns,
} from './all-green-runs.mjs'
import { downloadArtifacts } from './download-artifacts.mjs'
import { logUploads, hasUploadFailed } from './run-upload.mjs'
import { uploadRunJunit } from './upload-junit.mjs'
import {
  hasCodecovCommit, sendCodecovNotifications, shouldNotifyCodecov, uploadAllCoverageToDatadog, uploadCoverage,
} from './upload-coverage.mjs'

/* eslint-disable no-console */

const {
  BASE_REF,
  DELAY,
  GITHUB_EVENT_NAME,
  GITHUB_SHA,
  GITHUB_TOKEN,
  HEAD_BRANCH,
  HEAD_SHA,
  POLLING_INTERVAL,
  PR_NUMBER,
  RETRIES,
  RUN_ATTEMPT,
} = process.env

const octokit = new Octokit({
  auth: GITHUB_TOKEN,
  throttle: {
    onRateLimit: () => {
      console.error('GitHub API rate limit reached, failing immediately.')
      return false
    },
    onSecondaryRateLimit: () => {
      console.error('GitHub API secondary rate limit reached, failing immediately.')
      return false
    },
  },
})
const owner = 'DataDog'
const repo = 'dd-trace-js'
const ref = context.payload.pull_request?.head.sha || GITHUB_SHA

const conclusionEmojis = {
  action_required: '🔶',
  cancelled: '🚫',
  failure: '❌',
  neutral: '⚪',
  success: '✅',
  skipped: '⏭️',
  stale: '🔄',
  timed_out: '⌛',
}

const failureConclusions = new Set(['failure', 'timed_out', 'cancelled'])

let retries = 0
const retriedRunIds = new Set()
// Runs where reRunWorkflowFailedJobs returned 403 — GitHub says no failed jobs
// exist, meaning the run's failure conclusion is stale (e.g. a job that failed
// due to a GitHub infrastructure error auto-recovered). Treat them as passed.
const staleFailureRunIds = new Set()

// ETag cache for the workflow-runs poll. GitHub returns 304 Not Modified when
// the response is unchanged, and 304 responses don't count against the rate
// limit. workflow_runs are sorted newest first, so an unchanged first page is
// a reliable proxy for "no changes since last poll".
let runsCache
let observedRuns = []

async function getRuns () {
  try {
    const allRuns = []
    let etag
    for await (const { data, headers } of octokit.paginate.iterator(
      octokit.rest.actions.listWorkflowRunsForRepo,
      {
        owner,
        repo,
        head_sha: ref,
        per_page: 100,
        headers: runsCache ? { 'if-none-match': runsCache.etag } : {},
      }
    )) {
      etag ??= headers.etag
      allRuns.push(...data)
    }
    // Isolate per trigger so a parallel all-green run on the same SHA doesn't
    // see our runs (and we don't see theirs). Filter by event, by PR number
    // when on a PR (handles two PRs sharing the same head commit), and drop
    // our own All Green run since it stays in_progress while we poll.
    const myPR = context.payload.pull_request?.number
    const filtered = allRuns.filter(r =>
      r.name !== context.workflow &&
      r.event === context.eventName &&
      (myPR == null || r.pull_requests?.some(pr => pr.number === myPR))
    )
    observedRuns = mergeWorkflowRuns(observedRuns, filtered)
    runsCache = { etag, runs: observedRuns }
    return observedRuns
  } catch (err) {
    if (err.status === 304 && runsCache) return runsCache.runs
    throw err
  }
}

// Runs already dispatched to `processRun`, so a run settling across more than one
// `scheduleProcessing` call (e.g. after a retry) isn't downloaded/uploaded twice.
const dispatchedRunIds = new Set()
const processingPromises = []

// Set when any run's artifact download exhausts its retries, or `processRun` throws outright (e.g.
// the artifact listing or the lcov merge itself fails). Either way that run's report never fully
// reached Codecov/Datadog, so this has to gate the Codecov notification the same way
// `hasUploadFailed('codecovcli')` does — otherwise a transient GitHub outage or a processing error on an
// otherwise-green run still reports a complete coverage status.
let hasProcessingFailure = false

/**
 * Download a single finished workflow run's junit and coverage artifacts, upload its junit reports
 * to Datadog with per-job metadata, and upload its merged coverage to Codecov.
 *
 * @param {{ id: number, name: string }} run
 * @returns {Promise<void>}
 */
async function processRun (run) {
  const { downloaded, failed } = await downloadArtifacts(octokit, { owner, repo, token: GITHUB_TOKEN, runs: [run] })
  if (failed > 0) {
    hasProcessingFailure = true
    process.exitCode = 1
  }

  const [coverageResults, junitResults] = await Promise.all([
    uploadCoverage(run, {
      sha: HEAD_SHA,
      branch: HEAD_BRANCH,
      prNumber: PR_NUMBER,
      eventName: GITHUB_EVENT_NAME,
      baseRef: BASE_REF,
    }),
    uploadRunJunit(run.id),
  ])
  const downloadSummary = failed > 0 ? `${downloaded} artifact(s), ${failed} failed` : `${downloaded} artifact(s)`
  logUploads(`${run.name} (${downloadSummary})`, [...coverageResults, ...junitResults])
}

/**
 * Kick off processing for any run that just reached a final state and hasn't been processed yet.
 * A run is final once it's completed and either isn't retried or already went through a retry
 * attempt.
 *
 * @param {Array<{ id: number, name: string, status: string, conclusion: string }>} runs
 */
function scheduleProcessing (runs) {
  if (!process.env.GITHUB_ACTIONS) return

  const settled = runs.filter(r =>
    r.status === 'completed' &&
    (!shouldRetryConclusion(r.conclusion) || retriedRunIds.has(r.id)) &&
    !dispatchedRunIds.has(r.id)
  )

  for (const run of settled) {
    dispatchedRunIds.add(run.id)
    processingPromises.push(
      processRun(run).catch(err => {
        console.error(`Failed to process workflow run ${run.id} (${run.name}): ${err.message}`)
        hasProcessingFailure = true
        process.exitCode = 1
      })
    )
  }
}

async function pollUntilDone () {
  const runs = await getRuns()

  scheduleProcessing(runs)

  // Check before modifying retriedRunIds to avoid false positives on freshly requeued runs.
  const retryFailed = runs.filter(r =>
    r.status === 'completed' &&
    failureConclusions.has(r.conclusion) &&
    retriedRunIds.has(r.id) &&
    !staleFailureRunIds.has(r.id)
  )

  if (retryFailed.length > 0) {
    for (const run of retryFailed) {
      console.error(`Workflow run ${run.id} (${run.name}) failed after retry, failing immediately.`)
    }
    return { runs, done: true }
  }

  const toRetry = runs.filter(r =>
    r.status === 'completed' &&
    shouldRetryConclusion(r.conclusion) &&
    !retriedRunIds.has(r.id)
  )

  const pending = hasPendingWorkflowRuns(runs)
  if (!pending && toRetry.length === 0) return { runs, done: true }

  retries++

  if (RETRIES && retries > RETRIES) return { runs, done: false }

  if (toRetry.length > 0) {
    await rerunFailedWorkflows(toRetry)
    trackWorkflowRetries(toRetry)
  }

  console.log(`Status is still pending, waiting for ${POLLING_INTERVAL} minutes before retrying.`)
  await setTimeout(POLLING_INTERVAL * 60_000)
  console.log('Retrying.')
  return pollUntilDone()
}

async function rerunFailedWorkflows (workflowRuns) {
  await Promise.all(
    workflowRuns.map(async workflowRun => {
      console.log(`Rerunning ${workflowRun.conclusion} workflow run ${workflowRun.id} (${workflowRun.name}).`)
      try {
        await octokit.rest.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: workflowRun.id })
      } catch (err) {
        if (err.status === 403) {
          const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
            owner, repo, run_id: workflowRun.id, filter: 'latest', per_page: 100,
          })
          const hasFailedJobs = jobs.some(j => failureConclusions.has(j.conclusion))
          if (!hasFailedJobs) {
            const { id, name } = workflowRun
            console.log(`Workflow run ${id} (${name}) has no failed jobs — stale conclusion, treating as passed.`)
            staleFailureRunIds.add(workflowRun.id)
            return
          }
        }
        throw err
      }
    })
  )
}

/** @param {Array<{ id: number }>} runs */
function trackWorkflowRetries (runs) {
  const startedRetryIds = new Set(runs.filter(run => !staleFailureRunIds.has(run.id)).map(run => run.id))
  observedRuns = markWorkflowRunsForRetry(observedRuns, startedRetryIds)
  for (const run of runs) retriedRunIds.add(run.id)
  runsCache = undefined
}

async function rerunOnStartup () {
  if (RUN_ATTEMPT <= 1) return
  const runs = await getRuns()
  const toRerun = runs.filter(r =>
    r.status === 'completed' &&
    shouldRetryConclusion(r.conclusion, true)
  )
  if (toRerun.length > 0) {
    console.log(`Rerunning ${toRerun.length} failed workflow(s) before polling.`)
    await rerunFailedWorkflows(toRerun)
    trackWorkflowRetries(toRerun)
    console.log(`Waiting for ${POLLING_INTERVAL} minutes before polling.`)
    await setTimeout(POLLING_INTERVAL * 60_000)
  }
}

async function cancelRunningWorkflows (runs) {
  const running = runs.filter(r => r.status !== 'completed')
  if (running.length === 0) return
  console.log(`Cancelling ${running.length} still-running workflow(s).`)
  await Promise.all(
    running.map(run => {
      console.log(`Cancelling workflow run ${run.id} (${run.name}).`)
      return octokit.rest.actions.cancelWorkflowRun({ owner, repo, run_id: run.id })
    })
  )
}

async function cancelAllGreen (cancelledRuns) {
  for (const run of cancelledRuns) {
    console.log(`Workflow run ${run.id} (${run.name}) was cancelled.`)
  }
  console.log('Cancelling All Green instead of reporting a failure.')
  // Exit codes can only report success or failure, so cancel this workflow run through GitHub.
  await octokit.rest.actions.cancelWorkflowRun({ owner, repo, run_id: context.runId })
}

async function checkAllGreen () {
  await rerunOnStartup()

  const { runs, done } = await pollUntilDone()

  await printSummary(runs)

  console.log(`Waiting for ${processingPromises.length} workflow run report upload(s) to finish.`)
  await Promise.all(processingPromises)

  const coverageResults = await uploadAllCoverageToDatadog()
  logUploads('coverage (every run)', coverageResults)

  const outcome = getAllGreenOutcome(runs, staleFailureRunIds)
  if (!done) {
    console.log(`State is still pending after ${RETRIES} retries.`)
    await cancelRunningWorkflows(runs)
  }

  if (outcome === 'cancelled') {
    if (!canPropagateCancellation(process.exitCode)) {
      console.error('Report processing or upload failed, preserving the failure instead of propagating cancellation.')
      return
    }
    const cancelledRuns = runs.filter(r => r.conclusion === 'cancelled')
    await cancelAllGreen(cancelledRuns)
    return
  }

  if (!done) {
    process.exitCode = 1
    return
  }

  const failedRuns = runs.filter(r =>
    failureConclusions.has(r.conclusion) && !staleFailureRunIds.has(r.id)
  )

  // Codecov's `manual_trigger` (`.codecov.yml`) holds off computing/posting the coverage status
  // until this fires, since uploads land one sibling workflow at a time rather than all at once.
  // Only notify when every sibling workflow passed — a failing suite's coverage is expected to be
  // low, and posting it would report a misleadingly low status against an otherwise healthy commit.
  // Also skip when no run ever registered a commit/report (e.g. Dependabot PRs, whose coverage
  // artifacts are skipped) — notifying then would target a report that was never created. And skip
  // when any Codecov upload failed, or any run's processing did (both tracked separately from
  // `failedRuns`, which only reflects GitHub's own workflow-run conclusions) — notifying then would
  // post a status computed from a report Codecov never fully received.
  if (shouldNotifyCodecov({
    isGitHubActions: Boolean(process.env.GITHUB_ACTIONS),
    failedRunCount: failedRuns.length,
    uploadFailed: hasUploadFailed('codecovcli'),
    processingFailed: hasProcessingFailure,
    hasCommit: hasCodecovCommit(),
  })) {
    logUploads('codecov', [await sendCodecovNotifications(HEAD_SHA)])
  }

  if (outcome === 'success') {
    if (process.exitCode) {
      console.error('All workflows passed, but report processing failed. See the errors above.')
    } else {
      console.log('All jobs were successful.')
    }
  } else {
    console.log('One or more jobs failed.')
    process.exitCode = 1
  }
}

function formatConclusion (conclusion) {
  return conclusion ? `${conclusion} ${conclusionEmojis[conclusion]}` : ' '
}

function formatTime (timestamp) {
  if (!timestamp) return ' '
  const date = new Date(timestamp)
  return date.toLocaleString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: 'America/New_York',
    timeZoneName: 'short',
  })
}

function formatDuration (startedAt, completedAt) {
  if (!startedAt || !completedAt) return ' '
  const start = new Date(startedAt)
  const end = new Date(completedAt)
  const totalSeconds = Math.floor((end - start) / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

async function printSummary (runs) {
  const rows = runs
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(run => ({
      name: run.name,
      status: run.status,
      conclusion: formatConclusion(run.conclusion),
      // workflow_run has no completed_at; updated_at reflects the final state
      // change once status === 'completed', otherwise it's an in-flight tick.
      started_at: formatTime(run.run_started_at),
      completed_at: formatTime(run.status === 'completed' ? run.updated_at : null),
      duration: formatDuration(run.run_started_at, run.status === 'completed' ? run.updated_at : null),
      url: run.html_url,
    }))

  // console.table can't render HTML, so the raw URL goes here as its own
  // column. The GitHub Actions summary below renders the name as a link.
  console.table(rows)

  const header = [
    { data: 'workflow', header: true },
    { data: 'status', header: true },
    { data: 'conclusion', header: true },
    { data: 'started_at', header: true },
    { data: 'completed_at', header: true },
    { data: 'duration', header: true },
  ]

  const body = rows.map(row => [
    `<a href="${row.url}">${row.name}</a>`,
    row.status,
    row.conclusion,
    row.started_at,
    row.completed_at,
    row.duration,
  ])

  await summary
    .addHeading('Workflows Summary')
    .addTable([header, ...body])
    .write()
}

console.log(`Polling status for ref: ${ref}.`)

if (DELAY) {
  console.log(`Waiting for ${DELAY} minutes before starting.`)
  await setTimeout(DELAY * 60_000)
}

await checkAllGreen()
