'use strict'

const { execFile } = require('node:child_process')
const { join } = require('node:path')
const { promisify } = require('node:util')

const { describe, it } = require('mocha')

const execFileAsync = promisify(execFile)

describe('KMS peer attribution', () => {
  for (const schema of ['v0', 'v1']) {
    it(`uses resolved SDK endpoints in a serverless process with naming schema ${schema}`, async function () {
      this.timeout(30000)

      // Serverless detection is cached at startup by the tracer and its plugins.
      const args = [
        '--dns-result-order=ipv4first',
        join(__dirname, '../../../scripts/mocha-run-file.js'),
        require.resolve('./fixtures/kms-peer-attribution'),
      ]
      try {
        await execFileAsync(process.execPath, args, {
          env: {
            ...process.env,
            AWS_LAMBDA_FUNCTION_NAME: 'test',
            DD_TRACE_EXPERIMENTAL_EXPORTER: 'agent',
            DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: schema,
            DD_TRACE_STARTUP_LOGS: 'false',
            MOCHA_RUN_FILE_CONFIG: JSON.stringify({ reporter: 'dot' }),
          },
          timeout: 25000,
        })
      } catch (error) {
        throw new Error(error.stdout || error.message, { cause: error })
      }
    })
  }
})
