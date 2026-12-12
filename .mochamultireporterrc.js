'use strict'

const { getGithubJobMetadata } = require('./scripts/github-job-metadata')

const env = process.env // eslint-disable-line eslint-rules/eslint-process-env
const isCI = Boolean(env.CI)
const junitSuffix = env.MOCHA_JUNIT_REPORT_SUFFIX
  ? `-${env.MOCHA_JUNIT_REPORT_SUFFIX.replaceAll(/[^a-zA-Z0-9._-]+/g, '-')}`
  : ''

const reporterEnabled = ['spec']
if (isCI) reporterEnabled.push('./scripts/junit-reporter.js')

// datadog-ci junit upload derives Pipeline/Job metadata from GITHUB_* env vars in its own process
// at upload time, which are All Green's own since it uploads every sibling workflow's reports.
// Stamping this job's CI metadata as XML properties here, while its own GITHUB_* values and runner
// diagnostic logs are available, lets scripts/upload-junit.mjs reconstruct the originating job's
// env per upload (and lets --xpath-tag map per-file attributes like node_version).
const {
  GITHUB_JOB, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_WORKFLOW, GITHUB_RUN_NUMBER, GITHUB_SERVER_URL,
  GITHUB_REPOSITORY,
} = env
const pipelineUrl = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`

/** @type {Record<string, string | undefined>} */
const properties = {
  node_version: process.versions.node,
}

if (isCI) {
  const { jobId, jobDisplayName } = getGithubJobMetadata(env)
  properties['ci.pipeline.name'] = GITHUB_WORKFLOW
  properties['ci.pipeline.id'] = GITHUB_RUN_ID
  properties['ci.pipeline.number'] = GITHUB_RUN_NUMBER
  properties['ci.pipeline.url'] = GITHUB_RUN_ATTEMPT ? `${pipelineUrl}/attempts/${GITHUB_RUN_ATTEMPT}` : pipelineUrl
  properties['ci.job.name'] = GITHUB_JOB
  // Groups the report by run attempt and originating job at upload time, see scripts/upload-junit.mjs.
  if (GITHUB_RUN_ATTEMPT) properties.GITHUB_RUN_ATTEMPT = GITHUB_RUN_ATTEMPT
  if (jobId) properties.JOB_CHECK_RUN_ID = jobId
  if (jobDisplayName) properties.DD_GITHUB_JOB_NAME = jobDisplayName
}

module.exports = {
  reporterEnabled,
  scriptsJunitReporterJsReporterOptions: {
    mochaFile: `./node-${process.versions.node}${junitSuffix}-junit.xml`,
    properties,
  },
}
