/* eslint-disable no-console */

import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { inspect } from 'node:util'

import { findMatchingOwners, parseCodeowners } from 'codeowners-audit/lib/codeowners-parser.js'
import { Octokit } from 'octokit'
import pLimit from 'p-limit'

import { getFailedJobIds } from './workflow-jobs.mjs'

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

const codeowners = parseCodeowners(readFileSync(new URL('../.github/CODEOWNERS', import.meta.url), 'utf8'))
const flaky = Object.create(null)
const reported = new Set()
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
  // GraphQL cannot filter by attempt. Successful runs can still contain allowed failures.
  const earlierJobs = await Promise.all(jobIds.map(async jobId => {
    const { data: job } = await limit(() => octokit.rest.actions.getJobForWorkflowRun({
      owner: 'DataDog',
      repo: 'dd-trace-js',
      job_id: jobId,
    }))
    if (!Number.isSafeInteger(job?.run_attempt)) {
      throw new TypeError(`Missing attempt for workflow job ${jobId}.`)
    }
    return job.run_attempt < run.run_attempt ? job : undefined
  }))

  for (const job of earlierJobs) {
    if (!job) continue
    const workflow = job.workflow_name ?? run.name
    // Merge matrix runs of same job together.
    const name = MERGE === 'true' ? job.name.split(' ', 1)[0] : job.name

    flaky[workflow] ??= Object.create(null)
    flaky[workflow][name] ??= []
    flaky[workflow][name].push(job)

    if (flaky[workflow][name].length >= OCCURRENCES) {
      reported.add(workflow)
    }
  }
}

/**
 * @param {number} jobId
 */
async function readFailedFiles (jobId) {
  const files = new Set()
  try {
    const { data } = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
      owner: 'DataDog',
      repo: 'dd-trace-js',
      job_id: jobId,
      request: { parseSuccessResponseBody: false },
    })
    const lines = createInterface({ input: Readable.from(data), crlfDelay: Infinity })
    let inFailedFiles = false
    for await (const line of lines) {
      // GitHub prefixes each line with a UTC timestamp.
      const message = line.slice(line.indexOf(' ') + 1)
      if (inFailedFiles) {
        const row = /^- (.+) \(exit=(?:\d+|null) signal=(?:SIG[A-Z0-9]+|null)\)$/.exec(message)
        if (row) {
          files.add(row[1].replaceAll('\\', '/'))
          continue
        }
      }
      inFailedFiles = message === '=== Failed files ==='
      if (message.startsWith('Failed test file: "')) {
        try {
          files.add(JSON.parse(message.slice('Failed test file: '.length)))
        } catch (error) {
          console.warn('Invalid failed test file in job %d (%s).', jobId, error.name)
        }
      }
    }
  } catch (error) {
    console.warn('Could not read failed test files for job %d (%s).', jobId, error.status ?? error.name)
  }
  return files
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
const ownerJobs = new Map()

markdown += `**Flaky ${logString}**\n`
slack += String.raw`*Flaky ${logString}*\n`

if (reported.size === 0) {
  markdown += 'None found.\n'
  slack += String.raw`None found.\n`
} else {
  for (const workflow of [...reported].sort()) {
    markdown += `* ${workflow}\n`

    const reportedJobs = Object.entries(flaky[workflow]).filter(([, failures]) => failures.length >= OCCURRENCES)
    const failedJobCount = reportedJobs.length
    const totalFailedRuns = reportedJobs.reduce((sum, [, urls]) => sum + urls.length, 0)
    const maxJobFailures = Math.max(...reportedJobs.map(([, urls]) => urls.length))
    const workflowBadge = (failedJobCount > 3 || maxJobFailures > 3)
      ? ' 🔴'
      : (failedJobCount >= 2 || maxJobFailures >= 2) ? ' 🟡' : ''

    slack += String.raw`  ●   ${workflow} (${failedJobCount} jobs, ${totalFailedRuns} flakes)${workflowBadge}\n`

    for (const [job, failures] of reportedJobs.sort()) {
      // Read logs only for the recurring jobs and finish one group before retaining the next.
      // eslint-disable-next-line no-await-in-loop
      const filesByFailure = await Promise.all(failures.map(({ id }) => limit(() => readFailedFiles(id))))
      // Padding is needed because Slack doesn't show single digits as links.
      const markdownLinks = failures.map(({ html_url: url }, idx) => `[${String(idx + 1).padStart(2, '0')}](${url})`)
      const runsBadge = failures.length >= 3 ? ' 🔴' : failures.length === 2 ? ' 🟡' : ''
      markdown += `    * ${job} (${markdownLinks.join(', ')})${runsBadge}\n`
      const occurrences = new Map()
      for (const [index, files] of filesByFailure.entries()) {
        for (const file of files.size ? files : ['']) {
          if (!occurrences.has(file)) occurrences.set(file, [])
          occurrences.get(file).push(index)
        }
      }
      for (const [file, indexes] of [...occurrences].sort()) {
        const matched = file && findMatchingOwners(file, codeowners)
        const owners = matched?.length ? matched : ['Unknown test owner']
        // A code span must use more backticks than the filename contains in sequence.
        const fence = '`'.repeat(file.split('`').length)
        const label = file ? ` — ${fence} ${file.replaceAll(/[\r\n]/g, ' ')} ${fence}` : ''
        const links = indexes.map(i => markdownLinks[i])
        markdown += `        * ${owners.join(', ')}${label} (${links.join(', ')})\n`
        for (const owner of owners) {
          if (!ownerJobs.has(owner)) ownerJobs.set(owner, new Set())
          for (const index of indexes) ownerJobs.get(owner).add(failures[index].html_url)
        }
      }
    }
  }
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

if (ownerJobs.size) {
  const owners = [...ownerJobs].sort()
  const heading = String.raw`*Failed test owners*\n`
  const details = owners.map(([owner, urls]) =>
    `  ●   ${owner} (${urls.size} ${urls.size === 1 ? 'job' : 'jobs'}, <${urls.values().next().value}|example>)`
  ).join(String.raw`\n`)
  // Slack limits a section to 3,000 characters. The full job links are in the GitHub report.
  const summary = heading.length + details.length + slack.length + 4 <= 3000
    ? details
    : owners.map(([owner]) => owner).join(', ')
  slack = heading + summary + String.raw`\n\n` + slack
}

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
