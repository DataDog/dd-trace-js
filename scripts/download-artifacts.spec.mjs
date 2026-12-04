import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, it } from 'mocha'
import sinon from 'sinon'

import { downloadArtifacts } from './download-artifacts.mjs'

describe('download-artifacts', () => {
  afterEach(() => {
    sinon.restore()
  })

  it('prefers stamped attempts and upload retries regardless of artifact ID', async () => {
    const artifacts = [
      { id: 1, name: 'coverage-unit' },
      { id: 2, name: 'coverage-unit-retry-1' },
      { id: 3, name: 'coverage-unit-retry-2' },
      { id: 4, name: 'junit-unit' },
      { id: 6, name: 'junit-unit-attempt-2-check-run-200-passed' },
      { id: 15, name: 'junit-unit-attempt-1-check-run-100-retry' },
      { id: 7, name: 'unrelated' },
      { id: 8, name: 'coverage-latest-retry-1' },
      { id: 9, name: 'coverage-latest' },
      { id: 25, name: 'junit-reupload-attempt-2-check-run-201-failed' },
      { id: 10, name: 'junit-reupload-attempt-2-check-run-201-failed-retry' },
      { id: 21, name: 'junit-legacy-retry-2' },
      { id: 20, name: 'junit-legacy' },
    ]
    const octokit = {
      paginate: sinon.stub().resolves(artifacts),
      rest: { actions: { listWorkflowRunArtifacts: sinon.stub() } },
    }
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: false, status: 500 })
    sinon.stub(console, 'error')

    const result = await downloadArtifacts(octokit, {
      owner: 'DataDog',
      repo: 'dd-trace-js',
      token: 'token',
      runs: [{ id: 42 }],
      retries: 0,
    })

    const expected = [3, 6, 9, 10, 21]
      .map(id => `https://api.github.com/repos/DataDog/dd-trace-js/actions/artifacts/${id}/zip`)
    assert.deepEqual(fetchStub.args.map(([url]) => url).sort(), expected.sort())
    assert.deepEqual(result, { downloaded: 0, failed: 5 })
  })

  it('downloads original artifacts when no retry exists', async () => {
    const artifacts = [
      { id: 1, name: 'coverage-unit' },
      { id: 2, name: 'junit-unit' },
      { id: 3, name: 'unrelated' },
    ]
    const octokit = {
      paginate: sinon.stub().resolves(artifacts),
      rest: { actions: { listWorkflowRunArtifacts: sinon.stub() } },
    }
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: false, status: 500 })
    sinon.stub(console, 'error')

    const result = await downloadArtifacts(octokit, {
      owner: 'DataDog',
      repo: 'dd-trace-js',
      token: 'token',
      runs: [{ id: 42 }],
      retries: 0,
    })

    assert.equal(fetchStub.calledWith('https://api.github.com/repos/DataDog/dd-trace-js/actions/artifacts/1/zip'), true)
    assert.equal(fetchStub.calledWith('https://api.github.com/repos/DataDog/dd-trace-js/actions/artifacts/2/zip'), true)
    assert.equal(fetchStub.calledWith('https://api.github.com/repos/DataDog/dd-trace-js/actions/artifacts/3/zip'), false)
    assert.deepEqual(result, { downloaded: 0, failed: 2 })
  })

  it('recovers when a transient download failure clears', async () => {
    const originalCwd = process.cwd()
    const tempDir = mkdtempSync(join(tmpdir(), 'dd-trace-artifact-test-'))
    writeFileSync(join(tempDir, 'lcov.info'), 'TN:\n')
    execFileSync('zip', ['-q', 'artifact.zip', 'lcov.info'], { cwd: tempDir })
    const zip = readFileSync(join(tempDir, 'artifact.zip'))
    const artifacts = [{ id: 10, name: 'coverage-unit' }]
    const octokit = {
      paginate: sinon.stub().resolves(artifacts),
      rest: { actions: { listWorkflowRunArtifacts: sinon.stub() } },
    }
    const fetchStub = sinon.stub(globalThis, 'fetch')
    fetchStub.onFirstCall().resolves(new Response(null, {
      status: 503,
      headers: { 'retry-after': '0' },
    }))
    fetchStub.onSecondCall().resolves(new Response(zip))
    const logStub = sinon.stub(console, 'log')

    try {
      process.chdir(tempDir)
      const result = await downloadArtifacts(octokit, {
        owner: 'DataDog',
        repo: 'dd-trace-js',
        token: 'token',
        runs: [{ id: 42 }],
        delayMs: 10_000,
      })

      assert.equal(fetchStub.callCount, 2)
      assert.deepEqual(result, { downloaded: 1, failed: 0 })
      assert.match(logStub.firstCall.firstArg, /\[retry 1\/4\] coverage-unit from run 42: HTTP 503/)
    } finally {
      process.chdir(originalCwd)
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('returns the exact failure after exhausting all attempts', async () => {
    const artifacts = [{ id: 10, name: 'coverage-unit' }]
    const octokit = {
      paginate: sinon.stub().resolves(artifacts),
      rest: { actions: { listWorkflowRunArtifacts: sinon.stub() } },
    }
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '0' }),
    })
    const errorStub = sinon.stub(console, 'error')

    const result = await downloadArtifacts(octokit, {
      owner: 'DataDog',
      repo: 'dd-trace-js',
      token: 'token',
      runs: [{ id: 42 }],
      delayMs: 0,
    })

    assert.equal(fetchStub.callCount, 5)
    assert.deepEqual(result, { downloaded: 0, failed: 1 })
    assert.equal(
      errorStub.calledWith(
        'Failed to download coverage-unit from run 42: HTTP 503'
      ),
      true
    )
  })
})
