'use strict'

const { getBun } = require('./runtime')

/** @typedef {import('./runtime').BunTranspiler} BunTranspiler */

const MENTIONS_COMMONJS = /(?<![$\w])(?:module|exports)(?![$\w])/
// JavaScript keywords cannot contain unicode escapes, so a static import or export spells one of these.
const MENTIONS_ESM = /(?<![$\w])(?:import|export)(?![$\w])/

/** @type {BunTranspiler|undefined} */
let transpiler

/**
 * Trust explicit .mjs and .cjs extensions. For .js, Bun can infer a format
 * from syntax regardless of the package type or how the file was loaded.
 *
 * Leave .js files without format markers to Bun. Once static ESM is ruled
 * out, a targeted .js file mentioning `module` or `exports` is
 * treated as CommonJS, covering UMD bundles, TypeScript barrels, and bundlers
 * such as rolldown that export through `Object.defineProperty(exports, ...)`.
 *
 * @param {string} source
 * @param {string} filename
 * @returns {'commonjs'|'module'|undefined}
 */
function getFormat (source, filename) {
  if (filename.endsWith('.mjs')) return 'module'
  if (filename.endsWith('.cjs')) return 'commonjs'

  const mentionsCommonJs = MENTIONS_COMMONJS.test(source)
  const mentionsEsm = MENTIONS_ESM.test(source)
  if (!mentionsCommonJs && !mentionsEsm) return

  if (mentionsEsm && hasStaticEsm(source)) return 'module'
  if (mentionsCommonJs) return 'commonjs'
}

/**
 * @param {string} source
 */
function hasStaticEsm (source) {
  transpiler ??= new (getBun().Transpiler)({ loader: 'js' })
  try {
    const { exports, imports } = transpiler.scan(source)
    return exports.length > 0 || imports.some(({ kind }) => kind === 'import-statement')
  } catch {
    // Sloppy-mode scripts (such as duplicate parameter names) are rejected by Transpiler and cannot be valid ESM.
    return false
  }
}

module.exports = { getFormat }
