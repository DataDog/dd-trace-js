'use strict'

const os = require('os')
const path = require('path')
const fs = require('fs')
const { execFile, execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')

const getConfig = require('../../config')
const log = require('../../log')
const { getEnvironmentVariables } = require('../../config/helper')
const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_GIT_COMMAND,
  TELEMETRY_GIT_COMMAND_MS,
  TELEMETRY_GIT_COMMAND_ERRORS,
} = require('../../ci-visibility/telemetry')
const { storage } = require('../../../../datadog-core')
const {
  GIT_COMMIT_SHA,
  GIT_BRANCH,
  GIT_REPOSITORY_URL,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_TAG,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  CI_WORKSPACE_PATH,
  GIT_COMMIT_HEAD_AUTHOR_DATE,
  GIT_COMMIT_HEAD_AUTHOR_EMAIL,
  GIT_COMMIT_HEAD_AUTHOR_NAME,
  GIT_COMMIT_HEAD_COMMITTER_DATE,
  GIT_COMMIT_HEAD_COMMITTER_EMAIL,
  GIT_COMMIT_HEAD_COMMITTER_NAME,
  GIT_COMMIT_HEAD_MESSAGE,
} = require('./tags')
const { filterSensitiveInfoFromRepository } = require('./url')
const { cachedExec, cachedExecAsync } = require('./git-cache')
const { validateGitCommitSha } = require('./user-provided-git')

/** @typedef {NonNullable<ReturnType<string['match']>>} RegExpMatch */

const legacyStorage = storage('legacy')
const checkoutIdentityByMetadata = new WeakMap()

const GIT_REV_LIST_MAX_BUFFER = 12 * 1024 * 1024 // 12MB
const GIT_DIFF_MAX_BUFFER = 50 * 1024 * 1024 // 50MB
const GIT_LS_REMOTE_TIMEOUT_MS = 2000
const GIT_FETCH_BRANCH_TIMEOUT_MS = 5000

/**
 * @param {string} cmd
 * @param {string[]} flags
 * @param {import('node:child_process').ExecFileOptions} [options]
 * @returns {Promise<string | Buffer>}
 */
function execFileAsync (cmd, flags, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, flags, options, (err, stdout) => {
      if (err) {
        if (typeof err.code === 'number' && err.status === undefined) {
          err.status = err.code
        }
        return reject(err)
      }
      resolve(stdout)
    })
  })
}

function getGitEnvironment () {
  const env = { ...getEnvironmentVariables() }
  // Git resolves repository locations before moving from a project subdirectory to the worktree root.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) {
    if (env[key] && !path.isAbsolute(env[key])) {
      // Keep POSIX symlink/.. traversal; Windows also supports drive-relative paths.
      env[key] = path.sep === '\\' ? path.resolve(env[key]) : `${process.cwd()}${path.sep}${env[key]}`
    }
  }
  return env
}

/**
 * @typedef {{
 *   cwd?: string,
 *   timeout?: number,
 *   maxBuffer?: number,
 *   localOnly?: boolean,
 *   uncached?: boolean,
 *   expectedFailure?: boolean,
 *   throwOnError?: boolean,
 * }} GitExecutionOptions
 */

/**
 * @param {GitExecutionOptions | undefined} executionOptions
 * @param {boolean} isSync
 * @returns {import('node:child_process').ExecFileSyncOptions & import('node:child_process').ExecFileOptions}
 */
function buildGitExecOptions (executionOptions, isSync) {
  /** @type {import('node:child_process').ExecFileSyncOptions & import('node:child_process').ExecFileOptions} */
  const options = isSync
    ? { stdio: 'pipe', env: getGitEnvironment() }
    : { env: getGitEnvironment() }
  if (executionOptions?.cwd) options.cwd = executionOptions.cwd
  if (executionOptions?.timeout) options.timeout = executionOptions.timeout
  if (executionOptions?.maxBuffer) options.maxBuffer = executionOptions.maxBuffer
  if (executionOptions?.localOnly) {
    options.env.GIT_NO_LAZY_FETCH = '1'
    options.env.GIT_ALLOW_PROTOCOL = ''
  }
  return options
}

/**
 * @param {{ name: string, tags: Record<string, unknown> } | null | undefined} errorMetric
 * @param {Error & { code?: string | number, status?: number, errno?: number, killed?: boolean, signal?: string }} err
 * @param {GitExecutionOptions | undefined} executionOptions
 */
function recordGitExecError (errorMetric, err, executionOptions) {
  if (errorMetric && !executionOptions?.expectedFailure) {
    const errorType = typeof err.code === 'string'
      ? err.code
      : (err.killed && err.signal ? 'ETIMEDOUT' : undefined)
    const exitCode = typeof err.code === 'number'
      ? err.code
      : (err.status || err.errno)
    incrementCountMetric(errorMetric.name, {
      ...errorMetric.tags,
      errorType,
      exitCode,
    })
  }
  if (executionOptions?.expectedFailure) {
    log.debug('Git plugin error executing command', err)
  } else {
    log.error('Git plugin error executing command', err)
  }
}

function sanitizedExec (
  flags,
  operationMetric,
  durationMetric,
  errorMetric,
  shouldTrim = true,
  executionOptions
) {
  return legacyStorage.run({ noop: true }, () => {
    let startTime
    if (operationMetric) {
      incrementCountMetric(operationMetric.name, operationMetric.tags)
    }
    if (durationMetric) {
      startTime = monotonicNow()
    }
    try {
      const exec = executionOptions?.uncached ? execFileSync : cachedExec
      const options = buildGitExecOptions(executionOptions, true)
      let result = exec('git', flags, options).toString()

      if (shouldTrim) {
        result = result.replaceAll(/(\r\n|\n|\r)/g, '')
      }

      if (durationMetric) {
        distributionMetric(durationMetric.name, durationMetric.tags, monotonicNow() - startTime)
      }
      return result
    } catch (err) {
      recordGitExecError(errorMetric, err, executionOptions)
      if (executionOptions?.throwOnError) throw err
      return ''
    }
  })
}

/**
 * @param {string[]} flags
 * @param {{ name: string, tags: Record<string, unknown> } | null} operationMetric
 * @param {{ name: string, tags: Record<string, unknown> } | null} durationMetric
 * @param {{ name: string, tags: Record<string, unknown> } | null} errorMetric
 * @param {boolean} [shouldTrim]
 * @param {Record<string, unknown>} [executionOptions]
 * @returns {Promise<string>}
 */
function sanitizedExecAsync (
  flags,
  operationMetric,
  durationMetric,
  errorMetric,
  shouldTrim = true,
  executionOptions
) {
  return legacyStorage.run({ noop: true }, async () => {
    let startTime
    if (operationMetric) {
      incrementCountMetric(operationMetric.name, operationMetric.tags)
    }
    if (durationMetric) {
      startTime = monotonicNow()
    }
    try {
      const exec = executionOptions?.uncached ? execFileAsync : cachedExecAsync
      const options = buildGitExecOptions(executionOptions, false)
      const output = await exec('git', flags, options)
      let result = output.toString()

      if (shouldTrim) {
        result = result.replaceAll(/(\r\n|\n|\r)/g, '')
      }

      if (durationMetric) {
        distributionMetric(durationMetric.name, durationMetric.tags, monotonicNow() - startTime)
      }
      return result
    } catch (err) {
      recordGitExecError(errorMetric, err, executionOptions)
      if (executionOptions?.throwOnError) throw err
      return ''
    }
  })
}

function isDirectory (path) {
  try {
    const stats = fs.statSync(path)
    return stats.isDirectory()
  } catch {
    return false
  }
}

function isGitAvailable () {
  try {
    cachedExec('git', ['--version'])
    return true
  } catch {
    incrementCountMetric(TELEMETRY_GIT_COMMAND_ERRORS, { command: 'check_git', exitCode: 'missing' })
    return false
  }
}

function isShallowRepository (uncached = false, cwd) {
  return sanitizedExec(
    ['rev-parse', '--is-shallow-repository'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'check_shallow' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'check_shallow' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'check_shallow' } },
    true,
    { uncached, cwd }
  ) === 'true'
}

/**
 * @param {boolean} [uncached]
 * @param {string} [cwd]
 * @returns {Promise<boolean>}
 */
async function isShallowRepositoryAsync (uncached = false, cwd) {
  return (await sanitizedExecAsync(
    ['rev-parse', '--is-shallow-repository'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'check_shallow' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'check_shallow' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'check_shallow' } },
    true,
    { uncached, cwd }
  )) === 'true'
}

function getGitVersion (cwd) {
  const gitVersionString = sanitizedExec(['version'], null, null, null, true, { cwd })
  const gitVersionMatches = /** @type {RegExpMatch} */ (gitVersionString.match(/git version (\d+)\.(\d+)\.(\d+)/))
  try {
    return {
      major: Number.parseInt(gitVersionMatches[1], 10),
      minor: Number.parseInt(gitVersionMatches[2], 10),
      patch: Number.parseInt(gitVersionMatches[3], 10),
    }
  } catch {
    return null
  }
}

function unshallowRepository (parentOnly = false, commitSha, cwd) {
  if (commitSha && !validateGitCommitSha(commitSha)) return
  const gitVersion = getGitVersion(cwd)
  if (!gitVersion) {
    log.warn('Git version could not be extracted, so git unshallow will not proceed')
    return
  }
  if (gitVersion.major < 2 || (gitVersion.major === 2 && gitVersion.minor < 27)) {
    log.warn('Git version is <2.27, so git unshallow will not proceed')
    return
  }
  const defaultRemoteName = getGitRemoteName(cwd)
  const checkoutHead = sanitizedExec(['rev-parse', 'HEAD'], null, null, null, true, { uncached: true, cwd })
  const revParseHead = commitSha || checkoutHead
  const targetedRecovery = commitSha && commitSha.toLowerCase() !== checkoutHead.toLowerCase()
  /** @type {import('node:child_process').ExecFileSyncOptionsWithBufferEncoding} */
  const fetchOptions = { stdio: 'pipe', env: getGitEnvironment() }
  if (cwd) fetchOptions.cwd = cwd
  if (targetedRecovery) fetchOptions.timeout = 5000
  const depth = parentOnly ? '--deepen=1' : '--shallow-since="1 month ago"'

  const baseGitOptions = [
    'fetch',
    depth,
    '--update-shallow',
    '--filter=blob:none',
    '--recurse-submodules=no',
    defaultRemoteName,
  ]

  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'unshallow' })
  const start = monotonicNow()
  const deadlineStart = Date.now()
  let flags = [
    ...baseGitOptions,
    revParseHead,
  ]
  try {
    execFileSync('git', flags, fetchOptions)
  } catch (err) {
    // If the local HEAD is a commit that has not been pushed to the remote, the above command will fail.
    // eslint-disable-next-line eslint-rules/eslint-log-printf-style
    log.warn(() => `Git unshallow failed: ${flags.join(' ')}`)
    if (targetedRecovery) {
      const timeout = 5000 - (Date.now() - deadlineStart)
      if (timeout > 0 && !hasLocalGitObject(revParseHead, cwd)) {
        try {
          sanitizedExec(
            ['fetch', '--depth=1', ...baseGitOptions.slice(2), revParseHead],
            null, null, null,
            true,
            { uncached: true, timeout, expectedFailure: true, throwOnError: true, cwd }
          )
        } catch (fallbackErr) {
          incrementCountMetric(
            TELEMETRY_GIT_COMMAND_ERRORS,
            { command: 'unshallow', errorType: fallbackErr.code, exitCode: fallbackErr.status || fallbackErr.errno }
          )
        }
      } else {
        incrementCountMetric(
          TELEMETRY_GIT_COMMAND_ERRORS,
          { command: 'unshallow', errorType: err.code, exitCode: err.status || err.errno }
        )
      }
      distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, monotonicNow() - start)
      return
    }
    const upstreamRemote = sanitizedExec(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      null, null, null, true, { expectedFailure: true, uncached: true, cwd }
    )
    flags = [
      ...baseGitOptions,
      upstreamRemote,
    ]
    try {
      execFileSync('git', flags, fetchOptions)
    } catch {
      // If the CI is working on a detached HEAD or branch tracking hasn't been set up, the above command will fail.
      // eslint-disable-next-line eslint-rules/eslint-log-printf-style
      log.warn(() => `Git unshallow failed again: ${flags.join(' ')}`)
      // We use sanitizedExec here because if this last option fails, we'll give up.
      sanitizedExec(
        baseGitOptions,
        null,
        null,
        { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'unshallow' } }, // we log the error in sanitizedExec
        true,
        { uncached: true, cwd }
      )
    }
  }
  distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, monotonicNow() - start)
}

function getRepositoryUrl (cwd, remoteName) {
  return sanitizedExec(
    ['remote', 'get-url', remoteName || getGitRemoteName(cwd)],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_repository' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_repository' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_repository' } },
    true,
    { uncached: true, cwd }
  )
}

/**
 * @param {string=} commitSha
 * @param {string=} cwd
 */
function getLatestCommits (commitSha, cwd) {
  if (commitSha && !validateGitCommitSha(commitSha)) return []
  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'get_local_commits' })
  const startTime = monotonicNow()
  try {
    const flags = ['log', '--format=%H', '-n 1000', '--since="1 month ago"']
    if (commitSha) flags.push(commitSha, '--')
    const env = { ...getGitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
    /** @type {import('node:child_process').ExecFileSyncOptionsWithBufferEncoding} */
    const options = { stdio: 'pipe', env }
    if (cwd) options.cwd = cwd
    const result = execFileSync('git', flags, options)
      .toString()
      .split('\n')
      .filter(Boolean)
    if (commitSha && !result.includes(commitSha)) {
      const selectedCommit = execFileSync('git',
        ['rev-parse', '--verify', commitSha + '^{commit}'], options)
        .toString().trim()
      if (selectedCommit !== commitSha) return []
      result.unshift(commitSha)
    }
    distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'get_local_commits' }, monotonicNow() - startTime)
    return result
  } catch (err) {
    log.error('Get latest commits failed', err)
    incrementCountMetric(
      TELEMETRY_GIT_COMMAND_ERRORS,
      { command: 'get_local_commits', errorType: err.code, exitCode: err.status || err.errno }
    )
    return []
  }
}

/**
 * @param {string} baseCommit
 * @param {string | undefined} targetCommit
 * @param {{ nameOnly?: boolean, paths?: string[] }} [options]
 * @returns {string[]}
 */
function buildDiffFlags (baseCommit, targetCommit, options) {
  const flags = options?.nameOnly
    ? ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', baseCommit]
    : ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-renames', baseCommit]
  if (targetCommit) {
    flags.push(targetCommit)
  }
  if (!options?.nameOnly && options?.paths?.length) {
    flags.push('--', ...options.paths)
  }
  return flags
}

/**
 * @param {string} baseCommit
 * @param {string | undefined} targetCommit
 * @param {string | undefined} cwd
 * @param {{ remoteName?: string }} [options]
 */
function ensureDiffCommitsLocal (baseCommit, targetCommit, cwd, options) {
  const commits = targetCommit ? [baseCommit, targetCommit] : [baseCommit]
  let shallow
  let remoteName = options?.remoteName
  // Fetch the required snapshots explicitly; a depth-1 metadata fetch does not provide their ancestry.
  for (const commit of commits) {
    if (!hasLocalGitObject(commit, cwd)) {
      if (shallow === undefined) {
        // Use the current checkout state so a stale cache cannot shorten a complete clone.
        shallow = isShallowRepository(true, cwd)
      }
      if (!remoteName) {
        remoteName = getGitRemoteName(cwd)
      }
      fetchHeadCommitSha(commit, shallow, cwd, { remoteName, isLocal: false })
    }
  }
}

/**
 * @param {string} baseCommit
 * @param {string | undefined} targetCommit
 * @param {string | undefined} cwd
 * @param {{ remoteName?: string }} [options]
 */
async function ensureDiffCommitsLocalAsync (baseCommit, targetCommit, cwd, options) {
  const commits = targetCommit ? [baseCommit, targetCommit] : [baseCommit]
  const locality = await Promise.all(commits.map(commit => hasLocalGitObjectAsync(commit, cwd)))
  const missingCommits = commits.filter((_, index) => !locality[index])
  if (!missingCommits.length) return

  // Use the current checkout state so a stale cache cannot shorten a complete clone.
  const [shallow, remoteName] = await Promise.all([
    isShallowRepositoryAsync(true, cwd),
    options?.remoteName ? Promise.resolve(options.remoteName) : getGitRemoteNameAsync(cwd),
  ])
  for (const commit of missingCommits) {
    // eslint-disable-next-line no-await-in-loop -- Sequential fetches avoid Git shallow.lock contention.
    await fetchHeadCommitShaAsync(commit, shallow, cwd, { remoteName, isLocal: false })
  }
}

function getGitDiff (baseCommit, targetCommit, cwd, options) {
  if (!options?.skipFetchCheck) {
    ensureDiffCommitsLocal(baseCommit, targetCommit, cwd, options)
  }
  const flags = buildDiffFlags(baseCommit, targetCommit, options)
  return sanitizedExec(
    flags,
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'diff' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'diff' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'diff' } },
    false, // important not to trim or we'll lose the line breaks which we need to detect impacted tests
    { uncached: true, cwd, maxBuffer: GIT_DIFF_MAX_BUFFER, throwOnError: options?.throwOnError }
  )
}

/**
 * @param {string} baseCommit
 * @param {string | undefined} targetCommit
 * @param {string | undefined} cwd
 * @param {{
 *   nameOnly?: boolean,
 *   paths?: string[],
 *   remoteName?: string,
 *   skipFetchCheck?: boolean,
 *   throwOnError?: boolean,
 * }} [options]
 * @returns {Promise<string>}
 */
async function getGitDiffAsync (baseCommit, targetCommit, cwd, options) {
  if (!options?.skipFetchCheck) {
    await ensureDiffCommitsLocalAsync(baseCommit, targetCommit, cwd, options)
  }
  const flags = buildDiffFlags(baseCommit, targetCommit, options)
  return sanitizedExecAsync(
    flags,
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'diff' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'diff' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'diff' } },
    false,
    { uncached: true, cwd, maxBuffer: GIT_DIFF_MAX_BUFFER, throwOnError: options?.throwOnError }
  )
}

/**
 * @param {string} configOutput
 * @param {string[]} remoteNames
 * @returns {{ configuredRemote: string | undefined, trackingRemotes: Set<string> }}
 */
function parseRemoteConfig (configOutput, remoteNames) {
  let configuredRemote
  const trackingRemotes = new Set()

  for (const line of configOutput.split(/\r?\n/)) {
    if (!line) continue
    const separatorIndex = line.indexOf(' ')
    if (separatorIndex === -1) continue
    const key = line.slice(0, separatorIndex)
    const value = line.slice(separatorIndex + 1)
    if (key.toLowerCase() === 'clone.defaultremotename') {
      configuredRemote = value
    } else if (key.startsWith('branch.') && key.endsWith('.remote') && value && remoteNames.includes(value)) {
      trackingRemotes.add(value)
    }
  }
  return { configuredRemote, trackingRemotes }
}

/**
 * @param {string[]} remoteNames
 * @param {string | undefined} configuredRemote
 * @param {Set<string>} trackingRemotes
 */
function selectRemoteName (remoteNames, configuredRemote, trackingRemotes) {
  if (configuredRemote && remoteNames.includes(configuredRemote)) return configuredRemote
  if (trackingRemotes.size === 1) return trackingRemotes.values().next().value
  return remoteNames.includes('origin') ? 'origin' : remoteNames[0] || 'origin'
}

const REMOTE_CONFIG_REGEXP = String.raw`^(clone\.defaultremotename|branch\..*\.remote)$`

function getGitRemoteName (cwd) {
  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'get_remote_name' })
  const startTime = monotonicNow()
  try {
    const remotes = sanitizedExec(
      ['remote'],
      null,
      null,
      { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_remote_name' } },
      false,
      { uncached: true, cwd }
    )

    if (!remotes) return 'origin'

    const remoteNames = remotes.trim().split(/\r?\n/).filter(Boolean)
    if (!remoteNames.length) return 'origin'
    // Avoid extra symbolic-ref and git-config spawns for the common single-remote checkout.
    if (remoteNames.length === 1) return remoteNames[0]

    const branchRef = sanitizedExec(
      ['symbolic-ref', '--quiet', 'HEAD'],
      null,
      null,
      null,
      true,
      { expectedFailure: true, uncached: true, cwd } // Detached HEADs use the checkout-local fallback.
    )
    const branch = branchRef.replace(/^refs\/heads\//, '')

    if (branch) {
      // Read effective config so worktree and GIT_CONFIG_* overrides take precedence over local config.
      const branchRemote = sanitizedExec(
        ['config', '--get', `branch.${branch}.remote`],
        null,
        null,
        null,
        true,
        { expectedFailure: true, uncached: true, cwd }
      )
      if (branchRemote && branchRemote !== '.' && remoteNames.includes(branchRemote)) return branchRemote
    }

    const localConfig = sanitizedExec(
      ['config', '--local', '--get-regexp', REMOTE_CONFIG_REGEXP],
      null,
      null,
      null,
      false,
      { expectedFailure: true, uncached: true, cwd }
    )
    const parsed = parseRemoteConfig(localConfig, remoteNames)
    return selectRemoteName(remoteNames, parsed.configuredRemote, parsed.trackingRemotes)
  } finally {
    distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'get_remote_name' }, monotonicNow() - startTime)
  }
}

/**
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
async function getGitRemoteNameAsync (cwd) {
  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'get_remote_name' })
  const startTime = monotonicNow()
  try {
    const remotes = await sanitizedExecAsync(
      ['remote'],
      null,
      null,
      { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_remote_name' } },
      false,
      { uncached: true, cwd }
    )

    if (!remotes) return 'origin'

    const remoteNames = remotes.trim().split(/\r?\n/).filter(Boolean)
    if (!remoteNames.length) return 'origin'
    if (remoteNames.length === 1) return remoteNames[0]

    const branchRef = await sanitizedExecAsync(
      ['symbolic-ref', '--quiet', 'HEAD'],
      null,
      null,
      null,
      true,
      { expectedFailure: true, uncached: true, cwd }
    )
    const branch = branchRef.replace(/^refs\/heads\//, '')

    if (branch) {
      // Read effective config so worktree and GIT_CONFIG_* overrides take precedence over local config.
      const branchRemote = await sanitizedExecAsync(
        ['config', '--get', `branch.${branch}.remote`],
        null,
        null,
        null,
        true,
        { expectedFailure: true, uncached: true, cwd }
      )
      if (branchRemote && branchRemote !== '.' && remoteNames.includes(branchRemote)) return branchRemote
    }

    const localConfig = await sanitizedExecAsync(
      ['config', '--local', '--get-regexp', REMOTE_CONFIG_REGEXP],
      null,
      null,
      null,
      false,
      { expectedFailure: true, uncached: true, cwd }
    )
    const parsed = parseRemoteConfig(localConfig, remoteNames)
    return selectRemoteName(remoteNames, parsed.configuredRemote, parsed.trackingRemotes)
  } finally {
    distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'get_remote_name' }, monotonicNow() - startTime)
  }
}

function getSourceBranch (cwd) {
  return sanitizedExec(
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_source_branch' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_source_branch' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_source_branch' } },
    true, { cwd }
  )
}

/**
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
function getSourceBranchAsync (cwd) {
  return sanitizedExecAsync(
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_source_branch' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_source_branch' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_source_branch' } },
    true, { cwd }
  )
}

/**
 * @param {string} remoteName
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
async function getDefaultRemoteBranchAsync (remoteName, cwd) {
  const ref = await sanitizedExecAsync(
    ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remoteName}/HEAD`],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_default_branch' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_default_branch' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_default_branch' } },
    true,
    { expectedFailure: true, localOnly: true, cwd }
  )
  const prefix = `${remoteName}/`
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref
}

/**
 * @param {string} commitSha
 * @param {string} [cwd]
 * @returns {Promise<string[]>}
 */
async function getCommitParentsAsync (commitSha, cwd) {
  const commitObject = await sanitizedExecAsync(
    ['cat-file', 'commit', commitSha],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_commit_parents' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_commit_parents' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_commit_parents' } },
    false,
    { expectedFailure: true, localOnly: true, cwd }
  )
  const parents = []
  if (!commitObject) return parents
  for (const line of commitObject.split(/\r?\n/)) {
    if (!line) break
    if (line.startsWith('parent ')) {
      const parentSha = line.slice('parent '.length).trim()
      if (parentSha) parents.push(parentSha)
    }
  }
  return parents
}

/**
 * @param {string} ref
 * @param {string} [cwd]
 */
function getRevParse (ref, cwd) {
  return sanitizedExec(
    ['rev-parse', '--verify', ref + '^{commit}'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'rev_parse' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'rev_parse' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'rev_parse' } },
    true,
    { expectedFailure: true, localOnly: true, uncached: true, cwd }
  )
}

/**
 * @param {string} ref
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
function getRevParseAsync (ref, cwd) {
  return sanitizedExecAsync(
    ['rev-parse', '--verify', ref + '^{commit}'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'rev_parse' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'rev_parse' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'rev_parse' } },
    true,
    { expectedFailure: true, localOnly: true, uncached: true, cwd }
  )
}

/**
 * Checks whether tracked files have staged or unstaged changes relative to HEAD.
 * Fails closed (`true`) if Git status cannot be inspected so callers do not reuse stale caches.
 *
 * @param {string} [cwd]
 * @returns {Promise<boolean>}
 */
async function hasWorkingTreeChangesAsync (cwd) {
  try {
    const status = await sanitizedExecAsync(
      ['status', '--porcelain', '--untracked-files=no'],
      { name: TELEMETRY_GIT_COMMAND, tags: { command: 'status' } },
      { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'status' } },
      { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'status' } },
      true,
      { uncached: true, throwOnError: true, cwd }
    )
    return status.length > 0
  } catch {
    return true
  }
}

/**
 * Checks whether any shallow-boundary (0-parent grafted) commit lies in the symmetric
 * difference between `baseRef` and `targetRef`. When true on a shallow clone, a closer
 * common ancestor may still be hidden behind a shallow boundary.
 * Fails closed (`true`) if Git cannot inspect the commit range.
 *
 * @param {string} baseRef
 * @param {string} targetRef
 * @param {string} [cwd]
 * @returns {Promise<boolean>}
 */
async function hasShallowBoundaryInRangeAsync (baseRef, targetRef, cwd) {
  try {
    const output = await sanitizedExecAsync(
      ['rev-list', '--max-count=1', '--max-parents=0', `${baseRef}...${targetRef}`, '--'],
      { name: TELEMETRY_GIT_COMMAND, tags: { command: 'has_shallow_boundary' } },
      { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'has_shallow_boundary' } },
      { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'has_shallow_boundary' } },
      true,
      { localOnly: true, uncached: true, throwOnError: true, cwd }
    )
    return output.length > 0
  } catch {
    return true
  }
}

/**
 * @param {string} remoteHeads
 * @param {string[]} requestedBranches
 * @returns {string[]}
 */
function parseLsRemoteHeads (remoteHeads, requestedBranches) {
  if (!remoteHeads) return []
  const foundBranches = new Set()
  for (const line of remoteHeads.split(/\r?\n/)) {
    if (!line) continue
    const tabIndex = line.indexOf('\t')
    if (tabIndex === -1) continue
    const ref = line.slice(tabIndex + 1).trim()
    if (ref.startsWith('refs/heads/')) {
      foundBranches.add(ref.slice('refs/heads/'.length))
    }
  }
  return requestedBranches.filter(branch => foundBranches.has(branch))
}

/**
 * @param {string[]} branches
 * @param {string} remoteName
 * @param {boolean} shallow
 * @returns {string[]}
 */
function buildBranchFetchFlags (branches, remoteName, shallow) {
  const refspecs = branches.map(branch => `refs/heads/${branch}:refs/remotes/${remoteName}/${branch}`)
  return [
    'fetch',
    ...(shallow ? ['--depth=1', '--update-shallow'] : []),
    '--filter=blob:none',
    '--no-tags',
    '--recurse-submodules=no',
    '--no-write-fetch-head',
    remoteName,
    ...refspecs,
  ]
}

/**
 * @param {string[]} branches
 * @param {string} remoteName
 * @param {string} [cwd]
 * @param {{ existingRemoteBranches?: Set<string>, isShallow?: boolean }} [options]
 */
function checkAndFetchBranches (branches, remoteName, cwd, options) {
  const uniqueBranches = [...new Set(branches.filter(Boolean))]
  if (!uniqueBranches.length) return

  let missingBranches
  if (options?.existingRemoteBranches) {
    missingBranches = uniqueBranches.filter(branch => !options.existingRemoteBranches.has(branch))
  } else {
    missingBranches = []
    for (const branch of uniqueBranches) {
      try {
        sanitizedExec(
          ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${branch}`],
          { name: TELEMETRY_GIT_COMMAND, tags: { command: 'show_ref' } },
          { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'show_ref' } },
          { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'show_ref' } },
          true,
          { expectedFailure: true, throwOnError: true, uncached: true, cwd }
        )
      } catch {
        missingBranches.push(branch)
      }
    }
  }

  if (!missingBranches.length) return

  // Batch all missing branch probes into a single ls-remote round-trip.
  const remoteHeads = sanitizedExec(
    ['ls-remote', '--heads', remoteName, ...missingBranches.map(branch => `refs/heads/${branch}`)],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'ls_remote' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'ls_remote' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'ls_remote' } },
    false,
    { timeout: GIT_LS_REMOTE_TIMEOUT_MS, expectedFailure: true, cwd }
  )
  const existingOnRemote = parseLsRemoteHeads(remoteHeads, missingBranches)
  if (!existingOnRemote.length) return

  const shallow = options?.isShallow ?? isShallowRepository(true, cwd)
  sanitizedExec(
    buildBranchFetchFlags(existingOnRemote, remoteName, shallow),
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'fetch_branch' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'fetch_branch' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'fetch_branch' } },
    true,
    { timeout: GIT_FETCH_BRANCH_TIMEOUT_MS, expectedFailure: true, uncached: true, cwd }
  )
}

/**
 * @param {string[]} branches
 * @param {string} remoteName
 * @param {string} [cwd]
 * @param {{ existingRemoteBranches?: Set<string>, isShallow?: boolean }} [options]
 */
async function checkAndFetchBranchesAsync (branches, remoteName, cwd, options) {
  const uniqueBranches = [...new Set(branches.filter(Boolean))]
  if (!uniqueBranches.length) return

  let missingBranches
  if (options?.existingRemoteBranches) {
    missingBranches = uniqueBranches.filter(branch => !options.existingRemoteBranches.has(branch))
  } else {
    const checks = await Promise.all(uniqueBranches.map(async branch => {
      try {
        await sanitizedExecAsync(
          ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${branch}`],
          { name: TELEMETRY_GIT_COMMAND, tags: { command: 'show_ref' } },
          { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'show_ref' } },
          { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'show_ref' } },
          true,
          { expectedFailure: true, throwOnError: true, uncached: true, cwd }
        )
        return true
      } catch {
        return false
      }
    }))
    missingBranches = uniqueBranches.filter((_, index) => !checks[index])
  }

  if (!missingBranches.length) return

  const remoteHeads = await sanitizedExecAsync(
    ['ls-remote', '--heads', remoteName, ...missingBranches.map(branch => `refs/heads/${branch}`)],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'ls_remote' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'ls_remote' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'ls_remote' } },
    false,
    { timeout: GIT_LS_REMOTE_TIMEOUT_MS, expectedFailure: true, cwd }
  )
  const existingOnRemote = parseLsRemoteHeads(remoteHeads, missingBranches)
  if (!existingOnRemote.length) return

  const shallow = options?.isShallow ?? await isShallowRepositoryAsync(true, cwd)
  await sanitizedExecAsync(
    buildBranchFetchFlags(existingOnRemote, remoteName, shallow),
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'fetch_branch' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'fetch_branch' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'fetch_branch' } },
    true,
    { timeout: GIT_FETCH_BRANCH_TIMEOUT_MS, expectedFailure: true, uncached: true, cwd }
  )
}

function checkAndFetchBranch (branch, remoteName, cwd) {
  checkAndFetchBranches([branch], remoteName, cwd)
}

/**
 * @param {string} localBranches
 * @param {string} remoteName
 * @returns {string[]}
 */
function parseLocalBranches (localBranches, remoteName) {
  if (!localBranches) return []
  const remoteHead = `${remoteName}/HEAD`
  return localBranches.split(/\r?\n/).filter(branch => branch && branch !== remoteHead)
}

function getLocalBranches (remoteName, cwd) {
  const localBranches = sanitizedExec(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', `refs/remotes/${remoteName}`],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_local_branches' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_local_branches' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_local_branches' } },
    false, { uncached: true, cwd }
  )
  return parseLocalBranches(localBranches, remoteName)
}

/**
 * @param {string} remoteName
 * @param {string} [cwd]
 * @returns {Promise<string[]>}
 */
async function getLocalBranchesAsync (remoteName, cwd) {
  const localBranches = await sanitizedExecAsync(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', `refs/remotes/${remoteName}`],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_local_branches' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_local_branches' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_local_branches' } },
    false, { uncached: true, cwd }
  )
  return parseLocalBranches(localBranches, remoteName)
}

function getMergeBase (baseBranch, sourceBranch, cwd) {
  return sanitizedExec(
    ['merge-base', baseBranch, sourceBranch],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_merge_base' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_merge_base' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_merge_base' } },
    true, { cwd }
  )
}

/**
 * @param {string} baseBranch
 * @param {string} sourceBranch
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
function getMergeBaseAsync (baseBranch, sourceBranch, cwd) {
  return sanitizedExecAsync(
    ['merge-base', baseBranch, sourceBranch],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_merge_base' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_merge_base' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_merge_base' } },
    true, { uncached: true, cwd }
  )
}

/**
 * @param {string} counts
 * @returns {{ behind: number | null, ahead: number | null }}
 */
function parseCountsOutput (counts) {
  if (!counts) {
    return { behind: null, ahead: null }
  }
  const [behind, ahead] = counts.split(/\s+/).map(Number)
  return { behind, ahead }
}

function getCounts (sourceBranch, candidateBranch, cwd) {
  const counts = sanitizedExec(
    ['rev-list', '--left-right', '--count', `${candidateBranch}...${sourceBranch}`],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_counts' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_counts' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_counts' } },
    true, { cwd }
  )
  return parseCountsOutput(counts)
}

/**
 * @param {string} sourceBranch
 * @param {string} candidateBranch
 * @param {string} [cwd]
 * @returns {Promise<{ behind: number | null, ahead: number | null }>}
 */
async function getCountsAsync (sourceBranch, candidateBranch, cwd) {
  const counts = await sanitizedExecAsync(
    ['rev-list', '--left-right', '--count', `${candidateBranch}...${sourceBranch}`],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_counts' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_counts' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_counts' } },
    true, { uncached: true, cwd }
  )
  return parseCountsOutput(counts)
}

/**
 * @param {string[]} commitsToExclude
 * @param {string[]} commitsToInclude
 * @param {boolean} [allowLazyFetch] Allow a bounded retry to hydrate promised objects.
 * @param {string=} cwd
 */
function getCommitsRevList (commitsToExclude, commitsToInclude, allowLazyFetch = false, cwd) {
  let result

  const commitsToExcludeString = commitsToExclude.map(commit => `^${commit}`)

  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'get_objects' })
  const startTime = monotonicNow()
  const deadlineStart = Date.now()
  try {
    const env = allowLazyFetch
      ? getGitEnvironment()
      : { ...getGitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
    /** @type {import('node:child_process').ExecFileSyncOptions} */
    const options = { stdio: 'pipe', maxBuffer: GIT_REV_LIST_MAX_BUFFER, env }
    if (cwd) options.cwd = cwd
    if (allowLazyFetch) options.timeout = 5000
    result = execFileSync(
      'git',
      [
        'rev-list',
        '--objects',
        '--no-object-names',
        '--filter=blob:none',
        '--since="1 month ago"',
        '--max-count=1000',
        ...commitsToExcludeString,
        ...commitsToInclude,
      ],
      options)
      .toString()
      .split('\n')
      .filter(Boolean)
    const objects = new Set(result)
    // Only the first root can be the old selection prepended by getLatestCommits; other roots came from its window.
    const selectedCommit = commitsToInclude[0]
    if (validateGitCommitSha(selectedCommit) && !objects.has(selectedCommit) &&
      !commitsToExclude.includes(selectedCommit)) {
      if (allowLazyFetch) {
        options.timeout = 5000 - (Date.now() - deadlineStart)
        if (options.timeout <= 0) throw new Error('Git object hydration timed out')
      }
      const selectedObjects = execFileSync('git', [
        'rev-list', '--objects', '--no-object-names', '--filter=blob:none', '--max-count=1',
        ...commitsToExcludeString, selectedCommit,
      ], options).toString().split('\n').filter(Boolean)
      result = [...new Set([...result, ...selectedObjects])]
    }
  } catch (err) {
    result = null
    log.error('Get commits to upload failed', err)
    incrementCountMetric(
      TELEMETRY_GIT_COMMAND_ERRORS,
      { command: 'get_objects', errorType: err.code, exitCode: err.status || err.errno } // err.status might be null
    )
  }
  distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'get_objects' }, monotonicNow() - startTime)
  return result
}

function generatePackFilesForCommits (commitsToUpload, cwd) {
  let result = []
  const tmpFolder = os.tmpdir()

  if (!isDirectory(tmpFolder)) {
    // TODO: Do we need the stack trace for this error? If not, just log the string
    log.error(new Error('Provided path to generate packfiles is not a directory'))
    return []
  }

  // Use a hyphen-free UUID prefix so concurrent runs never share pack/idx paths in tmpdir or cwd
  // while keeping `<prefix>-<hash>.pack` compatible with uploadPackFile's filename stripping.
  const temporaryPath = path.join(tmpFolder, randomUUID().replaceAll('-', ''))

  incrementCountMetric(TELEMETRY_GIT_COMMAND, { command: 'pack_objects' })
  const startTime = monotonicNow()
  // Generates pack files to upload and
  // returns the ordered list of packfiles' paths
  function execGitPackObjects (targetPath) {
    /** @type {import('node:child_process').ExecFileSyncOptionsWithBufferEncoding} */
    const options = { stdio: 'pipe', input: commitsToUpload.join('\n'), env: getGitEnvironment() }
    if (cwd) options.cwd = cwd
    return legacyStorage.run({ noop: true }, () => execFileSync(
      'git',
      [
        'pack-objects',
        '--compression=9',
        '--max-pack-size=3m',
        targetPath,
      ],
      options
    )).toString().split('\n').filter(Boolean).map(commit => `${targetPath}-${commit}.pack`)
  }

  try {
    result = execGitPackObjects(temporaryPath)
  } catch (err) {
    log.debug('Git plugin error executing git pack-objects command, trying the working directory', err)
    /**
     * The generation of pack files in the temporary folder (from `os.tmpdir()`)
     * sometimes fails in certain CI setups with the error message
     * `unable to rename temporary pack file: Invalid cross-device link`.
     * The reason why is unclear.
     *
     * A workaround is to attempt to generate the pack files in `process.cwd()`.
     * While this works most of the times, it's not ideal since it affects the git status.
     * This workaround is intended to be temporary.
     *
     * TODO: fix issue and remove workaround.
     */
    try {
      const cwdPath = path.join(cwd || process.cwd(), randomUUID().replaceAll('-', ''))
      result = execGitPackObjects(cwdPath)
    } catch (err) {
      log.error('Git plugin error executing fallback git pack-objects command', err)
      incrementCountMetric(
        TELEMETRY_GIT_COMMAND_ERRORS,
        { command: 'pack_objects', exitCode: err.status || err.errno, errorType: err.code }
      )
    }
  }
  distributionMetric(TELEMETRY_GIT_COMMAND_MS, { command: 'pack_objects' }, monotonicNow() - startTime)

  return result
}

/**
 * Probes the Git worktree root without logging errors when Git is unavailable
 * or `cwd` is outside a worktree (for example, bare repos or inside `.git`).
 *
 * @param {string=} cwd
 */
function probeRepositoryRoot (cwd) {
  try {
    return sanitizedExec(
      ['rev-parse', '--show-toplevel'],
      null,
      null,
      null,
      true,
      { expectedFailure: true, throwOnError: true, uncached: true, cwd }
    )
  } catch {
    // Missing Git binary, bare repository, inside `.git`, or outside any repository.
  }
}

/**
 * Checks whether `cwd` can read a Git repository, including bare/mirror
 * repositories and paths inside `.git` where `--show-toplevel` fails.
 *
 * @param {string=} cwd
 */
function hasGitRepository (cwd) {
  try {
    return Boolean(sanitizedExec(
      ['rev-parse', '--git-dir'],
      null,
      null,
      null,
      true,
      { expectedFailure: true, throwOnError: true, uncached: true, cwd }
    ))
  } catch {
    return false
  }
}

function getRepositoryRoot (cwd) {
  return probeRepositoryRoot(cwd) ?? ''
}

/**
 * Reads the local checkout's current HEAD commit SHA and branch name without contacting any remote.
 *
 * @param {string} [cwd]
 * @returns {{ sha: string, branch: string } | null}
 */
function getLocalCheckoutIdentity (cwd) {
  const output = sanitizedExec(
    ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'],
    null,
    null,
    null,
    false,
    { uncached: true, localOnly: true, expectedFailure: true, cwd }
  )
  if (!output) return null
  const [sha = '', rawBranch = ''] = output.split(/\r?\n/)
  const trimmedSha = sha.trim()
  if (!trimmedSha) return null
  const trimmedBranch = rawBranch.trim()
  return {
    sha: trimmedSha,
    branch: trimmedBranch === 'HEAD' ? '' : trimmedBranch,
  }
}

/**
 * Returns the local checkout identity recorded when `metadata` was extracted, if any.
 *
 * @param {object | null | undefined} metadata
 * @returns {{ sha: string, branch: string } | undefined}
 */
function getRecordedCheckoutIdentity (metadata) {
  if (!metadata || typeof metadata !== 'object') return
  return checkoutIdentityByMetadata.get(metadata)
}

/**
 * Propagates a recorded local checkout identity from `source` to `target`.
 *
 * @param {object | null | undefined} target
 * @param {object | null | undefined} source
 */
function recordCheckoutIdentity (target, source) {
  if (!target || typeof target !== 'object' || !source || typeof source !== 'object') return
  const identity = checkoutIdentityByMetadata.get(source)
  if (identity) {
    checkoutIdentityByMetadata.set(target, identity)
  }
}

/**
 * Read mutable checkout metadata without the cache shared by CI jobs.
 * @param {string[]} flags
 * @param {boolean} [shouldTrim]
 * @param {string=} cwd
 */
function readCheckout (flags, shouldTrim = true, cwd) {
  return sanitizedExec(flags, null, null, null, shouldTrim, { uncached: true, cwd })
}

function getGitMetadata (ciMetadata) {
  const {
    commitSHA,
    branch,
    repositoryUrl,
    tag,
    commitMessage,
    authorName: ciAuthorName,
    authorEmail: ciAuthorEmail,
    ciWorkspacePath,
    headCommitSha,
    pullRequestBaseBranchSha,
    cwd,
  } = ciMetadata
  let gitRoot = probeRepositoryRoot(cwd)
  if (gitRoot === undefined) {
    if (!hasGitRepository(cwd)) {
      const tags = {
        [GIT_COMMIT_MESSAGE]: commitMessage || '',
        [GIT_BRANCH]: branch || '',
        [GIT_COMMIT_SHA]: commitSHA || '',
        [CI_WORKSPACE_PATH]: ciWorkspacePath || '',
      }
      if (tags[GIT_BRANCH] === 'HEAD') delete tags[GIT_BRANCH]

      const entries = [
        GIT_REPOSITORY_URL, filterSensitiveInfoFromRepository(repositoryUrl || ''),
        GIT_COMMIT_AUTHOR_NAME, ciAuthorName,
        GIT_COMMIT_AUTHOR_EMAIL, ciAuthorEmail,
        GIT_TAG, tag,
      ]
      for (let i = 0; i < entries.length; i += 2) {
        const value = entries[i + 1]
        if (value) {
          tags[entries[i]] = value
        }
      }
      return tags
    }
    gitRoot = cwd || ''
  }

  // With stdio: 'pipe', errors in this command will not be output to the parent process,
  // so if `git` is not present in the env, we won't show a warning to the user.
  const headIdentityFormat = '--format=%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI'
  const headShowFlags = ['show', '-s', '--no-show-signature']
  const rawHeadMetadata = commitMessage
    ? readCheckout([...headShowFlags, headIdentityFormat], true, gitRoot)
    : (readCheckout([...headShowFlags, `${headIdentityFormat}%x00%B`], false, gitRoot) ||
      readCheckout([...headShowFlags, headIdentityFormat], true, gitRoot))
  const [
    gitCommitSha = '',
    authorName = '',
    authorEmail = '',
    authorDate = '',
    committerName = '',
    committerEmail = '',
    committerDate = '',
    ...commitMessageParts
  ] = rawHeadMetadata.split('\0')

  const rawLocalBranch = branch ? '' : readCheckout(['rev-parse', '--abbrev-ref', 'HEAD'], true, gitRoot)
  const localCommitSha = gitCommitSha.trim()
  const tags = {
    [GIT_COMMIT_MESSAGE]: commitMessage || commitMessageParts.join('\0'),
    [GIT_BRANCH]: branch || rawLocalBranch,
    [GIT_COMMIT_SHA]: commitSHA || localCommitSha,
    [CI_WORKSPACE_PATH]: ciWorkspacePath || gitRoot,
  }

  if (gitRoot) {
    tags[GIT_CHECKOUT_ROOT] = gitRoot
    if (ciWorkspacePath) {
      let workspacePath = path.resolve(ciWorkspacePath)
      let checkoutPath = path.resolve(gitRoot)
      try {
        workspacePath = fs.realpathSync.native(workspacePath)
        checkoutPath = fs.realpathSync.native(checkoutPath)
      } catch {
        // A provider may report a host path that is not mounted in the test container.
      }
      if (workspacePath !== checkoutPath) tags[GIT_CHECKOUT_IS_CUSTOM] = 'true'
    }
  }

  if (tags[GIT_BRANCH] === 'HEAD') delete tags[GIT_BRANCH]

  let localTag = tag
  if (!localTag && !tags[GIT_BRANCH]) {
    const tagsAtHead = readCheckout(['tag', '--no-column', '--points-at', 'HEAD'], false, gitRoot)
      .trim().split(/\r?\n/).filter(Boolean)
    if (tagsAtHead.length === 1) localTag = tagsAtHead[0]
  }

  let cachedRemoteName
  const resolveRemoteName = () => {
    if (!cachedRemoteName) {
      cachedRemoteName = getGitRemoteName(gitRoot)
    }
    return cachedRemoteName
  }

  if (headCommitSha) {
    const shallow = isShallowRepository(true, gitRoot)
    const fetchedAtDepthOne = shallow &&
      fetchHeadCommitSha(headCommitSha, true, gitRoot, { remoteName: resolveRemoteName() })
    const headIdentityFlags = [
      'show',
      '-s',
      '--no-show-signature',
      '--format=%H%x00%aI%x00%an%x00%ae%x00%cI%x00%cn%x00%ce',
      headCommitSha,
    ]
    const headFlags = [
      'show',
      '-s',
      '--no-show-signature',
      '--format=%H%x00%aI%x00%an%x00%ae%x00%cI%x00%cn%x00%ce%x00%B',
      headCommitSha,
    ]
    // Only explicit, bounded fetches may contact the remote during head metadata recovery.
    const headOptions = { uncached: true, localOnly: true, cwd: gitRoot }
    const readHeadInfo = () => {
      try {
        return sanitizedExec(headFlags, null, null, null, false, { ...headOptions, throwOnError: true })
      } catch (err) {
        if (err?.code === 'ENOBUFS') {
          return sanitizedExec(headIdentityFlags, null, null, null, true, headOptions)
        }
        return ''
      }
    }
    let headInfo = readHeadInfo()
    if (!headInfo && (fetchedAtDepthOne || !shallow)) {
      fetchHeadCommitSha(headCommitSha, false, gitRoot, { remoteName: resolveRemoteName() })
      headInfo = readHeadInfo()
    }

    // Prepare a known diff base while the remote is available, unless impacted tests detection is disabled.
    const isImpactedTestsAllowed =
      getConfig().testOptimization?.DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED !== false
    if (
      shallow &&
      isImpactedTestsAllowed &&
      pullRequestBaseBranchSha &&
      !hasLocalGitObject(pullRequestBaseBranchSha, gitRoot)
    ) {
      fetchHeadCommitSha(pullRequestBaseBranchSha, true, gitRoot, {
        remoteName: resolveRemoteName(),
        isLocal: false,
      })
    }

    const [
      gitHeadCommitSha,
      headAuthorDate,
      headAuthorName,
      headAuthorEmail,
      headCommitterDate,
      headCommitterName,
      headCommitterEmail,
      ...headCommitMessageParts
    ] = headInfo.split('\0')

    if (gitHeadCommitSha) {
      tags[GIT_COMMIT_HEAD_AUTHOR_DATE] = headAuthorDate
      tags[GIT_COMMIT_HEAD_AUTHOR_EMAIL] = headAuthorEmail
      tags[GIT_COMMIT_HEAD_AUTHOR_NAME] = headAuthorName
      tags[GIT_COMMIT_HEAD_COMMITTER_DATE] = headCommitterDate
      tags[GIT_COMMIT_HEAD_COMMITTER_EMAIL] = headCommitterEmail
      tags[GIT_COMMIT_HEAD_COMMITTER_NAME] = headCommitterName
      tags[GIT_COMMIT_HEAD_MESSAGE] = headCommitMessageParts.join('\0')
    }
  }

  const entries = [
    GIT_REPOSITORY_URL,
    filterSensitiveInfoFromRepository(repositoryUrl || getRepositoryUrl(gitRoot, cachedRemoteName)),
    GIT_COMMIT_AUTHOR_DATE, authorDate,
    GIT_COMMIT_AUTHOR_NAME, ciAuthorName || authorName,
    GIT_COMMIT_AUTHOR_EMAIL, ciAuthorEmail || authorEmail,
    GIT_COMMIT_COMMITTER_DATE, committerDate,
    GIT_COMMIT_COMMITTER_NAME, committerName,
    GIT_COMMIT_COMMITTER_EMAIL, committerEmail,
    GIT_TAG, localTag,
  ]

  for (let i = 0; i < entries.length; i += 2) {
    const value = entries[i + 1]
    if (value) {
      tags[entries[i]] = value
    }
  }

  if (localCommitSha) {
    checkoutIdentityByMetadata.set(tags, {
      sha: localCommitSha,
      branch: rawLocalBranch === 'HEAD' ? '' : rawLocalBranch,
    })
  }

  return tags
}

function getGitInformationDiscrepancy (cwd) {
  if (!hasGitRepository(cwd)) {
    return { gitRepositoryUrl: '', gitCommitSHA: '' }
  }

  const gitRepositoryUrl = getRepositoryUrl(cwd)

  const gitCommitSHA = sanitizedExec(
    ['rev-parse', 'HEAD'],
    { name: TELEMETRY_GIT_COMMAND, tags: { command: 'get_commit_sha' } },
    { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'get_commit_sha' } },
    { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'get_commit_sha' } },
    true,
    { uncached: true, cwd }
  )

  return { gitRepositoryUrl, gitCommitSHA }
}

/**
 * @param {string} sha
 * @param {string=} cwd
 */
function hasLocalGitObject (sha, cwd) {
  return legacyStorage.run({ noop: true }, () => {
    try {
      /** @type {import('node:child_process').ExecFileSyncOptionsWithBufferEncoding} */
      const options = {
        stdio: 'pipe',
        // Older Git versions ignore GIT_NO_LAZY_FETCH, so also disallow transports for this local-only probe.
        env: { ...getGitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
      }
      if (cwd) options.cwd = cwd
      execFileSync('git', ['cat-file', '-e', sha], options)
      return true
    } catch {
      return false
    }
  })
}

/**
 * @param {string} sha
 * @param {string} [cwd]
 * @returns {Promise<boolean>}
 */
function hasLocalGitObjectAsync (sha, cwd) {
  return legacyStorage.run({ noop: true }, async () => {
    try {
      /** @type {import('node:child_process').ExecFileOptions} */
      const options = {
        env: { ...getGitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
      }
      if (cwd) options.cwd = cwd
      await execFileAsync('git', ['cat-file', '-e', sha], options)
      return true
    } catch {
      return false
    }
  })
}

function fetchHeadCommitSha (headSha, useDepth = true, cwd, options) {
  const remoteName = options?.remoteName || getGitRemoteName(cwd)
  // Existing heads retain the original repair/history behavior; a failed bounded fetch also retries that path.
  const isLocal = options?.isLocal ?? hasLocalGitObject(headSha, cwd)
  const depths = useDepth && !isLocal ? [true, false] : [false]
  for (let i = 0; i < depths.length; i++) {
    const shallow = depths[i]
    const isLastAttempt = i === depths.length - 1
    try {
      sanitizedExec(
        [
          'fetch',
          ...(shallow ? ['--depth=1'] : []),
          '--update-shallow',
          '--filter=blob:none',
          '--recurse-submodules=no',
          '--no-write-fetch-head',
          remoteName,
          headSha,
        ],
        { name: TELEMETRY_GIT_COMMAND, tags: { command: 'fetch_head_commit_sha' } },
        { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'fetch_head_commit_sha' } },
        isLastAttempt ? { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'fetch_head_commit_sha' } } : null,
        true,
        { uncached: true, throwOnError: true, timeout: 5000, cwd }
      )
      return shallow
    } catch {
      // sanitizedExec records the failure; retry without a depth limit if the bounded fetch failed.
    }
  }
  return false
}

/**
 * @param {string} headSha
 * @param {boolean} [useDepth]
 * @param {string} [cwd]
 * @param {{ remoteName?: string, isLocal?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function fetchHeadCommitShaAsync (headSha, useDepth = true, cwd, options) {
  const remoteName = options?.remoteName || await getGitRemoteNameAsync(cwd)
  const isLocal = options?.isLocal ?? await hasLocalGitObjectAsync(headSha, cwd)
  const depths = useDepth && !isLocal ? [true, false] : [false]
  for (let i = 0; i < depths.length; i++) {
    const shallow = depths[i]
    const isLastAttempt = i === depths.length - 1
    try {
      // eslint-disable-next-line no-await-in-loop -- Fallback fetch runs only when the bounded fetch fails.
      await sanitizedExecAsync(
        [
          'fetch',
          ...(shallow ? ['--depth=1'] : []),
          '--update-shallow',
          '--filter=blob:none',
          '--recurse-submodules=no',
          '--no-write-fetch-head',
          remoteName,
          headSha,
        ],
        { name: TELEMETRY_GIT_COMMAND, tags: { command: 'fetch_head_commit_sha' } },
        { name: TELEMETRY_GIT_COMMAND_MS, tags: { command: 'fetch_head_commit_sha' } },
        isLastAttempt ? { name: TELEMETRY_GIT_COMMAND_ERRORS, tags: { command: 'fetch_head_commit_sha' } } : null,
        true,
        { uncached: true, throwOnError: true, timeout: 5000, cwd }
      )
      return shallow
    } catch {
      // sanitizedExecAsync records the failure; retry without a depth limit if the bounded fetch failed.
    }
  }
  return false
}

module.exports = {
  getGitMetadata,
  getLatestCommits,
  getRepositoryUrl,
  generatePackFilesForCommits,
  getCommitsRevList,
  GIT_REV_LIST_MAX_BUFFER,
  GIT_DIFF_MAX_BUFFER,
  isShallowRepository,
  isShallowRepositoryAsync,
  unshallowRepository,
  isGitAvailable,
  getGitInformationDiscrepancy,
  getGitDiff,
  getGitDiffAsync,
  getGitRemoteName,
  getGitRemoteNameAsync,
  getDefaultRemoteBranchAsync,
  getCommitParentsAsync,
  getRevParse,
  getRevParseAsync,
  hasWorkingTreeChangesAsync,
  hasShallowBoundaryInRangeAsync,
  getSourceBranch,
  getSourceBranchAsync,
  checkAndFetchBranch,
  checkAndFetchBranches,
  checkAndFetchBranchesAsync,
  getLocalBranches,
  getLocalBranchesAsync,
  getMergeBase,
  getMergeBaseAsync,
  getCounts,
  getCountsAsync,
  hasLocalGitObject,
  hasLocalGitObjectAsync,
  fetchHeadCommitSha,
  fetchHeadCommitShaAsync,
  getLocalCheckoutIdentity,
  getRecordedCheckoutIdentity,
  getRepositoryRoot,
  hasGitRepository,
  recordCheckoutIdentity,
}
