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
const MAX_ABANDONED_STEP_SCAN = 64
const TAKEOVER_MARKER_INFIX = '.lock.takeover.'
const EPOCH_DIRNAME = 'dd-epoch'
const EPOCH_HEAD_FILENAME = 'head'
const EPOCH_STEP_PREFIX = 'step.'
const EPOCH_GEN_DIRNAME = 'dd-gen'
const EPOCH_EMERGENCY_FLOOR_FILENAME = 'dd-epoch-floor'
const MAX_EMERGENCY_FLOOR_BYTES = 64 * 1024
const MAX_RETAINED_EPOCH_STEPS = 4
const PRUNE_LOCK_PURPOSE = 'prune'
const MAX_PRUNE_LOCK_RETRIES = 3
const PRUNE_INTERVAL_MS = 5 * 60 * 1000
const DISK_FULL_RECOVERY_INTERVAL_MS = TAKEOVER_LOCK_TIMEOUT_MS
const MAX_CACHE_FILE_AGE_MS = 2 * CACHE_TTL_MS
const MAX_TMP_FILE_AGE_MS = 5 * 60 * 1000
const MAX_PRUNE_ENTRIES = 200
const WINDOWS_RENAME_MAX_RETRIES = 5
const WINDOWS_RENAME_RETRY_DELAY_MS = 10

const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'EINVAL', 'EOPNOTSUPP'])
const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT'])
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
/** @type {Map<string, { lockPath: string, token: string, gen: number, leaseLost: boolean }>} */
const activeFetches = new Map()
let exitCleanupRegistered = false
let lastPruneTimeMs
let lastDiskFullRecoveryMs
let lastAbandonedStepSealMs
let lastFloorSealFailureMs
let pendingDiskFullRecovery = false
let diskFullErrorCount = 0
let pendingAbandonedStepSeal = false
let isSealingAbandonedFloor = false
let resolvedFloorSealCount = 0
let isPruning = false
let pruneCursor
let recoveryPriorityCursor
let recoveryOtherCursor
let markerPruneCursor

/**
 * Records a disk-space or inode exhaustion error so the next recovery opportunity reclaims
 * expired cache artifacts.
 *
 * @param {unknown} err
 */
function recordDiskFullError (err) {
  if (err && DISK_FULL_CODES.has(err.code)) {
    pendingDiskFullRecovery = true
    diskFullErrorCount++
  }
}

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
  const droneBuildLink = readEnv('DRONE_BUILD_LINK')
  const droneBuildNumber = readEnv('DRONE_BUILD_NUMBER')
  if (droneBuildLink || droneBuildNumber) {
    return `drone:${droneBuildLink || ''}:${droneBuildNumber || ''}`
  }
  const teamcityBuildId = readEnv('DATADOG_BUILD_ID') || readEnv('BUILD_URL')
  if (readEnv('TEAMCITY_VERSION') && teamcityBuildId) {
    return `teamcity:${teamcityBuildId}`
  }
  const ddPipelineExecutionId = readEnv('DD_PIPELINE_EXECUTION_ID')
  if (ddPipelineExecutionId) {
    return `dd:${ddPipelineExecutionId}`
  }
  const codebuildBuildId = readEnv('CODEBUILD_BUILD_ARN') || readEnv('CODEBUILD_BUILD_ID')
  if (codebuildBuildId) {
    return `codebuild:${codebuildBuildId}`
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
 * Validates that a cache key is safe to use as a single subdirectory name inside `dd-gen/`.
 *
 * @param {string} cacheKey
 */
function isValidCacheKeyName (cacheKey) {
  return (
    typeof cacheKey === 'string' &&
    cacheKey.length > 0 &&
    cacheKey !== '.' &&
    cacheKey !== '..' &&
    !cacheKey.includes('/') &&
    !cacheKey.includes('\\')
  )
}

/**
 * Parses a positive safe integer generation filename inside `dd-gen/<cacheKey>/`.
 *
 * @param {string} name
 * @returns {number | undefined}
 */
function parseKeyEpochMarkerName (name) {
  if (!/^[1-9]\d*$/.test(name)) return
  const gen = Number(name)
  return Number.isSafeInteger(gen) ? gen : undefined
}

const EPOCH_STEP_FILENAME_RE = /^step\.([1-9]\d*)(?:\.decision|(\.floor\..+))?$/
const EPOCH_STEP_SKIP_RE = /^step\.([1-9]\d*)\.skip\.([1-9]\d*)$/

/**
 * Parses a directory-wide epoch floor step filename `step.<S>` or its decision/floor
 * artifacts inside `dd-epoch/` (`step.<S>.decision`,
 * `step.<S>.floor.<currFloor>.<prevFloor>.<rotatedAt>`).
 *
 * @param {string} name
 * @returns {number | undefined}
 */
function parseEpochStepFilename (name) {
  const match = EPOCH_STEP_FILENAME_RE.exec(name)
  if (!match) return
  const step = Number(match[1])
  if (!Number.isSafeInteger(step)) return
  if (match[2] && !parseEpochStepFloorMarkerFilename(name, step)) return
  return step
}

/**
 * Parses a create-only verified-abandoned step range marker `step.<high>.skip.<low>`.
 *
 * @param {string} name
 * @returns {{ high: number, low: number } | undefined}
 */
function parseEpochStepSkipFilename (name) {
  const match = EPOCH_STEP_SKIP_RE.exec(name)
  if (!match) return
  const high = Number(match[1])
  const low = Number(match[2])
  if (!Number.isSafeInteger(high) || !Number.isSafeInteger(low) || low > high) return
  return { high, low }
}

/**
 * Parses a create-only committed floor marker filename
 * `step.<step>.floor.<currFloor>.<prevFloor>.<rotatedAt>` (or legacy
 * `step.<step>.floor.<currFloor>`), validating floor and grace-window invariants.
 *
 * @param {string} name
 * @param {number} expectedStep
 * @returns {{ currFloor: number, prevFloor: number, rotatedAt: number } | undefined}
 */
function parseEpochStepFloorMarkerFilename (name, expectedStep) {
  const prefix = `${EPOCH_STEP_PREFIX}${expectedStep}.floor.`
  if (!name.startsWith(prefix)) return
  const parts = name.slice(prefix.length).split('.')
  if (parts.length === 1) {
    if (!/^[1-9]\d*$/.test(parts[0])) return
    const currFloor = Number(parts[0])
    if (!Number.isSafeInteger(currFloor)) return
    return { currFloor, prevFloor: currFloor, rotatedAt: 0 }
  }
  if (
    parts.length !== 3 ||
    !/^[1-9]\d*$/.test(parts[0]) ||
    !/^(?:0|[1-9]\d*)$/.test(parts[1]) ||
    !/^(?:0|[1-9]\d*)$/.test(parts[2])
  ) {
    return
  }
  const currFloor = Number(parts[0])
  const prevFloor = Number(parts[1])
  const rotatedAt = Number(parts[2])
  const isFloorSeal = Number.isSafeInteger(currFloor) && prevFloor === currFloor && rotatedAt === 0
  const isValidRotation = (
    Number.isSafeInteger(currFloor) &&
    Number.isSafeInteger(prevFloor) && prevFloor < currFloor &&
    Number.isSafeInteger(rotatedAt)
  )
  if (isFloorSeal || isValidRotation) {
    return { currFloor, prevFloor, rotatedAt }
  }
}

/**
 * Extracts the cache key and generation from any cache entry filename
 * (`.json`, `.lock`, `.takeover`, or `.tmp.`), returning `undefined` for unrelated filenames.
 *
 * @param {string} name
 * @returns {{ key: string, gen: number } | undefined}
 */
function parseCacheEntryName (name) {
  if (
    !name.startsWith('dd-') ||
    name === EPOCH_DIRNAME ||
    name === EPOCH_GEN_DIRNAME ||
    name === EPOCH_EMERGENCY_FLOOR_FILENAME
  ) {
    return
  }
  let base = name
  const tmpIndex = base.indexOf('.tmp.')
  if (tmpIndex > 0) {
    base = base.slice(0, tmpIndex)
  }
  const infixIndex = base.indexOf(TAKEOVER_MARKER_INFIX)
  if (infixIndex > 0) {
    base = `${base.slice(0, infixIndex)}.lock`
  } else if (base.endsWith('.takeover')) {
    base = base.slice(0, -'.takeover'.length)
  }
  return parseCacheFilename(base) || parseLockFilename(base)
}

/**
 * Ensures a private metadata subdirectory exists inside the verified cache directory without
 * following symlinks or accepting non-directory collisions.
 *
 * @param {string} dirPath
 */
function ensurePrivateSubdir (dirPath) {
  try {
    fs.mkdirSync(dirPath, { mode: 0o700 })
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') {
      recordDiskFullError(err)
      return false
    }
    try {
      return fs.lstatSync(dirPath).isDirectory()
    } catch {
      return false
    }
  }
}

/**
 * Lists entries inside a private metadata subdirectory (`dd-epoch/` or `dd-gen/<key>/`),
 * returning `[]` when absent (`ENOENT`) in a single syscall or `undefined` on I/O error or
 * symlink/non-directory collision.
 *
 * @param {string} dirPath
 * @returns {string[] | undefined}
 */
function readPrivateSubdirEntries (dirPath) {
  let entries
  try {
    entries = fs.readdirSync(dirPath)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    return
  }
  try {
    if (!fs.lstatSync(dirPath).isDirectory()) return
  } catch (err) {
    return err.code === 'ENOENT' ? [] : undefined
  }
  return entries
}

/**
 * Path of the isolated epoch floor metadata directory `dd-epoch/` so floor discovery never
 * scans unrelated cache entries in the parent cache directory.
 *
 * @param {string} dir
 */
function getEpochDir (dir) {
  return path.join(dir, EPOCH_DIRNAME)
}

/**
 * Path of the top-level emergency monotonic floor file `dd-epoch-floor` used only when
 * inode exhaustion prevents creating `dd-epoch/` while retiring abandoned fetch locks.
 *
 * @param {string} dir
 */
function getEmergencyFloorPath (dir) {
  return path.join(dir, EPOCH_EMERGENCY_FLOOR_FILENAME)
}

/**
 * Path of the isolated per-key generation marker root directory `dd-gen/`.
 *
 * @param {string} dir
 */
function getEpochGenRootDir (dir) {
  return path.join(dir, EPOCH_GEN_DIRNAME)
}

/**
 * Path of the isolated per-key generation marker directory `dd-gen/<cacheKey>/`.
 *
 * @param {string} dir
 * @param {string} cacheKey
 */
function getKeyEpochDir (dir, cacheKey) {
  return path.join(getEpochGenRootDir(dir), cacheKey)
}

/**
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 */
function getCacheEpochPath (dir, cacheKey, gen) {
  return path.join(getKeyEpochDir(dir, cacheKey), String(gen))
}

/**
 * Path of the committed directory-wide epoch floor checkpoint `dd-epoch/head`.
 *
 * @param {string} dir
 */
function getEpochHeadPath (dir) {
  return path.join(getEpochDir(dir), EPOCH_HEAD_FILENAME)
}

/**
 * @param {string} dir
 * @param {number} step
 */
function getEpochStepPath (dir, step) {
  return path.join(getEpochDir(dir), `${EPOCH_STEP_PREFIX}${step}`)
}

/**
 * Path of the atomic commit/abandon decision artifact for an `O_EXCL` fallback floor step:
 * a regular file (`O_CREAT|O_EXCL`) means committed; a directory (`mkdirSync`) means abandoned.
 *
 * @param {string} dir
 * @param {number} step
 */
function getEpochStepDecisionPath (dir, step) {
  return path.join(getEpochDir(dir), `${EPOCH_STEP_PREFIX}${step}.decision`)
}

/**
 * Path of the create-only 0-byte floor marker
 * `dd-epoch/step.<step>.floor.<currFloor>.<prevFloor>.<rotatedAt>` that preserves a committed
 * step's floor and grace period independently of payload files.
 *
 * @param {string} dir
 * @param {number} step
 * @param {number} currFloor
 * @param {number} prevFloor
 * @param {number} rotatedAt
 */
function getEpochStepFloorPath (dir, step, currFloor, prevFloor, rotatedAt) {
  return path.join(getEpochDir(dir), `${EPOCH_STEP_PREFIX}${step}.floor.${currFloor}.${prevFloor}.${rotatedAt}`)
}

/**
 * Ensures the create-only 0-byte floor marker
 * `dd-epoch/step.<step>.floor.<currFloor>.<prevFloor>.<rotatedAt>` exists on disk so a
 * committed floor and its grace window cannot be lost if the step payload is damaged.
 *
 * @param {string} dir
 * @param {number} step
 * @param {number} currFloor
 * @param {number} prevFloor
 * @param {number} rotatedAt
 */
function ensureEpochStepFloorMarker (dir, step, currFloor, prevFloor, rotatedAt) {
  if (currFloor <= 0) return true
  const floorPath = getEpochStepFloorPath(dir, step, currFloor, prevFloor, rotatedAt)
  try {
    return fs.lstatSync(floorPath).isFile()
  } catch (err) {
    if (err.code !== 'ENOENT') return false
  }
  if (!ensurePrivateSubdir(getEpochDir(dir))) return false
  try {
    const fd = fs.openSync(floorPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    try { fs.closeSync(fd) } catch { /* ignore */ }
    return true
  } catch (err) {
    if (err.code === 'EEXIST') {
      try {
        return fs.lstatSync(floorPath).isFile()
      } catch {
        return false
      }
    }
    recordDiskFullError(err)
    return false
  }
}

/**
 * Atomically records a verified contiguous range `[low..high]` of permanently abandoned
 * floor steps so subsequent bounded passes (including across fresh workers) skip them.
 * Prefers hardlinking an existing abandoned step file in `[low..high]` so skip markers
 * consume zero new inodes on hardlink-capable filesystems, falling back to `O_CREAT|O_EXCL`
 * only when hard links are unsupported or no regular step file exists in the range.
 *
 * @param {string} dir
 * @param {number} high
 * @param {number} low
 */
function ensureEpochStepSkipMarker (dir, high, low) {
  if (!Number.isSafeInteger(high) || !Number.isSafeInteger(low) || low > high) return false
  const epochDir = getEpochDir(dir)
  if (!ensurePrivateSubdir(epochDir)) return false
  const skipPath = path.join(epochDir, `${EPOCH_STEP_PREFIX}${high}.skip.${low}`)
  try {
    return fs.lstatSync(skipPath).isFile()
  } catch (err) {
    if (err.code !== 'ENOENT') return false
  }

  let fallbackToCreate = true
  for (let step = high; step >= low; step--) {
    const sourcePath = getEpochStepPath(dir, step)
    try {
      if (!fs.lstatSync(sourcePath).isFile()) continue
    } catch {
      continue
    }
    try {
      fs.linkSync(sourcePath, skipPath)
      return true
    } catch (err) {
      if (err.code === 'EEXIST') {
        try {
          return fs.lstatSync(skipPath).isFile()
        } catch {
          return false
        }
      }
      if (HARDLINK_UNSUPPORTED_CODES.has(err.code)) {
        break
      }
      recordDiskFullError(err)
      fallbackToCreate = false
      break
    }
  }
  if (!fallbackToCreate) return false

  try {
    const fd = fs.openSync(skipPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    try { fs.closeSync(fd) } catch { /* ignore */ }
    return true
  } catch (err) {
    if (err.code === 'EEXIST') {
      try {
        return fs.lstatSync(skipPath).isFile()
      } catch {
        return false
      }
    }
    recordDiskFullError(err)
    return false
  }
}

/**
 * Persists one or more contiguous verified-abandoned step ranges discovered during a bounded
 * floor scan, returning `true` only when at least one range marker was persisted on disk.
 *
 * @param {string} dir
 * @param {Array<{ high: number, low: number }>} runs
 */
function persistAbandonedSkipRuns (dir, runs) {
  let persisted = false
  for (const run of runs) {
    if (ensureEpochStepSkipMarker(dir, run.high, run.low)) {
      persisted = true
    }
  }
  return persisted
}

/**
 * Scans `dd-epoch/` entries for a create-only committed floor marker
 * `step.<step>.floor.<currFloor>.<prevFloor>.<rotatedAt>` (or legacy `.floor.<F>`).
 *
 * @param {string} dir
 * @param {number} step
 * @param {string[]} [entries]
 * @returns {
 *   { state: 'found', currFloor: number, prevFloor: number, rotatedAt: number } |
 *   { state: 'missing' | 'unreadable' }
 * }
 */
function readEpochStepFloorMarker (dir, step, entries) {
  const epochDir = getEpochDir(dir)
  const names = entries || readPrivateSubdirEntries(epochDir)
  if (!names) return { state: 'unreadable' }
  let best
  for (const name of names) {
    const marker = parseEpochStepFloorMarkerFilename(name, step)
    if (!marker) continue
    if (
      best &&
      (
        marker.currFloor < best.currFloor ||
        (
          marker.currFloor === best.currFloor &&
          !(marker.prevFloor < marker.currFloor && best.prevFloor === best.currFloor)
        )
      )
    ) {
      continue
    }
    try {
      if (fs.lstatSync(path.join(epochDir, name)).isFile()) {
        best = marker
      }
    } catch (err) {
      if (err.code !== 'ENOENT') return { state: 'unreadable' }
    }
  }
  return best
    ? { state: 'found', currFloor: best.currFloor, prevFloor: best.prevFloor, rotatedAt: best.rotatedAt }
    : { state: 'missing' }
}

/**
 * Checks whether an epoch floor step artifact (`dd-epoch/step.<S>` or `.decision`) exists.
 * Returns `undefined` on I/O error.
 *
 * @param {string} dir
 * @param {number} step
 * @returns {boolean | undefined}
 */
function hasEpochStepArtifact (dir, step) {
  for (const filePath of [getEpochStepPath(dir, step), getEpochStepDecisionPath(dir, step)]) {
    try {
      fs.lstatSync(filePath)
      return true
    } catch (err) {
      if (err.code !== 'ENOENT') return
    }
  }
  return false
}

/**
 * Parses and validates a floor step JSON payload, returning `pending: true` for two-phase
 * `O_EXCL` fallback steps that require an atomic decision file before taking effect.
 *
 * @param {string} raw
 * @param {number} [expectedStep]
 * @returns {{ step: number, currFloor: number, prevFloor: number, rotatedAt: number, pending: boolean } | undefined}
 */
function parseEpochStepRecord (raw, expectedStep) {
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const { step: parsedStep, currFloor, prevFloor, rotatedAt, pending } = parsed
    const validStep = expectedStep === undefined
      ? Number.isSafeInteger(parsedStep) && parsedStep > 0
      : parsedStep === expectedStep
    const isFloorSeal = (
      Number.isSafeInteger(currFloor) && currFloor >= 0 &&
      prevFloor === currFloor &&
      rotatedAt === 0
    )
    const isValidRotation = (
      Number.isSafeInteger(currFloor) && currFloor > 0 &&
      Number.isSafeInteger(prevFloor) && prevFloor >= 0 && prevFloor < currFloor &&
      Number.isSafeInteger(rotatedAt) && rotatedAt >= 0
    )
    if (validStep && (isFloorSeal || isValidRotation)) {
      return {
        step: parsedStep,
        currFloor,
        prevFloor,
        rotatedAt,
        pending: pending === true,
      }
    }
  } catch {
    // Empty or truncated JSON from an interrupted O_EXCL fallback write
  }
}

/**
 * Reads the committed directory-wide epoch checkpoint `dd-epoch/head`.
 *
 * @param {string} dir
 * @returns {
 *   { state: 'found', step: number, currFloor: number, prevFloor: number, rotatedAt: number } |
 *   { state: 'missing' | 'damaged' | 'unreadable' }
 * }
 */
function readEpochHead (dir) {
  const headPath = getEpochHeadPath(dir)
  let raw
  try {
    raw = fs.readFileSync(headPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'missing' }
    if (err.code === 'EISDIR') return { state: 'damaged' }
    return { state: 'unreadable' }
  }
  const record = parseEpochStepRecord(raw)
  if (!record || record.pending) {
    return { state: 'damaged' }
  }
  return {
    state: 'found',
    step: record.step,
    currFloor: record.currFloor,
    prevFloor: record.prevFloor,
    rotatedAt: record.rotatedAt,
  }
}

/**
 * Best-effort atomically advances the committed directory-wide epoch checkpoint `dd-epoch/head`
 * so ordinary lookups locate the active floor in O(1) and recovery can bridge historical gaps.
 *
 * @param {string} dir
 * @param {{ step: number, currFloor: number, prevFloor: number, rotatedAt: number }} floor
 */
function writeEpochHead (dir, floor) {
  if (floor.step <= 0) return
  const existing = readEpochHead(dir)
  if (existing.state === 'unreadable') return
  if (
    existing.state === 'found' &&
    (
      existing.step > floor.step ||
      (
        existing.step === floor.step &&
        (
          existing.currFloor > floor.currFloor ||
          (
            existing.currFloor === floor.currFloor &&
            !(floor.prevFloor < floor.currFloor && existing.prevFloor === existing.currFloor)
          )
        )
      )
    )
  ) {
    return
  }
  if (hasEpochStepArtifact(dir, floor.step + 1) !== false || !ensurePrivateSubdir(getEpochDir(dir))) return

  const headPath = getEpochHeadPath(dir)
  const tmpPath = `${headPath}.tmp.${process.pid}.${randomUUID()}`
  let tmpFd
  try {
    const payload = JSON.stringify({
      step: floor.step,
      currFloor: floor.currFloor,
      prevFloor: floor.prevFloor,
      rotatedAt: floor.rotatedAt,
    })
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    tmpFd = fs.openSync(tmpPath, 'r+')
    fs.fsyncSync(tmpFd)
    fs.closeSync(tmpFd)
    tmpFd = undefined
    if (hasEpochStepArtifact(dir, floor.step + 1) !== false) return
    renameAtomic(tmpPath, headPath)
  } catch (err) {
    recordDiskFullError(err)
    // Best-effort checkpoint; immutable step and floor-marker files remain authoritative.
  } finally {
    if (tmpFd !== undefined) {
      try { fs.closeSync(tmpFd) } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }
}

/**
 * Recovers a committed floor step's metadata from its create-only floor marker or matching
 * committed `dd-epoch/head` checkpoint when the numbered step payload is missing or damaged.
 *
 * @param {string} dir
 * @param {number} step
 * @param {string[] | undefined} entries
 * @param {{ state: string, step?: number, currFloor?: number, prevFloor?: number, rotatedAt?: number }} [head]
 * @returns {
 *   { state: 'recovered', step: number, currFloor: number, prevFloor: number, rotatedAt: number } |
 *   { state: 'missing' | 'unreadable' }
 * }
 */
function recoverCommittedStepMetadata (dir, step, entries, head) {
  const floorMarker = readEpochStepFloorMarker(dir, step, entries)
  if (floorMarker.state === 'unreadable') {
    return { state: 'unreadable' }
  }
  const matchingHead = head?.state === 'found' && head.step === step ? head : undefined
  if (floorMarker.state === 'found') {
    const useHeadGrace = (
      matchingHead !== undefined &&
      matchingHead.currFloor === floorMarker.currFloor &&
      floorMarker.prevFloor === floorMarker.currFloor &&
      matchingHead.prevFloor < matchingHead.currFloor
    )
    return {
      state: 'recovered',
      step,
      currFloor: floorMarker.currFloor,
      prevFloor: useHeadGrace ? matchingHead.prevFloor : floorMarker.prevFloor,
      rotatedAt: useHeadGrace ? matchingHead.rotatedAt : floorMarker.rotatedAt,
    }
  }
  if (matchingHead) {
    return {
      state: 'recovered',
      step,
      currFloor: matchingHead.currFloor,
      prevFloor: matchingHead.prevFloor,
      rotatedAt: matchingHead.rotatedAt,
    }
  }
  return { state: 'missing' }
}

/**
 * Inspects the mutually exclusive decision artifact for a fallback floor step.
 * Regular file = committed, directory = abandoned, missing = undecided.
 *
 * @param {string} decisionPath
 * @returns {'committed' | 'abandoned' | 'undecided' | 'unreadable'}
 */
function inspectEpochStepDecision (decisionPath) {
  try {
    const stats = fs.lstatSync(decisionPath)
    if (stats.isFile()) return 'committed'
    if (stats.isDirectory()) return 'abandoned'
    return 'unreadable'
  } catch (err) {
    if (err.code === 'ENOENT') return 'undecided'
    return 'unreadable'
  }
}

/**
 * Re-reads a committed fallback step file, falling back to the backup payload in
 * `decisionPath`, the payload-independent create-only floor marker, and the committed
 * checkpoint so a damaged or removed payload can never roll back a committed floor.
 *
 * @param {string} dir
 * @param {string} stepPath
 * @param {string} decisionPath
 * @param {number} step
 * @param {string[]} [entries]
 * @param {{ state: string, step?: number, currFloor?: number, prevFloor?: number, rotatedAt?: number }} [head]
 * @returns {
 *   { state: 'valid' | 'recovered', step: number, currFloor: number, prevFloor: number, rotatedAt: number } |
 *   { state: 'initializing' | 'abandoned' | 'unreadable' }
 * }
 */
function readCommittedPendingStep (dir, stepPath, decisionPath, step, entries, head) {
  let raw
  try {
    raw = fs.readFileSync(stepPath, 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') {
      return { state: 'unreadable' }
    }
  }
  if (raw !== undefined) {
    const record = parseEpochStepRecord(raw, step)
    if (record) {
      return {
        state: 'valid',
        step: record.step,
        currFloor: record.currFloor,
        prevFloor: record.prevFloor,
        rotatedAt: record.rotatedAt,
      }
    }
  }
  try {
    const decisionRaw = fs.readFileSync(decisionPath, 'utf8')
    const decisionRecord = parseEpochStepRecord(decisionRaw, step)
    if (decisionRecord && !decisionRecord.pending) {
      return {
        state: 'recovered',
        step: decisionRecord.step,
        currFloor: decisionRecord.currFloor,
        prevFloor: decisionRecord.prevFloor,
        rotatedAt: decisionRecord.rotatedAt,
      }
    }
  } catch {
    return { state: 'unreadable' }
  }
  const recovered = recoverCommittedStepMetadata(dir, step, entries, head)
  if (recovered.state === 'unreadable') {
    return { state: 'unreadable' }
  }
  if (recovered.state === 'recovered') {
    return recovered
  }
  if (raw === undefined) {
    return { state: 'unreadable' }
  }
  // Neither payload nor floor marker was ever persisted; no generation markers could have been
  // retired at this step's floor, so a stale empty commit can safely be treated as abandoned.
  try {
    const stats = fs.lstatSync(stepPath)
    if (!stats.isFile()) return { state: 'unreadable' }
    const now = Date.now()
    if (stats.mtimeMs <= now + MAX_CLOCK_SKEW_MS && now - stats.mtimeMs < TAKEOVER_LOCK_TIMEOUT_MS) {
      return { state: 'initializing' }
    }
    return { state: 'abandoned' }
  } catch {
    return { state: 'unreadable' }
  }
}

/**
 * Reads and strictly validates an exclusively committed floor step file, distinguishing a
 * valid or recovered committed step from a transiently unreadable file, an in-progress
 * `O_EXCL` fallback write (`initializing`), and an atomically abandoned fallback file (`abandoned`).
 *
 * Completion (creating `decisionPath` as a regular file via `O_CREAT|O_EXCL`) and abandonment
 * (creating `decisionPath` as a directory via `mkdirSync`) are mutually exclusive so a late
 * fallback writer can never complete a step after abandonment and cause a floor rollback.
 *
 * @param {string} dir
 * @param {number} step
 * @param {string[]} [entries]
 * @param {{ state: string, step?: number, currFloor?: number, prevFloor?: number, rotatedAt?: number }} [head]
 * @returns {
 *   { state: 'valid' | 'recovered', step: number, currFloor: number, prevFloor: number, rotatedAt: number } |
 *   { state: 'initializing' | 'abandoned' | 'unreadable' }
 * }
 */
function readEpochStepFile (dir, step, entries, head) {
  const stepPath = getEpochStepPath(dir, step)
  let raw
  let stepMissing = false
  try {
    raw = fs.readFileSync(stepPath, 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') {
      return { state: 'unreadable' }
    }
    stepMissing = true
  }

  const record = raw === undefined ? undefined : parseEpochStepRecord(raw, step)
  if (record && !record.pending) {
    return {
      state: 'valid',
      step: record.step,
      currFloor: record.currFloor,
      prevFloor: record.prevFloor,
      rotatedAt: record.rotatedAt,
    }
  }

  const decisionPath = getEpochStepDecisionPath(dir, step)
  const decision = inspectEpochStepDecision(decisionPath)
  if (decision === 'committed') {
    return record
      ? {
          state: 'valid',
          step: record.step,
          currFloor: record.currFloor,
          prevFloor: record.prevFloor,
          rotatedAt: record.rotatedAt,
        }
      : readCommittedPendingStep(dir, stepPath, decisionPath, step, entries, head)
  }
  if (decision === 'unreadable') {
    return { state: 'unreadable' }
  }

  // Before classifying a damaged or removed step as initializing or abandoned, check for its
  // create-only floor marker or matching committed checkpoint so a committed step never rolls back.
  if (!record) {
    const recovered = recoverCommittedStepMetadata(dir, step, entries, head)
    if (recovered.state === 'unreadable') {
      return { state: 'unreadable' }
    }
    if (recovered.state === 'recovered') {
      return recovered
    }
  }

  if (decision === 'abandoned') {
    return { state: 'abandoned' }
  }
  if (stepMissing) {
    return { state: 'unreadable' }
  }

  try {
    const stats = fs.lstatSync(stepPath)
    if (!stats.isFile()) {
      return { state: 'unreadable' }
    }
    const now = Date.now()
    if (stats.mtimeMs <= now + MAX_CLOCK_SKEW_MS && now - stats.mtimeMs < TAKEOVER_LOCK_TIMEOUT_MS) {
      return { state: 'initializing' }
    }
  } catch {
    return { state: 'unreadable' }
  }

  // Atomically claim abandonment by creating decisionPath as a directory so any late fallback
  // writer attempting O_CREAT|O_EXCL on decisionPath loses deterministically.
  try {
    fs.mkdirSync(decisionPath, 0o700)
    return { state: 'abandoned' }
  } catch (err) {
    if (err.code !== 'EEXIST') {
      recordDiskFullError(err)
      return { state: 'unreadable' }
    }
  }

  const resolvedDecision = inspectEpochStepDecision(decisionPath)
  if (resolvedDecision === 'abandoned') {
    return { state: 'abandoned' }
  }
  if (resolvedDecision === 'committed') {
    return readCommittedPendingStep(dir, stepPath, decisionPath, step, entries, head)
  }
  return { state: 'unreadable' }
}

/**
 * Reads the optional top-level emergency floor file (`dd-epoch-floor`) created when inode
 * exhaustion prevented creating `dd-epoch/` while retiring abandoned fetch locks. Returns
 * the highest valid monotonic floor record so concurrent appends can never roll back `currFloor`.
 *
 * @param {string} dir
 * @returns {{
 *   state: 'missing' | 'unreadable' | 'found',
 *   currFloor?: number,
 *   prevFloor?: number,
 *   rotatedAt?: number,
 * }}
 */
function readEmergencyFloor (dir) {
  const floorPath = getEmergencyFloorPath(dir)
  let raw
  try {
    const stats = fs.lstatSync(floorPath)
    if (!stats.isFile() || stats.size > MAX_EMERGENCY_FLOOR_BYTES * 2) {
      return { state: 'unreadable' }
    }
    raw = fs.readFileSync(floorPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'missing' }
    return { state: 'unreadable' }
  }

  let best
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const record = parseEpochStepRecord(trimmed)
    if (!record || record.pending) continue
    if (
      !best ||
      record.currFloor > best.currFloor ||
      (
        record.currFloor === best.currFloor &&
        (
          record.prevFloor < best.prevFloor ||
          (record.prevFloor === best.prevFloor && record.rotatedAt > best.rotatedAt)
        )
      )
    ) {
      best = record
    }
  }
  if (!best) return { state: 'unreadable' }
  return {
    state: 'found',
    currFloor: best.currFloor,
    prevFloor: best.prevFloor,
    rotatedAt: best.rotatedAt,
  }
}

/**
 * Merges any higher floor recorded in `dd-epoch-floor` into the resolved `dd-epoch/` floor,
 * failing closed if `dd-epoch-floor` is present but unreadable.
 *
 * @param {string} dir
 * @param {{
 *   step: number,
 *   nextStep: number,
 *   currFloor: number,
 *   prevFloor: number,
 *   rotatedAt: number,
 *   needsSeal?: boolean,
 * }} dirFloor
 * @returns {{
 *   step: number,
 *   nextStep: number,
 *   currFloor: number,
 *   prevFloor: number,
 *   rotatedAt: number,
 *   needsSeal?: boolean,
 *   fromEmergencyFloor?: boolean,
 * } | undefined}
 */
function mergeEmergencyFloor (dir, dirFloor) {
  const emergency = readEmergencyFloor(dir)
  if (emergency.state === 'unreadable') return
  if (emergency.state === 'found' && emergency.currFloor > dirFloor.currFloor) {
    return {
      ...dirFloor,
      currFloor: emergency.currFloor,
      prevFloor: emergency.prevFloor,
      rotatedAt: emergency.rotatedAt,
      fromEmergencyFloor: true,
    }
  }
  return dirFloor
}

/**
 * Reads the latest valid exclusively committed directory-wide monotonic epoch floor step from
 * the isolated `dd-epoch/` subdirectory so lookups never scan unrelated cache entries, remain
 * O(1) even in large cache directories, and recover across missing/stale checkpoints and step gaps.
 *
 * Each call inspects at most `MAX_ABANDONED_STEP_SCAN` unskipped abandoned steps and persists
 * verified contiguous abandoned ranges as `step.<high>.skip.<low>` markers so multi-pass
 * recovery retains progress across workers without unbounded synchronous scans.
 *
 * @param {string} dir
 * @returns {{
 *   step: number,
 *   nextStep: number,
 *   currFloor: number,
 *   prevFloor: number,
 *   rotatedAt: number,
 *   needsSeal?: boolean,
 *   fromEmergencyFloor?: boolean,
 * } | undefined}
 */
function readDirFloor (dir) {
  const epochDir = getEpochDir(dir)
  const entries = readPrivateSubdirEntries(epochDir)
  if (!entries) return

  const head = entries.length > 0 ? readEpochHead(dir) : { state: 'missing' }
  if (head.state === 'unreadable') return

  const stepSet = new Set()
  const skipRanges = []
  for (const name of entries) {
    const skipRange = parseEpochStepSkipFilename(name)
    if (skipRange) {
      try {
        if (fs.lstatSync(path.join(epochDir, name)).isFile()) {
          skipRanges.push(skipRange)
        }
      } catch {
        // Ignore concurrent removals or stat errors
      }
      continue
    }
    const step = parseEpochStepFilename(name)
    if (step !== undefined) {
      stepSet.add(step)
    }
  }
  if (head.state === 'found') {
    stepSet.add(head.step)
  }

  if (stepSet.size === 0) {
    return mergeEmergencyFloor(dir, { step: 0, nextStep: 1, currFloor: 0, prevFloor: 0, rotatedAt: 0 })
  }

  if (skipRanges.length > 1) {
    skipRanges.sort((a, b) => (b.high - a.high) || (a.low - b.low))
  }
  let skipIdx = 0
  const isStepSkipped = (step) => {
    while (skipIdx < skipRanges.length && skipRanges[skipIdx].low > step) {
      skipIdx++
    }
    for (let i = skipIdx; i < skipRanges.length && skipRanges[i].high >= step; i++) {
      if (skipRanges[i].low <= step) return true
    }
    return false
  }

  const candidateSteps = [...stepSet].sort((a, b) => b - a)
  const latestStep = candidateSteps[0]
  let abandonedCount = 0
  const verifiedRuns = []
  let runHigh
  let runLow
  const pushCurrentRun = () => {
    if (runHigh !== undefined) {
      verifiedRuns.push({ high: runHigh, low: runLow })
      runHigh = undefined
      runLow = undefined
    }
  }

  for (const step of candidateSteps) {
    if (isStepSkipped(step)) {
      pushCurrentRun()
      continue
    }
    if (abandonedCount >= MAX_ABANDONED_STEP_SCAN) {
      pushCurrentRun()
      if (persistAbandonedSkipRuns(dir, verifiedRuns)) {
        pendingAbandonedStepSeal = true
      }
      return
    }
    const entry = readEpochStepFile(dir, step, entries, head)
    if (entry.state === 'valid' || entry.state === 'recovered') {
      const floor = {
        step: entry.step,
        nextStep: latestStep + 1,
        currFloor: entry.currFloor,
        prevFloor: entry.prevFloor,
        rotatedAt: entry.rotatedAt,
        needsSeal: entry.state === 'recovered',
      }
      if (floor.currFloor > 0) {
        // Best-effort ensure the floor marker exists; never block reading an already valid
        // floor when marker allocation fails (e.g. ENOSPC or read-only directory).
        ensureEpochStepFloorMarker(dir, floor.step, floor.currFloor, floor.prevFloor, floor.rotatedAt)
      }
      const headNeedsUpdate = (
        head.state !== 'found' ||
        head.step !== floor.step ||
        head.currFloor !== floor.currFloor ||
        head.prevFloor !== floor.prevFloor ||
        head.rotatedAt !== floor.rotatedAt
      )
      if (headNeedsUpdate) {
        writeEpochHead(dir, floor)
      }
      const merged = mergeEmergencyFloor(dir, floor)
      if (!merged) return
      if (skipRanges.length > 0 && merged.nextStep > merged.step + 1) {
        return trySealResolvedFloor(dir, merged)
      }
      return merged
    }
    if (entry.state === 'abandoned') {
      if (runHigh === undefined) {
        runHigh = step
        runLow = step
      } else if (step === runLow - 1) {
        runLow = step
      } else {
        pushCurrentRun()
        runHigh = step
        runLow = step
      }
      abandonedCount++
      continue
    }
    return
  }

  if (abandonedCount >= MAX_ABANDONED_STEP_SCAN) {
    pushCurrentRun()
    persistAbandonedSkipRuns(dir, verifiedRuns)
  }

  const floor0 = mergeEmergencyFloor(dir, {
    step: 0,
    nextStep: latestStep + 1,
    currFloor: 0,
    prevFloor: 0,
    rotatedAt: 0,
  })
  if (!floor0) return
  if (skipRanges.length > 0 && floor0.nextStep > 1) {
    return trySealResolvedFloor(dir, floor0)
  }
  return floor0
}

/**
 * Commits a directory epoch floor rotation step exclusively via atomic hardlink creation
 * (falling back to a two-phase `O_CREAT|O_EXCL` payload + decision file), recording a
 * payload-independent create-only floor marker and committed checkpoint so concurrent
 * workers on NFS or local filesystems can never overwrite, fork, or roll back a floor.
 *
 * @param {string} dir
 * @param {number} step
 * @param {number} currFloor
 * @param {number} prevFloor
 * @param {number} rotatedAt
 * @returns {{ step: number, nextStep: number, currFloor: number, prevFloor: number, rotatedAt: number } | undefined}
 */
function commitDirFloorStep (dir, step, currFloor, prevFloor, rotatedAt) {
  if (!ensurePrivateSubdir(getEpochDir(dir))) return

  const stepPath = getEpochStepPath(dir, step)
  const payload = JSON.stringify({ step, currFloor, prevFloor, rotatedAt })
  const tmpPath = `${stepPath}.tmp.${process.pid}.${randomUUID()}`

  let tmpFd
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    tmpFd = fs.openSync(tmpPath, 'r+')
    fs.fsyncSync(tmpFd)
    fs.closeSync(tmpFd)
    tmpFd = undefined
    fs.linkSync(tmpPath, stepPath)
    if (currFloor > 0 && !ensureEpochStepFloorMarker(dir, step, currFloor, prevFloor, rotatedAt)) {
      return
    }
    const committed = { step, nextStep: step + 1, currFloor, prevFloor, rotatedAt }
    writeEpochHead(dir, committed)
    return committed
  } catch (err) {
    if (err.code === 'EEXIST') {
      const committed = readDirFloor(dir)
      if (
        !committed ||
        committed.step < step ||
        (
          committed.currFloor > 0 &&
          !committed.fromEmergencyFloor &&
          !ensureEpochStepFloorMarker(
            dir,
            committed.step,
            committed.currFloor,
            committed.prevFloor,
            committed.rotatedAt
          )
        )
      ) {
        return
      }
      return committed
    }
    if (!HARDLINK_UNSUPPORTED_CODES.has(err.code)) {
      recordDiskFullError(err)
      log.debug('%s epoch step cannot be created: %s', stepPath, err.message)
      return
    }
  } finally {
    if (tmpFd !== undefined) {
      try { fs.closeSync(tmpFd) } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }

  const pendingPayload = JSON.stringify({ step, currFloor, prevFloor, rotatedAt, pending: true })
  const decisionPath = getEpochStepDecisionPath(dir, step)
  const writeDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  let fd
  let decisionFd
  let stepClaimed = false
  let decisionCommitted = false
  try {
    fd = fs.openSync(stepPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    stepClaimed = true
    if (monotonicNowMs() >= writeDeadline) {
      return
    }
    writeAllSync(fd, pendingPayload)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (monotonicNowMs() >= writeDeadline) {
      return
    }
    decisionFd = fs.openSync(decisionPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    decisionCommitted = true
    writeAllSync(decisionFd, payload)
    fs.fsyncSync(decisionFd)
    fs.closeSync(decisionFd)
    decisionFd = undefined
    if (currFloor > 0 && !ensureEpochStepFloorMarker(dir, step, currFloor, prevFloor, rotatedAt)) {
      return
    }
    const committed = { step, nextStep: step + 1, currFloor, prevFloor, rotatedAt }
    writeEpochHead(dir, committed)
    if (monotonicNowMs() >= writeDeadline) {
      return
    }
    return committed
  } catch (err) {
    if (!stepClaimed && err.code === 'EEXIST') {
      const committed = readDirFloor(dir)
      if (
        !committed ||
        committed.step < step ||
        (
          committed.currFloor > 0 &&
          !committed.fromEmergencyFloor &&
          !ensureEpochStepFloorMarker(
            dir,
            committed.step,
            committed.currFloor,
            committed.prevFloor,
            committed.rotatedAt
          )
        )
      ) {
        return
      }
      return committed
    }
    recordDiskFullError(err)
    log.debug('%s epoch step cannot be created: %s', stepPath, err.message)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    if (decisionFd !== undefined) {
      try { fs.closeSync(decisionFd) } catch { /* ignore */ }
    }
    if (decisionCommitted) {
      if (currFloor > 0) {
        ensureEpochStepFloorMarker(dir, step, currFloor, prevFloor, rotatedAt)
      }
      writeEpochHead(dir, { step, currFloor, prevFloor, rotatedAt })
    }
  }
}

/**
 * Seals and prunes an unsealed abandoned tail as soon as a lookup resolves the active floor
 * through `.skip.` progress markers so subsequent cache hits do not keep enumerating the
 * accumulated abandoned history. Throttles retries after failure so unwritable directories
 * remain cheap while still returning the resolved floor.
 *
 * @param {string} dir
 * @param {{
 *   step: number,
 *   nextStep: number,
 *   currFloor: number,
 *   prevFloor: number,
 *   rotatedAt: number,
 *   needsSeal?: boolean,
 * }} floor
 * @returns {{
 *   step: number,
 *   nextStep: number,
 *   currFloor: number,
 *   prevFloor: number,
 *   rotatedAt: number,
 *   needsSeal?: boolean,
 * }}
 */
function trySealResolvedFloor (dir, floor) {
  if (isSealingAbandonedFloor || isPruning || floor.nextStep > Number.MAX_SAFE_INTEGER) {
    return floor
  }
  const nowMono = monotonicNowMs()
  if (
    lastFloorSealFailureMs !== undefined &&
    nowMono >= lastFloorSealFailureMs &&
    nowMono - lastFloorSealFailureMs < DISK_FULL_RECOVERY_INTERVAL_MS
  ) {
    return floor
  }
  isSealingAbandonedFloor = true
  try {
    const sealed = commitDirFloorStep(dir, floor.nextStep, floor.currFloor, floor.prevFloor, floor.rotatedAt)
    if (sealed) {
      pendingAbandonedStepSeal = false
      lastFloorSealFailureMs = undefined
      resolvedFloorSealCount++
      pruneOldEpochArtifacts(dir)
      return sealed
    }
    lastFloorSealFailureMs = nowMono
    pendingAbandonedStepSeal = true
    return floor
  } finally {
    isSealingAbandonedFloor = false
  }
}

const MAX_ABANDONED_SEAL_PASSES = 2

/**
 * Permanently shadows any confirmed abandoned or recovered damaged tail step by exclusively
 * committing the next step carrying forward the active committed floor. Runs at most
 * `MAX_ABANDONED_SEAL_PASSES` bounded scans (`MAX_ABANDONED_STEP_SCAN` steps each) so progress
 * is retained on disk via `.skip.` markers without ever performing an unbounded synchronous scan.
 *
 * @param {string} dir
 * @returns {'sealed' | 'clean' | 'incomplete'}
 */
function sealAbandonedEpochStep (dir) {
  let floor
  const prevSealing = isSealingAbandonedFloor
  isSealingAbandonedFloor = true
  try {
    for (let pass = 0; pass < MAX_ABANDONED_SEAL_PASSES; pass++) {
      pendingAbandonedStepSeal = false
      floor = readDirFloor(dir)
      if (floor || !pendingAbandonedStepSeal) {
        break
      }
    }
  } finally {
    isSealingAbandonedFloor = prevSealing
  }
  if (!floor) return 'incomplete'
  if (!floor.needsSeal && floor.nextStep <= floor.step + 1) {
    pendingAbandonedStepSeal = false
    return 'clean'
  }
  if (floor.nextStep > Number.MAX_SAFE_INTEGER) {
    return 'incomplete'
  }
  const sealed = Boolean(commitDirFloorStep(dir, floor.nextStep, floor.currFloor, floor.prevFloor, floor.rotatedAt))
  if (sealed) {
    pendingAbandonedStepSeal = false
    lastFloorSealFailureMs = undefined
    return 'sealed'
  }
  pendingAbandonedStepSeal = true
  return 'incomplete'
}

/**
 * Throttled maintenance recovery for directories whose unsealed abandoned tail exceeds
 * `MAX_ABANDONED_STEP_SCAN`.
 *
 * @param {string} dir
 */
function trySealAbandonedEpochSteps (dir) {
  if (isPruning) return false
  const nowMono = monotonicNowMs()
  if (
    lastAbandonedStepSealMs !== undefined &&
    nowMono >= lastAbandonedStepSealMs &&
    nowMono - lastAbandonedStepSealMs < DISK_FULL_RECOVERY_INTERVAL_MS
  ) {
    return false
  }
  lastAbandonedStepSealMs = nowMono
  const result = sealAbandonedEpochStep(dir)
  if (result === 'sealed') {
    pruneOldEpochArtifacts(dir)
    return true
  }
  return result === 'clean'
}

/**
 * Checks whether the previous directory floor is still within its post-rotation grace window.
 *
 * @param {{ currFloor: number, prevFloor: number, rotatedAt: number }} floor
 * @param {number} now
 */
function isPrevFloorActive (floor, now) {
  return (
    floor.prevFloor !== floor.currFloor &&
    now >= floor.rotatedAt - MAX_CLOCK_SKEW_MS &&
    now - floor.rotatedAt <= MAX_CACHE_FILE_AGE_MS
  )
}

/**
 * Lists all valid per-key generation markers in `dd-gen/<cacheKey>/` without scanning the
 * parent cache directory, returning `[]` when no markers exist or `undefined` on I/O error
 * or symlink/non-directory collision.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @returns {number[] | undefined}
 */
function readKeyEpochMarkers (dir, cacheKey) {
  if (!isValidCacheKeyName(cacheKey)) return
  const keyDir = getKeyEpochDir(dir, cacheKey)
  const names = readPrivateSubdirEntries(keyDir)
  if (!names) return
  if (names.length === 0) return []
  try {
    if (!fs.lstatSync(getEpochGenRootDir(dir)).isDirectory()) return
  } catch (err) {
    return err.code === 'ENOENT' ? [] : undefined
  }

  const gens = []
  for (const name of names) {
    const gen = parseKeyEpochMarkerName(name)
    if (gen === undefined) continue
    try {
      if (fs.lstatSync(path.join(keyDir, name)).isFile()) {
        gens.push(gen)
      }
    } catch (err) {
      if (err.code !== 'ENOENT') return
    }
  }
  return gens
}

/**
 * Atomically creates the per-key generation marker `dd-gen/<cacheKey>/<gen>`, retrying once
 * if a concurrent pruner removed an empty `dd-gen/<cacheKey>` directory before creation.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 */
function ensureKeyEpochMarker (dir, cacheKey, gen) {
  if (!isValidCacheKeyName(cacheKey)) return false
  const genRootDir = getEpochGenRootDir(dir)
  const keyDir = getKeyEpochDir(dir, cacheKey)
  const epochPath = getCacheEpochPath(dir, cacheKey, gen)
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!ensurePrivateSubdir(genRootDir) || !ensurePrivateSubdir(keyDir)) {
      return false
    }
    try {
      const fd = fs.openSync(epochPath, 'wx', 0o600)
      try { fs.closeSync(fd) } catch { /* ignore */ }
      return true
    } catch (err) {
      if (err.code === 'EEXIST') {
        try {
          return fs.lstatSync(epochPath).isFile()
        } catch {
          return false
        }
      }
      if (err.code === 'ENOENT' && attempt === 0) continue
      recordDiskFullError(err)
      return false
    }
  }
  return false
}

/**
 * Resolves the active monotonic epoch generation for `cacheKey` together with any still-active
 * previous directory floor fallback so in-flight keys survive floor rotation without misses
 * while all new acquisitions and writes migrate immediately to `currFloor`.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @returns {{ activeGen: number, fallbackGen?: number, currFloor: number } | undefined}
 */
function resolveKeyEpoch (dir, cacheKey) {
  const floor = readDirFloor(dir)
  if (!floor) return

  const keyGens = readKeyEpochMarkers(dir, cacheKey)
  if (!keyGens) return

  let currBandGen = floor.currFloor
  let hasCurrOrAboveMarker = false
  for (const gen of keyGens) {
    if (gen >= floor.currFloor) hasCurrOrAboveMarker = true
    if (gen > currBandGen) currBandGen = gen
  }
  if (hasCurrOrAboveMarker) {
    return { activeGen: currBandGen, currFloor: floor.currFloor }
  }

  if (isPrevFloorActive(floor, Date.now())) {
    let prevBandGen = floor.prevFloor
    for (const gen of keyGens) {
      if (gen > prevBandGen && gen < floor.currFloor) {
        prevBandGen = gen
      }
    }
    return {
      activeGen: floor.currFloor,
      fallbackGen: prevBandGen,
      currFloor: floor.currFloor,
    }
  }

  return { activeGen: floor.currFloor, currFloor: floor.currFloor }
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
  const epoch = resolveKeyEpoch(dir, cacheKey)
  if (!epoch || epoch.activeGen < expectedGen) return
  if (epoch.activeGen > expectedGen && epoch.fallbackGen !== expectedGen) {
    return epoch.activeGen
  }

  // Retiring a previous-floor fallback generation only needs a marker at `activeGen` so
  // `resolveKeyEpoch` stops exposing `fallbackGen` without invalidating a live lease on `activeGen`.
  const nextGen = epoch.fallbackGen === expectedGen ? epoch.activeGen : epoch.activeGen + 1
  if (nextGen > Number.MAX_SAFE_INTEGER || !ensureKeyEpochMarker(dir, cacheKey, nextGen)) return
  const updated = resolveKeyEpoch(dir, cacheKey)
  return updated && updated.activeGen >= nextGen && updated.fallbackGen !== expectedGen
    ? updated.activeGen
    : undefined
}

/**
 * @param {string} cacheKey
 */
function getCachePath (cacheKey) {
  const dir = ensureCacheDir() || getCacheDir()
  const epoch = resolveKeyEpoch(dir, cacheKey)
  return path.join(dir, getCacheFilename(cacheKey, epoch ? epoch.activeGen : 0))
}

/**
 * @param {string} cacheKey
 */
function getLockPath (cacheKey) {
  const dir = ensureCacheDir() || getCacheDir()
  const epoch = resolveKeyEpoch(dir, cacheKey)
  return path.join(dir, getLockFilename(cacheKey, epoch ? epoch.activeGen : 0))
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

const MAX_CACHE_TOMBSTONE_BYTES = 512

/**
 * Returns whether an existing cache file on disk is a reclamation tombstone (either a 0-byte
 * truncated file or a small prune-lock payload written before hardlink locking).
 *
 * @param {string} filePath
 * @param {fs.Stats} stats
 */
function isCacheTombstoneFile (filePath, stats) {
  if (!stats.isFile()) return false
  if (stats.size === 0) return true
  if (stats.size > MAX_CACHE_TOMBSTONE_BYTES) return false
  try {
    const lock = parseLockContent(fs.readFileSync(filePath, 'utf8'))
    return lock?.purpose === PRUNE_LOCK_PURPOSE
  } catch {
    return false
  }
}

/**
 * Returns whether the cache file for `(cacheKey, gen)` is a reclamation tombstone left by
 * disk-full recovery. Callers publishing to this key advance to the next generation so a
 * paused reclaimer can never race with or delete a fresh entry.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 */
function isCacheReclamationTombstone (dir, cacheKey, gen) {
  const cachePath = path.join(dir, getCacheFilename(cacheKey, gen))
  try {
    return isCacheTombstoneFile(cachePath, fs.lstatSync(cachePath))
  } catch {
    return false
  }
}

/**
 * Returns whether an already-open cache file descriptor points to a reclamation tombstone
 * (0-byte truncated file or small prune-lock payload), avoiding any path-vs-fd TOCTOU.
 *
 * @param {number} fd
 * @param {fs.Stats} stats
 */
function isCacheTombstoneFd (fd, stats) {
  if (!stats.isFile()) return false
  if (stats.size === 0) return true
  if (stats.size > MAX_CACHE_TOMBSTONE_BYTES) return false
  try {
    const buf = Buffer.allocUnsafe(stats.size)
    const bytesRead = fs.readSync(fd, buf, 0, stats.size, 0)
    const lock = parseLockContent(buf.toString('utf8', 0, bytesRead))
    return lock?.purpose === PRUNE_LOCK_PURPOSE
  } catch {
    return false
  }
}

/**
 * Truncates an expired cache file to 0 bytes in place (or claims an existing stale tombstone)
 * without allocating new inodes or data blocks. Works on both POSIX and Windows so full
 * volumes can reclaim data blocks and then acquire normal prune locks.
 *
 * @param {string} filePath
 * @returns {{ dev: number, ino: number, reclaimedBlocks: boolean } | undefined}
 */
function truncateExpiredCacheFile (filePath) {
  let fd
  try {
    const lstats = fs.lstatSync(filePath)
    const maxAgeMs = isCacheTombstoneFile(filePath, lstats) ? TAKEOVER_LOCK_TIMEOUT_MS : MAX_CACHE_FILE_AGE_MS
    if (!lstats.isFile() || Date.now() - lstats.mtimeMs <= maxAgeMs) {
      return
    }
    const flags = fs.constants.O_RDWR | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
    fd = fs.openSync(filePath, flags)
    const fstats = fs.fstatSync(fd)
    const fdMaxAgeMs = isCacheTombstoneFd(fd, fstats)
      ? TAKEOVER_LOCK_TIMEOUT_MS
      : MAX_CACHE_FILE_AGE_MS
    if (!fstats.isFile() || Date.now() - fstats.mtimeMs <= fdMaxAgeMs) {
      return
    }
    const reclaimedBlocks = fstats.size > 0
    if (reclaimedBlocks) {
      fs.ftruncateSync(fd, 0)
    }
    const nowSec = Date.now() / 1000
    try {
      fs.futimesSync(fd, nowSec, nowSec)
    } catch {
      // Best-effort mtime refresh so sibling reclaimers back off during the claim window
    }
    return { dev: fstats.dev, ino: fstats.ino, reclaimedBlocks }
  } catch {
    return
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Acquires the exclusive prune lock for `filePath` without allocating a new inode by writing
 * the prune-lock payload into the already-claimed 0-byte tombstone and atomically hardlinking
 * it to `lockPath`. Competing reclaimers and publishers fail with `EEXIST` on `lockPath`,
 * preventing concurrent reclamation from ever deleting a fresh cache entry.
 *
 * @param {string} dir
 * @param {string} filePath
 * @param {string} lockPath
 * @param {string} pruneToken
 * @param {{ dev: number, ino: number }} claimed
 */
function acquirePruneLockViaHardlink (dir, filePath, lockPath, pruneToken, claimed) {
  if (
    inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS).state !== 'missing' ||
    inspectTakeoverMarkers(dir, lockPath).state !== 'missing'
  ) {
    return false
  }
  const flags = fs.constants.O_RDWR | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  const payload = serializeLock(pruneToken, PRUNE_LOCK_PURPOSE)
  let fd
  try {
    fd = fs.openSync(filePath, flags)
    const fstats = fs.fstatSync(fd)
    if (
      !fstats.isFile() ||
      fstats.size !== 0 ||
      (process.platform !== 'win32' && (fstats.dev !== claimed.dev || fstats.ino !== claimed.ino))
    ) {
      return false
    }
    try {
      writeAllSync(fd, payload)
    } catch {
      try { fs.ftruncateSync(fd, 0) } catch { /* ignore */ }
      return false
    }
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }

  if (inspectOwnedLock(filePath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS).state !== 'owned') {
    return false
  }
  try {
    fs.linkSync(filePath, lockPath)
  } catch {
    return false
  }

  const ownership = inspectOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
  if (ownership.state !== 'owned' || ownership.nearExpiry) {
    return false
  }
  if (process.platform !== 'win32') {
    try {
      const lockStats = fs.lstatSync(lockPath)
      if (!lockStats.isFile() || lockStats.dev !== claimed.dev || lockStats.ino !== claimed.ino) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

/**
 * Removes an expired `.json` cache file while holding its corresponding lock so pruning
 * cannot delete a fresh entry written by a concurrent worker.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} filePath
 * @param {{ isRecovery?: boolean, onSpaceReclaimed?: () => void }} [options]
 */
function pruneExpiredCacheFile (dir, name, filePath, { isRecovery = false, onSpaceReclaimed } = {}) {
  const parsed = parseCacheFilename(name)
  if (!parsed) return false

  const { key, gen } = parsed
  const lockPath = path.join(dir, getLockFilename(key, gen))
  const pruneToken = randomUUID()
  const pruneDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  let lockErrorCode
  const recordLockError = err => {
    lockErrorCode = err.code
  }
  let claimed
  let isHardlinkLock = false
  let acquired = acquireLockFile(lockPath, pruneToken, PRUNE_LOCK_PURPOSE, CACHE_LOCK_TIMEOUT_MS, recordLockError)
  if ((acquired === undefined && DISK_FULL_CODES.has(lockErrorCode)) || (acquired === false && isRecovery)) {
    const { state: lockState } = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
    if (lockState !== 'missing' && lockState !== 'stale') {
      return false
    }
    if (lockState === 'missing' && acquired === false) {
      return false
    }
    claimed = truncateExpiredCacheFile(filePath)
    if (!claimed) {
      return false
    }
    if (lockState === 'stale') {
      if (claimed.reclaimedBlocks && onSpaceReclaimed) {
        onSpaceReclaimed()
      }
      return false
    }
    if (claimed.reclaimedBlocks) {
      lockErrorCode = undefined
      acquired = acquireLockFile(lockPath, pruneToken, PRUNE_LOCK_PURPOSE, CACHE_LOCK_TIMEOUT_MS, recordLockError)
    }
    if (acquired === undefined && isRecovery && DISK_FULL_CODES.has(lockErrorCode)) {
      if (acquirePruneLockViaHardlink(dir, filePath, lockPath, pruneToken, claimed)) {
        acquired = true
        isHardlinkLock = true
      } else {
        // On non-hardlink filesystems, retired generations strictly below activeGen can still
        // be unlinked directly because no publisher can ever write to that generation again.
        const epoch = resolveKeyEpoch(dir, key)
        if (
          epoch &&
          gen < epoch.activeGen &&
          gen !== epoch.fallbackGen &&
          inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS).state === 'missing' &&
          inspectTakeoverMarkers(dir, lockPath).state === 'missing'
        ) {
          try {
            const stats = fs.lstatSync(filePath)
            if (stats.isFile() && isCacheTombstoneFile(filePath, stats)) {
              fs.unlinkSync(filePath)
              return true
            }
          } catch {
            // Fall through
          }
        }
      }
    }
    if (claimed.reclaimedBlocks && onSpaceReclaimed) {
      onSpaceReclaimed()
    }
  }
  if (acquired !== true) return false

  let removed = false
  try {
    const stats = fs.lstatSync(filePath)
    const sameClaimedInode = (
      claimed !== undefined &&
      (process.platform === 'win32' || (stats.dev === claimed.dev && stats.ino === claimed.ino))
    )
    const isClaimedTarget = isHardlinkLock
      ? (sameClaimedInode && inspectOwnedLock(filePath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS).state === 'owned')
      : (sameClaimedInode && stats.size === 0)
    const maxAgeMs = isCacheTombstoneFile(filePath, stats) ? TAKEOVER_LOCK_TIMEOUT_MS : MAX_CACHE_FILE_AGE_MS
    if (!stats.isFile() || (!isClaimedTarget && Date.now() - stats.mtimeMs <= maxAgeMs)) {
      return false
    }
    const ownership = inspectOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (ownership.state !== 'owned' || ownership.nearExpiry || monotonicNowMs() >= pruneDeadline) {
      return false
    }
    fs.unlinkSync(filePath)
    removed = true
  } catch {
    // Ignore concurrent removals or stat errors
  } finally {
    releaseOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
  }
  return removed
}

/**
 * Rewrites the already-verified shared lock inode in place without following symlinks and
 * flushes the new contents before the inode is linked to a floor artifact.
 *
 * @param {string} filePath
 * @param {fs.Stats} origStats
 * @param {string} payload
 */
function writeOwnedLockInode (filePath, origStats, payload) {
  const openFlags = fs.constants.O_RDWR | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  let fd
  try {
    fd = fs.openSync(filePath, openFlags)
    const fstats = fs.fstatSync(fd)
    if (
      !fstats.isFile() ||
      (process.platform !== 'win32' && (fstats.dev !== origStats.dev || fstats.ino !== origStats.ino))
    ) {
      return false
    }
    writeAllSync(fd, payload)
    fs.ftruncateSync(fd, Buffer.byteLength(payload, 'utf8'))
    fs.fsyncSync(fd)
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Retires `expectedGen` under inode exhaustion by advancing the directory-wide monotonic floor
 * without allocating any new inodes: hardlinks the already-owned abandoned lock inode to the
 * next immutable `dd-epoch/step.<n>` (and its create-only floor marker) when `dd-epoch/` exists,
 * or to the top-level `dd-epoch-floor` fallback when `dd-epoch/` itself cannot be created.
 *
 * @param {string} dir
 * @param {string} lockPath
 * @param {string} takeoverPath
 * @param {fs.Stats} origStats
 * @param {string} cacheKey
 * @param {number} expectedGen
 * @param {string} reclaimToken
 * @param {number} reclaimDeadline
 */
function retireGenerationViaFloorHardlink (
  dir,
  lockPath,
  takeoverPath,
  origStats,
  cacheKey,
  expectedGen,
  reclaimToken,
  reclaimDeadline
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ownership = inspectOwnedLock(lockPath, reclaimToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (ownership.state !== 'owned' || ownership.nearExpiry || monotonicNowMs() >= reclaimDeadline) {
      return false
    }
    const epoch = resolveKeyEpoch(dir, cacheKey)
    if (!epoch) return false
    if (epoch.activeGen > expectedGen) return true

    const floor = readDirFloor(dir)
    if (!floor) return false
    if (floor.currFloor > expectedGen) {
      const refreshed = resolveKeyEpoch(dir, cacheKey)
      return Boolean(refreshed && refreshed.activeGen > expectedGen)
    }

    const newCurrFloor = Math.max(floor.currFloor, expectedGen) + 1
    if (newCurrFloor > Number.MAX_SAFE_INTEGER) return false
    const newPrevFloor = floor.currFloor
    const newRotatedAt = Date.now()

    if (ensurePrivateSubdir(getEpochDir(dir))) {
      const step = floor.nextStep
      if (step > Number.MAX_SAFE_INTEGER) return false
      const payload = JSON.stringify({
        token: reclaimToken,
        purpose: PRUNE_LOCK_PURPOSE,
        pid: process.pid,
        host: HOST_ID,
        bootId: BOOT_ID,
        ns: PID_NS_ID,
        timestamp: newRotatedAt,
        step,
        currFloor: newCurrFloor,
        prevFloor: newPrevFloor,
        rotatedAt: newRotatedAt,
      })
      if (!writeOwnedLockInode(takeoverPath, origStats, payload)) return false
      const preLinkOwnership = inspectOwnedLock(lockPath, reclaimToken, TAKEOVER_LOCK_TIMEOUT_MS)
      if (preLinkOwnership.state !== 'owned' || preLinkOwnership.nearExpiry || monotonicNowMs() >= reclaimDeadline) {
        return false
      }
      const stepPath = getEpochStepPath(dir, step)
      try {
        fs.linkSync(takeoverPath, stepPath)
      } catch (err) {
        if (err.code === 'EEXIST') continue
        return false
      }
      // Once linked to stepPath, this inode is an immutable committed epoch step; never rewrite it.
      try {
        fs.linkSync(takeoverPath, getEpochStepFloorPath(dir, step, newCurrFloor, newPrevFloor, newRotatedAt))
      } catch {
        // Best-effort zero-inode floor marker
      }
      writeEpochHead(dir, {
        step,
        nextStep: step + 1,
        currFloor: newCurrFloor,
        prevFloor: newPrevFloor,
        rotatedAt: newRotatedAt,
      })
      const updated = resolveKeyEpoch(dir, cacheKey)
      return Boolean(updated && updated.activeGen > expectedGen)
    }

    const emergencyFloorPath = getEmergencyFloorPath(dir)
    const emergency = readEmergencyFloor(dir)
    if (emergency.state === 'unreadable') return false
    if (emergency.state === 'missing') {
      const payload = `${JSON.stringify({
        token: reclaimToken,
        purpose: PRUNE_LOCK_PURPOSE,
        pid: process.pid,
        host: HOST_ID,
        bootId: BOOT_ID,
        ns: PID_NS_ID,
        timestamp: newRotatedAt,
        step: 1,
        currFloor: newCurrFloor,
        prevFloor: newPrevFloor,
        rotatedAt: newRotatedAt,
      })}\n`
      if (!writeOwnedLockInode(takeoverPath, origStats, payload)) return false
      const preLinkOwnership = inspectOwnedLock(lockPath, reclaimToken, TAKEOVER_LOCK_TIMEOUT_MS)
      if (preLinkOwnership.state !== 'owned' || preLinkOwnership.nearExpiry || monotonicNowMs() >= reclaimDeadline) {
        return false
      }
      try {
        fs.linkSync(takeoverPath, emergencyFloorPath)
      } catch (err) {
        if (err.code === 'EEXIST') continue
        return false
      }
      const updated = resolveKeyEpoch(dir, cacheKey)
      return Boolean(updated && updated.activeGen > expectedGen)
    }

    const appendLine = `\n${JSON.stringify({
      step: 1,
      currFloor: newCurrFloor,
      prevFloor: newPrevFloor,
      rotatedAt: newRotatedAt,
    })}\n`
    const openFlags = (
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
    )
    let fd
    try {
      const stats = fs.lstatSync(emergencyFloorPath)
      if (!stats.isFile() || stats.size + Buffer.byteLength(appendLine, 'utf8') > MAX_EMERGENCY_FLOOR_BYTES) {
        return false
      }
      fd = fs.openSync(emergencyFloorPath, openFlags)
      const fstats = fs.fstatSync(fd)
      if (!fstats.isFile() || monotonicNowMs() >= reclaimDeadline) {
        return false
      }
      writeAllSync(fd, appendLine)
      fs.fsyncSync(fd)
    } catch {
      return false
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
    }
    const updated = resolveKeyEpoch(dir, cacheKey)
    return Boolean(updated && updated.activeGen > expectedGen)
  }
  return false
}

/**
 * Exclusively reclaims an abandoned fetch lock under inode exhaustion without allocating any
 * new inodes by atomically hardlinking `lockPath` to the next generation-numbered takeover
 * marker, verifying the linked inode still matches the exact abandoned fetch lock, overwriting
 * the shared inode with an owned prune-lock payload, retiring `parsed.gen` via the directory
 * floor if still active, and unlinking `lockPath` then the marker.
 *
 * @param {string} dir
 * @param {string} lockPath
 * @param {{ key: string, gen: number }} parsed
 * @param {string} expectedStaleId
 */
function reclaimAbandonedLockViaHardlink (dir, lockPath, parsed, expectedStaleId) {
  let origStats
  try {
    origStats = fs.lstatSync(lockPath)
    if (!origStats.isFile()) return false
  } catch {
    return false
  }

  const prefix = `${path.basename(lockPath)}.takeover.${expectedStaleId}.`
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return false
  }

  let highestStaleGen = -1
  const staleMarkerPaths = []
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    const genStr = name.slice(prefix.length)
    if (!/^(?:0|[1-9]\d*)$/.test(genStr)) continue
    const gen = Number(genStr)
    if (!Number.isSafeInteger(gen)) continue

    const markerPath = path.join(dir, name)
    const { state } = inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS)
    if (state === 'active' || state === 'unreadable') {
      return false
    }
    if (state === 'stale') {
      if (gen > highestStaleGen) highestStaleGen = gen
      staleMarkerPaths.push({ gen, markerPath })
    }
  }

  const nextGen = highestStaleGen + 1
  if (nextGen > Number.MAX_SAFE_INTEGER) return false

  const takeoverPath = getTakeoverMarkerPath(lockPath, expectedStaleId, nextGen)
  try {
    fs.linkSync(lockPath, takeoverPath)
  } catch {
    return false
  }

  const cleanupTakeoverLink = () => {
    try { fs.unlinkSync(takeoverPath) } catch { /* ignore */ }
  }

  // Verify the hardlink points to the exact abandoned fetch lock we inspected (never a live
  // replacement lock created if we paused before linkSync) and no fresh cache hit appeared.
  let linkedStats
  try {
    linkedStats = fs.lstatSync(takeoverPath)
  } catch {
    cleanupTakeoverLink()
    return false
  }
  const linkedLock = inspectLockFile(takeoverPath, CACHE_LOCK_TIMEOUT_MS)
  if (
    !linkedStats.isFile() ||
    (process.platform !== 'win32' && (linkedStats.dev !== origStats.dev || linkedStats.ino !== origStats.ino)) ||
    linkedLock.state !== 'stale' ||
    linkedLock.staleId !== expectedStaleId ||
    linkedLock.purpose !== undefined ||
    readCacheFile(dir, parsed.key, parsed.gen, CACHE_TTL_MS).state === 'hit' ||
    !resolveKeyEpoch(dir, parsed.key)
  ) {
    cleanupTakeoverLink()
    return false
  }

  const reclaimToken = randomUUID()
  const reclaimPayload = serializeLock(reclaimToken, PRUNE_LOCK_PURPOSE)
  const reclaimDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  if (!writeOwnedLockInode(takeoverPath, origStats, reclaimPayload)) {
    cleanupTakeoverLink()
    return false
  }

  let removed = false
  try {
    const epoch = resolveKeyEpoch(dir, parsed.key)
    if (!epoch) return false
    if (
      epoch.activeGen <= parsed.gen &&
      !retireGenerationViaFloorHardlink(
        dir,
        lockPath,
        takeoverPath,
        origStats,
        parsed.key,
        parsed.gen,
        reclaimToken,
        reclaimDeadline
      )
    ) {
      return false
    }
    const postEpoch = resolveKeyEpoch(dir, parsed.key)
    const ownership = inspectOwnedLock(lockPath, reclaimToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (
      postEpoch &&
      postEpoch.activeGen > parsed.gen &&
      ownership.state === 'owned' &&
      !ownership.nearExpiry &&
      monotonicNowMs() < reclaimDeadline
    ) {
      fs.unlinkSync(lockPath)
      removed = true
    }
  } catch {
    // Ignore concurrent removals or stat errors
  } finally {
    releaseOwnedLock(takeoverPath, reclaimToken, TAKEOVER_LOCK_TIMEOUT_MS)
    if (removed) {
      for (const { gen, markerPath } of staleMarkerPaths) {
        if (gen < nextGen && inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS).state === 'stale') {
          try { fs.unlinkSync(markerPath) } catch { /* ignore */ }
        }
      }
    }
  }
  return removed
}

/**
 * Removes a long-stale `.lock` file behind the serialized takeover protocol so pruning
 * cannot unlink a live replacement lock acquired by a concurrent worker, while preserving
 * valid cache entries published by a worker that exited before releasing its lock.
 *
 * @param {string} lockPath
 * @param {{ isRecovery?: boolean, allowRecentStale?: boolean }} [options]
 */
function pruneStaleLockFile (lockPath, { isRecovery = false, allowRecentStale = false } = {}) {
  const parsed = parseLockFilename(path.basename(lockPath))
  if (!parsed) return false

  const inspected = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
  if (inspected.state !== 'stale' || !inspected.staleId) return false

  const dir = path.dirname(lockPath)
  const initialEpoch = resolveKeyEpoch(dir, parsed.key)
  if (!initialEpoch && !isRecovery) return false
  if (
    (!initialEpoch || initialEpoch.activeGen === parsed.gen || initialEpoch.fallbackGen === parsed.gen) &&
    readCacheFile(dir, parsed.key, parsed.gen, CACHE_TTL_MS).state === 'hit'
  ) {
    return false
  }

  let takeoverErrorCode
  const recordTakeoverError = err => {
    takeoverErrorCode = err.code
  }

  if (initialEpoch) {
    const takeoverResult = withTakeoverLock(lockPath, inspected.staleId, (takeoverDeadline, markRemoved) => {
      const current = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
      if (
        current.state !== 'stale' ||
        current.staleId !== inspected.staleId ||
        monotonicNowMs() >= takeoverDeadline
      ) {
        return false
      }
      if (!allowRecentStale) {
        try {
          const stats = fs.lstatSync(lockPath)
          if (!stats.isFile() || Date.now() - stats.mtimeMs <= CACHE_LOCK_TIMEOUT_MS * 2) {
            return false
          }
        } catch {
          return false
        }
      }
      const epoch = resolveKeyEpoch(dir, parsed.key)
      if (!epoch) return false
      if (epoch.activeGen === parsed.gen || epoch.fallbackGen === parsed.gen) {
        // A worker can publish a fresh response and exit before releasing its lock.
        if (
          readCacheFile(dir, parsed.key, parsed.gen, CACHE_TTL_MS).state === 'hit' ||
          monotonicNowMs() >= takeoverDeadline
        ) {
          return false
        }
        if (epoch.activeGen === parsed.gen || !isRecovery) {
          const diskFullBeforeAdvance = diskFullErrorCount
          if (advanceCacheGen(dir, parsed.key, parsed.gen) === undefined) {
            return diskFullErrorCount > diskFullBeforeAdvance ? 'disk-full' : false
          }
        }
      }
      if (monotonicNowMs() >= takeoverDeadline) {
        return false
      }
      try {
        fs.unlinkSync(lockPath)
        markRemoved()
        return true
      } catch {
        // Ignore concurrent removals or stat errors
        return false
      }
    }, recordTakeoverError)

    if (takeoverResult === true) return true
    if (
      !isRecovery ||
      takeoverResult === 'contended' ||
      takeoverResult === false ||
      (takeoverResult === 'bypass' && !DISK_FULL_CODES.has(takeoverErrorCode))
    ) {
      return false
    }
  }

  // Disk-full / inode-exhaustion recovery fallback:
  // 1. Retired generation locks strictly below activeGen can never be acquired again.
  if (
    initialEpoch &&
    parsed.gen < initialEpoch.activeGen &&
    parsed.gen !== initialEpoch.fallbackGen
  ) {
    try {
      const stats = fs.lstatSync(lockPath)
      if (stats.isFile()) {
        fs.unlinkSync(lockPath)
        return true
      }
    } catch {
      return false
    }
  }

  // 2. Active-generation abandoned fetch locks: reclaim exclusively via zero-inode hardlink
  //    takeover and retire the generation via the directory floor before unlinking.
  if (!initialEpoch || inspected.purpose !== undefined) {
    return false
  }
  return reclaimAbandonedLockViaHardlink(dir, lockPath, parsed, inspected.staleId)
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
    return false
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
        return false
      }
    }
  }

  try {
    const stats = fs.lstatSync(filePath)
    if (stats.isFile() && Date.now() - stats.mtimeMs > CACHE_LOCK_TIMEOUT_MS * 2) {
      fs.unlinkSync(filePath)
      return true
    }
  } catch {
    // Ignore concurrent removals or stat errors
  }
  return false
}

/**
 * Retires obsolete per-key markers in `dd-gen/<key>/` once all cache, lock, takeover, and temp
 * files for that key have been removed and the marker has aged past `MAX_CACHE_FILE_AGE_MS`.
 * Commits an exclusive `dd-epoch/step.<S>` floor rotation before deleting markers at or above
 * the current floor so no key can ever reuse a retired generation.
 *
 * @param {string} dir
 * @param {string[]} entries
 * @param {Set<string>} removedNames
 * @param {number} now
 */
function retireObsoleteEpochMarkers (dir, entries, removedNames, now) {
  const keyDirNames = readPrivateSubdirEntries(getEpochGenRootDir(dir))
  if (!keyDirNames || keyDirNames.length === 0) {
    return 'noop'
  }

  const floor = readDirFloor(dir)
  if (!floor) return 'noop'
  let maxDirGen = floor.currFloor

  const allActiveKeys = new Set()
  const subFloorActiveKeys = new Set()
  const markersByKey = new Map()
  let hasActiveSubFloorLock = false

  for (const name of entries) {
    if (
      !name.startsWith('dd-') ||
      name === EPOCH_DIRNAME ||
      name === EPOCH_GEN_DIRNAME ||
      name === EPOCH_EMERGENCY_FLOOR_FILENAME ||
      removedNames.has(name)
    ) {
      continue
    }
    const parsed = parseCacheEntryName(name)
    if (!parsed) continue
    if (parsed.gen > maxDirGen) maxDirGen = parsed.gen
    allActiveKeys.add(parsed.key)
    if (parsed.gen < floor.currFloor) {
      subFloorActiveKeys.add(parsed.key)
      if (name.endsWith('.lock')) {
        hasActiveSubFloorLock = true
      }
    }
  }

  const prevGraceClosed = floor.rotatedAt === 0 || now - floor.rotatedAt > MAX_CACHE_FILE_AGE_MS + MAX_CLOCK_SKEW_MS
  const canBumpFloor = prevGraceClosed && !hasActiveSubFloorLock
  const candidateKeys = keyDirNames.filter(
    key => (
      isValidCacheKeyName(key) &&
      !(allActiveKeys.has(key) && (floor.currFloor === 0 || subFloorActiveKeys.has(key) || !prevGraceClosed))
    )
  )
  if (candidateKeys.length === 0) return 'noop'

  const limit = Math.min(candidateKeys.length, MAX_PRUNE_ENTRIES)
  let start = 0
  if (candidateKeys.length > limit) {
    start = markerPruneCursor === undefined
      ? Math.floor(Math.random() * candidateKeys.length)
      : markerPruneCursor % candidateKeys.length
    markerPruneCursor = (start + limit) % candidateKeys.length
  }

  for (let i = 0; i < limit; i++) {
    const key = candidateKeys[(start + i) % candidateKeys.length]
    const keyDir = getKeyEpochDir(dir, key)
    const markerNames = readPrivateSubdirEntries(keyDir)
    if (!markerNames) {
      try {
        if (fs.lstatSync(keyDir).isFile()) continue
      } catch {
        // Keep fail-closed guard when the path cannot be inspected.
      }
      return 'noop'
    }
    if (markerNames.length === 0) {
      try { fs.rmdirSync(keyDir) } catch { /* ignore */ }
      continue
    }
    const list = []
    for (const markerName of markerNames) {
      const gen = parseKeyEpochMarkerName(markerName)
      if (gen === undefined) continue
      if (gen > maxDirGen) maxDirGen = gen
      list.push({ gen, filePath: path.join(keyDir, markerName) })
    }
    if (list.length > 0) {
      markersByKey.set(key, list)
    }
  }

  if (markersByKey.size === 0) return 'noop'

  const immediate = []
  const needsBump = []

  for (const [key, markers] of markersByKey) {
    if (immediate.length + needsBump.length >= MAX_PRUNE_ENTRIES) break
    markers.sort((a, b) => a.gen - b.gen)

    const subFloorMarkers = []
    const currOrAboveMarkers = []
    for (const marker of markers) {
      if (marker.gen < floor.currFloor) subFloorMarkers.push(marker)
      else currOrAboveMarkers.push(marker)
    }

    if (currOrAboveMarkers.length > 0) {
      if (canBumpFloor && !allActiveKeys.has(key)) {
        const highest = currOrAboveMarkers.at(-1)
        try {
          const stats = fs.lstatSync(highest.filePath)
          if (stats.isFile() && now - stats.mtimeMs > MAX_CACHE_FILE_AGE_MS) {
            needsBump.push({ key, markers, maxGen: highest.gen })
          }
        } catch {
          // Ignore concurrent removals or stat errors
        }
      }
      continue
    }

    if (subFloorMarkers.length > 0 && !subFloorActiveKeys.has(key)) {
      const highestSub = subFloorMarkers.at(-1)
      let eligible = prevGraceClosed
      if (!eligible && !allActiveKeys.has(key)) {
        try {
          const stats = fs.lstatSync(highestSub.filePath)
          eligible = stats.isFile() && now - stats.mtimeMs > MAX_CACHE_FILE_AGE_MS
        } catch {
          eligible = false
        }
      }
      if (eligible) {
        immediate.push({ key, markers: subFloorMarkers, maxGen: highestSub.gen })
      }
    }
  }

  const unlinkObsoleteMarkers = ({ key, markers, maxGen }, effectiveCurrFloor) => {
    const lockPath = path.join(dir, getLockFilename(key, maxGen))
    const pruneToken = randomUUID()
    const pruneDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
    const acquired = acquireLockFile(lockPath, pruneToken, PRUNE_LOCK_PURPOSE)
    if (acquired !== true) return
    try {
      const cachePath = path.join(dir, getCacheFilename(key, maxGen))
      try {
        fs.lstatSync(cachePath)
        return
      } catch (err) {
        if (err.code !== 'ENOENT') return
      }
      const liveGens = readKeyEpochMarkers(dir, key)
      if (!liveGens || liveGens.some(gen => gen > maxGen)) return
      const ownership = inspectOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
      if (ownership.state !== 'owned' || ownership.nearExpiry || monotonicNowMs() >= pruneDeadline) {
        return
      }
      // Remove markers in ascending generation order so a partial crash never exposes an older epoch.
      for (const marker of markers) {
        if (marker.gen >= effectiveCurrFloor) break
        try {
          fs.unlinkSync(marker.filePath)
        } catch (err) {
          if (err.code !== 'ENOENT') return
        }
      }
      try { fs.rmdirSync(getKeyEpochDir(dir, key)) } catch { /* ignore */ }
    } catch {
      // Ignore concurrent removals or stat errors
    } finally {
      releaseOwnedLock(lockPath, pruneToken, TAKEOVER_LOCK_TIMEOUT_MS)
    }
  }

  if (
    immediate.length > 0 &&
    (
      floor.currFloor <= 0 ||
      floor.fromEmergencyFloor ||
      ensureEpochStepFloorMarker(dir, floor.step, floor.currFloor, floor.prevFloor, floor.rotatedAt)
    )
  ) {
    for (const entry of immediate) {
      unlinkObsoleteMarkers(entry, floor.currFloor)
    }
  }

  if (
    needsBump.length === 0 ||
    !canBumpFloor ||
    floor.nextStep > Number.MAX_SAFE_INTEGER ||
    maxDirGen >= Number.MAX_SAFE_INTEGER
  ) {
    return 'noop'
  }

  const newCurrFloor = maxDirGen + 1
  const committed = commitDirFloorStep(dir, floor.nextStep, newCurrFloor, floor.currFloor, now)
  if (!committed) return 'failed'

  for (const entry of needsBump) {
    if (entry.maxGen < committed.currFloor) {
      unlinkObsoleteMarkers(entry, committed.currFloor)
    }
  }
  return 'committed'
}

/**
 * Unlinks expired orphaned temp files inside `dd-epoch/` without allocating disk space.
 *
 * @param {string} dir
 * @param {number} now
 */
function pruneOldEpochTmpFiles (dir, now) {
  const epochDir = getEpochDir(dir)
  const entries = readPrivateSubdirEntries(epochDir)
  if (!entries || entries.length === 0) return false

  let reclaimed = false
  for (const name of entries) {
    if (!name.includes('.tmp.')) continue
    const filePath = path.join(epochDir, name)
    try {
      const stats = fs.lstatSync(filePath)
      if (stats.isFile() && now - stats.mtimeMs > MAX_TMP_FILE_AGE_MS) {
        fs.unlinkSync(filePath)
        reclaimed = true
      }
    } catch {
      // Ignore concurrent removals or stat errors
    }
  }
  return reclaimed
}

/**
 * Keeps `dd-epoch/` strictly bounded on long-lived shared runners by removing historical
 * step artifacts strictly older than the latest retained committed floor window once the
 * active step is valid and backed by its create-only floor marker.
 *
 * @param {string} dir
 */
function pruneOldEpochArtifacts (dir) {
  const epochDir = getEpochDir(dir)
  const entries = readPrivateSubdirEntries(epochDir)
  if (!entries || entries.length === 0) return false

  let minStep = Infinity
  let maxStep = 0
  let hasSkipMarker = false
  for (const name of entries) {
    if (parseEpochStepSkipFilename(name)) {
      hasSkipMarker = true
      continue
    }
    const step = parseEpochStepFilename(name)
    if (step !== undefined) {
      if (step < minStep) minStep = step
      if (step > maxStep) maxStep = step
    }
  }
  if (!hasSkipMarker && (maxStep <= MAX_RETAINED_EPOCH_STEPS || minStep >= maxStep - MAX_RETAINED_EPOCH_STEPS + 1)) {
    return false
  }
  if (maxStep > 0 && inspectEpochStepDecision(getEpochStepDecisionPath(dir, maxStep)) === 'abandoned') {
    return false
  }

  const floor = readDirFloor(dir)
  if (!floor || floor.needsSeal || floor.fromEmergencyFloor || floor.nextStep !== floor.step + 1) {
    return false
  }
  const minRetainedStep = floor.step - MAX_RETAINED_EPOCH_STEPS + 1
  const oldEntries = entries.filter(name => {
    const skipRange = parseEpochStepSkipFilename(name)
    if (skipRange) return skipRange.high < floor.step
    if (floor.step <= MAX_RETAINED_EPOCH_STEPS) return false
    const step = parseEpochStepFilename(name)
    return step !== undefined && step < minRetainedStep
  })
  if (oldEntries.length === 0) return false
  if (
    floor.currFloor > 0 &&
    !ensureEpochStepFloorMarker(dir, floor.step, floor.currFloor, floor.prevFloor, floor.rotatedAt)
  ) {
    return false
  }

  let reclaimed = false
  for (const name of oldEntries) {
    const filePath = path.join(epochDir, name)
    try {
      const stats = fs.lstatSync(filePath)
      if (stats.isDirectory()) {
        fs.rmdirSync(filePath)
        reclaimed = true
      } else if (stats.isFile()) {
        fs.unlinkSync(filePath)
        reclaimed = true
      }
    } catch {
      // Ignore concurrent removals or stat errors
    }
  }
  return reclaimed
}

/**
 * Returns whether a cache directory entry can be reclaimed without creating a lock file.
 *
 * @param {string} name
 */
function isPriorityPruneEntry (name) {
  return name.includes('.tmp.') || name.includes(TAKEOVER_MARKER_INFIX) || name.endsWith('.takeover')
}

/**
 * Selects up to `count` entries from `items` using a rotating cursor so repeated bounded
 * pruning passes visit every entry instead of stalling on the same prefix.
 *
 * @param {string[]} items
 * @param {number} count
 * @param {number | undefined} cursor
 * @returns {{ selected: string[], nextCursor: number | undefined }}
 */
function selectRotatingSlice (items, count, cursor) {
  if (count <= 0 || items.length === 0) {
    return { selected: [], nextCursor: cursor }
  }
  if (items.length <= count) {
    return { selected: items, nextCursor: cursor }
  }
  const start = cursor === undefined
    ? Math.floor(Math.random() * items.length)
    : cursor % items.length
  const selected = []
  for (let i = 0; i < count; i++) {
    selected.push(items[(start + i) % items.length])
  }
  return { selected, nextCursor: (start + count) % items.length }
}

/**
 * Opportunistically removes expired cache entries, stale locks, and orphaned temp files
 * inside the private cache directory so long-lived runners do not accumulate files forever.
 *
 * @param {string} dir
 * @param {{ isRecovery?: boolean }} [options]
 */
function pruneCacheDir (dir, { isRecovery = false } = {}) {
  if (isPruning) return false
  const nowMono = monotonicNowMs()
  if (isRecovery) {
    if (
      lastDiskFullRecoveryMs !== undefined &&
      nowMono >= lastDiskFullRecoveryMs &&
      nowMono - lastDiskFullRecoveryMs < DISK_FULL_RECOVERY_INTERVAL_MS
    ) {
      return false
    }
    lastDiskFullRecoveryMs = nowMono
    pendingDiskFullRecovery = false
  } else {
    if (
      lastPruneTimeMs !== undefined &&
      nowMono >= lastPruneTimeMs &&
      nowMono - lastPruneTimeMs < PRUNE_INTERVAL_MS
    ) {
      return false
    }
    lastPruneTimeMs = nowMono
  }
  isPruning = true

  try {
    const now = Date.now()
    // Reclaim zero-allocation epoch temp files first so disk-full recovery frees space
    // before lock acquisition or abandonment marker creation.
    let reclaimed = pruneOldEpochTmpFiles(dir, now)
    const markReclaimed = () => {
      reclaimed = true
    }

    const entries = fs.readdirSync(dir)
    const prunableEntries = entries.filter(
      name => (
        name.startsWith('dd-') &&
        name !== EPOCH_DIRNAME &&
        name !== EPOCH_GEN_DIRNAME &&
        name !== EPOCH_EMERGENCY_FLOOR_FILENAME
      )
    )
    const removedNames = new Set()
    const limit = Math.min(prunableEntries.length, MAX_PRUNE_ENTRIES)
    let selectedNames
    if (isRecovery && prunableEntries.length > limit) {
      const priorityEntries = []
      const otherEntries = []
      for (const name of prunableEntries) {
        if (isPriorityPruneEntry(name)) {
          priorityEntries.push(name)
        } else {
          otherEntries.push(name)
        }
      }
      const priorityCap = Math.min(
        priorityEntries.length,
        Math.max(Math.floor(limit / 2), limit - otherEntries.length)
      )
      const otherCap = Math.min(otherEntries.length, limit - priorityCap)
      const prioritySlice = selectRotatingSlice(priorityEntries, priorityCap, recoveryPriorityCursor)
      recoveryPriorityCursor = prioritySlice.nextCursor
      const otherSlice = selectRotatingSlice(otherEntries, otherCap, recoveryOtherCursor)
      recoveryOtherCursor = otherSlice.nextCursor
      selectedNames = [...prioritySlice.selected, ...otherSlice.selected]
    } else {
      const slice = selectRotatingSlice(prunableEntries, limit, pruneCursor)
      pruneCursor = slice.nextCursor
      selectedNames = slice.selected
    }

    // Reclaim lockless temp/takeover artifacts before lock-requiring json/lock files.
    const locklessBatch = []
    const jsonBatch = []
    const lockBatch = []
    for (const name of selectedNames) {
      if (name.includes('.tmp.')) {
        locklessBatch.push({ name, kind: 'tmp', maxAgeMs: MAX_TMP_FILE_AGE_MS })
      } else if (name.includes(TAKEOVER_MARKER_INFIX) || name.endsWith('.takeover')) {
        locklessBatch.push({ name, kind: 'takeover', maxAgeMs: CACHE_LOCK_TIMEOUT_MS * 2 })
      } else if (name.endsWith('.json')) {
        jsonBatch.push({ name, kind: 'json', maxAgeMs: MAX_CACHE_FILE_AGE_MS })
      } else if (name.endsWith('.lock')) {
        lockBatch.push({ name, kind: 'lock', maxAgeMs: CACHE_LOCK_TIMEOUT_MS * 2 })
      }
    }

    const runPruneBatch = (batch, reclaimAllStaleLocks) => {
      for (const { name, kind, maxAgeMs } of batch) {
        const filePath = path.join(dir, name)
        try {
          const stats = fs.lstatSync(filePath)
          if (!stats.isFile()) continue
          const effectiveMaxAgeMs = kind === 'json' && isCacheTombstoneFile(filePath, stats)
            ? TAKEOVER_LOCK_TIMEOUT_MS
            : maxAgeMs
          if (!(kind === 'lock' && reclaimAllStaleLocks) && now - stats.mtimeMs <= effectiveMaxAgeMs) continue
          if (kind === 'tmp') {
            fs.unlinkSync(filePath)
            removedNames.add(name)
            reclaimed = true
          } else if (kind === 'json') {
            if (pruneExpiredCacheFile(dir, name, filePath, { isRecovery, onSpaceReclaimed: markReclaimed })) {
              removedNames.add(name)
              reclaimed = true
            }
          } else if (kind === 'lock') {
            if (pruneStaleLockFile(filePath, { isRecovery, allowRecentStale: reclaimAllStaleLocks })) {
              removedNames.add(name)
              reclaimed = true
            }
          } else if (pruneStaleTakeoverMarker(dir, name, filePath)) {
            removedNames.add(name)
            reclaimed = true
          }
        } catch {
          // Ignore concurrent removals or stat errors
        }
      }
    }

    runPruneBatch([...locklessBatch, ...jsonBatch], false)
    if (isRecovery && !reclaimed && pruneOldEpochArtifacts(dir)) {
      reclaimed = true
    }
    runPruneBatch(lockBatch, isRecovery && !reclaimed)
    if (!isRecovery) {
      const rotationResult = retireObsoleteEpochMarkers(dir, entries, removedNames, now)
      if ((rotationResult === 'noop' || rotationResult === 'failed') &&
        sealAbandonedEpochStep(dir) === 'sealed') {
        reclaimed = true
      }
    }
    if ((!isRecovery || !reclaimed) && pruneOldEpochArtifacts(dir)) {
      reclaimed = true
    }
    return reclaimed
  } catch {
    // Best-effort cleanup
    return false
  } finally {
    isPruning = false
  }
}

/**
 * Reads and validates a single epoch's cache file on disk, distinguishing a missing file
 * (`ENOENT`) from an existing expired, corrupt, or invalid entry.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {number} gen
 * @param {number} [cacheTtlMs] - Maximum cache age in milliseconds.
 * @param {(data: unknown) => boolean} [validate] - Optional cached payload validator.
 * @returns {{ state: 'hit', data: unknown } | { state: 'missing' | 'invalid' }}
 */
function readCacheFile (dir, cacheKey, gen, cacheTtlMs = CACHE_TTL_MS, validate) {
  const cachePath = path.join(dir, getCacheFilename(cacheKey, gen))
  let raw
  try {
    raw = fs.readFileSync(cachePath, 'utf8')
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'missing' : 'invalid' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'data')) {
      log.debug('%s cache file has no data field, ignoring', cacheKey)
      return { state: 'invalid' }
    }
    const { timestamp, data } = parsed
    const now = Date.now()
    if (!isValidTimestamp(timestamp, now)) {
      log.debug('%s cache file has an invalid timestamp, ignoring', cacheKey)
      return { state: 'invalid' }
    }
    const age = now - timestamp
    if (age > cacheTtlMs) {
      log.debug('%s cache expired (age: %d ms)', cacheKey, age)
      return { state: 'invalid' }
    }
    if (validate && !validate(data)) {
      log.debug('%s cache file has invalid data, ignoring', cacheKey)
      return { state: 'invalid' }
    }
    log.debug('%s cache hit', cacheKey)
    return { state: 'hit', data }
  } catch {
    return { state: 'invalid' }
  }
}

/**
 * Attempts throttled recovery when `resolveKeyEpoch` fails due to disk exhaustion or an
 * unsealed abandoned tail exceeding `MAX_ABANDONED_STEP_SCAN`, then re-resolves the epoch.
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @returns {{ activeGen: number, fallbackGen?: number, currFloor: number } | undefined}
 */
function recoverKeyEpoch (dir, cacheKey) {
  let recovered = false
  if (pendingDiskFullRecovery && pruneCacheDir(dir, { isRecovery: true })) {
    recovered = true
    const epoch = resolveKeyEpoch(dir, cacheKey)
    if (epoch) return epoch
  }
  if (pendingAbandonedStepSeal && trySealAbandonedEpochSteps(dir)) {
    return resolveKeyEpoch(dir, cacheKey)
  }
  if (!recovered && pendingDiskFullRecovery && pruneCacheDir(dir, { isRecovery: true })) {
    if (pendingAbandonedStepSeal && sealAbandonedEpochStep(dir) === 'sealed') {
      pruneOldEpochArtifacts(dir)
    }
    return resolveKeyEpoch(dir, cacheKey)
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

  const epoch = resolveKeyEpoch(dir, cacheKey) || recoverKeyEpoch(dir, cacheKey)
  if (!epoch) return
  const primary = readCacheFile(dir, cacheKey, epoch.activeGen, cacheTtlMs, validate)
  if (primary.state === 'hit') return { data: primary.data }
  if (primary.state === 'missing' && epoch.fallbackGen !== undefined) {
    const fallback = readCacheFile(dir, cacheKey, epoch.fallbackGen, cacheTtlMs, validate)
    if (fallback.state === 'hit') return { data: fallback.data }
  }
}

/**
 * Validates that an active locked fetch still owns its non-expiring lease and has not been
 * superseded by another worker's generation advancement (allowing a directory floor rotation
 * while the lease itself remains valid).
 *
 * @param {string} dir
 * @param {string} cacheKey
 * @param {{ lockPath: string, token: string, gen: number, leaseLost: boolean }} lease
 * @returns {number | undefined}
 */
function resolveActiveLeaseWriteGen (dir, cacheKey, lease) {
  if (lease.leaseLost) {
    return
  }
  const ownership = inspectOwnedLock(lease.lockPath, lease.token)
  if (ownership.state === 'unreadable') {
    return
  }
  if (ownership.state !== 'owned' || ownership.nearExpiry) {
    lease.leaseLost = true
    return
  }
  const epoch = resolveKeyEpoch(dir, cacheKey)
  if (!epoch) return
  if (epoch.activeGen !== lease.gen && epoch.fallbackGen !== lease.gen) {
    lease.leaseLost = true
    return
  }
  if (isCacheReclamationTombstone(dir, cacheKey, lease.gen)) {
    lease.leaseLost = true
    return
  }
  // Publish only to the generation protected by the lock.
  return lease.gen
}

/**
 * Writes data to the filesystem cache atomically. When invoked from an active `withCache`
 * fetch, binds publication to the acquired lock lease and skips writing if that lease was
 * lost or superseded by another process.
 *
 * @param {string} cacheKey
 * @param {unknown} data
 */
function writeToCache (cacheKey, data) {
  if (!cacheKey) return
  const dir = ensureCacheDir()
  if (!dir) return

  const activeLease = activeFetches.get(cacheKey)
  if (activeLease && resolveActiveLeaseWriteGen(dir, cacheKey, activeLease) === undefined) {
    log.debug('Skipping cache write for %s: lock lease was lost or superseded', cacheKey)
    return
  }

  // Prune before resolving the active epoch so any floor rotation takes effect before the write.
  pruneCacheDir(dir)

  let targetGen
  if (activeLease) {
    targetGen = resolveActiveLeaseWriteGen(dir, cacheKey, activeLease)
    if (targetGen === undefined) {
      log.debug('Skipping cache write for %s: lock lease was lost before write', cacheKey)
      return
    }
  } else {
    const epoch = resolveKeyEpoch(dir, cacheKey)
    if (!epoch) return
    targetGen = epoch.activeGen
    if (isCacheReclamationTombstone(dir, cacheKey, targetGen)) {
      const advancedGen = advanceCacheGen(dir, cacheKey, targetGen)
      if (advancedGen === undefined) return
      targetGen = advancedGen
    }
  }

  const cacheBasename = getCacheFilename(cacheKey, targetGen)
  const cachePath = path.join(dir, cacheBasename)
  const tmpPath = `${cachePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ timestamp: Date.now(), data }), {
      encoding: 'utf8',
      mode: 0o600,
    })
    if (activeLease && resolveActiveLeaseWriteGen(dir, cacheKey, activeLease) !== targetGen) {
      log.debug('Skipping cache publish for %s: lock lease changed before rename', cacheKey)
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      return
    }
    renameAtomic(tmpPath, cachePath)
    log.debug('Cache written: %s', cachePath)
  } catch (err) {
    recordDiskFullError(err)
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
 * Writes the full UTF-8 byte sequence of `content` to `fd`, retrying short writes.
 *
 * @param {number} fd
 * @param {string} content
 */
function writeAllSync (fd, content) {
  const buffer = Buffer.from(content, 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    const bytesWritten = fs.writeSync(fd, buffer, offset, buffer.length - offset)
    if (!(bytesWritten > 0)) {
      throw new Error('Short write while creating exclusive file')
    }
    offset += bytesWritten
  }
}

/**
 * Creates a new file exclusively with its full payload already populated via atomic hardlink
 * (falling back to `O_CREAT|O_EXCL` on filesystems that do not support hard links).
 * Returns `true` when created, `false` when the path already exists, or `undefined` on error.
 *
 * @param {string} filePath
 * @param {string} payload
 * @param {(err: Error & { code?: string }) => void} [onError]
 * @returns {boolean | undefined}
 */
function createExclusiveFile (filePath, payload, onError) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    fs.linkSync(tmpPath, filePath)
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    if (!HARDLINK_UNSUPPORTED_CODES.has(err.code)) {
      recordDiskFullError(err)
      if (onError) onError(err)
      log.debug('%s exclusive file cannot be created: %s', filePath, err.message)
      return
    }
  } finally {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
  }

  let fd
  let written = false
  const writeDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  try {
    fd = fs.openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    if (monotonicNowMs() >= writeDeadline) {
      return
    }
    writeAllSync(fd, payload)
    written = true
    if (monotonicNowMs() >= writeDeadline) {
      return
    }
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    recordDiskFullError(err)
    if (onError) onError(err)
    log.debug('%s exclusive file cannot be created: %s', filePath, err.message)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
      if (!written && monotonicNowMs() < writeDeadline) {
        try { fs.unlinkSync(filePath) } catch { /* ignore */ }
      }
    }
  }
}

/**
 * Acquires an exclusive lock file atomically with its payload already populated so readers
 * never observe a 0-byte lock file. Falls back to `O_CREAT|O_EXCL` on filesystems that do
 * not support hard links, releasing any populated lock left behind by a slow fallback write.
 *
 * @param {string} lockPath
 * @param {string} token
 * @param {string} [purpose]
 * @param {number} [timeoutMs]
 * @param {(err: Error & { code?: string }) => void} [onError]
 * @returns {boolean | undefined}
 */
function acquireLockFile (lockPath, token, purpose, timeoutMs = CACHE_LOCK_TIMEOUT_MS, onError) {
  const acquired = createExclusiveFile(lockPath, serializeLock(token, purpose), onError)
  if (acquired === undefined) {
    releaseOwnedLock(lockPath, token, timeoutMs)
  }
  return acquired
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
  } catch (err) {
    recordDiskFullError(err)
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
 * @param {() => void} [onLeaseLost]
 * @returns {() => void}
 */
function startLockHeartbeat (cacheKey, lockPath, token, onLeaseLost) {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.once('exit', cleanupActiveLocks)
  }
  activeLocks.set(cacheKey, { lockPath, token })

  const interval = setInterval(() => {
    if (!touchOwnedLock(lockPath, token)) {
      clearInterval(interval)
      activeLocks.delete(cacheKey)
      onLeaseLost?.()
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
  const lock = parseLockContent(content)
  if (!lock) {
    // Defense in depth for filesystems using the O_CREAT|O_EXCL fallback: both empty and
    // partially written JSON payloads can be observed during TAKEOVER_WRITE_WINDOW_MS and
    // need a skew-aware grace period so peers within MAX_CLOCK_SKEW_MS never expire an
    // initializing lock prematurely.
    if (content === '' || content.startsWith('{')) {
      try {
        const stats = fs.statSync(lockPath)
        const initGraceMs = Math.min(timeoutMs, TAKEOVER_LOCK_TIMEOUT_MS)
        if (stats.mtimeMs <= now + MAX_CLOCK_SKEW_MS && now - stats.mtimeMs < initGraceMs) {
          return { state: 'active', purpose: 'initializing' }
        }
      } catch (err) {
        if (err.code === 'ENOENT') return { state: 'missing' }
        if (TRANSIENT_LOCK_READ_CODES.has(err.code)) return { state: 'unreadable' }
      }
    }
    return { state: 'stale', staleId: getStaleLockId(content) }
  }

  // Only probe process liveness when both host boot UUID and PID namespace can be verified;
  // otherwise fall back to lease expiry so shared directories across hosts cannot false-ESRCH.
  const isSamePidNamespace = (
    BOOT_ID !== undefined &&
    PID_NS_ID !== undefined &&
    lock.bootId === BOOT_ID &&
    lock.ns === PID_NS_ID
  )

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
 * @param {(err: Error & { code?: string }) => void} [onError]
 * @returns {T | 'contended' | 'bypass'}
 */
function withTakeoverLock (lockPath, staleId, fn, onError) {
  const dir = path.dirname(lockPath)
  const prefix = `${path.basename(lockPath)}.takeover.${staleId}.`
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return 'bypass'
  }

  let highestStaleGen = -1
  const staleMarkerPaths = []
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    const genStr = name.slice(prefix.length)
    if (!/^(?:0|[1-9]\d*)$/.test(genStr)) continue
    const gen = Number(genStr)
    if (!Number.isSafeInteger(gen)) continue

    const markerPath = path.join(dir, name)
    const { state } = inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS)
    if (state === 'active' || state === 'unreadable') {
      return 'contended'
    }
    if (state === 'stale') {
      if (gen > highestStaleGen) highestStaleGen = gen
      staleMarkerPaths.push({ gen, markerPath })
    }
  }

  const nextGen = highestStaleGen + 1
  if (nextGen > Number.MAX_SAFE_INTEGER) {
    return 'bypass'
  }

  const takeoverPath = getTakeoverMarkerPath(lockPath, staleId, nextGen)
  const takeoverToken = randomUUID()
  const takeoverDeadline = monotonicNowMs() + TAKEOVER_WRITE_WINDOW_MS
  const acquired = acquireLockFile(takeoverPath, takeoverToken, undefined, TAKEOVER_LOCK_TIMEOUT_MS, onError)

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
      for (const { gen, markerPath } of staleMarkerPaths) {
        if (gen < nextGen && inspectLockFile(markerPath, TAKEOVER_LOCK_TIMEOUT_MS).state === 'stale') {
          try { fs.unlinkSync(markerPath) } catch { /* ignore */ }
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
 * @param {number} [cacheTtlMs]
 * @param {(data: unknown) => boolean} [validate]
 * @returns {{ lockPath: string, token: string, gen: number } | { cached: { data: unknown } } | 'contended' | 'bypass'}
 */
function tryTakeoverStaleLock (dir, cacheKey, gen, lockPath, staleId, cacheTtlMs, validate) {
  return withTakeoverLock(lockPath, staleId, (takeoverDeadline, markReplaced) => {
    const epoch = resolveKeyEpoch(dir, cacheKey)
    if (!epoch || (epoch.activeGen !== gen && epoch.fallbackGen !== gen)) {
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

    // Use the normal generation rules for responses published just before lock expiry.
    const cached = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cached) {
      return { cached }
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
    const postEpoch = resolveKeyEpoch(dir, cacheKey)
    if (!postEpoch || postEpoch.activeGen !== nextGen) {
      releaseOwnedLock(nextLockPath, token)
      return 'contended'
    }
    return { lockPath: nextLockPath, token, gen: nextGen }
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
 * @param {{ lockPath: string, token: string, gen: number }} lock
 * @param {Function} fetchFn
 * @param {Function} done
 */
function runFetchWithLock (cacheKey, { lockPath, token, gen }, fetchFn, done) {
  const lease = { lockPath, token, gen, leaseLost: false }
  activeFetches.set(cacheKey, lease)
  const stopHeartbeat = startLockHeartbeat(cacheKey, lockPath, token, () => {
    lease.leaseLost = true
  })
  let completed = false
  const onDone = (err, ...results) => {
    if (completed) return
    completed = true
    if (activeFetches.get(cacheKey) === lease) {
      activeFetches.delete(cacheKey)
    }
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
    const epoch = resolveKeyEpoch(dir, cacheKey) || recoverKeyEpoch(dir, cacheKey)
    if (!epoch) return false
    if (epoch.activeGen > activeGen && epoch.fallbackGen !== activeGen) {
      activeGen = epoch.activeGen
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
    let takeover = tryTakeoverStaleLock(dir, cacheKey, activeGen, lockPath, staleId, cacheTtlMs, validate)
    if (takeover === 'bypass' && pendingDiskFullRecovery && pruneCacheDir(dir, { isRecovery: true })) {
      const cachedAfterRecovery = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterRecovery) {
        return done(null, cachedAfterRecovery.data)
      }
      if (!syncEpoch()) {
        return runBypassFetch(fetchFn, done)
      }
      const refreshedLock = inspectLockFile(lockPath, CACHE_LOCK_TIMEOUT_MS)
      if (refreshedLock.state === 'stale' && refreshedLock.staleId) {
        takeover = tryTakeoverStaleLock(
          dir,
          cacheKey,
          activeGen,
          lockPath,
          refreshedLock.staleId,
          cacheTtlMs,
          validate
        )
      } else {
        return scheduleNextPoll()
      }
    }
    if (takeover === 'bypass') {
      return runBypassFetch(fetchFn, done)
    }
    if (takeover === 'contended') {
      return scheduleNextPoll()
    }
    if ('cached' in takeover) {
      return done(null, takeover.cached.data)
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
      const epoch = resolveKeyEpoch(dir, cacheKey) || recoverKeyEpoch(dir, cacheKey)
      if (!epoch) {
        return runBypassFetch(fetchFn, done)
      }
      const cachedAfterRelease = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterRelease) {
        return done(null, cachedAfterRelease.data)
      }
      if (epoch.activeGen !== activeGen) {
        const activeLockPath = path.join(dir, getLockFilename(cacheKey, epoch.activeGen))
        const shouldFollowEpoch = (
          epoch.fallbackGen !== activeGen ||
          !sawFetchLock ||
          inspectLockFile(activeLockPath, CACHE_LOCK_TIMEOUT_MS).state !== 'missing'
        )
        if (shouldFollowEpoch) {
          activeGen = epoch.activeGen
          lockPath = activeLockPath
          sawFetchLock = false
          lockRetryCount = 0
          return scheduleNextPoll()
        }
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
          if (pendingDiskFullRecovery) {
            pruneCacheDir(dir, { isRecovery: true })
          }
          return runBypassFetch(fetchFn, done)
        }
        if (acquired) {
          const postEpoch = resolveKeyEpoch(dir, cacheKey)
          if (!postEpoch || postEpoch.activeGen !== activeGen) {
            releaseOwnedLock(lockPath, token)
            return scheduleNextPoll()
          }
          if (isCacheReclamationTombstone(dir, cacheKey, activeGen)) {
            advanceCacheGen(dir, cacheKey, activeGen)
            releaseOwnedLock(lockPath, token)
            return scheduleNextPoll()
          }
          const cachedAfterAcquire = readFromCache(cacheKey, cacheTtlMs, validate)
          if (cachedAfterAcquire) {
            releaseOwnedLock(lockPath, token)
            return done(null, cachedAfterAcquire.data)
          }
          return runFetchWithLock(cacheKey, { lockPath, token, gen: activeGen }, fetchFn, done)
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

  // Coalesce concurrent callers within the same process before touching the filesystem lock,
  // preserving the cache wait deadline so joined callers do not block indefinitely on a slow fetch.
  const existingWaiters = inFlightRequests.get(cacheKey)
  if (existingWaiters) {
    let waiterSettled = false
    const waiter = (err, ...results) => {
      if (waiterSettled) return
      waiterSettled = true
      clearTimeout(timeout)
      if (err) {
        const cachedAfterError = readFromCache(cacheKey, cacheTtlMs, validate)
        if (cachedAfterError) {
          return done(null, cachedAfterError.data)
        }
      }
      done(err, ...results)
    }
    const timeout = setTimeout(() => {
      if (waiterSettled) return
      waiterSettled = true
      const index = existingWaiters.indexOf(waiter)
      if (index !== -1) {
        existingWaiters.splice(index, 1)
      }

      const cachedAtDeadline = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAtDeadline) {
        return done(null, cachedAtDeadline.data)
      }
      log.debug('%s coalesced cache wait timed out after %d ms, bypassing cache', cacheKey, CACHE_WAIT_TIMEOUT_MS)
      runBypassFetch(fetchFn, done)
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
        if (!hasError) {
          hasError = true
          firstError = waiterErr
        } else if (waiterErr?.message) {
          log.debug('Error in cache waiter callback for %s: %s', cacheKey, waiterErr.message)
        } else {
          log.debug('Additional cache waiter callback threw for %s', cacheKey)
        }
      }
    }
    if (hasError) throw firstError
  }

  // Try to become the fetcher (lock owner)
  const dir = ensureCacheDir()
  if (!dir) {
    return runBypassFetch(fetchFn, finish)
  }

  const sealCountBefore = resolvedFloorSealCount
  let initialEpoch = resolveKeyEpoch(dir, cacheKey)
  if (initialEpoch && resolvedFloorSealCount > sealCountBefore) {
    const cachedAfterSeal = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cachedAfterSeal) {
      return finish(null, cachedAfterSeal.data)
    }
  }
  if (!initialEpoch) {
    // Reclaim expired files or seal an unsealed abandoned tail when disk exhaustion or
    // > MAX_ABANDONED_STEP_SCAN abandoned floor steps prevent resolving the active epoch.
    initialEpoch = recoverKeyEpoch(dir, cacheKey)
    if (initialEpoch) {
      const cachedAfterRecovery = readFromCache(cacheKey, cacheTtlMs, validate)
      if (cachedAfterRecovery) {
        return finish(null, cachedAfterRecovery.data)
      }
    } else {
      return runBypassFetch(fetchFn, finish)
    }
  }

  if (initialEpoch.fallbackGen !== undefined) {
    const fallbackLockPath = path.join(dir, getLockFilename(cacheKey, initialEpoch.fallbackGen))
    const fallbackLock = inspectLockFile(fallbackLockPath, CACHE_LOCK_TIMEOUT_MS)
    if (fallbackLock.state !== 'missing' && fallbackLock.purpose !== PRUNE_LOCK_PURPOSE) {
      log.debug('%s previous-floor lock still present, waiting for cache', cacheKey)
      return waitForCache(cacheKey, dir, initialEpoch.fallbackGen, fetchFn, finish, cacheTtlMs, validate)
    }
  }

  let gen = initialEpoch.activeGen
  for (let attempt = 0; attempt < MAX_PRUNE_LOCK_RETRIES; attempt++) {
    const lockPath = path.join(dir, getLockFilename(cacheKey, gen))
    const token = randomUUID()
    const acquired = acquireLockFile(lockPath, token)

    if (acquired === undefined) {
      if (pendingDiskFullRecovery && pruneCacheDir(dir, { isRecovery: true })) {
        const cachedAfterPrune = readFromCache(cacheKey, cacheTtlMs, validate)
        if (cachedAfterPrune) {
          return finish(null, cachedAfterPrune.data)
        }
        const retryEpoch = resolveKeyEpoch(dir, cacheKey) || recoverKeyEpoch(dir, cacheKey)
        if (retryEpoch && attempt + 1 < MAX_PRUNE_LOCK_RETRIES) {
          gen = retryEpoch.activeGen
          continue
        }
      }
      return runBypassFetch(fetchFn, finish)
    }

    if (!acquired) {
      log.debug('%s lock held by another process, waiting for cache', cacheKey)
      return waitForCache(cacheKey, dir, gen, fetchFn, finish, cacheTtlMs, validate)
    }

    const postEpoch = resolveKeyEpoch(dir, cacheKey)
    if (postEpoch && postEpoch.activeGen === gen) {
      if (isCacheReclamationTombstone(dir, cacheKey, gen)) {
        const advancedGen = advanceCacheGen(dir, cacheKey, gen)
        releaseOwnedLock(lockPath, token)
        if (advancedGen === undefined) {
          return runBypassFetch(fetchFn, finish)
        }
        gen = advancedGen
        continue
      }
      // This process owns the active generation's lock — start heartbeat and fetch
      return runFetchWithLock(cacheKey, { lockPath, token, gen }, fetchFn, finish)
    }

    releaseOwnedLock(lockPath, token)
    if (!postEpoch) {
      recoverKeyEpoch(dir, cacheKey)
      return runBypassFetch(fetchFn, finish)
    }
    const cachedAfterRollover = readFromCache(cacheKey, cacheTtlMs, validate)
    if (cachedAfterRollover) {
      return finish(null, cachedAfterRollover.data)
    }
    gen = postEpoch.activeGen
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
