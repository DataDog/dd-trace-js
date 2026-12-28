import assert from 'node:assert/strict'

import { APIPromise } from 'openai/core/api-promise'
import { APIError } from 'openai/error'

if (process.argv[2] === 'hooked') {
  const { APIPromise: dynamic } = await import('openai/core/api-promise')
  const { APIPromise: required } = require('openai/core/api-promise')
  const { APIPromise: commonjs } = require('openai/core/api-promise.js')
  assert.strictEqual(dynamic, APIPromise)
  assert.strictEqual(required, commonjs)
} else {
  const { APIError: dynamic } = await import('openai/error')
  assert.strictEqual(dynamic, APIError)
}
