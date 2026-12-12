'use strict'

const fs = require('fs')
const path = require('path')

const getConfig = require('../../../config')
const { EVP_SUBDOMAIN_HEADER_NAME } = require('../../../evp_proxy/constants')
const { joinEVPProxyPath } = require('../../../evp_proxy/path')
const FormData = require('../../../exporters/common/form-data')
const request = require('../../../exporters/common/request')

const log = require('../../../log')
const { validateGitRepositoryUrl, validateGitCommitSha } = require('../../../plugins/util/user-provided-git')
const { filterSensitiveInfoFromRepository } = require('../../../plugins/util/url')
const { getSegment } = require('../../../util')
const {
  getLatestCommits,
  hasGitRepository,
  getRepositoryUrl,
  generatePackFilesForCommits,
  getCommitsRevList,
  isShallowRepository,
  unshallowRepository,
  fetchHeadCommitSha,
  isGitAvailable,
} = require('../../../plugins/util/git')

const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS,
  TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS_MS,
  TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS_ERRORS,
  TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_NUM,
  TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES,
  TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_MS,
  TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_ERRORS,
  TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_BYTES,
} = require('../../../ci-visibility/telemetry')

/** @typedef {{ isEvpProxy: boolean, evpProxyPrefix: string }} EvpProxyConfiguration */
/** @typedef {EvpProxyConfiguration & { url: URL, repositoryUrl: string, gitRoot?: string }} GitUploadTarget */

const isValidSha1 = (sha) => /^[0-9a-f]{40}$/.test(sha)
const isValidSha256 = (sha) => /^[0-9a-f]{64}$/.test(sha)

function validateCommits (commits) {
  return commits.map(({ id: commitSha, type }) => {
    if (type !== 'commit') {
      throw new Error('Invalid commit type response')
    }
    if (isValidSha1(commitSha) || isValidSha256(commitSha)) {
      return commitSha.replaceAll(/[^0-9a-f]+/g, '')
    }
    throw new Error('Invalid commit format')
  })
}

function getCommonRequestOptions (url) {
  return {
    bypassInterceptors: true,
    method: 'POST',
    headers: {
      'dd-api-key': getConfig().DD_API_KEY,
    },
    timeout: 15_000,
    url,
  }
}

/**
 * This function posts the SHAs of the commits of the last month
 * The response are the commits for which the backend already has information
 * This response is used to know which commits can be ignored from there on
 *
 * @param {GitUploadTarget & { latestCommits: string[] }} options
 * @param {(error: Error | null, commitsToUpload?: string[]) => void} callback
 */
function getCommitsToUpload ({ url, repositoryUrl, latestCommits, isEvpProxy, evpProxyPrefix, gitRoot }, callback) {
  const commonOptions = getCommonRequestOptions(url)

  const options = {
    ...commonOptions,
    headers: {
      ...commonOptions.headers,
      'Content-Type': 'application/json',
    },
    path: '/api/v2/git/repository/search_commits',
  }

  if (isEvpProxy) {
    options.path = joinEVPProxyPath(evpProxyPrefix, '/api/v2/git/repository/search_commits')
    options.headers[EVP_SUBDOMAIN_HEADER_NAME] = 'api'
    delete options.headers['dd-api-key']
  }

  const localCommitData = JSON.stringify({
    meta: {
      repository_url: repositoryUrl,
    },
    data: latestCommits.map(commit => ({
      id: commit,
      type: 'commit',
    })),
  })

  incrementCountMetric(TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS)
  const startTime = monotonicNow()
  request(localCommitData, options, (err, response, statusCode) => {
    distributionMetric(TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS_MS, {}, monotonicNow() - startTime)
    if (err) {
      incrementCountMetric(TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS_ERRORS, { statusCode })
      const error = new Error(`Error fetching commits to exclude: ${err.message}`)
      return callback(error)
    }
    let alreadySeenCommits
    try {
      alreadySeenCommits = validateCommits(JSON.parse(response).data)
    } catch (e) {
      incrementCountMetric(TELEMETRY_GIT_REQUESTS_SEARCH_COMMITS_ERRORS, { errorType: 'network' })
      return callback(new Error(`Can't parse commits to exclude response: ${e.message}`))
    }
    log.debug('There are %s commits to exclude.', alreadySeenCommits.length)
    const commitsToInclude = latestCommits.filter((commit) => !alreadySeenCommits.includes(commit))
    log.debug('There are %s commits to include.', commitsToInclude.length)

    if (!commitsToInclude.length) {
      return callback(null, [])
    }

    let commitsToUpload = getCommitsRevList(alreadySeenCommits, commitsToInclude, false, gitRoot)
    // Partial clones may need promised trees; only hydrate them when recovery is enabled, with a bounded retry.
    if (commitsToUpload === null && getConfig().testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED) {
      commitsToUpload = getCommitsRevList(alreadySeenCommits, commitsToInclude, true, gitRoot)
    }

    if (commitsToUpload === null) {
      return callback(new Error('git rev-list failed'))
    }

    callback(null, commitsToUpload)
  })
}

/**
 * This function uploads a git packfile
 *
 * @param {GitUploadTarget & { packFileToUpload: string, headCommit: string }} options
 * @param {(error: Error | null, uploadSize?: number) => void} callback
 */
function uploadPackFile ({ url, isEvpProxy, evpProxyPrefix, packFileToUpload, repositoryUrl, headCommit }, callback) {
  const form = new FormData()

  const pushedSha = JSON.stringify({
    data: {
      id: headCommit,
      type: 'commit',
    },
    meta: {
      repository_url: repositoryUrl,
    },
  })

  form.append('pushedSha', pushedSha, { contentType: 'application/json' })

  try {
    const packFileContent = fs.readFileSync(packFileToUpload)
    // The original filename includes a random prefix, so we remove it here
    const filename = getSegment(path.basename(packFileToUpload), '-', 1)
    form.append('packfile', packFileContent, {
      filename,
      contentType: 'application/octet-stream',
    })
  } catch {
    callback(new Error(`Could not read "${packFileToUpload}"`))
    return
  }

  const commonOptions = getCommonRequestOptions(url)

  const options = {
    ...commonOptions,
    path: '/api/v2/git/repository/packfile',
    headers: {
      ...commonOptions.headers,
      ...form.getHeaders(),
    },
  }

  if (isEvpProxy) {
    options.path = joinEVPProxyPath(evpProxyPrefix, '/api/v2/git/repository/packfile')
    options.headers[EVP_SUBDOMAIN_HEADER_NAME] = 'api'
    delete options.headers['dd-api-key']
  }

  incrementCountMetric(TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES)

  const uploadSize = form.size()

  const startTime = monotonicNow()
  request(form, options, (err, _, statusCode) => {
    distributionMetric(TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_MS, {}, monotonicNow() - startTime)
    if (err) {
      incrementCountMetric(TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_ERRORS, { statusCode })
      const error = new Error(`Could not upload packfiles: status code ${statusCode}: ${err.message}`)
      return callback(error, uploadSize)
    }
    callback(null, uploadSize)
  })
}

/**
 * Removes temporary packfiles and their companion index files after upload completes or fails.
 *
 * @param {string[]} packFiles
 */
function cleanupPackFiles (packFiles) {
  for (const packFile of new Set(packFiles)) {
    const filesToRemove = packFile.endsWith('.pack')
      ? [packFile, `${packFile.slice(0, -5)}.idx`]
      : [packFile]

    for (const filePath of filesToRemove) {
      try {
        fs.rmSync(filePath, { force: true })
      } catch (err) {
        log.debug('Failed to clean up temporary packfile %s: %s', filePath, err.message)
      }
    }
  }
}

function generateAndUploadPackFiles ({
  url,
  isEvpProxy,
  evpProxyPrefix,
  commitsToUpload,
  repositoryUrl,
  headCommit,
  gitRoot,
}, callback) {
  log.debug('There are %s commits to upload', commitsToUpload.length)

  const packFilesToUpload = generatePackFilesForCommits(commitsToUpload, gitRoot)

  log.debug('Uploading %s packfiles.', packFilesToUpload.length)

  if (!packFilesToUpload.length) {
    return callback(new Error('Failed to generate packfiles'))
  }

  distributionMetric(TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_NUM, {}, packFilesToUpload.length)
  let packFileIndex = 0
  let totalUploadedBytes = 0
  // This uploads packfiles sequentially
  const uploadPackFileCallback = (err, byteLength) => {
    totalUploadedBytes += byteLength
    if (err || packFileIndex === packFilesToUpload.length) {
      distributionMetric(TELEMETRY_GIT_REQUESTS_OBJECT_PACKFILES_BYTES, {}, totalUploadedBytes)
      cleanupPackFiles(packFilesToUpload)
      return callback(err)
    }
    return uploadPackFile(
      {
        packFileToUpload: packFilesToUpload[packFileIndex++],
        url,
        isEvpProxy,
        evpProxyPrefix,
        repositoryUrl,
        headCommit,
      },
      uploadPackFileCallback
    )
  }

  uploadPackFile(
    {
      packFileToUpload: packFilesToUpload[packFileIndex++],
      url,
      isEvpProxy,
      evpProxyPrefix,
      repositoryUrl,
      headCommit,
    },
    uploadPackFileCallback
  )
}

/**
 * This function uploads git metadata to CI Visibility's backend.
 *
 * @param {URL} url
 * @param {EvpProxyConfiguration} evpProxyConfiguration
 * @param {string | undefined} configRepositoryUrl repository URL from the configuration, if set
 * @param {(error?: Error | null) => void} callback
 * @param {string=} configCommitSha
 * @param {string=} gitRoot
 * @param {() => void} [onHistoryReady] Called once any shallow-history recovery has finished (before packfile upload)
 */
function sendGitMetadata (url, { isEvpProxy, evpProxyPrefix }, configRepositoryUrl, callback,
  configCommitSha, gitRoot = process.cwd(), onHistoryReady) {
  let historyReadyCalled = false
  const notifyHistoryReady = () => {
    if (historyReadyCalled) return
    historyReadyCalled = true
    onHistoryReady?.()
  }
  const done = (err) => {
    notifyHistoryReady()
    callback(err)
  }

  if (!isGitAvailable()) {
    return done(new Error('Git is not available'))
  }
  if (!hasGitRepository(gitRoot)) {
    return done(Object.assign(new Error('Selected Git commit is unavailable'), {
      code: 'ERR_GIT_COMMIT_UNAVAILABLE',
    }))
  }
  let repositoryUrl = configRepositoryUrl
  if (!repositoryUrl) {
    repositoryUrl = getRepositoryUrl(gitRoot)
  }

  repositoryUrl = filterSensitiveInfoFromRepository(repositoryUrl)
  log.debug('Uploading git history for repository', repositoryUrl)

  if (!repositoryUrl || !validateGitRepositoryUrl(repositoryUrl)) {
    return done(new Error('Repository URL is empty'))
  }

  let latestCommits = getLatestCommits(configCommitSha, gitRoot)
  let recoveredSelectedCommit = false
  const unshallowEnabled = getConfig().testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED
  if (!latestCommits.length && unshallowEnabled &&
    validateGitCommitSha(configCommitSha)) {
    if (isShallowRepository(true, gitRoot)) unshallowRepository(false, configCommitSha, gitRoot)
    else fetchHeadCommitSha(configCommitSha, false, gitRoot)
    latestCommits = getLatestCommits(configCommitSha, gitRoot)
    recoveredSelectedCommit = true
  }
  if (!latestCommits.length) {
    return done(Object.assign(new Error('Selected Git commit is unavailable'), {
      code: 'ERR_GIT_COMMIT_UNAVAILABLE',
    }))
  }
  if (recoveredSelectedCommit || !unshallowEnabled || !isShallowRepository(false, gitRoot)) {
    notifyHistoryReady()
  }
  log.debug('There were %s commits since last month.', latestCommits.length)

  const getOnFinishGetCommitsToUpload = (hasCheckedShallow) => (err, commitsToUpload) => {
    if (err) {
      return done(err)
    }

    if (!commitsToUpload.length) {
      log.debug('No commits to upload')
      return done(null)
    }

    // If it has already unshallowed, unshallowing is disabled, or the clone is not shallow, we move on
    if (
      hasCheckedShallow ||
      !getConfig().testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED ||
      !isShallowRepository(false, gitRoot)
    ) {
      notifyHistoryReady()
      const headCommit = configCommitSha || latestCommits[0]
      return generateAndUploadPackFiles({
        url,
        isEvpProxy,
        evpProxyPrefix,
        commitsToUpload,
        repositoryUrl,
        headCommit,
        gitRoot,
      }, done)
    }
    // Otherwise we unshallow and get commits to upload again
    log.debug('It is shallow clone, unshallowing...')
    unshallowRepository(false, configCommitSha, gitRoot)
    notifyHistoryReady()

    // The latest commits change after unshallowing
    latestCommits = getLatestCommits(configCommitSha, gitRoot)
    getCommitsToUpload({
      url,
      repositoryUrl,
      latestCommits,
      isEvpProxy,
      evpProxyPrefix,
      gitRoot,
    }, getOnFinishGetCommitsToUpload(true))
  }

  getCommitsToUpload({
    url,
    repositoryUrl,
    latestCommits,
    isEvpProxy,
    evpProxyPrefix,
    gitRoot,
  }, getOnFinishGetCommitsToUpload(recoveredSelectedCommit))
}

module.exports = {
  sendGitMetadata,
}
