'use strict'

const sharedSticky = /^Error: retryable/y

module.exports = {
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR,
  testDir: '.',
  testMatch: 'shared-sticky-test.js',
  projects: [
    {
      name: 'shared-sticky',
      retries: [
        { count: 1, condition: sharedSticky },
        { count: 3, condition: sharedSticky },
      ],
    },
  ],
}
