'use strict'

const assert = require('node:assert/strict')

const { beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
require('../../setup/mocha')

const {
  literals,
  references,
  propertyAccess,
  sizes,
  equality,
  stringManipulation,
  stringComparison,
  logicalOperators,
  collectionOperations,
  membershipAndMatching,
  typeAndDefinitionChecks,
} = require('./condition-test-cases')

const {
  compile,
  compileSegments,
  getRedactionError,
  getSegmentRedactionErrors,
  templateRequiresEvaluation,
} = loadCondition()

// Each test case is either a tuple of [ast, vars, expected] where:
// - `ast` is the abstract syntax tree to be compiled
// - `vars` is an object mapping variable names to their values
// - `expected` is the expected result of the compiled expression
// or an object with the following possible properties:
// - `before` is a function to be called before the test case
// - `ast` is the abstract syntax tree to be compiled
// - `vars` is an object mapping variable names to their values
// - `suffix` is a string to be appended to the compiled expression
// - `expected` is the expected result of the compiled expression
// - `execute` is a boolean indicating whether the compiled code should be executed
const testCases = [
  ...literals,
  ...references,
  ...propertyAccess,
  ...sizes,
  ...equality,
  ...stringManipulation,
  ...stringComparison,
  ...logicalOperators,
  ...collectionOperations,
  ...membershipAndMatching,
  ...typeAndDefinitionChecks,
]

describe('Expression language', function () {
  beforeEach(() => {
    // Mock the presence of `util.types` as it would be available when DI is active in the tracer
    globalThis[Symbol.for('dd-trace')].utilTypes ??= require('util').types
  })

  describe('condition compilation', function () {
    for (const testCase of testCases) {
      let before, ast, vars, suffix, expected, execute
      if (Array.isArray(testCase)) {
        [ast, vars, expected] = testCase
      } else {
        // Allow for more expressive test cases in situations where the default tuple is not enough
        ({ before, ast, vars = {}, suffix, expected, execute = true } = testCase)
      }

      it(generateTestCaseName(ast, vars, expected), function () {
        if (before) {
          before()
        }

        if (execute === false) {
          if (expected instanceof Error) {
            assert.throws(() => compile(ast), expected.constructor, expected.message)
          } else {
            assert.strictEqual(compile(ast), expected)
          }
          return
        }

        const code = suffix
          ? `const result = (() => {
              return ${compile(ast)}
            })()
            ${suffix}
            return result`
          : `return ${compile(ast)}`
        const fn = new Function(...Object.keys(vars), code) // eslint-disable-line no-new-func
        const args = Object.values(vars)

        if (expected instanceof Error) {
          assert.throws(() => fn(...args), expected.constructor, expected.message)
        } else {
          const result = runWithDebug(fn, args)
          if (expected !== null && typeof expected === 'object') {
            assert.deepStrictEqual(result, expected)
          } else {
            assert.strictEqual(result, expected)
          }
        }
      })
    }

    // JSON values whose string form matches the identifier pattern, so they would pass if coerced
    for (const [label, bad] of [['array', ['new']], ['boolean', true], ['null', null]]) {
      it(`should reject a non-string ref (${label})`, function () {
        assert.throws(() => compile({ ref: bad }), { name: 'SyntaxError', message: /^Illegal identifier/ })
      })

      it(`should reject a non-string instanceof operand (${label})`, function () {
        assert.throws(() => compile({ instanceof: [{ ref: 'x' }, bad] }), {
          name: 'SyntaxError',
          message: /^Illegal identifier/,
        })
      })
    }
  })

  describe('templateRequiresEvaluation', function () {
    it('should return false, if the template does not require evaluation', function () {
      assert.strictEqual(templateRequiresEvaluation([{ str: 'foo' }]), false)
      assert.strictEqual(templateRequiresEvaluation([{ str: 'foo' }, { str: 'bar' }]), false)
    })

    it('should return true, if the template requires evaluation', function () {
      assert.strictEqual(templateRequiresEvaluation([{ dsl: '{foo}', json: { ref: 'foo' } }]), true)
      assert.strictEqual(templateRequiresEvaluation([{ str: 'foo: ' }, { dsl: '{foo}', json: { ref: 'foo' } }]), true)
    })
  })

  describe('compileSegments', function () {
    it('strings only: should return expected string', function () {
      assert.deepStrictEqual(compileSegments([{ str: 'foo' }]), '["foo"]')
      assert.deepStrictEqual(compileSegments([{ str: 'foo' }, { str: 'bar' }]), '["foo","bar"]')
    })

    it('dsl only: should return expected string if dsl compiles to simple evaluation', function () {
      assert.deepStrictEqual(compileSegments([{ dsl: 'foo', json: { ref: 'foo' } }]),
        `[(() => {
          try {
            const result = foo
            return typeof result === 'string' ? result : $dd_inspectSegment(result)
          } catch (e) {
            return { expr: "foo", message: \`\${e.name}: \${e.message}\` }
          }
        })()]`
      )
    })

    it('dsl only: should return expected string if dsl compiles to function', function () {
      const result = compileSegments([{ dsl: 'foo.bar', json: { getmember: [{ ref: 'foo' }, 'bar'] } }])
      const prefix = '[(() => {\n          try {\n            const result = '
      assert.strictEqual(result.slice(0, prefix.length), prefix)
      assert.match(result.slice(prefix.length), /^\(\([^)]+\) => \{/)
    })

    it('mixed: should return expected string', function () {
      assert.deepStrictEqual(compileSegments([{ str: 'foo: ' }, { dsl: 'foo', json: { ref: 'foo' } }]),
        `["foo: ",(() => {
          try {
            const result = foo
            return typeof result === 'string' ? result : $dd_inspectSegment(result)
          } catch (e) {
            return { expr: "foo", message: \`\${e.name}: \${e.message}\` }
          }
        })()]`
      )
    })
  })

  describe('template redaction', function () {
    const redactedExpressions = [
      ['password', { ref: 'password' }],
      ['user.password', { getmember: [{ ref: 'user' }, 'password'] }],
      ['user["password"]', { index: [{ ref: 'user' }, 'password'] }],
      ['headers["X-Auth-Token"]', { index: [{ ref: 'headers' }, 'X-Auth-Token'] }],
      ['user.apiKey', { getmember: [{ ref: 'user' }, 'apiKey'] }],
      ['user[password]', { index: [{ ref: 'user' }, { ref: 'password' }] }],
      ['password.length', { getmember: [{ ref: 'password' }, 'length'] }],
      ['len(password)', { len: { ref: 'password' } }],
      ['substring(user.password, 0, 4)', { substring: [{ getmember: [{ ref: 'user' }, 'password'] }, 0, 4] }],
      [
        'any(users, {@it.password == "hunter2"})',
        { any: [{ ref: 'users' }, { eq: [{ getmember: [{ ref: '@it' }, 'password'] }, 'hunter2'] }] }],
    ]

    const evaluatedExpressions = [
      ['user.name', { getmember: [{ ref: 'user' }, 'name'] }],
      ['name == "password"', { eq: [{ ref: 'name' }, 'password'] }],
      ['any(users, {isEmpty(@it)})', { any: [{ ref: 'users' }, { isEmpty: { ref: '@it' } }] }],
    ]

    for (const [dsl, json] of redactedExpressions) {
      it(`should not evaluate a segment reading a redacted identifier: ${dsl}`, function () {
        assert.strictEqual(compileSegments([{ str: 'value: ' }, { dsl, json }]), '["value: ","{redacted}"]')
      })
    }

    for (const [dsl, json] of evaluatedExpressions) {
      it(`should evaluate a segment not reading a redacted identifier: ${dsl}`, function () {
        assert.ok(compileSegments([{ dsl, json }]).includes(`const result = ${compile(json)}`))
      })
    }

    it('should leave malformed references for the compiler to reject', function () {
      assert.throws(() => compileSegments([{ dsl: '42', json: { ref: 42 } }]), {
        name: 'SyntaxError',
        message: 'Illegal identifier: 42',
      })
    })

    it('should honor the configured redacted and excluded identifiers', function () {
      const { compileSegments } = loadCondition({
        DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: ['foo'],
        DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: ['password'],
      })

      assert.strictEqual(compileSegments([{ dsl: 'foo', json: { ref: 'foo' } }]), '["{redacted}"]')
      assert.ok(compileSegments([{ dsl: 'password', json: { ref: 'password' } }]).includes('const result = password'))
    })

    describe('getRedactionError', function () {
      it('should return undefined if the expression does not read a redacted identifier', function () {
        assert.strictEqual(getRedactionError('name', { ref: 'name' }), undefined)
      })

      it('should return an evaluation error if the expression reads a redacted identifier', function () {
        assert.deepStrictEqual(getRedactionError('pw', { getmember: [{ ref: 'user' }, 'password'] }), {
          expr: 'pw',
          message: "Could not evaluate the expression because 'password' was redacted",
        })
      })
    })

    describe('getSegmentRedactionErrors', function () {
      it('should return undefined if no segment reads a redacted identifier', function () {
        assert.strictEqual(getSegmentRedactionErrors([{ str: 'password: ' }, { dsl: 'foo', json: { ref: 'foo' } }]),
          undefined)
      })

      it('should return an evaluation error for each segment reading a redacted identifier', function () {
        assert.deepStrictEqual(getSegmentRedactionErrors([
          { str: 'a: ' },
          { dsl: 'user.password', json: { getmember: [{ ref: 'user' }, 'password'] } },
          { str: ', b: ' },
          { dsl: 'foo', json: { ref: 'foo' } },
          { str: ', c: ' },
          { dsl: 'len(token)', json: { len: { ref: 'token' } } },
        ]), [
          { expr: 'user.password', message: "Could not evaluate the expression because 'password' was redacted" },
          { expr: 'len(token)', message: "Could not evaluate the expression because 'token' was redacted" },
        ])
      })
    })
  })
})

/**
 * @param {object} [dynamicInstrumentation] - The `dynamicInstrumentation` config to load the redaction list from
 */
function loadCondition (dynamicInstrumentation = {
  DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: [],
  DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: [],
}) {
  const load = proxyquire.noCallThru()
  const redaction = load('../../../src/debugger/devtools_client/snapshot/redaction', {
    '../config': { dynamicInstrumentation },
  })
  return load('../../../src/debugger/devtools_client/condition', { './snapshot/redaction': redaction })
}

function generateTestCaseName (ast, dataOrSuffix, expected) {
  const code = typeof dataOrSuffix === 'string'
    ? JSON.stringify(dataOrSuffix)
    : Object
      .entries(dataOrSuffix)
      .map(([key, value]) => `${key} = ${serialize(value)}`)
      .join('; ')

  return `${JSON.stringify(ast)} + "${code}" = ${expected}`
}

function serialize (value) {
  try {
    return JSON.stringify(value)
  } catch {
    // Some values are not serializable to JSON, so we fall back to stringification
    return String(value)
  }
}

function runWithDebug (fn, args = []) {
  try {
    return fn(...args)
  } catch (e) {
    // Output the compiled expression for easier debugging
    // eslint-disable-next-line no-console
    console.log([
      'Compiled expression:',
      '--------------------------------------------------------------------------------',
      fn.toString(),
      '--------------------------------------------------------------------------------',
    ].join('\n'))
    throw e
  }
}
