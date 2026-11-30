import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'
import nock from 'nock'
import sinon from 'sinon'

/**
 * @param {string} [workflow]
 * @param {string} [workflowFile]
 */
function mockRuns (workflow = 'APM Integrations', workflowFile = 'apm-integrations.yml') {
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
        workflow_runs: [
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

function mockTestOwnerRuns () {
  const runs = mockRuns('APM Capabilities', 'apm-capabilities.yml')
  const api = nock('https://api.github.com')
    .post('/graphql')
    .reply(200, {
      data: {
        node: {
          runAttempt: 3,
          checkSuite: {
            checkRuns: {
              nodes: [{ databaseId: 11 }, { databaseId: 12 }],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    })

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
  api.get(`${url}/jobs/31`).reply(200, {
    id: 31, run_id: 2, run_attempt: 3, name: 'tracing-windows (22)', conclusion: 'success',
  })
  api.get(`${url}/runs/2/artifacts`).query(true).reply(200, {
    total_count: 8,
    artifacts: [
      { id: 101, name: 'junit-tracing-windows-0-attempt-1-check-run-11' },
      { id: 102, name: 'junit-tracing-windows-0-attempt-1-check-run-11-retry' },
      { id: 103, name: 'junit-tracing-windows-1-attempt-1-check-run-12' },
      { id: 104, name: 'junit-tracing-windows-0-another-upload-attempt-1-check-run-11' },
      { id: 121, name: 'junit-tracing-windows-0-attempt-2-check-run-21' },
      { id: 122, name: 'junit-tracing-windows-1-attempt-2-check-run-22' },
      { id: 131, name: 'junit-tracing-windows-1-attempt-3-check-run-31' },
      { id: 141, name: 'junit-tracing-windows-0-attempt-4-check-run-41' },
    ],
  })

  const windows = String.raw`packages\dd-trace\test\ci-visibility\mocha-global-setup.spec.js`
  const posix = windows.replaceAll('\\', '/')
  const otherNode = `
    <testsuite file="${posix}">
      <properties><property name="node_version" value="22.0.0" /></properties>
      <testcase classname="setup" name="recovers &amp; exports" />
    </testsuite>`
  api.get(`${url}/artifacts/102/zip`).reply(200, junitZip(`
    <testsuite file="${windows}">
      <properties><property name="node_version" value="24.0.0" /></properties>
      <testcase classname="setup" name="recovers &amp; exports"><failure /></testcase>
      <testcase classname="setup" name="still fails"><error /></testcase>
      <testcase classname="setup" name="now skipped"><failure /></testcase>
      <testcase classname="setup" name="missing from retry"><failure /></testcase>
      <testcase classname="setup" name="ambiguous retry"><failure /></testcase>
    </testsuite>`, otherNode), { 'content-type': 'application/zip' })
  api.get(`${url}/artifacts/121/zip`).reply(200, junitZip(`
    <testsuites><testsuite>
      <properties><property name="node_version" value="24.0.0" /></properties>
      <testcase classname="setup" file="${posix}" name="recovers &amp; exports" />
      <testcase classname="setup" file="${posix}" name="still fails"><failure /></testcase>
      <testcase classname="setup" file="${posix}" name="now skipped"><skipped /></testcase>
      <testcase classname="another suite" file="${posix}" name="missing from retry" />
      <testcase classname="setup" file="${posix}" name="ambiguous retry" />
      <testcase classname="setup" file="${posix}" name="ambiguous retry"><failure /></testcase>
    </testsuite></testsuites>`, otherNode), { 'content-type': 'application/zip' })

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
      .reply(200, { total_count: 0, artifacts: [] })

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
  })

  it('attributes only recovered cases to test owners using the exact job and attempt', async () => {
    const { runs, api } = mockTestOwnerRuns()
    process.env.OCCURRENCES = '1'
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
      assert.match(markdown, /\* APM Capabilities\n {4}\* tracing-windows .*https:\/\/example\.com\/jobs\/12/)
      assert.doesNotMatch(markdown, /still fails|now skipped|missing from retry|ambiguous retry/)
      const slack = readFileSync('flakiness.txt', 'utf8')
      assert.match(slack, /@DataDog\/ci-app-libraries \(1 test\)/)
      assert.match(slack, /APM Capabilities \(1 jobs, 1 flakes\)/)
      assert.doesNotMatch(slack, /recovers &amp; exports/)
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
    assert.doesNotMatch(markdown, /@DataDog\/ci-app-libraries|recovers &amp; exports/)
    assert.match(markdown, /\* APM Capabilities\n {4}\* tracing-windows .*jobs\/11.*jobs\/12/)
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
