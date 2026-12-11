'use strict'

module.exports = {
  cache: false,
  // Two workers, so logs and telemetry are sent from processes that run the tests and their HTTP mocks.
  maxWorkers: 2,
  setupFiles: [require.resolve('./msw-setup.js')],
  testEnvironment: 'node',
  testMatch: ['**/ci-visibility/msw-test-optimization/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/'],
  testRunner: 'jest-circus/runner',
}
