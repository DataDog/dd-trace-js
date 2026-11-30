/* eslint-disable no-console */

import { readFileSync, writeFileSync } from 'node:fs'
import { inspect } from 'node:util'

import { findMatchingOwners, parseCodeowners } from 'codeowners-audit/lib/codeowners-parser.js'
import { Octokit } from 'octokit'
import pLimit from 'p-limit'

import { listJunitArtifacts, readJunitArtifact } from './junit-artifacts.mjs'
import { getFailedJobIds } from './workflow-jobs.mjs'

/** @typedef {Map<number, ReturnType<Octokit['rest']['actions']['getJobForWorkflowRun']>>} JobRequests */

const {
  BRANCH,
  CI,
  DAYS = '1',
  GITHUB_REPOSITORY,
  GITHUB_RUN_ID,
  MERGE = 'true',
  OCCURRENCES = '1',
  UNTIL,
  GITHUB_TOKEN,
} = process.env

const ONE_DAY = 24 * 60 * 60 * 1000

const octokit = new Octokit({ auth: GITHUB_TOKEN })
const limit = pLimit(25)
const workflows = [
  '.github/workflows/apm-capabilities.yml',
  '.github/workflows/apm-integrations.yml',
  '.github/workflows/appsec.yml',
  '.github/workflows/debugger.yml',
  '.github/workflows/llmobs.yml',
  '.github/workflows/platform.yml',
  '.github/workflows/profiling.yml',
  '.github/workflows/project.yml',
  '.github/workflows/serverless.yml',
  '.github/workflows/system-tests.yml',
  '.github/workflows/test-optimization.yml',
]

/** @type {Map<string, Map<string, string[]>>} */
const flaky = new Map()
/** @type {Map<string, Map<string, { result: import('./junit-artifacts.mjs').TestResult, urls: Set<string> }>>} */
const testsByOwner = new Map()
const codeowners = parseCodeowners(readFileSync(new URL('../.github/CODEOWNERS', import.meta.url), 'utf8'))
const untilMatch = UNTIL?.match(/^\d{4}-\d{2}-\d{2}$/)?.[0]
const endDate = untilMatch ?? new Date().toISOString().slice(0, 10)
const startDate = new Date(new Date(endDate).getTime() - (Number(DAYS) - 1) * ONE_DAY).toISOString().slice(0, 10)

let totalCount = 0
let flakeCount = 0

const LIMIT = 50

async function checkWorkflowRuns (id, page = 1) {
  // This only gets the last attempt of every run.
  const response = await limit(() => octokit.rest.actions.listWorkflowRuns({
    owner: 'DataDog',
    repo: 'dd-trace-js',
    page,
    per_page: LIMIT,
    status: 'success',
    created: `${startDate}..${endDate}`,
    branch: BRANCH || undefined, // avoid empty string
    workflow_id: id,
  }))

  const runs = response.data.workflow_runs

  // Either there were no runs for the period or we've reached the last page and
  // there are no more results.
  if (runs.length === 0) return

  const promises = []

  for (const run of runs) {
    totalCount++

    if (run.run_attempt === undefined) {
      console.warn(`Unexpected run attempt shape (${inspect(run, { depth: Infinity })})`)
      continue
    }

    // Filter out first attempts to get only reruns. The idea is that if a rerun
    // is successful it means any failed jobs in the previous run were flaky
    // since a rerun without any change made them pass.
    if (run.run_attempt === 1) continue

    flakeCount++

    promises.push(checkWorkflowJobs(run))
  }

  // Only request next page if the current page was full.
  if (runs.length === LIMIT) {
    promises.push(checkWorkflowRuns(id, page + 1))
  }

  return Promise.all(promises)
}

async function checkWorkflowJobs (run) {
  const jobIds = await limit(() => getFailedJobIds(octokit, run))
  /** @type {JobRequests} */
  const jobRequests = new Map()
  // GraphQL cannot filter by attempt. Successful runs can still contain allowed failures.
  const jobs = await Promise.all(jobIds.map(async jobId => {
    const { data: job } = await getWorkflowJob(jobId, jobRequests)
    if (!Number.isSafeInteger(job?.run_attempt)) {
      throw new TypeError(`Missing attempt for workflow job ${jobId}.`)
    }
    return { jobId, job }
  }))
  const earlierJobs = new Map()
  for (const { jobId, job } of jobs) {
    if (job.run_attempt >= run.run_attempt) {
      continue
    }
    earlierJobs.set(jobId, job)
    const workflow = job.workflow_name ?? run.name
    // Merge matrix runs of same job together.
    const name = MERGE === 'true' ? job.name.split(' ', 1)[0] : job.name
    if (!flaky.has(workflow)) {
      flaky.set(workflow, new Map())
    }
    const failuresByName = flaky.get(workflow)
    if (!failuresByName.has(name)) {
      failuresByName.set(name, [])
    }
    failuresByName.get(name).push(job.html_url)
  }
  if (earlierJobs.size === 0) {
    return
  }

  let reportsByName
  try {
    reportsByName = await limit(() => listJunitArtifacts(octokit, run.id, run.run_attempt))
  } catch (error) {
    console.warn('Could not list JUnit artifacts for workflow run %d (%s).', run.id, error.status ?? error.name)
    return
  }

  /** @type {Map<number, ReturnType<typeof readJunitArtifact>>} */
  const reads = new Map()
  const comparisons = []
  for (const reports of reportsByName.values()) {
    for (const failed of reports.values()) {
      const job = earlierJobs.get(failed.jobId)
      if (!job || failed.attempt !== job.run_attempt) {
        continue
      }
      for (const retry of reports.values()) {
        if (retry.attempt > failed.attempt) {
          comparisons.push(recordRecoveredTests(failed, retry, job, jobRequests, reads))
        }
      }
    }
  }
  await Promise.all(comparisons)
}

/**
 * @param {number} id
 * @param {JobRequests} requests
 */
function getWorkflowJob (id, requests) {
  let request = requests.get(id)
  if (request === undefined) {
    request = limit(() => octokit.rest.actions.getJobForWorkflowRun({
      owner: 'DataDog', repo: 'dd-trace-js', job_id: id,
    }))
    requests.set(id, request)
  }
  return request
}

/**
 * @param {import('./junit-artifacts.mjs').JunitArtifact} failed
 * @param {import('./junit-artifacts.mjs').JunitArtifact} retry
 * @param {{ name: string, html_url: string, run_id: number }} job
 * @param {JobRequests} jobRequests
 * @param {Map<number, ReturnType<typeof readJunitArtifact>>} reads
 */
async function recordRecoveredTests (failed, retry, job, jobRequests, reads) {
  try {
    const { data: rerun } = await getWorkflowJob(retry.jobId, jobRequests)
    if (rerun.run_id !== job.run_id || rerun.name !== job.name || rerun.run_attempt !== retry.attempt ||
        rerun.conclusion !== 'success') {
      return
    }
  } catch (error) {
    console.warn('Could not verify retry job %d (%s).', retry.jobId, error.status ?? error.name)
    return
  }

  for (const artifact of [failed, retry]) {
    if (!reads.has(artifact.id)) reads.set(artifact.id, limit(() => readJunitArtifact(octokit, artifact)))
  }
  const [failedCases, retryCases] = await Promise.all([reads.get(failed.id), reads.get(retry.id)])
  if (!failedCases || !retryCases) return

  for (const [key, result] of failedCases) {
    if (result?.status !== 'fail' || retryCases.get(key)?.status !== 'pass') continue
    const owners = findMatchingOwners(result.file, codeowners)?.filter(owner => /^@datadog\/[\w-]+$/i.test(owner))
    if (!owners?.length) continue

    const team = owners.join(', ')
    const testKey = JSON.stringify([result.file, result.suite, result.name])
    if (!testsByOwner.has(team)) testsByOwner.set(team, new Map())
    const tests = testsByOwner.get(team)
    if (!tests.has(testKey)) tests.set(testKey, { result, urls: new Set() })
    tests.get(testKey).urls.add(job.html_url)
  }
}

/**
 * @param {string} text
 */
function markdownText (text) {
  return text.replaceAll(/\s+/g, ' ')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll(/[\\`*_[\]~]/g, String.raw`\$&`)
}

await Promise.all(workflows.map(w => checkWorkflowRuns(w)))

// TODO: Report this somewhere useful instead.

const dateRange = startDate === endDate ? `on ${endDate}` : `from ${startDate} to ${endDate}`
const logString = `jobs with at least ${OCCURRENCES} occurrences seen ${dateRange} (UTC)`

const workflowSuccessRate = totalCount > 0
  ? Number(((1 - flakeCount / totalCount) * 100).toFixed(1))
  : 100
const pipelineSuccessRate = Number((((workflowSuccessRate / 100) ** workflows.length) * 100).toFixed(1))
const pipelineBadge = pipelineSuccessRate >= 85 ? '🟢' : pipelineSuccessRate >= 75 ? '🟡' : '🔴'

let markdown = ''
let slack = ''

for (const [owners, tests] of [...testsByOwner].sort(([left], [right]) => left.localeCompare(right))) {
  const recurring = [...tests.values()].filter(({ urls }) => urls.size >= OCCURRENCES)
  if (recurring.length === 0) continue

  markdown += `* ${owners}\n`
  slack += String.raw`  ●   ${owners} (${recurring.length} ${recurring.length === 1 ? 'test' : 'tests'})\n`
  for (const { result, urls } of recurring) {
    const label = markdownText([result.file, result.suite, result.name].filter(Boolean).join(' › '))
    const links = [...urls].sort().map((url, index) => `[${index + 1}](${url})`)
    markdown += `    * ${label} (${links.join(', ')})\n`
  }
}
if (markdown) {
  const heading = `Flaky tests with at least ${OCCURRENCES} occurrences seen ${dateRange} (UTC)`
  markdown = `**${heading}**\n${markdown}\n`
  slack = String.raw`*${heading}*\n${slack}\n`
}

markdown += `**Flaky ${logString}**\n`
slack += String.raw`*Flaky ${logString}*\n`

let reportedJobs = false
for (const [workflow, jobs] of [...flaky].sort()) {
  /** @type {Array<[string, string[]]>} */
  const entries = []
  for (const [name, urls] of jobs) {
    if (urls.length >= OCCURRENCES) {
      entries.push([name, urls])
    }
  }
  if (entries.length === 0) continue

  reportedJobs = true
  markdown += `* ${workflow}\n`
  const failedJobCount = entries.length
  const totalFailedRuns = entries.reduce((sum, [, urls]) => sum + urls.length, 0)
  const maxJobFailures = Math.max(...entries.map(([, urls]) => urls.length))
  const workflowBadge = (failedJobCount > 3 || maxJobFailures > 3)
    ? ' 🔴'
    : (failedJobCount >= 2 || maxJobFailures >= 2) ? ' 🟡' : ''

  slack += String.raw`  ●   ${workflow} (${failedJobCount} jobs, ${totalFailedRuns} flakes)${workflowBadge}\n`

  for (const [job, urls] of entries.sort()) {
    // Padding is needed because Slack doesn't show single digits as links.
    const markdownLinks = urls.map((url, idx) => `[${String(idx + 1).padStart(2, '0')}](${url})`)
    const runsBadge = urls.length >= 3 ? ' 🔴' : urls.length === 2 ? ' 🟡' : ''
    markdown += `    * ${job} (${markdownLinks.join(', ')})${runsBadge}\n`
  }
}
if (!reportedJobs) {
  markdown += 'None found.\n'
  slack += String.raw`None found.\n`
}

if (GITHUB_REPOSITORY && GITHUB_RUN_ID) {
  const link = `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`

  slack += String.raw`\n`
  slack += `View full report with links to failures on <${link}|GitHub>.`
}

slack += String.raw`\n`
slack += String.raw`*Flakiness stats*\n`
slack += String.raw`  ●   Total runs: ${totalCount}\n`
slack += String.raw`  ●   Flaky runs: ${flakeCount}\n`
slack += String.raw`  ●   Workflow success rate: ${workflowSuccessRate}%\n`
slack += `  ●   Pipeline success rate (approx): ${pipelineSuccessRate}% ${pipelineBadge}`

markdown += '\n'
markdown += '**Flakiness stats**\n'
markdown += `* Total runs: ${totalCount}\n`
markdown += `* Flaky runs: ${flakeCount}\n`
markdown += `* Workflow success rate: ${workflowSuccessRate}%\n`
markdown += `* Pipeline success rate (approx): ${pipelineSuccessRate}% ${pipelineBadge}`

console.log(markdown)

// TODO: Make this an option instead.
if (CI) {
  writeFileSync('flakiness.md', markdown)
  writeFileSync('flakiness.txt', slack)
}
