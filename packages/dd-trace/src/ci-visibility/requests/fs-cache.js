'use strict'

const { createHash, createHmac, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const { hostname, tmpdir } = require('node:os')
const path = require('node:path')
const { types } = require('node:util')

const { version: tracerVersion } = require('../../../../../package.json')
const getConfig = require('../../config')
const { getEnvironmentVariable } = require('../../config/helper')
const log = require('../../log')

const CACHE_DIR_PREFIX = 'dd-trace-test-opt-cache'
const CACHE_TTL_MS = 30 * 60 * 1000 // 30 minutes
const CACHE_LOCK_POLL_INTERVALS_MS = Object.freeze([25, 50, 100, 200, 500])
const CACHE_LOCK_TIMEOUT_MS = 120_000 // 2 minutes
const CACHE_LOCK_HEARTBEAT_MS = 30_000 // 30 seconds
const CACHE_WAIT_TIMEOUT_MS = CACHE_LOCK_TIMEOUT_MS
const MAX_CLOCK_SKEW_MS = 5000
const TAKEOVER_WRITE_WINDOW_MS = 2500
// Must exceed TAKEOVER_WRITE_WINDOW_MS + MAX_CLOCK_SKEW_MS so a host whose clock is ahead
// by up to MAX_CLOCK_SKEW_MS never expires another host's takeover marker mid-write-window.
const TAKEOVER_LOCK_TIMEOUT_MS = TAKEOVER_WRITE_WINDOW_MS + MAX_CLOCK_SKEW_MS + 2500
const MAX_TAKEOVER_GENERATIONS = 8
const TAKEOVER_MARKER_INFIX = '.lock.takeover.'
const PRUNE_LOCK_PURPOSE = 'prune'
const MAX_PRUNE_LOCK_RETRIES = 3
const EMPTY_LOCK_GRACE_MS = 2000
const PRUNE_INTERVAL_MS = 5 * 60 * 1000
const MAX_CACHE_FILE_AGE_MS = 2 * CACHE_TTL_MS
const MAX_TMP_FILE_AGE_MS = 5 * 60 * 1000
const MAX_PRUNE_ENTRIES = 200
const WINDOWS_RENAME_MAX_RETRIES = 5
const WINDOWS_RENAME_RETRY_DELAY_MS = 10

const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'EINVAL', 'EOPNOTSUPP'])
const TRANSIENT_LOCK_READ_CODES = new Set(['EACCES', 'EPERM', 'EBUSY'])
const TRANSIENT_WINDOWS_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const UNDEFINED_SENTINEL = Object.freeze(['__dd_fs_cache_undefined__'])

const HOST_ID = hostname()
const BOOT_ID = getBootId()
const PID_NS_ID = getPidNamespaceId()
const sleepArray = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : undefined

/** @type {Map<string, Array<Function>>} */
const inFlightRequests = new Map()
/** @type {Map<string, { lockPath: string, token: string }>} */
const activeLocks = new Map()
let exitCleanupRegistered = false
let lastPruneTimeMs
let pruneCursor

/**
 * Returns the Linux kernel boot UUID so PID liveness checks never cross distinct Linux hosts
 * that share a hostname and PID namespace inode number over a network filesystem.
 *
 * @returns {string | undefined}
 */
function getBootId () {
  if (process.platform !== 'linux') return
  try {
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return bootId || undefined
  } catch {
    // /proc may be unavailable in restricted sandboxes
  }
}

/**
 * Returns the Linux PID namespace identifier so PID liveness checks never cross containers
 * sharing a mounted temporary directory.
 *
 * @returns {string | undefined}
 */
function getPidNamespaceId () {
  if (process.platform !== 'linux') return
  try {
    return fs.readlinkSync('/proc/self/ns/pid')
  } catch {
    // /proc may be unavailable in restricted sandboxes
  }
}

/**
 * Returns whether the filesystem cache is enabled via config.
 *
 */
function isCacheEnabled () {
  return getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
}

/**
 * Returns a monotonic timestamp in milliseconds immune to wall-clock adjustments.
 *
 */
function monotonicNowMs () {
  return performance.now()
}

/**
 * Normalizes a value recursively so equivalent inputs hash identically regardless of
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
    if (Array.isArray(value)) {
      return value.map(item => canonicalizeValue(item, seen))
    }

    const keys = Object.keys(value).sort()
    const normalized = {}
    for (const key of keys) {
      const entry = value[key]
      if (entry !== undefined) {
        normalized[key] = canonicalizeValue(entry, seen)
      }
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
  const serialized = JSON.stringify(canonicalizeValue(parts))
  const hash = createHash('sha256').update(serialized).digest('hex').slice(0, 32)
  return `${prefix}-${hash}`
}

/**
 * Returns a CI pipeline/run-attempt identifier when running inside a recognized CI provider.
 * Parallel jobs/steps in the same run attempt share this scope, while a re-run or new
 * pipeline gets a fresh scope so UI changes (e.g. quarantined tests or settings) take effect.
 *
 * @param {Record<string, string | undefined>} [env]
 */
function getCiRunScope (env) {
  const readEnv = env ? name => env[name] : getEnvironmentVariable
  const githubRunId = readEnv('GITHUB_RUN_ID')
  if (githubRunId) {
    return `github:${githubRunId}:${readEnv('GITHUB_RUN_ATTEMPT') || ''}`
  }
  const gitlabPipelineId = readEnv('CI_PIPELINE_ID')
  if (gitlabPipelineId) {
    return `gitlab:${gitlabPipelineId}`
  }
  const buildkiteBuildId = readEnv('BUILDKITE_BUILD_ID')
  if (buildkiteBuildId) {
    return `buildkite:${buildkiteBuildId}`
  }
  const circleWorkflowId = readEnv('CIRCLE_WORKFLOW_ID')
  if (circleWorkflowId) {
    return `circleci:${circleWorkflowId}`
  }
  const azureBuildId = readEnv('BUILD_BUILDID')
  if (azureBuildId && (readEnv('TF_BUILD') || readEnv('SYSTEM_TEAMFOUNDATIONCOLLECTIONURI'))) {
    return `azure:${azureBuildId}:${readEnv('SYSTEM_STAGEATTEMPT') || ''}`
  }
  const bitbucketPipelineUuid = readEnv('BITBUCKET_PIPELINE_UUID')
  if (bitbucketPipelineUuid) {
    return `bitbucket:${bitbucketPipelineUuid}`
  }
  const jenkinsBuildTag = readEnv('BUILD_TAG')
  if (readEnv('JENKINS_URL') && jenkinsBuildTag) {
    return `jenkins:${jenkinsBuildTag}`
  }
  const travisBuildId = readEnv('TRAVIS_BUILD_ID')
  if (travisBuildId) {
    return `travis:${travisBuildId}`
  }
  const codefreshBuildId = readEnv('CF_BUILD_ID')
  if (codefreshBuildId) {
    return `codefresh:${codefreshBuildId}`
  }
  const buddyPipelineId = readEnv('BUDDY_PIPELINE_ID')
  if (buddyPipelineId) {
    return `buddy:${buddyPipelineId}:${readEnv('BUDDY_EXECUTION_ID') || ''}`
  }
  const appveyorBuildId = readEnv('APPVEYOR_BUILD_ID')
  if (appveyorBuildId) {
    return `appveyor:${appveyorBuildId}`
  }
  const bitriseBuildSlug = readEnv('BITRISE_BUILD_SLUG')
  if (bitriseBuildSlug) {
    return `bitrise:${bitriseBuildSlug}`
  }
  const ddPipelineExecutionId = readEnv('DD_PIPELINE_EXECUTION_ID')
  if (ddPipelineExecutionId) {
    return `dd:${ddPipelineExecutionId}`
  }
  return ''
}

/**
 * Returns shared cache-key isolation parts for Test Optimization backend API requests:
 * tracer version, endpoint routing, API key hash (when not using EVP proxy), and CI run scope.
 *
 * @param {{ url?: URL | string, isEvpProxy?: boolean, evpProxyPrefix?: string }} route
 * @returns {Array<unknown>}
 */
function getApiRequestCacheScope ({ url, isEvpProxy, evpProxyPrefix } = {}) {
  const normalizedUrl = typeof url === 'string' ? url : url?.href || ''
  const useEvpProxy = Boolean(isEvpProxy)
  let apiKeyHash = ''
  if (!useEvpProxy) {
    const apiKey = getConfig().DD_API_KEY
    if (apiKey !== undefined) {
      // Derive a domain-separated cache scope digest using the high-entropy API key as an HMAC key.
      apiKeyHash = createHmac('sha256', String(apiKey))
        .update(CACHE_DIR_PREFIX)
        .digest('hex')
        .slice(0, 16)
    }
  }
  return [
    tracerVersion,
    normalizedUrl,
    useEvpProxy,
    evpProxyPrefix || '',
    apiKeyHash,
    getCiRunScope(),
  ]
}

/**
 * Returns the per-user private directory used for filesystem cache entries.
 *
 */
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
      if ((stats.mode & 0o077) !== 0) {
        fs.chmodSync(dir, 0o700)
      }
    }
    return dir
  } catch (err) {
    log.debug('Filesystem cache directory unavailable: %s', err.message)
  }
}

/**
 * @param {string} cacheKey
 * @param {number} [gen]
 */
function getCacheFilename (cacheKey, gen = 0) {
  return gen > 0 ? `dd-${cacheKey}.g${gen}.json` : `dd-${cacheKey}.json`
}

/**
 * @param {string} cacheKey
 * @param {number} [gen]
 */
function getLockFilename (cacheKey, gen = 0) {
  return gen > 0 ? `dd-${cacheKey}.g${gen}.lock` : `dd-${cacheKey}.lock`
}

/**
 * Parses a cache `.json` filename into its cache key and monotonic epoch generation.
 *
 * @param {string} name
 * @returns {{ key: string, gen: number } | undefined}
 */
function parseCacheFilename (name) {
  const match = /^dd-(.+?)(?:\.g([1-9]\d*))?\.json$/.exec(name)
  if (!match) return
  const gen = match[2] === undefined ? 0 : Number(match[2])
  if (!Number.isSafeInteger(gen)) return
  return { key: match[1], gen }
}

/**
 * Parses a cache `.lock` filename into its cache key and monotonic epoch generation.
 *
 * @param {string} name
 * @returns {{ key: string, gen: number } | undefined}
 */
function parseLockFilename (name) {
  const match = /^dd-(.+?)(?:\.g([1-9]\d*))?\.lock$/.exec(name)
  if (!match) return
  const gen = match[2] === undefined ? 0 : Number(match[2])
  if (!Number.isSafeInteger(gen)) return
  return { key: match[1], gen }
}

/**
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 */
function getCacheEpochPath (dir, cacheKey, gen) {
  return path.join(dir, `dd-${cacheKey}.gen.${gen}`)
}

/**
 * Checks whether the create-only epoch marker for `(cacheKey, gen)` exists.
 * Returns `undefined` when existence cannot be determined safely.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 * @returns {boolean | undefined}
 */
function hasCacheEpochMarker (dir, cacheKey, gen) {
  try {
    fs.lstatSync(getCacheEpochPath(dir, cacheKey, gen))
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
  }
}

/**
 * Reads the active monotonic epoch generation for `cacheKey`. Returns `0` when no epoch
 * markers exist, or `undefined` when epoch state cannot be read safely.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @returns {number | undefined}
 */
function readCacheGen (dir, cacheKey) {
  const hasFirst = hasCacheEpochMarker(dir, cacheKey, 1)
  if (hasFirst === undefined) return
  if (!hasFirst) return 0

  let low = 1
  let high = 2
  while (high < Number.MAX_SAFE_INTEGER) {
    const exists = hasCacheEpochMarker(dir, cacheKey, high)
    if (exists === undefined) return
    if (!exists) break
    low = high
    high = Math.min(high * 2, Number.MAX_SAFE_INTEGER)
  }

  while (low + 1 < high) {
    const mid = low + Math.floor((high - low) / 2)
    const exists = hasCacheEpochMarker(dir, cacheKey, mid)
    if (exists === undefined) return
    if (exists) low = mid
    else high = mid
  }
  return low
}

/**
 * Advances the active monotonic epoch past `expectedGen` using create-only `O_CREAT|O_EXCL`
 * markers so a resumed pruner or expired takeover holder from an earlier epoch can never
 * unlink a newer epoch's lock or cache file, and a stalled advancement can never roll back.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} expectedGen
 * @returns {number | undefined}
 */
function advanceCacheGen (dir, cacheKey, expectedGen) {
  const currentGen = readCacheGen(dir, cacheKey)
  if (currentGen === undefined) return
  if (currentGen > expectedGen) return currentGen
  if (currentGen < expectedGen) return

  const epochPath = getCacheEpochPath(dir, cacheKey, expectedGen + 1)
  try {
    const fd = fs.openSync(epochPath, 'wx', 0o600)
    try { fs.closeSync(fd) } catch { /* ignore */ }
  } catch (err) {
    if (err.code !== 'EEXIST') return
  }
  return readCacheGen(dir, cacheKey)
}

/**
 * @param {string} cacheKey
 */
function getCachePath (cacheKey) {
  const dir = ensureCacheDir() || getCacheDir()
  const gen = readCacheGen(dir, cacheKey) ?? 0
  return path.join(dir, getCacheFilename(cacheKey, gen))
}

/**
 * @param {string} cacheKey
 */
function getLockPath (cacheKey) {
  const dir = ensureCacheDir() || getCacheDir()
  const gen = readCacheGen(dir, cacheKey) ?? 0
  return path.join(dir, getLockFilename(cacheKey, gen))
}

/**
 * Builds the generation-numbered takeover marker path scoped to a specific stale lock identity.
 *
 * @param {string} lockPath
 * @param {string} staleId
 * @param {number} generation
 */
function getTakeoverMarkerPath (lockPath, staleId, generation) {
  return `${lockPath}.takeover.${staleId}.${generation}`
}

/**
 * Derives a filename-safe identifier for a stale lock's raw contents.
 *
 * @param {string} content
 */
function getStaleLockId (content) {
  if (content === '') return 'empty'
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

/**
 * Checks whether a filesystem cache timestamp can be safely compared with the current time.
 * Allows a small future tolerance for minor NTP clock steps.
 *
 * @param {unknown} timestamp - Timestamp read from a cache or lock file.
 * @param {number} now - Current Unix timestamp in milliseconds.
 * @returns {timestamp is number}
 */
function isValidTimestamp (timestamp, now) {
  return Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= now + MAX_CLOCK_SKEW_MS
}

/**
 * Renames `src` to `dest`, retrying transient sharing violations on Windows where polling
 * readers or antivirus scanners can briefly hold the destination path open.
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
      if (attempt >= maxAttempts || !TRANSIENT_WINDOWS_RENAME_CODES.has(err.code)) {
        throw err
      }
      if (sleepArray) {
        Atomics.wait(sleepArray, 0, 0, WINDOWS_RENAME_RETRY_DELAY_MS * attempt)
      }
    }
  }
}

/**
 * Removes an expired `.json` cache file while holding its corresponding lock so pruning
 * cannot delete a fresh entry written by a concurrent worker.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} filePath
 */
function pruneExpiredCacheFile (dir, name, filePath) {
  const parsed = parseCacheFilename(name)
  if (!parsed) return

  const { key, gen } = parsed
  const lockPath = path.join(dir, getLockFilename(key, gen))
  const pruneToken = randomUUID()
  const pruneDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  const acquired = acquireLockFile(lockPath, pruneToken, PRUNE_LOCK_PURPOSE)
  if (acquired !== true) return

  try {
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || Date.now() - stats.mtimeMs <= MAX_CACHE_FILE_AGE_MS) {
      return
    }
    const ownership = inspectOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (ownership.state !== 'owned' || ownership.nearExpiry || monotonicNowMs() >= pruneDeadline) {
      return
    }
    fs.unlinkSync(filePath)
  } catch {
    // Ignore concurrent removals or stat errors
  } finally {
    releaseOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
  }
}

/**
 * Removes a long-stale `.lock` file behind the serialized takeover protocol so pruning
 * cannot unlink a live replacement lock acquired by a concurrent worker.
 *
 * @param {string} lockPath
 */
function pruneStaleLockFile (lockPath) {
  const parsed = parseLockFilename(path.basename(lockPath))
  if (!parsed) return

  const inspected = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
  if (inspected.state !== 'stale' || !inspected.staleId) return

  withTakeoverLock(lockPath, inspected.staleId, (takeoverDeadline, markRemoved) => {
    const current = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
    if (
      current.state !== 'stale' ||
      current.staleId !== inspected.staleId ||
      monotonicNowMs() >= takeoverDeadline
    ) {
      return
    }
    try {
      const stats = fs.lstatSync(lockPath)
      if (!stats.isFile() || Date.now() - stats.mtimeMs <= CACHE_LOCK_TIMEOUT_MS * 2) {
        return
      }
    } catch {
      return
    }
    const dir = path.dirname(lockPath)
    const activeGen = readCacheGen(dir, parsed.key)
    if (activeGen === undefined) return
    if (activeGen === parsed.gen && advanceCacheGen(dir, parsed.key, parsed.gen) === undefined) {
      return
    }
    if (monotonicNowMs() >= takeoverDeadline) {
      return
    }
    try {
      fs.unlinkSync(lockPath)
      markRemoved()
    } catch {
      // Ignore concurrent removals or stat errors
    }
  })
}

/**
 * Removes an orphaned takeover marker once it is long-stale and no longer corresponds to
 * the current main lock file.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} filePath
 */
function pruneStaleTakeoverMarker (dir, name, filePath) {
  if (inspectLockFile(filePath, TAKEOVER_LOCK_TIMEOUT_MS).state !== 'stale') {
    return
  }

  const infixIndex = name.indexOf(TAKEOVER_MARKER_INFIX)
  if (infixIndex > 0) {
    const lockPath = path.join(dir, `${name.slice(0, infixIndex)}.lock`)
    const suffix = name.slice(infixIndex + TAKEOVER_MARKER_INFIX.length)
    const dotIndex = suffix.lastIndexOf('.')
    const markerStaleId = dotIndex > 0 ? suffix.slice(0, dotIndex) : undefined
    if (markerStaleId) {
      const mainLock = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
      if (mainLock.state === 'stale' && mainLock.staleId === markerStaleId) {
        return
      }
    }
  }

  try {
    const stats = fs.lstatSync(filePath)
    if (stats.isFile() && Date.now() - stats.mtimeMs > CACHE_LOCK_TIMEOUT_MS * 2) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // Ignore concurrent removals or stat errors
  }
}

/**
 * Opportunistically removes expired cache entries, stale locks, and orphaned temp files
 * inside the private cache directory so long-lived runners do not accumulate files forever.
 *
 * @param {string} dir
 * @param {string} [excludeBasename]
 */
function pruneCacheDir (dir, excludeBasename) {
  const nowMono = monotonicNowMs()
  if (lastPruneTimeMs !== undefined && nowMono >= lastPruneTimeMs && nowMono - lastPruneTimeMs < PRUNE_INTERVAL_MS) {
    return
  }
  lastPruneTimeMs = nowMono

  try {
    const entries = fs.readdirSync(dir)
    const now = Date.now()
    const limit = Math.min(entries.length, MAX_PRUNE_ENTRIES)
    let start = 0
    if (entries.length > limit) {
      start = pruneCursor === undefined
        ? Math.floor(Math.random() * entries.length)
        : pruneCursor % entries.length
      pruneCursor = (start + limit) % entries.length
    }
    for (let i = 0; i < limit; i++) {
      const name = entries[(start + i) % entries.length]
      if (!name.startsWith('dd-') || name === excludeBasename) continue

      let kind
      let maxAgeMs
      if (name.includes('.tmp.')) {
        kind = 'tmp'
        maxAgeMs = MAX_TMP_FILE_AGE_MS
      } else if (name.includes(TAKEOVER_MARKER_INFIX) || name.endsWith('.takeover')) {
        kind = 'takeover'
        maxAgeMs = CACHE_LOCK_TIMEOUT_MS * 2
      } else if (name.endsWith('.lock')) {
        kind = 'lock'
        maxAgeMs = CACHE_LOCK_TIMEOUT_MS * 2
      } else if (name.endsWith('.json')) {
        kind = 'json'
        maxAgeMs = MAX_CACHE_FILE_AGE_MS
      } else {
        continue
      }

      const filePath = path.join(dir, name)
      try {
        const stats = fs.lstatSync(filePath)
        if (!stats.isFile() || now - stats.mtimeMs <= maxAgeMs) continue
        if (kind === 'tmp') {
          fs.unlinkSync(filePath)
        } else if (kind === 'json') {
          pruneExpiredCacheFile(dir, name, filePath)
        } else if (kind === 'lock') {
          pruneStaleLockFile(filePath)
        } else {
          pruneStaleTakeoverMarker(dir, name, filePath)
        }
      } catch {
        // Ignore concurrent removals or stat errors
      }
    }
  } catch {
    // Best-effort cleanup
  }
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

  const gen = readCacheGen(dir, cacheKey)
  if (gen === undefined) return
  const cachePath = path.join(dir, getCacheFilename(cacheKey, gen))
  try {
    const raw = fs.readFileSync(cachePath, 'utf8')
    const parsed = JSON.parse(raw)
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

  const gen = readCacheGen(dir, cacheKey)
  if (gen === undefined) return
  const cacheBasename = getCacheFilename(cacheKey, gen)
  const cachePath = path.join(dir, cacheBasename)
  const tmpPath = `${cachePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ timestamp: Date.now(), data }), {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameAtomic(tmpPath, cachePath)
    log.debug('Cache written: %s', cachePath)
    pruneCacheDir(dir, cacheBasename)
  } catch (err) {
    log.debug('Failed to write cache %s: %s', cacheKey, err.message)
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }
}

/**
 * Serializes lock metadata including an ownership token and process identity.
 *
 * @param {string} token
 * @param {string} [purpose]
 */
function serializeLock (token, purpose) {
  return JSON.stringify({
    token,
    purpose,
    pid: process.pid,
    host: HOST_ID,
    bootId: BOOT_ID,
    ns: PID_NS_ID,
    timestamp: Date.now(),
  })
}

/**
 * Parses either structured JSON lock content or legacy numeric timestamp locks.
 *
 * @param {string} content
 * @returns {{
 *   token?: string,
 *   purpose?: string,
 *   pid?: number,
 *   host?: string,
 *   bootId?: string,
 *   ns?: string,
 *   timestamp: number,
 * } | undefined}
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
        purpose: typeof parsed.purpose === 'string' ? parsed.purpose : undefined,
        pid: typeof parsed.pid === 'number' ? parsed.pid : undefined,
        host: typeof parsed.host === 'string' ? parsed.host : undefined,
        bootId: typeof parsed.bootId === 'string' ? parsed.bootId : undefined,
        ns: typeof parsed.ns === 'string' ? parsed.ns : undefined,
        timestamp: parsed.timestamp,
      }
    } catch {
      return
    }
  }

  const timestamp = Number(trimmed)
  if (!Number.isSafeInteger(timestamp)) return
  return { timestamp }
}

/**
 * Checks whether a PID in the same host and PID namespace is still running.
 *
 * @param {number} pid
 */
function isProcessAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code !== 'ESRCH'
  }
}

/**
 * Acquires an exclusive lock file atomically with its payload already populated so readers
 * never observe a 0-byte lock file. Falls back to `O_CREAT|O_EXCL` on filesystems that do
 * not support hard links.
 *
 * @param {string} lockPath
 * @param {string} token
 * @param {string} [purpose]
 * @returns {boolean | undefined}
 */
function acquireLockFile (lockPath, token, purpose) {
  const payload = serializeLock(token, purpose)
  const tmpPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    fs.linkSync(tmpPath, lockPath)
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    if (!HARDLINK_UNSUPPORTED_CODES.has(err.code)) {
      log.debug('%s lock cannot be created, bypassing cache: %s', lockPath, err.message)
      return
    }
  } finally {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }

  let fd
  let lockWritten = false
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    fs.writeSync(fd, payload)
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
 * Checks whether `lockPath` currently holds a lock owned by `token`, distinguishing
 * transient read errors (`EACCES`, `EPERM`, `EBUSY`) from confirmed loss of ownership
 * and reporting whether the lock is close to or past its staleness threshold.
 *
 * @param {string} lockPath
 * @param {string} token
 * @param {number} [timeoutMs]
 * @returns {{ state: 'owned' | 'not-owned' | 'unreadable', nearExpiry?: boolean, staleId?: string }}
 */
function inspectOwnedLock (lockPath, token, timeoutMs = CACHE_LOCK_TIMEOUT_MS) {
  let content
  try {
    content = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (TRANSIENT_LOCK_READ_CODES.has(err.code)) {
      return { state: 'unreadable' }
    }
    return { state: 'not-owned' }
  }

  const lock = parseLockContent(content)
  if (lock?.token !== token) {
    return { state: 'not-owned' }
  }

  const effectiveTimeoutMs = lock.purpose === PRUNE_LOCK_PURPOSE
    ? Math.min(timeoutMs, TAKEOVER_LOCK_TIMEOUT_MS)
    : timeoutMs
  const safeLeaseWindowMs = effectiveTimeoutMs > TAKEOVER_LOCK_TIMEOUT_MS
    ? effectiveTimeoutMs - TAKEOVER_LOCK_TIMEOUT_MS
    : TAKEOVER_WRITE_WINDOW_MS
  const now = Date.now()
  const nearExpiry = !isValidTimestamp(lock.timestamp, now) || now - lock.timestamp >= safeLeaseWindowMs
  return { state: 'owned', nearExpiry, staleId: getStaleLockId(content) }
}

/**
 * Releases a lock file only if it is still owned by `token`. If the lock is close to or
 * past expiry, coordinates removal through `withTakeoverLock` so a stalled owner cannot
 * race stale-lock pruning or takeover and expose a replacement lock to deletion.
 *
 * @param {string} lockPath
 * @param {string} token
 * @param {number} [timeoutMs]
 */
function releaseOwnedLock (lockPath, token, timeoutMs = CACHE_LOCK_TIMEOUT_MS) {
  const ownership = inspectOwnedLock(lockPath, token, timeoutMs)
  if (ownership.state !== 'owned') {
    return false
  }
  if (ownership.nearExpiry && ownership.staleId && !lockPath.includes(TAKEOVER_MARKER_INFIX)) {
    let released = false
    withTakeoverLock(lockPath, ownership.staleId, (takeoverDeadline, markRemoved) => {
      const current = inspectOwnedLock(lockPath, token, timeoutMs)
      if (
        current.state !== 'owned' ||
        current.staleId !== ownership.staleId ||
        monotonicNowMs() >= takeoverDeadline
      ) {
        return
      }
      try {
        fs.unlinkSync(lockPath)
        markRemoved()
        released = true
      } catch (err) {
        if (err.code === 'ENOENT') {
          markRemoved()
          released = true
        }
      }
    })
    return released
  }
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch (err) {
    return err.code === 'ENOENT'
  }
}

/**
 * Updates the lock file timestamp only while this process still owns `token` within its
 * active lease window.
 *
 * @param {string} lockPath
 * @param {string} token
 */
function touchOwnedLock (lockPath, token) {
  const ownership = inspectOwnedLock(lockPath, token)
  if (ownership.state !== 'owned') {
    return ownership.state === 'unreadable'
  }
  if (ownership.nearExpiry) {
    return false
  }

  const tmpPath = `${lockPath}.tmp.${process.pid}.${randomUUID()}`
  try {
    fs.writeFileSync(tmpPath, serializeLock(token), { encoding: 'utf8', mode: 0o600 })
    const ownershipBeforeRename = inspectOwnedLock(lockPath, token)
    if (ownershipBeforeRename.state !== 'owned' || ownershipBeforeRename.nearExpiry) {
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      return ownershipBeforeRename.state === 'unreadable'
    }
    renameAtomic(tmpPath, lockPath)
    return true
  } catch {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    return true
  }
}

/**
 * Releases any locks still held by this process if the process exits abnormally.
 */
function cleanupActiveLocks () {
  for (const [cacheKey, { lockPath, token }] of activeLocks) {
    activeLocks.delete(cacheKey)
    releaseOwnedLock(lockPath, token)
  }
}

/**
 * Starts a periodic heartbeat that refreshes an owned lock file and registers process-exit
 * cleanup. Returns an idempotent function that stops the heartbeat and releases the lock.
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
 * Inspects a lock file to distinguish missing, active, transiently unreadable, and stale locks.
 *
 * @param {string} lockPath
 * @param {number} [timeoutMs]
 * @returns {{
 *   state: 'missing' | 'active' | 'unreadable' | 'stale',
 *   staleId?: string,
 *   purpose?: string,
 *   ownerConfirmedDead?: boolean,
 * }}
 */
function inspectLockFile (lockPath, timeoutMs = CACHE_LOCK_TIMEOUT_MS) {
  let content
  try {
    content = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'missing' }
    if (TRANSIENT_LOCK_READ_CODES.has(err.code)) return { state: 'unreadable' }
    return { state: 'stale', staleId: 'unreadable' }
  }

  const now = Date.now()
  if (content === '') {
    // Defense in depth for filesystems using the O_CREAT|O_EXCL fallback before writeSync completes.
    try {
      const stats = fs.statSync(lockPath)
      const isActive = timeoutMs === TAKEOVER_LOCK_TIMEOUT_MS
        ? stats.mtimeMs <= now + MAX_CLOCK_SKEW_MS && now - stats.mtimeMs < timeoutMs
        : Math.abs(now - stats.mtimeMs) < EMPTY_LOCK_GRACE_MS
      if (isActive) {
        return { state: 'active', purpose: 'initializing' }
      }
    } catch (err) {
      if (err.code === 'ENOENT') return { state: 'missing' }
    }
    return { state: 'stale', staleId: getStaleLockId(content) }
  }

  const lock = parseLockContent(content)
  if (!lock) {
    return { state: 'stale', staleId: getStaleLockId(content) }
  }

  const isSamePidNamespace = process.platform === 'linux'
    ? BOOT_ID !== undefined && lock.bootId === BOOT_ID && PID_NS_ID !== undefined && lock.ns === PID_NS_ID
    : lock.bootId === undefined && lock.ns === undefined

  const ownerConfirmedDead = (
    lock.pid !== undefined &&
    Number.isInteger(lock.pid) &&
    lock.pid > 0 &&
    lock.pid !== process.pid &&
    lock.host === HOST_ID &&
    isSamePidNamespace &&
    !isProcessAlive(lock.pid)
  )
  if (ownerConfirmedDead) {
    return {
      state: 'stale',
      staleId: getStaleLockId(content),
      purpose: lock.purpose,
      ownerConfirmedDead: true,
    }
  }

  const effectiveTimeoutMs = lock.purpose === PRUNE_LOCK_PURPOSE
    ? Math.min(timeoutMs, TAKEOVER_LOCK_TIMEOUT_MS)
    : timeoutMs
  if (!isValidTimestamp(lock.timestamp, now) || now - lock.timestamp > effectiveTimeoutMs) {
    return {
      state: 'stale',
      staleId: getStaleLockId(content),
      purpose: lock.purpose,
      ownerConfirmedDead: false,
    }
  }

  return { state: 'active', purpose: lock.purpose }
}

/**
 * Inspects takeover markers for `lockPath` when the main lock file is absent.
 *
 * @param {string} dir
 * @param {string} lockPath
 * @returns {{ state: 'missing' | 'active' | 'stale', staleId?: string }}
 */
function inspectTakeoverMarkers (dir, lockPath) {
  const prefix = `${path.basename(lockPath)}.takeover.`
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return { state: 'missing' }
  }

  let staleId
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    const markerPath = path.join(dir, name)
    const { state } = inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS)
    if (state === 'active' || state === 'unreadable') {
      return { state: 'active' }
    }
    if (state === 'stale' && staleId === undefined) {
      const suffix = name.slice(prefix.length)
      const dotIndex = suffix.lastIndexOf('.')
      if (dotIndex > 0) {
        staleId = suffix.slice(0, dotIndex)
      }
    }
  }

  return staleId === undefined ? { state: 'missing' } : { state: 'stale', staleId }
}

/**
 * Runs `fn` while holding an exclusive generation-numbered takeover marker for `(lockPath, staleId)`.
 * Waiters never unlink an existing takeover marker to recover a stale takeover; instead they
 * advance atomically to the next generation so two waiters cannot delete each other's fresh marker.
 *
 * @template T
 * @param {string} lockPath
 * @param {string} staleId
 * @param {(takeoverDeadline: number, markDone: () => void) => T} fn
 * @returns {T | 'contended' | 'bypass'}
 */
function withTakeoverLock (lockPath, staleId, fn) {
  let highestStaleGen = -1
  for (let gen = 0; gen < MAX_TAKEOVER_GENERATIONS; gen++) {
    const markerPath = getTakeoverMarkerPath(lockPath, staleId, gen)
    const { state } = inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS)
    if (state === 'active' || state === 'unreadable') {
      return 'contended'
    }
    if (state === 'stale') {
      highestStaleGen = gen
    }
  }

  const nextGen = highestStaleGen + 1
  if (nextGen >= MAX_TAKEOVER_GENERATIONS) {
    return 'bypass'
  }

  const takeoverPath = getTakeoverMarkerPath(lockPath, staleId, nextGen)
  const takeoverToken = randomUUID()
  const takeoverDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  const acquired = acquireLockFile(takeoverPath, takeoverToken)

  if (acquired === undefined) return 'bypass'
  if (!acquired) return 'contended'

  let completed = false
  try {
    return fn(takeoverDeadline, () => {
      completed = true
    })
  } finally {
    releaseOwnedLock(takeoverPath, takeoverToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (completed) {
      // Safe to remove dead prior generations only after `lockPath` no longer matches `staleId`.
      for (let gen = 0; gen < nextGen; gen++) {
        const oldPath = getTakeoverMarkerPath(lockPath, staleId, gen)
        if (inspectLockFile(oldPath, TAKEOVER_LOCK_TIMEOUT_MS).state === 'stale') {
          try { fs.unlinkSync(oldPath) } catch { /* ignore */ }
        }
      }
    }
  }
}

/**
 * Serializes stale-lock replacement behind a generation-numbered takeover marker and advances
 * the key's monotonic epoch so an expired owner, pruner, or takeover holder from an earlier
 * epoch can never unlink the replacement lock or cache entry.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 * @param {string} lockPath
 * @param {string} staleId
 * @returns {{ lockPath: string, token: string } | 'contended' | 'bypass'}
 */
function tryTakeoverStaleLock (dir, cacheKey, gen, lockPath, staleId) {
  return withTakeoverLock(lockPath, staleId, (takeoverDeadline, markReplaced) => {
    if (readCacheGen(dir, cacheKey) !== gen) {
      return 'contended'
    }
    const current = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
    if (current.state === 'active' || current.state === 'unreadable') {
      return 'contended'
    }
    if (current.state === 'stale') {
      if (current.staleId !== staleId || monotonicNowMs() >= takeoverDeadline) {
        return 'contended'
      }
    } else if (monotonicNowMs() >= takeoverDeadline) {
      return 'contended'
    }

    const nextGen = advanceCacheGen(dir, cacheKey, gen)
    if (nextGen === undefined) {
      return 'bypass'
    }
    if (monotonicNowMs() >= takeoverDeadline) {
      return 'contended'
    }

    if (current.state === 'stale') {
      try {
        fs.unlinkSync(lockPath)
      } catch (err) {
        if (err.code !== 'ENOENT') return 'bypass'
      }
    }
    markReplaced()

    const nextLockPath = path.join(dir, getLockFilename(cacheKey, nextGen))
    const token = randomUUID()
    const acquired = acquireLockFile(nextLockPath, token)
    if (acquired === undefined) return 'bypass'
    if (!acquired) return 'contended'
    if (readCacheGen(dir, cacheKey) !== nextGen) {
      releaseOwnedLock(nextLockPath, token)
      return 'contended'
    }
    return { lockPath: nextLockPath, token }
  })
}

/**
 * Computes the next poll delay with adaptive backoff and downward jitter so callers recover
 * quickly from fast requests without synchronized thundering herds.
 *
 * @param {number} attempt
 * @param {number} remainingMs
 */
function getNextPollDelayMs (attempt, remainingMs) {
  const index = Math.min(attempt, CACHE_LOCK_POLL_INTERVALS_MS.length - 1)
  const baseMs = CACHE_LOCK_POLL_INTERVALS_MS[index]
  const jitteredMs = Math.max(1, Math.floor(baseMs * (0.85 + Math.random() * 0.15)))
  return Math.max(1, Math.min(jitteredMs, Math.ceil(remainingMs)))
}

/**
 * Runs `fetchFn` while holding an owned lock, guaranteeing heartbeat cleanup even if
 * `fetchFn` throws synchronously.
 *
 * @param {string} cacheKey
 * @param {{ lockPath: string, token: string }} lock
 * @param {Function} fetchFn
 * @param {Function} done
 */
function runFetchWithLock (cacheKey, { lockPath, token }, fetchFn, done) {
  const stopHeartbeat = startLockHeartbeat(cacheKey, lockPath, token)
  let completed = false
  const onDone = (err, ...results) => {
    if (completed) return
    completed = true
    stopHeartbeat()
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
 * Runs `fetchFn` without caching while ensuring synchronous throws still settle `done`.
 *
 * @param {Function} fetchFn
 * @param {Function} done
 */
function runBypassFetch (fetchFn, done) {
  let completed = false
  const onDone = (err, ...results) => {
    if (completed) return
    completed = true
    done(err, ...results)
  }

  try {
    fetchFn(null, onDone)
  } catch (err) {
    if (completed) throw err
    onDone(err)
  }
}

/**
 * Polls until the cache file appears, the lock is taken over, or the wait deadline expires.
 *
 * @param {string} cacheKey
 * @param {string} dir
 * @param {number} initialGen
 * @param {Function} fetchFn - function(cacheKey, done) that fetches from the API
 * @param {Function} done - callback(err, ...results)
 * @param {number} cacheTtlMs - Maximum cache age in milliseconds.
 * @param {(data: unknown) => boolean} [validate] - Optional cached payload validator.
 */
function waitForCache (cacheKey, dir, initialGen, fetchFn, done, cacheTtlMs, validate) {
  const waitDeadline = monotonicNowMs() + CACHE_WAIT_TIMEOUT_MS
  let activeGen = initialGen
  let lockPath = path.join(dir, getLockFilename(cacheKey, activeGen))
  let attempt = 0
  let sawFetchLock = false
  let lockRetryCount = 0

  const syncEpoch = () => {
    const currentGen = readCacheGen(dir, cacheKey)
    if (currentGen === undefined) return false
    if (currentGen > activeGen) {
      activeGen = currentGen
      lockPath = path.join(dir, getLockFilename(cacheKey, activeGen))
      sawFetchLock = false
      lockRetryCount = 0
    }
    return true
  }

  const scheduleNextPoll = () => {
    const remainingMs = waitDeadline - monotonicNowMs()
    if (remainingMs <= 0) {
      log.debug('%s cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      return runBypassFetch(fetchFn, done)
    }
    const delayMs = getNextPollDelayMs(attempt++, remainingMs)
    setTimeout(poll, delayMs)
  }

  const attemptTakeover = (staleId) => {
    const takeover = tryTakeoverStaleLock(dir, cacheKey, activeGen, lockPath, staleId)
    if (takeover === 'bypass') {
      return runBypassFetch(fetchFn, done)
    }
    if (takeover === 'contended') {
      return scheduleNextPoll()
    }

    const cachedAfterTakeover = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cachedAfterTakeover) {
      releaseOwnedLock(takeover.lockPath, takeover.token)
      return done(null, cachedAfterTakeover.data)
    }

    return runFetchWithLock(cacheKey, takeover, fetchFn, done)
  }

  const poll = () => {
    if (!syncEpoch()) {
      return runBypassFetch(fetchFn, done)
    }
    const cached = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cached) {
      return done(null, cached.data)
    }
    if (monotonicNowMs() >= waitDeadline) {
      log.debug('%s cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      return runBypassFetch(fetchFn, done)
    }

    const inspected = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
    if (inspected.state === 'missing') {
      const observedGen = activeGen
      if (!syncEpoch()) {
        return runBypassFetch(fetchFn, done)
      }
      if (activeGen !== observedGen) {
        return scheduleNextPoll()
      }
      const cachedAfterRelease = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterRelease) {
        return done(null, cachedAfterRelease.data)
      }
      const takeoverMarker = inspectTakeoverMarkers(dir, lockPath)
      if (takeoverMarker.state === 'active') {
        return scheduleNextPoll()
      }
      if (takeoverMarker.state === 'stale' && takeoverMarker.staleId) {
        log.debug('%s takeover lock is stale while main lock is missing, attempting takeover', cacheKey)
        return attemptTakeover(takeoverMarker.staleId)
      }
      if (!sawFetchLock && lockRetryCount < MAX_PRUNE_LOCK_RETRIES) {
        lockRetryCount++
        const token = randomUUID()
        const acquired = acquireLockFile(lockPath, token)
        if (acquired === undefined) {
          return runBypassFetch(fetchFn, done)
        }
        if (acquired) {
          if (readCacheGen(dir, cacheKey) !== activeGen) {
            releaseOwnedLock(lockPath, token)
            return scheduleNextPoll()
          }
          const cachedAfterAcquire = readFromCache(cacheKey, cacheTtlMs, validate)
          if (cachedAfterAcquire) {
            releaseOwnedLock(lockPath, token)
            return done(null, cachedAfterAcquire.data)
          }
          return runFetchWithLock(cacheKey, { lockPath, token }, fetchFn, done)
        }
        const cachedAfterContention = readFromCache(cacheKey, cacheTtlMs, validate)
        if (cachedAfterContention) {
          return done(null, cachedAfterContention.data)
        }
        return scheduleNextPoll()
      }
      log.debug('%s lock released without cache entry, bypassing cache', cacheKey)
      return runBypassFetch(fetchFn, done)
    }

    if (inspected.state === 'stale' && inspected.staleId) {
      log.debug('%s lock is stale, attempting takeover', cacheKey)
      return attemptTakeover(inspected.staleId)
    }

    if (inspected.state === 'active' && inspected.purpose === undefined) {
      sawFetchLock = true
    }

    scheduleNextPoll()
  }

  poll()
}

/**
 * Wraps a fetch function with filesystem-based caching, in-process coalescing, and
 * cross-process deduplication.
 *
 * When cache is disabled (env var not set), calls fetchFn directly.
 * When enabled, checks cache → coalesces in-process → acquires lock → fetches → writes cache → releases lock.
 *
 * @param {string} cacheKey - Unique cache key for this request
 * @param {Function} fetchFn - function(cacheKey, done) that performs the API request.
 *   Must call writeToCache(cacheKey, data) on success before calling done(null, data).
 * @param {Function} done - callback(err, ...results)
 * @param {number} [cacheTtlMs] - Maximum cache age in milliseconds.
 * @param {(data: unknown) => boolean} [validate] - Optional cached payload validator.
 */
function withCache (cacheKey, fetchFn, done, cacheTtlMs = CACHE_TTL_MS, validate) {
  if (!isCacheEnabled()) {
    return fetchFn(null, done)
  }

  // Fast path: cache hit
  const cached = readFromCache(cacheKey, cacheTtlMs, validate)
  if (cached) {
    return done(null, cached.data)
  }

  // Coalesce concurrent callers within the same process before touching the filesystem lock.
  const existingWaiters = inFlightRequests.get(cacheKey)
  if (existingWaiters) {
    existingWaiters.push(done)
    return
  }

  const waiters = [done]
  inFlightRequests.set(cacheKey, waiters)
  let settled = false
  const finish = (err, ...results) => {
    if (settled) return
    settled = true
    inFlightRequests.delete(cacheKey)
    let firstError
    for (const waiter of waiters) {
      try {
        waiter(err, ...results)
      } catch (waiterErr) {
        if (firstError === undefined) firstError = waiterErr
        else log.debug('Error in cache waiter callback for %s: %s', cacheKey, waiterErr.message)
      }
    }
    if (firstError !== undefined) throw firstError
  }

  // Try to become the fetcher (lock owner)
  const dir = ensureCacheDir()
  if (!dir) {
    return runBypassFetch(fetchFn, finish)
  }

  let gen = readCacheGen(dir, cacheKey)
  if (gen === undefined) {
    return runBypassFetch(fetchFn, finish)
  }

  for (let attempt = 0; attempt < MAX_PRUNE_LOCK_RETRIES; attempt++) {
    const lockPath = path.join(dir, getLockFilename(cacheKey, gen))
    const token = randomUUID()
    const acquired = acquireLockFile(lockPath, token)

    if (acquired === undefined) {
      return runBypassFetch(fetchFn, finish)
    }

    if (!acquired) {
      log.debug('%s lock held by another process, waiting for cache', cacheKey)
      return waitForCache(cacheKey, dir, gen, fetchFn, finish, cacheTtlMs, validate)
    }

    const currentGen = readCacheGen(dir, cacheKey)
    if (currentGen === gen) {
      // This process owns the active generation's lock — start heartbeat and fetch
      return runFetchWithLock(cacheKey, { lockPath, token }, fetchFn, finish)
    }

    releaseOwnedLock(lockPath, token)
    if (currentGen === undefined) {
      return runBypassFetch(fetchFn, finish)
    }
    const cachedAfterRollover = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cachedAfterRollover) {
      return finish(null, cachedAfterRollover.data)
    }
    gen = currentGen
  }

  waitForCache(cacheKey, dir, gen, fetchFn, finish, cacheTtlMs, validate)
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
