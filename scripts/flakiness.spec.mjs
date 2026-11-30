import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'
import nock from 'nock'
import sinon from 'sinon'

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

/**
 * @typedef {{
 *   size?: number,
 *   status?: number,
 *   body?: Buffer | { message: string } | import('sinon').SinonSpy,
 *   optional?: boolean,
 * }} ArchiveFixture
 */

/**
 * @param {string} [workflow]
 * @param {string} [workflowFile]
 * @param {Array<import('./workflow-jobs.mjs').WorkflowRun & { name: string }>} [workflowRuns]
 */
function mockRuns (workflow = 'APM Integrations', workflowFile = 'apm-integrations.yml', workflowRuns) {
  return nock('https://api.github.com')
    .get(/\/actions\/workflows\/[^/]+\/runs/)
    .query(true)
    .times(11)
    .reply(200, uri => {
      const url = new URL(uri, 'https://api.github.com')
      assert.strictEqual(url.searchParams.get('created'), '2026-11-09..2026-11-09')
      assert.strictEqual(url.searchParams.get('status'), 'success')
      if (!decodeURIComponent(url.pathname).endsWith(`/${workflowFile}/runs`)) return { workflow_runs: [] }
      return {
        workflow_runs: workflowRuns ?? [
          { id: 1, node_id: 'first', name: workflow, run_attempt: 1 },
          { id: 2, node_id: 'rerun', name: workflow, run_attempt: 3 },
        ],
      }
    })
}

/**
 * @param {...string} reports
 */
function junitZip (...reports) {
  const directory = mkdtempSync(join(tmpdir(), 'dd-flakiness-junit-'))
  try {
    const files = reports.map((xml, index) => {
      const file = `junit-${index}.xml`
      writeFileSync(join(directory, file), xml)
      return file
    })
    return execFileSync('zip', ['-q', '-', ...files], { cwd: directory })
  } finally {
    rmSync(directory, { recursive: true })
  }
}

/**
 * @param {import('nock').Scope} api
 * @param {number} runAttempt
 * @param {number[]} jobIds
 * @param {string} [nodeId]
 */
function mockFailedChecks (api, runAttempt, jobIds, nodeId) {
  api.post('/graphql', body => nodeId === undefined || body.variables.id === nodeId).reply(200, {
    data: {
      node: {
        runAttempt,
        checkSuite: {
          checkRuns: {
            nodes: jobIds.map(databaseId => ({ databaseId })),
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  })
}

function mockTestOwnerRuns () {
  const runs = mockRuns('APM Capabilities', 'apm-capabilities.yml')
  const api = nock('https://api.github.com')
  mockFailedChecks(api, 3, [11, 12])
  const url = '/repos/DataDog/dd-trace-js/actions'
  api.get(`${url}/jobs/11`).reply(200, {
    id: 11, run_id: 2, run_attempt: 1, name: 'tracing-windows (24)', html_url: 'https://example.com/jobs/11',
  })
  api.get(`${url}/jobs/12`).reply(200, {
    id: 12, run_id: 2, run_attempt: 1, name: 'tracing-windows (26)', html_url: 'https://example.com/jobs/12',
  })
  api.get(`${url}/jobs/21`).reply(200, {
    id: 21, run_id: 2, run_attempt: 2, name: 'tracing-windows (24)', conclusion: 'success',
  })
  api.get(`${url}/jobs/22`).reply(200, {
    id: 22, run_id: 2, run_attempt: 2, name: 'tracing-windows (26)', conclusion: 'failure',
  })
  api.get(`${url}/jobs/31`).reply(200, {
    id: 31, run_id: 2, run_attempt: 3, name: 'tracing-windows (22)', conclusion: 'success',
  })
  const getFinalJob = sinon.fake.returns({
    id: 32, run_id: 2, run_attempt: 3, name: 'tracing-windows (24)', conclusion: 'success',
  })
  api.get(`${url}/jobs/32`).optionally().twice().reply(200, getFinalJob)
  api.get(`${url}/runs/2/artifacts`).query(true).reply(200, {
    total_count: 12,
    artifacts: [
      { id: 102, name: 'junit-tracing-windows-0-attempt-1-check-run-11-retry' },
      { id: 151, name: 'junit-tracing-windows-0-attempt-1-check-run-11' },
      { id: 103, name: 'junit-tracing-windows-1-attempt-1-check-run-12' },
      { id: 104, name: 'junit-tracing-windows-0-another-upload-attempt-1-check-run-11' },
      { id: 121, name: 'junit-tracing-windows-0-attempt-2-check-run-21' },
      { id: 122, name: 'junit-tracing-windows-1-attempt-2-check-run-22' },
      { id: 131, name: 'junit-tracing-windows-1-attempt-3-check-run-31' },
      { id: 132, name: 'junit-tracing-windows-0-attempt-3-check-run-32' },
      { id: 134, name: 'junit-tracing-windows-0-another-upload-attempt-3-check-run-32' },
      { id: 141, name: 'junit-tracing-windows-0-attempt-4-check-run-41' },
      { id: 142, name: 'junit-tracing-windows-0-attempt-3-check-run-33', expired: true },
      { id: 143, name: 'junit-tracing-windows-0-retry-1' },
    ],
  })

  const windows = String.raw`packages\dd-trace\test\ci-visibility\mocha-global-setup.spec.js`
  const posix = windows.replaceAll('\\', '/')
  const otherNode = `
    <testsuite file="${posix}">
      <properties><property name="node_version" value="22.0.0" /></properties>
      <testcase classname="setup" name="recovers &amp; exports" />
    </testsuite>`
  const failed = `
    <testsuite file="${windows}">
      <properties><property name="node_version" value="24.0.0" /></properties>
      <testcase classname="setup" name="recovers &amp; exports"><failure /></testcase>
      <testcase classname="setup" name="recovers on the final attempt"><failure /></testcase>
      <testcase classname="setup" name="passes on both retries"><failure /></testcase>
      <testcase classname="setup" name="still fails"><error /></testcase>
      <testcase classname="setup" name="now skipped"><failure /></testcase>
      <testcase classname="setup" name="missing from retry"><failure /></testcase>
      <testcase classname="setup" name="ambiguous retry"><failure /></testcase>
    </testsuite>`
  const retry = `
    <testsuites><testsuite>
      <properties><property name="node_version" value="24.0.0" /></properties>
      <testcase classname="setup" file="${posix}" name="recovers &amp; exports" />
      <testcase classname="setup" file="${posix}" name="passes on both retries" />
      <testcase classname="setup" file="${posix}" name="still fails"><failure /></testcase>
      <testcase classname="setup" file="${posix}" name="now skipped"><skipped /></testcase>
      <testcase classname="another suite" file="${posix}" name="missing from retry" />
      <testcase classname="setup" file="${posix}" name="ambiguous retry" />
      <testcase classname="setup" file="${posix}" name="ambiguous retry"><failure /></testcase>
    </testsuite></testsuites>`
  mockJunitArchive(api, 102, failed, otherNode)
  mockJunitArchive(api, 121, retry, otherNode)
  mockJunitArchive(api, 132, `
    <testsuite file="${posix}">
      <properties><property name="node_version" value="24.0.0" /></properties>
      <testcase classname="setup" name="recovers &amp; exports"><skipped /></testcase>
      <testcase classname="setup" name="recovers on the final attempt" />
      <testcase classname="setup" name="passes on both retries" />
    </testsuite>`)
  mockJunitArchive(api, 104, `
    <testsuite file="${posix}"><testcase classname="setup" name="separate report"><failure /></testcase></testsuite>`)
  mockJunitArchive(api, 134, `
    <testsuite file="${posix}"><testcase classname="setup" name="separate report" /></testsuite>`)
  return { runs, api, getFinalJob }
}

/**
 * @param {import('nock').Scope} api
 * @param {number} id
 * @param {...string} reports
 */
function mockJunitArchive (api, id, ...reports) {
  api.get(`/repos/DataDog/dd-trace-js/actions/artifacts/${id}/zip`)
    .reply(200, junitZip(...reports), { 'content-type': 'application/zip' })
}

/**
 * @param {number} count
 * @param {{ failed?: ArchiveFixture, retry?: ArchiveFixture }} [reports]
 */
function mockWindowsReruns (count, reports) {
  const workflow = 'APM Capabilities'
  const workflowRuns = Array.from({ length: count }, (_, index) => ({
    id: index + 2, node_id: `run-${index + 2}`, name: workflow, run_attempt: 2,
  }))
  const runs = mockRuns(workflow, 'apm-capabilities.yml', workflowRuns)
  const api = nock('https://api.github.com')
  const url = '/repos/DataDog/dd-trace-js/actions'
  const jobName = 'tracing-windows'
  const file = 'packages/dd-trace/test/ci-visibility/mocha-global-setup.spec.js'
  for (const run of workflowRuns) {
    const failedId = run.id * 10 + 1
    const retryId = failedId + 1
    mockFailedChecks(api, run.run_attempt, [failedId], run.node_id)
    api.get(`${url}/jobs/${failedId}`).reply(200, {
      run_attempt: 1, run_id: run.id, name: jobName, html_url: `https://example.com/jobs/${failedId}`,
    })
    const artifacts = []
    if (reports) {
      api.get(`${url}/jobs/${retryId}`).reply(200, {
        run_attempt: 2, run_id: run.id, name: jobName, conclusion: 'success',
      })
      const responses = [
        {
          id: failedId,
          attempt: 1,
          fixture: reports.failed,
          xml: `<testsuite file="${file}">
            <testcase classname="setup" name="recovers"><failure /></testcase>
            <testcase classname="setup" name="missing from retry"><failure /></testcase>
          </testsuite>`,
        },
        {
          id: retryId,
          attempt: 2,
          fixture: reports.retry,
          xml: `<testsuite file="${file}"><testcase classname="setup" name="recovers" /></testsuite>`,
        },
      ]
      for (const { id, attempt, fixture, xml } of responses) {
        const name = `junit-${jobName}-attempt-${attempt}-check-run-${id}`
        artifacts.push({ id, name, size_in_bytes: fixture?.size })
        const status = fixture?.status ?? 200
        const contentType = status === 200 ? 'application/zip' : 'application/json'
        api.get(`${url}/artifacts/${id}/zip`).optionally(fixture?.optional ?? false)
          .reply(status, fixture?.body ?? junitZip(xml), { 'content-type': contentType })
      }
    }
    api.get(`${url}/runs/${run.id}/artifacts`).query(true).reply(200, { total_count: artifacts.length, artifacts })
  }
  return { runs, api }
}

describe('flakiness report', () => {
  let log

  beforeEach(() => {
    sinon.stub(process, 'env').value({
      ...process.env,
      CI: '',
      GITHUB_TOKEN: 'test-token',
      UNTIL: '2026-11-09',
      DAYS: '1',
      BRANCH: 'master',
      MERGE: 'true',
      OCCURRENCES: '2',
    })
    log = sinon.stub(console, 'log')
    nock.disableNetConnect()
  })

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
    sinon.restore()
  })

  it('preserves historical failures when another attempt starts during collection', async () => {
    const runs = mockRuns()
    const requests = []
    const checks = nock('https://api.github.com')
      .post('/graphql')
      .twice()
      .reply(200, (uri, body) => {
        const { query, variables } = body
        requests.push(query)
        assert.doesNotMatch(query, /\bsteps\b/)
        assert.strictEqual(variables.id, 'rerun')
        assert.deepStrictEqual(variables.filter, { checkType: 'ALL', conclusions: ['FAILURE'] })
        const secondPage = variables.after === 'next'
        const nodes = secondPage ? [{ databaseId: 2 }, { databaseId: 3 }, { databaseId: 4 }] : [{ databaseId: 1 }]
        return {
          data: {
            node: {
              runAttempt: secondPage ? 4 : 3,
              checkSuite: {
                checkRuns: {
                  nodes,
                  pageInfo: { hasNextPage: !secondPage, endCursor: secondPage ? null : 'next' },
                },
              },
            },
          },
        }
      })
    const attempts = nock('https://api.github.com')
    const jobs = ['http (24)', 'http (26)', 'allowed failure', 'later failure']
    for (const [index, name] of jobs.entries()) {
      const id = index + 1
      attempts.get(`/repos/DataDog/dd-trace-js/actions/jobs/${id}`).reply(200, {
        run_attempt: id,
        workflow_name: id === 1 ? null : 'APM Integrations',
        name,
        html_url: `https://example.com/jobs/${id}`,
      })
    }

    attempts.get('/repos/DataDog/dd-trace-js/actions/runs/2/artifacts').query(true)
      .reply(403, { message: 'Artifacts unavailable' })
    const warn = sinon.stub(console, 'warn')

    await import('./flakiness.mjs?success')

    runs.done()
    checks.done()
    attempts.done()
    assert.strictEqual(requests.length, 2)
    assert.ok(requests[0].includes('name @skip(if: $failedOnly)'))
    assert.ok(requests[0].includes('detailsUrl @skip(if: $failedOnly)'))
    const markdown = log.firstCall.args[0]
    assert.match(markdown, /\* APM Integrations\n {4}\* http /)
    assert.match(markdown, /\[01\]\(https:\/\/example.com\/jobs\/1\)/)
    assert.match(markdown, /\[02\]\(https:\/\/example.com\/jobs\/2\)/)
    assert.doesNotMatch(markdown, /allowed failure|later failure|example.com\/jobs\/[34]/)
    assert.match(markdown, /\* Total runs: 2\n\* Flaky runs: 1\n\* Workflow success rate: 50%/)
    assert.match(warn.firstCall.firstArg, /Could not list JUnit artifacts/)
  })

  it('attributes only recovered cases to test owners using the exact job and attempt', async () => {
    const { runs, api, getFinalJob } = mockTestOwnerRuns()
    process.env.OCCURRENCES = '1'
    process.env.MERGE = 'false'
    const cwd = process.cwd()
    const directory = mkdtempSync(join(tmpdir(), 'dd-flakiness-output-'))
    try {
      process.chdir(directory)
      process.env.CI = 'true'
      await import('./flakiness.mjs?test-owners')

      const markdown = log.firstCall.args[0]
      assert.match(markdown, /@DataDog\/ci-app-libraries/)
      assert.match(markdown, /mocha-global-setup\.spec\.js.*setup.*recovers &amp; exports/)
      assert.match(markdown, /recovers .*https:\/\/example\.com\/jobs\/11/)
      assert.match(markdown, /recovers on the final attempt .*jobs\/11/)
      assert.match(markdown, /separate report .*jobs\/11/)
      assert.match(markdown, /passes on both retries \(\[1\]\(https:\/\/example\.com\/jobs\/11\)\)/)
      assert.match(markdown, /\* APM Capabilities\n {4}\* tracing-windows \(24\) .*jobs\/11/)
      assert.match(markdown, / {4}\* tracing-windows \(26\) .*jobs\/12/)
      assert.doesNotMatch(markdown, /still fails|now skipped|missing from retry|ambiguous retry/)
      const slack = readFileSync('flakiness.txt', 'utf8')
      assert.match(slack, /@DataDog\/ci-app-libraries \(4 tests\)/)
      assert.match(slack, /APM Capabilities \(2 jobs, 2 flakes\)/)
      assert.doesNotMatch(slack, /recovers &amp; exports/)
      assert.equal(getFinalJob.callCount, 1)
    } finally {
      process.chdir(cwd)
      rmSync(directory, { recursive: true })
    }
    runs.done()
    api.done()
  })

  it('keeps recurring job failures when the recovered test is below the threshold', async () => {
    const { runs, api } = mockTestOwnerRuns()

    await import('./flakiness.mjs?job-threshold')

    const markdown = log.firstCall.args[0]
    assert.doesNotMatch(markdown, /@DataDog\/ci-app-libraries|recovers &amp; exports|passes on both retries/)
    assert.match(markdown, /\* APM Capabilities\n {4}\* tracing-windows .*jobs\/11.*jobs\/12/)
    runs.done()
    api.done()
  })

  it('keeps recurring jobs when recovered cases also reach the weekly threshold', async () => {
    const { runs, api } = mockWindowsReruns(2, { retry: { size: MAX_ARCHIVE_BYTES } })

    await import('./flakiness.mjs?recurring-owners')

    const markdown = log.firstCall.args[0]
    assert.match(markdown, /recovers .*jobs\/21.*jobs\/31/)
    const job = markdown.match(/\* APM Capabilities\n {4}\* tracing-windows .*/)?.[0]
    assert.match(job, /jobs\/21/)
    assert.match(job, /jobs\/31/)
    runs.done()
    api.done()
  })

  it('omits jobs below the occurrence threshold', async () => {
    const { runs, api } = mockWindowsReruns(1)

    await import('./flakiness.mjs?below-job-threshold')

    const markdown = log.firstCall.args[0]
    assert.doesNotMatch(markdown, /tracing-windows|example\.com\/jobs\/21/)
    assert.match(markdown, /None found\./)
    runs.done()
    api.done()
  })

  const downloadOversized = sinon.fake.returns(Buffer.from('invalid ZIP'))
  for (const { label, reports, warning, skippedDownload } of [
    {
      label: 'for the failed job expires after listing',
      reports: { failed: { status: 410, body: { message: 'Artifact has expired' } } },
      warning: /Could not read JUnit artifact/,
    },
    {
      label: 'for the retry has malformed contents',
      reports: { retry: { body: Buffer.from('invalid ZIP') } },
      warning: /Could not read JUnit artifact/,
    },
    {
      label: 'for the failed job exceeds the size limit',
      reports: { failed: { size: MAX_ARCHIVE_BYTES + 1, body: downloadOversized, optional: true } },
      warning: /exceeds the report size limit/,
      skippedDownload: downloadOversized,
    },
  ]) {
    it(`preserves job reporting when an archive ${label}`, async () => {
      const { runs, api } = mockWindowsReruns(1, reports)
      const warn = sinon.stub(console, 'warn')
      process.env.OCCURRENCES = '1'

      await import(`./flakiness.mjs?${label}`)

      const markdown = log.firstCall.args[0]
      if (skippedDownload) {
        assert.equal(skippedDownload.callCount, 0)
      }
      assert.doesNotMatch(markdown, /@DataDog\/ci-app-libraries|recovers/)
      assert.match(markdown, /\* APM Capabilities\n {4}\* tracing-windows .*jobs\/21/)
      assert.match(warn.firstCall.firstArg, warning)
      runs.done()
      api.done()
    })
  }

  it('omits failed jobs from the final attempt of a successful run', async () => {
    const runs = mockRuns()
    const api = nock('https://api.github.com')
    mockFailedChecks(api, 3, [1])
    api.get('/repos/DataDog/dd-trace-js/actions/jobs/1')
      .reply(200, { run_attempt: 3, name: 'allowed failure', html_url: 'https://example.com/jobs/1' })

    await import('./flakiness.mjs?final-attempt-failure')

    const markdown = log.firstCall.args[0]
    assert.doesNotMatch(markdown, /allowed failure|example\.com\/jobs\/1/)
    assert.match(markdown, /None found\./)
    runs.done()
    api.done()
  })

  it('fails instead of dropping a failure whose attempt could not be verified', async () => {
    const runs = mockRuns()
    const checks = nock('https://api.github.com')
      .post('/graphql')
      .reply(200, {
        data: {
          node: {
            runAttempt: 3,
            checkSuite: {
              checkRuns: {
                nodes: [{ databaseId: 1, name: 'http', detailsUrl: 'https://example.com/jobs/1' }],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      })
    const attempt = nock('https://api.github.com')
      .get('/repos/DataDog/dd-trace-js/actions/jobs/1').reply(200, {})

    await assert.rejects(import('./flakiness.mjs?missing-attempt'), {
      name: 'TypeError', message: 'Missing attempt for workflow job 1.',
    })

    runs.done()
    checks.done()
    attempt.done()
    assert.strictEqual(log.callCount, 0)
  })

  it('fails the report when GraphQL returns errors with partial data', async () => {
    const runs = mockRuns()
    const checks = nock('https://api.github.com')
      .post('/graphql')
      .reply(200, {
        data: { node: null },
        errors: [{ message: 'Unavailable check data' }],
      })

    await assert.rejects(import('./flakiness.mjs?partial-data'), /Unavailable check data/)

    runs.done()
    checks.done()
    assert.strictEqual(log.callCount, 0)
  })
})
