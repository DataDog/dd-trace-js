'use strict'

const { randomUUID } = require('node:crypto')
const path = require('node:path')

/**
 * The `node:url` function with the `windows` option, which the Node.js 18 type definitions lack.
 *
 * @typedef {object} PlatformAwareUrl
 * @property {(fileUrl: string, options: { windows: boolean }) => string} fileURLToPath
 */
const url = /** @type {PlatformAwareUrl} */ (require('node:url'))

// Node.js added the `windows` option in v22.1.0 and v20.13.0. Older versions ignore it and convert file URLs for the
// current platform.
const canEmulateWindowsPaths = url.fileURLToPath('file:///C:/', { windows: true }) === 'C:\\'

// proxyquire stubs that make the loaded module convert file paths and file URLs as it would on Windows
const windowsPathStubs = {
  path: path.win32,
  'node:url': {
    fileURLToPath: (/** @type {string} */ fileUrl) => url.fileURLToPath(fileUrl, { windows: true }),
  },
}

module.exports = {
  canEmulateWindowsPaths,
  generateProbeConfig,
  getRequestOptions,
  windowsPathStubs,
}

/**
 * @typedef {object} CaptureExpression
 * @property {string} name - The name of the expression (used as key in snapshot)
 * @property {object} expr - The expression AST to evaluate
 * @property {{
 *   maxReferenceDepth?: number,
 *   maxCollectionSize?: number,
 *   maxFieldCount?: number,
 *   maxLength?: number
 * }} [capture] - Optional per-expression capture limits
 */

/**
 * @typedef {object} ProbeConfig
 * @property {string} id
 * @property {number} version
 * @property {'LOG_PROBE'} type
 * @property {'javascript'} language
 * @property {{ sourceFile: string, lines: string[] }} where
 * @property {string[]} tags
 * @property {string} template
 * @property {Array<{ str: string } | { dsl: string, json: object }>} segments
 * @property {boolean} [captureSnapshot] - Capture full snapshot
 * @property {CaptureExpression[]} [captureExpressions] - Expressions to capture
 * @property {'EXIT'} evaluateAt
 * @property {{
 *   maxReferenceDepth?: number,
 *   maxCollectionSize?: number,
 *   maxFieldCount?: number,
 *   maxLength?: number
 * }} [capture]
 * @property {{ snapshotsPerSecond?: number }} [sampling]
 * @property {{ limit?: number, unit?: string } | null} [budget]
 */

/**
 * @typedef {Pick<import('../../../../../integration-tests/debugger/utils').BreakpointInfo, 'sourceFile' | 'line'>}
 *   BreakpointForProbeConfig
 */

/**
 * Generate a probe config for a breakpoint
 *
 * @param {BreakpointForProbeConfig} breakpoint - The breakpoint to generate a probe config for. Only `sourceFile` and
 *   `line` are required.
 * @param {Partial<ProbeConfig>} [overrides] - The overrides to apply to the probe config.
 * @returns {ProbeConfig} - The probe config.
 */
function generateProbeConfig (breakpoint, overrides = {}) {
  return {
    id: randomUUID(),
    version: 0,
    type: 'LOG_PROBE',
    language: 'javascript',
    where: { sourceFile: breakpoint.sourceFile, lines: [String(breakpoint.line)] },
    tags: [],
    template: 'Hello World!',
    segments: [{ str: 'Hello World!' }],
    captureSnapshot: false,
    evaluateAt: 'EXIT',
    ...overrides,
    capture: { maxReferenceDepth: 3, ...overrides.capture },
    sampling: { snapshotsPerSecond: 5000, ...overrides.sampling },
  }
}

/**
 * Get the request options from a request spy call
 *
 * @param {import('sinon').SinonSpy} request - The request spy to get the options from.
 * @returns {ReturnType<typeof import('../../../src/debugger/devtools_client/request-options')>} - The 2nd argument
 *   to the `request` function (i.e. the request options).
 */
function getRequestOptions (request) {
  return request.lastCall.args[1]
}
