'use strict'

/** @typedef {typeof import('../../../../../vendor/node_modules/meriyah')} Meriyah */

const MENTIONS_COMMONJS = /\b(?:module|exports)\b/
// JavaScript keywords cannot contain unicode escapes, so a static import or export spells one of these.
const MENTIONS_ESM = /\b(?:import|export)\b/

/** @type {Meriyah|undefined} */
let meriyah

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
 * Only files targeted by an instrumentation reach this function. Bun loads a
 * script without ESM syntax as CommonJS when it refers to `module` or
 * `exports`, as UMD bundles, TypeScript barrels, and bundlers such as rolldown
 * that only export through `Object.defineProperty(exports, ...)` do without a
 * top-level export assignment.
 *
 * @param {string} source
 * @returns {'commonjs'|'module'|undefined}
 */
function getFormat (source) {
  const { parseModule, parseScript } = getMeriyah()
  const mentionsCommonJs = MENTIONS_COMMONJS.test(source)

  if (mentionsCommonJs) {
    const scan = createCommonJsIdentifierScan(source, false)
    let parsed = false
    try {
      parseScript(source, { globalReturn: true, onToken: scan.onToken })
      parsed = true
    } catch {
      // A script parse fails on ESM syntax.
    }
    if (parsed) {
      // A script has no static ESM syntax, so a module parse finds nothing more.
      return scan.found ? 'commonjs' : undefined
    }
  }

  if (MENTIONS_ESM.test(source)) {
    // Exclude potentially mixed modules. Bun can consider CommonJS bindings
    // even in a file with static ESM syntax. Ignore comments and strings.
    // An escaped identifier could spell either binding, so it counts too.
    const hasEscape = source.includes('\\')
    const scan = mentionsCommonJs || hasEscape ? createCommonJsIdentifierScan(source, hasEscape) : undefined
    const { body } = parseModule(source, { onToken: scan?.onToken })
    const isModule = body.some(
      statement => statement.type === 'ImportDeclaration' || statement.type.startsWith('Export')
    )
    if (isModule && !scan?.found) return 'module'
  }
}

/**
 * Record whether the source has a `module` or `exports` identifier token, ignoring comments and strings.
 *
 * @param {string} source
 * @param {boolean} includeEscaped Whether an identifier with a unicode escape counts.
 */
function createCommonJsIdentifierScan (source, includeEscaped) {
  const scan = {
    found: false,
    /**
     * @param {string} type
     * @param {number} start
     * @param {number} end
     */
    onToken (type, start, end) {
      if (scan.found || type !== 'Identifier') return
      const size = end - start
      // Skip the slice for most identifiers: unescaped `module` and `exports` have 6 and 7 characters.
      if (!includeEscaped && size !== 6 && size !== 7) return
      const identifier = source.slice(start, end)
      scan.found = identifier === 'module' || identifier === 'exports' || (includeEscaped && identifier.includes('\\'))
    },
  }
  return scan
}

function getMeriyah () {
  meriyah ??= /** @type {Meriyah} */ (require('../../../../../vendor/dist/meriyah'))
  return meriyah
}

module.exports = { getFormat }
