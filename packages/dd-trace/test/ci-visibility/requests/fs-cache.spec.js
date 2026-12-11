'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { version: tracerVersion } = require('../../../../../package.json')

const realFs = fs

function staleLockId (content) {
  if (content === '') return 'empty'
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

describe('ci-visibility/requests/fs-cache', () => {
  let tempRoot
  let configMock
  let logMock
  let clock
  let initialExitListeners

  function useFakeClock (now = 1_700_000_000_000) {
    clock = sinon.useFakeTimers({
      now,
      toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    return clock
  }

  function loadFsCache (overrides = {}) {
    const fsOverride = overrides.fs ? { ...realFs, ...overrides.fs } : realFs
    const osOverride = {
      ...os,
      tmpdir: () => tempRoot,
      ...overrides.os,
    }

    return proxyquire('../../../src/ci-visibility/requests/fs-cache', {
      'node:fs': fsOverride,
      'node:os': osOverride,
      '../../config': () => configMock,
      '../../log': logMock,
      ...overrides.extra,
    })
  }

  beforeEach(() => {
    tempRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'dd-fs-cache-spec-'))
    configMock = {
      DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE: true,
      DD_API_KEY: 'test-api-key',
    }
    logMock = {
      debug: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
    }
    initialExitListeners = new Set(process.listeners('exit'))
  })

  afterEach(() => {
    if (clock) {
      clock.restore()
      clock = undefined
    }
    sinon.restore()

    for (const listener of process.listeners('exit')) {
      if (!initialExitListeners.has(listener)) {
        process.removeListener('exit', listener)
      }
    }

    if (tempRoot) {
      realFs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  describe('private cache directory and permissions', () => {
    it('creates a per-user 0o700 directory and writes 0o600 cache and lock files on POSIX', () => {
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()

      if (typeof process.getuid === 'function') {
        assert.match(cacheDir, new RegExp(`dd-trace-test-opt-cache-${process.getuid()}$`))
      }

      fsCache.writeToCache('perm-test', { ok: true })
      const cachePath = fsCache.getCachePath('perm-test')

      assert.strictEqual(path.dirname(cachePath), cacheDir)
      assert.deepStrictEqual(fsCache.readFromCache('perm-test'), { data: { ok: true } })

      if (process.platform !== 'win32') {
        assert.strictEqual(realFs.lstatSync(cacheDir).mode & 0o777, 0o700)
        assert.strictEqual(realFs.lstatSync(cachePath).mode & 0o777, 0o600)
      }

      let observedLockMode
      const onDone = sinon.spy()
      fsCache.withCache(
        'perm-lock-test',
        (cacheKey, cb) => {
          const lockPath = fsCache.getLockPath(cacheKey)
          if (process.platform !== 'win32') {
            observedLockMode = realFs.lstatSync(lockPath).mode & 0o777
          }
          fsCache.writeToCache(cacheKey, { ok: true })
          cb(null, { ok: true })
        },
        onDone
      )
      sinon.assert.calledOnceWithExactly(onDone, null, { ok: true })

      if (process.platform !== 'win32') {
        assert.strictEqual(observedLockMode, 0o600)
      }
    })

    it('tightens overly permissive cache directory permissions back to 0o700 on POSIX', function () {
      if (process.platform === 'win32' || typeof process.getuid !== 'function') {
        // POSIX-only file mode bits test.
        this.skip()
      }

      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { mode: 0o755 })
      realFs.chmodSync(cacheDir, 0o755)

      fsCache.writeToCache('tighten-mode', { ok: true })

      assert.strictEqual(realFs.lstatSync(cacheDir).mode & 0o777, 0o700)
    })

    it('bypasses cache when cache directory is writable by group or others on POSIX', function () {
      if (process.platform === 'win32' || typeof process.getuid !== 'function') {
        // POSIX-only file mode bits test.
        this.skip()
      }

      for (const mode of [0o770, 0o702]) {
        const fsCache = loadFsCache()
        const cacheDir = fsCache.getCacheDir()
        realFs.rmSync(cacheDir, { recursive: true, force: true })
        realFs.mkdirSync(cacheDir, { mode })
        realFs.chmodSync(cacheDir, mode)

        const poisonedPath = path.join(cacheDir, 'dd-poisoned.json')
        realFs.writeFileSync(poisonedPath, JSON.stringify({ timestamp: Date.now(), data: { poisoned: true } }), 'utf8')

        assert.strictEqual(fsCache.readFromCache('poisoned'), undefined)
        fsCache.writeToCache('should-not-write', { ok: true })
        assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-should-not-write.json')), false)

        let receivedKey
        const onDone = sinon.spy()
        fsCache.withCache(
          'poisoned',
          (cacheKey, cb) => {
            receivedKey = cacheKey
            cb(null, { live: true })
          },
          onDone
        )

        assert.strictEqual(receivedKey, null)
        sinon.assert.calledOnceWithExactly(onDone, null, { live: true })
        assert.strictEqual(realFs.lstatSync(cacheDir).mode & 0o777, mode)
      }
    })

    it('bypasses cache when cache directory path is a symlink', function () {
      if (process.platform === 'win32') {
        // Symlink creation without elevation is POSIX-only.
        this.skip()
      }

      const fsCache = loadFsCache()
      const targetDir = path.join(tempRoot, 'attacker-target')
      realFs.mkdirSync(targetDir)
      realFs.symlinkSync(targetDir, fsCache.getCacheDir())

      fsCache.writeToCache('symlink-test', { secret: 'value' })
      assert.strictEqual(realFs.readdirSync(targetDir).length, 0)
      assert.strictEqual(fsCache.readFromCache('symlink-test'), undefined)

      let receivedKey
      const onDone = sinon.spy()
      fsCache.withCache(
        'symlink-test',
        (cacheKey, cb) => {
          receivedKey = cacheKey
          cb(null, { fetched: true })
        },
        onDone
      )
      sinon.assert.calledOnceWithExactly(onDone, null, { fetched: true })
      assert.strictEqual(receivedKey, null)
    })

    it('bypasses cache when cache directory path is a regular file', () => {
      const fsCache = loadFsCache()
      realFs.writeFileSync(fsCache.getCacheDir(), 'not-a-dir', 'utf8')

      assert.strictEqual(fsCache.readFromCache('file-path-test'), undefined)

      let receivedKey
      const onDone = sinon.spy()
      fsCache.withCache(
        'file-path-test',
        (cacheKey, cb) => {
          receivedKey = cacheKey
          cb(null, { bypassed: true })
        },
        onDone
      )
      sinon.assert.calledOnceWithExactly(onDone, null, { bypassed: true })
      assert.strictEqual(receivedKey, null)
    })

    it('bypasses cache when cache directory is owned by another user on POSIX', function () {
      if (typeof process.getuid !== 'function') {
        // POSIX-only UID ownership check.
        this.skip()
      }

      const otherUid = process.getuid() + 1
      const fsCache = loadFsCache({
        fs: {
          lstatSync: (targetPath) => {
            const stats = realFs.lstatSync(targetPath)
            if (targetPath === fsCache.getCacheDir()) {
              return {
                isSymbolicLink: () => false,
                isDirectory: () => true,
                uid: otherUid,
                mode: 0o40700,
              }
            }
            return stats
          },
        },
      })

      let receivedKey
      const onDone = sinon.spy()
      fsCache.withCache(
        'foreign-owner',
        (cacheKey, cb) => {
          receivedKey = cacheKey
          cb(null, { bypassed: true })
        },
        onDone
      )
      sinon.assert.calledOnceWithExactly(onDone, null, { bypassed: true })
      assert.strictEqual(receivedKey, null)
    })
  })

  describe('buildCacheKey, getCiRunScope, and getApiRequestCacheScope', () => {
    it('hashes canonicalized inputs to 32 hex chars and distinguishes undefined vs null', () => {
      const fsCache = loadFsCache()

      const keyA = fsCache.buildCacheKey('settings', [
        { b: 2, a: 1, c: undefined },
        new URL('https://api.datadoghq.com/v2/test'),
      ])
      const keyB = fsCache.buildCacheKey('settings', [
        { a: 1, b: 2 },
        'https://api.datadoghq.com/v2/test',
      ])

      assert.match(keyA, /^settings-[0-9a-f]{32}$/)
      assert.strictEqual(keyA, keyB)

      const keyUndefined = fsCache.buildCacheKey('arr', [undefined])
      const keyNull = fsCache.buildCacheKey('arr', [null])
      assert.notStrictEqual(keyUndefined, keyNull)

      const circular = { name: 'loop' }
      circular.self = circular
      assert.match(fsCache.buildCacheKey('circ', [circular]), /^circ-[0-9a-f]{32}$/)
    })

    it('preserves Date values (including cross-realm and invalid dates) in cache keys', () => {
      const fsCache = loadFsCache()

      const dateA = new Date('2026-01-01T00:00:00.000Z')
      const dateB = new Date('2026-01-02T00:00:00.000Z')
      const crossRealmDateA = vm.runInNewContext('new Date("2026-01-01T00:00:00.000Z")')
      const invalidDate = new Date(NaN)

      const keyA = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: dateA } }])
      const keyB = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: dateB } }])
      const keyIsoA = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: '2026-01-01T00:00:00.000Z' } }])
      const keyCrossRealmA = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: crossRealmDateA } }])
      const keyEmptyObj = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: {} } }])
      const keyInvalid = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: invalidDate } }])
      const keyNull = fsCache.buildCacheKey('settings', [{ custom: { releaseDate: null } }])

      assert.notStrictEqual(keyA, keyB)
      assert.notStrictEqual(keyA, keyEmptyObj)
      assert.strictEqual(keyA, keyIsoA)
      assert.strictEqual(keyA, keyCrossRealmA)
      assert.strictEqual(keyInvalid, keyNull)
      assert.notStrictEqual(keyInvalid, keyEmptyObj)
      assert.notStrictEqual(keyInvalid, keyA)
    })

    it('detects CI run scopes across providers and returns empty string outside CI', () => {
      const fsCache = loadFsCache()

      assert.strictEqual(fsCache.getCiRunScope({}), '')
      assert.strictEqual(
        fsCache.getCiRunScope({ GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '2' }),
        'github:100:2'
      )
      assert.strictEqual(fsCache.getCiRunScope({ CI_PIPELINE_ID: '42' }), 'gitlab:42')
      assert.strictEqual(fsCache.getCiRunScope({ BUILDKITE_BUILD_ID: 'bk-1' }), 'buildkite:bk-1')
      assert.strictEqual(fsCache.getCiRunScope({ CIRCLE_WORKFLOW_ID: 'cw-1' }), 'circleci:cw-1')
      assert.strictEqual(
        fsCache.getCiRunScope({ BUILD_BUILDID: '9', TF_BUILD: 'True', SYSTEM_STAGEATTEMPT: '3' }),
        'azure:9:3'
      )
      assert.strictEqual(fsCache.getCiRunScope({ BITBUCKET_PIPELINE_UUID: 'bb-1' }), 'bitbucket:bb-1')
      assert.strictEqual(
        fsCache.getCiRunScope({ JENKINS_URL: 'https://ci', BUILD_TAG: 'job-1' }),
        'jenkins:job-1'
      )
      assert.strictEqual(fsCache.getCiRunScope({ TRAVIS_BUILD_ID: 'tr-1' }), 'travis:tr-1')
      assert.strictEqual(fsCache.getCiRunScope({ CF_BUILD_ID: 'cf-1' }), 'codefresh:cf-1')
      assert.strictEqual(
        fsCache.getCiRunScope({ BUDDY_PIPELINE_ID: 'bp-1', BUDDY_EXECUTION_ID: 'ex-2' }),
        'buddy:bp-1:ex-2'
      )
      assert.strictEqual(fsCache.getCiRunScope({ APPVEYOR_BUILD_ID: 'av-1' }), 'appveyor:av-1')
      assert.strictEqual(fsCache.getCiRunScope({ BITRISE_BUILD_SLUG: 'br-1' }), 'bitrise:br-1')
      assert.strictEqual(
        fsCache.getCiRunScope({
          CI: 'true',
          DRONE: 'true',
          DRONE_BUILD_LINK: 'https://drone.company.com/org/repo/42',
          DRONE_BUILD_NUMBER: '42',
        }),
        'drone:https://drone.company.com/org/repo/42:42'
      )
      assert.strictEqual(
        fsCache.getCiRunScope({ DRONE_BUILD_LINK: 'https://drone.company.com/org/repo/43' }),
        'drone:https://drone.company.com/org/repo/43:'
      )
      assert.strictEqual(fsCache.getCiRunScope({ DRONE_BUILD_NUMBER: '44' }), 'drone::44')
      assert.notStrictEqual(
        fsCache.getCiRunScope({
          CI: 'true',
          DRONE: 'true',
          DRONE_BUILD_LINK: 'https://drone.company.com/org/repo/42',
          DRONE_BUILD_NUMBER: '42',
        }),
        fsCache.getCiRunScope({
          CI: 'true',
          DRONE: 'true',
          DRONE_BUILD_LINK: 'https://drone.company.com/org/repo/43',
          DRONE_BUILD_NUMBER: '43',
        })
      )
      assert.strictEqual(
        fsCache.getCiRunScope({
          TEAMCITY_VERSION: '2022.10',
          DATADOG_BUILD_ID: 'tc-dd-1',
          BUILD_URL: 'https://teamcity.example/viewLog.html?buildId=10',
        }),
        'teamcity:tc-dd-1'
      )
      assert.strictEqual(
        fsCache.getCiRunScope({
          TEAMCITY_VERSION: '2022.10',
          BUILD_URL: 'https://teamcity.example/viewLog.html?buildId=11',
        }),
        'teamcity:https://teamcity.example/viewLog.html?buildId=11'
      )
      assert.strictEqual(
        fsCache.getCiRunScope({ BUILD_URL: 'https://teamcity.example/viewLog.html?buildId=11' }),
        ''
      )
      assert.strictEqual(fsCache.getCiRunScope({ DD_PIPELINE_EXECUTION_ID: 'dd-1' }), 'dd:dd-1')
      assert.strictEqual(
        fsCache.getCiRunScope({
          DD_PIPELINE_EXECUTION_ID: 'dd-1',
          CODEBUILD_BUILD_ARN: 'arn:aws:codebuild:us-east-1:123:build/proj:abc',
        }),
        'dd:dd-1'
      )
      assert.strictEqual(
        fsCache.getCiRunScope({
          CODEBUILD_BUILD_ARN: 'arn:aws:codebuild:us-east-1:123:build/proj:abc',
          CODEBUILD_BUILD_ID: 'proj:abc',
        }),
        'codebuild:arn:aws:codebuild:us-east-1:123:build/proj:abc'
      )
      assert.strictEqual(
        fsCache.getCiRunScope({ CODEBUILD_BUILD_ID: 'proj:def' }),
        'codebuild:proj:def'
      )
    })

    it('builds API request cache scope with hashed API key only when not using EVP proxy', () => {
      const fsCache = loadFsCache()
      const scopeA = fsCache.getApiRequestCacheScope({
        url: new URL('https://intake.datadoghq.com'),
        isEvpProxy: false,
        evpProxyPrefix: '',
      })

      assert.strictEqual(scopeA[0], tracerVersion)
      assert.strictEqual(scopeA[1], 'https://intake.datadoghq.com/')
      assert.strictEqual(scopeA[2], false)
      assert.strictEqual(scopeA[3], '')
      assert.match(scopeA[4], /^[0-9a-f]{16}$/)
      assert.notStrictEqual(scopeA[4], configMock.DD_API_KEY)

      configMock.DD_API_KEY = 'different-api-key'
      const scopeB = fsCache.getApiRequestCacheScope({
        url: 'https://intake.datadoghq.com/',
        isEvpProxy: false,
      })
      assert.notStrictEqual(scopeA[4], scopeB[4])

      const evpScope = fsCache.getApiRequestCacheScope({
        url: 'http://127.0.0.1:8126',
        isEvpProxy: true,
        evpProxyPrefix: '/evp_proxy/v2',
      })
      assert.strictEqual(evpScope[2], true)
      assert.strictEqual(evpScope[3], '/evp_proxy/v2')
      assert.strictEqual(evpScope[4], '')
    })
  })

  describe('timestamps, clock skew, logging, Windows rename, and pruning', () => {
    it('enforces exact TTL and future clock-skew boundaries', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'boundary-test'
      const cachePath = fsCache.getCachePath(key)
      const ttlMs = 10_000

      // Exact TTL boundary: last accepted (age === ttlMs) and first rejected (age === ttlMs + 1)
      realFs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() - ttlMs, data: { ok: 1 } }))
      assert.deepStrictEqual(fsCache.readFromCache(key, ttlMs), { data: { ok: 1 } })

      realFs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() - ttlMs - 1, data: { ok: 1 } }))
      assert.strictEqual(fsCache.readFromCache(key, ttlMs), undefined)

      // Exact future clock-skew boundary: last accepted (+5_000ms) and first rejected (+5_001ms)
      realFs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() + 5_000, data: { ok: 2 } }))
      assert.deepStrictEqual(fsCache.readFromCache(key, ttlMs), { data: { ok: 2 } })

      realFs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() + 5_001, data: { ok: 2 } }))
      assert.strictEqual(fsCache.readFromCache(key, ttlMs), undefined)

      // Negative timestamp rejected
      realFs.writeFileSync(cachePath, JSON.stringify({ timestamp: -1, data: { ok: 3 } }))
      assert.strictEqual(fsCache.readFromCache(key, ttlMs), undefined)
    })

    it('logs write errors at debug level rather than error and cleans up the temp file', () => {
      const fsCache = loadFsCache({
        fs: {
          renameSync: () => {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
          },
        },
      })

      fsCache.writeToCache('write-fail', { ok: true })

      sinon.assert.notCalled(logMock.error)
      sinon.assert.calledWithMatch(logMock.debug, 'Failed to write cache %s: %s', 'write-fail', 'disk full')

      const remainingTmpFiles = realFs.readdirSync(fsCache.getCacheDir()).filter(name => name.includes('.tmp.'))
      assert.deepStrictEqual(remainingTmpFiles, [])
    })

    it('bypasses cache cleanly on ENOSPC without leaking temporary files', () => {
      const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      const fsCache = loadFsCache({
        fs: {
          writeFileSync: () => {
            throw enospc
          },
        },
      })

      const fetchFn = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, null)
        done(null, { bypassed: true })
      })
      const onDone = sinon.spy()

      fsCache.withCache('enospc-bypass', fetchFn, onDone)

      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(onDone, null, { bypassed: true })
      const remainingTmpFiles = realFs.readdirSync(fsCache.getCacheDir()).filter(name => name.includes('.tmp.'))
      assert.deepStrictEqual(remainingTmpFiles, [])
    })

    it('retries transient Windows rename failures and succeeds once cleared', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      let attempts = 0
      const fsCache = loadFsCache({
        fs: {
          renameSync: (src, dest) => {
            attempts++
            if (attempts < 3) {
              throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
            }
            return realFs.renameSync(src, dest)
          },
        },
      })

      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      try {
        fsCache.writeToCache('win-retry', { retried: true })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }

      assert.strictEqual(attempts, 3)
      assert.deepStrictEqual(fsCache.readFromCache('win-retry'), { data: { retried: true } })
    })

    it('opportunistically prunes expired cache, lock, and tmp files on write and throttles pruning', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const dir = fsCache.getCacheDir()
      realFs.mkdirSync(dir, { recursive: true, mode: 0o700 })

      const oldJson = path.join(dir, 'dd-old.json')
      const freshJson = path.join(dir, 'dd-fresh.json')
      const oldTmp = path.join(dir, 'dd-orphan.json.tmp.123.abc')
      const oldLock = path.join(dir, 'dd-stale.lock')
      const oldTakeover = path.join(dir, 'dd-stale.lock.takeover')
      const nonCacheFile = path.join(dir, 'keep-me.txt')

      for (const file of [oldJson, freshJson, oldTmp, oldLock, oldTakeover, nonCacheFile]) {
        realFs.writeFileSync(file, '{}', 'utf8')
      }

      const nowSec = Date.now() / 1000
      realFs.utimesSync(oldJson, nowSec - 4000, nowSec - 4000) // > 60m
      realFs.utimesSync(freshJson, nowSec - 60, nowSec - 60) // 1m old
      realFs.utimesSync(oldTmp, nowSec - 600, nowSec - 600) // > 5m
      realFs.utimesSync(oldLock, nowSec - 300, nowSec - 300) // > 4m
      realFs.utimesSync(oldTakeover, nowSec - 300, nowSec - 300) // > 4m
      realFs.utimesSync(nonCacheFile, nowSec - 99999, nowSec - 99999)

      fsCache.writeToCache('trigger-prune', { ok: true })

      assert.strictEqual(realFs.existsSync(oldJson), false)
      assert.strictEqual(realFs.existsSync(oldTmp), false)
      assert.strictEqual(realFs.existsSync(oldLock), false)
      assert.strictEqual(realFs.existsSync(oldTakeover), false)
      assert.strictEqual(realFs.existsSync(freshJson), true)
      assert.strictEqual(realFs.existsSync(nonCacheFile), true)

      // Immediate second write is throttled and does not prune newly expired files until interval elapses
      const secondOldJson = path.join(dir, 'dd-old-2.json')
      realFs.writeFileSync(secondOldJson, '{}', 'utf8')
      realFs.utimesSync(secondOldJson, nowSec - 4000, nowSec - 4000)

      fsCache.writeToCache('throttled-write', { ok: true })
      assert.strictEqual(realFs.existsSync(secondOldJson), true)

      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('post-interval-write', { ok: true })
      assert.strictEqual(realFs.existsSync(secondOldJson), false)
    })

    it('protects fresh or concurrently locked cache files and locks from pruning', () => {
      useFakeClock()
      let refreshTargetBeforeLock
      let replaceLockBeforeTakeover
      const fsCache = loadFsCache({
        fs: {
          linkSync: (src, dest) => {
            if (refreshTargetBeforeLock && dest === refreshTargetBeforeLock.lockPath) {
              const refreshedSec = Math.floor(Date.now() / 1000)
              realFs.writeFileSync(
                refreshTargetBeforeLock.jsonPath,
                JSON.stringify({ timestamp: Date.now(), data: { refreshed: true } }),
                'utf8'
              )
              realFs.utimesSync(refreshTargetBeforeLock.jsonPath, refreshedSec, refreshedSec)
              refreshTargetBeforeLock = undefined
            }
            if (replaceLockBeforeTakeover && dest === replaceLockBeforeTakeover.takeoverPath) {
              realFs.writeFileSync(
                replaceLockBeforeTakeover.lockPath,
                JSON.stringify({
                  token: 'live-replacement',
                  pid: process.pid,
                  host: os.hostname(),
                  timestamp: Date.now(),
                }),
                'utf8'
              )
              replaceLockBeforeTakeover = undefined
            }
            return realFs.linkSync(src, dest)
          },
        },
      })

      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const nowSec = Math.floor(Date.now() / 1000)

      // Case 1: expired .json whose lock is actively held must not be pruned
      const lockedJson = path.join(cacheDir, 'dd-locked-old.json')
      const lockedLock = path.join(cacheDir, 'dd-locked-old.lock')
      realFs.writeFileSync(lockedJson, JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { v: 1 } }), 'utf8')
      realFs.utimesSync(lockedJson, nowSec - 4000, nowSec - 4000)
      realFs.writeFileSync(lockedLock, JSON.stringify({
        token: 'active-writer',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }), 'utf8')

      // Case 2: expired .json refreshed just before pruning acquires its lock must not be deleted
      const racingJson = path.join(cacheDir, 'dd-racing-refresh.json')
      const racingLock = path.join(cacheDir, 'dd-racing-refresh.lock')
      realFs.writeFileSync(racingJson, JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { v: 1 } }), 'utf8')
      realFs.utimesSync(racingJson, nowSec - 4000, nowSec - 4000)
      refreshTargetBeforeLock = { jsonPath: racingJson, lockPath: racingLock }

      // Case 3: stale .lock replaced with a live lock just before pruning acquires takeover must not be deleted
      const racingStaleLock = path.join(cacheDir, 'dd-racing-lock.lock')
      const staleLockContent = JSON.stringify({
        token: 'old-dead-lock',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 300_000,
      })
      realFs.writeFileSync(racingStaleLock, staleLockContent, 'utf8')
      realFs.utimesSync(racingStaleLock, nowSec - 300, nowSec - 300)
      replaceLockBeforeTakeover = {
        lockPath: racingStaleLock,
        takeoverPath: `${racingStaleLock}.takeover.${staleLockId(staleLockContent)}.0`,
      }

      fsCache.writeToCache('trigger-safe-prune', { ok: true })

      assert.strictEqual(realFs.existsSync(lockedJson), true)
      assert.strictEqual(realFs.existsSync(racingJson), true)
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(racingJson, 'utf8')).data, { refreshed: true })
      assert.strictEqual(realFs.existsSync(racingStaleLock), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(racingStaleLock, 'utf8')).token, 'live-replacement')
    })

    it('lets waiters retry lock acquisition after pruning while still bypassing after a failed fetch', () => {
      useFakeClock()
      const fsCache = loadFsCache()

      // Case 1: active prune lock released without cache -> waiter retries lock acquisition and fills cache
      const prunedKey = 'waiter-after-prune'
      const prunedLockPath = fsCache.getLockPath(prunedKey)
      realFs.writeFileSync(prunedLockPath, JSON.stringify({
        token: 'pruner',
        purpose: 'prune',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))

      const prunedFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { filledAfterPrune: true })
        done(null, { filledAfterPrune: true })
      })
      const prunedDone = sinon.spy()

      fsCache.withCache(prunedKey, prunedFetch, prunedDone)
      sinon.assert.notCalled(prunedFetch)

      // Pruner deletes expired file and releases prune lock
      realFs.unlinkSync(prunedLockPath)
      clock.tick(30)

      sinon.assert.calledOnce(prunedFetch)
      assert.strictEqual(prunedFetch.firstCall.args[0], prunedKey)
      sinon.assert.calledOnceWithExactly(prunedDone, null, { filledAfterPrune: true })
      assert.deepStrictEqual(fsCache.readFromCache(prunedKey), { data: { filledAfterPrune: true } })

      // Case 2: abandoned prune lock is reclaimed after 10s
      const stalePruneKey = 'stale-prune-lock'
      const stalePruneLockPath = fsCache.getLockPath(stalePruneKey)
      realFs.writeFileSync(stalePruneLockPath, JSON.stringify({
        token: 'stuck-pruner',
        purpose: 'prune',
        pid: process.pid,
        host: os.hostname(),
        bootId: 'old-boot-before-reboot',
        timestamp: Date.now(),
      }))

      const stalePruneFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { recoveredPruneLock: true })
        done(null, { recoveredPruneLock: true })
      })
      const stalePruneDone = sinon.spy()

      fsCache.withCache(stalePruneKey, stalePruneFetch, stalePruneDone)
      clock.tick(8_000)
      sinon.assert.notCalled(stalePruneFetch)
      clock.tick(3_000)
      sinon.assert.calledOnce(stalePruneFetch)
      assert.strictEqual(stalePruneFetch.firstCall.args[0], stalePruneKey)
      sinon.assert.calledOnceWithExactly(stalePruneDone, null, { recoveredPruneLock: true })
      assert.strictEqual(realFs.existsSync(stalePruneLockPath), false)
      assert.deepStrictEqual(fsCache.readFromCache(stalePruneKey), { data: { recoveredPruneLock: true } })

      // Case 3: orphaned prune lock whose owner PID is confirmed dead on Linux is immediately taken over
      const deadPrunePid = 999_997
      sinon.stub(process, 'kill').callsFake((pid, sig) => {
        if (pid === deadPrunePid && sig === 0) {
          throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
        }
        return true
      })
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      try {
        const deadPruneCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') return 'boot-uuid-prune\n'
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })
        const deadPruneKey = 'dead-prune-lock'
        const deadPruneLockPath = deadPruneCache.getLockPath(deadPruneKey)
        realFs.writeFileSync(deadPruneLockPath, JSON.stringify({
          token: 'dead-pruner',
          purpose: 'prune',
          pid: deadPrunePid,
          host: os.hostname(),
          bootId: 'boot-uuid-prune',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const deadPruneFetch = sinon.spy((cacheKey, done) => {
          deadPruneCache.writeToCache(cacheKey, { recoveredDeadPrune: true })
          done(null, { recoveredDeadPrune: true })
        })
        const deadPruneDone = sinon.spy()

        deadPruneCache.withCache(deadPruneKey, deadPruneFetch, deadPruneDone)
        sinon.assert.calledOnce(deadPruneFetch)
        assert.strictEqual(deadPruneFetch.firstCall.args[0], deadPruneKey)
        sinon.assert.calledOnceWithExactly(deadPruneDone, null, { recoveredDeadPrune: true })
        assert.deepStrictEqual(deadPruneCache.readFromCache(deadPruneKey), { data: { recoveredDeadPrune: true } })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })

    it('rotates the pruning cursor so expired files beyond the 200-entry window are pruned', () => {
      useFakeClock()
      const freshNames = Array.from({ length: 204 }, (_, idx) => `dd-fresh-${String(idx).padStart(3, '0')}.json`)
      const expiredTailName = 'dd-expired-tail.json'
      const orderedEntries = [...freshNames.slice(0, 200), expiredTailName, ...freshNames.slice(200)]

      const randomStub = sinon.stub(Math, 'random').returns(0)
      try {
        const fsCache = loadFsCache({
          fs: {
            readdirSync: () => orderedEntries,
          },
        })

        const cacheDir = fsCache.getCacheDir()
        realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
        const nowSec = Math.floor(Date.now() / 1000)
        const expiredTailPath = path.join(cacheDir, expiredTailName)
        realFs.writeFileSync(
          expiredTailPath,
          JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { old: true } }),
          'utf8'
        )
        realFs.utimesSync(expiredTailPath, nowSec - 4000, nowSec - 4000)

        // Pass 1 starts at index 0 and scans 0..199, leaving index 200 untouched
        fsCache.writeToCache('trigger-cursor-1', { ok: true })
        assert.strictEqual(realFs.existsSync(expiredTailPath), true)

        // Pass 2 advances the cursor to index 200 and prunes the expired tail entry
        clock.tick(5 * 60 * 1000 + 1)
        fsCache.writeToCache('trigger-cursor-2', { ok: true })
        assert.strictEqual(realFs.existsSync(expiredTailPath), false)

        // A fresh process picks a random initial offset so tail entries can be pruned on the first pass
        randomStub.returns(0.98)
        const secondCache = loadFsCache({
          fs: {
            readdirSync: () => orderedEntries,
          },
        })
        const nowSec2 = Math.floor(Date.now() / 1000)
        realFs.writeFileSync(
          expiredTailPath,
          JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { old: true } }),
          'utf8'
        )
        realFs.utimesSync(expiredTailPath, nowSec2 - 4000, nowSec2 - 4000)

        secondCache.writeToCache('trigger-random-start', { ok: true })
        assert.strictEqual(realFs.existsSync(expiredTailPath), false)
      } finally {
        randomStub.restore()
      }
    })

    it('prevents a stalled owner from unlinking or refreshing an expired lock while a takeover is active', () => {
      useFakeClock()
      const fsCache = loadFsCache()

      // Case 1: stalled owner wakes up while pruner/takeover holds the takeover marker -> must NOT unlink lock
      const contendedKey = 'stalled-owner-contended'
      const contendedLockPath = fsCache.getLockPath(contendedKey)
      let completeContendedFetch
      const contendedDone = sinon.spy()

      fsCache.withCache(
        contendedKey,
        (cacheKey, done) => {
          completeContendedFetch = () => done(null, { stalled: true })
        },
        contendedDone
      )
      const originalLockContent = realFs.readFileSync(contendedLockPath, 'utf8')

      // Simulate process freeze past CACHE_LOCK_TIMEOUT_MS without prior heartbeats firing
      clock.setSystemTime(Date.now() + 250_000)

      // Heartbeat firing after expiry must stop without refreshing the expired lock
      clock.tick(30_000)
      assert.strictEqual(realFs.readFileSync(contendedLockPath, 'utf8'), originalLockContent)

      // Active takeover marker held by pruning or stale-lock takeover
      const takeoverPath = `${contendedLockPath}.takeover.${staleLockId(originalLockContent)}.0`
      realFs.writeFileSync(takeoverPath, JSON.stringify({
        token: 'pruner-takeover',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }), 'utf8')

      // Stalled owner completes and attempts release: must NOT unlink lockPath while takeover marker is active
      completeContendedFetch()
      sinon.assert.calledOnceWithExactly(contendedDone, null, { stalled: true })
      assert.strictEqual(realFs.existsSync(contendedLockPath), true)
      assert.strictEqual(realFs.readFileSync(contendedLockPath, 'utf8'), originalLockContent)
      realFs.unlinkSync(takeoverPath)

      // Case 2: stalled owner wakes up with NO active takeover -> serializes removal via takeover and cleans up
      const uncontendedKey = 'stalled-owner-uncontended'
      const uncontendedLockPath = fsCache.getLockPath(uncontendedKey)
      let completeUncontendedFetch
      const uncontendedDone = sinon.spy()

      fsCache.withCache(
        uncontendedKey,
        (cacheKey, done) => {
          completeUncontendedFetch = () => done(null, { cleaned: true })
        },
        uncontendedDone
      )
      const uncontendedContent = realFs.readFileSync(uncontendedLockPath, 'utf8')

      clock.setSystemTime(Date.now() + 250_000)
      completeUncontendedFetch()

      sinon.assert.calledOnceWithExactly(uncontendedDone, null, { cleaned: true })
      assert.strictEqual(realFs.existsSync(uncontendedLockPath), false)
      assert.strictEqual(
        realFs.existsSync(`${uncontendedLockPath}.takeover.${staleLockId(uncontendedContent)}.0`),
        false
      )
    })

    it('prevents a stalled pruner from deleting a fresh cache entry written after prune-lock expiry', () => {
      useFakeClock()
      const lstatCounts = new Map()
      const stalls = {}

      const fsCache = loadFsCache({
        fs: {
          lstatSync: (target) => {
            const stats = realFs.lstatSync(target)
            const count = (lstatCounts.get(target) || 0) + 1
            lstatCounts.set(target, count)

            // Second lstatSync runs inside pruneExpiredCacheFile while holding the prune lock
            if (stalls.target && target === stalls.target.jsonPath && count === 2) {
              // Simulate pruner stalling past the prune lock timeout while another worker
              // takes over the lock and writes a fresh cache entry
              clock.tick(6_000)
              realFs.writeFileSync(stalls.target.lockPath, JSON.stringify({
                token: 'replacement-worker',
                pid: process.pid,
                host: os.hostname(),
                timestamp: Date.now(),
              }), 'utf8')
              realFs.writeFileSync(stalls.target.jsonPath, JSON.stringify({
                timestamp: Date.now(),
                data: { freshAfterPruneStall: true },
              }), 'utf8')
            } else if (stalls.nearExpiry && target === stalls.nearExpiry.jsonPath && count === 2) {
              // Simulate pruner stalling past the 2.5s safe lease window even before takeover occurs
              clock.tick(2_600)
            }

            return stats
          },
        },
      })

      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const nowSec = Math.floor(Date.now() / 1000)

      // Case 1: pruner loses its prune lock after lstatSync -> must NOT unlink the fresh replacement entry
      const targetJson = path.join(cacheDir, 'dd-stalled-pruner-target.json')
      const targetLock = path.join(cacheDir, 'dd-stalled-pruner-target.lock')
      realFs.writeFileSync(targetJson, JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { v: 1 } }), 'utf8')
      realFs.utimesSync(targetJson, nowSec - 4000, nowSec - 4000)
      stalls.target = { jsonPath: targetJson, lockPath: targetLock }

      // Case 2: pruner stalls past the 2.5s safe write window before takeover -> must abort before unlinking
      const nearExpiryJson = path.join(cacheDir, 'dd-stalled-pruner-window.json')
      realFs.writeFileSync(
        nearExpiryJson,
        JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { v: 1 } }),
        'utf8'
      )
      realFs.utimesSync(nearExpiryJson, nowSec - 4000, nowSec - 4000)
      stalls.nearExpiry = { jsonPath: nearExpiryJson }

      fsCache.writeToCache('trigger-stalled-pruner', { ok: true })

      assert.strictEqual(realFs.existsSync(targetJson), true)
      assert.deepStrictEqual(
        JSON.parse(realFs.readFileSync(targetJson, 'utf8')).data,
        { freshAfterPruneStall: true }
      )
      assert.strictEqual(JSON.parse(realFs.readFileSync(targetLock, 'utf8')).token, 'replacement-worker')
      assert.strictEqual(realFs.existsSync(nearExpiryJson), true)
    })

    it('preserves valid cache entries when pruning abandoned stale locks and during takeover', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: worker published a fresh cache entry and exited before releasing its lock
      const abandonedKey = 'abandoned-lock-fresh-cache'
      const abandonedJsonPath = fsCache.getCachePath(abandonedKey)
      const abandonedLockPath = fsCache.getLockPath(abandonedKey)
      const fiveMinutesAgoMs = Date.now() - 5 * 60 * 1000
      const fiveMinutesAgoSec = Math.floor(fiveMinutesAgoMs / 1000)

      realFs.writeFileSync(abandonedJsonPath, JSON.stringify({
        timestamp: fiveMinutesAgoMs,
        data: { preserved: true },
      }), 'utf8')
      realFs.utimesSync(abandonedJsonPath, fiveMinutesAgoSec, fiveMinutesAgoSec)
      realFs.writeFileSync(abandonedLockPath, JSON.stringify({
        token: 'crashed-after-write',
        pid: process.pid,
        host: os.hostname(),
        timestamp: fiveMinutesAgoMs,
      }), 'utf8')
      realFs.utimesSync(abandonedLockPath, fiveMinutesAgoSec, fiveMinutesAgoSec)

      // Background pruning cleans up the abandoned lock while preserving the valid cache entry
      fsCache.writeToCache('trigger-preserve-cache-1', { ok: true })
      assert.strictEqual(realFs.existsSync(abandonedLockPath), false)
      assert.deepStrictEqual(fsCache.readFromCache(abandonedKey), { data: { preserved: true } })

      const hitFetch = sinon.spy()
      const hitDone = sinon.spy()
      fsCache.withCache(abandonedKey, hitFetch, hitDone)
      sinon.assert.notCalled(hitFetch)
      sinon.assert.calledOnceWithExactly(hitDone, null, { preserved: true })

      // Case 2: cache entry published right as a waiter enters stale-lock takeover is returned
      // without starting a duplicate fetch
      const raceKey = 'takeover-race-published-cache'
      let publishedDuringTakeover = false
      const raceCache = loadFsCache({
        fs: {
          linkSync: (src, dest) => {
            const res = realFs.linkSync(src, dest)
            if (!publishedDuringTakeover && dest.includes(`dd-${raceKey}.lock.takeover.`)) {
              publishedDuringTakeover = true
              realFs.writeFileSync(path.join(cacheDir, `dd-${raceKey}.json`), JSON.stringify({
                timestamp: Date.now(),
                data: { publishedBeforeTakeover: true },
              }), 'utf8')
            }
            return res
          },
        },
      })
      const raceLockPath = raceCache.getLockPath(raceKey)
      realFs.writeFileSync(raceLockPath, JSON.stringify({
        token: 'expiring-owner',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 180_000,
      }), 'utf8')

      const raceFetch = sinon.spy()
      const raceDone = sinon.spy()
      raceCache.withCache(raceKey, raceFetch, raceDone)
      assert.strictEqual(publishedDuringTakeover, true)
      sinon.assert.notCalled(raceFetch)
      sinon.assert.calledOnceWithExactly(raceDone, null, { publishedBeforeTakeover: true })
      assert.deepStrictEqual(raceCache.readFromCache(raceKey), { data: { publishedBeforeTakeover: true } })
    })
  })

  describe('atomic locks, token ownership, and crash recovery', () => {
    it('acquires lock via linkSync with JSON payload and falls back to openSync on ENOTSUP or ENOSYS', () => {
      const linkSpy = sinon.spy((...args) => realFs.linkSync(...args))
      const fsCache = loadFsCache({ fs: { linkSync: linkSpy } })

      let lockContent
      const onAtomicDone = sinon.spy()
      fsCache.withCache(
        'atomic-link',
        (cacheKey, cb) => {
          lockContent = JSON.parse(realFs.readFileSync(fsCache.getLockPath(cacheKey), 'utf8'))
          fsCache.writeToCache(cacheKey, { ok: 1 })
          cb(null, { ok: 1 })
        },
        onAtomicDone
      )
      sinon.assert.calledOnceWithExactly(onAtomicDone, null, { ok: 1 })

      sinon.assert.calledOnce(linkSpy)
      assert.strictEqual(typeof lockContent.token, 'string')
      assert.strictEqual(lockContent.pid, process.pid)
      assert.strictEqual(lockContent.host, os.hostname())
      assert.strictEqual(Number.isSafeInteger(lockContent.timestamp), true)
      assert.strictEqual(realFs.existsSync(fsCache.getLockPath('atomic-link')), false)

      // Fallback when hard links are unsupported
      for (const code of ['ENOTSUP', 'ENOSYS']) {
        const openSpy = sinon.spy((...args) => realFs.openSync(...args))
        const fallbackCache = loadFsCache({
          fs: {
            linkSync: () => {
              throw Object.assign(new Error('not supported'), { code })
            },
            openSync: openSpy,
          },
        })

        const onFallbackDone = sinon.spy()
        fallbackCache.withCache(
          `open-fallback-${code}`,
          (cacheKey, cb) => {
            const parsed = JSON.parse(realFs.readFileSync(fallbackCache.getLockPath(cacheKey), 'utf8'))
            assert.strictEqual(typeof parsed.token, 'string')
            fallbackCache.writeToCache(cacheKey, { fallback: code })
            cb(null, { fallback: code })
          },
          onFallbackDone
        )
        sinon.assert.calledOnceWithExactly(onFallbackDone, null, { fallback: code })
        sinon.assert.calledOnce(openSpy)
      }
    })

    it('honors a skew-aware grace window for empty and partial fallback locks before treating them as stale', () => {
      useFakeClock()
      const fsCache = loadFsCache()

      // Case 1: empty fallback lock stays active with 3s of clock skew (ahead or behind) and
      // only expires after TAKEOVER_LOCK_TIMEOUT_MS (10s)
      const emptyKey = 'empty-grace-skew'
      const emptyLockPath = fsCache.getLockPath(emptyKey)
      const skewedBehindSec = (Date.now() - 3_000) / 1000
      realFs.writeFileSync(emptyLockPath, '', 'utf8')
      realFs.utimesSync(emptyLockPath, skewedBehindSec, skewedBehindSec)

      const emptyFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { stolen: 'empty' })
        done(null, { stolen: 'empty' })
      })
      const onEmptyDone = sinon.spy()

      fsCache.withCache(emptyKey, emptyFetch, onEmptyDone)
      // At 3s skew + 6s elapsed (9s < 10s), empty lock is still initializing
      clock.tick(6_000)
      sinon.assert.notCalled(emptyFetch)

      // Past 10s total age, waiter treats it as stale and takes over
      clock.tick(1_500)
      sinon.assert.calledOnce(emptyFetch)
      sinon.assert.calledWithExactly(onEmptyDone, null, { stolen: 'empty' })

      // Case 2: empty fallback lock with +3s forward clock skew (within 5s MAX_CLOCK_SKEW_MS) stays active
      const emptyFutureKey = 'empty-grace-future-skew'
      const emptyFutureLockPath = fsCache.getLockPath(emptyFutureKey)
      const skewedAheadSec = (Date.now() + 3_000) / 1000
      realFs.writeFileSync(emptyFutureLockPath, '', 'utf8')
      realFs.utimesSync(emptyFutureLockPath, skewedAheadSec, skewedAheadSec)

      const emptyFutureFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { stolen: 'empty-future' })
        done(null, { stolen: 'empty-future' })
      })
      const onEmptyFutureDone = sinon.spy()

      fsCache.withCache(emptyFutureKey, emptyFutureFetch, onEmptyFutureDone)
      clock.tick(12_000)
      sinon.assert.notCalled(emptyFutureFetch)
      clock.tick(1_500)
      sinon.assert.calledOnce(emptyFutureFetch)
      sinon.assert.calledWithExactly(onEmptyFutureDone, null, { stolen: 'empty-future' })

      // Case 3: partial JSON payload written by O_CREAT|O_EXCL fallback also stays active across
      // the skew-aware grace period and is only taken over once expired
      const partialKey = 'partial-json-grace'
      const partialLockPath = fsCache.getLockPath(partialKey)
      const partialCreatedSec = (Date.now() - 3_000) / 1000
      realFs.writeFileSync(partialLockPath, '{"token":"in-progress', 'utf8')
      realFs.utimesSync(partialLockPath, partialCreatedSec, partialCreatedSec)

      const partialFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { stolen: 'partial' })
        done(null, { stolen: 'partial' })
      })
      const onPartialDone = sinon.spy()

      fsCache.withCache(partialKey, partialFetch, onPartialDone)
      clock.tick(6_000)
      sinon.assert.notCalled(partialFetch)

      clock.tick(1_500)
      sinon.assert.calledOnce(partialFetch)
      sinon.assert.calledWithExactly(onPartialDone, null, { stolen: 'partial' })

      // Case 4: partial JSON lock whose mtime exceeds +MAX_CLOCK_SKEW_MS is immediately stale
      const farFutureKey = 'partial-far-future'
      const farFutureLockPath = fsCache.getLockPath(farFutureKey)
      const farFutureSec = (Date.now() + 60_000) / 1000
      realFs.writeFileSync(farFutureLockPath, '{"token":"future', 'utf8')
      realFs.utimesSync(farFutureLockPath, farFutureSec, farFutureSec)

      const farFutureFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { stolen: 'far-future' })
        done(null, { stolen: 'far-future' })
      })
      const onFarFutureDone = sinon.spy()
      fsCache.withCache(farFutureKey, farFutureFetch, onFarFutureDone)
      sinon.assert.calledOnce(farFutureFetch)
      sinon.assert.calledWithExactly(onFarFutureDone, null, { stolen: 'far-future' })
    })

    it('does not allow heartbeat or completion to clobber or delete a lock taken over by another owner', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'token-ownership'
      const lockPath = fsCache.getLockPath(key)

      let completeFirstFetch
      const firstDone = sinon.spy()

      fsCache.withCache(
        key,
        (cacheKey, done) => {
          completeFirstFetch = () => done(null, { staleOwner: true })
        },
        firstDone
      )

      // Replace the lock with another owner's token
      const replacementLock = JSON.stringify({
        token: 'replacement-owner-token',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      })
      realFs.writeFileSync(lockPath, replacementLock, 'utf8')

      // Advance past multiple heartbeat intervals: old heartbeat must notice token mismatch and stop
      clock.tick(65_000)
      assert.strictEqual(realFs.readFileSync(lockPath, 'utf8'), replacementLock)

      // Completing the original fetch must NOT unlink the replacement owner's lock
      completeFirstFetch()
      sinon.assert.calledOnceWithExactly(firstDone, null, { staleOwner: true })
      assert.strictEqual(realFs.existsSync(lockPath), true)
      assert.strictEqual(realFs.readFileSync(lockPath, 'utf8'), replacementLock)
    })

    it('keeps lock heartbeat and exit cleanup active across transient EBUSY ownership read errors', () => {
      useFakeClock()
      const key = 'heartbeat-ebusy'
      const lockSuffix = `dd-${key}.lock`
      let lockReadAttempt = 0
      const fsCache = loadFsCache({
        fs: {
          readFileSync: (target, ...args) => {
            if (typeof target === 'string' && target.endsWith(lockSuffix)) {
              lockReadAttempt++
              // Fail the first ownership check on tick 1 and the pre-rename check on tick 2
              if (lockReadAttempt === 1 || lockReadAttempt === 3) {
                throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
              }
            }
            return realFs.readFileSync(target, ...args)
          },
        },
      })

      const targetLockPath = fsCache.getLockPath(key)
      const onDone = sinon.spy()

      fsCache.withCache(key, () => {}, onDone)
      const initialTimestamp = JSON.parse(realFs.readFileSync(targetLockPath, 'utf8')).timestamp

      // Tick 1 (30s): first ownership check hits EBUSY -> skips refresh without stopping heartbeat
      clock.tick(30_000)
      assert.strictEqual(JSON.parse(realFs.readFileSync(targetLockPath, 'utf8')).timestamp, initialTimestamp)

      // Tick 2 (60s): second ownership check (pre-rename) hits EBUSY -> skips rename without stopping heartbeat
      clock.tick(30_000)
      assert.strictEqual(JSON.parse(realFs.readFileSync(targetLockPath, 'utf8')).timestamp, initialTimestamp)

      // Tick 3 (90s): reads succeed -> heartbeat refreshes the lock timestamp
      clock.tick(30_000)
      const refreshedTimestamp = JSON.parse(realFs.readFileSync(targetLockPath, 'utf8')).timestamp
      assert.ok(refreshedTimestamp > initialTimestamp)

      // Lock must still be tracked for abnormal exit cleanup
      const exitListeners = process.listeners('exit').filter(fn => !initialExitListeners.has(fn))
      assert.strictEqual(exitListeners.length, 1)
      exitListeners[0]()
      assert.strictEqual(realFs.existsSync(targetLockPath), false)
    })

    it('cleans up heartbeat and releases lock if fetchFn throws synchronously', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'sync-throw'
      const lockPath = fsCache.getLockPath(key)
      const onDone = sinon.spy()
      const boom = new Error('sync boom')

      fsCache.withCache(
        key,
        () => {
          assert.strictEqual(realFs.existsSync(lockPath), true)
          throw boom
        },
        onDone
      )

      sinon.assert.calledOnceWithExactly(onDone, boom)
      assert.strictEqual(realFs.existsSync(lockPath), false)

      // Heartbeat must have been cleared so advancing timers never recreates the lock
      clock.tick(90_000)
      assert.strictEqual(realFs.existsSync(lockPath), false)
    })

    it('releases owned active locks on abnormal process exit without deleting other owners locks', () => {
      const fsCache = loadFsCache()
      const ownedKey = 'exit-owned'
      const stolenKey = 'exit-stolen'
      const ownedLockPath = fsCache.getLockPath(ownedKey)
      const stolenLockPath = fsCache.getLockPath(stolenKey)

      fsCache.withCache(ownedKey, () => {}, () => {})
      fsCache.withCache(stolenKey, () => {}, () => {})

      assert.strictEqual(realFs.existsSync(ownedLockPath), true)
      assert.strictEqual(realFs.existsSync(stolenLockPath), true)

      const otherLock = JSON.stringify({
        token: 'other-owner',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      })
      realFs.writeFileSync(stolenLockPath, otherLock, 'utf8')

      const addedListeners = process.listeners('exit').filter(fn => !initialExitListeners.has(fn))
      assert.strictEqual(addedListeners.length, 1)
      addedListeners[0]()

      assert.strictEqual(realFs.existsSync(ownedLockPath), false)
      assert.strictEqual(realFs.existsSync(stolenLockPath), true)
      assert.strictEqual(realFs.readFileSync(stolenLockPath, 'utf8'), otherLock)
    })

    it('releases populated fetch locks left behind by slow O_EXCL fallback writes after verifying token', () => {
      useFakeClock()

      // Case 1: O_EXCL fallback write takes 3_000ms (> 2_500ms write window) -> caller bypasses
      // and releases its populated lock so another worker acquires immediately without waiting 2m
      const key = 'slow-fallback-lock-cleanup'
      let slowedWrite = false
      const slowCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          writeSync: (fd, buf, offset, length, position) => {
            const bytes = realFs.writeSync(fd, buf, offset, length, position)
            if (!slowedWrite && Buffer.isBuffer(buf) && buf.toString('utf8').includes('"token"')) {
              slowedWrite = true
              clock.tick(3_000)
            }
            return bytes
          },
        },
      })
      const lockPath = slowCache.getLockPath(key)
      const slowDone = sinon.spy()
      slowCache.withCache(
        key,
        (cacheKey, done) => {
          // Exceeding writeDeadline caused acquireLockFile to return undefined and bypass cache
          assert.strictEqual(cacheKey, null)
          // Populated lock must already have been released by acquireLockFile
          assert.strictEqual(realFs.existsSync(lockPath), false)
          done(null, { bypassed: true })
        },
        slowDone
      )
      assert.strictEqual(slowedWrite, true)
      sinon.assert.calledOnceWithExactly(slowDone, null, { bypassed: true })

      // A second worker can immediately acquire the lock and populate the cache
      const peerCache = loadFsCache()
      const peerDone = sinon.spy()
      peerCache.withCache(
        key,
        (cacheKey, done) => {
          assert.strictEqual(cacheKey, key)
          peerCache.writeToCache(cacheKey, { cachedByPeer: true })
          done(null, { cachedByPeer: true })
        },
        peerDone
      )
      sinon.assert.calledOnceWithExactly(peerDone, null, { cachedByPeer: true })
      assert.deepStrictEqual(peerCache.readFromCache(key), { data: { cachedByPeer: true } })

      // Case 2: slow fallback write whose lock was already replaced by another owner's token
      // must NOT delete the other owner's lock during cleanup
      const stolenKey = 'slow-fallback-lock-replaced'
      const stolenLockPath = slowCache.getLockPath(stolenKey)
      const foreignLock = JSON.stringify({
        token: 'foreign-owner-token',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() + 10_000,
      })
      let replacedDuringWrite = false
      const slowStolenCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          writeSync: (fd, buf, offset, length, position) => {
            const bytes = realFs.writeSync(fd, buf, offset, length, position)
            if (!replacedDuringWrite && Buffer.isBuffer(buf) && buf.toString('utf8').includes('"token"')) {
              replacedDuringWrite = true
              clock.tick(3_000)
              realFs.writeFileSync(stolenLockPath, foreignLock, 'utf8')
            }
            return bytes
          },
        },
      })
      const stolenDone = sinon.spy()
      slowStolenCache.withCache(
        stolenKey,
        (cacheKey, done) => {
          assert.strictEqual(cacheKey, null)
          done(null, { bypassed: true })
        },
        stolenDone
      )
      assert.strictEqual(replacedDuringWrite, true)
      assert.strictEqual(realFs.existsSync(stolenLockPath), true)
      assert.strictEqual(realFs.readFileSync(stolenLockPath, 'utf8'), foreignLock)
    })
  })

  describe('dead PID detection, takeover serialization, failure cascades, and backoff', () => {
    it('immediately takes over a dead PID lock only when host and PID namespace identity can be verified', () => {
      useFakeClock()
      const deadPid = 999_999
      const killStub = sinon.stub(process, 'kill').callsFake((pid, sig) => {
        if (pid === deadPid && sig === 0) {
          throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
        }
        return true
      })

      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      try {
        // Case 1: Linux with verifiable boot_id and PID namespace -> probes PID and takes over immediately
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
        const linuxCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') return 'boot-uuid-1\n'
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })
        const linuxKey = 'dead-pid-linux'
        realFs.writeFileSync(linuxCache.getLockPath(linuxKey), JSON.stringify({
          token: 'dead-token',
          pid: deadPid,
          host: os.hostname(),
          bootId: 'boot-uuid-1',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const linuxFetch = sinon.spy((cacheKey, done) => {
          linuxCache.writeToCache(cacheKey, { recovered: true })
          done(null, { recovered: true })
        })
        const linuxDone = sinon.spy()

        linuxCache.withCache(linuxKey, linuxFetch, linuxDone)

        sinon.assert.calledWithExactly(killStub, deadPid, 0)
        sinon.assert.calledOnce(linuxFetch)
        sinon.assert.calledOnceWithExactly(linuxDone, null, { recovered: true })

        // Case 2: non-Linux host without verifiable boot_id/PID namespace -> must NOT probe PID,
        // falling back to lease expiry so shared directories across same-hostname runners never false-ESRCH
        killStub.resetHistory()
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
        const nonLinuxCache = loadFsCache()
        const nonLinuxKey = 'dead-pid-non-linux'
        realFs.writeFileSync(nonLinuxCache.getLockPath(nonLinuxKey), JSON.stringify({
          token: 'remote-same-hostname-owner',
          pid: deadPid,
          host: os.hostname(),
          timestamp: Date.now(),
        }))

        const nonLinuxFetch = sinon.spy((cacheKey, done) => {
          nonLinuxCache.writeToCache(cacheKey, { recoveredAfterLease: true })
          done(null, { recoveredAfterLease: true })
        })
        const nonLinuxDone = sinon.spy()

        nonLinuxCache.withCache(nonLinuxKey, nonLinuxFetch, nonLinuxDone)
        clock.tick(60_000)
        sinon.assert.notCalled(killStub)
        sinon.assert.notCalled(nonLinuxFetch)

        // Once the fresh lease passes 120s without heartbeat, waiter takes over via lease expiry
        clock.tick(61_000)
        sinon.assert.notCalled(killStub)
        sinon.assert.calledOnce(nonLinuxFetch)
        sinon.assert.calledOnceWithExactly(nonLinuxDone, null, { recoveredAfterLease: true })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })

    it('does not treat a lock as dead when host differs or process.kill throws EPERM', () => {
      useFakeClock()
      const killStub = sinon.stub(process, 'kill').callsFake(() => {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
      })

      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      try {
        const fsCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') return 'boot-uuid-eperm\n'
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })

        // Different host
        const remoteKey = 'remote-host-lock'
        realFs.writeFileSync(fsCache.getLockPath(remoteKey), JSON.stringify({
          token: 'remote',
          pid: 888_888,
          host: 'different-host.example',
          bootId: 'boot-uuid-eperm',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const remoteFetch = sinon.spy()
        const remoteDone = sinon.spy()
        fsCache.withCache(remoteKey, remoteFetch, remoteDone)
        clock.tick(100)
        sinon.assert.notCalled(killStub)
        sinon.assert.notCalled(remoteFetch)
        fsCache.writeToCache(remoteKey, { fromRemote: true })
        clock.tick(500)
        sinon.assert.calledOnceWithExactly(remoteDone, null, { fromRemote: true })

        // Same host, boot_id, and PID namespace, but EPERM (process alive, owned by another user)
        const epermKey = 'eperm-lock'
        realFs.writeFileSync(fsCache.getLockPath(epermKey), JSON.stringify({
          token: 'eperm',
          pid: 777_777,
          host: os.hostname(),
          bootId: 'boot-uuid-eperm',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const epermFetch = sinon.spy()
        const epermDone = sinon.spy()
        fsCache.withCache(epermKey, epermFetch, epermDone)
        clock.tick(100)
        sinon.assert.calledWithExactly(killStub, 777_777, 0)
        sinon.assert.notCalled(epermFetch)
        fsCache.writeToCache(epermKey, { fromAlivePid: true })
        clock.tick(500)
        sinon.assert.calledOnceWithExactly(epermDone, null, { fromAlivePid: true })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })

    it('verifies Linux kernel boot_id before probing a lock owner PID', () => {
      useFakeClock()
      const deadPid = 999_996
      const killStub = sinon.stub(process, 'kill').callsFake((pid, sig) => {
        if (pid === deadPid && sig === 0) {
          throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
        }
        return true
      })

      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      try {
        // Case 1: same hostname and PID namespace inode, different Linux boot_id -> must NOT probe PID
        const bootCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') return 'boot-host-a\n'
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })
        const otherBootKey = 'linux-other-boot'
        realFs.writeFileSync(bootCache.getLockPath(otherBootKey), JSON.stringify({
          token: 'remote-linux',
          pid: deadPid,
          host: os.hostname(),
          bootId: 'boot-host-b',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const otherBootFetch = sinon.spy()
        const otherBootDone = sinon.spy()
        bootCache.withCache(otherBootKey, otherBootFetch, otherBootDone)
        clock.tick(100)
        sinon.assert.notCalled(otherBootFetch)
        sinon.assert.notCalled(killStub)
        bootCache.writeToCache(otherBootKey, { fromOtherKernel: true })
        clock.tick(500)
        sinon.assert.calledOnceWithExactly(otherBootDone, null, { fromOtherKernel: true })

        // Case 2: boot_id unavailable -> falls back to lease expiry without probing PID
        const noBootCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' })
              }
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })
        const noBootKey = 'linux-no-boot-id'
        realFs.writeFileSync(noBootCache.getLockPath(noBootKey), JSON.stringify({
          token: 'no-boot-lock',
          pid: deadPid,
          host: os.hostname(),
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const noBootFetch = sinon.spy()
        const noBootDone = sinon.spy()
        noBootCache.withCache(noBootKey, noBootFetch, noBootDone)
        clock.tick(100)
        sinon.assert.notCalled(noBootFetch)
        sinon.assert.notCalled(killStub)
        noBootCache.writeToCache(noBootKey, { fallbackOk: true })
        clock.tick(500)
        sinon.assert.calledOnceWithExactly(noBootDone, null, { fallbackOk: true })

        // Case 3: matching host, boot_id, and PID namespace -> probes PID and recovers immediately
        const sameBootKey = 'linux-same-boot'
        realFs.writeFileSync(bootCache.getLockPath(sameBootKey), JSON.stringify({
          token: 'dead-local-linux',
          pid: deadPid,
          host: os.hostname(),
          bootId: 'boot-host-a',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))

        const sameBootFetch = sinon.spy((cacheKey, done) => {
          bootCache.writeToCache(cacheKey, { recoveredSameBoot: true })
          done(null, { recoveredSameBoot: true })
        })
        const sameBootDone = sinon.spy()
        bootCache.withCache(sameBootKey, sameBootFetch, sameBootDone)
        sinon.assert.calledOnce(sameBootFetch)
        sinon.assert.calledOnceWithExactly(sameBootDone, null, { recoveredSameBoot: true })
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })

    it('serializes stale lock takeover behind a .takeover lock and recovers when .takeover is stale', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'takeover-serialized'
      const lockPath = fsCache.getLockPath(key)
      const staleMainContent = JSON.stringify({
        token: 'stale-main',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 180_000,
      })
      const takeoverPath = `${lockPath}.takeover.${staleLockId(staleMainContent)}.0`

      // Stale main lock + active takeover lock held by another host whose clock is 4s behind ours
      realFs.writeFileSync(lockPath, staleMainContent)
      realFs.writeFileSync(takeoverPath, JSON.stringify({
        token: 'active-takeover',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 4_000,
      }))

      const fetchFn = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { wonTakeover: true })
        done(null, { wonTakeover: true })
      })
      const onDone = sinon.spy()

      fsCache.withCache(key, fetchFn, onDone)

      // Even with 4s of clock skew + 3s elapsed (apparent age 7s, well past the 2.5s write window),
      // the generation 0 takeover marker stays active (<= 10_000ms) so the waiter remains contended
      clock.tick(3_000)
      sinon.assert.notCalled(fetchFn)

      // Once generation 0's apparent age exceeds 10_000ms, waiter advances to generation 1,
      // replaces the stale main lock, and cleans up the dead prior generation afterward
      clock.tick(4_000)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(onDone, null, { wonTakeover: true })
      assert.strictEqual(realFs.existsSync(takeoverPath), false)
      assert.strictEqual(realFs.existsSync(`${lockPath}.takeover.${staleLockId(staleMainContent)}.1`), false)

      // Empty takeover marker created on exclusive-create fallback also stays active through 4s skew
      const emptyKey = 'takeover-empty-skew'
      const emptyLockPath = fsCache.getLockPath(emptyKey)
      const emptyMainContent = JSON.stringify({
        token: 'stale-empty-main',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 180_000,
      })
      const emptyTakeoverPath = `${emptyLockPath}.takeover.${staleLockId(emptyMainContent)}.0`
      realFs.writeFileSync(emptyLockPath, emptyMainContent)
      realFs.writeFileSync(emptyTakeoverPath, '')
      const skewedSec = (Date.now() - 4_000) / 1000
      realFs.utimesSync(emptyTakeoverPath, skewedSec, skewedSec)

      const emptyFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { wonEmptyTakeover: true })
        done(null, { wonEmptyTakeover: true })
      })
      const emptyDone = sinon.spy()

      fsCache.withCache(emptyKey, emptyFetch, emptyDone)
      clock.tick(3_000)
      sinon.assert.notCalled(emptyFetch)

      clock.tick(4_000)
      sinon.assert.calledOnce(emptyFetch)
      sinon.assert.calledOnceWithExactly(emptyDone, null, { wonEmptyTakeover: true })
      assert.strictEqual(realFs.existsSync(emptyTakeoverPath), false)
    })

    it('advances takeover generation without unlinking an existing marker during stale-marker recovery', () => {
      useFakeClock()
      const unlinkedBeforeFetch = []
      const linkDestinations = []
      const fsCache = loadFsCache({
        fs: {
          linkSync: (src, dest) => {
            linkDestinations.push(dest)
            return realFs.linkSync(src, dest)
          },
          unlinkSync: (target) => {
            unlinkedBeforeFetch.push(target)
            return realFs.unlinkSync(target)
          },
        },
      })

      const key = 'takeover-generation-race'
      const lockPath = fsCache.getLockPath(key)
      const staleMainContent = JSON.stringify({
        token: 'stale-main',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 180_000,
      })
      const id = staleLockId(staleMainContent)
      const gen0Path = `${lockPath}.takeover.${id}.0`
      const gen1Path = `${lockPath}.takeover.${id}.1`
      const gen2Path = `${lockPath}.takeover.${id}.2`

      // Generation 0 is stale, and another winner already holds a fresh generation 1 marker
      realFs.writeFileSync(lockPath, staleMainContent)
      realFs.writeFileSync(gen0Path, JSON.stringify({
        token: 'dead-gen0',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 15_000,
      }))
      realFs.writeFileSync(gen1Path, JSON.stringify({
        token: 'live-gen1',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))

      const fetchFn = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { recoveredGen2: true })
        done(null, { recoveredGen2: true })
      })
      const onDone = sinon.spy()

      fsCache.withCache(key, fetchFn, onDone)

      // Waiter sees active gen1 and must NOT unlink gen0 or gen1
      clock.tick(8_000)
      sinon.assert.notCalled(fetchFn)
      assert.strictEqual(realFs.existsSync(gen0Path), true)
      assert.strictEqual(realFs.existsSync(gen1Path), true)
      assert.strictEqual(unlinkedBeforeFetch.includes(gen0Path), false)
      assert.strictEqual(unlinkedBeforeFetch.includes(gen1Path), false)

      // Once gen1 also expires, waiter atomically acquires gen2 (never unlinking gen0/gen1 first)
      clock.tick(3_000)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(onDone, null, { recoveredGen2: true })
      assert.strictEqual(linkDestinations.includes(gen2Path), true)
      assert.strictEqual(realFs.existsSync(gen0Path), false)
      assert.strictEqual(realFs.existsSync(gen1Path), false)
      assert.strictEqual(realFs.existsSync(gen2Path), false)
    })

    it('bypasses cache when all eight takeover slots are exhausted', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'exhausted-takeover-bypass'
      const lockPath = fsCache.getLockPath(key)
      const staleContent = JSON.stringify({
        token: 'crashed-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now() - 300_000,
      })
      const id = staleLockId(staleContent)
      realFs.writeFileSync(lockPath, staleContent, 'utf8')
      for (let gen = 0; gen < 8; gen++) {
        realFs.writeFileSync(`${lockPath}.takeover.${id}.${gen}`, JSON.stringify({
          token: `dead-${gen}`,
          pid: process.pid,
          host: 'other-host',
          timestamp: Date.now() - 300_000,
        }), 'utf8')
      }

      const fetchFn = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, null)
        done(null, { bypassed: true })
      })
      const onDone = sinon.spy()

      fsCache.withCache(key, fetchFn, onDone)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(onDone, null, { bypassed: true })
    })

    it('bypasses cache immediately when lock disappears without cache, unless .takeover is active', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const key = 'missing-lock-bypass'
      const lockPath = fsCache.getLockPath(key)
      const holderContent = JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      })
      const takeoverPath = `${lockPath}.takeover.${staleLockId(holderContent)}.0`

      realFs.writeFileSync(lockPath, holderContent)

      const fetchFn = sinon.spy((cacheKey, done) => {
        done(null, { bypassedKey: cacheKey })
      })
      const onDone = sinon.spy()

      fsCache.withCache(key, fetchFn, onDone)
      sinon.assert.notCalled(fetchFn)

      // Simulate takeover in progress while main lock is temporarily absent: waiter should keep polling
      realFs.writeFileSync(takeoverPath, JSON.stringify({
        token: 'taking-over',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))
      realFs.unlinkSync(lockPath)
      clock.tick(30)
      sinon.assert.notCalled(fetchFn)

      // Once .takeover is gone and no cache exists, waiter bypasses immediately without re-locking
      realFs.unlinkSync(takeoverPath)
      clock.tick(60)
      sinon.assert.calledOnce(fetchFn)
      assert.strictEqual(fetchFn.firstCall.args[0], null)
      sinon.assert.calledOnceWithExactly(onDone, null, { bypassedKey: null })
    })

    it('recovers orphaned .takeover lock when main lock is missing after expiry or dead PID', () => {
      useFakeClock()
      const deadPid = 999_998
      sinon.stub(process, 'kill').callsFake((pid, sig) => {
        if (pid === deadPid && sig === 0) {
          throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
        }
        return true
      })

      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      try {
        const fsCache = loadFsCache({
          fs: {
            readFileSync: (target, ...args) => {
              if (target === '/proc/sys/kernel/random/boot_id') return 'boot-uuid-2\n'
              return realFs.readFileSync(target, ...args)
            },
            readlinkSync: (target) => {
              if (target === '/proc/self/ns/pid') return 'pid:[4026531836]'
              return realFs.readlinkSync(target)
            },
          },
        })

        // Case 1: main lock unlinked and orphaned .takeover expires after 10s (well before 120s deadline)
        const expiredKey = 'orphaned-takeover-expired'
        const expiredLockPath = fsCache.getLockPath(expiredKey)
        const expiredHolderContent = JSON.stringify({
          token: 'holder',
          pid: process.pid,
          host: os.hostname(),
          timestamp: Date.now(),
        })
        const expiredTakeoverPath = `${expiredLockPath}.takeover.${staleLockId(expiredHolderContent)}.0`

        realFs.writeFileSync(expiredLockPath, expiredHolderContent)

        const expiredFetch = sinon.spy((cacheKey, done) => {
          fsCache.writeToCache(cacheKey, { recoveredAfterExpiry: true })
          done(null, { recoveredAfterExpiry: true })
        })
        const expiredDone = sinon.spy()

        fsCache.withCache(expiredKey, expiredFetch, expiredDone)
        sinon.assert.notCalled(expiredFetch)

        // Takeover process acquires .takeover, unlinks main lock, and stalls/dies
        realFs.writeFileSync(expiredTakeoverPath, JSON.stringify({
          token: 'orphaned-takeover',
          pid: process.pid,
          host: os.hostname(),
          timestamp: Date.now(),
        }))
        realFs.unlinkSync(expiredLockPath)

        // Within the 10s takeover timeout, waiter keeps polling
        clock.tick(8_000)
        sinon.assert.notCalled(expiredFetch)

        // Once .takeover passes 10_000ms, waiter recovers takeover instead of stalling to 120s
        clock.tick(3_000)
        sinon.assert.calledOnce(expiredFetch)
        assert.strictEqual(expiredFetch.firstCall.args[0], expiredKey)
        sinon.assert.calledOnceWithExactly(expiredDone, null, { recoveredAfterExpiry: true })
        assert.strictEqual(realFs.existsSync(expiredTakeoverPath), false)

        // Case 2: main lock unlinked and orphaned .takeover belongs to a dead PID -> immediate recovery
        const deadKey = 'orphaned-takeover-dead-pid'
        const deadLockPath = fsCache.getLockPath(deadKey)
        const deadHolderContent = JSON.stringify({
          token: 'holder',
          pid: process.pid,
          host: os.hostname(),
          timestamp: Date.now(),
        })
        const deadTakeoverPath = `${deadLockPath}.takeover.${staleLockId(deadHolderContent)}.0`

        realFs.writeFileSync(deadLockPath, deadHolderContent)

        const deadFetch = sinon.spy((cacheKey, done) => {
          fsCache.writeToCache(cacheKey, { recoveredDeadTakeover: true })
          done(null, { recoveredDeadTakeover: true })
        })
        const deadDone = sinon.spy()

        fsCache.withCache(deadKey, deadFetch, deadDone)
        sinon.assert.notCalled(deadFetch)

        realFs.writeFileSync(deadTakeoverPath, JSON.stringify({
          token: 'dead-takeover',
          pid: deadPid,
          host: os.hostname(),
          bootId: 'boot-uuid-2',
          ns: 'pid:[4026531836]',
          timestamp: Date.now(),
        }))
        realFs.unlinkSync(deadLockPath)

        clock.tick(50)
        sinon.assert.calledOnce(deadFetch)
        assert.strictEqual(deadFetch.firstCall.args[0], deadKey)
        sinon.assert.calledOnceWithExactly(deadDone, null, { recoveredDeadTakeover: true })
        assert.strictEqual(realFs.existsSync(deadTakeoverPath), false)
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
      }
    })

    it('uses fast adaptive polling for cache hits and monotonic deadline immune to clock jumps', () => {
      useFakeClock()
      const fsCache = loadFsCache()

      // Fast adaptive polling (< 30ms instead of 200ms)
      const fastKey = 'fast-poll'
      realFs.writeFileSync(fsCache.getLockPath(fastKey), JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))

      const fastDone = sinon.spy()
      fsCache.withCache(fastKey, sinon.spy(), fastDone)
      fsCache.writeToCache(fastKey, { fast: true })
      clock.tick(25)
      sinon.assert.calledOnceWithExactly(fastDone, null, { fast: true })

      // Monotonic deadline: wall clock moving backward must not delay the 120s timeout
      const skewKey = 'monotonic-deadline'
      const skewLockPath = fsCache.getLockPath(skewKey)
      realFs.writeFileSync(skewLockPath, JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))

      const skewFetch = sinon.spy((cacheKey, done) => done(null, { timedOut: true, cacheKey }))
      const skewDone = sinon.spy()
      fsCache.withCache(skewKey, skewFetch, skewDone)

      // Step wall-clock Date.now() backward by 10 minutes while keeping lock refreshed
      clock.tick(30_000)
      clock.setSystemTime(Date.now() - 10 * 60 * 1000)
      realFs.writeFileSync(skewLockPath, JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))
      clock.tick(30_000)
      realFs.writeFileSync(skewLockPath, JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))
      clock.tick(30_000)
      realFs.writeFileSync(skewLockPath, JSON.stringify({
        token: 'holder',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }))
      sinon.assert.notCalled(skewFetch)

      // Reaching 120_000ms monotonic elapsed time triggers timeout despite backward Date.now jump
      clock.tick(30_500)
      sinon.assert.calledOnce(skewFetch)
      sinon.assert.calledOnceWithExactly(skewDone, null, { timedOut: true, cacheKey: null })
    })
  })

  describe('in-process coalescing', () => {
    it('coalesces concurrent callers for the same cache key and isolates throwing waiters', () => {
      const fsCache = loadFsCache()
      const key = 'coalesce-key'

      let resolveFetch
      const fetchFn = sinon.spy((cacheKey, done) => {
        resolveFetch = () => {
          fsCache.writeToCache(cacheKey, { shared: 42 })
          done(null, { shared: 42 })
        }
      })

      const waiter1 = sinon.spy()
      const waiter2 = sinon.stub().throws(new Error('waiter2 crashed'))
      const waiter3 = sinon.spy()

      fsCache.withCache(key, fetchFn, waiter1)
      fsCache.withCache(key, fetchFn, waiter2)
      fsCache.withCache(key, fetchFn, waiter3)

      sinon.assert.calledOnce(fetchFn)

      assert.throws(() => resolveFetch(), { message: 'waiter2 crashed' })

      sinon.assert.calledOnceWithExactly(waiter1, null, { shared: 42 })
      sinon.assert.calledOnceWithExactly(waiter2, null, { shared: 42 })
      sinon.assert.calledOnceWithExactly(waiter3, null, { shared: 42 })

      // Subsequent call hits filesystem cache immediately
      const waiter4 = sinon.spy()
      fsCache.withCache(key, fetchFn, waiter4)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(waiter4, null, { shared: 42 })
    })

    it('keeps notifying coalesced cache waiters when callbacks throw null or undefined', () => {
      const fsCache = loadFsCache()

      // Case 1: first callback throws Error, subsequent callbacks throw null and undefined
      let resolveFetch1
      const fetchFn1 = sinon.spy((cacheKey, done) => {
        resolveFetch1 = () => done(null, { shared: 99 })
      })
      const trailingWaiter1 = sinon.spy()
      fsCache.withCache('coalesce-null-throw-1', fetchFn1, () => {
        throw new Error('first waiter boom')
      })
      fsCache.withCache('coalesce-null-throw-1', fetchFn1, () => {
        // eslint-disable-next-line no-throw-literal
        throw null
      })
      fsCache.withCache('coalesce-null-throw-1', fetchFn1, () => {
        // eslint-disable-next-line no-throw-literal
        throw undefined
      })
      fsCache.withCache('coalesce-null-throw-1', fetchFn1, trailingWaiter1)

      assert.throws(() => resolveFetch1(), { message: 'first waiter boom' })
      sinon.assert.calledOnceWithExactly(trailingWaiter1, null, { shared: 99 })

      // Case 2: first callback throws undefined, second throws null, third still receives result
      let resolveFetch2
      const fetchFn2 = sinon.spy((cacheKey, done) => {
        resolveFetch2 = () => done(null, { shared: 100 })
      })
      const trailingWaiter2 = sinon.spy()
      fsCache.withCache('coalesce-null-throw-2', fetchFn2, () => {
        // eslint-disable-next-line no-throw-literal
        throw undefined
      })
      fsCache.withCache('coalesce-null-throw-2', fetchFn2, () => {
        // eslint-disable-next-line no-throw-literal
        throw null
      })
      fsCache.withCache('coalesce-null-throw-2', fetchFn2, trailingWaiter2)

      let caught = 'not-thrown'
      try {
        resolveFetch2()
      } catch (err) {
        caught = err
      }
      assert.strictEqual(caught, undefined)
      sinon.assert.calledOnceWithExactly(trailingWaiter2, null, { shared: 100 })
    })

    it('enforces the two-minute cache wait deadline for coalesced callers', () => {
      useFakeClock()
      const fsCache = loadFsCache()

      // Case 1: slow leader exceeds 120s -> joined waiter bypasses at 120s and is not notified twice
      const slowKey = 'coalesce-wait-timeout'
      let finishLeader
      const leaderFetch = sinon.spy((cacheKey, done) => {
        finishLeader = () => {
          fsCache.writeToCache(cacheKey, { fromLeader: true })
          done(null, { fromLeader: true })
        }
      })
      const waiterFetch = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, null)
        done(null, { fromBypass: true })
      })
      const leaderDone = sinon.spy()
      const waiterDone = sinon.spy()

      fsCache.withCache(slowKey, leaderFetch, leaderDone)
      fsCache.withCache(slowKey, waiterFetch, waiterDone)

      clock.tick(119_999)
      sinon.assert.notCalled(waiterFetch)
      sinon.assert.notCalled(waiterDone)

      clock.tick(1)
      sinon.assert.calledOnce(waiterFetch)
      sinon.assert.calledOnceWithExactly(waiterDone, null, { fromBypass: true })
      sinon.assert.notCalled(leaderDone)

      // Leader settling later must not invoke the already-timed-out waiter again
      clock.tick(30_000)
      finishLeader()
      sinon.assert.calledOnceWithExactly(leaderDone, null, { fromLeader: true })
      sinon.assert.calledOnce(waiterDone)

      // Case 2: cache file appears right before deadline while leader has not settled -> serves cache hit
      const cachedKey = 'coalesce-cache-at-deadline'
      let finishCachedLeader
      const cachedLeaderFetch = sinon.spy((cacheKey, done) => {
        finishCachedLeader = () => done(null, { fromLeaderAfterCache: true })
      })
      const cachedWaiterFetch = sinon.spy()
      const cachedLeaderDone = sinon.spy()
      const cachedWaiterDone = sinon.spy()

      fsCache.withCache(cachedKey, cachedLeaderFetch, cachedLeaderDone)
      fsCache.withCache(cachedKey, cachedWaiterFetch, cachedWaiterDone)

      clock.tick(119_500)
      fsCache.writeToCache(cachedKey, { cachedAtDeadline: true })
      clock.tick(500)
      sinon.assert.notCalled(cachedWaiterFetch)
      sinon.assert.calledOnceWithExactly(cachedWaiterDone, null, { cachedAtDeadline: true })
      finishCachedLeader()
      sinon.assert.calledOnce(cachedWaiterDone)

      // Case 3: fast leader clears the joined waiter's timer so it never fires at 120s
      const fastKey = 'coalesce-fast-clears-timer'
      let finishFastLeader
      const fastLeaderFetch = sinon.spy((cacheKey, done) => {
        finishFastLeader = () => {
          fsCache.writeToCache(cacheKey, { fast: true })
          done(null, { fast: true })
        }
      })
      const fastWaiterFetch = sinon.spy()
      const fastLeaderDone = sinon.spy()
      const fastWaiterDone = sinon.spy()

      fsCache.withCache(fastKey, fastLeaderFetch, fastLeaderDone)
      fsCache.withCache(fastKey, fastWaiterFetch, fastWaiterDone)
      clock.tick(50)
      finishFastLeader()
      clock.tick(130_000)
      sinon.assert.notCalled(fastWaiterFetch)
      sinon.assert.calledOnceWithExactly(fastWaiterDone, null, { fast: true })
    })

    it('serves coalesced waiters from cache when a stalled leader fails after a peer caches a valid response', () => {
      useFakeClock()
      const leaderCache = loadFsCache()
      const peerCache = loadFsCache()

      // Case 1: peer publishes a valid replacement entry before the stalled leader errors ->
      // joined waiter receives the cached response instead of the leader's error
      const key = 'coalesce-error-fallback-to-cache'
      let failLeader
      const leaderDone = sinon.spy()
      const waiterDone = sinon.spy()
      const leaderErr = new Error('stalled leader request failed')
      const validate = data => Boolean(data && data.valid)

      leaderCache.withCache(
        key,
        (cacheKey, done) => {
          failLeader = () => done(leaderErr)
        },
        leaderDone,
        60_000,
        validate
      )
      leaderCache.withCache(key, sinon.spy(), waiterDone, 60_000, validate)

      peerCache.writeToCache(key, { from: 'peer', valid: true })
      failLeader()

      sinon.assert.calledOnceWithExactly(leaderDone, leaderErr)
      sinon.assert.calledOnceWithExactly(waiterDone, null, { from: 'peer', valid: true })

      // Case 2: cached entry fails the waiter's validator -> joined waiter still receives the leader's error
      const invalidKey = 'coalesce-error-invalid-cache'
      let failInvalidLeader
      const invalidLeaderDone = sinon.spy()
      const invalidWaiterDone = sinon.spy()

      leaderCache.withCache(
        invalidKey,
        (cacheKey, done) => {
          failInvalidLeader = () => done(leaderErr)
        },
        invalidLeaderDone,
        60_000,
        validate
      )
      leaderCache.withCache(invalidKey, sinon.spy(), invalidWaiterDone, 60_000, validate)

      peerCache.writeToCache(invalidKey, { from: 'peer', valid: false })
      failInvalidLeader()

      sinon.assert.calledOnceWithExactly(invalidLeaderDone, leaderErr)
      sinon.assert.calledOnceWithExactly(invalidWaiterDone, leaderErr)
    })

    it('propagates exceptions thrown by synchronously invoked callbacks on locked and bypass paths', () => {
      const fsCache = loadFsCache()

      // Locked path: fetchFn invokes done synchronously and the completion callback throws
      const lockedKey = 'sync-callback-throw-locked'
      const lockedLockPath = fsCache.getLockPath(lockedKey)
      assert.throws(() => {
        fsCache.withCache(
          lockedKey,
          (cacheKey, done) => {
            fsCache.writeToCache(cacheKey, { ok: true })
            done(null, { ok: true })
          },
          () => {
            throw new Error('locked callback boom')
          }
        )
      }, { message: 'locked callback boom' })
      assert.strictEqual(realFs.existsSync(lockedLockPath), false)

      // Bypass path: lock creation fails, fetchFn invokes done synchronously, and callback throws
      const bypassCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
          },
        },
      })
      assert.throws(() => {
        bypassCache.withCache(
          'sync-callback-throw-bypass',
          (cacheKey, done) => {
            assert.strictEqual(cacheKey, null)
            done(null, { bypassed: true })
          },
          () => {
            throw new Error('bypass callback boom')
          }
        )
      }, { message: 'bypass callback boom' })
    })
  })
})
