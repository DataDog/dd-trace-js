'use strict'

const assert = require('node:assert/strict')

const request = require('dd-trace/packages/dd-trace/src/ci-visibility/exporters/request')

// Test code commonly bootstraps global-agent after Test Optimization starts, for example from a setup file.
require('global-agent').bootstrap()

let completed = false
process.once('exit', () => {
  assert.strictEqual(completed, true, 'The exporter request did not complete')
})

request(Buffer.from(''), {
  url: new URL('https://intake.example/path'),
  method: 'POST',
  headers: {
    'DD-API-KEY': 'test-api-key',
  },
  retry: false,
}, (error) => {
  completed = true
  // The test proxy refuses the tunnel, so its status proves the request followed global-agent's route.
  assert.strictEqual(error?.status, 502)
})
