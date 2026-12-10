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

function epochPath (cacheDir, name) {
  return path.join(cacheDir, 'dd-epoch', name)
}

function keyGenPath (cacheDir, key, gen) {
  return path.join(cacheDir, 'dd-gen', key, String(gen))
}

function writeEpochFile (cacheDir, name, content, mtimeSec) {
  const filePath = epochPath(cacheDir, name)
  realFs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  realFs.writeFileSync(filePath, content, 'utf8')
  if (mtimeSec !== undefined) {
    realFs.utimesSync(filePath, mtimeSec, mtimeSec)
  }
  return filePath
}

function writeKeyGenMarker (cacheDir, key, gen, mtimeSec) {
  const filePath = keyGenPath(cacheDir, key, gen)
  realFs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  realFs.writeFileSync(filePath, '', 'utf8')
  if (mtimeSec !== undefined) {
    realFs.utimesSync(filePath, mtimeSec, mtimeSec)
  }
  return filePath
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

      // Case 2: abandoned prune lock (e.g. after runner reboot or across PID namespaces) is reclaimed
      // after 10s by advancing the monotonic epoch so a resumed pruner cannot delete the fresh entry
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
      assert.strictEqual(
        realFs.existsSync(keyGenPath(fsCache.getCacheDir(), stalePruneKey, 1)),
        true
      )
      assert.strictEqual(
        realFs.existsSync(path.join(fsCache.getCacheDir(), `dd-${stalePruneKey}.g1.json`)),
        true
      )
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
        assert.strictEqual(
          realFs.existsSync(keyGenPath(deadPruneCache.getCacheDir(), deadPruneKey, 1)),
          true
        )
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
              // Simulate pruner stalling past the 5s prune lock timeout while another worker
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

      // Case 1: pruner loses its 5s prune lock after lstatSync -> must NOT unlink the fresh replacement entry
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

    it('advances generation when reclaiming a paused or reboot-abandoned prune lock', () => {
      useFakeClock()
      const paused = {}
      let workerFetch
      let workerDone
      let intercepted = false

      const fsCache = loadFsCache({
        fs: {
          unlinkSync: (target) => {
            if (!intercepted && paused.target && target === paused.target.jsonPath) {
              intercepted = true
              // Pruner already passed its final ownership check and pauses past the 10s prune lock expiry
              // right before executing unlinkSync(filePath).
              clock.tick(15_000)

              // Concurrent worker reclaims the expired prune lock, advances generation to 1, and publishes
              // its fresh entry to dd-<key>.g1.json while the pruner still targets dd-<key>.json.
              workerFetch = sinon.spy((cacheKey, done) => {
                fsCache.writeToCache(cacheKey, { freshDuringPrunePause: true })
                done(null, { freshDuringPrunePause: true })
              })
              workerDone = sinon.spy()
              fsCache.withCache(paused.target.key, workerFetch, workerDone)

              sinon.assert.calledOnce(workerFetch)
              assert.strictEqual(workerFetch.firstCall.args[0], paused.target.key)
              sinon.assert.calledOnceWithExactly(workerDone, null, { freshDuringPrunePause: true })
            }
            return realFs.unlinkSync(target)
          },
        },
      })

      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const nowSec = Math.floor(Date.now() / 1000)
      const key = 'pruner-paused-before-unlink'
      const jsonPath = fsCache.getCachePath(key)
      const lockPath = fsCache.getLockPath(key)
      realFs.writeFileSync(jsonPath, JSON.stringify({ timestamp: Date.now() - 4_000_000, data: { old: true } }), 'utf8')
      realFs.utimesSync(jsonPath, nowSec - 4000, nowSec - 4000)
      paused.target = { key, jsonPath, lockPath }

      // Also place a long-stale abandoned prune lock from a prior boot so background pruning reclaims it
      const rebootKey = 'reboot-abandoned-prune'
      const rebootLockPath = fsCache.getLockPath(rebootKey)
      realFs.writeFileSync(rebootLockPath, JSON.stringify({
        token: 'prior-boot-pruner',
        purpose: 'prune',
        pid: process.pid,
        host: os.hostname(),
        bootId: 'prior-boot-id',
        ns: 'pid:[different-namespace]',
        timestamp: Date.now() - 300_000,
      }), 'utf8')
      realFs.utimesSync(rebootLockPath, nowSec - 300, nowSec - 300)

      fsCache.writeToCache('trigger-paused-prune', { ok: true })

      assert.strictEqual(intercepted, true)
      // Resumed pruner deleted only the old gen-0 file; the fresh gen-1 cache entry survives intact
      assert.strictEqual(realFs.existsSync(jsonPath), false)
      assert.strictEqual(realFs.existsSync(lockPath), false)
      assert.deepStrictEqual(fsCache.readFromCache(key), { data: { freshDuringPrunePause: true } })

      // Subsequent worker gets a cache hit from gen-1 without re-fetching
      const nextFetch = sinon.spy()
      const nextDone = sinon.spy()
      fsCache.withCache(key, nextFetch, nextDone)
      sinon.assert.notCalled(nextFetch)
      sinon.assert.calledOnceWithExactly(nextDone, null, { freshDuringPrunePause: true })

      // Background pruning reclaimed the reboot-abandoned prune lock and bumped its epoch
      assert.strictEqual(realFs.existsSync(rebootLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, rebootKey, 1)), true)
    })

    it('prevents a stalled stale-lock pruner from deleting a replacement lock', () => {
      useFakeClock()
      const stalledPrune = {}
      let intercepted = false
      let worker1Finish
      let worker1FetchCalls = 0
      let worker2FetchCalls = 0

      const fsCache = loadFsCache({
        fs: {
          unlinkSync: (target) => {
            if (!intercepted && stalledPrune.lockPath && target === stalledPrune.lockPath) {
              intercepted = true
              // Stale-lock pruner passed its final takeover check and stalls past the 10s
              // takeover marker expiry right before executing unlinkSync(lockPath).
              clock.tick(15_000)

              // Worker 1 observes the expired takeover marker / new epoch and installs a fresh
              // live fetch lock on the next epoch without completing its fetch yet.
              const worker1Cache = loadFsCache()
              worker1Cache.withCache(stalledPrune.key, (activeKey, done) => {
                worker1FetchCalls++
                worker1Finish = () => {
                  worker1Cache.writeToCache(activeKey, { fromWorker1: true })
                  done(null, { fromWorker1: true })
                }
              }, () => {})
              assert.strictEqual(worker1FetchCalls, 1)
              assert.strictEqual(realFs.existsSync(worker1Cache.getLockPath(stalledPrune.key)), true)
            }
            return realFs.unlinkSync(target)
          },
        },
      })

      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const key = 'stalled-lock-pruner-race'
      const gen0LockPath = fsCache.getLockPath(key)
      const nowSec = Math.floor(Date.now() / 1000)
      realFs.writeFileSync(gen0LockPath, JSON.stringify({
        token: 'long-stale-owner',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now() - 300_000,
      }), 'utf8')
      realFs.utimesSync(gen0LockPath, nowSec - 300, nowSec - 300)
      stalledPrune.key = key
      stalledPrune.lockPath = gen0LockPath

      // Trigger background pruning of the long-stale gen-0 lock
      fsCache.writeToCache('trigger-stalled-lock-prune', { ok: true })

      assert.strictEqual(intercepted, true)
      assert.strictEqual(realFs.existsSync(gen0LockPath), false)
      // Worker 1's live replacement lock on epoch 1 must survive the resumed pruner's unlink
      const gen1LockPath = path.join(cacheDir, `dd-${key}.g1.lock`)
      assert.strictEqual(realFs.existsSync(gen1LockPath), true)

      // Worker 2 arriving in another process sees Worker 1's active gen-1 lock and waits instead
      // of starting a duplicate API fetch
      const worker2Cache = loadFsCache()
      const worker2Done = sinon.spy()
      worker2Cache.withCache(key, (activeKey, done) => {
        worker2FetchCalls++
        done(null, { fromWorker2: true })
      }, worker2Done)
      clock.tick(200)
      assert.strictEqual(worker2FetchCalls, 0)

      // Once Worker 1 finishes and writes the gen-1 cache, Worker 2 gets a cache hit
      worker1Finish()
      clock.tick(600)
      assert.strictEqual(worker2FetchCalls, 0)
      sinon.assert.calledOnceWithExactly(worker2Done, null, { fromWorker1: true })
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

      // Background pruning must NOT advance the epoch or invalidate the still-fresh cache entry
      fsCache.writeToCache('trigger-preserve-cache-1', { ok: true })
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, abandonedKey, 1)), false)
      assert.strictEqual(realFs.existsSync(abandonedLockPath), true)
      assert.deepStrictEqual(fsCache.readFromCache(abandonedKey), { data: { preserved: true } })

      const hitFetch = sinon.spy()
      const hitDone = sinon.spy()
      fsCache.withCache(abandonedKey, hitFetch, hitDone)
      sinon.assert.notCalled(hitFetch)
      sinon.assert.calledOnceWithExactly(hitDone, null, { preserved: true })

      // A caller with a shorter TTL (e.g. 5m settings) still takes over when its own TTL expired
      const shortTtlKey = 'abandoned-lock-short-ttl'
      const shortTtlJsonPath = fsCache.getCachePath(shortTtlKey)
      const shortTtlLockPath = fsCache.getLockPath(shortTtlKey)
      const sixMinutesAgoMs = Date.now() - 6 * 60 * 1000
      const sixMinutesAgoSec = Math.floor(sixMinutesAgoMs / 1000)
      realFs.writeFileSync(shortTtlJsonPath, JSON.stringify({
        timestamp: sixMinutesAgoMs,
        data: { staleForShortTtl: true },
      }), 'utf8')
      realFs.utimesSync(shortTtlJsonPath, sixMinutesAgoSec, sixMinutesAgoSec)
      realFs.writeFileSync(shortTtlLockPath, JSON.stringify({
        token: 'crashed-after-short-ttl-write',
        pid: process.pid,
        host: os.hostname(),
        timestamp: sixMinutesAgoMs,
      }), 'utf8')
      realFs.utimesSync(shortTtlLockPath, sixMinutesAgoSec, sixMinutesAgoSec)

      const shortTtlFetch = sinon.spy((cacheKey, done) => {
        fsCache.writeToCache(cacheKey, { refreshed: true })
        done(null, { refreshed: true })
      })
      const shortTtlDone = sinon.spy()
      fsCache.withCache(shortTtlKey, shortTtlFetch, shortTtlDone, 5 * 60 * 1000)
      sinon.assert.calledOnce(shortTtlFetch)
      sinon.assert.calledOnceWithExactly(shortTtlDone, null, { refreshed: true })
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, shortTtlKey, 1)), true)

      // Once the 30-minute default TTL expires, background pruning cleans up the abandoned lock
      clock.tick(26 * 60 * 1000)
      fsCache.writeToCache('trigger-preserve-cache-2', { ok: true })
      assert.strictEqual(realFs.existsSync(abandonedLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, abandonedKey, 1)), true)

      // Case 2: cache entry published right as a waiter enters stale-lock takeover is returned without
      // advancing the epoch or starting a duplicate fetch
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
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, raceKey, 1)), false)
      assert.deepStrictEqual(raceCache.readFromCache(raceKey), { data: { publishedBeforeTakeover: true } })
    })

    it('retires obsolete epoch markers via directory floor rotation without reusing generations', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const nowMs = Date.now()
      const twoHoursAgoSec = Math.floor((nowMs - 2 * 60 * 60 * 1000) / 1000)
      const fiveMinutesAgoMs = nowMs - 5 * 60 * 1000
      const fiveMinutesAgoSec = Math.floor(fiveMinutesAgoMs / 1000)

      // Populate 210 obsolete per-key markers (> MAX_PRUNE_ENTRIES) alongside an expired cache file
      for (let i = 0; i < 210; i++) {
        writeKeyGenMarker(cacheDir, `obsolete-${String(i).padStart(3, '0')}`, 1, twoHoursAgoSec)
      }
      const expiredCachePath = path.join(cacheDir, 'dd-expired-alongside-markers.json')
      realFs.writeFileSync(expiredCachePath, JSON.stringify({
        timestamp: nowMs - 2 * 60 * 60 * 1000,
        data: { expired: true },
      }), 'utf8')
      realFs.utimesSync(expiredCachePath, twoHoursAgoSec, twoHoursAgoSec)

      // Also place unrelated active keys across gen 0, gen 1, and an in-flight gen-0 fetch lock
      const activeGen0Key = 'active-gen0-survives-rotation'
      const activeGen0Path = path.join(cacheDir, `dd-${activeGen0Key}.json`)
      realFs.writeFileSync(activeGen0Path, JSON.stringify({
        timestamp: fiveMinutesAgoMs,
        data: { gen0: true },
      }), 'utf8')
      realFs.utimesSync(activeGen0Path, fiveMinutesAgoSec, fiveMinutesAgoSec)

      const activeGen1Key = 'active-gen1-survives-rotation'
      const activeGen1MarkerPath = writeKeyGenMarker(cacheDir, activeGen1Key, 1, fiveMinutesAgoSec)
      const activeGen1Path = path.join(cacheDir, `dd-${activeGen1Key}.g1.json`)
      realFs.writeFileSync(activeGen1Path, JSON.stringify({
        timestamp: fiveMinutesAgoMs,
        data: { gen1: true },
      }), 'utf8')
      realFs.utimesSync(activeGen1Path, fiveMinutesAgoSec, fiveMinutesAgoSec)

      const inFlightKey = 'in-flight-gen0-survives-rotation'
      let finishInFlightFetch
      const inFlightOwnerCache = loadFsCache()
      const inFlightOwnerDone = sinon.spy()
      inFlightOwnerCache.withCache(inFlightKey, (activeKey, done) => {
        finishInFlightFetch = () => {
          inFlightOwnerCache.writeToCache(activeKey, { inFlight: true })
          done(null, { inFlight: true })
        }
      }, inFlightOwnerDone)

      // Pass 1: expired .json is NOT starved behind the 210 obsolete markers, exclusive step 1 commits
      // floor 2, the trigger write itself lands at activeGen 2, and 200 obsolete markers retire
      fsCache.writeToCache('trigger-retire-1', { ok: true })
      assert.strictEqual(realFs.existsSync(fsCache.getCachePath('trigger-retire-1')), true)
      assert.strictEqual(path.basename(fsCache.getCachePath('trigger-retire-1')), 'dd-trigger-retire-1.g2.json')
      assert.strictEqual(realFs.existsSync(expiredCachePath), false)
      const step1Path = epochPath(cacheDir, 'step.1')
      assert.strictEqual(realFs.existsSync(step1Path), true)
      if (process.platform !== 'win32') {
        assert.strictEqual(realFs.statSync(step1Path).mode & 0o777, 0o600)
      }
      const step1Record = JSON.parse(realFs.readFileSync(step1Path, 'utf8'))
      assert.strictEqual(step1Record.step, 1)
      assert.strictEqual(step1Record.currFloor, 2)
      assert.strictEqual(step1Record.prevFloor, 0)

      const remainingObsoleteAfterPass1 = realFs.readdirSync(path.join(cacheDir, 'dd-gen'))
        .filter(name => /^obsolete-\d+$/.test(name))
      assert.strictEqual(remainingObsoleteAfterPass1.length, 10)

      // Unrelated active keys survive floor rotation without cache misses or duplicate fetches
      assert.deepStrictEqual(fsCache.readFromCache(activeGen0Key), { data: { gen0: true } })
      assert.deepStrictEqual(fsCache.readFromCache(activeGen1Key), { data: { gen1: true } })

      // Once an activeGen file exists on disk (even if invalid/expired), readFromCache must NOT
      // fall back to an older fallbackGen file
      const activeGen0NewPath = fsCache.getCachePath(activeGen0Key)
      realFs.writeFileSync(activeGen0NewPath, JSON.stringify({ timestamp: Date.now(), data: null }), 'utf8')
      assert.strictEqual(
        fsCache.readFromCache(activeGen0Key, undefined, data => data !== null),
        undefined
      )
      realFs.unlinkSync(activeGen0NewPath)
      assert.deepStrictEqual(fsCache.readFromCache(activeGen0Key), { data: { gen0: true } })

      // A fresh truncated/interrupted step file must fail closed while an O_EXCL fallback write may be in progress
      const step2Path = epochPath(cacheDir, 'step.2')
      const freshStepSec = Date.now() / 1000
      writeEpochFile(cacheDir, 'step.2', '{"step":2,"currFloor":5,"prevFloor":2,"rotatedAt":1796', freshStepSec)
      assert.strictEqual(fsCache.readFromCache(activeGen0Key), undefined)
      realFs.unlinkSync(step2Path)
      assert.deepStrictEqual(fsCache.readFromCache(activeGen0Key), { data: { gen0: true } })

      const inFlightWaiterCache = loadFsCache()
      const inFlightWaiterFetch = sinon.spy()
      const inFlightWaiterDone = sinon.spy()
      inFlightWaiterCache.withCache(inFlightKey, inFlightWaiterFetch, inFlightWaiterDone)
      clock.tick(200)
      sinon.assert.notCalled(inFlightWaiterFetch)
      finishInFlightFetch()
      clock.tick(600)
      sinon.assert.notCalled(inFlightWaiterFetch)
      sinon.assert.calledOnceWithExactly(inFlightWaiterDone, null, { inFlight: true })

      // A retired key never reuses generation 0 or 1; it moves straight to the new floor (gen 2)
      const reusedKey = 'obsolete-000'
      const reusedFetch = sinon.spy((activeKey, done) => {
        fsCache.writeToCache(activeKey, { reusedSafe: true })
        done(null, { reusedSafe: true })
      })
      const reusedDone = sinon.spy()
      fsCache.withCache(reusedKey, reusedFetch, reusedDone)
      sinon.assert.calledOnce(reusedFetch)
      sinon.assert.calledOnceWithExactly(reusedDone, null, { reusedSafe: true })
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${reusedKey}.g2.json`)), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${reusedKey}.json`)), false)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${reusedKey}.g1.json`)), false)

      // Pass 2 (5 minutes later): remaining 10 sub-floor obsolete markers retire immediately without a second step
      const step1SnapshotBeforePass2 = realFs.readFileSync(step1Path, 'utf8')
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('trigger-retire-2', { ok: true })
      const remainingObsoleteAfterPass2 = realFs.readdirSync(path.join(cacheDir, 'dd-gen'))
        .filter(name => /^obsolete-\d+$/.test(name))
      assert.strictEqual(remainingObsoleteAfterPass2.length, 0)
      assert.strictEqual(realFs.readFileSync(step1Path, 'utf8'), step1SnapshotBeforePass2)
      assert.strictEqual(realFs.existsSync(step2Path), false)

      // Once activeGen1 migrates to floor 2 and its old g1 cache expires after the 1h grace window,
      // its sub-floor marker is also retired without disturbing the live g2 entry
      clock.tick(65 * 60 * 1000)
      fsCache.writeToCache(activeGen1Key, { migratedToGen2: true })
      assert.strictEqual(realFs.existsSync(activeGen1Path), false)
      assert.strictEqual(realFs.existsSync(activeGen1MarkerPath), false)
      assert.deepStrictEqual(fsCache.readFromCache(activeGen1Key), { data: { migratedToGen2: true } })

      // Concurrent rotation race: if another worker exclusively commits dd-epoch/step.2 first with a
      // smaller currFloor, the losing worker must neither overwrite step 2 nor unlink markers >= committed.currFloor
      const oldSec = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000)
      const highMarkerPath = writeKeyGenMarker(cacheDir, 'racing-high-gen', 5, oldSec)
      const lowMarkerPath = writeKeyGenMarker(cacheDir, 'racing-low-gen', 2, oldSec)

      let injectedConcurrentStep2 = false
      const racingCache = loadFsCache({
        fs: {
          linkSync: (src, dest) => {
            if (!injectedConcurrentStep2 && dest === step2Path) {
              injectedConcurrentStep2 = true
              realFs.writeFileSync(step2Path, JSON.stringify({
                step: 2,
                currFloor: 4,
                prevFloor: 2,
                rotatedAt: Date.now(),
              }), 'utf8')
            }
            return realFs.linkSync(src, dest)
          },
        },
      })
      racingCache.writeToCache('trigger-racing-step2', { ok: true })
      assert.strictEqual(injectedConcurrentStep2, true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(step2Path, 'utf8')).currFloor, 4)
      assert.strictEqual(realFs.existsSync(lowMarkerPath), false)
      assert.strictEqual(realFs.existsSync(highMarkerPath), true)
    })

    it('recovers from and seals an abandoned O_EXCL floor step and retries short writes', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: abandoned empty dd-epoch/step.1 (no prior step) fails closed while fresh,
      // recovers to floor 0 once past takeover timeout, and seals at dd-epoch/step.2 on prune
      const floor0Key = 'abandoned-step1-key'
      const floor0Path = path.join(cacheDir, `dd-${floor0Key}.json`)
      realFs.writeFileSync(floor0Path, JSON.stringify({ timestamp: Date.now(), data: { floor0: true } }), 'utf8')

      const step1CreatedSec = Date.now() / 1000
      const step1Path = writeEpochFile(cacheDir, 'step.1', '', step1CreatedSec)

      // Fresh empty step (9_999ms old) fails closed while O_EXCL write may still be in flight
      clock.tick(9_999)
      assert.strictEqual(fsCache.readFromCache(floor0Key), undefined)

      // At 10_000ms (TAKEOVER_LOCK_TIMEOUT_MS), step 1 is abandoned -> recovers to floor 0
      clock.tick(1)
      assert.deepStrictEqual(fsCache.readFromCache(floor0Key), { data: { floor0: true } })

      // Pruning seals step 2 carrying forward floor 0 without unlinking step 1
      fsCache.writeToCache('seal-step1-trigger', { ok: true })
      const step2Path = epochPath(cacheDir, 'step.2')
      assert.strictEqual(realFs.existsSync(step1Path), true)
      assert.strictEqual(realFs.existsSync(step2Path), true)
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(step2Path, 'utf8')), {
        step: 2,
        currFloor: 0,
        prevFloor: 0,
        rotatedAt: 0,
      })

      // Case 2: abandoned truncated step after a valid rotation recovers to the committed floor
      // without rolling it back and seals at the next step
      const rotatedAt = Date.now()
      writeEpochFile(cacheDir, 'step.3', JSON.stringify({
        step: 3,
        currFloor: 5,
        prevFloor: 0,
        rotatedAt,
      }))
      const floor5Key = 'abandoned-step4-key'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor5Key}.g5.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor5: true } }),
        'utf8'
      )

      const step4CreatedSec = Date.now() / 1000
      const step4Path = writeEpochFile(cacheDir, 'step.4', '{"step":4,"currFloor":9', step4CreatedSec)

      clock.tick(9_999)
      assert.strictEqual(fsCache.readFromCache(floor5Key), undefined)

      clock.tick(1)
      assert.deepStrictEqual(fsCache.readFromCache(floor5Key), { data: { floor5: true } })

      // Wait past prune throttle (5m) and trigger prune -> step 5 seals step 3's floor
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('seal-step4-trigger', { ok: true })
      const step5Path = epochPath(cacheDir, 'step.5')
      assert.strictEqual(realFs.existsSync(step4Path), true)
      assert.strictEqual(realFs.existsSync(step5Path), true)
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(step5Path, 'utf8')), {
        step: 5,
        currFloor: 5,
        prevFloor: 0,
        rotatedAt,
      })
      assert.strictEqual(path.basename(fsCache.getCachePath('seal-step4-trigger')), 'dd-seal-step4-trigger.g5.json')

      // Case 3: O_CREAT|O_EXCL fallback retries short writes in writeAllSync until the full payload lands
      let writeCallsForStep6 = 0
      const step6Path = epochPath(cacheDir, 'step.6')
      const shortWriteCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          writeSync: (fd, buf, offset, length, position) => {
            if (Buffer.isBuffer(buf) && buf.toString('utf8').includes('"step":6')) {
              writeCallsForStep6++
              const chunkLen = Math.min(length, 7)
              return realFs.writeSync(fd, buf, offset, chunkLen, position)
            }
            return realFs.writeSync(fd, buf, offset, length, position)
          },
        },
      })
      // Advance past floor 5's grace window and add an expired obsolete marker so step 6 commits a rotation
      clock.tick(65 * 60 * 1000)
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'short-write-retired', 6, oldSec)

      shortWriteCache.writeToCache('short-write-trigger', { ok: true })
      assert.ok(writeCallsForStep6 > 1)
      assert.strictEqual(realFs.existsSync(step6Path), true)
      assert.strictEqual(realFs.lstatSync(`${step6Path}.decision`).isFile(), true)
      const step6Record = JSON.parse(realFs.readFileSync(step6Path, 'utf8'))
      assert.strictEqual(step6Record.step, 6)
      assert.strictEqual(step6Record.currFloor, 7)
      assert.strictEqual(step6Record.prevFloor, 5)
      assert.strictEqual(step6Record.pending, true)
      assert.strictEqual(
        path.basename(shortWriteCache.getCachePath('short-write-trigger')),
        'dd-short-write-trigger.g7.json'
      )

      // Case 4: failed O_EXCL step write leaves the step file in place (no numbering hole)
      const step7Path = epochPath(cacheDir, 'step.7')
      const failingStepCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          writeSync: (fd, buf, offset, length, position) => {
            if (Buffer.isBuffer(buf) && buf.toString('utf8').includes('"step":7')) {
              throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
            }
            return realFs.writeSync(fd, buf, offset, length, position)
          },
        },
      })
      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const obsoleteMarker2 = writeKeyGenMarker(cacheDir, 'enospc-retired', 8, oldSec2)

      failingStepCache.writeToCache('enospc-trigger', { ok: true })
      assert.strictEqual(realFs.existsSync(step7Path), true)
      assert.strictEqual(realFs.readFileSync(step7Path, 'utf8'), '')
      // Failed step did not retire markers belonging to the uncommitted floor
      assert.strictEqual(realFs.existsSync(obsoleteMarker2), true)
    })

    it('reclaims expired cache artifacts under ENOSPC to abandon an expired pending step and recover hits', () => {
      useFakeClock()
      let diskFull = true
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      const cacheDirHolder = { dir: '' }
      const makeQuotaFs = () => ({
        linkSync: () => {
          throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
        },
        mkdirSync: (target, opts) => {
          if (diskFull && typeof target === 'string' && target.includes('.decision')) {
            throw enospc()
          }
          return realFs.mkdirSync(target, opts)
        },
        openSync: (target, flags, mode) => {
          const isCreate = (
            (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
            (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
          )
          if (diskFull && isCreate) {
            throw enospc()
          }
          return realFs.openSync(target, flags, mode)
        },
        writeFileSync: (target, data, opts) => {
          if (diskFull) throw enospc()
          return realFs.writeFileSync(target, data, opts)
        },
        unlinkSync: (target) => {
          const res = realFs.unlinkSync(target)
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            diskFull = false
          }
          return res
        },
        ftruncateSync: (fd, len) => {
          const res = realFs.ftruncateSync(fd, len)
          diskFull = false
          return res
        },
      })

      // Case 1: expired orphaned .tmp.* file frees space so step.1 is atomically abandoned and intact hits return
      const fsCache1 = loadFsCache({ fs: makeQuotaFs() })
      const cacheDir = fsCache1.getCacheDir()
      cacheDirHolder.dir = cacheDir
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const intactKey = 'intact-survives-enospc'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${intactKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { intact: 'v1' } }),
        'utf8'
      )
      const expiredStepSec = (Date.now() - 20_000) / 1000
      const step1Path = writeEpochFile(
        cacheDir,
        'step.1',
        JSON.stringify({ step: 1, currFloor: 2, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        expiredStepSec
      )
      const oldTmpPath = path.join(cacheDir, 'dd-orphan.json.tmp.999.abc')
      const oldTmpSec = (Date.now() - 10 * 60 * 1000) / 1000
      realFs.writeFileSync(oldTmpPath, 'x'.repeat(1024), 'utf8')
      realFs.utimesSync(oldTmpPath, oldTmpSec, oldTmpSec)

      const fetch1 = sinon.spy()
      const done1 = sinon.spy()
      fsCache1.withCache(intactKey, fetch1, done1)

      sinon.assert.notCalled(fetch1)
      sinon.assert.calledOnceWithExactly(done1, null, { intact: 'v1' })
      assert.strictEqual(realFs.existsSync(oldTmpPath), false)
      // Atomic decision marker (directory) created while step.1 itself was preserved (no numbering hole)
      assert.strictEqual(realFs.existsSync(step1Path), true)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.1.decision')).isDirectory(), true)

      // Case 2: only an expired .json cache file exists (no .tmp.* files); safe inode-bound block
      // truncation frees space under ENOSPC, unlinks the expired entry under lock, and recovers intact hits
      if (process.platform !== 'win32') {
        diskFull = true
        const fsCache2 = loadFsCache({ fs: makeQuotaFs() })
        const step3Path = writeEpochFile(
          cacheDir,
          'step.3',
          JSON.stringify({ step: 3, currFloor: 4, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          (Date.now() - 20_000) / 1000
        )
        const expiredJsonPath = path.join(cacheDir, 'dd-expired-reclaimable.json')
        const expiredJsonSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
        realFs.writeFileSync(
          expiredJsonPath,
          JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { old: 'x'.repeat(512) } }),
          'utf8'
        )
        realFs.utimesSync(expiredJsonPath, expiredJsonSec, expiredJsonSec)

        const fetch2 = sinon.spy()
        const done2 = sinon.spy()
        fsCache2.withCache(intactKey, fetch2, done2)

        sinon.assert.notCalled(fetch2)
        sinon.assert.calledOnceWithExactly(done2, null, { intact: 'v1' })
        assert.strictEqual(realFs.existsSync(expiredJsonPath), false)
        assert.strictEqual(realFs.existsSync(step3Path), true)
        assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.3.decision')).isDirectory(), true)
      }

      // Case 3: initially nothing is old enough to reclaim -> request bypasses, then after aging
      // past MAX_TMP_FILE_AGE_MS a subsequent normal withCache request reclaims space and recovers
      diskFull = true
      const fsCache3 = loadFsCache({ fs: makeQuotaFs() })
      const step5Path = writeEpochFile(
        cacheDir,
        'step.5',
        JSON.stringify({ step: 5, currFloor: 6, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )
      const youngTmpPath = path.join(cacheDir, 'dd-young-orphan.json.tmp.888.def')
      realFs.writeFileSync(youngTmpPath, 'y'.repeat(512), 'utf8')
      const nowSec = Date.now() / 1000
      realFs.utimesSync(youngTmpPath, nowSec, nowSec)

      const fetchBypass = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, null)
        fsCache3.writeToCache(cacheKey, { from: 'bypass' })
        done(null, { from: 'bypass' })
      })
      const doneBypass = sinon.spy()
      fsCache3.withCache(intactKey, fetchBypass, doneBypass)
      sinon.assert.calledOnce(fetchBypass)
      sinon.assert.calledOnceWithExactly(doneBypass, null, { from: 'bypass' })
      assert.strictEqual(realFs.existsSync(youngTmpPath), true)

      clock.tick(6 * 60 * 1000)
      const fetchRecovered = sinon.spy()
      const doneRecovered = sinon.spy()
      fsCache3.withCache(intactKey, fetchRecovered, doneRecovered)

      sinon.assert.notCalled(fetchRecovered)
      sinon.assert.calledOnceWithExactly(doneRecovered, null, { intact: 'v1' })
      assert.strictEqual(realFs.existsSync(youngTmpPath), false)
      assert.strictEqual(realFs.existsSync(step5Path), true)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.5.decision')).isDirectory(), true)
    })

    it('frees an inode from expired cache files under inode exhaustion without touching locked entries', function () {
      if (process.platform === 'win32') {
        // In-place O_NOFOLLOW tombstone truncation and separate inode exhaustion are POSIX-only.
        this.skip()
      }
      useFakeClock()
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      const cacheDirHolder = { dir: '' }
      let freeInodes = 0
      const makeInodeFs = ({ hardlinksSupported = true } = {}) => ({
        ...(hardlinksSupported
          ? {}
          : {
              linkSync: () => {
                throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
              },
            }),
        mkdirSync: (target, opts) => {
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir) && !realFs.existsSync(target)) {
            if (freeInodes <= 0) throw enospc()
            freeInodes--
          }
          return realFs.mkdirSync(target, opts)
        },
        openSync: (target, flags, mode) => {
          const isCreate = (
            (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
            (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
          )
          if (isCreate && typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            const existed = realFs.existsSync(target)
            if (!existed && freeInodes <= 0) throw enospc()
            const fd = realFs.openSync(target, flags, mode)
            if (!existed) freeInodes--
            return fd
          }
          return realFs.openSync(target, flags, mode)
        },
        writeFileSync: (target, data, opts) => {
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            const existed = realFs.existsSync(target)
            if (!existed && freeInodes <= 0) throw enospc()
            const res = realFs.writeFileSync(target, data, opts)
            if (!existed) freeInodes--
            return res
          }
          return realFs.writeFileSync(target, data, opts)
        },
        unlinkSync: (target) => {
          let freesInode = false
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            try {
              freesInode = realFs.lstatSync(target).nlink <= 1
            } catch {
              freesInode = false
            }
          }
          const res = realFs.unlinkSync(target)
          if (freesInode) {
            freeInodes++
          }
          return res
        },
        rmdirSync: (target, opts) => {
          const res = realFs.rmdirSync(target, opts)
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            freeInodes++
          }
          return res
        },
        // Truncation frees data blocks only, NOT inodes
        ftruncateSync: (fd, len) => realFs.ftruncateSync(fd, len),
      })

      // Case 1: non-empty expired .json is the only reclaimable entry and 0 inodes are free;
      // locked expired .json on a hardlink-capable FS must NOT be truncated or unlinked
      const fsCache1 = loadFsCache({ fs: makeInodeFs({ hardlinksSupported: true }) })
      const cacheDir = fsCache1.getCacheDir()
      cacheDirHolder.dir = cacheDir
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const intactKey = 'intact-survives-inode-enospc'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${intactKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { intact: 'inode-v1' } }),
        'utf8'
      )
      const expiredJsonSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const lockedExpiredPath = path.join(cacheDir, 'dd-000-locked-expired.json')
      const lockedExpiredContent = JSON.stringify({
        timestamp: Date.now() - 2 * 60 * 60 * 1000,
        data: { locked: 'must-stay-intact' },
      })
      realFs.writeFileSync(lockedExpiredPath, lockedExpiredContent, 'utf8')
      realFs.utimesSync(lockedExpiredPath, expiredJsonSec, expiredJsonSec)
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-000-locked-expired.lock'),
        JSON.stringify({
          token: 'active-peer-lock',
          pid: process.pid,
          host: os.hostname(),
          timestamp: Date.now(),
        }),
        'utf8'
      )

      const expiredJsonPath = path.join(cacheDir, 'dd-zzz-unlocked-expired.json')
      realFs.writeFileSync(
        expiredJsonPath,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { old: 'x'.repeat(256) } }),
        'utf8'
      )
      realFs.utimesSync(expiredJsonPath, expiredJsonSec, expiredJsonSec)

      const step1Path = writeEpochFile(
        cacheDir,
        'step.1',
        JSON.stringify({ step: 1, currFloor: 2, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      freeInodes = 0
      const fetch1 = sinon.spy()
      const done1 = sinon.spy()
      fsCache1.withCache(intactKey, fetch1, done1)

      sinon.assert.notCalled(fetch1)
      sinon.assert.calledOnceWithExactly(done1, null, { intact: 'inode-v1' })
      assert.strictEqual(realFs.existsSync(expiredJsonPath), false)
      assert.strictEqual(realFs.existsSync(lockedExpiredPath), true)
      assert.strictEqual(realFs.readFileSync(lockedExpiredPath, 'utf8'), lockedExpiredContent)
      assert.strictEqual(realFs.existsSync(step1Path), true)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.1.decision')).isDirectory(), true)

      // Case 2: already 0-byte expired .json also frees inodes via zero-inode hardlink lock
      // without burning freed inodes on a new incomplete sealing step
      const fsCache2 = loadFsCache({ fs: makeInodeFs({ hardlinksSupported: true }) })
      const emptyExpired1 = path.join(cacheDir, 'dd-empty-expired-1.json')
      const emptyExpired2 = path.join(cacheDir, 'dd-empty-expired-2.json')
      realFs.writeFileSync(emptyExpired1, '', 'utf8')
      realFs.writeFileSync(emptyExpired2, '', 'utf8')
      realFs.utimesSync(emptyExpired1, expiredJsonSec, expiredJsonSec)
      realFs.utimesSync(emptyExpired2, expiredJsonSec, expiredJsonSec)

      const step2Path = writeEpochFile(
        cacheDir,
        'step.2',
        JSON.stringify({ step: 2, currFloor: 3, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      freeInodes = 0
      const fetch2 = sinon.spy()
      const done2 = sinon.spy()
      fsCache2.withCache(intactKey, fetch2, done2)

      sinon.assert.notCalled(fetch2)
      sinon.assert.calledOnceWithExactly(done2, null, { intact: 'inode-v1' })
      assert.strictEqual(realFs.existsSync(emptyExpired1), false)
      assert.strictEqual(realFs.existsSync(emptyExpired2), false)
      assert.strictEqual(realFs.existsSync(step2Path), true)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.2.decision')).isDirectory(), true)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.3')), false)

      // Case 3: competing reclaimers both inspect the same expired inode before truncation, and
      // the winning reclaimer pauses right before unlinking -> the competing reclaimer cannot
      // unlink the tombstone, and even if the prune lock later expires and a publisher takes over,
      // the publisher advances generation so its fresh entry survives the paused reclaimer's unlink
      const racedKey = 'inode-recovery-peer-publish-race'
      const racedExpiredPath = path.join(cacheDir, `dd-${racedKey}.json`)
      realFs.writeFileSync(
        racedExpiredPath,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { stale: true } }),
        'utf8'
      )
      realFs.utimesSync(racedExpiredPath, expiredJsonSec, expiredJsonSec)
      const step3Path = writeEpochFile(
        cacheDir,
        'step.3',
        JSON.stringify({ step: 3, currFloor: 4, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      const peerCache = loadFsCache()
      let competitorRan = false
      let peerPublishedBeforeUnlink = false
      const baseRaceFs = makeInodeFs({ hardlinksSupported: true })
      const competitorCache = loadFsCache({ fs: makeInodeFs({ hardlinksSupported: true }) })
      const fsCache3 = loadFsCache({
        fs: {
          ...baseRaceFs,
          unlinkSync: (target) => {
            if (!peerPublishedBeforeUnlink && target === racedExpiredPath) {
              peerPublishedBeforeUnlink = true
              // Competing reclaimer tries to recover the exact same expired path under 0 inodes:
              // linkSync fails with EEXIST, so it must NOT remove racedExpiredPath or its lock.
              const compFetch = sinon.spy((k, d) => d(null, { bypass: true }))
              const compDone = sinon.spy()
              competitorCache.withCache(intactKey, compFetch, compDone)
              competitorRan = true
              assert.strictEqual(realFs.existsSync(racedExpiredPath), true)
              assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${racedKey}.lock`)), true)

              // Simulate space freeing and the paused reclaimer stalling past prune-lock expiry:
              // peer takes over the expired prune lock, advances to gen 1, and publishes fresh data.
              freeInodes = 10
              clock.tick(15_000)
              const peerDone = sinon.spy()
              peerCache.withCache(
                racedKey,
                (cacheKey, done) => {
                  peerCache.writeToCache(cacheKey, { fresh: 'published-before-unlink' })
                  done(null, { fresh: 'published-before-unlink' })
                },
                peerDone
              )
              sinon.assert.calledOnceWithExactly(peerDone, null, { fresh: 'published-before-unlink' })
              assert.deepStrictEqual(peerCache.readFromCache(racedKey), {
                data: { fresh: 'published-before-unlink' },
              })
            }
            return baseRaceFs.unlinkSync(target)
          },
        },
      })

      freeInodes = 0
      const fetch3 = sinon.spy()
      const done3 = sinon.spy()
      fsCache3.withCache(intactKey, fetch3, done3)

      assert.strictEqual(competitorRan, true)
      assert.strictEqual(peerPublishedBeforeUnlink, true)
      sinon.assert.notCalled(fetch3)
      sinon.assert.calledOnceWithExactly(done3, null, { intact: 'inode-v1' })
      assert.strictEqual(realFs.existsSync(racedExpiredPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, racedKey, 1)), true)
      assert.strictEqual(realFs.existsSync(step3Path), true)
      assert.deepStrictEqual(peerCache.readFromCache(racedKey), {
        data: { fresh: 'published-before-unlink' },
      })

      // Case 4: peer publishes via direct writeToCache right before recovery unlinks ->
      // writeToCache observes the prune-lock tombstone, advances generation, and survives
      const directKey = 'inode-recovery-direct-write-race'
      const directExpiredPath = path.join(cacheDir, `dd-${directKey}.json`)
      realFs.writeFileSync(
        directExpiredPath,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { stale: 'direct' } }),
        'utf8'
      )
      realFs.utimesSync(directExpiredPath, expiredJsonSec, expiredJsonSec)
      writeEpochFile(
        cacheDir,
        'step.4',
        JSON.stringify({ step: 4, currFloor: 5, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      let directPublishedBeforeUnlink = false
      const baseDirectFs = makeInodeFs({ hardlinksSupported: true })
      const fsCache4 = loadFsCache({
        fs: {
          ...baseDirectFs,
          unlinkSync: (target) => {
            if (!directPublishedBeforeUnlink && target === directExpiredPath) {
              directPublishedBeforeUnlink = true
              freeInodes = 10
              peerCache.writeToCache(directKey, { fresh: 'direct-before-unlink' })
            }
            return baseDirectFs.unlinkSync(target)
          },
        },
      })

      freeInodes = 0
      const fetch4 = sinon.spy()
      const done4 = sinon.spy()
      fsCache4.withCache(intactKey, fetch4, done4)

      assert.strictEqual(directPublishedBeforeUnlink, true)
      sinon.assert.notCalled(fetch4)
      sinon.assert.calledOnceWithExactly(done4, null, { intact: 'inode-v1' })
      assert.strictEqual(realFs.existsSync(directExpiredPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, directKey, 1)), true)
      assert.deepStrictEqual(peerCache.readFromCache(directKey), {
        data: { fresh: 'direct-before-unlink' },
      })
    })

    it('preserves disk-full expired-cache block reclamation on Windows', () => {
      useFakeClock()
      sinon.stub(process, 'platform').value('win32')
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      let diskFull = true
      let truncatedExpired = false
      const fsCache = loadFsCache({
        fs: {
          mkdirSync: (target, opts) => {
            if (diskFull && typeof target === 'string' && target.includes('.decision')) {
              throw enospc()
            }
            return realFs.mkdirSync(target, opts)
          },
          openSync: (target, flags, mode) => {
            const isCreate = (
              (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
              (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
            )
            if (diskFull && isCreate) throw enospc()
            return realFs.openSync(target, flags, mode)
          },
          writeFileSync: (target, data, opts) => {
            if (diskFull) throw enospc()
            return realFs.writeFileSync(target, data, opts)
          },
          ftruncateSync: (fd, len) => {
            const res = realFs.ftruncateSync(fd, len)
            if (len === 0) {
              truncatedExpired = true
              diskFull = false
            }
            return res
          },
        },
      })

      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const intactKey = 'windows-enospc-intact'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${intactKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { platform: 'win32', ok: true } }),
        'utf8'
      )
      const expiredJsonPath = path.join(cacheDir, 'dd-win32-expired.json')
      const expiredSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      realFs.writeFileSync(
        expiredJsonPath,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { old: 'w'.repeat(512) } }),
        'utf8'
      )
      realFs.utimesSync(expiredJsonPath, expiredSec, expiredSec)
      writeEpochFile(
        cacheDir,
        'step.1',
        JSON.stringify({ step: 1, currFloor: 2, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      const fetchFn = sinon.spy()
      const done = sinon.spy()
      fsCache.withCache(intactKey, fetchFn, done)

      assert.strictEqual(truncatedExpired, true)
      sinon.assert.notCalled(fetchFn)
      sinon.assert.calledOnceWithExactly(done, null, { platform: 'win32', ok: true })
      assert.strictEqual(realFs.existsSync(expiredJsonPath), false)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.1.decision')).isDirectory(), true)
    })

    it('reclaims abandoned fetch locks under inode exhaustion without touching live locks or valid hits', () => {
      useFakeClock()
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      const cacheDirHolder = { dir: '' }
      let freeInodes = 0
      const makeInodeFs = () => ({
        mkdirSync: (target, opts) => {
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir) && !realFs.existsSync(target)) {
            if (freeInodes <= 0) throw enospc()
            freeInodes--
          }
          return realFs.mkdirSync(target, opts)
        },
        openSync: (target, flags, mode) => {
          const isCreate = (
            (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
            (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
          )
          if (isCreate && typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            const existed = realFs.existsSync(target)
            if (!existed && freeInodes <= 0) throw enospc()
            const fd = realFs.openSync(target, flags, mode)
            if (!existed) freeInodes--
            return fd
          }
          return realFs.openSync(target, flags, mode)
        },
        writeFileSync: (target, data, opts) => {
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            const existed = realFs.existsSync(target)
            if (!existed && freeInodes <= 0) throw enospc()
            const res = realFs.writeFileSync(target, data, opts)
            if (!existed) freeInodes--
            return res
          }
          return realFs.writeFileSync(target, data, opts)
        },
        unlinkSync: (target) => {
          let freesInode = false
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            try {
              freesInode = realFs.lstatSync(target).nlink <= 1
            } catch {
              freesInode = false
            }
          }
          const res = realFs.unlinkSync(target)
          if (freesInode) {
            freeInodes++
          }
          return res
        },
        rmdirSync: (target, opts) => {
          const res = realFs.rmdirSync(target, opts)
          if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
            freeInodes++
          }
          return res
        },
        renameSync: (src, dst) => {
          let freesInode = false
          if (typeof dst === 'string' && dst.startsWith(cacheDirHolder.dir)) {
            try {
              const srcStat = realFs.lstatSync(src)
              const dstStat = realFs.lstatSync(dst)
              freesInode = dstStat.isFile() && dstStat.nlink <= 1 && dstStat.ino !== srcStat.ino
            } catch {
              freesInode = false
            }
          }
          const res = realFs.renameSync(src, dst)
          if (freesInode) {
            freeInodes++
          }
          return res
        },
      })

      // Case 1: abandoned fetch locks are the ONLY reclaimable entries under 0 free inodes ->
      // recovery retires gen 0 via the zero-inode emergency floor, frees net inodes from the
      // remaining abandoned locks, resumes caching at gen 1, leaves active locks and stale locks
      // backing valid cache hits intact, and prevents a resumed original owner from overwriting gen 1
      const fsCache1 = loadFsCache({ fs: makeInodeFs() })
      const cacheDir = fsCache1.getCacheDir()
      cacheDirHolder.dir = cacheDir
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const staleTs = Date.now() - 240_000
      const staleSec = staleTs / 1000
      const abandonedLock1 = path.join(cacheDir, 'dd-abandoned-only-1.lock')
      const abandonedLock2 = path.join(cacheDir, 'dd-abandoned-only-2.lock')
      const abandonedLock3 = path.join(cacheDir, 'dd-abandoned-only-3.lock')
      const activeLock = path.join(cacheDir, 'dd-active-lock-stays.lock')
      const hitBackedLock = path.join(cacheDir, 'dd-hit-backed-stale.lock')

      for (const [lockPath, token] of [
        [abandonedLock1, 'dead-1'],
        [abandonedLock2, 'dead-2'],
        [abandonedLock3, 'dead-3'],
      ]) {
        realFs.writeFileSync(lockPath, JSON.stringify({
          token,
          pid: process.pid,
          host: 'other-host',
          timestamp: staleTs,
        }), 'utf8')
        realFs.utimesSync(lockPath, staleSec, staleSec)
      }
      realFs.writeFileSync(activeLock, JSON.stringify({
        token: 'live-peer',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      }), 'utf8')
      realFs.writeFileSync(hitBackedLock, JSON.stringify({
        token: 'dead-with-hit',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(hitBackedLock, staleSec, staleSec)
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-hit-backed-stale.json'),
        JSON.stringify({ timestamp: Date.now(), data: { preserved: true } }),
        'utf8'
      )

      freeInodes = 0
      const fetch1 = sinon.spy((cacheKey, done) => {
        fsCache1.writeToCache(cacheKey, { resumed: true })
        done(null, { resumed: true })
      })
      const done1 = sinon.spy()
      fsCache1.withCache('abandoned-only-1', fetch1, done1)

      sinon.assert.calledOnce(fetch1)
      sinon.assert.calledOnceWithExactly(done1, null, { resumed: true })
      assert.strictEqual(realFs.existsSync(abandonedLock1), false)
      assert.strictEqual(realFs.existsSync(abandonedLock2), false)
      assert.strictEqual(realFs.existsSync(abandonedLock3), false)
      assert.strictEqual(realFs.existsSync(activeLock), true)
      assert.strictEqual(realFs.existsSync(hitBackedLock), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-epoch-floor')), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-abandoned-only-1.g1.json')), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-abandoned-only-1.json')), false)
      assert.deepStrictEqual(fsCache1.readFromCache('abandoned-only-1'), { data: { resumed: true } })
      assert.deepStrictEqual(fsCache1.readFromCache('hit-backed-stale'), { data: { preserved: true } })
      assert.deepStrictEqual(
        realFs.readdirSync(cacheDir).filter(name => name.includes('.takeover.')),
        []
      )

      // Simulate the paused original owner of abandonedLock1 resuming right after its final
      // resolveActiveLeaseWriteGen check and publishing to gen 0 -> cannot overwrite gen 1
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-abandoned-only-1.json'),
        JSON.stringify({ timestamp: Date.now(), data: { staleOriginal: true } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache1.readFromCache('abandoned-only-1'), { data: { resumed: true } })

      // Case 2: stalled reclaimer pauses right before linkSync while the abandoned lock is
      // replaced by a live worker -> reclaimer detects the replacement lock, removes only its
      // own takeover hardlink, and leaves the live replacement lock intact
      const replacedKey = 'abandoned-lock-replaced-before-link'
      const replacedLockPath = path.join(cacheDir, `dd-${replacedKey}.g1.lock`)
      realFs.writeFileSync(replacedLockPath, JSON.stringify({
        token: 'old-abandoned-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(replacedLockPath, staleSec, staleSec)
      const liveReplacementPayload = JSON.stringify({
        token: 'brand-new-live-owner',
        pid: process.pid,
        host: os.hostname(),
        timestamp: Date.now(),
      })

      let replacedBeforeLink = false
      const baseFs2 = makeInodeFs()
      const fsCache2 = loadFsCache({
        fs: {
          ...baseFs2,
          linkSync: (src, dst) => {
            if (!replacedBeforeLink && src === replacedLockPath && dst.includes('.takeover.')) {
              replacedBeforeLink = true
              // Simulate another worker removing the abandoned lock and a live owner acquiring it
              realFs.unlinkSync(replacedLockPath)
              realFs.writeFileSync(replacedLockPath, liveReplacementPayload, 'utf8')
            }
            return realFs.linkSync(src, dst)
          },
        },
      })

      freeInodes = 0
      const fetch2 = sinon.spy((k, done) => done(null, { bypass: true }))
      const done2 = sinon.spy()
      fsCache2.withCache('trigger-replacement-race', fetch2, done2)

      assert.strictEqual(replacedBeforeLink, true)
      assert.strictEqual(realFs.existsSync(replacedLockPath), true)
      assert.strictEqual(realFs.readFileSync(replacedLockPath, 'utf8'), liveReplacementPayload)
      assert.deepStrictEqual(
        realFs.readdirSync(cacheDir).filter(name => name.includes('.takeover.')),
        []
      )

      // Case 3: second inode-exhaustion round while dd-epoch-floor already exists at currFloor 1
      // and dd-epoch/ still cannot be created -> appends currFloor 2 to dd-epoch-floor with zero
      // new inodes, frees both abandoned gen 1 locks, caches at gen 2, and blocks gen 1 overwrite
      realFs.unlinkSync(replacedLockPath)
      const round2Lock1 = path.join(cacheDir, 'dd-round2-1.g1.lock')
      const round2Lock2 = path.join(cacheDir, 'dd-round2-2.g1.lock')
      for (const [lockPath, token] of [[round2Lock1, 'r2-dead-1'], [round2Lock2, 'r2-dead-2']]) {
        realFs.writeFileSync(lockPath, JSON.stringify({
          token,
          pid: process.pid,
          host: 'other-host',
          timestamp: staleTs,
        }), 'utf8')
        realFs.utimesSync(lockPath, staleSec, staleSec)
      }

      freeInodes = 0
      const fsCache3 = loadFsCache({ fs: makeInodeFs() })
      const fetch3 = sinon.spy((cacheKey, done) => {
        fsCache3.writeToCache(cacheKey, { round: 2 })
        done(null, { round: 2 })
      })
      const done3 = sinon.spy()
      fsCache3.withCache('round2-1', fetch3, done3)

      sinon.assert.calledOnce(fetch3)
      sinon.assert.calledOnceWithExactly(done3, null, { round: 2 })
      assert.strictEqual(realFs.existsSync(round2Lock1), false)
      assert.strictEqual(realFs.existsSync(round2Lock2), false)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-round2-1.g2.json')), true)
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-round2-1.g1.json'),
        JSON.stringify({ timestamp: Date.now(), data: { staleRound1: true } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache3.readFromCache('round2-1'), { data: { round: 2 } })

      // Case 4: once inodes return and normal floor rotation commits dd-epoch/step.1 above
      // dd-epoch-floor, dd-epoch/ supersedes dd-epoch-floor cleanly
      freeInodes = 100
      realFs.unlinkSync(activeLock)
      realFs.unlinkSync(hitBackedLock)
      const markerKeyDir = path.join(cacheDir, 'dd-gen', 'retired-after-emergency')
      realFs.mkdirSync(markerKeyDir, { recursive: true, mode: 0o700 })
      const oldMarkerPath = path.join(markerKeyDir, '2')
      realFs.writeFileSync(oldMarkerPath, '', { mode: 0o600 })
      const oldMarkerSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      realFs.utimesSync(oldMarkerPath, oldMarkerSec, oldMarkerSec)
      clock.tick(65 * 60 * 1000)
      const fsCache4 = loadFsCache({ fs: makeInodeFs() })
      fsCache4.writeToCache('promote-emergency-floor', { promoted: true })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.1')), true)
      const promotedStep = JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'step.1'), 'utf8'))
      assert.strictEqual(promotedStep.currFloor, 3)

      // Case 5: when dd-epoch/ already exists under 0 free inodes, recovery advances the floor
      // via zero-inode hardlink directly into dd-epoch/step.2 and its create-only floor marker
      const staleTs5 = Date.now() - 240_000
      const staleSec5 = staleTs5 / 1000
      const epochDirLocks = [
        path.join(cacheDir, 'dd-epoch-dir-1.g3.lock'),
        path.join(cacheDir, 'dd-epoch-dir-2.g3.lock'),
        path.join(cacheDir, 'dd-epoch-dir-3.g3.lock'),
      ]
      for (const [idx, lockPath] of epochDirLocks.entries()) {
        realFs.writeFileSync(lockPath, JSON.stringify({
          token: `ed-dead-${idx}`,
          pid: process.pid,
          host: 'other-host',
          timestamp: staleTs5,
        }), 'utf8')
        realFs.utimesSync(lockPath, staleSec5, staleSec5)
      }

      freeInodes = 0
      const fsCache5 = loadFsCache({ fs: makeInodeFs() })
      const fetch5 = sinon.spy((cacheKey, done) => {
        fsCache5.writeToCache(cacheKey, { gen: 4 })
        done(null, { gen: 4 })
      })
      const done5 = sinon.spy()
      fsCache5.withCache('epoch-dir-1', fetch5, done5)

      sinon.assert.calledOnce(fetch5)
      sinon.assert.calledOnceWithExactly(done5, null, { gen: 4 })
      for (const lockPath of epochDirLocks) {
        assert.strictEqual(realFs.existsSync(lockPath), false)
      }
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.2')), true)
      const step2 = JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'step.2'), 'utf8'))
      assert.strictEqual(step2.currFloor, 4)
      assert.strictEqual(
        realFs.existsSync(epochPath(cacheDir, `step.2.floor.4.3.${step2.rotatedAt}`)),
        true
      )
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-epoch-dir-1.g4.json')), true)
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-epoch-dir-1.g3.json'),
        JSON.stringify({ timestamp: Date.now(), data: { staleGen3: true } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache5.readFromCache('epoch-dir-1'), { data: { gen: 4 } })

      // Case 6: fail-closed when floor retirement itself fails -> active-gen lock is NOT removed
      const failLock = path.join(cacheDir, 'dd-retire-fail.g4.lock')
      realFs.writeFileSync(failLock, JSON.stringify({
        token: 'dead-unretirable',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs5,
      }), 'utf8')
      realFs.utimesSync(failLock, staleSec5, staleSec5)

      freeInodes = 0
      const baseFs6 = makeInodeFs()
      const fsCache6 = loadFsCache({
        fs: {
          ...baseFs6,
          linkSync: (src, dst) => {
            if (typeof dst === 'string' && dst.includes(`${path.sep}dd-epoch${path.sep}step.`)) {
              throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
            }
            return realFs.linkSync(src, dst)
          },
        },
      })
      const fetch6 = sinon.spy((k, done) => done(null, { bypass: true }))
      const done6 = sinon.spy()
      fsCache6.withCache('retire-fail', fetch6, done6)

      assert.strictEqual(realFs.existsSync(failLock), true)
      assert.deepStrictEqual(
        realFs.readdirSync(cacheDir).filter(name => name.includes('.takeover.')),
        []
      )

      // Corrupt dd-epoch-floor fails closed rather than dropping currFloor back to 0
      realFs.writeFileSync(path.join(cacheDir, 'dd-epoch-floor'), 'not-valid-json\n', 'utf8')
      assert.strictEqual(fsCache6.readFromCache('epoch-dir-1'), undefined)
    })

    it('reclaims expired cache blocks behind abandoned stale locks under ENOSPC', function () {
      if (process.platform === 'win32') {
        // In-place O_NOFOLLOW block truncation is POSIX-only.
        this.skip()
      }
      useFakeClock()
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      let diskFull = true
      const fsCache = loadFsCache({
        fs: {
          mkdirSync: (target, opts) => {
            if (diskFull && typeof target === 'string' && target.includes('.decision')) {
              throw enospc()
            }
            return realFs.mkdirSync(target, opts)
          },
          openSync: (target, flags, mode) => {
            const isCreate = (
              (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
              (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
            )
            if (diskFull && isCreate) throw enospc()
            return realFs.openSync(target, flags, mode)
          },
          writeFileSync: (target, data, opts) => {
            if (diskFull) throw enospc()
            return realFs.writeFileSync(target, data, opts)
          },
          ftruncateSync: (fd, len) => {
            const res = realFs.ftruncateSync(fd, len)
            diskFull = false
            return res
          },
        },
      })
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const intactKey = 'intact-recovers-behind-stale-lock'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${intactKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { intact: 'stale-lock-reclaimed' } }),
        'utf8'
      )

      const expiredJsonSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const staleLockTs = Date.now() - 10 * 60 * 1000
      const staleLockSec = staleLockTs / 1000

      // Expired .json behind an ACTIVE lock must NOT be truncated
      const activeLockedJson = path.join(cacheDir, 'dd-000-active-locked.json')
      const activeLockedContent = JSON.stringify({
        timestamp: Date.now() - 2 * 60 * 60 * 1000,
        data: { active: 'x'.repeat(256) },
      })
      realFs.writeFileSync(activeLockedJson, activeLockedContent, 'utf8')
      realFs.utimesSync(activeLockedJson, expiredJsonSec, expiredJsonSec)
      realFs.writeFileSync(
        path.join(cacheDir, 'dd-000-active-locked.lock'),
        JSON.stringify({ token: 'live-owner', pid: process.pid, host: os.hostname(), timestamp: Date.now() }),
        'utf8'
      )

      // Expired .json behind an ABANDONED STALE lock -> truncated to free data blocks
      const staleLockedJson = path.join(cacheDir, 'dd-zzz-stale-locked.json')
      const staleLockPath = path.join(cacheDir, 'dd-zzz-stale-locked.lock')
      realFs.writeFileSync(
        staleLockedJson,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { stale: 'y'.repeat(512) } }),
        'utf8'
      )
      realFs.utimesSync(staleLockedJson, expiredJsonSec, expiredJsonSec)
      realFs.writeFileSync(
        staleLockPath,
        JSON.stringify({ token: 'abandoned-owner', pid: process.pid, host: 'other-host', timestamp: staleLockTs }),
        'utf8'
      )
      realFs.utimesSync(staleLockPath, staleLockSec, staleLockSec)

      const step1Path = writeEpochFile(
        cacheDir,
        'step.1',
        JSON.stringify({ step: 1, currFloor: 2, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        (Date.now() - 20_000) / 1000
      )

      const fetchFn = sinon.spy()
      const done = sinon.spy()
      fsCache.withCache(intactKey, fetchFn, done)

      sinon.assert.notCalled(fetchFn)
      sinon.assert.calledOnceWithExactly(done, null, { intact: 'stale-lock-reclaimed' })
      assert.strictEqual(realFs.lstatSync(staleLockedJson).size, 0)
      assert.strictEqual(realFs.existsSync(staleLockPath), false)
      assert.strictEqual(realFs.readFileSync(activeLockedJson, 'utf8'), activeLockedContent)
      assert.strictEqual(realFs.existsSync(step1Path), true)
      assert.strictEqual(realFs.lstatSync(epochPath(cacheDir, 'step.1.decision')).isDirectory(), true)
    })

    it('rotates priority candidates, reserves non-priority capacity, and preserves ordinary prune schedule', () => {
      useFakeClock()
      const randomStub = sinon.stub(Math, 'random').returns(0)
      try {
        const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        const cacheDirHolder = { dir: '' }
        let diskFull = true
        const makeSortedQuotaFs = () => ({
          readdirSync: (target, ...args) => {
            const entries = realFs.readdirSync(target, ...args)
            return target === cacheDirHolder.dir ? [...entries].sort() : entries
          },
          mkdirSync: (target, opts) => {
            if (diskFull && typeof target === 'string' && target.includes('.decision')) {
              throw enospc()
            }
            return realFs.mkdirSync(target, opts)
          },
          openSync: (target, flags, mode) => {
            const isCreate = (
              (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
              (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
            )
            if (diskFull && isCreate) throw enospc()
            return realFs.openSync(target, flags, mode)
          },
          writeFileSync: (target, data, opts) => {
            if (diskFull) throw enospc()
            return realFs.writeFileSync(target, data, opts)
          },
          unlinkSync: (target) => {
            const res = realFs.unlinkSync(target)
            if (typeof target === 'string' && target.startsWith(cacheDirHolder.dir)) {
              diskFull = false
            }
            return res
          },
        })

        // Case 1: 205 fresh temp files sorted before 1 expired temp file -> recovery rotates
        // priority candidates across passes instead of repeating the same 200 fresh temp files
        const fsCache1 = loadFsCache({ fs: makeSortedQuotaFs() })
        const cacheDir1 = fsCache1.getCacheDir()
        cacheDirHolder.dir = cacheDir1
        realFs.mkdirSync(cacheDir1, { recursive: true, mode: 0o700 })

        const intactKey = 'intact-priority-rotation'
        realFs.writeFileSync(
          path.join(cacheDir1, `dd-${intactKey}.json`),
          JSON.stringify({ timestamp: Date.now(), data: { intact: 'rotated' } }),
          'utf8'
        )
        const freshSec = Date.now() / 1000
        for (let i = 0; i < 205; i++) {
          const p = path.join(cacheDir1, `dd-a-fresh-${String(i).padStart(3, '0')}.json.tmp.1.a`)
          realFs.writeFileSync(p, 'fresh', 'utf8')
          realFs.utimesSync(p, freshSec, freshSec)
        }
        const expiredTailTmp = path.join(cacheDir1, 'dd-z-expired-tail.json.tmp.1.z')
        const expiredTmpSec = (Date.now() - 10 * 60 * 1000) / 1000
        realFs.writeFileSync(expiredTailTmp, 'expired', 'utf8')
        realFs.utimesSync(expiredTailTmp, expiredTmpSec, expiredTmpSec)
        writeEpochFile(
          cacheDir1,
          'step.1',
          JSON.stringify({ step: 1, currFloor: 2, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          (Date.now() - 20_000) / 1000
        )

        // Pass 1 checks the first slice of fresh temp files and bypasses
        const bypass1 = sinon.spy((cacheKey, done) => done(null, { from: 'bypass-1' }))
        const bypassDone1 = sinon.spy()
        fsCache1.withCache(intactKey, bypass1, bypassDone1)
        sinon.assert.calledOnce(bypass1)
        assert.strictEqual(realFs.existsSync(expiredTailTmp), true)

        // Pass 2 after DISK_FULL_RECOVERY_INTERVAL_MS rotates past index 200 and reclaims the expired temp file
        clock.tick(10_001)
        const hitFetch1 = sinon.spy()
        const hitDone1 = sinon.spy()
        fsCache1.withCache(intactKey, hitFetch1, hitDone1)
        sinon.assert.notCalled(hitFetch1)
        sinon.assert.calledOnceWithExactly(hitDone1, null, { intact: 'rotated' })
        assert.strictEqual(realFs.existsSync(expiredTailTmp), false)

        // Case 2: 220 fresh temp files sorted before 1 expired .json -> reserved non-priority
        // capacity reclaims the expired .json on the first recovery pass
        diskFull = true
        const expiredJsonPath = path.join(cacheDir1, 'dd-zzz-expired-reserved.json')
        const expiredJsonSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
        realFs.writeFileSync(
          expiredJsonPath,
          JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { old: true } }),
          'utf8'
        )
        realFs.utimesSync(expiredJsonPath, expiredJsonSec, expiredJsonSec)
        for (let i = 205; i < 220; i++) {
          const p = path.join(cacheDir1, `dd-a-fresh-${String(i).padStart(3, '0')}.json.tmp.1.a`)
          realFs.writeFileSync(p, 'fresh', 'utf8')
          realFs.utimesSync(p, Date.now() / 1000, Date.now() / 1000)
        }
        writeEpochFile(
          cacheDir1,
          'step.2',
          JSON.stringify({ step: 2, currFloor: 3, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          (Date.now() - 20_000) / 1000
        )

        const fsCache2 = loadFsCache({ fs: makeSortedQuotaFs() })
        const hitFetch2 = sinon.spy()
        const hitDone2 = sinon.spy()
        fsCache2.withCache(intactKey, hitFetch2, hitDone2)
        sinon.assert.notCalled(hitFetch2)
        sinon.assert.calledOnceWithExactly(hitDone2, null, { intact: 'rotated' })
        assert.strictEqual(realFs.existsSync(expiredJsonPath), false)

        // Case 2b: both priority (>200) and non-priority (>100) exceed half the budget ->
        // recovery rotates both slices across passes and reclaims an expired tail .json
        const freshJsonPaths = []
        const nowSec2b = Date.now() / 1000
        for (let i = 0; i < 120; i++) {
          const p = path.join(cacheDir1, `dd-a-fresh-json-${String(i).padStart(3, '0')}.json`)
          realFs.writeFileSync(p, JSON.stringify({ timestamp: Date.now(), data: { i } }), 'utf8')
          realFs.utimesSync(p, nowSec2b, nowSec2b)
          freshJsonPaths.push(p)
        }
        const expiredTailJsonPath = path.join(cacheDir1, 'dd-zzz-expired-tail-other.json')
        realFs.writeFileSync(
          expiredTailJsonPath,
          JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { oldTail: true } }),
          'utf8'
        )
        realFs.utimesSync(expiredTailJsonPath, expiredJsonSec, expiredJsonSec)
        diskFull = true
        writeEpochFile(
          cacheDir1,
          'step.3',
          JSON.stringify({ step: 3, currFloor: 4, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          (Date.now() - 20_000) / 1000
        )

        const fsCache2b = loadFsCache({ fs: makeSortedQuotaFs() })
        const bypass2b = sinon.spy((cacheKey, done) => done(null, { from: 'bypass-2b' }))
        fsCache2b.withCache(intactKey, bypass2b, sinon.spy())
        sinon.assert.calledOnce(bypass2b)
        assert.strictEqual(realFs.existsSync(expiredTailJsonPath), true)

        clock.tick(10_001)
        const hitFetch2b = sinon.spy()
        const hitDone2b = sinon.spy()
        fsCache2b.withCache(intactKey, hitFetch2b, hitDone2b)
        sinon.assert.notCalled(hitFetch2b)
        sinon.assert.calledOnceWithExactly(hitDone2b, null, { intact: 'rotated' })
        assert.strictEqual(realFs.existsSync(expiredTailJsonPath), false)

        // Case 3: disk-full recovery passes do NOT reset the ordinary 5-minute pruning timer
        for (const p of freshJsonPaths) {
          if (realFs.existsSync(p)) realFs.unlinkSync(p)
        }
        for (let i = 0; i < 220; i++) {
          const p = path.join(cacheDir1, `dd-a-fresh-${String(i).padStart(3, '0')}.json.tmp.1.a`)
          if (realFs.existsSync(p)) realFs.unlinkSync(p)
        }
        diskFull = false
        const fsCache3 = loadFsCache({ fs: makeSortedQuotaFs() })
        // Trigger initial ordinary prune at t = 0
        fsCache3.writeToCache('ordinary-prune-baseline', { ok: true })

        // At t = 4m 55s, run a disk-full recovery pass that actually reclaims an expired temp file
        clock.tick(4 * 60 * 1000 + 55_000)
        const recoveryTmpPath = path.join(cacheDir1, 'dd-recovery-at-4m55s.json.tmp.1.r')
        realFs.writeFileSync(recoveryTmpPath, 'expired-for-recovery', 'utf8')
        const recoveryTmpSec = (Date.now() - 10 * 60 * 1000) / 1000
        realFs.utimesSync(recoveryTmpPath, recoveryTmpSec, recoveryTmpSec)
        diskFull = true
        writeEpochFile(
          cacheDir1,
          'step.4',
          JSON.stringify({ step: 4, currFloor: 5, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          (Date.now() - 20_000) / 1000
        )
        const hitFetch3 = sinon.spy()
        const hitDone3 = sinon.spy()
        fsCache3.withCache(intactKey, hitFetch3, hitDone3)
        sinon.assert.notCalled(hitFetch3)
        sinon.assert.calledOnceWithExactly(hitDone3, null, { intact: 'rotated' })
        assert.strictEqual(realFs.existsSync(recoveryTmpPath), false)

        // Advance just 6s past the 5m mark from t = 0 (only 6s after recovery) and place an expired
        // cache file; ordinary pruning must still run on schedule without waiting another 5m
        clock.tick(6_000)
        const ordinaryExpiredJson = path.join(cacheDir1, 'dd-ordinary-schedule-expired.json')
        realFs.writeFileSync(
          ordinaryExpiredJson,
          JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { stale: true } }),
          'utf8'
        )
        const staleOrdinarySec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
        realFs.utimesSync(ordinaryExpiredJson, staleOrdinarySec, staleOrdinarySec)

        fsCache3.writeToCache('ordinary-prune-on-schedule', { ok: true })
        assert.strictEqual(realFs.existsSync(ordinaryExpiredJson), false)
      } finally {
        randomStub.restore()
      }
    })

    it('triggers disk-space recovery when stale-lock takeover hits ENOSPC allocating generation state', () => {
      useFakeClock()
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })

      // Case 1: ENOSPC on mkdirSync when creating dd-gen/<key> during stale-lock takeover
      const cacheDir = loadFsCache().getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const orphanTmp1 = path.join(cacheDir, 'dd-orphan-dir-alloc.json.tmp.999.a')
      let failGenDirAlloc = true
      let genDirEnospcCount = 0
      const fsCacheDir = loadFsCache({
        fs: {
          mkdirSync: (target, opts) => {
            if (failGenDirAlloc && typeof target === 'string' && target.includes(`${path.sep}dd-gen`)) {
              genDirEnospcCount++
              throw enospc()
            }
            return realFs.mkdirSync(target, opts)
          },
          unlinkSync: (target) => {
            const res = realFs.unlinkSync(target)
            if (target === orphanTmp1) {
              assert.ok(genDirEnospcCount >= 1)
              failGenDirAlloc = false
            }
            return res
          },
        },
      })

      const key1 = 'takeover-enospc-gen-dir'
      const staleTs = Date.now() - 180_000
      const staleLock1 = path.join(cacheDir, `dd-${key1}.lock`)
      realFs.writeFileSync(staleLock1, JSON.stringify({
        token: 'stale-owner-1',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      const oldTmpSec = (Date.now() - 10 * 60 * 1000) / 1000
      realFs.writeFileSync(orphanTmp1, 'reclaimable', 'utf8')
      realFs.utimesSync(orphanTmp1, oldTmpSec, oldTmpSec)

      const fetch1 = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, key1)
        fsCacheDir.writeToCache(cacheKey, { recovered: 'gen-dir' })
        done(null, { recovered: 'gen-dir' })
      })
      const done1 = sinon.spy()
      fsCacheDir.withCache(key1, fetch1, done1)

      assert.ok(genDirEnospcCount >= 1)
      sinon.assert.calledOnce(fetch1)
      sinon.assert.calledOnceWithExactly(done1, null, { recovered: 'gen-dir' })
      assert.strictEqual(realFs.existsSync(orphanTmp1), false)
      assert.strictEqual(realFs.existsSync(staleLock1), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, key1, 1)), true)
      assert.deepStrictEqual(fsCacheDir.readFromCache(key1), { data: { recovered: 'gen-dir' } })

      // Case 2: ENOSPC on openSync when creating dd-gen/<key>/<gen> marker during stale-lock takeover
      let failGenMarkerAlloc = true
      let genMarkerEnospcCount = 0
      const key2 = 'takeover-enospc-gen-marker'
      const orphanTmp2 = path.join(cacheDir, 'dd-orphan-marker-alloc.json.tmp.999.b')
      const fsCacheMarker = loadFsCache({
        fs: {
          openSync: (target, flags, mode) => {
            if (
              failGenMarkerAlloc &&
              typeof target === 'string' &&
              target.includes(`${path.sep}dd-gen${path.sep}${key2}${path.sep}`)
            ) {
              genMarkerEnospcCount++
              throw enospc()
            }
            return realFs.openSync(target, flags, mode)
          },
          unlinkSync: (target) => {
            const res = realFs.unlinkSync(target)
            if (target === orphanTmp2) {
              assert.ok(genMarkerEnospcCount >= 1)
              failGenMarkerAlloc = false
            }
            return res
          },
        },
      })

      const staleLock2 = path.join(cacheDir, `dd-${key2}.lock`)
      realFs.writeFileSync(staleLock2, JSON.stringify({
        token: 'stale-owner-2',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.writeFileSync(orphanTmp2, 'reclaimable', 'utf8')
      realFs.utimesSync(orphanTmp2, oldTmpSec, oldTmpSec)

      const fetch2 = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, key2)
        fsCacheMarker.writeToCache(cacheKey, { recovered: 'gen-marker' })
        done(null, { recovered: 'gen-marker' })
      })
      const done2 = sinon.spy()
      fsCacheMarker.withCache(key2, fetch2, done2)

      assert.ok(genMarkerEnospcCount >= 1)
      sinon.assert.calledOnce(fetch2)
      sinon.assert.calledOnceWithExactly(done2, null, { recovered: 'gen-marker' })
      assert.strictEqual(realFs.existsSync(orphanTmp2), false)
      assert.strictEqual(realFs.existsSync(staleLock2), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, key2, 1)), true)
      assert.deepStrictEqual(fsCacheMarker.readFromCache(key2), { data: { recovered: 'gen-marker' } })
    })

    it('recovers and seals committed floor after 64+ abandoned O_EXCL floor rotations', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: valid step 1 (floor 2) followed by 64 abandoned steps (step.2..step.65) ->
      // lookup triggers maintenance sealing step 66 at floor 2, trims old steps, and serves hit
      const rotatedAt = Date.now() - 2 * 60 * 60 * 1000
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt,
      }))
      const staleStepSec = (Date.now() - 20_000) / 1000
      for (let step = 2; step <= 65; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 3, prevFloor: 2, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      const key = 'survives-64-abandoned-steps'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${key}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 2, ok: true } }),
        'utf8'
      )

      const fetch1 = sinon.spy()
      const done1 = sinon.spy()
      fsCache.withCache(key, fetch1, done1)

      sinon.assert.notCalled(fetch1)
      sinon.assert.calledOnceWithExactly(done1, null, { floor: 2, ok: true })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.66')), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'step.66'), 'utf8')).currFloor, 2)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.1')), false)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.62')), false)
      assert.deepStrictEqual(
        realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).filter(name => name.includes('.skip.')),
        []
      )

      // Case 2: 64 abandoned steps starting from floor 0 (no prior committed step) ->
      // writeToCache maintenance seals step 65 at floor 0 and restores hits
      realFs.rmSync(path.join(cacheDir, 'dd-epoch'), { recursive: true, force: true })
      for (let step = 1; step <= 64; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 1, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      const floor0Key = 'floor0-after-64-abandoned'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor0Key}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 0 } }),
        'utf8'
      )

      const fsCache2 = loadFsCache()
      fsCache2.writeToCache('maintenance-seal-64', { sealed: true })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.65')), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'step.65'), 'utf8')).currFloor, 0)
      assert.deepStrictEqual(fsCache2.readFromCache(floor0Key), { data: { floor: 0 } })
      assert.deepStrictEqual(fsCache2.readFromCache('maintenance-seal-64'), { data: { sealed: true } })

      // Case 3: fail-closed when the step beneath 64 abandoned steps is still initializing ->
      // maintenance must NOT roll back to floor 0 or seal over the initializing step
      realFs.rmSync(path.join(cacheDir, 'dd-epoch'), { recursive: true, force: true })
      const freshStepSec = Date.now() / 1000
      writeEpochFile(
        cacheDir,
        'step.1',
        JSON.stringify({ step: 1, currFloor: 5, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
        freshStepSec
      )
      for (let step = 2; step <= 65; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 6, prevFloor: 5, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }

      const fsCache3 = loadFsCache()
      assert.strictEqual(fsCache3.readFromCache(floor0Key), undefined)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.66')), false)
    })

    it('bounds abandoned-step recovery scans and retains progress across fresh workers', () => {
      useFakeClock()
      const setupCache = loadFsCache()
      const cacheDir = setupCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      const rotatedAt = Date.now() - 2 * 60 * 60 * 1000
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt,
      }))
      const staleStepSec = (Date.now() - 20_000) / 1000
      for (let step = 2; step <= 1001; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 3, prevFloor: 2, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      const key = 'bounded-1000-abandoned-steps'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${key}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 2, recovered: true } }),
        'utf8'
      )

      const stepFileRe = /[\\/]dd-epoch[\\/]step\.\d+$/

      // Case 1: simulated allocation failure (ENOSPC) prevents persisting skip progress ->
      // each fresh worker stops strictly at 64 step payload reads and misses cleanly
      const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      for (let workerIdx = 0; workerIdx < 2; workerIdx++) {
        let stepReads = 0
        let allocFailures = 0
        const workerCache = loadFsCache({
          fs: {
            readFileSync: (target, options) => {
              if (typeof target === 'string' && stepFileRe.test(target)) {
                stepReads++
              }
              return realFs.readFileSync(target, options)
            },
            openSync: (target, flags, mode) => {
              if (typeof target === 'string' && target.includes(`${path.sep}dd-epoch${path.sep}`)) {
                allocFailures++
                throw enospc()
              }
              return realFs.openSync(target, flags, mode)
            },
            linkSync: (src, dst) => {
              if (typeof dst === 'string' && dst.includes(`${path.sep}dd-epoch${path.sep}`)) {
                allocFailures++
                throw enospc()
              }
              return realFs.linkSync(src, dst)
            },
          },
        })
        assert.strictEqual(workerCache.readFromCache(key), undefined)
        assert.strictEqual(stepReads, 64)
        assert.ok(allocFailures >= 1)
      }

      // Case 2: healthy filesystem -> each fresh worker performs at most 3 bounded 64-step passes
      // (<= 192 step reads), persists `.skip.` range markers to retain progress across processes,
      // and converges to seal step 1002 and collapse dd-epoch/ back to the retained window
      let hit
      let sawPersistedSkipMarker = false
      let workerCount = 0
      while (!hit && workerCount < 10) {
        workerCount++
        let stepReads = 0
        const workerCache = loadFsCache({
          fs: {
            readFileSync: (target, options) => {
              if (typeof target === 'string' && stepFileRe.test(target)) {
                stepReads++
              }
              return realFs.readFileSync(target, options)
            },
          },
        })
        hit = workerCache.readFromCache(key)
        assert.ok(stepReads <= 192, `worker ${workerCount} read ${stepReads} step payloads (expected <= 192)`)
        if (!hit) {
          const skipFiles = realFs.readdirSync(path.join(cacheDir, 'dd-epoch'))
            .filter(name => name.includes('.skip.'))
          if (skipFiles.length > 0) {
            sawPersistedSkipMarker = true
          }
        }
      }

      assert.strictEqual(sawPersistedSkipMarker, true)
      assert.deepStrictEqual(hit, { data: { floor: 2, recovered: true } })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.1002')), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'step.1002'), 'utf8')).currFloor, 2)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.1')), false)
      assert.ok(realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).length <= 10)
      assert.deepStrictEqual(
        realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).filter(name => name.includes('.skip.')),
        []
      )

      // Case 3: 130 abandoned steps above floor 0 on a hardlink-capable FS with 0 free inodes and
      // only 1 reclaimable orphan -> zero-inode hardlink skip markers never spend the reclaimed
      // inode, so the 1 reclaimed inode seals step 131 and serves the hit on the first request
      realFs.rmSync(path.join(cacheDir, 'dd-epoch'), { recursive: true, force: true })
      for (let step = 1; step <= 130; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 1, prevFloor: 0, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      const floor0Key = 'bounded-130-inode-exhausted'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor0Key}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 0, inodeSafe: true } }),
        'utf8'
      )
      const orphanTmp = path.join(cacheDir, 'dd-only-orphan.json.tmp.999.a')
      const oldTmpSec = (Date.now() - 10 * 60 * 1000) / 1000
      realFs.writeFileSync(orphanTmp, 'reclaimable', 'utf8')
      realFs.utimesSync(orphanTmp, oldTmpSec, oldTmpSec)

      let freeInodes = 0
      const inodeLimitedCache = loadFsCache({
        fs: {
          mkdirSync: (target, opts) => {
            if (typeof target === 'string' && target.startsWith(cacheDir) && !realFs.existsSync(target)) {
              if (freeInodes <= 0) throw enospc()
              freeInodes--
            }
            return realFs.mkdirSync(target, opts)
          },
          openSync: (target, flags, mode) => {
            const isCreate = (
              (typeof flags === 'number' && (flags & realFs.constants.O_CREAT) !== 0) ||
              (typeof flags === 'string' && (flags.includes('w') || flags.includes('x')))
            )
            if (isCreate && typeof target === 'string' && target.startsWith(cacheDir)) {
              const existed = realFs.existsSync(target)
              if (!existed && freeInodes <= 0) throw enospc()
              const fd = realFs.openSync(target, flags, mode)
              if (!existed) freeInodes--
              return fd
            }
            return realFs.openSync(target, flags, mode)
          },
          writeFileSync: (target, data, opts) => {
            if (typeof target === 'string' && target.startsWith(cacheDir)) {
              const existed = realFs.existsSync(target)
              if (!existed && freeInodes <= 0) throw enospc()
              const res = realFs.writeFileSync(target, data, opts)
              if (!existed) freeInodes--
              return res
            }
            return realFs.writeFileSync(target, data, opts)
          },
          unlinkSync: (target) => {
            let freesInode = false
            if (typeof target === 'string' && target.startsWith(cacheDir)) {
              try {
                freesInode = realFs.lstatSync(target).nlink <= 1
              } catch {
                freesInode = false
              }
            }
            const res = realFs.unlinkSync(target)
            if (freesInode) freeInodes++
            return res
          },
          rmdirSync: (target, opts) => {
            const res = realFs.rmdirSync(target, opts)
            if (typeof target === 'string' && target.startsWith(cacheDir)) {
              freeInodes++
            }
            return res
          },
        },
      })
      const fetch130 = sinon.spy()
      const done130 = sinon.spy()
      inodeLimitedCache.withCache(floor0Key, fetch130, done130)

      sinon.assert.notCalled(fetch130)
      sinon.assert.calledOnceWithExactly(done130, null, { floor: 0, inodeSafe: true })
      assert.strictEqual(realFs.existsSync(orphanTmp), false)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.131')), true)
      assert.ok(realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).length <= 10)

      // Case 4: 128 abandoned steps above a committed floor -> withCache serves the first request
      // from cache and seals/prunes dd-epoch/ so subsequent hits enumerate <= 10 entries; and when
      // a larger 256-step tail resumes via skip markers, the hit immediately seals and prunes it
      realFs.rmSync(path.join(cacheDir, 'dd-epoch'), { recursive: true, force: true })
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt,
      }))
      for (let step = 2; step <= 129; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 3, prevFloor: 2, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      const cache128 = loadFsCache()
      const fetch128 = sinon.spy()
      const done128 = sinon.spy()
      cache128.withCache(key, fetch128, done128)

      sinon.assert.notCalled(fetch128)
      sinon.assert.calledOnceWithExactly(done128, null, { floor: 2, recovered: true })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.130')), true)
      assert.ok(realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).length <= 10)

      // Larger 256-step tail: pre-seeded skip markers let the lookup resolve step 1 directly ->
      // readDirFloor seals step 258 and prunes dd-epoch/ immediately when hits resume
      realFs.rmSync(path.join(cacheDir, 'dd-epoch'), { recursive: true, force: true })
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt,
      }))
      for (let step = 2; step <= 257; step++) {
        writeEpochFile(
          cacheDir,
          `step.${step}`,
          JSON.stringify({ step, currFloor: 3, prevFloor: 2, rotatedAt: Date.now(), pending: true }),
          staleStepSec
        )
        realFs.mkdirSync(epochPath(cacheDir, `step.${step}.decision`), { mode: 0o700 })
      }
      realFs.linkSync(epochPath(cacheDir, 'step.257'), epochPath(cacheDir, 'step.257.skip.130'))
      realFs.linkSync(epochPath(cacheDir, 'step.129'), epochPath(cacheDir, 'step.129.skip.2'))

      const cache256 = loadFsCache()
      assert.deepStrictEqual(cache256.readFromCache(key), { data: { floor: 2, recovered: true } })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.258')), true)
      assert.ok(realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).length <= 10)
      assert.deepStrictEqual(
        realFs.readdirSync(path.join(cacheDir, 'dd-epoch')).filter(name => name.includes('.skip.')),
        []
      )
    })

    it('makes O_EXCL floor step completion and abandonment mutually exclusive to prevent floor rollbacks', () => {
      useFakeClock()
      const recoveryCache = loadFsCache()
      const cacheDir = recoveryCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: abandonment wins the decision race -> stalled fallback writer finishes writing
      // step 1 AFTER step 1 was classified as abandoned, yet readers never see floor 2 and no
      // rollback can occur when recovery seals step 2 at floor 0
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const marker1 = writeKeyGenMarker(cacheDir, 'race-abandoned', 1, oldSec)

      const step1Path = epochPath(cacheDir, 'step.1')
      const step1DecisionPath = `${step1Path}.decision`
      const step2Path = epochPath(cacheDir, 'step.2')

      let abandonedDuringWrite = false
      const slowWriterCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          openSync: (filePath, flags, mode) => {
            const fd = realFs.openSync(filePath, flags, mode)
            if (filePath === step1Path) {
              // Pin mtime to fake clock so abandonment age matches fake clock
              const createdSec = Date.now() / 1000
              realFs.utimesSync(step1Path, createdSec, createdSec)
            }
            return fd
          },
          writeSync: (fd, buf, offset, length, position) => {
            if (!abandonedDuringWrite && Buffer.isBuffer(buf) && buf.toString('utf8').includes('"step":1')) {
              abandonedDuringWrite = true
              // Simulate writer stalling past TAKEOVER_LOCK_TIMEOUT_MS while another worker abandons step 1
              clock.tick(10_000)
              // Peer reads floor -> atomically creates step1DecisionPath as a directory (abandoned)
              assert.strictEqual(path.basename(recoveryCache.getCachePath('peer-check')), 'dd-peer-check.json')
              assert.strictEqual(realFs.lstatSync(step1DecisionPath).isDirectory(), true)
            }
            return realFs.writeSync(fd, buf, offset, length, position)
          },
        },
      })

      slowWriterCache.writeToCache('slow-writer-trigger', { ok: true })
      assert.strictEqual(abandonedDuringWrite, true)
      assert.strictEqual(realFs.lstatSync(step1DecisionPath).isDirectory(), true)
      // Late writer wrote pending JSON into step 1, yet floor remains 0 (step 2 sealed at floor 0)
      assert.strictEqual(JSON.parse(realFs.readFileSync(step1Path, 'utf8')).currFloor, 2)
      assert.strictEqual(realFs.existsSync(step2Path), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(step2Path, 'utf8')).currFloor, 0)
      assert.strictEqual(path.basename(recoveryCache.getCachePath('post-abandon-key')), 'dd-post-abandon-key.json')
      // Obsolete marker was not retired because step 1 failed to commit
      assert.strictEqual(realFs.existsSync(marker1), true)

      // Case 2: commit wins the decision race right before recovery calls mkdirSync ->
      // recovery sees EEXIST with regular-file decisionPath, honors the committed floor,
      // and never rolls back floor 4 to floor 0
      const step3Path = epochPath(cacheDir, 'step.3')
      const step3DecisionPath = `${step3Path}.decision`
      const step4Path = epochPath(cacheDir, 'step.4')
      const step3RotatedAt = Date.now()
      const step3CreatedSec = Date.now() / 1000
      writeEpochFile(cacheDir, 'step.3', JSON.stringify({
        step: 3,
        currFloor: 4,
        prevFloor: 0,
        rotatedAt: step3RotatedAt,
        pending: true,
      }), step3CreatedSec)

      // Advance past abandonment timeout so racingReader tries to abandon step 3 via mkdirSync
      clock.tick(10_000)
      let committedBeforeMkdir = false
      const racingReaderCache = loadFsCache({
        fs: {
          mkdirSync: (dirPath, opts) => {
            if (!committedBeforeMkdir && dirPath === step3DecisionPath) {
              committedBeforeMkdir = true
              // Fallback writer commits step 3 right before mkdirSync executes
              const fd = realFs.openSync(
                step3DecisionPath,
                realFs.constants.O_CREAT | realFs.constants.O_EXCL | realFs.constants.O_WRONLY,
                0o600
              )
              realFs.closeSync(fd)
            }
            return realFs.mkdirSync(dirPath, opts)
          },
        },
      })

      // Entry written at floor 4 must remain reachable and recovery must NOT create a rollback step 4
      const floor4Key = 'commit-wins-floor4'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor4Key}.g4.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor4: true } }),
        'utf8'
      )
      assert.deepStrictEqual(racingReaderCache.readFromCache(floor4Key), { data: { floor4: true } })
      assert.strictEqual(committedBeforeMkdir, true)
      assert.strictEqual(realFs.lstatSync(step3DecisionPath).isFile(), true)
      // Trigger prune — must not seal step 4 with an older floor
      racingReaderCache.writeToCache('after-commit-wins', { ok: true })
      assert.strictEqual(realFs.existsSync(step4Path), false)
      assert.strictEqual(
        path.basename(racingReaderCache.getCachePath('after-commit-wins')),
        'dd-after-commit-wins.g4.json'
      )
      assert.deepStrictEqual(racingReaderCache.readFromCache(floor4Key), { data: { floor4: true } })
    })

    it('syncs fallback floor payloads before committing and excludes decisions from pruning budget', () => {
      useFakeClock()
      const baseCache = loadFsCache()
      const cacheDir = baseCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: O_EXCL fallback fsyncs the payload fd BEFORE creating the commit decision file
      const events = []
      const step1Path = epochPath(cacheDir, 'step.1')
      const step1DecisionPath = `${step1Path}.decision`
      let step1Fd
      const syncedFallbackCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          openSync: (filePath, flags, mode) => {
            const fd = realFs.openSync(filePath, flags, mode)
            if (filePath === step1Path) {
              step1Fd = fd
              events.push('open-step')
            } else if (filePath === step1DecisionPath) {
              events.push('open-decision')
            }
            return fd
          },
          fsyncSync: (fd) => {
            if (fd === step1Fd) events.push('fsync-step')
            return realFs.fsyncSync(fd)
          },
          closeSync: (fd) => {
            if (fd === step1Fd) {
              events.push('close-step')
              step1Fd = undefined
            }
            return realFs.closeSync(fd)
          },
        },
      })

      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'sync-retired', 1, oldSec)

      syncedFallbackCache.writeToCache('sync-trigger', { ok: true })
      assert.deepStrictEqual(events, ['open-step', 'fsync-step', 'close-step', 'open-decision'])
      assert.strictEqual(realFs.lstatSync(step1DecisionPath).isFile(), true)

      // Case 2: if fsyncSync fails on the fallback step payload, decisionPath is never published
      const step2Path = epochPath(cacheDir, 'step.2')
      const step2DecisionPath = `${step2Path}.decision`
      let step2Fd
      const failingSyncCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
          openSync: (filePath, flags, mode) => {
            const fd = realFs.openSync(filePath, flags, mode)
            if (filePath === step2Path) step2Fd = fd
            return fd
          },
          fsyncSync: (fd) => {
            if (fd === step2Fd) {
              const createdSec = Date.now() / 1000
              realFs.utimesSync(step2Path, createdSec, createdSec)
              throw Object.assign(new Error('i/o error'), { code: 'EIO' })
            }
            return realFs.fsyncSync(fd)
          },
        },
      })
      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const marker2 = writeKeyGenMarker(cacheDir, 'fsync-fail', 3, oldSec2)

      failingSyncCache.writeToCache('fsync-fail-trigger', { ok: true })
      assert.strictEqual(realFs.existsSync(step2Path), true)
      assert.strictEqual(realFs.existsSync(step2DecisionPath), false)

      // Case 3: even if an unclean crash leaves a committed decision next to a truncated payload,
      // readers recover past TAKEOVER_LOCK_TIMEOUT_MS and pruning seals the next step
      realFs.writeFileSync(step2Path, '{"step":2,"currFloor":4', 'utf8')
      const crashSec = Date.now() / 1000
      realFs.utimesSync(step2Path, crashSec, crashSec)
      realFs.writeFileSync(step2DecisionPath, '', 'utf8')
      const unrelatedKey = 'unrelated-survives-crash'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${unrelatedKey}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { ok: true } }),
        'utf8'
      )

      clock.tick(10_000)
      assert.deepStrictEqual(baseCache.readFromCache(unrelatedKey), { data: { ok: true } })
      clock.tick(5 * 60 * 1000 + 1)
      baseCache.writeToCache('seal-after-crash', { ok: true })
      const step3Path = epochPath(cacheDir, 'step.3')
      assert.strictEqual(realFs.existsSync(step3Path), true)
      const step3Record = JSON.parse(realFs.readFileSync(step3Path, 'utf8'))
      assert.strictEqual(step3Record.currFloor, 4)
      assert.strictEqual(step3Record.prevFloor, 2)
      assert.strictEqual(realFs.existsSync(marker2), false)

      // Case 4: 205 historical epoch artifacts must not consume the 200-entry cache pruning budget;
      // the expired cache file is reclaimed in a single prune pass and old epoch steps are trimmed
      const expiredKeyPath = path.join(cacheDir, 'dd-zzz-expired-after-decisions.json')
      const expiredSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      realFs.writeFileSync(
        expiredKeyPath,
        JSON.stringify({ timestamp: Date.now() - 2 * 60 * 60 * 1000, data: { old: true } }),
        'utf8'
      )
      realFs.utimesSync(expiredKeyPath, expiredSec, expiredSec)
      for (let i = 10; i < 215; i++) {
        writeEpochFile(cacheDir, `step.${i}.decision`, '')
        writeEpochFile(cacheDir, `step.${i}.floor.${i}.${i}.0`, '')
      }

      clock.tick(5 * 60 * 1000 + 1)
      baseCache.writeToCache('prune-budget-trigger', { ok: true })
      assert.strictEqual(realFs.existsSync(expiredKeyPath), false)
      // Once step 215 seals step 214, historical steps strictly older than the retention window are pruned
      const remainingEpochEntries = realFs.readdirSync(path.join(cacheDir, 'dd-epoch'))
      assert.ok(remainingEpochEntries.length <= 16, `expected bounded dd-epoch, got ${remainingEpochEntries.length}`)
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.215')), true)
    })

    it('preserves committed floor and grace period independently of step payload when damaged', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Populate a valid entry AND a live fetch lock on floor 0 before rotating to floor 2
      const prevCachedKey = 'prev-floor-cached'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${prevCachedKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { prevFloor: true } }),
        'utf8'
      )
      const prevLockedKey = 'prev-floor-live-lock'
      const prevLockPath = path.join(cacheDir, `dd-${prevLockedKey}.lock`)
      realFs.writeFileSync(prevLockPath, JSON.stringify({
        token: 'live-prev-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now(),
      }), 'utf8')

      // Case 1 (hardlink path): floor 2 retires a generation-1 marker and writes a floor-2 entry,
      // then dd-epoch/step.1 is truncated (both fresh and stale mtimes). Recovery must preserve
      // floor 2 AND the floor-0 grace window (keeping prevFloor hits and live fetch locks).
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const retiredMarker = writeKeyGenMarker(cacheDir, 'retired-gen1', 1, oldSec)

      const floor2Key = 'written-at-floor-2'
      fsCache.writeToCache(floor2Key, { floor: 2 })
      const step1Path = epochPath(cacheDir, 'step.1')
      const step1Record = JSON.parse(realFs.readFileSync(step1Path, 'utf8'))
      const step1FloorMarker = epochPath(cacheDir, `step.1.floor.2.0.${step1Record.rotatedAt}`)
      assert.strictEqual(realFs.existsSync(retiredMarker), false)
      assert.strictEqual(realFs.existsSync(step1Path), true)
      assert.strictEqual(realFs.existsSync(step1FloorMarker), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${floor2Key}.g2.json`)), true)

      // Truncate dd-epoch/step.1 AND remove dd-epoch/head so recovery relies strictly on
      // step.1.floor.2.0.<rotatedAt>, both while fresh and after aging past TAKEOVER_LOCK_TIMEOUT_MS
      realFs.unlinkSync(epochPath(cacheDir, 'head'))
      realFs.truncateSync(step1Path, 0)
      const truncSec = Date.now() / 1000
      realFs.utimesSync(step1Path, truncSec, truncSec)
      assert.deepStrictEqual(fsCache.readFromCache(floor2Key), { data: { floor: 2 } })
      assert.deepStrictEqual(fsCache.readFromCache(prevCachedKey), { data: { prevFloor: true } })

      // Live fetch lock on prevFloor (0) is still honored during marker-only recovery (no duplicate fetch)
      const dupFetch = sinon.spy()
      const onPrevLockDone = sinon.spy()
      fsCache.withCache(prevLockedKey, dupFetch, onPrevLockDone)
      clock.tick(100)
      sinon.assert.notCalled(dupFetch)
      // Original owner publishes to floor 0 and releases its lock -> waiter receives the cached result
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${prevLockedKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { fromLivePrevOwner: true } }),
        'utf8'
      )
      realFs.unlinkSync(prevLockPath)
      clock.tick(100)
      sinon.assert.notCalled(dupFetch)
      sinon.assert.calledOnceWithExactly(onPrevLockDone, null, { fromLivePrevOwner: true })

      clock.tick(10_000)
      assert.deepStrictEqual(fsCache.readFromCache(floor2Key), { data: { floor: 2 } })
      assert.deepStrictEqual(fsCache.readFromCache(prevCachedKey), { data: { prevFloor: true } })
      assert.strictEqual(realFs.existsSync(`${step1Path}.decision`), false)

      let acquiredLockName
      const onLockedDone = sinon.spy()
      fsCache.withCache(
        'post-damage-lock-key',
        (cacheKey, done) => {
          acquiredLockName = path.basename(fsCache.getLockPath(cacheKey))
          fsCache.writeToCache(cacheKey, { ok: true })
          done(null, { ok: true })
        },
        onLockedDone
      )
      sinon.assert.calledOnceWithExactly(onLockedDone, null, { ok: true })
      assert.strictEqual(acquiredLockName, 'dd-post-damage-lock-key.g2.lock')
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, 'dd-post-damage-lock-key.lock')), false)

      // Pruning heals the damaged step by sealing step 2 at floor 2 while preserving prevFloor & rotatedAt
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('heal-step-1-trigger', { ok: true })
      const step2Path = epochPath(cacheDir, 'step.2')
      assert.strictEqual(realFs.existsSync(step2Path), true)
      const step2Record = JSON.parse(realFs.readFileSync(step2Path, 'utf8'))
      assert.strictEqual(step2Record.step, 2)
      assert.strictEqual(step2Record.currFloor, 2)
      assert.strictEqual(step2Record.prevFloor, 0)
      assert.strictEqual(step2Record.rotatedAt, step1Record.rotatedAt)
      assert.strictEqual(
        realFs.existsSync(epochPath(cacheDir, `step.2.floor.2.0.${step1Record.rotatedAt}`)),
        true
      )
      assert.deepStrictEqual(fsCache.readFromCache(floor2Key), { data: { floor: 2 } })
      assert.deepStrictEqual(fsCache.readFromCache(prevCachedKey), { data: { prevFloor: true } })

      // Case 2 (O_EXCL fallback path): step 3 rotates to floor 5 (retiring a gen-4 marker),
      // writes a floor-5 entry, then dd-epoch/step.3 is truncated -> backup payload in
      // step.3.decision preserves full floor 5 metadata; even if BOTH step 3 and its
      // decision file are truncated, step.3.floor.5.2.<rotatedAt> preserves floor 5 and grace.
      const fallbackCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
          },
        },
      })
      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const retiredGen4 = writeKeyGenMarker(cacheDir, 'retired-gen4', 4, oldSec2)

      const floor5Key = 'written-at-floor-5'
      fallbackCache.writeToCache(floor5Key, { floor: 5 })
      const step3Path = epochPath(cacheDir, 'step.3')
      const step3Record = JSON.parse(realFs.readFileSync(step3Path, 'utf8'))
      const step3DecisionPath = `${step3Path}.decision`
      const step3FloorMarker = epochPath(cacheDir, `step.3.floor.5.2.${step3Record.rotatedAt}`)
      assert.strictEqual(realFs.existsSync(retiredGen4), false)
      assert.strictEqual(realFs.lstatSync(step3DecisionPath).isFile(), true)
      assert.strictEqual(realFs.existsSync(step3FloorMarker), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${floor5Key}.g5.json`)), true)

      // Truncate step 3 payload only -> recovered from fsynced decision backup
      realFs.truncateSync(step3Path, 0)
      const truncSec3 = Date.now() / 1000
      realFs.utimesSync(step3Path, truncSec3, truncSec3)
      clock.tick(10_000)
      assert.deepStrictEqual(fallbackCache.readFromCache(floor5Key), { data: { floor: 5 } })

      // Truncate decision payload AND remove dd-epoch/head -> still recovered solely from
      // step.3.floor.5.2.<rotatedAt> (never floor 2)
      realFs.unlinkSync(epochPath(cacheDir, 'head'))
      realFs.truncateSync(step3DecisionPath, 0)
      assert.deepStrictEqual(fallbackCache.readFromCache(floor5Key), { data: { floor: 5 } })
      assert.strictEqual(path.basename(fallbackCache.getLockPath('floor5-lock-check')), 'dd-floor5-lock-check.g5.lock')

      clock.tick(5 * 60 * 1000 + 1)
      fallbackCache.writeToCache('heal-step-3-trigger', { ok: true })
      const step4Path = epochPath(cacheDir, 'step.4')
      assert.strictEqual(realFs.existsSync(step4Path), true)
      const step4Record = JSON.parse(realFs.readFileSync(step4Path, 'utf8'))
      assert.strictEqual(step4Record.step, 4)
      assert.strictEqual(step4Record.currFloor, 5)
      assert.strictEqual(step4Record.prevFloor, 2)
      assert.strictEqual(step4Record.rotatedAt, step3Record.rotatedAt)
      assert.strictEqual(
        realFs.existsSync(epochPath(cacheDir, `step.4.floor.5.2.${step3Record.rotatedAt}`)),
        true
      )
      assert.deepStrictEqual(fallbackCache.readFromCache(floor5Key), { data: { floor: 5 } })
    })

    it('preserves the cache floor when older epoch step records are removed', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Commit step 1 (floor 2) and step 2 (floor 5)
      const oldSec1 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'aged-step1', 1, oldSec1)
      fsCache.writeToCache('trigger-step1', { s: 1 })
      const step1Path = epochPath(cacheDir, 'step.1')
      const step1Record = JSON.parse(realFs.readFileSync(step1Path, 'utf8'))
      assert.strictEqual(realFs.existsSync(step1Path), true)

      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'aged-step2', 4, oldSec2)
      const floor5Key = 'survives-step1-deletion'
      fsCache.writeToCache(floor5Key, { floor: 5 })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, 'step.2')), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${floor5Key}.g5.json`)), true)

      // Simulate tmp cleaner deleting the oldest step record (step 1 and its floor marker)
      realFs.unlinkSync(step1Path)
      realFs.unlinkSync(epochPath(cacheDir, `step.1.floor.2.0.${step1Record.rotatedAt}`))

      // Floor 5 entry remains readable, locks stay in generation 5 (never gen 0)
      assert.deepStrictEqual(fsCache.readFromCache(floor5Key), { data: { floor: 5 } })
      assert.strictEqual(path.basename(fsCache.getLockPath('lock-after-step1-del')), 'dd-lock-after-step1-del.g5.lock')

      // Even when dd-epoch/head is ALSO removed alongside step 1, surviving step 2 still preserves floor 5
      realFs.unlinkSync(epochPath(cacheDir, 'head'))
      assert.deepStrictEqual(fsCache.readFromCache(floor5Key), { data: { floor: 5 } })
      assert.strictEqual(
        path.basename(fsCache.getLockPath('lock-no-head-no-step1')),
        'dd-lock-no-head-no-step1.g5.lock'
      )

      // Even if step 2's payload file is also removed while step.2.floor.5.* and
      // dd-epoch/head remain, recovery preserves floor 5 and seals step 3 without recreating step 1
      realFs.unlinkSync(epochPath(cacheDir, 'step.2'))
      assert.deepStrictEqual(fsCache.readFromCache(floor5Key), { data: { floor: 5 } })
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('seal-after-step2-del', { ok: true })
      assert.strictEqual(realFs.existsSync(step1Path), false)
      const step3Path = epochPath(cacheDir, 'step.3')
      assert.strictEqual(realFs.existsSync(step3Path), true)
      assert.strictEqual(JSON.parse(realFs.readFileSync(step3Path, 'utf8')).currFloor, 5)
    })

    it('recovers committed floor and seals abandoned steps across historical step gaps', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1 (no dd-epoch/head): valid step 1 (floor 2), missing step 2 (gap), and stale
      // abandoned step 3 -> lookups still serve floor-2 cache hits and pruning seals step 4
      const rotatedAt1 = Date.now() - 2 * 60 * 60 * 1000
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt: rotatedAt1,
      }))
      const staleSec = (Date.now() - 20_000) / 1000
      const abandonedStep3 = writeEpochFile(cacheDir, 'step.3', '', staleSec)

      const floor2Key = 'survives-gap-step1'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor2Key}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 2 } }),
        'utf8'
      )

      assert.deepStrictEqual(fsCache.readFromCache(floor2Key), { data: { floor: 2 } })
      fsCache.writeToCache('seal-gap-step3-trigger', { ok: true })
      const step4Path = epochPath(cacheDir, 'step.4')
      assert.strictEqual(realFs.existsSync(step4Path), true)
      assert.strictEqual(realFs.lstatSync(`${abandonedStep3}.decision`).isDirectory(), true)
      const step4Record = JSON.parse(realFs.readFileSync(step4Path, 'utf8'))
      assert.strictEqual(step4Record.step, 4)
      assert.strictEqual(step4Record.currFloor, 2)
      assert.strictEqual(step4Record.prevFloor, 0)
      assert.strictEqual(step4Record.rotatedAt, rotatedAt1)
      assert.deepStrictEqual(fsCache.readFromCache(floor2Key), { data: { floor: 2 } })

      // Case 2 (checkpoint bridges deleted committed step above step 4): commit step 5 (floor 6),
      // delete BOTH step.5 and its floor marker while dd-epoch/head survives, and leave
      // an abandoned step 6 -> recovery must keep floor 6 (never roll back to step 4 / floor 2)
      // and seal step 7 at floor 6
      clock.tick(65 * 60 * 1000)
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'aged-step5', 5, oldSec)
      const floor6Key = 'survives-deleted-step5-via-head'
      fsCache.writeToCache(floor6Key, { floor: 6 })
      const step5Path = epochPath(cacheDir, 'step.5')
      const step5Record = JSON.parse(realFs.readFileSync(step5Path, 'utf8'))
      assert.strictEqual(step5Record.currFloor, 6)

      realFs.unlinkSync(step5Path)
      realFs.unlinkSync(epochPath(cacheDir, `step.5.floor.6.2.${step5Record.rotatedAt}`))
      const staleSec6 = (Date.now() - 20_000) / 1000
      writeEpochFile(cacheDir, 'step.6', '', staleSec6)

      assert.deepStrictEqual(fsCache.readFromCache(floor6Key), { data: { floor: 6 } })
      assert.strictEqual(
        path.basename(fsCache.getLockPath('floor6-lock-after-gap')),
        'dd-floor6-lock-after-gap.g6.lock'
      )
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('seal-step6-via-head', { ok: true })
      const step7Path = epochPath(cacheDir, 'step.7')
      assert.strictEqual(realFs.existsSync(step7Path), true)
      const step7Record = JSON.parse(realFs.readFileSync(step7Path, 'utf8'))
      assert.strictEqual(step7Record.step, 7)
      assert.strictEqual(step7Record.currFloor, 6)
      assert.strictEqual(step7Record.prevFloor, 2)
      assert.strictEqual(step7Record.rotatedAt, step5Record.rotatedAt)
      assert.deepStrictEqual(fsCache.readFromCache(floor6Key), { data: { floor: 6 } })

      // Case 3 (stale head + missing intermediate step gap): head points to step 7 (floor 6),
      // step 8 is absent (gap), and step 9 (floor 10) is valid -> lookups discover step 9,
      // serve floor-10 cache hits, and refresh head without stopping at the gap
      const rotatedAt9 = Date.now()
      writeEpochFile(cacheDir, 'step.9', JSON.stringify({
        step: 9,
        currFloor: 10,
        prevFloor: 6,
        rotatedAt: rotatedAt9,
      }))
      const floor10Key = 'survives-stale-head-gap'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${floor10Key}.g10.json`),
        JSON.stringify({ timestamp: Date.now(), data: { floor: 10 } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache.readFromCache(floor10Key), { data: { floor: 10 } })
      assert.strictEqual(
        path.basename(fsCache.getLockPath('lock-after-stale-head-gap')),
        'dd-lock-after-stale-head-gap.g10.lock'
      )
      assert.strictEqual(JSON.parse(realFs.readFileSync(epochPath(cacheDir, 'head'), 'utf8')).step, 9)

      // Case 4 (floor marker only across missing head + missing earlier steps): delete step 9
      // and head, leaving only step.9.floor.10.6.<rotatedAt9> above step 7 -> floor 10 survives
      realFs.unlinkSync(epochPath(cacheDir, 'step.9'))
      realFs.unlinkSync(epochPath(cacheDir, 'head'))
      assert.deepStrictEqual(fsCache.readFromCache(floor10Key), { data: { floor: 10 } })
      assert.deepStrictEqual(fsCache.readFromCache(floor6Key), { data: { floor: 6 } })
    })

    it('preserves highest per-key generation across removed lower per-key markers', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Floor 5 with grace window to floor 2
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 5,
        prevFloor: 2,
        rotatedAt: Date.now(),
      }))

      // Active band gap: marker 6 was removed while marker 7 and .g7.json survive ->
      // readFromCache must hit gen 7 and locks must stay at gen 7 (never fall back to floor 5)
      const activeGapKey = 'per-key-gap-above-floor'
      writeKeyGenMarker(cacheDir, activeGapKey, 7)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${activeGapKey}.g7.json`),
        JSON.stringify({ timestamp: Date.now(), data: { gen: 7 } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache.readFromCache(activeGapKey), { data: { gen: 7 } })
      assert.strictEqual(path.basename(fsCache.getLockPath(activeGapKey)), `dd-${activeGapKey}.g7.lock`)
      const activeGapFetch = sinon.spy()
      const activeGapDone = sinon.spy()
      fsCache.withCache(activeGapKey, activeGapFetch, activeGapDone)
      sinon.assert.notCalled(activeGapFetch)
      sinon.assert.calledOnceWithExactly(activeGapDone, null, { gen: 7 })

      // Grace band gap: marker 3 was removed while marker 4 and .g4.json survive inside
      // [prevFloor=2, currFloor=5) -> fallback hit still reads gen 4
      const graceGapKey = 'per-key-gap-in-grace-band'
      writeKeyGenMarker(cacheDir, graceGapKey, 4)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${graceGapKey}.g4.json`),
        JSON.stringify({ timestamp: Date.now(), data: { gen: 4 } }),
        'utf8'
      )
      assert.deepStrictEqual(fsCache.readFromCache(graceGapKey), { data: { gen: 4 } })
    })

    it('avoids scanning the parent cache directory on ordinary cache lookups and contended polling', () => {
      useFakeClock()
      const readdirSpy = sinon.spy((...args) => realFs.readdirSync(...args))
      const fsCache = loadFsCache({
        fs: {
          readdirSync: readdirSpy,
        },
      })
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Populate unrelated entries in cacheDir alongside a warm entry and live fetch lock
      for (let i = 0; i < 200; i++) {
        realFs.writeFileSync(path.join(cacheDir, `unrelated-entry-${i}.dat`), '', 'utf8')
      }
      const warmKey = 'fast-path-warm-hit'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${warmKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { warm: 0 } }),
        'utf8'
      )
      const contendedKey = 'fast-path-contended'
      const contendedLockPath = path.join(cacheDir, `dd-${contendedKey}.lock`)
      realFs.writeFileSync(contendedLockPath, JSON.stringify({
        token: 'other-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now(),
      }), 'utf8')

      readdirSpy.resetHistory()
      for (let i = 0; i < 10; i++) {
        assert.deepStrictEqual(fsCache.readFromCache(warmKey), { data: { warm: 0 } })
      }
      const onContendedDone = sinon.spy()
      fsCache.withCache(contendedKey, sinon.spy(), onContendedDone)
      clock.tick(500)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${contendedKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { fromOwner: 0 } }),
        'utf8'
      )
      realFs.unlinkSync(contendedLockPath)
      clock.tick(500)
      sinon.assert.calledOnceWithExactly(onContendedDone, null, { fromOwner: 0 })
      const parentCacheDirScansBefore = readdirSpy.getCalls().filter(call => call.args[0] === cacheDir)
      assert.strictEqual(parentCacheDirScansBefore.length, 0)

      // Rotate to step 1 (floor 2) and step 2 (floor 5), delete step 1, then verify warm hits
      // and contended polling still never scan the parent cache directory
      const oldSec1 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'fast-rot1', 1, oldSec1)
      fsCache.writeToCache('trigger-fast-rot1', { ok: true })
      const step1Path = epochPath(cacheDir, 'step.1')
      const step1Record = JSON.parse(realFs.readFileSync(step1Path, 'utf8'))

      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      writeKeyGenMarker(cacheDir, 'fast-rot2', 4, oldSec2)
      const floor5Key = 'fast-path-floor5-hit'
      fsCache.writeToCache(floor5Key, { warm: 5 })
      realFs.unlinkSync(step1Path)
      realFs.unlinkSync(epochPath(cacheDir, `step.1.floor.2.0.${step1Record.rotatedAt}`))

      const contendedFloor5Key = 'fast-path-contended-floor5'
      const contendedFloor5Lock = path.join(cacheDir, `dd-${contendedFloor5Key}.g5.lock`)
      realFs.writeFileSync(contendedFloor5Lock, JSON.stringify({
        token: 'other-owner-g5',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now(),
      }), 'utf8')

      readdirSpy.resetHistory()
      for (let i = 0; i < 10; i++) {
        assert.deepStrictEqual(fsCache.readFromCache(floor5Key), { data: { warm: 5 } })
      }
      const onFloor5ContendedDone = sinon.spy()
      fsCache.withCache(contendedFloor5Key, sinon.spy(), onFloor5ContendedDone)
      clock.tick(500)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${contendedFloor5Key}.g5.json`),
        JSON.stringify({ timestamp: Date.now(), data: { fromOwner: 5 } }),
        'utf8'
      )
      realFs.unlinkSync(contendedFloor5Lock)
      clock.tick(500)
      sinon.assert.calledOnceWithExactly(onFloor5ContendedDone, null, { fromOwner: 5 })
      const parentCacheDirScansAfter = readdirSpy.getCalls().filter(call => call.args[0] === cacheDir)
      assert.strictEqual(parentCacheDirScansAfter.length, 0)
    })

    it('keeps valid floors readable when floor marker allocation fails while gating marker retirement', () => {
      useFakeClock()
      let failFloorMarkerAlloc = true
      const fsCache = loadFsCache({
        fs: {
          openSync: (filePath, flags, mode) => {
            if (failFloorMarkerAlloc && typeof filePath === 'string' && filePath.includes('.floor.')) {
              throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
            }
            return realFs.openSync(filePath, flags, mode)
          },
        },
      })
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Valid numbered step 1 at floor 2 without its floor marker yet, plus a valid floor-2 cache
      // entry and an aged sub-floor marker waiting to be retired
      const rotatedAt = Date.now() - 2 * 60 * 60 * 1000
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt,
      }))
      const key = 'readable-despite-enospc'
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${key}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { ok: true } }),
        'utf8'
      )
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const subFloorMarker = writeKeyGenMarker(cacheDir, 'sub-floor-gated', 1, oldSec)

      // Reading the valid floor-2 entry must still succeed even though floor marker creation hits ENOSPC
      assert.deepStrictEqual(fsCache.readFromCache(key), { data: { ok: true } })

      // Sub-floor marker retirement must NOT proceed while the floor marker cannot be persisted
      fsCache.writeToCache('enospc-prune-blocked', { ok: true })
      assert.strictEqual(realFs.existsSync(subFloorMarker), true)

      // Once allocation resumes, pruning persists the floor marker and retires the sub-floor marker
      failFloorMarkerAlloc = false
      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('enospc-prune-resumed', { ok: true })
      assert.strictEqual(realFs.existsSync(epochPath(cacheDir, `step.1.floor.2.0.${rotatedAt}`)), true)
      assert.strictEqual(realFs.existsSync(subFloorMarker), false)
      assert.deepStrictEqual(fsCache.readFromCache(key), { data: { ok: true } })
    })

    it('bounds per-key directory reads during marker retirement while preserving higher generations', () => {
      useFakeClock()
      const randomStub = sinon.stub(Math, 'random').returns(0)
      try {
        const readdirSpy = sinon.spy((target, ...args) => {
          const result = realFs.readdirSync(target, ...args)
          return target === genRootDir ? result.sort() : result
        })
        const fsCache = loadFsCache({
          fs: {
            readdirSync: readdirSpy,
          },
        })
        const cacheDir = fsCache.getCacheDir()
        const genRootDir = path.join(cacheDir, 'dd-gen')
        realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

        const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
        // 1,000 obsolete gen-1 keys plus two higher-generation keys outside the first 200-key window
        for (let i = 0; i < 1000; i++) {
          writeKeyGenMarker(cacheDir, `bulk-obsolete-${String(i).padStart(4, '0')}`, 1, oldSec)
        }
        const highGenKey = 'zzz-high-gen-survives-bounded-pass'
        const highGenMarker = writeKeyGenMarker(cacheDir, highGenKey, 9, oldSec)

        // A key that explicitly retired gen 0 -> gen 2 must not resurrect a stale gen-0 cache entry
        // if the bounded pass lands currFloor on 2
        const exactFloorKey = 'zzz-exact-floor-no-fallback'
        const exactFloorMarker = writeKeyGenMarker(cacheDir, exactFloorKey, 2, oldSec)
        realFs.writeFileSync(
          path.join(cacheDir, `dd-${exactFloorKey}.json`),
          JSON.stringify({ timestamp: Date.now(), data: { staleGen0: true } }),
          'utf8'
        )

        readdirSpy.resetHistory()
        fsCache.writeToCache('bounded-retirement-trigger', { ok: true })

        const perKeyReads = readdirSpy.getCalls().filter(
          call => typeof call.args[0] === 'string' && call.args[0].startsWith(`${genRootDir}${path.sep}`)
        )
        assert.ok(perKeyReads.length <= 405, `expected bounded per-key reads, got ${perKeyReads.length}`)

        const remainingBulk = realFs.readdirSync(genRootDir).filter(name => name.startsWith('bulk-obsolete-'))
        assert.strictEqual(remainingBulk.length, 800)
        assert.strictEqual(realFs.existsSync(highGenMarker), true)
        assert.strictEqual(path.basename(fsCache.getLockPath(highGenKey)), `dd-${highGenKey}.g9.lock`)
        assert.strictEqual(realFs.existsSync(exactFloorMarker), true)
        assert.strictEqual(fsCache.readFromCache(exactFloorKey), undefined)
      } finally {
        randomStub.restore()
      }
    })

    it('skips stray regular files under dd-gen while keeping unreadable directories fail-closed', () => {
      useFakeClock()
      let blockedDir = ''
      let genRootDir = ''
      const fsCache = loadFsCache({
        fs: {
          readdirSync: (target, ...args) => {
            if (blockedDir && target === blockedDir) {
              throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
            }
            const result = realFs.readdirSync(target, ...args)
            return genRootDir && target === genRootDir ? result.sort() : result
          },
        },
      })
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1: stray regular file (e.g. .DS_Store) inside dd-gen must not block reclaiming markers
      genRootDir = path.join(cacheDir, 'dd-gen')
      realFs.mkdirSync(genRootDir, { recursive: true, mode: 0o700 })
      const strayFilePath = path.join(genRootDir, '.DS_Store')
      realFs.writeFileSync(strayFilePath, 'finder-metadata', 'utf8')
      const oldSec = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const reclaimableMarker = writeKeyGenMarker(cacheDir, 'reclaimable-after-stray-file', 1, oldSec)

      fsCache.writeToCache('trigger-stray-file-skip', { ok: true })
      assert.strictEqual(realFs.existsSync(reclaimableMarker), false)
      assert.strictEqual(realFs.existsSync(strayFilePath), true)

      // Case 2: an unreadable key directory still fails closed and aborts retirement for that pass
      clock.tick(65 * 60 * 1000)
      const oldSec2 = (Date.now() - 2 * 60 * 60 * 1000) / 1000
      const blockedKey = 'aaa-unreadable-key-dir'
      writeKeyGenMarker(cacheDir, blockedKey, 3, oldSec2)
      blockedDir = path.join(genRootDir, blockedKey)
      const preservedMarker = writeKeyGenMarker(cacheDir, 'zzz-preserved-when-dir-unreadable', 2, oldSec2)

      fsCache.writeToCache('trigger-unreadable-dir-guard', { ok: true })
      assert.strictEqual(realFs.existsSync(preservedMarker), true)
    })
  })

  describe('atomic locks, token ownership, and crash recovery', () => {
    it('acquires lock via linkSync with JSON payload and falls back to openSync on ENOTSUP', () => {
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
      const openSpy = sinon.spy((...args) => realFs.openSync(...args))
      const fallbackCache = loadFsCache({
        fs: {
          linkSync: () => {
            throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' })
          },
          openSync: openSpy,
        },
      })

      const onFallbackDone = sinon.spy()
      fallbackCache.withCache(
        'open-fallback',
        (cacheKey, cb) => {
          const parsed = JSON.parse(realFs.readFileSync(fallbackCache.getLockPath(cacheKey), 'utf8'))
          assert.strictEqual(typeof parsed.token, 'string')
          fallbackCache.writeToCache(cacheKey, { fallback: true })
          cb(null, { fallback: true })
        },
        onFallbackDone
      )
      sinon.assert.calledOnceWithExactly(onFallbackDone, null, { fallback: true })
      sinon.assert.calledOnce(openSpy)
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

    it('recovers cache keys and prunes stale locks after all eight takeover slots expire', () => {
      useFakeClock()
      const fsCache = loadFsCache()
      const cacheDir = fsCache.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Case 1 (request path): stale lock + 8 expired takeover markers (0..7) recovers cleanly,
      // advances the key generation, caches the replacement, and removes the stale lock & markers
      const key1 = 'exhausted-takeover-request'
      const lockPath1 = fsCache.getLockPath(key1)
      const staleContent1 = JSON.stringify({
        token: 'crashed-owner-1',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now() - 300_000,
      })
      const staleId1 = staleLockId(staleContent1)
      realFs.writeFileSync(lockPath1, staleContent1, 'utf8')
      const expiredTakeoverTs = Date.now() - 300_000
      const markerPaths1 = []
      for (let gen = 0; gen < 8; gen++) {
        const markerPath = `${lockPath1}.takeover.${staleId1}.${gen}`
        realFs.writeFileSync(markerPath, JSON.stringify({
          token: `expired-takeover-${gen}`,
          pid: process.pid,
          host: 'other-host',
          timestamp: expiredTakeoverTs,
        }), 'utf8')
        markerPaths1.push(markerPath)
      }

      const fetch1 = sinon.spy((cacheKey, done) => {
        assert.strictEqual(cacheKey, key1)
        fsCache.writeToCache(cacheKey, { recovered: true })
        done(null, { recovered: true })
      })
      const onDone1 = sinon.spy()
      fsCache.withCache(key1, fetch1, onDone1)
      sinon.assert.calledOnce(fetch1)
      sinon.assert.calledOnceWithExactly(onDone1, null, { recovered: true })

      // Generation advanced to 1, stale lock & all 8 markers cleaned up, new cache entry hit
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, key1, 1)), true)
      assert.strictEqual(realFs.existsSync(lockPath1), false)
      for (const markerPath of markerPaths1) {
        assert.strictEqual(realFs.existsSync(markerPath), false)
      }
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${key1}.g1.json`)), true)
      const secondFetch1 = sinon.spy()
      const onSecondDone1 = sinon.spy()
      fsCache.withCache(key1, secondFetch1, onSecondDone1)
      sinon.assert.notCalled(secondFetch1)
      sinon.assert.calledOnceWithExactly(onSecondDone1, null, { recovered: true })

      // Case 2 (pruning path): long-stale lock + 8 expired takeover markers (0..7) is pruned
      // behind generation fencing and all 8 stale markers are cleaned up
      const key2 = 'exhausted-takeover-prune'
      const lockPath2 = fsCache.getLockPath(key2)
      const oldSec = (Date.now() - 300_000) / 1000
      const staleContent2 = JSON.stringify({
        token: 'crashed-owner-2',
        pid: process.pid,
        host: 'other-host',
        timestamp: Date.now() - 300_000,
      })
      const staleId2 = staleLockId(staleContent2)
      realFs.writeFileSync(lockPath2, staleContent2, 'utf8')
      realFs.utimesSync(lockPath2, oldSec, oldSec)
      const markerPaths2 = []
      for (let gen = 0; gen < 8; gen++) {
        const markerPath = `${lockPath2}.takeover.${staleId2}.${gen}`
        realFs.writeFileSync(markerPath, JSON.stringify({
          token: `expired-prune-takeover-${gen}`,
          pid: process.pid,
          host: 'other-host',
          timestamp: Date.now() - 300_000,
        }), 'utf8')
        realFs.utimesSync(markerPath, oldSec, oldSec)
        markerPaths2.push(markerPath)
      }

      clock.tick(5 * 60 * 1000 + 1)
      fsCache.writeToCache('prune-exhausted-trigger', { ok: true })
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, key2, 1)), true)
      assert.strictEqual(realFs.existsSync(lockPath2), false)
      for (const markerPath of markerPaths2) {
        assert.strictEqual(realFs.existsSync(markerPath), false)
      }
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

    it('prevents a stalled lock owner from overwriting a replacement process cache entry', () => {
      useFakeClock()

      // Case 1: stalled owner's lock expires, another process takes over and caches gen 1,
      // and stalled owner completes later — writeToCache must NOT overwrite gen 1's entry
      const key = 'stalled-owner-no-clobber'
      const workerA = loadFsCache()
      const workerB = loadFsCache()
      const cacheDir = workerA.getCacheDir()

      let finishWorkerA
      const doneA = sinon.spy()
      workerA.withCache(key, (cacheKey, done) => {
        finishWorkerA = () => {
          workerA.writeToCache(cacheKey, { from: 'stalled-worker-A' })
          done(null, { from: 'stalled-worker-A' })
        }
      }, doneA)

      // Simulate worker A freezing (lock ages past 120s without heartbeat refreshing it)
      const gen0LockPath = path.join(cacheDir, `dd-${key}.lock`)
      const originalLock = JSON.parse(realFs.readFileSync(gen0LockPath, 'utf8'))
      realFs.writeFileSync(gen0LockPath, JSON.stringify({
        ...originalLock,
        timestamp: Date.now() - 180_000,
      }), 'utf8')

      // Worker B observes the stale lock, advances to gen 1, and caches fresh data
      const doneB = sinon.spy()
      workerB.withCache(key, (cacheKey, done) => {
        workerB.writeToCache(cacheKey, { from: 'replacement-worker-B' })
        done(null, { from: 'replacement-worker-B' })
      }, doneB)
      sinon.assert.calledOnceWithExactly(doneB, null, { from: 'replacement-worker-B' })

      const gen1CachePath = path.join(cacheDir, `dd-${key}.g1.json`)
      const cachedByB = JSON.parse(realFs.readFileSync(gen1CachePath, 'utf8'))
      assert.deepStrictEqual(cachedByB.data, { from: 'replacement-worker-B' })

      // Advance time slightly so an overwrite would also change the timestamp, then let stalled A finish
      // BEFORE A's heartbeat interval fires
      clock.tick(1_000)
      finishWorkerA()
      sinon.assert.calledOnceWithExactly(doneA, null, { from: 'stalled-worker-A' })

      // Gen 1 cache entry and its timestamp must remain untouched
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(gen1CachePath, 'utf8')), cachedByB)
      assert.deepStrictEqual(workerB.readFromCache(key), { data: { from: 'replacement-worker-B' } })

      // Case 2: stalled owner whose heartbeat already observed lease loss also skips writeToCache
      const key2 = 'stalled-owner-after-heartbeat-loss'
      let finishWorkerA2
      const doneA2 = sinon.spy()
      workerA.withCache(key2, (cacheKey, done) => {
        finishWorkerA2 = () => {
          workerA.writeToCache(cacheKey, { from: 'stalled-A2' })
          done(null, { from: 'stalled-A2' })
        }
      }, doneA2)

      const gen0Lock2 = path.join(cacheDir, `dd-${key2}.lock`)
      const originalLock2 = JSON.parse(realFs.readFileSync(gen0Lock2, 'utf8'))
      realFs.writeFileSync(gen0Lock2, JSON.stringify({
        ...originalLock2,
        timestamp: Date.now() - 180_000,
      }), 'utf8')

      // Heartbeat fires at 30s, sees lease expired, stops heartbeat and marks leaseLost
      clock.tick(30_000)

      const doneB2 = sinon.spy()
      workerB.withCache(key2, (cacheKey, done) => {
        workerB.writeToCache(cacheKey, { from: 'replacement-B2' })
        done(null, { from: 'replacement-B2' })
      }, doneB2)
      sinon.assert.calledOnceWithExactly(doneB2, null, { from: 'replacement-B2' })

      const gen1CachePath2 = path.join(cacheDir, `dd-${key2}.g1.json`)
      const cachedByB2 = JSON.parse(realFs.readFileSync(gen1CachePath2, 'utf8'))
      clock.tick(1_000)
      finishWorkerA2()
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(gen1CachePath2, 'utf8')), cachedByB2)

      // Case 3: lease lost between temp-file write and renameAtomic aborts publish and unlinks tmp file
      const key3 = 'stalled-owner-pre-rename-race'
      let injectedTakeover = false
      const workerA3 = loadFsCache({
        fs: {
          writeFileSync: (filePath, data, opts) => {
            realFs.writeFileSync(filePath, data, opts)
            if (!injectedTakeover && typeof filePath === 'string' && filePath.includes(`dd-${key3}.json.tmp.`)) {
              injectedTakeover = true
              const lockPath3 = path.join(cacheDir, `dd-${key3}.lock`)
              const lock3 = JSON.parse(realFs.readFileSync(lockPath3, 'utf8'))
              realFs.writeFileSync(lockPath3, JSON.stringify({
                ...lock3,
                timestamp: Date.now() - 180_000,
              }), 'utf8')
              workerB.withCache(key3, (cacheKey, done) => {
                workerB.writeToCache(cacheKey, { from: 'race-winner-B3' })
                done(null, { from: 'race-winner-B3' })
              }, () => {})
            }
          },
        },
      })
      const doneA3 = sinon.spy()
      workerA3.withCache(key3, (cacheKey, done) => {
        workerA3.writeToCache(cacheKey, { from: 'race-loser-A3' })
        done(null, { from: 'race-loser-A3' })
      }, doneA3)
      assert.strictEqual(injectedTakeover, true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${key3}.json`)), false)
      assert.deepStrictEqual(workerB.readFromCache(key3), { data: { from: 'race-winner-B3' } })
      const leftoverTmps = realFs.readdirSync(cacheDir).filter(name => name.includes(`dd-${key3}.json.tmp.`))
      assert.deepStrictEqual(leftoverTmps, [])

      // Case 4: owner whose fetch outlives a floor rotation's grace window skips clobbering the new floor
      const key4 = 'stalled-owner-past-floor-grace'
      let finishWorkerA4
      workerA.withCache(key4, (cacheKey, done) => {
        finishWorkerA4 = () => {
          workerA.writeToCache(cacheKey, { from: 'old-floor-A4' })
          done(null, { from: 'old-floor-A4' })
        }
      }, () => {})

      // Rotate directory floor to 3 and advance past the 1-hour floor grace window (while A4's heartbeat
      // keeps A4's gen 0 lock alive)
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 3,
        prevFloor: 0,
        rotatedAt: Date.now(),
      }))
      clock.tick(65 * 60 * 1000)

      // Worker B4 populates gen 3 after the grace window closed
      const doneB4 = sinon.spy()
      workerB.withCache(key4, (cacheKey, done) => {
        workerB.writeToCache(cacheKey, { from: 'new-floor-B4' })
        done(null, { from: 'new-floor-B4' })
      }, doneB4)
      sinon.assert.calledOnceWithExactly(doneB4, null, { from: 'new-floor-B4' })

      const gen3CachePath4 = path.join(cacheDir, `dd-${key4}.g3.json`)
      const cachedByB4 = JSON.parse(realFs.readFileSync(gen3CachePath4, 'utf8'))
      clock.tick(1_000)
      finishWorkerA4()
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(gen3CachePath4, 'utf8')), cachedByB4)
    })

    it('keeps cache writes in the generation protected by the lease across floor rotations', () => {
      useFakeClock()

      // Worker A acquires gen 0 lock, directory floor rotates to 2 (within grace window),
      // and Worker A stalls RIGHT before renameSync while the grace window closes and
      // Worker B populates gen 2. Because Worker A targets its lease-protected path (gen 0)
      // rather than the rotated activeGen (gen 2), resuming renameSync never overwrites gen 2.
      const key = 'floor-rotation-post-check-stall'
      const workerB = loadFsCache()
      const cacheDir = workerB.getCacheDir()
      let stalledBeforeRename = false
      const workerA = loadFsCache({
        fs: {
          renameSync: (src, dest) => {
            if (!stalledBeforeRename && typeof dest === 'string' && dest.endsWith('.json')) {
              stalledBeforeRename = true
              // Grace window closes while Worker A is paused between pre-rename check and renameSync
              clock.tick(65 * 60 * 1000)
              workerB.withCache(key, (cacheKey, done) => {
                workerB.writeToCache(cacheKey, { from: 'replacement-gen2' })
                done(null, { from: 'replacement-gen2' })
              }, () => {})
            }
            return realFs.renameSync(src, dest)
          },
        },
      })

      let finishWorkerA
      const doneA = sinon.spy()
      workerA.withCache(key, (cacheKey, done) => {
        finishWorkerA = () => {
          workerA.writeToCache(cacheKey, { from: 'stale-gen0' })
          done(null, { from: 'stale-gen0' })
        }
      }, doneA)

      // Rotate directory floor to 2 while Worker A's gen 0 lease is still active (within grace window)
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt: Date.now(),
      }))

      finishWorkerA()
      assert.strictEqual(stalledBeforeRename, true)
      sinon.assert.calledOnceWithExactly(doneA, null, { from: 'stale-gen0' })

      // Worker A landed in gen 0 (protected by its lock), leaving Worker B's gen 2 entry intact
      const gen2CachePath = path.join(cacheDir, `dd-${key}.g2.json`)
      const gen0CachePath = path.join(cacheDir, `dd-${key}.json`)
      assert.strictEqual(realFs.existsSync(gen2CachePath), true)
      assert.strictEqual(realFs.existsSync(gen0CachePath), true)
      assert.deepStrictEqual(JSON.parse(realFs.readFileSync(gen2CachePath, 'utf8')).data, { from: 'replacement-gen2' })
      assert.deepStrictEqual(workerB.readFromCache(key), { data: { from: 'replacement-gen2' } })
    })

    it('retires previous floor generation before stale-lock takeover or pruning removes a grace-window lock', () => {
      useFakeClock()
      let workerAStalled = false
      let finishWorkerB
      const workerB = loadFsCache()
      const key = 'grace-takeover-retire-prev'
      const doneA = sinon.spy()
      const doneB = sinon.spy()

      const workerA = loadFsCache({
        fs: {
          renameSync: (src, dest) => {
            if (!workerAStalled && dest.endsWith(`dd-${key}.json`)) {
              workerAStalled = true
              // Worker A freezes before renameSync so its lock expires while still inside
              // the post-rotation grace period, and Worker B takes over on a retired epoch
              clock.setSystemTime(Date.now() + 125_000)
              workerB.withCache(
                key,
                (cacheKey, done) => {
                  finishWorkerB = () => {
                    workerB.writeToCache(cacheKey, { from: 'replacement-gen2' })
                    done(null, { from: 'replacement-gen2' })
                  }
                },
                doneB
              )
              clock.tick(50)
            }
            return realFs.renameSync(src, dest)
          },
        },
      })

      const cacheDir = workerA.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      let finishWorkerA
      workerA.withCache(
        key,
        (cacheKey, done) => {
          finishWorkerA = () => {
            workerA.writeToCache(cacheKey, { from: 'expired-gen0' })
            done(null, { from: 'expired-gen0' })
          }
        },
        doneA
      )
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${key}.lock`)), true)

      // Rotate directory floor from 0 -> 2 while grace window remains open
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt: Date.now(),
      }))

      // Worker A resumes its final rename into gen 0 while Worker B's gen-2 fetch is still pending
      finishWorkerA()
      assert.strictEqual(workerAStalled, true)
      assert.strictEqual(typeof finishWorkerB, 'function')
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, key, 2)), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${key}.g2.lock`)), true)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${key}.json`)), true)
      // Expired owner's gen-0 entry must NOT be served while Worker B's replacement fetch is pending
      assert.strictEqual(workerB.readFromCache(key), undefined)

      // Once Worker B finishes on gen 2, readers receive the replacement response
      finishWorkerB()
      sinon.assert.calledOnceWithExactly(doneB, null, { from: 'replacement-gen2' })
      assert.deepStrictEqual(workerB.readFromCache(key), { data: { from: 'replacement-gen2' } })

      // Case 2: stale-lock pruning during the grace period also retires fallbackGen before unlinking
      // an empty stale lock, while preserving a stale fallbackGen lock that has a valid cache hit
      const prunedKey = 'grace-prune-retire-prev'
      const prunedLockPath = path.join(cacheDir, `dd-${prunedKey}.lock`)
      const staleTs = Date.now() - 10 * 60 * 1000
      const staleSec = staleTs / 1000
      realFs.writeFileSync(prunedLockPath, JSON.stringify({
        token: 'pruned-stale-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(prunedLockPath, staleSec, staleSec)

      const preservedKey = 'grace-prune-preserve-hit'
      const preservedLockPath = path.join(cacheDir, `dd-${preservedKey}.lock`)
      realFs.writeFileSync(preservedLockPath, JSON.stringify({
        token: 'preserved-stale-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(preservedLockPath, staleSec, staleSec)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${preservedKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { preserved: true } }),
        'utf8'
      )

      clock.tick(5 * 60 * 1000 + 1)
      workerB.writeToCache('trigger-grace-stale-prune', { ok: true })
      assert.strictEqual(realFs.existsSync(prunedLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, prunedKey, 2)), true)
      // Late write by expired gen-0 owner is never visible after prune retired fallbackGen
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${prunedKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { lateExpired: true } }),
        'utf8'
      )
      assert.strictEqual(workerB.readFromCache(prunedKey), undefined)
      // Valid fresh fallbackGen entry was preserved by pruning
      assert.strictEqual(realFs.existsSync(preservedLockPath), true)
      assert.deepStrictEqual(workerB.readFromCache(preservedKey), { data: { preserved: true } })
    })

    it('preserves live current-generation fetch leases when pruning an abandoned previous-generation lock', () => {
      useFakeClock()
      const workerA = loadFsCache()
      const workerB = loadFsCache()
      const cacheDir = workerA.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Rotate directory floor from 0 -> 2 while grace window remains open
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt: Date.now(),
      }))

      // Case 1: abandoned prune lock on fallbackGen (0) is pruned by the live gen-2 fetcher's own writeToCache
      const selfPruneKey = 'live-lease-with-stale-prev-prune-lock'
      const stalePruneLockPath = path.join(cacheDir, `dd-${selfPruneKey}.lock`)
      const staleTs = Date.now() - 10 * 60 * 1000
      const staleSec = staleTs / 1000
      realFs.writeFileSync(stalePruneLockPath, JSON.stringify({
        token: 'abandoned-prune-owner',
        purpose: 'prune',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(stalePruneLockPath, staleSec, staleSec)

      const doneA = sinon.spy()
      workerA.withCache(
        selfPruneKey,
        (cacheKey, done) => {
          workerA.writeToCache(cacheKey, { fresh: 'from-live-gen2' })
          done(null, { fresh: 'from-live-gen2' })
        },
        doneA
      )

      sinon.assert.calledOnceWithExactly(doneA, null, { fresh: 'from-live-gen2' })
      assert.strictEqual(realFs.existsSync(stalePruneLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, selfPruneKey, 2)), true)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, selfPruneKey, 3)), false)
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${selfPruneKey}.g2.json`)), true)
      assert.deepStrictEqual(workerB.readFromCache(selfPruneKey), { data: { fresh: 'from-live-gen2' } })

      // Case 2: a peer prunes a stale fallbackGen prune lock while Worker A is mid-fetch on gen 2
      const peerPruneKey = 'live-lease-with-peer-prune'
      const peerStaleLockPath = path.join(cacheDir, `dd-${peerPruneKey}.lock`)
      realFs.writeFileSync(peerStaleLockPath, JSON.stringify({
        token: 'abandoned-peer-prune-owner',
        purpose: 'prune',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(peerStaleLockPath, staleSec, staleSec)

      let finishMidFetch
      const doneMidFetch = sinon.spy()
      workerA.withCache(
        peerPruneKey,
        (cacheKey, done) => {
          finishMidFetch = () => {
            workerA.writeToCache(cacheKey, { fresh: 'survived-peer-prune' })
            done(null, { fresh: 'survived-peer-prune' })
          }
        },
        doneMidFetch
      )
      assert.strictEqual(realFs.existsSync(path.join(cacheDir, `dd-${peerPruneKey}.g2.lock`)), true)

      workerB.writeToCache('trigger-peer-stale-prune', { ok: true })
      assert.strictEqual(realFs.existsSync(peerStaleLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, peerPruneKey, 2)), true)

      finishMidFetch()
      sinon.assert.calledOnceWithExactly(doneMidFetch, null, { fresh: 'survived-peer-prune' })
      assert.deepStrictEqual(workerB.readFromCache(peerPruneKey), { data: { fresh: 'survived-peer-prune' } })

      // Case 3: fresh gen-2 entry populated via withCache while a stale gen-0 prune lock remains on disk
      // must remain a cache hit after a later pruning pass reclaims the stale gen-0 prune lock
      const populatedKey = 'fresh-gen2-survives-later-prev-lock-prune'
      const populatedPrevLockPath = path.join(cacheDir, `dd-${populatedKey}.lock`)
      realFs.writeFileSync(populatedPrevLockPath, JSON.stringify({
        token: 'abandoned-populated-prune-owner',
        purpose: 'prune',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(populatedPrevLockPath, staleSec, staleSec)

      const donePopulated = sinon.spy()
      workerA.withCache(
        populatedKey,
        (cacheKey, done) => {
          workerA.writeToCache(cacheKey, { fresh: 'cached-before-later-prune' })
          done(null, { fresh: 'cached-before-later-prune' })
        },
        donePopulated
      )
      sinon.assert.calledOnceWithExactly(donePopulated, null, { fresh: 'cached-before-later-prune' })
      assert.strictEqual(realFs.existsSync(populatedPrevLockPath), true)

      clock.tick(5 * 60 * 1000 + 1)
      workerB.writeToCache('trigger-later-prev-prune', { ok: true })
      assert.strictEqual(realFs.existsSync(populatedPrevLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, populatedKey, 2)), true)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, populatedKey, 3)), false)
      assert.deepStrictEqual(workerB.readFromCache(populatedKey), { data: { fresh: 'cached-before-later-prune' } })
    })

    it('honors current-generation cache validation during fallback-generation takeover', () => {
      useFakeClock()
      const worker = loadFsCache()
      const cacheDir = worker.getCacheDir()
      realFs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

      // Rotate directory floor from 0 -> 2 while grace window remains open
      writeEpochFile(cacheDir, 'step.1', JSON.stringify({
        step: 1,
        currFloor: 2,
        prevFloor: 0,
        rotatedAt: Date.now(),
      }))

      // Case 1: invalid current-generation cache file alongside a stale fallbackGen fetch lock and valid
      // older fallbackGen cache file must trigger a fresh fetch instead of returning the outdated response
      const invalidKey = 'grace-takeover-invalid-current'
      const staleTs = Date.now() - 10 * 60 * 1000
      const staleSec = staleTs / 1000
      const staleLockPath = path.join(cacheDir, `dd-${invalidKey}.lock`)
      realFs.writeFileSync(staleLockPath, JSON.stringify({
        token: 'stale-gen0-owner',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(staleLockPath, staleSec, staleSec)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${invalidKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { version: 1, valid: true } }),
        'utf8'
      )
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${invalidKey}.g2.json`),
        JSON.stringify({ timestamp: Date.now(), data: { version: 2, valid: false } }),
        'utf8'
      )

      const fetchFn = sinon.spy((cacheKey, done) => {
        worker.writeToCache(cacheKey, { version: 3, valid: true })
        done(null, { version: 3, valid: true })
      })
      const done = sinon.spy()
      const validate = data => Boolean(data && data.valid)

      worker.withCache(invalidKey, fetchFn, done, 60_000, validate)

      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(done, null, { version: 3, valid: true })
      assert.strictEqual(realFs.existsSync(staleLockPath), false)
      assert.strictEqual(realFs.existsSync(keyGenPath(cacheDir, invalidKey, 2)), true)
      assert.deepStrictEqual(worker.readFromCache(invalidKey, 60_000, validate), {
        data: { version: 3, valid: true },
      })

      // Case 2: expired current-generation cache file under a shorter caller TTL also triggers fresh fetch
      const expiredKey = 'grace-takeover-expired-current'
      const expiredLockPath = path.join(cacheDir, `dd-${expiredKey}.lock`)
      realFs.writeFileSync(expiredLockPath, JSON.stringify({
        token: 'stale-gen0-owner-2',
        pid: process.pid,
        host: 'other-host',
        timestamp: staleTs,
      }), 'utf8')
      realFs.utimesSync(expiredLockPath, staleSec, staleSec)
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${expiredKey}.json`),
        JSON.stringify({ timestamp: Date.now(), data: { from: 'older-gen0' } }),
        'utf8'
      )
      realFs.writeFileSync(
        path.join(cacheDir, `dd-${expiredKey}.g2.json`),
        JSON.stringify({ timestamp: Date.now() - 10_000, data: { from: 'expired-gen2' } }),
        'utf8'
      )

      const fetchExpired = sinon.spy((cacheKey, done) => {
        worker.writeToCache(cacheKey, { from: 'fresh-gen2' })
        done(null, { from: 'fresh-gen2' })
      })
      const doneExpired = sinon.spy()

      worker.withCache(expiredKey, fetchExpired, doneExpired, 5_000)

      sinon.assert.calledOnce(fetchExpired)
      sinon.assert.calledOnceWithExactly(doneExpired, null, { from: 'fresh-gen2' })
      assert.deepStrictEqual(worker.readFromCache(expiredKey, 5_000), { data: { from: 'fresh-gen2' } })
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
