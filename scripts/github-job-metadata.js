'use strict'

const { readdirSync, readFileSync } = require('node:fs')
const path = require('node:path')

const WELL_KNOWN_DIAG_DIRS_UNIX = [
  '/home/runner/actions-runner/*/_diag',
  '/home/runner/actions-runner/*/*/_diag',
  '/home/runner/actions-runner/_diag',
  '/opt/actions-runner/_diag',
]

const WELL_KNOWN_DIAG_DIRS_WIN = [
  'C:/actions-runner/*/_diag',
  'C:/actions-runner/*/*/_diag',
  'C:/actions-runner/_diag',
]

const JOB_ID_REGEX = /"job":\s*\{[\s\S]*?"v"\s*:\s*(\d+)(?:\.0)?/
const JOB_DISPLAY_NAME_REGEX = /"jobDisplayName":\s*"((?:[^"\\]|\\.)*)"/

/**
 * @param {string} raw
 */
function parseJsonString (raw) {
  try {
    return /** @type {string} */ (JSON.parse(`"${raw}"`))
  } catch {
    // Ignore malformed JSON string escapes in diagnostic logs.
  }
}

/**
 * @param {string | undefined} runnerTemp
 * @returns {string[]}
 */
function diagnosticDirsFromEnv (runnerTemp) {
  if (!runnerTemp) return []

  // RUNNER_TEMP is typically <runnerRoot>/_work/_temp.
  let runnerRoot = path.resolve(runnerTemp, '..', '..').replaceAll(path.sep, '/')
  while (runnerRoot.endsWith('/')) runnerRoot = runnerRoot.slice(0, -1)
  return [
    `${runnerRoot}/actions-runner/_diag`,
    `${runnerRoot}/actions-runner/*/_diag`,
    `${runnerRoot}/actions-runner/*/*/_diag`,
    `${runnerRoot}/_diag`,
    `${runnerRoot}/*/_diag`,
    `${runnerRoot}/*/*/_diag`,
  ]
}

/**
 * Expand single-segment `*` wildcards (no `**`) into concrete directories.
 *
 * @param {string} pattern
 * @returns {string[]}
 */
function expandPattern (pattern) {
  const parts = pattern.split(/[/\\]/)
  const wildcardIdx = parts.indexOf('*')
  if (wildcardIdx === -1) return [pattern]

  let prefix = parts.slice(0, wildcardIdx).join('/') || '/'
  if (/^[A-Za-z]:$/.test(prefix)) prefix += '/'
  /** @type {string[]} */
  const results = []

  /**
   * @param {string} dir
   * @param {number} segIdx
   */
  function walk (dir, segIdx) {
    if (segIdx === parts.length) {
      results.push(dir)
      return
    }
    const seg = parts[segIdx]
    if (seg !== '*') {
      walk(path.join(dir, seg), segIdx + 1)
      return
    }
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          walk(path.join(dir, entry.name), segIdx + 1)
        }
      }
    } catch {
      // Missing or unreadable runner directories are expected across layouts.
    }
  }

  walk(prefix, wildcardIdx)
  return results
}

/**
 * @param {string[]} patterns
 * @returns {string[]}
 */
function findWorkerLogFiles (patterns) {
  const seen = new Set()
  /** @type {Array<{ name: string, filePath: string }>} */
  const candidates = []

  for (const pattern of patterns) {
    for (const dir of expandPattern(pattern)) {
      const resolvedDir = path.resolve(dir)
      if (seen.has(resolvedDir)) continue
      seen.add(resolvedDir)

      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.startsWith('Worker_') && entry.name.endsWith('.log')) {
            candidates.push({ name: entry.name, filePath: path.join(dir, entry.name) })
          }
        }
      } catch {
        // Directory does not exist or is unreadable; continue to the next candidate.
      }
    }
  }

  candidates.sort((a, b) => b.name.localeCompare(a.name))
  return candidates.map(candidate => candidate.filePath)
}

/**
 * @param {string} content
 * @returns {{ jobId: string | undefined, jobDisplayName: string | undefined }}
 */
function parseMetadataFromLog (content) {
  const rawDisplayName = JOB_DISPLAY_NAME_REGEX.exec(content)?.[1]
  return {
    jobId: JOB_ID_REGEX.exec(content)?.[1],
    jobDisplayName: rawDisplayName ? parseJsonString(rawDisplayName) : undefined,
  }
}

/**
 * @param {string[]} logFiles
 * @param {string | undefined} orchestrationId
 * @returns {{ jobId: string | undefined, jobDisplayName: string | undefined }}
 */
function readMetadataFromWorkerLogs (logFiles, orchestrationId) {
  /** @type {{ jobId: string | undefined, jobDisplayName: string | undefined } | undefined} */
  let fallbackWithJobId
  /** @type {{ jobId: string | undefined, jobDisplayName: string | undefined } | undefined} */
  let fallbackDisplayOnly
  const orchestrationNeedle = orchestrationId ? JSON.stringify(orchestrationId) : undefined

  for (const filePath of logFiles) {
    let content
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }

    if (orchestrationNeedle && content.includes('"system.orchestrationId"') && content.includes(orchestrationNeedle)) {
      return parseMetadataFromLog(content)
    }

    if (!fallbackWithJobId) {
      const parsed = parseMetadataFromLog(content)
      if (parsed.jobId) {
        fallbackWithJobId = parsed
        if (!orchestrationNeedle) break
      } else if (parsed.jobDisplayName && !fallbackDisplayOnly) {
        fallbackDisplayOnly = parsed
      }
    }
  }

  return fallbackWithJobId ?? fallbackDisplayOnly ?? { jobId: undefined, jobDisplayName: undefined }
}

/**
 * Resolve the current GitHub Actions job's numeric check run ID and display name from environment
 * variables, falling back to the runner's `_diag/Worker_*.log` files. Kept standalone (no imports
 * from `packages/dd-trace`) so `.mochamultireporterrc.js` can run before tests load the tracer.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string, fallbackDiagDirs?: string[] }} [options]
 * @returns {{ jobId: string | undefined, jobDisplayName: string | undefined }}
 */
function getGithubJobMetadata (env, options = {}) {
  if (!env.GITHUB_ACTIONS && !env.GITHUB_ACTION) {
    return { jobId: undefined, jobDisplayName: undefined }
  }

  const envJobId = env.JOB_CHECK_RUN_ID || undefined
  const envJobDisplayName = env.DD_GITHUB_JOB_NAME || undefined
  if (envJobId && envJobDisplayName) {
    return { jobId: envJobId, jobDisplayName: envJobDisplayName }
  }

  const platform = options.platform ?? process.platform
  const fallbackDiagDirs = options.fallbackDiagDirs ?? (
    platform === 'win32' ? WELL_KNOWN_DIAG_DIRS_WIN : WELL_KNOWN_DIAG_DIRS_UNIX
  )
  const logFiles = findWorkerLogFiles([
    ...diagnosticDirsFromEnv(env.RUNNER_TEMP),
    ...fallbackDiagDirs,
  ])
  const diag = readMetadataFromWorkerLogs(logFiles, env.ACTIONS_ORCHESTRATION_ID)

  return {
    jobId: envJobId ?? diag.jobId,
    jobDisplayName: envJobDisplayName ?? diag.jobDisplayName,
  }
}

module.exports = { getGithubJobMetadata }
