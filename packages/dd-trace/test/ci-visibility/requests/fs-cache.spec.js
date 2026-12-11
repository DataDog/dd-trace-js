'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noCallThru()
const sinon = require('sinon')

require('../../setup/core')

const { version: tracerVersion } = require('../../../../../package.json')
const getConfig = require('../../../src/config')
const log = require('../../../src/log')
const fsCache = require('../../../src/ci-visibility/requests/fs-cache')

const {
  buildCacheKey,
  getApiRequestCacheScope,
  getCacheDir,
  getCachePath,
  getCiRunScope,
  getLockPath,
  readFromCache,
  withCache,
  writeToCache,
} = fsCache

function loadFreshFsCache (overrides = {}) {
  return proxyquire('../../../src/ci-visibility/requests/fs-cache', overrides)
}

function cleanupKey (cacheKey, mod = fsCache) {
  try { fs.unlinkSync(mod.getCachePath(cacheKey)) } catch { /* ignore */ }
  try { fs.unlinkSync(mod.getLockPath(cacheKey)) } catch { /* ignore */ }
}

describe('ci-visibility requests fs-cache', () => {
  let originalCacheEnabled
  let originalApiKey
  let createdKeys
  let tempDirs

  beforeEach(() => {
    originalCacheEnabled = getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
    originalApiKey = getConfig().DD_API_KEY
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = true
    createdKeys = []
    tempDirs = []
  })

  afterEach(() => {
    sinon.restore()
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = originalCacheEnabled
    getConfig().DD_API_KEY = originalApiKey
    for (const key of createdKeys) {
      cleanupKey(key)
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function uniqueKey (label) {
    const key = buildCacheKey(`test-${label}`, [process.pid, Date.now(), Math.random()])
    createdKeys.push(key)
    return key
  }

  function makeTempRoot () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-fs-cache-spec-'))
    tempDirs.push(dir)
    return dir
  }

  describe('buildCacheKey', () => {
    it('produces a 32-char SHA-256 prefix independent of object key order', () => {
      const keyA = buildCacheKey('settings', [{ b: 2, a: 1, nested: { z: true, y: false } }])
      const keyB = buildCacheKey('settings', [{ nested: { y: false, z: true }, a: 1, b: 2 }])
      assert.match(keyA, /^settings-[0-9a-f]{32}$/)
      assert.strictEqual(keyA, keyB)
    })

    it('distinguishes undefined from null in arrays while omitting undefined object properties', () => {
      assert.notStrictEqual(buildCacheKey('k', [undefined]), buildCacheKey('k', [null]))
      assert.strictEqual(
        buildCacheKey('k', [{ a: 1, b: undefined }]),
        buildCacheKey('k', [{ a: 1 }])
      )
    })

    it('canonicalizes URLs, Dates, and circular references safely', () => {
      assert.strictEqual(
        buildCacheKey('k', [new URL('https://example.com/a')]),
        buildCacheKey('k', ['https://example.com/a'])
      )
      const date = new Date('2026-01-02T03:04:05.000Z')
      assert.strictEqual(buildCacheKey('k', [date]), buildCacheKey('k', [date.toISOString()]))

      const circular = { name: 'self' }
      circular.self = circular
      assert.match(buildCacheKey('k', [circular]), /^k-[0-9a-f]{32}$/)
    })
  })

  describe('getCiRunScope and getApiRequestCacheScope', () => {
    it('derives CI run scopes across recognized CI providers', () => {
      assert.strictEqual(getCiRunScope({}), '')
      assert.strictEqual(
        getCiRunScope({ GITHUB_RUN_ID: '10', GITHUB_RUN_ATTEMPT: '2' }),
        'github:10:2'
      )
      assert.strictEqual(getCiRunScope({ CI_PIPELINE_ID: '20' }), 'gitlab:20')
      assert.strictEqual(getCiRunScope({ BUILDKITE_BUILD_ID: '30' }), 'buildkite:30')
      assert.strictEqual(getCiRunScope({ CIRCLE_WORKFLOW_ID: '40' }), 'circleci:40')
      assert.strictEqual(getCiRunScope({ BUILD_BUILDID: '50' }), '')
      assert.strictEqual(
        getCiRunScope({ TF_BUILD: 'True', BUILD_BUILDID: '50', SYSTEM_STAGEATTEMPT: '3' }),
        'azure:50:3'
      )
      assert.strictEqual(getCiRunScope({ BITBUCKET_PIPELINE_UUID: '60' }), 'bitbucket:60')
      assert.strictEqual(getCiRunScope({ BUILD_TAG: '70' }), '')
      assert.strictEqual(getCiRunScope({ JENKINS_URL: 'https://j', BUILD_TAG: '70' }), 'jenkins:70')
      assert.strictEqual(getCiRunScope({ TRAVIS_BUILD_ID: '80' }), 'travis:80')
      assert.strictEqual(getCiRunScope({ CF_BUILD_ID: '90' }), 'codefresh:90')
      assert.strictEqual(
        getCiRunScope({ BUDDY_PIPELINE_ID: '100', BUDDY_EXECUTION_ID: '1' }),
        'buddy:100:1'
      )
      assert.strictEqual(getCiRunScope({ APPVEYOR_BUILD_ID: '110' }), 'appveyor:110')
      assert.strictEqual(getCiRunScope({ BITRISE_BUILD_SLUG: '120' }), 'bitrise:120')
      assert.strictEqual(
        getCiRunScope({ DRONE_BUILD_LINK: 'https://d', DRONE_BUILD_NUMBER: '7' }),
        'drone:https://d:7'
      )
      assert.strictEqual(getCiRunScope({ BUILD_URL: 'https://tc/1' }), '')
      assert.strictEqual(
        getCiRunScope({ TEAMCITY_VERSION: '2026', BUILD_URL: 'https://tc/1' }),
        'teamcity:https://tc/1'
      )
      assert.strictEqual(getCiRunScope({ DD_PIPELINE_EXECUTION_ID: '130' }), 'dd:130')
      assert.strictEqual(getCiRunScope({ CODEBUILD_BUILD_ID: '140' }), 'codebuild:140')
    })

    it('isolates API scope by tracer version, URL, EVP proxy, and HMAC-hashed API key', () => {
      getConfig().DD_API_KEY = 'secret-api-key-1'
      const scopeA = getApiRequestCacheScope({ url: new URL('https://api.datadoghq.com/') })
      const scopeB = getApiRequestCacheScope({ url: 'https://api.datadoghq.com/' })
      assert.deepStrictEqual(scopeA, scopeB)
      assert.strictEqual(scopeA[0], tracerVersion)
      assert.strictEqual(scopeA[1], 'https://api.datadoghq.com/')
      assert.strictEqual(scopeA[2], false)
      assert.strictEqual(scopeA[4].length, 16)
      assert.ok(!scopeA.includes('secret-api-key-1'))

      getConfig().DD_API_KEY = 'secret-api-key-2'
      const scopeOtherKey = getApiRequestCacheScope({ url: 'https://api.datadoghq.com/' })
      assert.notStrictEqual(scopeOtherKey[4], scopeA[4])

      const evpScope = getApiRequestCacheScope({
        url: 'http://localhost:8126',
        isEvpProxy: true,
        evpProxyPrefix: '/evp_proxy/v2',
      })
      assert.strictEqual(evpScope[2], true)
      assert.strictEqual(evpScope[3], '/evp_proxy/v2')
      assert.strictEqual(evpScope[4], '')
    })
  })

  describe('private cache directory and permissions', () => {
    it('creates a private 0o700 directory and 0o600 cache files on POSIX', () => {
      const root = makeTempRoot()
      const isolated = loadFreshFsCache({ 'node:os': { tmpdir: () => root } })
      const key = buildCacheKey('perms', [1])

      isolated.writeToCache(key, { ok: true })
      const dir = isolated.getCacheDir()
      assert.strictEqual(path.dirname(dir), root)

      if (process.platform !== 'win32') {
        assert.strictEqual(fs.lstatSync(dir).mode & 0o777, 0o700)
        assert.strictEqual(fs.lstatSync(isolated.getCachePath(key)).mode & 0o777, 0o600)
      }
    })

    it('rejects symlinked or group/world-writable cache directories and tightens 0o750', function () {
      if (process.platform === 'win32') return this.skip()

      const root = makeTempRoot()
      const isolated = loadFreshFsCache({ 'node:os': { tmpdir: () => root } })
      const dir = isolated.getCacheDir()
      const target = path.join(root, 'target')
      fs.mkdirSync(target, { mode: 0o700 })
      fs.symlinkSync(target, dir)

      const key = buildCacheKey('symlink', [1])
      isolated.writeToCache(key, { ok: true })
      assert.strictEqual(isolated.readFromCache(key), undefined)
      assert.strictEqual(fs.readdirSync(target).length, 0)

      fs.unlinkSync(dir)
      fs.mkdirSync(dir, { mode: 0o777 })
      fs.chmodSync(dir, 0o777)
      isolated.writeToCache(key, { ok: true })
      assert.strictEqual(isolated.readFromCache(key), undefined)

      fs.chmodSync(dir, 0o750)
      isolated.writeToCache(key, { ok: true })
      assert.deepStrictEqual(isolated.readFromCache(key), { data: { ok: true } })
      assert.strictEqual(fs.lstatSync(dir).mode & 0o777, 0o700)
    })

    it('bypasses cache cleanly when the cache directory cannot be created', () => {
      const isolated = loadFreshFsCache({
        'node:os': { tmpdir: () => '/nonexistent-dir-root' },
        'node:fs': {
          ...fs,
          mkdirSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
        },
      })
      const fetchFn = sinon.spy((activeKey, done) => done(null, 'bypassed'))
      const doneSpy = sinon.spy()

      isolated.withCache('dir-err', fetchFn, doneSpy)
      sinon.assert.calledOnceWithMatch(fetchFn, null)
      sinon.assert.calledOnceWithExactly(doneSpy, null, 'bypassed')
    })
  })

  describe('readFromCache and writeToCache', () => {
    it('enforces TTL and clock-skew boundaries and ignores malformed payloads', () => {
      const clock = sinon.useFakeTimers({ now: 1_000_000 })
      const key = uniqueKey('boundaries')
      const cachePath = getCachePath(key)

      fs.writeFileSync(cachePath, 'null', 'utf8')
      assert.strictEqual(readFromCache(key), undefined)

      fs.writeFileSync(cachePath, JSON.stringify({ timestamp: 1_000_000 }), 'utf8')
      assert.strictEqual(readFromCache(key), undefined)

      // Clock skew tolerance: +5000ms accepted, +5001ms rejected
      fs.writeFileSync(cachePath, JSON.stringify({ timestamp: 1_005_000, data: 'ok' }), 'utf8')
      assert.deepStrictEqual(readFromCache(key), { data: 'ok' })

      fs.writeFileSync(cachePath, JSON.stringify({ timestamp: 1_005_001, data: 'skewed' }), 'utf8')
      assert.strictEqual(readFromCache(key), undefined)

      // TTL boundary: age === ttl accepted, age === ttl + 1 rejected
      writeToCache(key, { value: 42 })
      clock.tick(1000)
      assert.deepStrictEqual(readFromCache(key, 1000), { data: { value: 42 } })
      clock.tick(1)
      assert.strictEqual(readFromCache(key, 1000), undefined)

      // Payload validator
      writeToCache(key, { value: 42 })
      assert.deepStrictEqual(readFromCache(key, 1000, d => d.value === 42), { data: { value: 42 } })
      assert.strictEqual(readFromCache(key, 1000, d => d.value === 99), undefined)
    })

    it('logs write failures at debug level and removes orphaned temp files', () => {
      const key = uniqueKey('write-fail')
      const debugSpy = sinon.spy(log, 'debug')
      const errorSpy = sinon.spy(log, 'error')
      const renameStub = sinon.stub(fs, 'renameSync').throws(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))

      writeToCache(key, { a: 1 })
      renameStub.restore()

      sinon.assert.notCalled(errorSpy)
      assert.ok(debugSpy.calledWithMatch('Failed to write cache %s: %s', key, 'ENOSPC'))
      const leftovers = fs.readdirSync(getCacheDir()).filter(name => name.startsWith(`dd-${key}.json.tmp.`))
      assert.deepStrictEqual(leftovers, [])
    })

    it('retries transient Windows rename sharing violations', () => {
      const key = uniqueKey('win-rename')
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      const realRename = fs.renameSync
      let attempts = 0
      sinon.stub(fs, 'renameSync').callsFake((src, dest) => {
        if (++attempts < 3) {
          throw Object.assign(new Error('busy'), { code: 'EPERM' })
        }
        return realRename(src, dest)
      })

      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      try {
        writeToCache(key, { retried: true })
        assert.strictEqual(attempts, 3)
        assert.deepStrictEqual(readFromCache(key), { data: { retried: true } })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })
  })

  describe('opportunistic pruning', () => {
    it('prunes expired json, lock, and tmp files while preserving fresh entries and throttling', () => {
      const clock = sinon.useFakeTimers({ now: 10_000_000 })
      const root = makeTempRoot()
      const isolated = loadFreshFsCache({ 'node:os': { tmpdir: () => root } })
      const dir = isolated.getCacheDir()
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

      const staleJson = path.join(dir, 'dd-stale.json')
      const freshJson = path.join(dir, 'dd-fresh.json')
      const staleLock = path.join(dir, 'dd-stale.lock')
      const staleTmp = path.join(dir, 'dd-orphan.json.tmp.1.abc')
      const foreign = path.join(dir, 'other.json')
      for (const file of [staleJson, freshJson, staleLock, staleTmp, foreign]) {
        fs.writeFileSync(file, '{}', 'utf8')
      }

      const oldSeconds = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const freshSeconds = Date.now() / 1000
      fs.utimesSync(staleJson, oldSeconds, oldSeconds)
      fs.utimesSync(staleLock, oldSeconds, oldSeconds)
      fs.utimesSync(staleTmp, oldSeconds, oldSeconds)
      fs.utimesSync(foreign, oldSeconds, oldSeconds)
      fs.utimesSync(freshJson, freshSeconds, freshSeconds)

      isolated.writeToCache('trigger-1', { ok: true })

      assert.strictEqual(fs.existsSync(staleJson), false)
      assert.strictEqual(fs.existsSync(staleLock), false)
      assert.strictEqual(fs.existsSync(staleTmp), false)
      assert.strictEqual(fs.existsSync(freshJson), true)
      assert.strictEqual(fs.existsSync(foreign), true)

      // Subsequent write within the 5-minute throttle window skips pruning
      const staleJson2 = path.join(dir, 'dd-stale-2.json')
      fs.writeFileSync(staleJson2, '{}', 'utf8')
      fs.utimesSync(staleJson2, oldSeconds, oldSeconds)
      isolated.writeToCache('trigger-2', { ok: true })
      assert.strictEqual(fs.existsSync(staleJson2), true)

      // Advancing past 5 minutes re-enables pruning
      clock.tick(5 * 60 * 1000)
      isolated.writeToCache('trigger-3', { ok: true })
      assert.strictEqual(fs.existsSync(staleJson2), false)
    })
  })

  describe('locking, heartbeat, takeover, and exit cleanup', () => {
    it('refreshes owned locks on heartbeat and never removes or overwrites another owner lock', async () => {
      const clock = sinon.useFakeTimers({ now: 2_000_000 })
      const key = uniqueKey('lock-owner')
      const lockPath = getLockPath(key)

      let finishFetch
      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, (_activeKey, done) => {
          finishFetch = done
        }, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      })

      const initialLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      assert.strictEqual(typeof initialLock.token, 'string')
      assert.strictEqual(initialLock.timestamp, 2_000_000)

      // Heartbeat refreshes timestamp after 30s while still owned
      await clock.tickAsync(30_000)
      const refreshedLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      assert.strictEqual(refreshedLock.token, initialLock.token)
      assert.strictEqual(refreshedLock.timestamp, 2_030_000)

      // Transient EBUSY during heartbeat does not terminate heartbeat
      const realReadFileSync = fs.readFileSync
      let failOnce = true
      const readStub = sinon.stub(fs, 'readFileSync').callsFake((filePath, ...args) => {
        if (filePath === lockPath && failOnce) {
          failOnce = false
          throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        }
        return realReadFileSync(filePath, ...args)
      })
      await clock.tickAsync(30_000)
      readStub.restore()
      await clock.tickAsync(30_000)
      assert.strictEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).timestamp, 2_090_000)

      // Another process replaces the lock: heartbeat stops and release does not unlink it
      const foreignLock = JSON.stringify({ token: 'other-owner', timestamp: Date.now() })
      fs.writeFileSync(lockPath, foreignLock, 'utf8')
      await clock.tickAsync(30_000)
      assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), foreignLock)

      finishFetch(null, 'done')
      assert.strictEqual(await resultPromise, 'done')
      assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), foreignLock)
    })

    it('treats fresh empty locks as active during init grace and takes them over once expired', async () => {
      const clock = sinon.useFakeTimers({ now: 3_000_000 })
      const key = uniqueKey('empty-lock')
      const lockPath = getLockPath(key)
      fs.writeFileSync(lockPath, '', 'utf8')
      const nowSec = Date.now() / 1000
      fs.utimesSync(lockPath, nowSec, nowSec)

      let fetchCalls = 0
      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, (activeKey, done) => {
          fetchCalls++
          writeToCache(activeKey, 'taken-over')
          done(null, 'taken-over')
        }, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      })

      // Within 5s init grace: still waiting, no takeover yet
      await clock.tickAsync(4999)
      assert.strictEqual(fetchCalls, 0)

      // At/past 5s: treated as stale and taken over
      await clock.tickAsync(500)
      assert.strictEqual(await resultPromise, 'taken-over')
      assert.strictEqual(fetchCalls, 1)
    })

    it('respects stale-lock timeout boundary and re-checks cache after takeover', async () => {
      const clock = sinon.useFakeTimers({ now: 4_000_000 })
      const key = uniqueKey('stale-boundary')
      const lockPath = getLockPath(key)

      // Exactly at 120_000ms age: still active
      fs.writeFileSync(lockPath, String(4_000_000 - 120_000), 'utf8')

      let fetchCalls = 0
      const realOpenSync = fs.openSync
      let takeoverAcquires = 0
      sinon.stub(fs, 'openSync').callsFake((filePath, flags, ...rest) => {
        const fd = realOpenSync(filePath, flags, ...rest)
        const isCreate = typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0
        if (filePath === lockPath && isCreate && ++takeoverAcquires === 1) {
          // Simulate cache appearing right as takeover acquires the lock
          writeToCache(key, 'appeared-during-takeover')
        }
        return fd
      })

      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, (_activeKey, done) => {
          fetchCalls++
          done(null, 'fetched')
        }, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      })

      assert.strictEqual(fetchCalls, 0)
      assert.strictEqual(takeoverAcquires, 0)
      await clock.tickAsync(50)
      assert.strictEqual(await resultPromise, 'appeared-during-takeover')
      assert.strictEqual(takeoverAcquires, 1)
      assert.strictEqual(fetchCalls, 0)
      assert.strictEqual(fs.existsSync(lockPath), false)
    })

    it('releases owned locks on process exit', () => {
      const root = makeTempRoot()
      const onceSpy = sinon.spy(process, 'once')
      const isolated = loadFreshFsCache({ 'node:os': { tmpdir: () => root } })
      const key = buildCacheKey('exit-cleanup', [1])
      const lockPath = isolated.getLockPath(key)

      isolated.withCache(key, () => {
        // Leave request in flight until exit fires
      }, () => {})

      assert.strictEqual(fs.existsSync(lockPath), true)
      const exitCall = onceSpy.getCalls().find(call => call.args[0] === 'exit')
      assert.ok(exitCall)
      const exitHandler = exitCall.args[1]
      process.removeListener('exit', exitHandler)

      exitHandler()
      assert.strictEqual(fs.existsSync(lockPath), false)
    })
  })

  describe('waitForCache and withCache', () => {
    it('bypasses cache when disabled', () => {
      getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = false
      const key = uniqueKey('disabled')
      const fetchFn = sinon.spy((activeKey, done) => done(null, 'direct'))
      const doneSpy = sinon.spy()

      withCache(key, fetchFn, doneSpy)
      sinon.assert.calledOnceWithMatch(fetchFn, null)
      sinon.assert.calledOnceWithExactly(doneSpy, null, 'direct')
    })

    it('polls with adaptive jittered backoff and immediately bypasses if lock disappears without cache', async () => {
      const clock = sinon.useFakeTimers({ now: 5_000_000 })
      sinon.stub(Math, 'random').returns(0) // deterministic 0.85x lower jitter bound
      const setTimeoutSpy = sinon.spy(global, 'setTimeout')

      const key = uniqueKey('adaptive-bypass')
      const lockPath = getLockPath(key)
      fs.writeFileSync(lockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')

      const fetchFn = sinon.spy((activeKey, done) => done(null, 'bypassed-after-peer-fail'))
      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, fetchFn, (err, res) => (err ? reject(err) : resolve(res)))
      })

      // Step through first 5 backoff intervals: floor([25, 50, 100, 200, 500] * 0.85) = [21, 42, 85, 170, 425]
      for (const expectedDelay of [21, 42, 85, 170, 425]) {
        assert.strictEqual(setTimeoutSpy.lastCall.args[1], expectedDelay)
        await clock.tickAsync(expectedDelay)
      }
      assert.strictEqual(fetchFn.callCount, 0)

      // Peer removes lock without populating cache (simulating failed fetch)
      fs.unlinkSync(lockPath)
      await clock.tickAsync(425)

      assert.strictEqual(await resultPromise, 'bypassed-after-peer-fail')
      sinon.assert.calledOnceWithMatch(fetchFn, null)
    })

    it('uses a monotonic wait deadline unaffected by backward wall-clock jumps', async () => {
      const clock = sinon.useFakeTimers({ now: 6_000_000 })
      const key = uniqueKey('monotonic')
      const lockPath = getLockPath(key)
      fs.writeFileSync(lockPath, JSON.stringify({ token: 'peer', timestamp: 6_000_000 }), 'utf8')

      const fetchFn = sinon.spy((activeKey, done) => done(null, 'timed-out'))
      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, fetchFn, (err, res) => (err ? reject(err) : resolve(res)))
      })

      await clock.tickAsync(60_000)
      // Simulate NTP stepping wall clock backward by 1 hour while keeping peer lock fresh
      clock.setSystemTime(Date.now() - 3_600_000)
      fs.writeFileSync(lockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')

      await clock.tickAsync(60_000)
      assert.strictEqual(await resultPromise, 'timed-out')
      sinon.assert.calledOnceWithMatch(fetchFn, null)
    })

    it('enforces the wait deadline via native monotonic clock even when performance.now is frozen', async () => {
      const clock = sinon.useFakeTimers({ now: 6_500_000, toFake: ['setTimeout', 'Date'] })
      sinon.stub(performance, 'now').returns(1000)

      let monoMs = 10_000
      const isolated = loadFreshFsCache({
        '../telemetry': { monotonicNow: () => monoMs },
      })
      const key = uniqueKey('frozen-perf')
      const lockPath = isolated.getLockPath(key)
      fs.writeFileSync(lockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')

      const fetchFn = sinon.spy((activeKey, done) => done(null, 'native-timeout'))
      const resultPromise = new Promise((resolve, reject) => {
        isolated.withCache(key, fetchFn, (err, res) => (err ? reject(err) : resolve(res)))
      })

      // Last accepted before deadline (119_999ms elapsed on native clock while performance.now is frozen)
      monoMs += 119_999
      fs.writeFileSync(lockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')
      await clock.tickAsync(25)
      assert.strictEqual(fetchFn.callCount, 0)

      // First rejected at deadline (120_000ms elapsed on native clock)
      monoMs += 1
      await clock.tickAsync(1)
      assert.strictEqual(await resultPromise, 'native-timeout')
      sinon.assert.calledOnceWithMatch(fetchFn, null)
    })

    it('retries transient unreadable lock errors up to the bound and fails open without unlinking', async () => {
      const clock = sinon.useFakeTimers({ now: 6_800_000 })
      const realReadFileSync = fs.readFileSync

      // Transient case: 3 consecutive EACCES polls recover when cache appears on poll 4
      const transientKey = uniqueKey('unreadable-transient')
      const transientLockPath = getLockPath(transientKey)
      fs.writeFileSync(transientLockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')

      let transientReadErrors = 0
      const transientReadStub = sinon.stub(fs, 'readFileSync').callsFake((filePath, ...args) => {
        if (filePath === transientLockPath && transientReadErrors < 3) {
          transientReadErrors++
          throw Object.assign(new Error('sharing violation'), { code: 'EACCES' })
        }
        return realReadFileSync(filePath, ...args)
      })

      const transientFetch = sinon.spy((activeKey, done) => done(null, 'should-not-bypass'))
      const transientPromise = new Promise((resolve, reject) => {
        withCache(transientKey, transientFetch, (err, res) => (err ? reject(err) : resolve(res)))
      })

      // Advance past the 3 transient unreadable polls (~25 + 50 + 100ms)
      await clock.tickAsync(175)
      assert.strictEqual(transientReadErrors, 3)
      assert.strictEqual(transientFetch.callCount, 0)

      writeToCache(transientKey, 'recovered-after-transient')
      await clock.tickAsync(250)
      assert.strictEqual(await transientPromise, 'recovered-after-transient')
      assert.strictEqual(transientFetch.callCount, 0)
      transientReadStub.restore()

      // Persistent case: 4th consecutive EACCES fails open promptly without unlinking the lock
      const persistentKey = uniqueKey('unreadable-persistent')
      const persistentLockPath = getLockPath(persistentKey)
      fs.writeFileSync(persistentLockPath, JSON.stringify({ token: 'peer', timestamp: Date.now() }), 'utf8')

      const persistentReadStub = sinon.stub(fs, 'readFileSync').callsFake((filePath, ...args) => {
        if (filePath === persistentLockPath) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        }
        return realReadFileSync(filePath, ...args)
      })

      const persistentFetch = sinon.spy((activeKey, done) => done(null, 'failed-open'))
      const persistentPromise = new Promise((resolve, reject) => {
        withCache(persistentKey, persistentFetch, (err, res) => (err ? reject(err) : resolve(res)))
      })

      await clock.tickAsync(250)
      assert.strictEqual(await persistentPromise, 'failed-open')
      sinon.assert.calledOnceWithMatch(persistentFetch, null)
      assert.strictEqual(fs.existsSync(persistentLockPath), true)
      persistentReadStub.restore()
    })

    it('cleans up locks on synchronous fetchFn throws while propagating throws from done', () => {
      const key = uniqueKey('sync-throw')
      const lockPath = getLockPath(key)
      const boom = new Error('sync fetch error')

      const doneSpy = sinon.spy()
      withCache(key, () => { throw boom }, doneSpy)
      sinon.assert.calledOnceWithExactly(doneSpy, boom)
      assert.strictEqual(fs.existsSync(lockPath), false)

      const callbackBoom = new Error('done callback threw')
      assert.throws(() => {
        withCache(key, (_activeKey, done) => done(null, 'ok'), () => { throw callbackBoom })
      }, callbackBoom)
      assert.strictEqual(fs.existsSync(lockPath), false)
    })

    it('coalesces concurrent in-process callers and isolates waiter errors and timeouts', async () => {
      const clock = sinon.useFakeTimers({ now: 7_000_000 })
      const key = uniqueKey('coalesce')
      let leaderDone
      let fetchCalls = 0
      const fetchFn = (activeKey, done) => {
        fetchCalls++
        if (activeKey === null) return done(null, 'timeout-bypass')
        leaderDone = done
      }

      const results = []
      const waiterErr = new Error('first waiter blew up')
      withCache(key, fetchFn, () => { throw waiterErr })
      withCache(key, fetchFn, (_err, res) => results.push(['w2', res]))
      withCache(key, fetchFn, (_err, res) => results.push(['w3', res]))
      assert.strictEqual(fetchCalls, 1)

      assert.throws(() => {
        leaderDone(null, 'shared')
      }, waiterErr)
      assert.deepStrictEqual(results, [['w2', 'shared'], ['w3', 'shared']])

      // Joined waiter times out at 120s and falls back to bypass fetch
      const slowKey = uniqueKey('coalesce-timeout')
      let slowLeaderDone
      const slowFetch = sinon.spy((activeKey, done) => {
        if (activeKey === null) return done(null, 'waiter-bypass')
        slowLeaderDone = done
      })

      const leaderPromise = new Promise(resolve => withCache(slowKey, slowFetch, (_e, r) => resolve(r)))
      const joinedPromise = new Promise(resolve => withCache(slowKey, slowFetch, (_e, r) => resolve(r)))
      await clock.tickAsync(120_000)

      assert.strictEqual(await joinedPromise, 'waiter-bypass')
      slowLeaderDone(null, 'leader-late')
      assert.strictEqual(await leaderPromise, 'leader-late')
      assert.strictEqual(slowFetch.callCount, 2)

      // Joined waiter falls back to filesystem cache if leader errors after cache appears
      const recoveryKey = uniqueKey('coalesce-cache-recovery')
      let failingLeaderDone
      const leaderErr = new Error('leader failed')
      const errResults = []
      withCache(recoveryKey, (_k, done) => { failingLeaderDone = done }, (err) => errResults.push(['leader', err]))
      withCache(recoveryKey, (_k, done) => done(null, 'unused'), (err, res) => errResults.push(['joined', err, res]))

      writeToCache(recoveryKey, 'recovered-from-fs')
      failingLeaderDone(leaderErr)
      assert.deepStrictEqual(errResults, [
        ['leader', leaderErr],
        ['joined', null, 'recovered-from-fs'],
      ])
    })
  })
})
