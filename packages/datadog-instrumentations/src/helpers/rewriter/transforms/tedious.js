'use strict'

const assert = require('node:assert/strict')

const { parse, query } = require('../compiler')

/**
 * @param {object} state
 * @param {import('estree').Program} program
 */
function traceTediousRequest (state, program) {
  const functions = query(program,
    'MethodDefinition[key.name="makeRequest"] > FunctionExpression, ' +
    'AssignmentExpression[left.property.name="makeRequest"] > FunctionExpression, ' +
    'Property[key.name="makeRequest"] > FunctionExpression')
  assert.equal(functions.length, 1, 'tedious: makeRequest changed')
  const fn = functions[0]
  const original = fn.body
  state.transforms.tracingChannelDeclaration(state, program)
  const channel = `tr_ch_apm$${state.channelName}`

  // The callback belongs to a reusable Request, rather than a function argument.
  // Restore it before delegation so callbacks can submit the same Request again.
  const template = parse(`
    function trace () {
      if (!${channel}.start.hasSubscribers || !arguments[0].parameters || !arguments[0].sqlTextOrProcedure) {
        return __ddOriginal();
      }
      const __ddRequest = arguments[0];
      const __ddContext = { self: this, arguments };
      return ${channel}.start.runStores(__ddContext, () => {
        const __ddCallback = __ddRequest.callback;
        let __ddCompleted = false;
        function __ddComplete(error) {
          if (__ddCompleted) return;
          __ddCompleted = true;
          if (__ddRequest.callback === __ddWrappedCallback) __ddRequest.callback = __ddCallback;
          if (error) {
            __ddContext.error = error;
            ${channel}.error.publish(__ddContext);
          }
          ${channel}.asyncEnd.publish(__ddContext);
        }
        function __ddWrappedCallback() {
          __ddComplete(arguments[0]);
          return ${channel}.asyncStart.runStores(__ddContext, __ddCallback, this, ...arguments);
        }
        __ddRequest.callback = __ddWrappedCallback;
        try {
          return __ddOriginal();
        } catch (error) {
          __ddComplete(error);
          throw error;
        }
      });
    }
  `).body[0].body

  // Keep the inactive path free of closures. The active arrow preserves this and arguments.
  template.body[0].consequent.body = [...original.body, { type: 'ReturnStatement', argument: null }]
  const callback = template.body[3].argument.arguments[1]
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
