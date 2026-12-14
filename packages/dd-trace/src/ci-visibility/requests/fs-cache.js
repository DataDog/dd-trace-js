'use strict'

const { createHash, createHmac, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { types } = require('node:util')

const { version: tracerVersion } = require('../../../../../package.json')
const getConfig = require('../../config')
const { getEnvironmentVariable } = require('../../config/helper')
const log = require('../../log')
const { monotonicNow } = require('../telemetry')

const CACHE_DIR_PREFIX = 'dd-trace-test-opt-cache'
const CACHE_TTL_MS = 30 * 60 * 1000 // 30 minutes
const CACHE_LOCK_POLL_INTERVALS_MS = Object.freeze([25, 50, 100, 200, 500])
const CACHE_LOCK_TIMEOUT_MS = 120_000 // 2 minutes
const CACHE_LOCK_HEARTBEAT_MS = 30_000 // 30 seconds
const CACHE_WAIT_TIMEOUT_MS = CACHE_LOCK_TIMEOUT_MS
const MAX_CLOCK_SKEW_MS = 5000
const MAX_UNREADABLE_LOCK_RETRIES = 3
const PRUNE_INTERVAL_MS = 5 * 60 * 1000
const MAX_CACHE_FILE_AGE_MS = 2 * CACHE_TTL_MS
const MAX_TMP_FILE_AGE_MS = 5 * 60 * 1000
const MAX_PRUNE_ENTRIES = 200
const WINDOWS_RENAME_MAX_RETRIES = 5
const WINDOWS_RENAME_RETRY_DELAY_MS = 10

const TRANSIENT_FS_CODES = new Set(['EACCES', 'EPERM', 'EBUSY'])
const UNDEFINED_SENTINEL = Object.freeze(['__dd_fs_cache_undefined__'])
const sleepArray = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : undefined

/** @type {Map<string, Array<Function>>} */
const inFlightRequests = new Map()
/** @type {Map<string, { lockPath: string, token: string }>} */
const activeLocks = new Map()
let exitCleanupRegistered = false
let lastPrunePerfMs
let lastPruneMonoMs

function isCacheEnabled () {
  return getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
}

/**
 * Returns elapsed monotonic milliseconds since `(startPerfMs, startMonoMs)`.
 * Combines `performance.now()` (for fake-timer tests) with native `monotonicNow()`
 * so deadlines still expire if customer fake timers freeze `performance.now()`.
 *
 * @param {number} startPerfMs
 * @param {number} startMonoMs
 */
function getMonotonicElapsedMs (startPerfMs, startMonoMs) {
  const perfElapsed = performance.now() - startPerfMs
  const monoElapsed = monotonicNow() - startMonoMs
  return Math.max(0, Number.isFinite(perfElapsed) ? perfElapsed : 0, monoElapsed)
}

/**
 * Recursively normalizes a value so equivalent inputs hash identically regardless of
 * object key insertion order and without collapsing `undefined` array elements into `null`.
 *
 * @param {unknown} value
 * @param {Set<object>} [seen]
 * @returns {unknown}
 */
function canonicalizeValue (value, seen = new Set()) {
  if (value === undefined) return UNDEFINED_SENTINEL
  if (value === null || typeof value !== 'object') return value
  if (value instanceof URL) return value.href
  if (types.isDate(value)) return Date.prototype.toJSON.call(value)
  if (seen.has(value)) return '[Circular]'

  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => canonicalizeValue(item, seen))
    const normalized = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) normalized[key] = canonicalizeValue(value[key], seen)
    }
    return normalized
  } finally {
    seen.delete(value)
  }
}

/**
 * Builds a deterministic cache key by hashing arbitrary key-value parts.
 *
 * @param {string} prefix - Cache file prefix (e.g. 'known-tests', 'skippable', 'test-mgmt')
 * @param {Array<unknown>} parts - Values that uniquely identify the cached response
 */
function buildCacheKey (prefix, parts) {
  const hash = createHash('sha256')
    .update(JSON.stringify(canonicalizeValue(parts)))
    .digest('hex')
    .slice(0, 32)
  return `${prefix}-${hash}`
}

/**
 * Returns a CI pipeline/run-attempt identifier so parallel jobs share cache within a run
 * while re-runs or new pipelines get fresh responses.
 *
 * @param {Record<string, string | undefined>} [env]
 */
function getCiRunScope (env) {
  const readEnv = env ? name => env[name] : getEnvironmentVariable
  const githubRunId = readEnv('GITHUB_RUN_ID')
  if (githubRunId) return `github:${githubRunId}:${readEnv('GITHUB_RUN_ATTEMPT') || ''}`
  const gitlabPipelineId = readEnv('CI_PIPELINE_ID')
  if (gitlabPipelineId) return `gitlab:${gitlabPipelineId}`
  const buildkiteBuildId = readEnv('BUILDKITE_BUILD_ID')
  if (buildkiteBuildId) return `buildkite:${buildkiteBuildId}`
  const circleWorkflowId = readEnv('CIRCLE_WORKFLOW_ID')
  if (circleWorkflowId) return `circleci:${circleWorkflowId}`
  const azureBuildId = readEnv('BUILD_BUILDID')
  if (azureBuildId && (readEnv('TF_BUILD') || readEnv('SYSTEM_TEAMFOUNDATIONCOLLECTIONURI'))) {
    return `azure:${azureBuildId}:${readEnv('SYSTEM_STAGEATTEMPT') || ''}`
  }
  const bitbucketPipelineUuid = readEnv('BITBUCKET_PIPELINE_UUID')
  if (bitbucketPipelineUuid) return `bitbucket:${bitbucketPipelineUuid}`
  const jenkinsBuildTag = readEnv('BUILD_TAG')
  if (readEnv('JENKINS_URL') && jenkinsBuildTag) return `jenkins:${jenkinsBuildTag}`
  const travisBuildId = readEnv('TRAVIS_BUILD_ID')
  if (travisBuildId) return `travis:${travisBuildId}`
  const codefreshBuildId = readEnv('CF_BUILD_ID')
  if (codefreshBuildId) return `codefresh:${codefreshBuildId}`
  const buddyPipelineId = readEnv('BUDDY_PIPELINE_ID')
  if (buddyPipelineId) return `buddy:${buddyPipelineId}:${readEnv('BUDDY_EXECUTION_ID') || ''}`
  const appveyorBuildId = readEnv('APPVEYOR_BUILD_ID')
  if (appveyorBuildId) return `appveyor:${appveyorBuildId}`
  const bitriseBuildSlug = readEnv('BITRISE_BUILD_SLUG')
  if (bitriseBuildSlug) return `bitrise:${bitriseBuildSlug}`
  const droneBuildLink = readEnv('DRONE_BUILD_LINK')
  const droneBuildNumber = readEnv('DRONE_BUILD_NUMBER')
  if (droneBuildLink || droneBuildNumber) return `drone:${droneBuildLink || ''}:${droneBuildNumber || ''}`
  const teamcityBuildId = readEnv('DATADOG_BUILD_ID') || readEnv('BUILD_URL')
  if (readEnv('TEAMCITY_VERSION') && teamcityBuildId) return `teamcity:${teamcityBuildId}`
  const ddPipelineExecutionId = readEnv('DD_PIPELINE_EXECUTION_ID')
  if (ddPipelineExecutionId) return `dd:${ddPipelineExecutionId}`
  const codebuildBuildId = readEnv('CODEBUILD_BUILD_ARN') || readEnv('CODEBUILD_BUILD_ID')
  if (codebuildBuildId) return `codebuild:${codebuildBuildId}`
  return ''
}

/**
 * Returns shared cache-key isolation parts: tracer version, route, HMAC-hashed API key, and CI run scope.
 *
 * @param {{ url?: URL | string, isEvpProxy?: boolean, evpProxyPrefix?: string }} [route]
 * @returns {Array<unknown>}
 */
function getApiRequestCacheScope ({ url, isEvpProxy, evpProxyPrefix } = {}) {
  const normalizedUrl = typeof url === 'string' ? url : url?.href || ''
  const useEvpProxy = Boolean(isEvpProxy)
  const apiKey = useEvpProxy ? undefined : getConfig().DD_API_KEY
  const apiKeyHash = apiKey === undefined
    ? ''
    // Domain-separated HMAC digest so the raw API key never appears in cache keys.
    : createHmac('sha256', String(apiKey)).update(CACHE_DIR_PREFIX).digest('hex').slice(0, 16)
  return [tracerVersion, normalizedUrl, useEvpProxy, evpProxyPrefix || '', apiKeyHash, getCiRunScope()]
}

function getCacheDir () {
  const suffix = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return path.join(tmpdir(), `${CACHE_DIR_PREFIX}${suffix}`)
}

/**
 * Ensures the per-user private cache directory exists, is not a symlink, and is owned by
 * the current user with `0o700` permissions on POSIX systems.
 *
 * @returns {string | undefined}
 */
function ensureCacheDir () {
  const dir = getCacheDir()
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stats = fs.lstatSync(dir)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      log.debug('Filesystem cache directory is not a regular directory: %s', dir)
      return
    }
    if (typeof process.getuid === 'function') {
      if (stats.uid !== process.getuid()) {
        log.debug('Filesystem cache directory is not owned by current user: %s', dir)
        return
      }
      if ((stats.mode & 0o022) !== 0) {
        log.debug('Filesystem cache directory is writable by group or others: %s', dir)
        return
      }
      if ((stats.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700)
    }
    return dir
  } catch (err) {
    log.debug('Filesystem cache directory unavailable: %s', err.message)
  }
}

/**
 * @param {string} cacheKey
 */
function getCachePath (cacheKey) {
  ensureCacheDir()
  return path.join(getCacheDir(), `dd-${cacheKey}.json`)
}

/**
 * @param {string} cacheKey
 */
function getLockPath (cacheKey) {
  ensureCacheDir()
  return path.join(getCacheDir(), `dd-${cacheKey}.lock`)
}

/**
 * @param {unknown} timestamp
 * @param {number} now
 * @returns {timestamp is number}
 */
function isValidTimestamp (timestamp, now) {
  return Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= now + MAX_CLOCK_SKEW_MS
}

/**
 * Renames `src` to `dest`, retrying transient sharing violations on Windows.
 *
 * @param {string} src
 * @param {string} dest
 */
function renameAtomic (src, dest) {
  const maxAttempts = process.platform === 'win32' ? WINDOWS_RENAME_MAX_RETRIES : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dest)
      return
    } catch (err) {
      if (attempt >= maxAttempts || !TRANSIENT_FS_CODES.has(err.code)) throw err
      if (sleepArray) Atomics.wait(sleepArray, 0, 0, WINDOWS_RENAME_RETRY_DELAY_MS * attempt)
    }
  }
}

/**
 * Opportunistically removes expired cache files, stale locks, and orphaned temp files.
 *
 * @param {string} dir
 * @param {string} [excludeBasename]
 */
function pruneCacheDir (dir, excludeBasename) {
  if (lastPrunePerfMs !== undefined && getMonotonicElapsedMs(lastPrunePerfMs, lastPruneMonoMs) < PRUNE_INTERVAL_MS) {
    return
  }
  lastPrunePerfMs = performance.now()
  lastPruneMonoMs = monotonicNow()

  try {
    const entries = fs.readdirSync(dir)
    const now = Date.now()
    const limit = Math.min(entries.length, MAX_PRUNE_ENTRIES)
    const start = entries.length > limit ? Math.floor(Math.random() * entries.length) : 0
    for (let i = 0; i < limit; i++) {
      const name = entries[(start + i) % entries.length]
      if (!name.startsWith('dd-') || name === excludeBasename) continue

      const maxAgeMs = name.includes('.tmp.')
        ? MAX_TMP_FILE_AGE_MS
        : name.endsWith('.lock')
          ? CACHE_LOCK_TIMEOUT_MS * 2
          : name.endsWith('.json')
            ? MAX_CACHE_FILE_AGE_MS
            : undefined
      if (maxAgeMs === undefined) continue

      const filePath = path.join(dir, name)
      try {
        const stats = fs.lstatSync(filePath)
        if (stats.isFile() && now - stats.mtimeMs > maxAgeMs) fs.unlinkSync(filePath)
      } catch { /* ignore concurrent removals */ }
    }
  } catch { /* best-effort cleanup */ }
}

/**
 * Attempts to read cached data from the filesystem.
 *
 * @param {string} cacheKey
 * @param {number} [cacheTtlMs] - Maximum cache age in milliseconds.
 * @param {(data: unknown) => boolean} [validate] - Optional cached payload validator.
 * @returns {{ data: unknown } | undefined}
 */
function readFromCache (cacheKey, cacheTtlMs = CACHE_TTL_MS, validate) {
  const dir = ensureCacheDir()
  if (!dir) return

  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, `dd-${cacheKey}.json`), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'data')) {
      log.debug('%s cache file has no data field, ignoring', cacheKey)
      return
    }
    const { timestamp, data } = parsed
    const now = Date.now()
    if (!isValidTimestamp(timestamp, now)) {
      log.debug('%s cache file has an invalid timestamp, ignoring', cacheKey)
      return
    }
    const age = now - timestamp
    if (age > cacheTtlMs) {
      log.debug('%s cache expired (age: %d ms)', cacheKey, age)
      return
    }
    if (validate && !validate(data)) {
      log.debug('%s cache file has invalid data, ignoring', cacheKey)
      return
    }
    log.debug('%s cache hit', cacheKey)
    return { data }
  } catch {
    // Cache file missing, corrupt, or unreadable — treat as cache miss
  }
}

/**
 * Writes data to the filesystem cache atomically.
 *
 * @param {string} cacheKey
 * @param {unknown} data
 */
function writeToCache (cacheKey, data) {
  if (!cacheKey) return
  const dir = ensureCacheDir()
  if (!dir) return

  const cacheBasename = `dd-${cacheKey}.json`
  const cachePath = path.join(dir, cacheBasename)
  const tmpPath = `${cachePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ timestamp: Date.now(), data }), { encoding: 'utf8', mode: 0o600 })
    renameAtomic(tmpPath, cachePath)
    log.debug('Cache written: %s', cachePath)
    pruneCacheDir(dir, cacheBasename)
  } catch (err) {
    log.debug('Failed to write cache %s: %s', cacheKey, err.message)
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }
}

/**
 * Parses either structured JSON lock content or legacy numeric timestamp locks.
 *
 * @param {string} content
 * @returns {{ token?: string, timestamp: number } | undefined}
 */
function parseLockContent (content) {
  const trimmed = content.trim()
  if (!trimmed) return
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      return {
        token: typeof parsed.token === 'string' ? parsed.token : undefined,
        timestamp: parsed.timestamp,
      }
    } catch {
      return
    }
  }
  const timestamp = Number(trimmed)
  return Number.isSafeInteger(timestamp) ? { timestamp } : undefined
}

/**
 * Attempts to acquire an exclusive lock using `O_CREAT|O_EXCL`.
 * Returns `true` when acquired, `false` when already held (`EEXIST`), or `undefined` on error.
 *
 * @param {string} lockPath
 * @param {string} token
 * @returns {boolean | undefined}
 */
function tryAcquireLock (lockPath, token) {
  let fd
  let lockWritten = false
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    fs.writeSync(fd, JSON.stringify({ token, timestamp: Date.now() }))
    lockWritten = true
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    log.debug('%s lock cannot be created, bypassing cache: %s', lockPath, err.message)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
      if (!lockWritten) {
        try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
      }
    }
  }
}

/**
 * @param {string} lockPath
 * @param {string} token
 * @returns {'owned' | 'not-owned' | 'unreadable'}
 */
function readLockOwnerState (lockPath, token) {
  try {
    return parseLockContent(fs.readFileSync(lockPath, 'utf8'))?.token === token ? 'owned' : 'not-owned'
  } catch (err) {
    return TRANSIENT_FS_CODES.has(err.code) ? 'unreadable' : 'not-owned'
  }
}

/**
 * @param {string} lockPath
 * @param {string} token
 */
function releaseOwnedLock (lockPath, token) {
  if (readLockOwnerState(lockPath, token) !== 'owned') return false
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch (err) {
    return err.code === 'ENOENT'
  }
}

/**
 * Refreshes the lock timestamp while owned; returns `false` once ownership is confirmed lost.
 *
 * @param {string} lockPath
 * @param {string} token
 */
function touchOwnedLock (lockPath, token) {
  const state = readLockOwnerState(lockPath, token)
  if (state !== 'owned') return state === 'unreadable'

  const tmpPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ token, timestamp: Date.now() }), { encoding: 'utf8', mode: 0o600 })
    const beforeRename = readLockOwnerState(lockPath, token)
    if (beforeRename !== 'owned') {
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      return beforeRename === 'unreadable'
    }
    renameAtomic(tmpPath, lockPath)
  } catch {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }
  return true
}

function cleanupActiveLocks () {
  for (const [cacheKey, { lockPath, token }] of activeLocks) {
    activeLocks.delete(cacheKey)
    releaseOwnedLock(lockPath, token)
  }
}

/**
 * Starts a periodic heartbeat for an owned lock and registers process-exit cleanup.
 *
 * @param {string} cacheKey
 * @param {string} lockPath
 * @param {string} token
 * @returns {() => void}
 */
function startLockHeartbeat (cacheKey, lockPath, token) {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.once('exit', cleanupActiveLocks)
  }
  activeLocks.set(cacheKey, { lockPath, token })

  const interval = setInterval(() => {
    if (!touchOwnedLock(lockPath, token)) {
      clearInterval(interval)
      activeLocks.delete(cacheKey)
    }
  }, CACHE_LOCK_HEARTBEAT_MS)
  interval.unref?.()

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    clearInterval(interval)
    activeLocks.delete(cacheKey)
    releaseOwnedLock(lockPath, token)
  }
}

/**
 * @param {string} lockPath
 * @returns {'missing' | 'active' | 'unreadable' | 'stale'}
 */
function inspectLockFile (lockPath) {
  let content
  try {
    content = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return 'missing'
    return TRANSIENT_FS_CODES.has(err.code) ? 'unreadable' : 'stale'
  }

  const now = Date.now()
  const lock = parseLockContent(content)
  if (!lock) {
    // Allow a brief grace window if a peer just created the lock via O_CREAT|O_EXCL before writeSync.
    if (content === '' || content.startsWith('{')) {
      try {
        const stats = fs.statSync(lockPath)
        if (stats.mtimeMs <= now + MAX_CLOCK_SKEW_MS && now - stats.mtimeMs < MAX_CLOCK_SKEW_MS) return 'active'
      } catch (err) {
        if (err.code === 'ENOENT') return 'missing'
        if (TRANSIENT_FS_CODES.has(err.code)) return 'unreadable'
      }
    }
    return 'stale'
  }

  return !isValidTimestamp(lock.timestamp, now) || now - lock.timestamp > CACHE_LOCK_TIMEOUT_MS ? 'stale' : 'active'
}

/**
 * @param {number} attempt
 * @param {number} remainingMs
 */
function getNextPollDelayMs (attempt, remainingMs) {
  const baseMs = CACHE_LOCK_POLL_INTERVALS_MS[Math.min(attempt, CACHE_LOCK_POLL_INTERVALS_MS.length - 1)]
  const jitteredMs = Math.max(1, Math.floor(baseMs * (0.85 + Math.random() * 0.15)))
  return Math.max(1, Math.min(jitteredMs, Math.ceil(remainingMs)))
}

/**
 * Runs `fetchFn`, ensuring optional `onSettled` cleanup runs even if `fetchFn` throws
 * synchronously while letting exceptions from `done` propagate untouched.
 *
 * @param {string | null} cacheKey
 * @param {Function} fetchFn
 * @param {Function} done
 * @param {() => void} [onSettled]
 */
function runFetch (cacheKey, fetchFn, done, onSettled) {
  let completed = false
  const onDone = (err, ...results) => {
    if (completed) return
    completed = true
    onSettled?.()
    done(err, ...results)
  }

  try {
    fetchFn(cacheKey, onDone)
  } catch (err) {
    if (completed) throw err
    onDone(err)
  }
}

/**
 * Polls until the cache file appears, the lock disappears or goes stale, or the deadline expires.
 *
 * @param {string} cacheKey
 * @param {string} lockPath
 * @param {Function} fetchFn
 * @param {Function} done
 * @param {number} cacheTtlMs
 * @param {(data: unknown) => boolean} [validate]
 */
function waitForCache (cacheKey, lockPath, fetchFn, done, cacheTtlMs, validate) {
  const startPerfMs = performance.now()
  const startMonoMs = monotonicNow()
  let attempt = 0
  let unreadableCount = 0

  const scheduleNextPoll = () => {
    const remainingMs = CACHE_WAIT_TIMEOUT_MS - getMonotonicElapsedMs(startPerfMs, startMonoMs)
    if (remainingMs <= 0) {
      log.debug('%s cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      return runFetch(null, fetchFn, done)
    }
    setTimeout(poll, getNextPollDelayMs(attempt++, remainingMs))
  }

  const poll = () => {
    const cached = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cached) return done(null, cached.data)
    if (getMonotonicElapsedMs(startPerfMs, startMonoMs) >= CACHE_WAIT_TIMEOUT_MS) {
      log.debug('%s cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      return runFetch(null, fetchFn, done)
    }

    const lockState = inspectLockFile(lockPath)
    if (lockState === 'unreadable') {
      if (++unreadableCount > MAX_UNREADABLE_LOCK_RETRIES) {
        log.debug('%s lock remained unreadable, bypassing cache', cacheKey)
        return runFetch(null, fetchFn, done)
      }
      return scheduleNextPoll()
    }
    unreadableCount = 0

    if (lockState === 'missing') {
      const cachedAfterRelease = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterRelease) return done(null, cachedAfterRelease.data)
      log.debug('%s lock released without cache entry, bypassing cache', cacheKey)
      return runFetch(null, fetchFn, done)
    }

    if (lockState === 'stale') {
      log.debug('%s lock is stale, attempting takeover', cacheKey)
      try {
        fs.unlinkSync(lockPath)
      } catch (err) {
        if (err.code !== 'ENOENT') return runFetch(null, fetchFn, done)
      }

      const token = randomUUID()
      const acquired = tryAcquireLock(lockPath, token)
      if (acquired === undefined) return runFetch(null, fetchFn, done)
      if (!acquired) {
        const cachedAfterContention = readFromCache(cacheKey, cacheTtlMs, validate)
        return cachedAfterContention ? done(null, cachedAfterContention.data) : scheduleNextPoll()
      }

      const cachedAfterTakeover = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterTakeover) {
        releaseOwnedLock(lockPath, token)
        return done(null, cachedAfterTakeover.data)
      }
      return runFetch(cacheKey, fetchFn, done, startLockHeartbeat(cacheKey, lockPath, token))
    }

    scheduleNextPoll()
  }

  poll()
}

/**
 * Wraps a fetch function with filesystem-based caching, in-process coalescing, and
 * cross-process deduplication.
 *
 * @param {string} cacheKey - Unique cache key for this request
 * @param {Function} fetchFn - function(cacheKey, done) that performs the API request.
 * @param {Function} done - callback(err, ...results)
 * @param {number} [cacheTtlMs] - Maximum cache age in milliseconds.
 * @param {(data: unknown) => boolean} [validate] - Optional cached payload validator.
 */
function withCache (cacheKey, fetchFn, done, cacheTtlMs = CACHE_TTL_MS, validate) {
  if (!isCacheEnabled()) return fetchFn(null, done)

  const cached = readFromCache(cacheKey, cacheTtlMs, validate)
  if (cached) return done(null, cached.data)

  const existingWaiters = inFlightRequests.get(cacheKey)
  if (existingWaiters) {
    let waiterSettled = false
    const waiter = (err, ...results) => {
      if (waiterSettled) return
      waiterSettled = true
      clearTimeout(timeout)
      if (err) {
        const cachedAfterError = readFromCache(cacheKey, cacheTtlMs, validate)
        if (cachedAfterError) return done(null, cachedAfterError.data)
      }
      done(err, ...results)
    }
    const timeout = setTimeout(() => {
      if (waiterSettled) return
      waiterSettled = true
      const index = existingWaiters.indexOf(waiter)
      if (index !== -1) existingWaiters.splice(index, 1)

      const cachedAtDeadline = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAtDeadline) return done(null, cachedAtDeadline.data)
      log.debug('%s coalesced cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      runFetch(null, fetchFn, done)
    }, CACHE_WAIT_TIMEOUT_MS)
    existingWaiters.push(waiter)
    return
  }

  const waiters = [done]
  inFlightRequests.set(cacheKey, waiters)
  let settled = false
  const finish = (err, ...results) => {
    if (settled) return
    settled = true
    inFlightRequests.delete(cacheKey)
    let hasError = false
    let firstError
    const settledWaiters = [...waiters]
    for (const waiter of settledWaiters) {
      try {
        waiter(err, ...results)
      } catch (waiterErr) {
        if (hasError) {
          log.debug('Additional cache waiter callback threw for %s: %s', cacheKey, waiterErr?.message || waiterErr)
        } else {
          hasError = true
          firstError = waiterErr
        }
      }
    }
    if (hasError) throw firstError
  }

  const dir = ensureCacheDir()
  if (!dir) return runFetch(null, fetchFn, finish)

  const lockPath = path.join(dir, `dd-${cacheKey}.lock`)
  const token = randomUUID()
  const acquired = tryAcquireLock(lockPath, token)
  if (acquired === undefined) return runFetch(null, fetchFn, finish)
  if (!acquired) {
    log.debug('%s lock held by another process, waiting for cache', cacheKey)
    return waitForCache(cacheKey, lockPath, fetchFn, finish, cacheTtlMs, validate)
  }

  runFetch(cacheKey, fetchFn, finish, startLockHeartbeat(cacheKey, lockPath, token))
}

module.exports = {
  isCacheEnabled,
  buildCacheKey,
  getApiRequestCacheScope,
  getCiRunScope,
  getCacheDir,
  readFromCache,
  writeToCache,
  withCache,
  getCachePath,
  getLockPath,
}
