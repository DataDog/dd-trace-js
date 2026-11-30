'use strict'

const fs = require('node:fs')
const path = require('node:path')

const jest = require('jest')

function hasTopLevelAlternation (pattern) {
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')' && depth > 0) depth--
    else if (ch === '|' && depth === 0) return true
  }
  return false
}

function resolveJestRoots (testsToRun) {
  if (process.env.ENABLE_CODE_COVERAGE || process.env.SETUP_FILES_AFTER_ENV) {
    return undefined
  }
  if (!testsToRun) {
    return [path.join(__dirname, 'test')]
  }
  const normalized = testsToRun.replace(/^ci-visibility\//, '')
  if (hasTopLevelAlternation(normalized)) {
    return undefined
  }
  const match = normalized.match(/^([a-zA-Z0-9._-]+)\//)
  if (!match) {
    return undefined
  }
  const candidate = path.join(__dirname, match[1])
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    return [candidate]
  }
  return undefined
}

function getJestRunArgs (options) {
  const args = [
    '--no-cache',
    '--runInBand',
  ]

  if (process.env.USE_CONFIG_FILE) {
    args.push('--config', require.resolve('../config-jest.js'))
  } else {
    args.push(
      '--rootDir', process.cwd(),
      '--testPathIgnorePatterns', options.testPathIgnorePatterns.join('|'),
      '--modulePathIgnorePatterns', options.modulePathIgnorePatterns.join('|'),
      '--testRegex', options.testRegex.source,
      '--testRunner', options.testRunner,
      '--testEnvironment', options.testEnvironment
    )
  }

  if (options.coverage) {
    args.push('--coverage')
  }
  if (options.collectCoverageFrom) {
    for (const coveragePattern of options.collectCoverageFrom) {
      args.push(`--collectCoverageFrom=${coveragePattern}`)
    }
  }
  if (options._) {
    args.push(...options._)
  }
  if (options.coverageReporters) {
    for (const coverageReporter of options.coverageReporters) {
      args.push(`--coverageReporters=${coverageReporter}`)
    }
  }
  if (options.randomize) {
    args.push('--randomize', `--seed=${options.seed}`, '--showSeed')
  }
  if (options.testSequencer) {
    args.push('--testSequencer', options.testSequencer)
  }

  return args
}

const options = {
  projects: [__dirname],
  testPathIgnorePatterns: ['/node_modules/'],
  modulePathIgnorePatterns: ['<rootDir>/\\.bun/'],
  cache: false,
  watchman: false,
  testRegex: process.env.TESTS_TO_RUN ? new RegExp(process.env.TESTS_TO_RUN) : /test\/ci-visibility-test/,
  coverage: !!process.env.ENABLE_CODE_COVERAGE,
  runInBand: true,
  shard: process.env.TEST_SHARD || undefined,
  setupFilesAfterEnv: process.env.SETUP_FILES_AFTER_ENV ? process.env.SETUP_FILES_AFTER_ENV.split(',') : [],
  testRunner: 'jest-circus/runner',
  testEnvironment: 'node',
}

const roots = resolveJestRoots(process.env.TESTS_TO_RUN)
if (roots) {
  options.roots = roots
}

if (!options.coverage) {
  // All run-jest.js fixtures are plain JS/MJS; skipping default babel-jest transforms avoids
  // loading @babel/core on every Jest process when Babel coverage instrumentation is not needed.
  options.transform = JSON.stringify({})
}

if (process.env.RUN_IN_PARALLEL) {
  delete options.runInBand
  options.maxWorkers = Number(process.env.MAX_WORKERS) || 2
}

if (process.env.USE_WORKER_THREADS) {
  delete options.runInBand
  options.maxWorkers = 2
  options.workerThreads = true
}

if (process.env.CUSTOM_REPORTER) {
  options.reporters = [process.env.CUSTOM_REPORTER]
}

if (process.env.OLD_RUNNER) {
  options.testRunner = 'jest-jasmine2'
}

if (process.env.ENABLE_JSDOM) {
  options.testEnvironment = 'jsdom'
}

if (process.env.ENABLE_HAPPY_DOM) {
  options.testEnvironment = '@happy-dom/jest-environment'
}

if (process.env.CUSTOM_TEST_ENVIRONMENT) {
  options.testEnvironment = process.env.CUSTOM_TEST_ENVIRONMENT
}

if (process.env.COLLECT_COVERAGE_FROM) {
  options.collectCoverageFrom = process.env.COLLECT_COVERAGE_FROM.split(',')
}

if (process.argv.length > 2) {
  options._ = process.argv.slice(2)
}

if (process.env.COVERAGE_REPORTERS) {
  options.coverageReporters = process.env.COVERAGE_REPORTERS.split(',')
}

if (process.env.DO_NOT_INJECT_GLOBALS) {
  options.injectGlobals = false
}

if (process.env.JEST_MODULE_FILE_EXTENSIONS) {
  options.moduleFileExtensions = process.env.JEST_MODULE_FILE_EXTENSIONS.split(',')
}

if (process.env.WAIT_FOR_UNHANDLED_REJECTIONS) {
  options.waitForUnhandledRejections = true
}

if (process.env.WORKER_IDLE_MEMORY_LIMIT) {
  options.workerIdleMemoryLimit = Number(process.env.WORKER_IDLE_MEMORY_LIMIT)
}

if (process.env.JEST_BAIL) {
  options.bail = true
}

if (process.env.JEST_RANDOMIZE) {
  options.randomize = true
  options.seed = Number(process.env.JEST_SEED ?? 1)
}

if (process.env.JEST_TEST_NAME_PATTERN) {
  options.testNamePattern = process.env.JEST_TEST_NAME_PATTERN
}

if (process.env.TEST_SEQUENCER) {
  options.testSequencer = process.env.TEST_SEQUENCER
}

if (process.env.USE_JEST_RUN) {
  jest.run(getJestRunArgs(options)).catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error)
  })
} else {
  const runJest = () => jest.runCLI(options, options.projects)
  const handleResults = (results) => {
    if (process.send) {
      process.send('finished')
    }
    if (process.env.SHOULD_CHECK_RESULTS) {
      const exitCode = results.results.success ? 0 : 1
      process.exit(exitCode)
    }
  }

  let runPromise = runJest()
  if (process.env.RUN_JEST_TWICE) {
    runPromise = runPromise.then(() => {
      process.env.JEST_RUN_INDEX = '2'
      if (process.env.DYNAMIC_ATR_SECOND_BUCKETS) {
        process.env.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS = process.env.DYNAMIC_ATR_SECOND_BUCKETS
      }
      return runJest()
    })
  }
  runPromise.then(handleResults)
}
