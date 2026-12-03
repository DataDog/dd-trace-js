import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { runUpload } from './run-upload.mjs'
import { Semaphore } from './semaphore.mjs'

const INPUT_DIR = 'junit-results'
const MAX_CONCURRENT_UPLOADS = 8

const XML_PROPERTY_PATTERNS = {
  runAttempt: /<property name="GITHUB_RUN_ATTEMPT" value="(\d+)"/,
  jobId: /<property name="JOB_CHECK_RUN_ID" value="(\d+)"/,
  jobDisplayName: /<property name="DD_GITHUB_JOB_NAME" value="([^"]*)"/,
  jobName: /<property name="ci\.job\.name" value="([^"]*)"/,
  workflowName: /<property name="ci\.pipeline\.name" value="([^"]*)"/,
  runNumber: /<property name="ci\.pipeline\.number" value="([^"]*)"/,
}

// `test.node_version` varies per report file, so it is always extracted via `--xpath-tag`.
const BASE_XPATH_TAGS = [
  "test.node_version=/testcase/..//property[@name='node_version']/@value",
]

// Fallback `--xpath-tag` mappings for reports uploaded without a stamped `JOB_CHECK_RUN_ID`
// (e.g. container jobs without runner `_diag` logs or artifacts from older commits). When
// `JOB_CHECK_RUN_ID` is present, `junitUploadEnv` passes the originating workflow/job env vars
// directly to `datadog-ci` instead (so `DD_GITHUB_JOB_NAME` is not shadowed by `ci.job.name`).
const FALLBACK_CI_XPATH_TAGS = [
  "ci.pipeline.name=/testcase/..//property[@name='ci.pipeline.name']/@value",
  "ci.pipeline.id=/testcase/..//property[@name='ci.pipeline.id']/@value",
  "ci.pipeline.number=/testcase/..//property[@name='ci.pipeline.number']/@value",
  "ci.pipeline.url=/testcase/..//property[@name='ci.pipeline.url']/@value",
  "ci.job.name=/testcase/..//property[@name='ci.job.name']/@value",
]

// Blank All Green's own GitHub Actions metadata so it never leaks onto sibling workflows' uploads;
// `junitUploadEnv` overlays the originating run/job values stamped into each report.
const NO_PIPELINE_ATTRIBUTION_ENV = {
  GITHUB_WORKFLOW: '',
  GITHUB_JOB: '',
  GITHUB_RUN_ID: '',
  GITHUB_RUN_NUMBER: '',
  JOB_CHECK_RUN_ID: '',
  DD_GITHUB_JOB_NAME: '',
}

// Shared across concurrent `uploadRunJunit` calls in `all-green.mjs` so multiple settling workflows
// cannot each spawn their own pool of `datadog-ci` processes.
const uploadSemaphore = new Semaphore(MAX_CONCURRENT_UPLOADS)
let gitMetadataClaimed = false

/**
 * @typedef {object} JunitReportGroup
 * @property {string} runId
 * @property {string | undefined} runAttempt
 * @property {string | undefined} jobId
 * @property {string | undefined} [jobDisplayName]
 * @property {string | undefined} [jobName]
 * @property {string | undefined} [workflowName]
 * @property {string | undefined} [runNumber]
 * @property {string[]} files
 */

/**
 * @param {string} file
 */
function isJunitReport (file) {
  const name = basename(file)
  return name.endsWith('.xml') && (name.includes('junit') || name.includes('test') || name.includes('TEST-'))
}

/**
 * @param {string} value
 */
function unescapeXmlAttribute (value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/**
 * @param {string} xml
 * @param {RegExp} pattern
 */
function extractProperty (xml, pattern) {
  const value = xml.match(pattern)?.[1]
  return value ? unescapeXmlAttribute(value) : undefined
}

/**
 * Group one workflow run's downloaded reports under `runDir` by stamped run attempt and originating
 * job ID so each group can be uploaded with its own `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, and
 * `JOB_CHECK_RUN_ID`. `datadog-ci` computes `ci.job.url` and `ci.job.id` from `JOB_CHECK_RUN_ID`,
 * and its non-empty `metadata['ci.job.url']` takes precedence over `--xpath-tag`, so each job needs
 * its own `datadog-ci` invocation to get the real `/actions/runs/<runId>/job/<jobId>` URL and
 * job-level correlation.
 *
 * @param {string} runDir
 * @param {string} runId
 * @returns {JunitReportGroup[]}
 */
export function groupRunJunitReports (runDir, runId) {
  if (!existsSync(runDir)) return []

  const groups = new Map()
  for (const file of readdirSync(runDir, { recursive: true })) {
    if (!isJunitReport(file)) continue
    const path = join(runDir, file)
    const xml = readFileSync(path, 'utf8')
    const runAttempt = extractProperty(xml, XML_PROPERTY_PATTERNS.runAttempt)
    const jobId = runAttempt ? extractProperty(xml, XML_PROPERTY_PATTERNS.jobId) : undefined
    const key = `${runId}/${runAttempt}/${jobId}`
    let group = groups.get(key)
    if (!group) {
      group = { runId, runAttempt, jobId, files: [] }
      groups.set(key, group)
    }
    if (jobId) {
      group.jobDisplayName ??= extractProperty(xml, XML_PROPERTY_PATTERNS.jobDisplayName)
      group.jobName ??= extractProperty(xml, XML_PROPERTY_PATTERNS.jobName)
      group.workflowName ??= extractProperty(xml, XML_PROPERTY_PATTERNS.workflowName)
      group.runNumber ??= extractProperty(xml, XML_PROPERTY_PATTERNS.runNumber)
    }
    group.files.push(path)
  }
  return [...groups.values()]
}

/**
 * Build the `datadog-ci junit upload` environment for one report group.
 *
 * @param {Pick<
 *   JunitReportGroup,
 *   'runId' | 'runAttempt' | 'jobId' | 'jobDisplayName' | 'jobName' | 'workflowName' | 'runNumber'
 * >} group
 * @returns {Record<string, string>}
 */
export function junitUploadEnv ({
  runId, runAttempt, jobId, jobDisplayName, jobName, workflowName, runNumber,
}) {
  if (!runAttempt) return { ...NO_PIPELINE_ATTRIBUTION_ENV }

  const env = {
    ...NO_PIPELINE_ATTRIBUTION_ENV,
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: runAttempt,
  }
  if (!jobId) return env

  env.JOB_CHECK_RUN_ID = jobId
  if (jobDisplayName) env.DD_GITHUB_JOB_NAME = jobDisplayName
  if (jobName) env.GITHUB_JOB = jobName
  if (workflowName) env.GITHUB_WORKFLOW = workflowName
  if (runNumber) env.GITHUB_RUN_NUMBER = runNumber
  return env
}

/**
 * Select the `--xpath-tag` mappings for one report group.
 *
 * @param {Pick<JunitReportGroup, 'runAttempt' | 'jobId'>} group
 * @returns {string[]}
 */
export function junitUploadXpathTags ({ runAttempt, jobId }) {
  return runAttempt && jobId ? BASE_XPATH_TAGS : [...BASE_XPATH_TAGS, ...FALLBACK_CI_XPATH_TAGS]
}

/**
 * Collapse one workflow run's per-job upload results into one summary entry for `logUploads` while
 * preserving failure output.
 *
 * @param {import('./run-upload.mjs').UploadResult[]} results
 * @param {string} seconds
 * @returns {import('./run-upload.mjs').UploadResult[]}
 */
export function summarizeJunitUploads (results, seconds) {
  if (results.length === 0) return []
  const failed = results.filter(result => result.code !== 0)
  return [{
    step: `datadog-ci junit (${results.length} group(s))`,
    seconds,
    code: failed[0]?.code ?? 0,
    output: failed.map(result => result.output).join('\n'),
  }]
}

/**
 * Upload one workflow run's downloaded junit reports to Datadog, one call per `(runAttempt, jobId)`
 * group. Called as each sibling workflow finishes so uploads overlap with polling slower workflows.
 *
 * @param {number | string} runId
 * @returns {Promise<import('./run-upload.mjs').UploadResult[]>}
 */
export async function uploadRunJunit (runId) {
  const id = String(runId)
  const groups = groupRunJunitReports(join(INPUT_DIR, id), id)
  if (groups.length === 0) return []

  const start = Date.now()
  const results = await Promise.all(groups.map(async group => {
    const skipGitMetadata = gitMetadataClaimed
    gitMetadataClaimed = true
    await uploadSemaphore.acquire()
    try {
      return await runUpload('datadog-ci', [
        'junit', 'upload', '--service', 'dd-trace-js-tests',
        ...(skipGitMetadata ? ['--skip-git-metadata-upload'] : []),
        ...junitUploadXpathTags(group).flatMap(tag => ['--xpath-tag', tag]),
        ...group.files,
      ], junitUploadEnv(group))
    } finally {
      uploadSemaphore.release()
    }
  }))

  return summarizeJunitUploads(results, ((Date.now() - start) / 1000).toFixed(1))
}
