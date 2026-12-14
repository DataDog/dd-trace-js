'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach, before, after } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire').noPreserveCache()
const nock = require('nock')

const { assertObjectContains } = require('../../../../../../integration-tests/helpers')
require('../../../../../dd-trace/test/setup/core')
const { validateGitRepositoryUrl, validateGitCommitSha } = require('../../../../src/plugins/util/user-provided-git')

describe('git_metadata', () => {
  let gitMetadata
  // Used only by the retry test, which must exercise request.js retry logic end-to-end.
  let gitMetadataWithFastRequest
  let requestStub

  const latestCommits = ['87ce64f636853fbebc05edfcefe9cccc28a7968b', 'cc424c261da5e261b76d982d5d361a023556e2aa']
  // same character range but invalid length
  const badLatestCommits = [
    '87ce64f636853fbebc05edfcefe9cccc28a7968b8b',
    'cc424c261da5e261b76d982d5d361a023556e2aacc424c261da5e261b76d982d5d361a023556e2aa',
  ]

  const temporaryPackFile = `${os.tmpdir()}/1111-87ce64f636853fbebc05edfcefe9cccc28a7968b.pack`
  const temporaryIdxFile = `${os.tmpdir()}/1111-87ce64f636853fbebc05edfcefe9cccc28a7968b.idx`
  const secondTemporaryPackFile = `${os.tmpdir()}/1111-cc424c261da5e261b76d982d5d361a023556e2aa.pack`
  const secondTemporaryIdxFile = `${os.tmpdir()}/1111-cc424c261da5e261b76d982d5d361a023556e2aa.idx`

  let getLatestCommitsStub
  let hasGitRepositoryStub
  let getRepositoryUrlStub
  let getCommitsRevListStub
  let generatePackFilesForCommitsStub
  let isShallowRepositoryStub
  let unshallowRepositoryStub
  let fetchHeadCommitShaStub
  let fakeConfig

  before(() => {
    // The retry test uses nock; disableNetConnect ensures escaped requests fail
    // immediately rather than hanging for the 15 s request timeout.
    nock.disableNetConnect()
  })

  after(() => {
    nock.enableNetConnect()
  })

  beforeEach(() => {
    fs.writeFileSync(temporaryPackFile, '')
    fs.writeFileSync(temporaryIdxFile, '')
    fs.writeFileSync(secondTemporaryPackFile, '')
    fs.writeFileSync(secondTemporaryIdxFile, '')

    getLatestCommitsStub = sinon.stub().returns(latestCommits)
    hasGitRepositoryStub = sinon.stub().returns(true)
    getCommitsRevListStub = sinon.stub().returns(latestCommits)
    getRepositoryUrlStub = sinon.stub().returns('git@github.com:DataDog/dd-trace-js.git')
    isShallowRepositoryStub = sinon.stub().returns(false)
    unshallowRepositoryStub = sinon.stub()
    fetchHeadCommitShaStub = sinon.stub()

    generatePackFilesForCommitsStub = sinon.stub().returns([temporaryPackFile])

    fakeConfig = { DD_API_KEY: 'api-key', testOptimization: { DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: true } }

    // Most tests inject requestStub directly so they never touch nock or the
    // real HTTP stack. This avoids the Windows CI hang caused by nock's
    // process.nextTick-based connectSocket() being skipped when the request is
    // considered destroyed before the tick fires, leaving done() uncalled.
    requestStub = sinon.stub()

    const gitStubs = {
      getLatestCommits: getLatestCommitsStub,
      hasGitRepository: hasGitRepositoryStub,
      getRepositoryUrl: getRepositoryUrlStub,
      generatePackFilesForCommits: generatePackFilesForCommitsStub,
      getCommitsRevList: getCommitsRevListStub,
      isShallowRepository: isShallowRepositoryStub,
      unshallowRepository: unshallowRepositoryStub,
      fetchHeadCommitSha: fetchHeadCommitShaStub,
    }

    gitMetadata = proxyquire('../../../../src/ci-visibility/exporters/git/git_metadata', {
      '../../../plugins/util/git': gitStubs,
      '../../../config': () => fakeConfig,
      '../../../exporters/common/request': requestStub,
    })

    // gitMetadataWithFastRequest keeps the real request.js (including retry
    // logic) wired through nock for the one test that validates retry behaviour.
    const fastRequest = proxyquire('../../../../src/exporters/common/request', {
      './retry': {
        ...require('../../../../src/exporters/common/retry'),
        getRetryDelay: () => 0,
      },
    })

    gitMetadataWithFastRequest = proxyquire('../../../../src/ci-visibility/exporters/git/git_metadata', {
      '../../../plugins/util/git': gitStubs,
      '../../../config': () => fakeConfig,
      '../../../exporters/common/request': fastRequest,
    })
  })

  afterEach(() => {
    fs.rmSync(temporaryPackFile, { force: true })
    fs.rmSync(temporaryIdxFile, { force: true })
    fs.rmSync(secondTemporaryPackFile, { force: true })
    fs.rmSync(secondTemporaryIdxFile, { force: true })
    nock.cleanAll()
  })

  it('does not unshallow if every commit is already in backend', (done) => {
    requestStub.callsArgWith(2, null,
      JSON.stringify({ data: latestCommits.map((sha) => ({ id: sha, type: 'commit' })) }),
      200)

    isShallowRepositoryStub.returns(true)
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      sinon.assert.notCalled(unshallowRepositoryStub)
      assert.strictEqual(err, null)
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('sends commit and packfile uploads past HTTP mocks installed by test code', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      sinon.assert.calledTwice(requestStub)
      assert.strictEqual(requestStub.firstCall.args[1].bypassInterceptors, true)
      assert.strictEqual(requestStub.secondCall.args[1].bypassInterceptors, true)
      done()
    })
  })

  it('should unshallow if the repo is shallow and not every commit is in the backend', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(2).callsArgWith(2, null, '', 204)

    isShallowRepositoryStub.returns(true)
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      sinon.assert.called(unshallowRepositoryStub)
      assert.strictEqual(err, null)
      sinon.assert.calledThrice(requestStub)
      done()
    })
  })

  for (const recovery of ['available', 'unavailable', 'disabled']) {
    it(`deepens an already-present selected boundary commit: ${recovery}`, (done) => {
      const selected = 'a'.repeat(40)
      const parent = 'c'.repeat(40)
      const expected = recovery === 'available' ? [selected, parent] : [selected]
      getLatestCommitsStub.returns([selected])
      getCommitsRevListStub.callsFake((known, commits) => commits)
      isShallowRepositoryStub.returns(true)
      fakeConfig.testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED = recovery !== 'disabled'
      unshallowRepositoryStub.callsFake((parentOnly, sha) => {
        if (recovery === 'available' && sha === selected) getLatestCommitsStub.returns(expected)
      })
      requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
      if (recovery === 'disabled') {
        requestStub.onCall(1).callsArgWith(2, null, '', 204)
      } else {
        requestStub.onCall(1).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
        requestStub.onCall(2).callsArgWith(2, null, '', 204)
      }

      gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
        assert.strictEqual(err, null)
        const searchCallIndex = recovery === 'disabled' ? 0 : 1
        assert.deepStrictEqual(
          JSON.parse(requestStub.getCall(searchCallIndex).args[0]).data.map(({ id }) => id),
          expected
        )
        sinon.assert.calledOnceWithExactly(generatePackFilesForCommitsStub, expected, process.cwd())
        if (recovery === 'disabled') {
          sinon.assert.notCalled(unshallowRepositoryStub)
          sinon.assert.notCalled(isShallowRepositoryStub)
          sinon.assert.calledOnce(getLatestCommitsStub)
          sinon.assert.calledTwice(requestStub)
        } else {
          sinon.assert.calledOnceWithExactly(unshallowRepositoryStub, false, selected, process.cwd())
          sinon.assert.calledThrice(requestStub)
        }
        done()
      }, selected)
    })
  }

  it('should not unshallow or re-query commits if unshallow is disabled', (done) => {
    fakeConfig.testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED = false
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)

    isShallowRepositoryStub.returns(true)
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      sinon.assert.notCalled(unshallowRepositoryStub)
      sinon.assert.notCalled(isShallowRepositoryStub)
      sinon.assert.calledOnce(getLatestCommitsStub)
      assert.strictEqual(err, null)
      sinon.assert.calledTwice(requestStub)
      assert.match(requestStub.getCall(0).args[1].path, /\/api\/v2\/git\/repository\/search_commits/)
      assert.match(requestStub.getCall(1).args[1].path, /\/api\/v2\/git\/repository\/packfile/)
      done()
    })
  })

  it('cleans up generated pack and idx files after successful upload', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)
    requestStub.onCall(2).callsArgWith(2, null, '', 204)
    generatePackFilesForCommitsStub.returns([temporaryPackFile, secondTemporaryPackFile])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      assert.strictEqual(fs.existsSync(temporaryPackFile), false)
      assert.strictEqual(fs.existsSync(temporaryIdxFile), false)
      assert.strictEqual(fs.existsSync(secondTemporaryPackFile), false)
      assert.strictEqual(fs.existsSync(secondTemporaryIdxFile), false)
      done()
    })
  })

  it('cleans up all generated pack and idx files even when an upload fails', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, Object.assign(new Error('502 Bad Gateway'), { status: 502 }), null, 502)
    generatePackFilesForCommitsStub.returns([temporaryPackFile, secondTemporaryPackFile])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Could not upload packfiles: status code 502/)
      assert.strictEqual(fs.existsSync(temporaryPackFile), false)
      assert.strictEqual(fs.existsSync(temporaryIdxFile), false)
      assert.strictEqual(fs.existsSync(secondTemporaryPackFile), false)
      assert.strictEqual(fs.existsSync(secondTemporaryIdxFile), false)
      done()
    })
  })

  it('keeps concurrent packfile uploads isolated so one failure cannot delete another run\'s packs', async () => {
    const isolatedTmpDir = fs.mkdtempSync(`${os.tmpdir()}/dd-git-pack-concurrent-`)
    const packCallbacks = []
    const concurrentRequestStub = sinon.stub().callsFake((_payload, options, callback) => {
      if (options.path.endsWith('/search_commits')) {
        callback(null, JSON.stringify({ data: [] }), 200)
        return
      }
      packCallbacks.push(callback)
    })

    const randomStub = sinon.stub(Math, 'random').returns(0.5)
    const tmpdirStub = sinon.stub(os, 'tmpdir').returns(isolatedTmpDir)

    try {
      const gitUtil = proxyquire('../../../../src/plugins/util/git', {
        'node:child_process': {
          execFileSync: (_cmd, args) => {
            const targetPath = args[args.length - 1]
            for (const sha of latestCommits) {
              fs.writeFileSync(`${targetPath}-${sha}.pack`, `pack-${sha}`)
              fs.writeFileSync(`${targetPath}-${sha}.idx`, `idx-${sha}`)
            }
            return Buffer.from(`${latestCommits.join('\n')}\n`)
          },
        },
      })

      const concurrentGitMetadata = proxyquire('../../../../src/ci-visibility/exporters/git/git_metadata', {
        '../../../config': () => fakeConfig,
        '../../../exporters/common/request': concurrentRequestStub,
        '../../../plugins/util/git': {
          getLatestCommits: getLatestCommitsStub,
          getRepositoryUrl: getRepositoryUrlStub,
          getCommitsRevList: getCommitsRevListStub,
          generatePackFilesForCommits: gitUtil.generatePackFilesForCommits,
          isShallowRepository: isShallowRepositoryStub,
          unshallowRepository: unshallowRepositoryStub,
          fetchHeadCommitSha: fetchHeadCommitShaStub,
          isGitAvailable: () => true,
        },
      })

      const runA = new Promise(resolve => {
        concurrentGitMetadata.sendGitMetadata(
          new URL('https://api.test.com'), { isEvpProxy: false }, '', resolve
        )
      })
      const runB = new Promise(resolve => {
        concurrentGitMetadata.sendGitMetadata(
          new URL('https://api.test.com'), { isEvpProxy: false }, '', resolve
        )
      })

      assert.strictEqual(packCallbacks.length, 2)
      // Fail run A's first pack upload, triggering cleanup of run A's packfiles while run B is in flight.
      packCallbacks[0](Object.assign(new Error('502 Bad Gateway'), { status: 502 }), null, 502)
      const errA = await runA
      assert.match(errA.message, /Could not upload packfiles: status code 502/)

      // Complete run B's first and second pack uploads; run B's files must still exist until B finishes.
      packCallbacks[1](null, '', 204)
      assert.strictEqual(packCallbacks.length, 3)
      packCallbacks[2](null, '', 204)

      const errB = await runB
      assert.strictEqual(errB, null)
      assert.deepStrictEqual(fs.readdirSync(isolatedTmpDir), [])
    } finally {
      randomStub.restore()
      tmpdirStub.restore()
      fs.rmSync(isolatedTmpDir, { recursive: true, force: true })
    }
  })

  it('should request to /api/v2/git/repository/search_commits and /api/v2/git/repository/packfile', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      sinon.assert.calledTwice(requestStub)
      assert.match(requestStub.getCall(0).args[1].path, /\/api\/v2\/git\/repository\/search_commits/)
      assert.match(requestStub.getCall(1).args[1].path, /\/api\/v2\/git\/repository\/packfile/)
      done()
    })
  })

  it('reports unavailable history when the local checkout cannot be read', (done) => {
    getLatestCommitsStub.returns([])
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false },
      'https://example.com/provider.git', (err) => {
        assert.strictEqual(err?.code, 'ERR_GIT_COMMIT_UNAVAILABLE')
        sinon.assert.notCalled(requestStub)
        sinon.assert.notCalled(generatePackFilesForCommitsStub)
        done()
      }, 'a'.repeat(40))
  })

  for (const shallow of [true, false]) {
    const checkout = shallow ? 'shallow' : 'non-shallow'
    for (const recovery of ['available', 'unavailable', 'disabled']) {
      it(`recovers a missing selected commit in a ${checkout} checkout: ${recovery}`, (done) => {
        const selected = 'a'.repeat(40)
        getLatestCommitsStub.returns([])
        if (recovery === 'available') getLatestCommitsStub.onCall(1).returns([selected])
        isShallowRepositoryStub.returns(shallow)
        fakeConfig.testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED = recovery !== 'disabled'
        getCommitsRevListStub.returns([selected])
        requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
        requestStub.onCall(1).callsArgWith(2, null, '', 204)

        gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
          if (recovery === 'available') {
            assert.strictEqual(err, null)
            sinon.assert.calledOnceWithExactly(generatePackFilesForCommitsStub, [selected], process.cwd())
          } else {
            assert.strictEqual(err.code, 'ERR_GIT_COMMIT_UNAVAILABLE')
            sinon.assert.notCalled(requestStub)
            sinon.assert.notCalled(generatePackFilesForCommitsStub)
          }
          assert.strictEqual(unshallowRepositoryStub.callCount, recovery !== 'disabled' && shallow ? 1 : 0)
          assert.strictEqual(fetchHeadCommitShaStub.callCount, recovery !== 'disabled' && !shallow ? 1 : 0)
          if (recovery !== 'disabled') {
            if (shallow) sinon.assert.calledWithExactly(unshallowRepositoryStub, false, selected, process.cwd())
            else sinon.assert.calledWithExactly(fetchHeadCommitShaStub, selected, false, process.cwd())
          }
          assert.strictEqual(getLatestCommitsStub.callCount, recovery === 'disabled' ? 1 : 2)
          done()
        }, selected)
      })
    }
  }

  it('does not upload a different history when the selected commit is unavailable', (done) => {
    getLatestCommitsStub.returns([])
    const selected = 'a'.repeat(40)
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Selected Git commit is unavailable/)
      assert.strictEqual(err.code, 'ERR_GIT_COMMIT_UNAVAILABLE')
      sinon.assert.calledTwice(getLatestCommitsStub)
      sinon.assert.calledOnceWithExactly(fetchHeadCommitShaStub, selected, false, process.cwd())
      sinon.assert.notCalled(requestStub)
      sinon.assert.notCalled(generatePackFilesForCommitsStub)
      done()
    }, selected)
  })

  it('rejects a local filesystem remote instead of sending an inconsistent repository identity', (done) => {
    getRepositoryUrlStub.returns('/local/repository')
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.ok(err)
      sinon.assert.notCalled(requestStub)
      done()
    })
  })

  it('labels packfiles with the selected event and request commit identity', (done) => {
    const selected = 'a'.repeat(40)
    getLatestCommitsStub.returns([selected, ...latestCommits])
    getCommitsRevListStub.returns([selected, ...latestCommits])
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsFake(async (form, options, callback) => {
      const chunks = []
      for await (const chunk of form) chunks.push(chunk)
      assert.match(Buffer.concat(chunks).toString(), new RegExp(`"id":"${selected}"`))
      callback(null, '', 204)
    })
    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      sinon.assert.calledTwice(requestStub)
      sinon.assert.calledOnceWithExactly(getLatestCommitsStub, selected, process.cwd())
      const searched = JSON.parse(requestStub.getCall(0).args[0]).data.map(({ id }) => id)
      assert.ok(searched.includes(selected))
      assert.ok(getCommitsRevListStub.getCall(0).args[1].includes(selected))
      done()
    }, selected)
  })

  it('should not request to /api/v2/git/repository/packfile if the backend has the commit info', (done) => {
    requestStub.callsArgWith(2, null,
      JSON.stringify({ data: latestCommits.map((sha) => ({ id: sha, type: 'commit' })) }),
      200)

    getCommitsRevListStub.returns([])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should fail and not continue if first query results in anything other than 200', (done) => {
    const requestErr = Object.assign(
      new Error(
        'Error from https://api.test.com/api/v2/git/repository/search_commits: ' +
        '404 Not Found. Response from the endpoint: "Not found SHA"'
      ),
      { status: 404 }
    )
    requestStub.callsArgWith(2, requestErr, null, 404)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assertObjectContains(err.message,
        'Error fetching commits to exclude: Error from https://api.test.com/' +
        'api/v2/git/repository/search_commits: 404 Not Found. ' +
        'Response from the endpoint: "Not found SHA"')
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should fail and not continue if the response are not correct commits', (done) => {
    requestStub.callsArgWith(2, null, JSON.stringify({ data: ['; rm -rf ;'] }), 200)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assertObjectContains(err.message, "Can't parse commits to exclude response: Invalid commit type response")
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should fail and not continue if the response are badly formatted commits', (done) => {
    requestStub.callsArgWith(2, null,
      JSON.stringify({ data: badLatestCommits.map((sha) => ({ id: sha, type: 'commit' })) }),
      200)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assertObjectContains(err.message, "Can't parse commits to exclude response: Invalid commit format")
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should fail if the packfile request returns anything other than 204', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, Object.assign(new Error('502 Bad Gateway'), { status: 502 }), null, 502)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Could not upload packfiles: status code 502/)
      sinon.assert.calledTwice(requestStub)
      done()
    })
  })

  for (const enabled of [false, true]) {
    it(`retries local object enumeration only when Git recovery is enabled (${enabled})`, (done) => {
      fakeConfig.testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED = enabled
      getCommitsRevListStub.onFirstCall().returns(null)
      getCommitsRevListStub.onSecondCall().returns(latestCommits)
      requestStub.onFirstCall().callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
      requestStub.onSecondCall().callsArgWith(2, null, '', 204)

      gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', err => {
        if (enabled) {
          assert.strictEqual(err, null)
          sinon.assert.calledTwice(getCommitsRevListStub)
          assert.strictEqual(getCommitsRevListStub.getCall(1).args[2], true)
          sinon.assert.calledTwice(requestStub)
        } else {
          assert.match(err.message, /git rev-list failed/)
          sinon.assert.calledOnce(getCommitsRevListStub)
          sinon.assert.calledOnce(requestStub)
        }
        assert.strictEqual(getCommitsRevListStub.getCall(0).args[2], false)
        done()
      })
    })
  }

  it('should fail if the getCommitsRevList fails because the repository is too big', (done) => {
    // returning null means that the git rev-list failed
    getCommitsRevListStub.returns(null)
    requestStub.callsArgWith(2, null, JSON.stringify({ data: [] }), 200)

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /git rev-list failed/)
      sinon.assert.calledTwice(getCommitsRevListStub)
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should fire a request per packfile', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)
    requestStub.onCall(2).callsArgWith(2, null, '', 204)
    requestStub.onCall(3).callsArgWith(2, null, '', 204)
    requestStub.onCall(4).callsArgWith(2, null, '', 204)

    generatePackFilesForCommitsStub.returns([
      temporaryPackFile,
      secondTemporaryPackFile,
      temporaryPackFile,
      secondTemporaryPackFile,
    ])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      sinon.assert.callCount(requestStub, 5)
      done()
    })
  })

  describe('validateGitRepositoryUrl', () => {
    it('should return false if Git repository URL is invalid', () => {
      const invalidUrls = [
        'www.test.com/repo/dummy.git',
        'test.com/repo/dummy.git',
        'test.com/repo/dummy',
        '../repo:local.git',
        '/tmp/repo:local.git',
        'C:/repo/local.git',
        'C:\\repo\\local.git',
      ]
      invalidUrls.forEach((invalidUrl) => {
        assert.strictEqual(validateGitRepositoryUrl(invalidUrl), false)
      })
    })

    it('should return true if Git repository URL is valid', () => {
      const validUrls = [
        'https://test.com',
        'https://test.com/repo/dummy.git',
        'http://test.com/repo/dummy.git',
        'https://github.com/DataDog/dd-trace-js.git',
        'https://github.com/DataDog/dd-trace-js',
        'git@github.com:DataDog/dd-trace-js.git',
        'git@github.com:user/repo.git',
        'git@github.com:user/repo',
        'deploy@host:org/repo.git',
        'host:org/repo.git',
        'deploy@host:/srv/repo.git',
        'host:~owner/repo.git',
        'deploy@[2001:db8::1]:org/repo.git',
        '[2001:db8::1]:org/repo.git',
      ]

      validUrls.forEach((validUrl) => {
        assert.strictEqual(validateGitRepositoryUrl(validUrl), true)
      })
    })
  })

  describe('validateGitCommitSha', () => {
    it('should return false if Git commit SHA is invalid', () => {
      const invalidSha1 = 'cb466452bfe18d4f6be2836c2a5551843013cf382'
      const invalidSha2 = 'cb466452bfe18d4f6be2836c2a5551843013cf3!'
      const invalidSha3 = ''
      const invalidSha4 = 'test'
      const invalidSha5 = 'cb466452bfe18d4f6be2836c2a5551843013cf382cb466452bfe18d4f6be2836c2a5551843013cf382'
      const invalidSha6 = 'cb466452bfe18d4f6be2836c2a5551843013cf2'
      const invalidSha7 = 'cb466452bfe18d4f6be2836c2a5551843013cf3812342239203182304928'
      const invalidShas = [invalidSha1, invalidSha2, invalidSha3, invalidSha4, invalidSha5, invalidSha6, invalidSha7]
      invalidShas.forEach((invalidSha) => {
        assert.strictEqual(validateGitCommitSha(invalidSha), false)
      })
    })

    it('should return true if Git commit SHA is valid', () => {
      const validSha1 = 'cb466452bfe18d4f6be2836c2a5551843013cf38'
      const validSha2 = 'cb466452bfe18d4f6be2836c2a5551843013cf381234223920318230492823f3'

      const validShas = [validSha1, validSha2]
      validShas.forEach((validSha) => {
        assert.strictEqual(validateGitCommitSha(validSha), true)
      })
    })
  })

  it('should not crash if packfiles can not be accessed', (done) => {
    requestStub.callsArgWith(2, null, JSON.stringify({ data: [] }), 200)

    generatePackFilesForCommitsStub.returns([
      'not-there',
      'not there either',
    ])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Could not read "not-there"/)
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should not crash if generatePackFiles returns an empty array', (done) => {
    requestStub.callsArgWith(2, null, JSON.stringify({ data: [] }), 200)

    generatePackFilesForCommitsStub.returns([])

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Failed to generate packfiles/)
      sinon.assert.calledOnce(requestStub)
      done()
    })
  })

  it('should not crash if git is missing', (done) => {
    const oldPath = process.env.PATH
    // git will not be found
    process.env.PATH = ''

    gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.match(err.message, /Git is not available/)
      sinon.assert.notCalled(requestStub)
      process.env.PATH = oldPath
      done()
    })
  })

  it('returns ERR_GIT_COMMIT_UNAVAILABLE immediately when gitRoot is not a git repository', (done) => {
    hasGitRepositoryStub.returns(false)
    const onHistoryReady = sinon.spy()

    gitMetadata.sendGitMetadata(
      new URL('https://api.test.com'),
      { isEvpProxy: false },
      'https://github.com/DataDog/dd-trace-js.git',
      (err) => {
        assert.strictEqual(err?.code, 'ERR_GIT_COMMIT_UNAVAILABLE')
        sinon.assert.calledOnce(onHistoryReady)
        sinon.assert.calledOnceWithExactly(hasGitRepositoryStub, '/non-git-dir')
        sinon.assert.notCalled(getRepositoryUrlStub)
        sinon.assert.notCalled(getLatestCommitsStub)
        sinon.assert.notCalled(isShallowRepositoryStub)
        sinon.assert.notCalled(unshallowRepositoryStub)
        sinon.assert.notCalled(fetchHeadCommitShaStub)
        sinon.assert.notCalled(requestStub)
        done()
      },
      'a'.repeat(40),
      '/non-git-dir',
      onHistoryReady
    )
  })

  for (const mode of ['bare', 'inside-git-dir']) {
    it(`uploads history from a readable repository without a worktree (${mode})`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `dd-trace-upload-${mode}-`))
      const logError = sinon.spy()
      const uploadRequestStub = sinon.stub()
      uploadRequestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
      uploadRequestStub.onCall(1).callsArgWith(2, null, '', 204)

      try {
        const repoPath = path.join(directory, mode === 'bare' ? 'repo.git' : 'checkout')
        const initFlags = mode === 'bare' ? ['init', '--bare', repoPath] : ['init', repoPath]
        const nowSeconds = Math.floor(Date.now() / 1000)
        execFileSync('git', initFlags, { stdio: 'pipe' })
        execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/repo.git'], {
          cwd: repoPath,
          stdio: 'pipe',
        })
        execFileSync('git', ['fast-import', '--quiet'], {
          cwd: repoPath,
          stdio: 'pipe',
          input: `commit refs/heads/main
mark :1
author Repo Author <author@example.com> ${nowSeconds} +0000
committer Repo Committer <committer@example.com> ${nowSeconds} +0000
data 11
bare commit
M 100644 inline README.md
data 5
hello
`,
        })
        execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repoPath, stdio: 'pipe' })
        const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, stdio: 'pipe' }).toString().trim()
        const targetDir = mode === 'bare' ? repoPath : path.join(repoPath, '.git')

        const realGit = proxyquire('../../../../src/plugins/util/git', {
          '../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
          os: { tmpdir: () => directory },
        })
        const realGitMetadata = proxyquire('../../../../src/ci-visibility/exporters/git/git_metadata', {
          '../../../plugins/util/git': realGit,
          '../../../config': () => fakeConfig,
          '../../../exporters/common/request': uploadRequestStub,
          '../../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
        })

        const err = await new Promise((resolve) => {
          realGitMetadata.sendGitMetadata(
            new URL('https://api.test.com'),
            { isEvpProxy: false },
            undefined,
            resolve,
            commitSha,
            targetDir
          )
        })

        assert.strictEqual(err, null)
        sinon.assert.calledTwice(uploadRequestStub)
        const searchBody = JSON.parse(uploadRequestStub.getCall(0).args[0])
        assert.strictEqual(searchBody.meta.repository_url, 'https://example.com/org/repo.git')
        assert.deepStrictEqual(searchBody.data, [{ id: commitSha, type: 'commit' }])
        sinon.assert.notCalled(logError)
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }

  it('should retry if backend temporarily fails', (done) => {
    // This test exercises request.js retry logic end-to-end, so it uses the
    // real request module (gitMetadataWithFastRequest) backed by nock.
    // The shared retry helper only treats network errors with a transient `code`
    // (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, …) as retriable; uncoded errors
    // are no longer retried, matching real production failure modes.
    const transientError = Object.assign(new Error('Server unavailable'), { code: 'ECONNRESET' })

    const scope = nock('https://api.test.com')
      .post('/api/v2/git/repository/search_commits')
      .replyWithError(transientError)
      .post('/api/v2/git/repository/search_commits')
      .reply(200, JSON.stringify({ data: [] }))
      .post('/api/v2/git/repository/packfile')
      .replyWithError(transientError)
      .post('/api/v2/git/repository/packfile')
      .reply(204)

    gitMetadataWithFastRequest.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false }, '', (err) => {
      assert.strictEqual(err, null)
      assert.strictEqual(scope.isDone(), true)
      done()
    })
  })

  it('should append evp proxy prefix if configured', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)

    gitMetadata.sendGitMetadata(
      new URL('https://api.test.com'),
      { isEvpProxy: true, evpProxyPrefix: '/evp_proxy/v2' },
      '',
      (err) => {
        assert.strictEqual(err, null)
        sinon.assert.calledTwice(requestStub)
        assert.match(
          requestStub.getCall(0).args[1].path,
          /\/evp_proxy\/v2\/api\/v2\/git\/repository\/search_commits/
        )
        assert.strictEqual(requestStub.getCall(1).args[1].headers['X-Datadog-EVP-Subdomain'], 'api')
        assert.match(
          requestStub.getCall(1).args[1].path,
          /\/evp_proxy\/v2\/api\/v2\/git\/repository\/packfile/
        )
        done()
      })
  })

  for (const [input, expected] of [
    ['deploy@host:org/repo.git', 'host:org/repo.git'],
    ['host:org/repo.git', 'host:org/repo.git'],
    ['deploy@[2001:db8::1]:org/repo.git', '[2001:db8::1]:org/repo.git'],
  ]) {
    for (const source of ['input', 'git']) {
      it(`uploads sanitized SCP-style repository URLs from ${source}: ${input}`, async () => {
        requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
        requestStub.onCall(1).callsArgWith(2, null, '', 204)
        getRepositoryUrlStub.returns(input)

        await new Promise((resolve, reject) => {
          gitMetadata.sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false },
            source === 'input' ? input : '', err => err ? reject(err) : resolve())
        })

        sinon.assert.calledTwice(requestStub)
        const search = JSON.parse(requestStub.getCall(0).args[0])
        assert.strictEqual(search.meta.repository_url, expected)
        const chunks = []
        for await (const chunk of requestStub.getCall(1).args[0]) chunks.push(chunk)
        const upload = Buffer.concat(chunks).toString()
        assert.ok(upload.includes(expected))
        assert.ok(!upload.includes('deploy@'))
      })
    }
  }

  it('should use the input repository url and not call getRepositoryUrl', (done) => {
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsArgWith(2, null, '', 204)

    gitMetadata.sendGitMetadata(
      new URL('https://api.test.com'),
      { isEvpProxy: true, evpProxyPrefix: '/evp_proxy/v2' },
      'https://custom-git@datadog.com',
      (err) => {
        assert.strictEqual(err, null)
        sinon.assert.notCalled(getRepositoryUrlStub)
        const { meta: { repository_url: repositoryUrl } } = JSON.parse(requestStub.getCall(0).args[0])
        assert.strictEqual(repositoryUrl, 'https://datadog.com')
        done()
      })
  })

  it('notifies onHistoryReady right after unshallowing before subsequent upload requests finish', () => {
    isShallowRepositoryStub.returns(true)
    const events = []
    unshallowRepositoryStub.callsFake(() => {
      events.push('unshallow')
    })
    let finishSecondSearch
    requestStub.onCall(0).callsArgWith(2, null, JSON.stringify({ data: [] }), 200)
    requestStub.onCall(1).callsFake((_body, _opts, cb) => {
      events.push('second-search-started')
      finishSecondSearch = () => cb(null, JSON.stringify({ data: ['commit1', 'commit2'] }), 200)
    })

    let uploadFinished = false
    gitMetadata.sendGitMetadata(
      new URL('https://api.test.com'),
      { isEvpProxy: false },
      '',
      () => {
        uploadFinished = true
      },
      undefined,
      undefined,
      () => {
        events.push('history-ready')
      }
    )

    assert.strictEqual(uploadFinished, false)
    assert.deepStrictEqual(events, ['unshallow', 'history-ready', 'second-search-started'])
    finishSecondSearch()
    assert.strictEqual(uploadFinished, true)
  })
})
