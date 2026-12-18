'use strict'

module.exports = {
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR,
  testDir: '.',
  testMatch: 'retry-test.js',
  workers: 1,
  maxFailures: 1,
  retryStrategy: 'deferred',
  projects: [{ name: 'chromium' }],
}
