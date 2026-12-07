'use strict'

const assert = require('node:assert')

const { parse, query } = require('../compiler')

/**
 * @param {import('estree').Program} program
 */
function declareMatchSymbol (program) {
  const { legacyMatchKey } = require('../../router-helper')
  program.body.splice(1, 0, ...parse(`const ddRouterMatch = Symbol.for(${JSON.stringify(legacyMatchKey)})`).body)
}

/**
 * @param {object} state
 * @param {import('estree').Program} program
 */
function captureRouterLayerMatch (state, program) {
  const [match] = query(program, 'AssignmentExpression[left.object.object.name="Layer"][left.property.name="match"]')
  const body = match?.right?.body?.body
  const [loop] = match ? query(match, 'WhileStatement:has(CallExpression[callee.object.property.name="matchers"])') : []
  const [pathGuard] = match ? query(match, 'IfStatement[test.left.name="path"]') : []
  const counterIndex = pathGuard?.consequent?.body?.findIndex(node => node.declarations?.[0]?.id?.name === 'i')

  assert(body?.at(-1)?.type === 'ReturnStatement' && body.at(-1).argument.value === true,
    'router: Layer.match completion changed')
  assert(loop?.test?.right?.left?.name === 'i' && counterIndex >= 0, 'router: Layer.match loop changed')

  declareMatchSymbol(program)
  body.splice(1, 0, ...pathGuard.consequent.body.splice(counterIndex, 1))
  body.splice(-1, 1, ...parse(`
    function matchResult () {
      if (arguments[1] === ddRouterMatch && this.matchers.length > 1) return i - 1
      return true
    }
  `).body[0].body.body)
  program.body.push(...parse(`
    Layer.prototype.match[ddRouterMatch] = (pattern, options) => {
      const candidate = options.trailing ? loosen(pattern) : pattern
      return typeof pathRegexp.pathToRegexp === 'function'
        ? pathRegexp.pathToRegexp(candidate, options).regexp
        : { test: pathRegexp.match(candidate, { ...options, decode: false }) }
    }
  `).body)
}

/**
 * @param {object} state
 * @param {import('estree').Program} program
 */
function carryRouterLayerMatch (state, program) {
  const [next] = query(program, 'FunctionDeclaration[id.name="next"]:has(CallExpression[callee.name="matchLayer"])')
  const [matchLayer] = query(program, 'FunctionDeclaration[id.name="matchLayer"]')
  const tryMatch = matchLayer?.body?.body?.[0]
  const [loop] = next ? query(next, 'WhileStatement:has(CallExpression[callee.name="matchLayer"])') : []
  const matchIndex = loop?.body?.body?.findIndex(node => node.expression?.right?.callee?.name === 'matchLayer')
  const [trim] = query(program, 'FunctionDeclaration[id.name="trimPrefix"]')
  const [trimCall] = next ? query(next, 'CallExpression[callee.name="trimPrefix"]') : []
  const dispatch = query(program, 'CallExpression[callee.object.name="layer"]')
    .filter(node => node.callee.property?.name === 'handleRequest' || node.callee.property?.name === 'handleError')

  assert(tryMatch?.type === 'TryStatement' && tryMatch.block.body.length === 1 &&
    tryMatch.block.body[0].argument?.callee?.property?.name === 'match' &&
    tryMatch.handler?.body?.body?.[0]?.argument?.name === tryMatch.handler?.param?.name,
  'router: matchLayer error boundary changed')
  assert(matchIndex >= 0 && trim?.params.length === 4 && trimCall?.arguments.length === 4 && dispatch.length === 3,
    'router: match dispatch changed')

  declareMatchSymbol(program)
  next.body.body.splice(next.body.body.indexOf(loop), 0, ...parse('let ddRouteIndex').body)
  loop.body.body.splice(matchIndex, 1, ...parse(`
    try {
      match = layer.match(path, ddRouterMatch)
      if (typeof match === 'number') {
        ddRouteIndex = match
        match = true
      } else {
        ddRouteIndex = undefined
      }
    } catch (error) {
      match = error
      ddRouteIndex = undefined
    }
  `).body)
  trim.params.push({ type: 'Identifier', name: 'ddRouteIndex' })
  trimCall.arguments.push({ type: 'Identifier', name: 'ddRouteIndex' })
  for (const call of dispatch) {
    call.arguments.push({ type: 'Identifier', name: 'ddRouteIndex' }, { type: 'Identifier', name: 'path' })
  }
  program.body.splice(program.body.indexOf(matchLayer), 1)
}

module.exports = { captureRouterLayerMatch, carryRouterLayerMatch }
