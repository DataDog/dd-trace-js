import {
  copyFileSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runUpload } from './run-upload.mjs'
import { Semaphore } from './semaphore.mjs'

const INPUT_DIR = 'junit-results'
const MAX_CONCURRENT_UPLOADS = 4
const METADATA_MAP_FILE = 'metadata-map.json'
const HOOK_PATH = fileURLToPath(new URL('datadog-ci-junit-metadata-hook.js', import.meta.url))

const XML_PROPERTY_PATTERNS = {
  runAttempt: /<property name="GITHUB_RUN_ATTEMPT" value="(\d+)"/,
  jobId: /<property name="JOB_CHECK_RUN_ID" value="(\d+)"/,
  jobDisplayName: /<property name="DD_GITHUB_JOB_NAME" value="([^"]*)"/,
  jobName: /<property name="ci\.job\.name" value="([^"]*)"/,
  workflowName: /<property name="ci\.pipeline\.name" value="([^"]*)"/,
  runNumber: /<property name="ci\.pipeline\.number" value="([^"]*)"/,
}

const BASE_XPATH_TAGS = {
  'test.node_version': "/testcase/..//property[@name='node_version']/@value",
}

const BASE_XPATH_TAG_ARG = `test.node_version=${BASE_XPATH_TAGS['test.node_version']}`

// Fallback xpath tags for reports uploaded without a stamped `JOB_CHECK_RUN_ID` (e.g. container
// jobs without runner `_diag` logs or artifacts from older commits). When `JOB_CHECK_RUN_ID` is
// present, the hook injects the originating workflow/job metadata directly so `DD_GITHUB_JOB_NAME`
// is not shadowed by `ci.job.name`.
const FALLBACK_XPATH_TAGS = {
  ...BASE_XPATH_TAGS,
  'ci.pipeline.name': "/testcase/..//property[@name='ci.pipeline.name']/@value",
  'ci.pipeline.id': "/testcase/..//property[@name='ci.pipeline.id']/@value",
  'ci.pipeline.number': "/testcase/..//property[@name='ci.pipeline.number']/@value",
  'ci.pipeline.url': "/testcase/..//property[@name='ci.pipeline.url']/@value",
  'ci.job.name': "/testcase/..//property[@name='ci.job.name']/@value",
}

// Blank All Green's own GitHub Actions metadata so it never leaks onto sibling workflows' uploads;
// `datadog-ci-junit-metadata-hook.js` overlays each staged report's originating metadata instead.
const NO_PIPELINE_ATTRIBUTION_ENV = {
  GITHUB_WORKFLOW: '',
  GITHUB_JOB: '',
  GITHUB_RUN_ID: '',
  GITHUB_RUN_NUMBER: '',
  GITHUB_RUN_ATTEMPT: '',
  JOB_CHECK_RUN_ID: '',
  DD_GITHUB_JOB_NAME: '',
}

const uploadSemaphore = new Semaphore(MAX_CONCURRENT_UPLOADS)
let gitMetadataClaimed = false

/**
 * @typedef {object} JunitReport
 * @property {string} path
 * @property {string} reportName
 * @property {string} runId
 * @property {string | undefined} runAttempt
 * @property {string | undefined} jobId
 * @property {string | undefined} [jobDisplayName]
 * @property {string | undefined} [jobName]
 * @property {string | undefined} [workflowName]
 * @property {string | undefined} [runNumber]
 */

/**
 * @typedef {object} JunitReportOverride
 * @property {string} reportName
 * @property {Record<string, string>} [metadata]
 * @property {string[]} [removeMetadataKeys]
 * @property {Record<string, string>} xpathTags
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
 * @param {string} src
 * @param {string} dest
 */
function stageFile (src, dest) {
  try {
    linkSync(src, dest)
  } catch {
    copyFileSync(src, dest)
  }
}

/**
 * Collect one workflow run's downloaded junit reports under `runDir` along with the originating
 * run/job metadata stamped into each report's XML `<properties>`.
 *
 * @param {string} runDir
 * @param {string} runId
 * @returns {JunitReport[]}
 */
export function collectRunJunitReports (runDir, runId) {
  if (!existsSync(runDir)) return []

  const reports = []
  for (const file of readdirSync(runDir, { recursive: true })) {
    if (!isJunitReport(file)) continue
    const path = join(runDir, file)
    const xml = readFileSync(path, 'utf8')
    const runAttempt = extractProperty(xml, XML_PROPERTY_PATTERNS.runAttempt)
    const jobId = runAttempt ? extractProperty(xml, XML_PROPERTY_PATTERNS.jobId) : undefined
    /** @type {JunitReport} */
    const report = {
      path,
      reportName: basename(path, '.xml'),
      runId,
      runAttempt,
      jobId,
    }
    if (jobId) {
      report.jobDisplayName = extractProperty(xml, XML_PROPERTY_PATTERNS.jobDisplayName)
      report.jobName = extractProperty(xml, XML_PROPERTY_PATTERNS.jobName)
      report.workflowName = extractProperty(xml, XML_PROPERTY_PATTERNS.workflowName)
      report.runNumber = extractProperty(xml, XML_PROPERTY_PATTERNS.runNumber)
    }
    reports.push(report)
  }
  return reports
}

/**
 * Build the per-report metadata override consumed by `datadog-ci-junit-metadata-hook.js` so a
 * single `datadog-ci junit upload` call emits the same per-job `ci.*` and `_dd.ci.env_vars` tags
 * that separate per-job CLI invocations would.
 *
 * @param {Omit<JunitReport, 'path'>} report
 * @param {Record<string, string | undefined>} [env]
 * @returns {JunitReportOverride}
 */
export function buildJunitReportOverride (report, env = process.env) {
  const {
    reportName, runId, runAttempt, jobId, jobDisplayName, jobName, workflowName, runNumber,
  } = report
  if (!runAttempt) {
    // With GITHUB_RUN_ID blanked, datadog-ci builds an incomplete `.../actions/runs/` pipeline URL
    // that would otherwise shadow the `--xpath-tag` fallback.
    return {
      reportName,
      removeMetadataKeys: ['ci.pipeline.url'],
      xpathTags: { ...FALLBACK_XPATH_TAGS },
    }
  }

  let serverUrl = env.GITHUB_SERVER_URL || 'https://github.com'
  while (serverUrl.endsWith('/')) serverUrl = serverUrl.slice(0, -1)
  const repository = env.GITHUB_REPOSITORY || 'DataDog/dd-trace-js'
  const pipelineUrl = `${serverUrl}/${repository}/actions/runs/${runId}/attempts/${runAttempt}`

  if (!jobId) {
    return {
      reportName,
      metadata: {
        'ci.pipeline.id': runId,
        'ci.pipeline.url': pipelineUrl,
        '_dd.ci.env_vars': JSON.stringify({
          GITHUB_SERVER_URL: serverUrl,
          GITHUB_REPOSITORY: repository,
          GITHUB_RUN_ID: runId,
          GITHUB_RUN_ATTEMPT: runAttempt,
          DD_GITHUB_JOB_NAME: '',
        }),
      },
      xpathTags: { ...FALLBACK_XPATH_TAGS },
    }
  }

  /** @type {Record<string, string>} */
  const metadata = {
    'ci.pipeline.id': runId,
    'ci.pipeline.url': pipelineUrl,
    'ci.job.id': jobId,
    'ci.job.url': `${serverUrl}/${repository}/actions/runs/${runId}/job/${jobId}`,
    '_dd.ci.env_vars': JSON.stringify({
      GITHUB_SERVER_URL: serverUrl,
      GITHUB_REPOSITORY: repository,
      GITHUB_RUN_ID: runId,
      GITHUB_RUN_ATTEMPT: runAttempt,
      DD_GITHUB_JOB_NAME: jobDisplayName ?? '',
    }),
  }
  if (workflowName) metadata['ci.pipeline.name'] = workflowName
  if (runNumber) metadata['ci.pipeline.number'] = runNumber
  if (jobName) metadata['ci.job.name'] = jobName

  return {
    reportName,
    metadata,
    xpathTags: { ...BASE_XPATH_TAGS },
  }
}

/**
 * Stage one run's reports into a flat temporary directory with unique names (`report-<index>.xml`)
 * and write the corresponding `metadata-map.json` for `datadog-ci-junit-metadata-hook.js`. Giving
 * every file a unique staged stem avoids collisions when multiple jobs share filenames like
 * `node-22.0.0-junit.xml`, while the hook restores the original `_dd.report_name`.
 *
 * @param {string} runDir
 * @param {string} runId
 * @param {JunitReport[]} reports
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ stagingDir: string, metadataMapPath: string }}
 */
export function stageRunJunitReports (runDir, runId, reports, env = process.env) {
  const stagingDir = mkdtempSync(join(dirname(runDir), `stage-${runId}-`))
  try {
    /** @type {Record<string, JunitReportOverride>} */
    const overrides = {}
    for (let index = 0; index < reports.length; index++) {
      const report = reports[index]
      const stagedName = `report-${index}`
      stageFile(report.path, join(stagingDir, `${stagedName}.xml`))
      overrides[stagedName] = buildJunitReportOverride(report, env)
    }
    const metadataMapPath = resolve(stagingDir, METADATA_MAP_FILE)
    writeFileSync(metadataMapPath, JSON.stringify(overrides))
    return { stagingDir, metadataMapPath }
  } catch (err) {
    rmSync(stagingDir, { force: true, recursive: true })
    throw err
  }
}

/**
 * Build the `datadog-ci junit upload` environment for one staged workflow run, preloading
 * `datadog-ci-junit-metadata-hook.js` via `NODE_OPTIONS` so one CLI invocation uploads every job's
 * reports with per-file job attribution.
 *
 * @param {string} metadataMapPath
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [hookPath]
 * @returns {Record<string, string>}
 */
export function junitUploadEnv (metadataMapPath, env = process.env, hookPath = HOOK_PATH) {
  const requireFlag = `--require=${JSON.stringify(hookPath)}`
  return {
    ...NO_PIPELINE_ATTRIBUTION_ENV,
    DD_JUNIT_METADATA_MAP: metadataMapPath,
    NODE_OPTIONS: env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${requireFlag}` : requireFlag,
  }
}

/**
 * Upload one workflow run's downloaded junit reports to Datadog in a single `datadog-ci` call,
 * rewriting each report's event metadata to its originating job via the preload hook. Called as
 * each sibling workflow finishes so uploads overlap with polling slower workflows.
 *
 * @param {number | string} runId
 * @returns {Promise<import('./run-upload.mjs').UploadResult[]>}
 */
export async function uploadRunJunit (runId) {
  const id = String(runId)
  const runDir = join(INPUT_DIR, id)
  const reports = collectRunJunitReports(runDir, id)
  if (reports.length === 0) return []

  const { stagingDir, metadataMapPath } = stageRunJunitReports(runDir, id, reports)
  try {
    const skipGitMetadata = gitMetadataClaimed
    gitMetadataClaimed = true
    await uploadSemaphore.acquire()
    try {
      return [await runUpload('datadog-ci', [
        'junit', 'upload', '--service', 'dd-trace-js-tests',
        ...(skipGitMetadata ? ['--skip-git-metadata-upload'] : []),
        '--xpath-tag', BASE_XPATH_TAG_ARG,
        stagingDir,
      ], junitUploadEnv(metadataMapPath))]
    } finally {
      uploadSemaphore.release()
    }
  } finally {
    rmSync(stagingDir, { force: true, recursive: true })
  }
}
