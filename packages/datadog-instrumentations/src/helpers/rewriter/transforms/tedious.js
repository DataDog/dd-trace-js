'use strict'

const assert = require('node:assert/strict')

const { parse, query } = require('../compiler')

/**
 * @param {{ dcModule: string, moduleType: string }} state
 * @param {import('estree').Program} program
 */
function traceTediousRequest (state, program) {
  // Published releases use class methods, prototype assignments, or Babel property descriptors.
  const functions = query(program,
    'FunctionExpression[id.name="makeRequest"], ' +
    'MethodDefinition[key.name="makeRequest"] > FunctionExpression, ' +
    'AssignmentExpression[left.property.name="makeRequest"] > FunctionExpression, ' +
    'Property[key.name="makeRequest"] > FunctionExpression')
  assert.equal(functions.length, 1, 'tedious: makeRequest changed')
  const fn = functions[0]
  const original = fn.body
  const dcModule = JSON.stringify(state.dcModule)
  const isModule = state.moduleType === 'esm'
  const declaration = isModule
    ? `import __ddTediousDc from ${dcModule}`
    : `const __ddTediousDc = require(${dcModule})`
  const index = program.body.findIndex(node => node.directive === 'use strict')
  // Source rewriting preserves the existing diagnostic-channel names and context contract.
  program.body.splice(index + 1, 0, ...parse(`
    ${declaration}
    const __ddTediousStart = __ddTediousDc.channel('apm:tedious:request:start');
    const __ddTediousFinish = __ddTediousDc.channel('apm:tedious:request:finish');
    const __ddTediousError = __ddTediousDc.channel('apm:tedious:request:error');
  `, { isModule }).body)

  // The callback belongs to a reusable Request, rather than a function argument.
  // Restore it before delegation so callbacks can submit the same Request again.
  const template = parse(`
    function trace () {
      if (!__ddTediousStart.hasSubscribers || !arguments[0].parameters || !arguments[0].sqlTextOrProcedure) {
        return __ddOriginal();
      }
      const __ddRequest = arguments[0];
      const __ddPayload = arguments[2];
      const __ddParameters = __ddPayload?.parameters ?? __ddPayload?.request?.parameters;
      const __ddProcedure = __ddPayload?.procedure;
      const __ddSqlParameter = __ddProcedure === 10 || __ddProcedure === 'sp_executesql'
        ? 'statement'
        : __ddProcedure === 11 || __ddProcedure === 'sp_prepare' ? 'stmt' : undefined;
      const __ddIndex = __ddSqlParameter
        ? __ddParameters?.findIndex(parameter => parameter.name === __ddSqlParameter) : -1;
      const __ddParameter = __ddParameters?.[__ddIndex];
      const __ddStatement = __ddParameter?.data ? __ddParameter.data.value : __ddParameter?.value;
      const __ddSql = typeof __ddPayload?.sqlText === 'string' ? __ddPayload.sqlText : __ddStatement;
      // Before 11.0.10, preparation replaces the Request's SQL with the system procedure name.
      const __ddPreparedSql = __ddRequest.handle !== undefined &&
        (__ddProcedure === 'sp_execute' || __ddProcedure === 'sp_unprepare')
        ? __ddRequest.parametersByName.stmt?.value : __ddRequest.sqlTextOrProcedure;
      const __ddContext = {
        queryOrProcedure: typeof __ddSql === 'string' ? __ddSql : __ddPreparedSql ?? __ddRequest.sqlTextOrProcedure,
        connectionConfig: this.config
      };
      return __ddTediousStart.runStores(__ddContext, () => {
        if (typeof __ddSql === 'string' && typeof __ddContext.sql === 'string' && __ddContext.sql !== __ddSql) {
          if (typeof __ddPayload.sqlText === 'string') {
            __ddPayload.sqlText = __ddContext.sql;
          } else {
            // Parameters may already be resolved or shared with the Request. Resolve the new SQL metadata again.
            const input = { ...__ddParameter, value: __ddContext.sql, length: undefined };
            const replacement = __ddParameter.data ? this.resolveRequestParameter(input) : input;
            const outgoing = [...__ddParameters];
            outgoing[__ddIndex] = replacement;
            if (__ddPayload.parameters) __ddPayload.parameters = outgoing;
            else __ddPayload.request = { parameters: outgoing };
          }
        }
        const __ddCallback = __ddRequest.callback;
        let __ddCompleted = false;
        function __ddComplete(error) {
          if (__ddCompleted) return false;
          __ddCompleted = true;
          if (__ddRequest.callback === __ddWrappedCallback) __ddRequest.callback = __ddCallback;
          if (error) {
            __ddContext.error = error;
            __ddTediousError.publish(__ddContext);
          }
          return true;
        }
        function __ddWrappedCallback() {
          __ddComplete(arguments[0]);
          return __ddTediousFinish.runStores(__ddContext, __ddCallback, this, ...arguments);
        }
        __ddRequest.callback = __ddWrappedCallback;
        try {
          return __ddOriginal();
        } catch (error) {
          if (__ddComplete(error)) __ddTediousFinish.publish(__ddContext);
          throw error;
        }
      });
    }
  `).body[0].body

  // Keep the inactive path free of closures. The active arrow preserves this and arguments.
  template.body[0].consequent.body = [...original.body, { type: 'ReturnStatement', argument: null }]
  const callback = template.body.at(-1).argument.arguments[1]
  callback.body.body.unshift({
    type: 'VariableDeclaration',
    kind: 'const',
    declarations: [{
      type: 'VariableDeclarator',
      id: { type: 'Identifier', name: '__ddOriginal' },
      init: { type: 'ArrowFunctionExpression', params: [], body: original, expression: false, async: false },
    }],
  })
  fn.body = template
}

module.exports = { traceTediousRequest }
