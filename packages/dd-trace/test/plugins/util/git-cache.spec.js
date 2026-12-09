'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

require('../../setup/core')

describe('plugins/util/git-cache', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-git-cache-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function loadGitCache ({ cacheDir, enabled = true, fsOverrides = {}, cpOverrides = {} }) {
    const logError = sinon.spy()
    const gitCache = proxyquire('../../../src/plugins/util/git-cache', {
      fs: { ...fs, ...fsOverrides },
      child_process: { ...require('node:child_process'), ...cpOverrides },
      '../../config': () => ({
        DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED: enabled,
        DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR: cacheDir,
      }),
      '../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
    })
    return { gitCache, logError }
  }

  it('writes cache entries atomically via temp file + rename and caches success and failure', async () => {
    const cacheDir = path.join(tmpDir, 'cache')
    const writeFileSyncSpy = sinon.spy(fs.writeFileSync)
    const renameSyncSpy = sinon.spy(fs.renameSync)
    const execFileSyncStub = sinon.stub()
      .onFirstCall().returns(Buffer.from('abc123\n'))
      .onSecondCall().throws(Object.assign(new Error('bad revision'), { code: 'ERR_GIT', status: 128 }))
    const execFileStub = sinon.stub().callsFake((_cmd, _flags, _options, callback) => {
      callback(null, 'async-value\n')
    })

    const { gitCache } = loadGitCache({
      cacheDir,
      fsOverrides: { writeFileSync: writeFileSyncSpy, renameSync: renameSyncSpy },
      cpOverrides: { execFileSync: execFileSyncStub, execFile: execFileStub },
    })

    const first = gitCache.cachedExec('git', ['rev-parse', 'HEAD'], { cwd: tmpDir })
    assert.strictEqual(first.toString(), 'abc123\n')
    sinon.assert.calledOnce(writeFileSyncSpy)
    sinon.assert.calledOnce(renameSyncSpy)
    assert.match(writeFileSyncSpy.firstCall.args[0], /\.tmp$/)
    assert.strictEqual(renameSyncSpy.firstCall.args[0], writeFileSyncSpy.firstCall.args[0])
    assert.match(renameSyncSpy.firstCall.args[1], /\.cache$/)

    // Second call hits the cache without re-running execFileSync.
    const second = gitCache.cachedExec('git', ['rev-parse', 'HEAD'], { cwd: tmpDir })
    assert.strictEqual(second, 'abc123\n')
    sinon.assert.calledOnce(execFileSyncStub)

    // Cached failures replay the serialized error details.
    assert.throws(
      () => gitCache.cachedExec('git', ['rev-parse', 'MISSING'], { cwd: tmpDir }),
      { message: 'bad revision', status: 128 }
    )
    assert.throws(
      () => gitCache.cachedExec('git', ['rev-parse', 'MISSING'], { cwd: tmpDir }),
      { message: 'bad revision', status: 128 }
    )
    sinon.assert.calledTwice(execFileSyncStub)

    // Async path also caches via atomic write and hits on subsequent calls.
    const asyncFirst = await gitCache.cachedExecAsync('git', ['status'], { cwd: tmpDir })
    const asyncSecond = await gitCache.cachedExecAsync('git', ['status'], { cwd: tmpDir })
    assert.strictEqual(asyncFirst, 'async-value\n')
    assert.strictEqual(asyncSecond, 'async-value\n')
    sinon.assert.calledOnce(execFileStub)

    // No temp files left behind.
    const remainingFiles = fs.readdirSync(cacheDir)
    assert.ok(remainingFiles.every(file => file.endsWith('.cache')))
  })

  it('cleans up temporary files when atomic rename fails', () => {
    const cacheDir = path.join(tmpDir, 'cache-rename-fail')
    const renameSyncStub = sinon.stub().throws(Object.assign(new Error('rename denied'), { code: 'EACCES' }))
    const execFileSyncStub = sinon.stub().returns('result')

    const { gitCache, logError } = loadGitCache({
      cacheDir,
      fsOverrides: { renameSync: renameSyncStub },
      cpOverrides: { execFileSync: execFileSyncStub },
    })

    assert.strictEqual(gitCache.cachedExec('git', ['rev-parse', 'HEAD'], { cwd: tmpDir }), 'result')
    sinon.assert.calledOnce(renameSyncStub)
    sinon.assert.calledOnce(logError)
    assert.deepStrictEqual(fs.readdirSync(cacheDir), [])
  })

  it('caches verified directory state without repeated statSync calls and recovers if removed', () => {
    const cacheDir = path.join(tmpDir, 'cache-once')
    const statSyncSpy = sinon.spy(fs.statSync)
    const execFileSyncStub = sinon.stub().returns('v1')

    const { gitCache } = loadGitCache({
      cacheDir,
      fsOverrides: { statSync: statSyncSpy },
      cpOverrides: { execFileSync: execFileSyncStub },
    })

    gitCache.cachedExec('git', ['cmd1'], { cwd: tmpDir })
    gitCache.cachedExec('git', ['cmd1'], { cwd: tmpDir })
    gitCache.cachedExec('git', ['cmd2'], { cwd: tmpDir })

    // Only one directory verification statSync across multiple hits and misses.
    sinon.assert.calledOnce(statSyncSpy)

    // Removing the cache directory mid-run recovers on the next write.
    fs.rmSync(cacheDir, { recursive: true, force: true })
    assert.strictEqual(gitCache.cachedExec('git', ['cmd3'], { cwd: tmpDir }), 'v1')
    assert.strictEqual(fs.existsSync(cacheDir), true)
    assert.strictEqual(gitCache.cachedExec('git', ['cmd3'], { cwd: tmpDir }), 'v1')
    sinon.assert.callCount(execFileSyncStub, 3)
  })

  it('falls back cleanly without TypeError when cache directory is unusable', async () => {
    const fileInsteadOfDir = path.join(tmpDir, 'not-a-dir')
    fs.writeFileSync(fileInsteadOfDir, 'blocking file')

    const execFileSyncStub = sinon.stub().returns('sync-ok')
    const execFileStub = sinon.stub().callsFake((_cmd, _flags, _options, callback) => {
      callback(null, 'async-ok')
    })

    const { gitCache, logError } = loadGitCache({
      cacheDir: fileInsteadOfDir,
      cpOverrides: { execFileSync: execFileSyncStub, execFile: execFileStub },
    })

    assert.strictEqual(gitCache.cachedExec('git', ['rev-parse', 'HEAD'], { cwd: tmpDir }), 'sync-ok')
    assert.strictEqual(await gitCache.cachedExecAsync('git', ['rev-parse', 'HEAD'], { cwd: tmpDir }), 'async-ok')
    sinon.assert.calledOnce(logError)
  })
})
