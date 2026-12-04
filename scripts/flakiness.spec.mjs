import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

import { afterEach, beforeEach, describe, it } from 'mocha'
import nock from 'nock'
import sinon from 'sinon'

/** @param {{ id: number, node_id: string, run_attempt: number }[]} [reruns] */
function mockRuns (reruns = [{ id: 2, node_id: 'rerun', run_attempt: 3 }]) {
  const workflow = 'APM Integrations'
  return nock('https://api.github.com')
    .get(/\/actions\/workflows\/[^/]+\/runs/)
    .query(true)
    .times(11)
    .reply(200, uri => {
      const url = new URL(uri, 'https://api.github.com')
      assert.strictEqual(url.searchParams.get('created'), '2026-11-09..2026-11-09')
      assert.strictEqual(url.searchParams.get('status'), 'success')
      if (!url.pathname.includes('apm-integrations.yml')) return { workflow_runs: [] }
      return {
        workflow_runs: [
          { id: 1, node_id: 'first', name: workflow, run_attempt: 1 },
          ...reruns.map(run => ({ ...run, name: workflow })),
        ],
      }
    })
}

const testFile = 'packages/dd-trace/test/ci-visibility/mocha-global-setup.spec.js'

/**
 * @param {number} jobId
 * @param {Partial<import('./test-recovery-evidence.mjs').RecoveredTest>} fields
 */
function recoveredTest (jobId, fields = {}) {
  return {
    jobId, retryJobId: jobId + 100, attempt: 1, file: testFile, suite: 'setup', name: 'recovers & exports', ...fields,
  }
}

/**
 * @param {number} runId
 * @param {number} attempt
 * @param {import('./test-recovery-evidence.mjs').RecoveredTest[]} recoveries
 */
function recoveryCheck (runId, attempt, recoveries) {
  const encoded = deflateRawSync(JSON.stringify({ runId, attempt, recoveries })).toString('base64url')
  return { annotations: { nodes: [{ message: `dd-trace-recoveries-v1:1/1:${encoded}` }] } }
}

/**
 * @param {Array<{ databaseId: number, name?: string }>} nodes
 * @param {Array<ReturnType<typeof recoveryCheck>>} evidence
 */
function checkData (nodes, evidence) {
  return {
    node: {
      runAttempt: 4,
      checkSuite: {
        checkRuns: { nodes, pageInfo: { hasNextPage: false } },
        recoveryChecks: { nodes: evidence },
      },
    },
  }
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

  it('attributes only verified recoveries with the baseline GitHub request trace', async () => {
    const runs = mockRuns()
    const api = nock('https://api.github.com')
      .post('/graphql', ({ query, variables }) => {
        assert.match(query, /checkName: \$recoveryCheckName, checkType: ALL, conclusions: \[SUCCESS\]/)
        assert.strictEqual(variables.includeRecoveries, true)
        assert.strictEqual(variables.recoveryCheckName, 'APM Integrations / Test recoveries / Record')
        return true
      })
      .reply(200, {
        data: checkData(
          [
            { databaseId: 11 }, { databaseId: 12 },
            { databaseId: 13, name: 'APM Integrations / Test recoveries / Record' },
          ],
          [
            recoveryCheck(2, 2, [
              recoveredTest(11),
              recoveredTest(11, { name: 'wrong failed attempt', attempt: 2 }),
              recoveredTest(11, { name: 'retry failed after upload', retryJobId: 12 }),
              recoveredTest(99, { name: 'unknown failed job' }),
            ]),
            recoveryCheck(2, 3, [recoveredTest(11)]),
            recoveryCheck(2, 4, [recoveredTest(11, { name: 'newer than run snapshot' })]),
            recoveryCheck(3, 2, [recoveredTest(11, { name: 'from another run' })]),
          ]
        ),
      })
      .get('/repos/DataDog/dd-trace-js/actions/jobs/11')
      .reply(200, { run_attempt: 1, name: 'tracing-windows (24)', html_url: 'https://example.com/jobs/11' })
      .get('/repos/DataDog/dd-trace-js/actions/jobs/12')
      .reply(200, { run_attempt: 3, name: 'allowed failure', html_url: 'https://example.com/jobs/12' })
    const listArtifacts = sinon.fake.returns({ total_count: 0, artifacts: [] })
    api.get('/repos/DataDog/dd-trace-js/actions/runs/2/artifacts').query(true).optionally().reply(200, listArtifacts)
    process.env.OCCURRENCES = '1'
    process.env.MERGE = 'false'

    const cwd = process.cwd()
    const directory = mkdtempSync(join(tmpdir(), 'dd-trace-flakiness-'))
    try {
      process.chdir(directory)
      process.env.CI = 'true'
      await import('./flakiness.mjs?baseline-request-trace')

      const slack = readFileSync('flakiness.txt', 'utf8')
      assert.match(slack, /@DataDog\/ci-app-libraries \(1 test\)/)
      assert.match(slack, /APM Integrations \(1 jobs, 1 flakes\)/)
    } finally {
      process.chdir(cwd)
      rmSync(directory, { recursive: true, force: true })
    }

    assert.strictEqual(listArtifacts.callCount, 0)
    const markdown = log.firstCall.firstArg
    assert.match(markdown, /@DataDog\/ci-app-libraries/)
    assert.match(markdown, /recovers &amp; exports \(\[1\]\(https:\/\/example\.com\/jobs\/11\)\)/)
    assert.match(markdown, /tracing-windows \(24\) .*jobs\/11/)
    assert.doesNotMatch(markdown, /wrong failed attempt|retry failed|unknown failed|newer than|another run|jobs\/12/)
    runs.done()
    api.done()
  })

  for (const secondRecovery of [true, false]) {
    it(`keeps recurring jobs when recoveries ${secondRecovery ? 'meet' : 'miss'} the threshold`, async () => {
      const runs = mockRuns([
        { id: 2, node_id: 'rerun-2', run_attempt: 2 },
        { id: 3, node_id: 'rerun-3', run_attempt: 2 },
      ])
      const api = nock('https://api.github.com')
      for (const runId of [2, 3]) {
        const jobId = runId * 10
        const evidence = runId === 2 || secondRecovery ? [recoveryCheck(runId, 2, [recoveredTest(jobId)])] : []
        api.post('/graphql', ({ variables }) => variables.id === `rerun-${runId}`)
          .reply(200, { data: checkData([{ databaseId: jobId }], evidence) })
          .get(`/repos/DataDog/dd-trace-js/actions/jobs/${jobId}`)
          .reply(200, { run_attempt: 1, name: `tracing-windows (${jobId})`, html_url: `https://example.com/jobs/${jobId}` })
      }

      await import(`./flakiness.mjs?test-threshold-${secondRecovery}`)

      const markdown = log.firstCall.firstArg
      assert.match(markdown, /tracing-windows .*jobs\/20/)
      assert.match(markdown, /tracing-windows .*jobs\/30/)
      if (secondRecovery) {
        assert.match(markdown, /recovers &amp; exports .*jobs\/20.*jobs\/30/)
      } else {
        assert.doesNotMatch(markdown, /@DataDog\/ci-app-libraries/)
      }
      runs.done()
      api.done()
    })
  }

  for (const partialResponse of [true, false]) {
    it(`keeps job reporting with ${partialResponse ? 'an unavailable' : 'an incomplete'} recovery field`, async () => {
      const runs = mockRuns()
      const incomplete = { annotations: { nodes: [{ message: 'dd-trace-recoveries-v1:1/2:YQ' }] } }
      const data = checkData([{ databaseId: 11 }], [incomplete])
      const errors = partialResponse
        ? [{ message: 'Annotations unavailable', path: ['node', 'checkSuite', 'recoveryChecks', 'nodes', 0] }]
        : undefined
      const api = nock('https://api.github.com')
        .post('/graphql').reply(200, { data, errors })
        .get('/repos/DataDog/dd-trace-js/actions/jobs/11')
        .reply(200, { run_attempt: 1, name: 'tracing-windows', html_url: 'https://example.com/jobs/11' })
      process.env.OCCURRENCES = '1'

      await import(`./flakiness.mjs?missing-evidence-${partialResponse}`)

      const markdown = log.firstCall.firstArg
      assert.match(markdown, /tracing-windows .*jobs\/11/)
      assert.doesNotMatch(markdown, /Flaky tests with|@DataDog\/ci-app-libraries/)
      runs.done()
      api.done()
    })
  }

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
        assert.strictEqual(variables.includeRecoveries, !secondPage)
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

    await import('./flakiness.mjs?success')

    runs.done()
    checks.done()
    attempts.done()
    assert.strictEqual(requests.length, 2)
    assert.ok(requests[0].includes('detailsUrl @skip(if: $failedOnly)'))
    const markdown = log.firstCall.args[0]
    assert.match(markdown, /\* APM Integrations\n {4}\* http /)
    assert.match(markdown, /\[01\]\(https:\/\/example.com\/jobs\/1\)/)
    assert.match(markdown, /\[02\]\(https:\/\/example.com\/jobs\/2\)/)
    assert.doesNotMatch(markdown, /allowed failure|later failure|example.com\/jobs\/[34]/)
    assert.match(markdown, /\* Total runs: 2\n\* Flaky runs: 1\n\* Workflow success rate: 50%/)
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
