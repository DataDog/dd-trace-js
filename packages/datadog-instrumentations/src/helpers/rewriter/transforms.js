'use strict'

// Custom transforms registered via InstrumentationMatcher.addTransform().
//
// Use this file for transforms that are not yet supported upstream in
// @apm-js-collab/code-transformer (Orchestrion) or that cannot land there
// for dd-trace-specific reasons. Once a transform is available natively in
// the library, replace the custom registration with the built-in option and
// remove the entry here.

const assert = require('node:assert')

const createRfdc = require('../../../../../vendor/dist/rfdc')
const clone = createRfdc({ proto: false, circles: false })

const { parse, query } = require('./compiler')

const functionTypes = new Set(['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression'])
const identifierPattern = /^[$A-Z_a-z][$\w]*$/

module.exports = {
  awaitContextCallback,
  configureDataloaderFastPath,
  configureGraphqlJitCompileObject,
  configureGraphqlJitDeferredField,
  configureGraphqlJitExecute,
  configureGraphqlJitRuntime,
  configureGraphqlFastPath,
  configureGraphqlRootExecution,
  configureMercuriusRequest,
  publishDurableOrchestrationFailure,
  publishGraphqlExecutionContext,
  publishTrpcRequestInfo,
  traceGraphqlExecuteSync,
  traceGraphqlSubscriptionEvent,
  waitForAsyncEnd,
}

/**
 * @param {{ channelName: string, module: { name: string }, transforms: { tracingChannelDeclaration: Function } }} state
 * @param {import('estree').FunctionDeclaration} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function publishGraphqlExecutionContext (state, node, _parent, ancestry) {
  const statements = node.body.body
  const success = statements.at(-1)
  assert.strictEqual(success?.type, 'ReturnStatement', 'expected a final GraphQL context return')
  const channel = declareGraphqlChannel(state, ancestry.at(-1)) + '.end'
  const alias = usesGraphqlVariableContainer(node) ? 'legacyExecutionKey: variableValues.coerced,' : ''
  const subscription = state.module.name === '@graphql-tools/executor'
    ? 'subscription: __apm$executionContext.operation.operation === "subscription"' +
      ' ? __apm$executionContext : undefined, document, rawVariableValues,'
    : ''
  const [context, publish] = parse(`
    const __apm$executionContext = undefined
    if (${channel}.hasSubscribers) {
      const { fieldResolver, getAbortSignal, variableValues, resolveInfoVariableValues } = __apm$executionContext
      ${channel}.publish({
        fieldResolver,
        executionKey: getAbortSignal ?? resolveInfoVariableValues ?? variableValues,
        ${alias}
        ${subscription}
      })
    }
  `).body
  context.declarations[0].init = success.argument
  success.argument = { type: 'Identifier', name: '__apm$executionContext' }
  statements.splice(-1, 0, context, publish)
}

/**
 * @param {import('estree').Node} node
 */
function usesGraphqlVariableContainer (node) {
  // Executor v2 uses the v17 variable container with both GraphQL.js 16 and 17.
  return query(node,
    'Property[key.name="variableValues"] > ' +
    'MemberExpression[object.name="coercedVariableValues"][property.name="variableValues"]'
  ).length > 0
}

/**
 * @param {{ channelName: string, transforms: { tracingChannelDeclaration: Function } }} state
 * @param {import('estree').Program} program
 */
function declareGraphqlChannel (state, program) {
  state.transforms.tracingChannelDeclaration(state, program)
  return `tr_ch_apm$${state.channelName.replaceAll(/[^\w]/g, '_')}`
}

/**
 * @param {{ channelName: string, transforms: { tracingChannelDeclaration: Function } }} state
 * @param {import('estree').FunctionDeclaration} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function traceGraphqlExecuteSync (state, node, _parent, ancestry) {
  const program = ancestry.at(-1)
  const channel = declareGraphqlChannel(state, program)
  const syncCall = queryOne(program,
    'FunctionDeclaration[id.name="executeSync"] CallExpression[callee.name="executeImpl"]'
  )
  const statements = node.body.body
  const index = statements.findIndex(statement =>
    statement.type === 'VariableDeclaration' && statement.declarations[0].init?.callee?.name === 'executeOperation'
  )
  assert(index !== -1)

  // GraphQL.js 15 normalizes and validates arguments inside executeImpl.
  syncCall.arguments.push({ type: 'Literal', value: true })
  node.params.push({ type: 'Identifier', name: '__apm$fromExecuteSync' })
  const [template] = parse(`
    function trace () {
      if (__apm$fromExecuteSync && ${channel}.hasSubscribers) {
        const context = {
          ddNativeArgs: exeContext,
          ddExecutionKey: exeContext.variableValues,
          ddInput: { document, variableValues },
        }
        return ${channel}.traceSync(() => {
          if (context.ddFieldResolver !== undefined) exeContext.fieldResolver = context.ddFieldResolver
        }, context)
      }
    }
  `).body
  const [guard] = template.body.body
  const callback = queryOne(guard, 'ArrowFunctionExpression')
  callback.body.body.push(...clone(statements.slice(index)))
  statements.splice(index, 0, guard)
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionExpression} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function configureGraphqlRootExecution (_state, node, _parent, ancestry) {
  const program = ancestry.at(-1)
  const classNode = ancestry.find(ancestor => ancestor.type === 'ClassDeclaration')
  const statement = ancestry.find(ancestor => program.body.includes(ancestor))
  const context = queryOne(node, 'VariableDeclarator[id.name="__apm$ctx"] > ObjectExpression')
  const [symbol, override, bindings] = parse(`
    const __apm$graphqlFieldResolver = Symbol()
    if (__apm$ctx.ddFieldResolver !== undefined) {
      this.sharedExecutionContext[__apm$graphqlFieldResolver] = __apm$ctx.ddFieldResolver
    }
    ({
      ddNativeArgs: this.validatedExecutionArgs,
      ddExecutionKey: this.getAbortSignal,
    })
  `).body

  // Deferred executors share this native context. User hooks still receive the original validated arguments.
  const resolver = queryOne(classNode,
    'MethodDefinition[key.name="executeField"] ' +
    'VariableDeclarator[id.name="resolveFn"] > LogicalExpression[operator="??"]'
  )
  const [fallback] = parse('this.sharedExecutionContext[__apm$graphqlFieldResolver] ?? undefined').body
  fallback.expression.right = resolver.right
  resolver.right = fallback.expression
  assert(insertBeforeStatement(program, statement, [symbol]))
  context.properties.push(...bindings.expression.properties)
  configureTraceFastPath(
    node, program, statement, '__apm$original_executeRootSelectionSet', 'configureGraphqlRootExecution'
  )
  const active = queryOne(node, 'CallExpression[callee.property.name="runStores"] > ArrowFunctionExpression')
  queryOne(active, 'TryStatement').block.body.unshift(override)
}

/**
 * @param {{ channelName: string, transforms: { tracingChannelDeclaration: Function } }} state
 * @param {import('estree').CallExpression} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function traceGraphqlSubscriptionEvent (state, node, _parent, ancestry) {
  const program = ancestry.at(-1)
  const channel = declareGraphqlChannel(state, program)
  const builder = queryOne(program, 'FunctionDeclaration[id.name="buildExecutionContext"]')
  const alias = usesGraphqlVariableContainer(builder)
    ? 'ddLegacyExecutionKey: variableValues.coerced,'
    : ''
  const [executeEvent] = parse(`
    function __apm$executeSubscriptionEvent (subscription, payload) {
      const executionContext = buildPerEventExecutionContext(subscription, payload)
      if (!${channel}.hasSubscribers) return executeImpl(executionContext)

      const { getAbortSignal, resolveInfoVariableValues, variableValues } = executionContext
      const context = {
        ddNativeArgs: executionContext,
        ddSubscription: subscription,
        ddExecutionKey: getAbortSignal ?? resolveInfoVariableValues ?? variableValues,
        ${alias}
      }
      return ${channel}.traceSync(() => {
        if (context.ddFieldResolver !== undefined) executionContext.fieldResolver = context.ddFieldResolver
        return executeImpl(executionContext)
      }, context)
    }
  `).body
  node.callee = executeEvent.id
  node.arguments = node.arguments[0].arguments
  program.body.push(executeEvent)
}

/**
 * @param {{ channelName: string, transforms: { tracingChannelDeclaration: Function } }} state
 * @param {import('estree').FunctionDeclaration} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function publishTrpcRequestInfo (state, node, _parent, ancestry) {
  let insertionBlock
  let insertionIndex = -1
  for (const block of query(node, 'TryStatement > BlockStatement')) {
    for (let index = 0; index < block.body.length; index++) {
      const statement = block.body[index]
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression' ||
        statement.expression.left.name !== 'paths') continue

      assert.strictEqual(insertionBlock, undefined, 'publishTrpcRequestInfo: multiple paths assignments')
      insertionBlock = block
      insertionIndex = index
    }
  }
  assert(insertionBlock, 'publishTrpcRequestInfo: paths assignment not found')

  state.transforms.tracingChannelDeclaration(state, ancestry.at(-1))
  const channelVariable = `tr_ch_apm$${state.channelName.replaceAll(/[^\w]/g, '_')}`
  insertionBlock.body.splice(insertionIndex + 1, 0, ...parse(`
    if (${channelVariable}.asyncEnd.hasSubscribers) {
      ${channelVariable}.asyncEnd.publish({ result: {
        isBatchCall,
        path: paths.length === 1 ? paths[0] : undefined
      } })
    }
  `).body)
}

/**
 * Publishes the error captured by Durable Functions immediately before its
 * executor converts that error into a serialized failed orchestration state.
 *
 * @param {{
 *   channelName: string,
 *   transforms: { tracingChannelDeclaration: Function }
 * }} state
 * @param {import('estree').FunctionExpression} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function publishDurableOrchestrationFailure (state, node, _parent, ancestry) {
  // Class queries also visit the owning ClassDeclaration so Orchestrion can
  // synthesize missing methods. This transform targets the concrete method only.
  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return

  const failureBranches = query(node, 'IfStatement').filter(({ test }) =>
    test.type === 'BinaryExpression' &&
    test.operator === '!==' &&
    test.left?.type === 'MemberExpression' &&
    test.left.object?.type === 'ThisExpression' &&
    test.left.property?.name === 'exception' &&
    test.right?.type === 'Identifier' &&
    test.right.name === 'undefined'
  )

  assert.strictEqual(
    failureBranches.length,
    1,
    'publishDurableOrchestrationFailure: executor failure branch not found'
  )
  assert.strictEqual(
    failureBranches[0].consequent.type,
    'BlockStatement',
    'publishDurableOrchestrationFailure: expected a block failure branch'
  )

  const program = ancestry.at(-1)
  state.transforms.tracingChannelDeclaration(state, program)

  const channelVariable = `tr_ch_apm$${state.channelName.replaceAll(/[^\w]/g, '_')}`
  const publishStatements = parse(`
    if (${channelVariable}.end.hasSubscribers) {
      ${channelVariable}.end.publish({
        arguments: [context, history],
        error: this.exception
      })
    }
  `).body

  failureBranches[0].consequent.body.unshift(...publishStatements)
}

/**
 * Awaits an optional context callback at the start of a matched function or block, or before continuing through a
 * matched conditional branch.
 *
 * A matched conditional branch is checked again after the callback settles so its original body does not run
 * against state that changed while awaiting.
 *
 * @param {{
 *   transformOptions?: {
 *     callbackArgumentNames?: string[],
 *     callbackName?: string,
 *     callbackThis?: boolean
 *   }
 * }} state
 * @param {
 *   import('estree').ArrowFunctionExpression|
 *   import('estree').BlockStatement|
 *   import('estree').FunctionDeclaration|
 *   import('estree').FunctionExpression|
 *   import('estree').IfStatement
 * } node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function awaitContextCallback (state, node, _parent, ancestry) {
  let insertionTarget
  let callbackAncestry = ancestry

  if (node.type === 'BlockStatement') {
    insertionTarget = node
  } else if (functionTypes.has(node.type)) {
    let callbackFunction = node
    callbackAncestry = [node, ...ancestry]

    if (!node.async) {
      // Built-in function transforms run before later custom transforms. Keep knowledge of their generated wrapper
      // here so instrumentation queries can continue to target the original function.
      const [wrappedFunction] = query(node,
        'VariableDeclarator[id.name="__apm$traced"] > ArrowFunctionExpression > BlockStatement > ' +
        'VariableDeclaration > VariableDeclarator[id.name="__apm$wrapped"] > ' +
        ':matches(ArrowFunctionExpression, FunctionDeclaration, FunctionExpression)[async=true]')
      if (wrappedFunction) {
        callbackFunction = wrappedFunction
        callbackAncestry.unshift(wrappedFunction)
      }
    }

    assert(callbackFunction.async && callbackFunction.body?.type === 'BlockStatement',
      'awaitContextCallback: expected an async function with a block body')
    insertionTarget = callbackFunction.body
  }

  if (insertionTarget) {
    const generatedCallback = createAwaitedContextCallback(
      state,
      insertionTarget,
      callbackAncestry
    )
    if (!generatedCallback) return

    let insertionIndex = 0
    while (typeof insertionTarget.body[insertionIndex]?.directive === 'string') insertionIndex++
    insertionTarget.body.splice(insertionIndex, 0, ...generatedCallback.callbackStatements)
    return
  }

  assert(node.type === 'IfStatement' && node.consequent?.type === 'BlockStatement',
    'awaitContextCallback: expected a function, a block, or an if statement with a block body')

  const originalStatements = node.consequent.body
  const generatedCallback = createAwaitedContextCallback(
    state,
    node.consequent,
    ancestry
  )
  if (!generatedCallback) return

  const { callbackStatements, callbackVariable } = generatedCallback
  const callbackBranch = parse(`
    if (typeof ${callbackVariable} === 'function') {
    } else {
    }
  `).body[0]
  callbackBranch.consequent.body.push(clone(node))
  callbackBranch.alternate = {
    type: 'BlockStatement',
    body: originalStatements,
  }
  node.consequent.body = [...callbackStatements, callbackBranch]
}

/**
 * @param {Parameters<typeof awaitContextCallback>[0]} state
 * @param {import('estree').BlockStatement} insertionTarget
 * @param {import('estree').Node[]} ancestry
 * @returns {{
 *   callbackStatements: import('estree').Statement[],
 *   callbackVariable: string
 * }|undefined}
 */
function createAwaitedContextCallback (state, insertionTarget, ancestry) {
  const { callbackArgumentNames = [], callbackName, callbackThis = false } = state.transformOptions ?? {}

  assert(identifierPattern.test(callbackName), 'awaitContextCallback: callbackName must be an identifier')
  assert(Array.isArray(callbackArgumentNames) && callbackArgumentNames.every(name => identifierPattern.test(name)),
    'awaitContextCallback: callbackArgumentNames must be identifiers')

  let enclosingFunction
  let hasTraceWrapper = false
  for (const ancestor of ancestry) {
    if (!functionTypes.has(ancestor.type)) continue

    enclosingFunction ??= ancestor
    if (ancestor.body?.type !== 'BlockStatement') continue

    let hasContextBinding = false
    let hasTracedBinding = false
    for (const statement of ancestor.body.body) {
      if (statement.type !== 'VariableDeclaration') continue

      for (const declaration of statement.declarations) {
        hasContextBinding ||= declaration.id?.name === '__apm$ctx'
        hasTracedBinding ||= declaration.id?.name === '__apm$traced'
      }
    }
    hasTraceWrapper ||= hasContextBinding && hasTracedBinding
  }

  assert(enclosingFunction?.async, 'awaitContextCallback: expected an enclosing async function')
  assert(hasTraceWrapper, 'awaitContextCallback: expected an enclosing trace wrapper')

  const callbackVariable = `__apm$${callbackName}`
  if (query(insertionTarget, `[id.name="${callbackVariable}"]`).length > 0) return

  const callbackArguments = callbackArgumentNames.join(', ')
  const callbackInvocation = callbackThis
    ? `${callbackVariable}.call(this${callbackArguments ? `, ${callbackArguments}` : ''})`
    : `${callbackVariable}(${callbackArguments})`
  const callbackStatements = parse(`
    async function wrapper () {
      let ${callbackVariable};
      try {
        ${callbackVariable} = __apm$ctx.${callbackName};
        if (typeof ${callbackVariable} === 'function') {
          await ${callbackInvocation};
        }
      } catch {}
    }
  `).body[0].body.body

  return {
    callbackStatements,
    callbackVariable,
  }
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionDeclaration} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function configureGraphqlJitCompileObject (_state, node, _parent, ancestry) {
  const resolverConditions = query(node, 'IfStatement[test.name="resolver"]')
  const compileTypeCalls = query(node, 'CallExpression[callee.name="compileType"]')

  assert.strictEqual(
    resolverConditions.length,
    1,
    'configureGraphqlJitCompileObject: resolver condition not found'
  )
  assert.strictEqual(
    compileTypeCalls.length,
    1,
    'configureGraphqlJitCompileObject: inline compile call not found'
  )

  const [resolverCondition] = resolverConditions
  const [compileTypeCall] = compileTypeCalls
  const inlineCompileCall = clone(compileTypeCall)
  const argumentProperties = query(resolverCondition.consequent, 'Property[key.name="args"]')
  assert.strictEqual(
    argumentProperties.length,
    1,
    'configureGraphqlJitCompileObject: argument compiler not found'
  )

  const defaultSetup = parse(`
    const ddTraceDefault = context.ddTraceDefaultResolvers && !resolver && alwaysDefer === false
    const ddTraceArguments = ddTraceDefault ? DD_ARGUMENTS : undefined
  `).body
  replaceIdentifier(defaultSetup[1], 'DD_ARGUMENTS', argumentProperties[0].value)
  const [inlineField] = parse(`
    const ddTraceInline = ddTraceDefault
      ? context.ddTraceRuntime.compileDefaultField(
        context,
        DD_PATH,
        type,
        field,
        DD_FIELD_NODES,
        originPaths,
        ddTraceArguments,
        DD_STRINGIFY,
        DD_COMPILED
      )
      : undefined
  `).body
  replaceIdentifier(inlineField, 'DD_PATH', clone(compileTypeCall.arguments[6]))
  replaceIdentifier(inlineField, 'DD_FIELD_NODES', clone(compileTypeCall.arguments[3]))
  replaceIdentifier(inlineField, 'DD_COMPILED', inlineCompileCall)

  const program = ancestry.find(ancestor => ancestor.type === 'Program')
  let stringify = parse('objectStringify').body[0].expression
  if (query(program, 'FunctionDeclaration[id.name="objectStringify"]').length === 0) {
    const values = queryOne(
      program,
      'FunctionDeclaration[id.name="compileArguments"][params.1.name="args"]' +
      ':has(VariableDeclarator[id.name="bind"]) VariableDeclarator[id.name="valuesExpression"]'
    )
    assert(values?.init, 'configureGraphqlJitCompileObject: argument serializer not found')
    stringify = parse(`
      (values, hoist) => {
        const args = { values, types: ddTraceArguments.types }
        const bind = value => '__context.literals.' + hoist(value)
        return DD_VALUES
      }
    `).body[0].expression
    replaceIdentifier(stringify, 'DD_VALUES', values.init)
  }
  replaceIdentifier(inlineField, 'DD_STRINGIFY', stringify)

  assert(
    insertBeforeStatement(node.body, resolverCondition, [...defaultSetup, inlineField]),
    'configureGraphqlJitCompileObject: could not insert default field setup'
  )
  resolverCondition.test = parse('resolver || ddTraceDefault').body[0].expression

  const includedConditions = query(resolverCondition.consequent, 'IfStatement[test.name="alwaysIncluded"]')
  let defaultBody
  if (includedConditions.length === 1) {
    defaultBody = parse(`
      if (alwaysIncluded) {
        body(ddTraceInline)
      } else {
        body(\`? \${ddTraceInline} : undefined\`)
      }
    `).body
  } else {
    assert.strictEqual(
      includedConditions.length,
      0,
      'configureGraphqlJitCompileObject: ambiguous included condition'
    )
    defaultBody = parse(`
      body(\`? \${ddTraceInline} : undefined\`)
    `).body
  }

  const originalResolverBody = resolverCondition.consequent
  const [defaultCondition] = parse(`
    if (ddTraceDefault) {}
  `).body
  defaultCondition.consequent.body.push(...defaultBody)
  defaultCondition.alternate = originalResolverBody
  resolverCondition.consequent = {
    type: 'BlockStatement',
    body: [defaultCondition],
  }
}

/**
 * @param {import('estree').Node} root
 * @param {string} name
 * @param {import('estree').Node} replacement
 */
function replaceIdentifier (root, name, replacement) {
  for (const key of Object.keys(root)) {
    const value = root[key]
    if (!value || typeof value !== 'object') continue
    if (value.type === 'Identifier' && value.name === name) {
      root[key] = clone(replacement)
    } else {
      replaceIdentifier(value, name, replacement)
    }
  }
}

/**
 * @param {import('estree').Node} root
 * @param {import('estree').Node} target
 * @param {import('estree').Node[]} statements
 */
function insertBeforeStatement (root, target, statements) {
  for (const key of Object.keys(root)) {
    const value = root[key]
    if (Array.isArray(value)) {
      const index = value.indexOf(target)
      if (index !== -1) {
        value.splice(index, 0, ...statements)
        return true
      }
      for (const entry of value) {
        if (entry && typeof entry === 'object' && insertBeforeStatement(entry, target, statements)) return true
      }
    } else if (value && typeof value === 'object' && insertBeforeStatement(value, target, statements)) {
      return true
    }
  }
  return false
}

/**
 * @param {import('estree').Node} root
 * @param {string} selector
 * @returns {import('estree').Node}
 */
function queryOne (root, selector) {
  const matches = query(root, selector)
  assert.strictEqual(matches.length, 1, `expected one match for ${selector}`)
  return matches[0]
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionExpression} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function configureDataloaderFastPath (_state, node, _parent, ancestry) {
  const statement = ancestry.find(ancestor => ancestor.type === 'ExpressionStatement')
  const block = ancestry.find(ancestor => ancestor.type === 'BlockStatement' && ancestor.body.includes(statement))
  assert(block, 'configureDataloaderFastPath: expected a block containing the prototype assignments')

  const loadMany = queryOne(
    block,
    'AssignmentExpression[left.object.name="_proto"][left.property.name="loadMany"] > FunctionExpression'
  )
  const tracedLoadMany = queryOne(
    loadMany,
    'CallExpression[callee.property.name="runStores"] CallExpression[callee.name="__apm$traced"]'
  )

  const promiseAll = queryOne(
    loadMany,
    'ReturnStatement:has(> CallExpression[callee.object.name="Promise"][callee.property.name="all"])'
  )
  const empty = parse('__apm$emptyLoadMany = DD_PROMISES.length === 0').body[0].expression
  replaceIdentifier(empty, 'DD_PROMISES', promiseAll.argument.arguments[0])
  promiseAll.argument = { type: 'SequenceExpression', expressions: [empty, promiseAll.argument] }
  loadMany.body.body.unshift(parse('let __apm$emptyLoadMany').body[0])

  const nativePromise = queryOne(loadMany, 'IfStatement[test.left.operator="instanceof"]' +
    '[test.right.left.property.name="constructor"]')
  const test = parse('!__apm$emptyLoadMany && DD_NATIVE_PROMISE').body[0].expression
  test.right = nativePromise.test
  nativePromise.test = test

  const traced = queryOne(loadMany, 'VariableDeclarator[id.name="__apm$traced"] > ArrowFunctionExpression')
  traced.params.push({ type: 'Identifier', name: '__apm$suppressLoadSpan' })
  tracedLoadMany.arguments.push({ type: 'Literal', value: true })

  configureTraceFastPath(node, block, statement, '__apm$originalLoad', 'configureDataloaderFastPath')
  const scope = parse(`
    const __apm$instrumentedLoad = _proto.load
    function __apm$loadForLoadMany (loader, load, key) {
      if (load === __apm$instrumentedLoad) return __apm$originalLoad.call(loader, key)
      return Reflect.apply(load, loader, [key])
    }
  `).body
  block.body.splice(block.body.indexOf(statement) + 1, 0, ...scope)

  const receiver = queryOne(traced, 'MemberExpression[object.type="CallExpression"]' +
    '[object.callee.object.type="ThisExpression"][object.callee.property.name="load"]')
  const load = receiver.object
  const replacement = parse('__apm$suppressLoadSpan ? __apm$loadForLoadMany(this, this.load, DD_KEY) : DD_LOAD')
    .body[0].expression
  replacement.consequent.arguments[2] = load.arguments[0]
  replacement.alternate = load
  receiver.object = replacement
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionDeclaration} node
 * @param {import('estree').Node} parent
 * @param {import('estree').Node[]} ancestry
 */
function configureGraphqlFastPath (_state, node, parent, ancestry) {
  assert.strictEqual(node.type, 'FunctionDeclaration', 'configureGraphqlFastPath: expected a function declaration')
  assert(identifierPattern.test(node.id?.name), 'configureGraphqlFastPath: expected a named function')

  const insertionRoot = Array.isArray(parent?.body)
    ? parent
    : ancestry.find(ancestor => Array.isArray(ancestor?.body) && ancestor.body.includes(parent))
  assert(insertionRoot, 'configureGraphqlFastPath: expected an enclosing statement list')
  const insertionTarget = insertionRoot === parent ? node : parent

  const originalName = `__apm$original_${node.id.name}`
  assert.strictEqual(
    query(insertionRoot, `VariableDeclarator[id.name="${originalName}"]`).length,
    0,
    'configureGraphqlFastPath: original function binding already exists'
  )
  configureTraceFastPath(
    node,
    insertionRoot,
    insertionTarget,
    originalName,
    'configureGraphqlFastPath'
  )
}

/**
 * @param {import('estree').Function} node
 * @param {import('estree').Node} insertionRoot
 * @param {import('estree').Node} insertionTarget
 * @param {string} originalName
 * @param {string} transformName
 */
function configureTraceFastPath (node, insertionRoot, insertionTarget, originalName, transformName) {
  const tracedDeclaration = queryOne(
    node,
    'VariableDeclaration:has(VariableDeclarator[id.name="__apm$traced"])'
  )
  const tracedBody = queryOne(
    tracedDeclaration,
    'VariableDeclarator[id.name="__apm$traced"] > ArrowFunctionExpression > BlockStatement'
  )
  const wrappedDeclaration = queryOne(
    tracedBody,
    'VariableDeclaration:has(VariableDeclarator[id.name="__apm$wrapped"])'
  )
  const wrapped = queryOne(wrappedDeclaration, 'VariableDeclarator[id.name="__apm$wrapped"]')
  const subscriberGuard = queryOne(
    node,
    'IfStatement[test.operator="!"][consequent.type="ReturnStatement"]' +
      ':has(CallExpression[callee.name="__apm$traced"])'
  )
  const fastCall = subscriberGuard.consequent.argument
  const tracedCalls = query(node, 'CallExpression[callee.name="__apm$traced"]')
  assert.strictEqual(tracedCalls.length, 2, `${transformName}: expected inactive and active traced calls`)
  const activeCall = tracedCalls.find(call => call !== fastCall)
  assert(activeCall, `${transformName}: active traced call not found`)
  assert(functionTypes.has(wrapped.init?.type), `${transformName}: expected a wrapped function`)

  wrapped.id.name = originalName
  assert(
    insertBeforeStatement(insertionRoot, insertionTarget, [wrappedDeclaration]),
    `${transformName}: could not hoist original function`
  )

  fastCall.callee = parse(`${originalName}.apply`).body[0].expression
  fastCall.arguments = parse('call(this, arguments)').body[0].expression.arguments
  subscriberGuard.consequent = { type: 'BlockStatement', body: [subscriberGuard.consequent] }
  activeCall.callee = parse(`${originalName}.apply`).body[0].expression
  activeCall.arguments = parse('call(this, __apm$arguments)').body[0].expression.arguments

  const statements = node.body.body
  const subscriberGuardIndex = statements.indexOf(subscriberGuard)
  const tracedDeclarationIndex = statements.indexOf(tracedDeclaration)
  assert.notStrictEqual(subscriberGuardIndex, -1, `${transformName}: subscriber guard is not top-level`)
  assert.notStrictEqual(tracedDeclarationIndex, -1, `${transformName}: traced declaration is not top-level`)
  statements.splice(subscriberGuardIndex, 1)
  statements.splice(statements.indexOf(tracedDeclaration), 1)
  statements.unshift(subscriberGuard)
  return subscriberGuard
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionExpression} node
 * @param {import('estree').Node} _parent
 * @param {import('estree').Node[]} ancestry
 */
function configureGraphqlJitExecute (_state, node, _parent, ancestry) {
  const context = queryOne(node, 'VariableDeclarator[id.name="__apm$ctx"] > ObjectExpression')
  const wrapped = queryOne(node, 'VariableDeclarator[id.name="__apm$wrapped"]')

  const createBoundQuery = ancestry.find(ancestor =>
    ancestor.type === 'FunctionDeclaration' && ancestor.id?.name === 'createBoundQuery'
  )
  assert(createBoundQuery, 'configureGraphqlJitExecute: createBoundQuery not found')

  const retDeclaration = queryOne(
    createBoundQuery,
    'VariableDeclaration:has(VariableDeclarator[id.name="ret"])'
  )
  assert.strictEqual(
    query(createBoundQuery, 'VariableDeclarator[id.name="__apm$wrapped"]').length,
    1,
    'configureGraphqlJitExecute: ambiguous wrapped query declaration'
  )
  assert.strictEqual(
    query(wrapped.init, 'ThisExpression, Super, MetaProperty, Identifier[name="arguments"]').length,
    0,
    'configureGraphqlJitExecute: original query depends on its invocation scope'
  )

  const bindings = parse(`
    const ddResolvers = compilationContext.resolvers
    const ddSchema = compilationContext.schema
  `).body
  const properties = parse(`({
    ddDocument: document,
    ddOperationName: operationName,
    ddPlan,
    ddResolvers,
    ddSchema
  })`).body[0].expression.properties

  context.properties.push(...properties)

  assert(
    insertBeforeStatement(createBoundQuery.body, retDeclaration, bindings),
    'configureGraphqlJitExecute: could not insert query bindings'
  )
  configureTraceFastPath(
    node,
    createBoundQuery.body,
    retDeclaration,
    '__apm$wrapped',
    'configureGraphqlJitExecute'
  )
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionDeclaration} node
 */
function configureGraphqlJitDeferredField (_state, node) {
  const declarations = query(node, 'VariableDeclaration:has(VariableDeclarator[id.name="resolverCall"])')
  const resolverCalls = query(node, 'VariableDeclarator[id.name="resolverCall"]')
  const executionErrorDeclarations = query(
    node,
    'VariableDeclaration:has(VariableDeclarator[id.name="executionError"])'
  )
  const executionErrors = query(node, 'VariableDeclarator[id.name="executionError"]')
  const emptyErrors = query(node, 'VariableDeclarator[id.name="emptyError"]')
  assert.strictEqual(
    declarations.length,
    1,
    'configureGraphqlJitDeferredField: resolver call declaration not found'
  )
  assert.strictEqual(
    resolverCalls.length,
    1,
    'configureGraphqlJitDeferredField: resolver call not found'
  )
  assert.strictEqual(
    executionErrorDeclarations.length,
    1,
    'configureGraphqlJitDeferredField: execution error declaration not found'
  )
  assert.strictEqual(executionErrors.length, 1, 'configureGraphqlJitDeferredField: execution error not found')
  assert.strictEqual(emptyErrors.length, 1, 'configureGraphqlJitDeferredField: empty error not found')

  const [resolverCall] = resolverCalls
  assertGraphqlJitResolverCall(resolverCall.init)

  const [descriptor] = parse(`
    const ddTraceDescriptorId = context.ddTraceRuntime?.registerField(context, responsePath, {
      fieldName,
      fieldNodes,
      returnType: fieldType,
      parentType
    })
  `).body
  assert(
    insertBeforeStatement(node.body, executionErrorDeclarations[0], [descriptor]),
    'configureGraphqlJitDeferredField: could not insert descriptor'
  )

  executionErrors[0].init.arguments[4] = parse(`
    ddTraceDescriptorId === undefined
      ? 'err'
      : '(__context.ddTrace?.jitRuntime.recordResolverError(__context.ddTrace, ' +
        ddTraceDescriptorId + ', err), err)'
  `).body[0].expression
  emptyErrors[0].init.arguments[3] = parse(`
    ddTraceDescriptorId === undefined
      ? '""'
      : '(__context.ddTrace?.jitRuntime.recordResolverError(__context.ddTrace, ' +
        ddTraceDescriptorId + ', err), "")'
  `).body[0].expression

  const replacement = parse(`
    context.ddTraceRuntime === undefined
      ? DD_CALL
      : context.ddTraceRuntime.compileResolverCall(context, DD_CALL, resolverName, ddTraceDescriptorId)
  `).body[0].expression
  replaceIdentifier(replacement, 'DD_CALL', resolverCall.init)
  resolverCall.init = replacement
}

/**
 * @param {import('estree').Expression | null} source
 */
function assertGraphqlJitResolverCall (source) {
  assert.strictEqual(source?.type, 'TemplateLiteral', 'configureGraphqlJitDeferredField: unsupported resolver call')

  const { expressions, quasis } = source
  assert.ok(expressions.length >= 2, 'configureGraphqlJitDeferredField: resolver call expressions not found')
  assert.ok(quasis.length >= 3, 'configureGraphqlJitDeferredField: resolver call segments not found')
  assert.strictEqual(
    expressions[0].name,
    'GLOBAL_EXECUTION_CONTEXT',
    'configureGraphqlJitDeferredField: execution context not found'
  )
  assert.strictEqual(
    quasis[1].value.raw,
    '.resolvers.',
    'configureGraphqlJitDeferredField: resolver map access not found'
  )
  assert.strictEqual(
    expressions[1].name,
    'resolverName',
    'configureGraphqlJitDeferredField: resolver name not found'
  )
  assert.ok(quasis[2].value.raw.startsWith('('), 'configureGraphqlJitDeferredField: resolver call not found')
  assert.ok(quasis.at(-1).value.raw.endsWith(')'), 'configureGraphqlJitDeferredField: resolver call end not found')
}

/**
 * @param {object} _state
 * @param {import('estree').FunctionDeclaration} node
 */
function configureGraphqlJitRuntime (_state, node) {
  node.body.body.unshift(...parse(`
    const ddTraceRuntime = compilationContext.ddTraceRuntime
    const ddPlan = ddTraceRuntime?.finalizeCompilation(compilationContext)
  `).body)

  const contexts = query(node, 'VariableDeclarator[id.name="executionContext"] > ObjectExpression')
  assert.strictEqual(
    contexts.length,
    1,
    'configureGraphqlJitRuntime: execution context not found'
  )

  const properties = parse(`({
    ddTrace: ddTraceRuntime?.startExecution(parsedVariables.coerced)
  })`).body[0].expression.properties
  contexts[0].properties.push(...properties)
}

/**
 * @param {object} _state
 * @param {import('estree').ObjectExpression} node
 */
function configureMercuriusRequest (_state, node) {
  const properties = parse('({ ddCacheLimit: opts.cache })').body[0].expression.properties
  node.properties.push(...properties)
}

/**
 * Injects settlement-specific asyncEnd waits into a generated `tracePromise`
 * wrapper's native-Promise handlers.
 *
 * @param {object} _state
 * @param {import('estree').CallExpression} node
 */
function waitForAsyncEnd (_state, node) {
  const onFulfilled = node.arguments[0]
  const onRejected = node.arguments[1]

  if (!onFulfilled?.body || !onRejected?.body) {
    return
  }

  injectAsyncEndCallbackWait(onFulfilled.body, 'ReturnStatement', 'resolveCallback')
  injectAsyncEndCallbackWait(onRejected.body, 'ThrowStatement', 'rejectCallback')
}

/**
 * Injects a settlement-specific callback wait before an exit.
 *
 * @param {import('estree').BlockStatement} body
 * @param {'ReturnStatement'|'ThrowStatement'} exitType
 * @param {'resolveCallback'|'rejectCallback'} callbackProperty
 */
function injectAsyncEndCallbackWait (body, exitType, callbackProperty) {
  const callbackVariable = `__apm$${callbackProperty}`
  if (query(body, `[id.name=${callbackVariable}]`).length > 0) {
    return
  }

  const exitIndex = body.body.findIndex(statement =>
    statement.type === exitType && statement.argument
  )

  // The generated settlement handlers always end in a return or throw; a miss means the
  // upstream template changed and the caller's try/catch falls back to the
  // unwrapped source.
  assert(exitIndex !== -1, `waitForAsyncEnd: no ${exitType} to wait on`)

  // This runs inside tracePromise's native-Promise settlement handler. The
  // Promise adapts subscriber callback completion to that existing chain.
  const waitStatements = parse(`
    function wrapper () {
      const ${callbackVariable} = __apm$ctx.${callbackProperty};
      if (typeof ${callbackVariable} === 'function') {
        return new Promise(${callbackVariable}).then(() => __apm$result, () => __apm$result);
      }
    }
  `).body[0].body.body

  const exitArgument = body.body[exitIndex].argument
  const callbackIf = waitStatements[1]
  const { arguments: onCallbackSettled } = callbackIf.consequent.body[0].argument

  if (exitType === 'ThrowStatement') {
    for (const handler of onCallbackSettled) {
      handler.body = {
        type: 'BlockStatement',
        body: [{
          type: 'ThrowStatement',
          argument: clone(exitArgument),
        }],
      }
    }
  } else {
    onCallbackSettled[0].body = clone(exitArgument)
    onCallbackSettled[1].body = clone(exitArgument)
  }

  body.body.splice(exitIndex, 0, ...waitStatements)
}
