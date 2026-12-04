'use strict'

/** @typedef {typeof import('../../../../../vendor/node_modules/meriyah')} Meriyah */

const MENTIONS_COMMONJS = /\b(?:module|exports)\b/
// JavaScript keywords cannot contain unicode escapes, so a static import or export spells one of these.
const MENTIONS_ESM = /\b(?:import|export)\b/
// Declaring the bindings makes the script parse reject a local `module` or `exports`. These never run.
const COMMONJS_DECLARATIONS = '\n;const module = 0, exports = 0'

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
 * A file that an instrumentation targets gets a looser CommonJS check: Bun
 * loads a script without ESM syntax as CommonJS when it refers to `module` or
 * `exports`, as UMD bundles, TypeScript barrels, and bundlers such as rolldown
 * that only export through `Object.defineProperty(exports, ...)` do without a
 * top-level export assignment. Only a script that mentions them solely as
 * local bindings is misjudged, and an instrumentation target is not such a
 * script.
 *
 * @param {string} source
 * @param {boolean} [targeted] Whether an instrumentation targets the file.
 * @returns {'commonjs'|'module'|undefined}
 */
function getFormat (source, targeted = false) {
  const { parseModule, parseScript } = getMeriyah()
  const mentionsCommonJs = MENTIONS_COMMONJS.test(source)

  if (mentionsCommonJs) {
    // `module` and `exports` must refer to Bun's bindings, not local declarations.
    const scan = targeted ? createCommonJsIdentifierScan(source, false) : undefined
    let body
    try {
      ({ body } = parseScript(source + COMMONJS_DECLARATIONS, {
        globalReturn: true,
        lexical: true,
        onToken: scan?.onToken,
      }))
    } catch {
      // A script parse fails on ESM, and on a script that declares `module` or `exports`.
    }
    if (body) {
      // A script has no static ESM syntax, so a module parse finds nothing more.
      return body.some(isCommonJsExport) || scan?.found ? 'commonjs' : undefined
    }
  }

  let isModule = false
  if (MENTIONS_ESM.test(source)) {
    // Exclude potentially mixed modules. Bun can consider CommonJS bindings
    // even in a file with static ESM syntax. Ignore comments and strings.
    // An escaped identifier could spell either binding, so it counts too.
    const hasEscape = source.includes('\\')
    const scan = mentionsCommonJs || hasEscape ? createCommonJsIdentifierScan(source, hasEscape) : undefined
    const { body } = parseModule(source, { onToken: scan?.onToken })
    isModule = body.some(statement => statement.type === 'ImportDeclaration' || statement.type.startsWith('Export'))
    if (isModule && !scan?.found) return 'module'
  }

  if (targeted && mentionsCommonJs && !isModule && isCommonJsScript(source)) return 'commonjs'
}

/**
 * Whether a script that the declaring parse in {@link getFormat} rejected refers to `module` or `exports`.
 *
 * @param {string} source
 */
function isCommonJsScript (source) {
  const scan = createCommonJsIdentifierScan(source, false)
  try {
    getMeriyah().parseScript(source, { globalReturn: true, onToken: scan.onToken })
  } catch {
    // ESM syntax, or not JavaScript Bun would load as a script.
    return false
  }
  return scan.found
}

/**
 * Record whether the source has a `module` or `exports` identifier token, ignoring comments, strings, and any
 * tokens past the end of the source.
 *
 * @param {string} source
 * @param {boolean} includeEscaped Whether an identifier with a unicode escape counts.
 */
function createCommonJsIdentifierScan (source, includeEscaped) {
  const { length } = source
  const scan = {
    found: false,
    /**
     * @param {string} type
     * @param {number} start
     * @param {number} end
     */
    onToken (type, start, end) {
      if (scan.found || type !== 'Identifier' || start >= length) return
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

/**
 * @param {import('../../../../../vendor/node_modules/meriyah').ESTree.Statement} statement
 */
function isCommonJsExport (statement) {
  if (statement.type === 'ExpressionStatement') return assignsCommonJsExport(statement.expression)
  if (statement.type === 'VariableDeclaration') {
    return statement.declarations.some(({ init }) => init && assignsCommonJsExport(init))
  }
  return false
}

/**
 * @param {import('../../../../../vendor/node_modules/meriyah').ESTree.Expression} expression
 */
function assignsCommonJsExport (expression) {
  if (expression.type !== 'AssignmentExpression') return false
  let target = expression.left
  while (target.type === 'MemberExpression') {
    const { object, property, computed } = target
    if (object.type === 'Identifier') {
      return object.name === 'exports' ||
        (object.name === 'module' && !computed && property.type === 'Identifier' && property.name === 'exports')
    }
    target = object
  }
  return false
}

module.exports = { getFormat }
