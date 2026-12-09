'use strict'

const { getBun } = require('./runtime')

/** @typedef {import('./runtime').BunTranspiler} BunTranspiler */

const MENTIONS_COMMONJS = /(?<![$\w])(?:module|exports)(?![$\w])/
// JavaScript keywords cannot contain unicode escapes, so a static import or export spells one of these.
const MENTIONS_ESM = /(?<![$\w])(?:import|export)(?![$\w])/

/** @type {BunTranspiler|undefined} */
let transpiler

/**
 * Bun's onLoad only supplies a path. Its runtime can infer a format from
 * syntax even when the extension or package type suggests the opposite. For
 * example, untyped .js with CommonJS exports loads as CommonJS through either
 * require() or import(), but untyped .js with ESM exports loads as ESM.
 *
 * Only handle syntax that establishes a format in both the native loader and
 * the plugin's source loader. In particular, don't change the shape of a
 * script with no exports by injecting an import or a require into it.
 *
 * Only files targeted by an instrumentation reach this function. Static ESM
 * syntax is detected with Bun's native `Bun.Transpiler.scan()`. Once static
 * ESM is ruled out, a targeted file mentioning `module` or `exports` is
 * treated as CommonJS, covering UMD bundles, TypeScript barrels, and bundlers
 * such as rolldown that export through `Object.defineProperty(exports, ...)`.
 *
 * @param {string} source
 * @returns {'commonjs'|'module'|undefined}
 */
function getFormat (source) {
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
