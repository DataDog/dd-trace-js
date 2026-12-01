'use strict'

/** @typedef {typeof import('../../../../../vendor/node_modules/meriyah')} Meriyah */

const MENTIONS_COMMONJS = /\b(?:module|exports)\b/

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
 * @param {string} source
 * @returns {'commonjs'|'module'|undefined}
 */
function getFormat (source) {
  const { parseModule, parseScript } = getMeriyah()

  // `module` and `exports` must refer to Bun's bindings, not local declarations.
  // Check for collisions in the parser only; these declarations never run.
  if (MENTIONS_COMMONJS.test(source)) {
    try {
      const { body } = parseScript(`${source}\n;const module = 0, exports = 0`, { globalReturn: true, lexical: true })
      if (body.some(isCommonJsExport)) return 'commonjs'
    } catch {
      // A script parse can fail on valid ESM.
    }
  }

  // Exclude potentially mixed modules. Bun can consider CommonJS bindings
  // even in a file with static ESM syntax. Ignore comments and strings.
  // An escaped identifier could spell either binding, so it counts too.
  const scan = createCommonJsIdentifierScan(source, true)
  const { body } = parseModule(source, { onToken: scan.onToken })
  if (scan.found) return
  if (body.some(statement => statement.type === 'ImportDeclaration' || statement.type.startsWith('Export'))) {
    return 'module'
  }
}

/**
 * A looser test for files that an instrumentation targets. Bun loads a script
 * without ESM syntax as CommonJS when it refers to `module` or `exports`, as
 * UMD bundles and TypeScript barrels do without a top-level export
 * assignment. Only a script that mentions them solely as local bindings is
 * misjudged, and an instrumentation target is not such a script.
 *
 * @param {string} source
 */
function isCommonJsScript (source) {
  if (!MENTIONS_COMMONJS.test(source)) return false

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

module.exports = { getFormat, isCommonJsScript }
