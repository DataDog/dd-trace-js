import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, it } from 'mocha'
import nock from 'nock'
import sinon from 'sinon'

function mockRuns (includeSecondWorkflow = false) {
  const workflow = 'APM Integrations'
  return nock('https://api.github.com')
    .get(/\/actions\/workflows\/[^/]+\/runs/)
    .query(true)
    .times(11)
    .reply(200, uri => {
      const url = new URL(uri, 'https://api.github.com')
      assert.strictEqual(url.searchParams.get('created'), '2026-11-09..2026-11-09')
      assert.strictEqual(url.searchParams.get('status'), 'success')
      if (includeSecondWorkflow && url.pathname.includes('apm-capabilities.yml')) {
        return { workflow_runs: [{ id: 3, node_id: 'other-workflow', name: 'APM Capabilities', run_attempt: 2 }] }
      }
      if (!url.pathname.includes('apm-integrations.yml')) return { workflow_runs: [] }
      return {
        workflow_runs: [
          { id: 1, node_id: 'first', name: workflow, run_attempt: 1 },
          { id: 2, node_id: 'rerun', name: workflow, run_attempt: 3 },
        ],
      }
    })
}

describe('flakiness report', () => {
  let log
  const spec = 'integration-tests/ci-visibility/mocha-plugin-tests/suite-level-fail-test.js'
  const hook = 'integration-tests/ci-visibility/mocha-plugin-tests/suite-level-fail-after-each.js'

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

  it('records failed tests and hooks from the serial reporter', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dd-failed-spec-'))
    try {
      const mocha = spawnSync(process.execPath, [
        resolve('node_modules/mocha/bin/mocha.js'), '--no-config', '--no-package',
        '--reporter', resolve('scripts/junit-reporter.js'), resolve(spec), resolve(hook),
      ], { cwd: directory, env: { ...process.env, GITHUB_ACTIONS: 'true' }, encoding: 'utf8' })
      assert.strictEqual(mocha.status, 2, mocha.stderr)
      const records = mocha.stdout.split(/\r?\n/).filter(Boolean)
      assert.deepStrictEqual(records, [spec, hook].map(file => `Failed test file: "${file}"`))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('preserves historical failures when another attempt starts during collection', async () => {
    const runs = mockRuns(true)
    const requests = []
    const checks = nock('https://api.github.com')
      .post('/graphql', body => body.variables.id === 'rerun')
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
    const oneFailure = { nodes: [{ databaseId: 5 }], pageInfo: { hasNextPage: false } }
    checks.post('/graphql', body => body.variables.id === 'other-workflow').reply(200, {
      data: { node: { runAttempt: 2, checkSuite: { checkRuns: oneFailure } } },
    })
    const attempts = nock('https://api.github.com')
    attempts.get('/repos/DataDog/dd-trace-js/actions/jobs/5').reply(200, {
      id: 5, name: 'one-off job', run_attempt: 1, html_url: 'https://example.com/jobs/5',
    })
    const belowThreshold = sinon.fake()
    attempts.get('/repos/DataDog/dd-trace-js/actions/jobs/5/logs').optionally().reply(200, belowThreshold)
    const jobs = ['http (24)', 'http (26)', 'allowed failure', 'later failure']
    for (const [index, name] of jobs.entries()) {
      const id = index + 1
      attempts.get(`/repos/DataDog/dd-trace-js/actions/jobs/${id}`).reply(200, {
        id,
        run_attempt: id,
        workflow_name: id === 1 ? null : 'APM Integrations',
        name,
        html_url: `https://example.com/jobs/${id}`,
      })
    }

    const directory = mkdtempSync(join(tmpdir(), 'dd-failed-spec-'))
    const cwd = process.cwd()
    const windows = 'packages/dd-trace/test/ci-visibility/requests/fs-cache.spec.js'
    const other = 'packages/dd-trace/test/profiling/profilers/wall.spec.js'
    let slack
    try {
      const lines = [
        '- ignored.spec.js (exit=1 signal=null)',
        '=== Failed files ===',
        `- ${windows.replaceAll('/', '\\')} (exit=1 signal=null)`,
        `- ${other} (exit=null signal=SIGKILL)`,
        'Legend: [n] = global failure index across all files; n) = local failure index within a file.',
        '- ignored.spec.js (exit=1 signal=null)',
        'Failed test file: "incomplete',
        'Failed test file: "new-component/test/unowned.spec.js"',
        'Failed test file: "packages/dd-trace/test/storage-channels.spec.js"',
        `Failed test file: "${other}"`, `Failed test file: "${other}"`,
      ].map(line => `2026-11-09T12:00:00.0000000Z ${line}`)
      attempts.get('/repos/DataDog/dd-trace-js/actions/jobs/1/logs').reply(200, lines.join('\r\n'))
      attempts.get('/repos/DataDog/dd-trace-js/actions/jobs/2/logs').reply(410)
      process.chdir(directory)
      process.env.CI = 'true'
      await import('./flakiness.mjs?success')
      slack = readFileSync('flakiness.txt', 'utf8')
    } finally {
      process.chdir(cwd)
      rmSync(directory, { recursive: true, force: true })
    }

    runs.done()
    checks.done()
    attempts.done()
    assert.strictEqual(requests.length, 2)
    assert.ok(requests[0].includes('name @skip(if: $failedOnly)'))
    assert.ok(requests[0].includes('detailsUrl @skip(if: $failedOnly)'))
    const markdown = log.firstCall.args[0]
    assert.ok(markdown.includes(`@DataDog/ci-app-libraries — \` ${windows} \` ([01](https://example.com/jobs/1))`))
    assert.doesNotMatch(markdown, /ignored\.spec\.js/)
    assert.ok(markdown.includes(`@DataDog/profiling-js — \` ${other} \` ([01](https://example.com/jobs/1))`))
    assert.match(markdown, /Unknown test owner \(\[02\]\(https:\/\/example.com\/jobs\/2\)\)/)
    assert.ok(markdown.includes('Unknown test owner — ` new-component/test/unowned.spec.js `'))
    assert.ok(markdown.includes(
      '@DataDog/profiling-js, @DataDog/apm-sdk-capabilities — ` packages/dd-trace/test/storage-channels.spec.js `'
    ))
    assert.match(slack, /@DataDog\/ci-app-libraries \(1 job, <https:\/\/example.com\/jobs\/1\|example>\)/)
    assert.match(slack, /@DataDog\/profiling-js \(1 job, <https:\/\/example.com\/jobs\/1\|example>\)/)
    assert.match(slack, /@DataDog\/apm-sdk-capabilities \(1 job, <https:\/\/example.com\/jobs\/1\|example>\)/)
    assert.match(slack, /Unknown test owner \(2 jobs, <https:\/\/example.com\/jobs\/2\|example>\)/)
    assert.match(markdown, /\* APM Integrations\n {4}\* http /)
    assert.match(markdown, /\[01\]\(https:\/\/example.com\/jobs\/1\)/)
    assert.match(markdown, /\[02\]\(https:\/\/example.com\/jobs\/2\)/)
    assert.doesNotMatch(markdown, /one-off job|allowed failure|later failure|example.com\/jobs\/[345]/)
    assert.strictEqual(belowThreshold.callCount, 0)
    assert.match(markdown, /\* Total runs: 3\n\* Flaky runs: 2\n\* Workflow success rate: 33.3%/)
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
