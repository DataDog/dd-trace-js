'use strict'

/**
 * @typedef {{
 *   collapsedPath: string,
 *   collapsedPathSegments: string[],
 *   parentPathKey: string | undefined,
 *   pathDepth: number,
 *   pathKey: string,
 *   runtimePath: string,
 *   selectionDepth: number
 * }} CompilerPathAnalysis
 * @typedef {{
 *   fieldName: string,
 *   fieldNodes: [import('graphql').FieldNode, ...import('graphql').FieldNode[]],
 *   returnType: import('graphql').GraphQLOutputType,
 *   parentType: import('graphql').GraphQLCompositeType
 * }} DescriptorInput
 * @typedef {{
 *   key: string,
 *   prev?: ArgumentPath
 * }} ArgumentPath
 * @typedef {{
 *   missing: { path: ArgumentPath, valueNode: { name: { value: string } } }[],
 *   values: Record<string, unknown>
 * }} CompiledArguments
 * @typedef {(
 *   value: Record<string, unknown>,
 *   hoist: (value: unknown) => string
 * ) => string} StringifyArguments
 * @typedef {{
 *   baseTypeName: string,
 *   resource: string,
 *   tags: Record<string, string | undefined>
 * }} FieldMetadata
 * @typedef {{
 *   id: number,
 *   baseTypeName: string,
 *   collapsedPath: string,
 *   collapsedPathSegments: string[],
 *   staticArguments?: Record<string, unknown>,
 *   hasArgumentVariables?: boolean,
 *   literals?: Record<string, unknown>,
 *   fieldName: string,
 *   fieldNode: import('graphql').FieldNode,
 *   fieldNodes: [import('graphql').FieldNode, ...import('graphql').FieldNode[]],
 *   parentId?: number,
 *   parentPathKey?: string,
 *   parentTypeName: string,
 *   pathDepth: number,
 *   resource: string,
 *   returnType: import('graphql').GraphQLOutputType,
 *   selectionDepth: number,
 *   tags: Record<string, string | undefined>
 * }} JitFieldDescriptor
 * @typedef {{
 *   fields: JitFieldDescriptor[],
 *   parents?: Map<string, number>,
 *   fieldsByPath: Map<string, JitFieldDescriptor>
 * }} BuildingJitPlan
 * @typedef {{ fields: JitFieldDescriptor[], parents?: Map<string, number> }} JitPlan
 * @typedef {{ key: string | number, prev?: RuntimePath }} RuntimePath
 * @typedef {{
 *   parentFieldId: number | undefined,
 *   boundFields: Map<number, number>,
 *   parentFieldsByPath: Map<string, number> | undefined
 * }} JitScope
 * One scope per shared-handler invocation, keyed by the invocation's response path node.
 * - `parentFieldId`: id of the parent field the handler was called from. Fields the handler reads
 *   at its top level get it as `parentId`. `undefined` for a handler called from the query root.
 * - `boundFields`: shared template id -> id of the descriptor bound for that parent field. It is
 *   shared by every scope with the same `parentFieldId`.
 * - `parentFieldsByPath`: collapsed path from the handler -> bound id, for fields read so far that
 *   have a selection set (the only fields that can parent another field).
 * @typedef {{
 *   jitPlan: JitPlan,
 *   jitBindings?: {
 *     boundFieldsByParentField: Map<number | undefined, Map<number, number>>,
 *     scopesByHandlerPath: Map<RuntimePath, JitScope>
 *   }
 * }} JitExecution
 * @typedef {Record<string, import('graphql').GraphQLFieldResolver<unknown, unknown>>} GraphQLResolverMap
 * @typedef {{
 *   ddTraceDefaultResolvers?: boolean,
 *   ddTracePlan?: BuildingJitPlan,
 *   ddTraceRuntime?: GraphqlJitRuntime,
 *   runtimePathVar?: string,
 *   usesRuntimePath?: { value: boolean },
 *   hoistedFunctions: string[],
 *   resolvers: GraphQLResolverMap
 * }} JitCompilationContext
 * @typedef {JitCompilationContext & { ddTracePlan: BuildingJitPlan }} ConfiguredJitCompilationContext
 * @typedef {(
 *   parentTypeName: string,
 *   fieldName: string,
 *   returnType: import('graphql').GraphQLOutputType,
 *   collapsedPath: string
 * ) => FieldMetadata} CreateFieldMetadata
 * @typedef {(
 *   variableValues: Record<string, unknown> | undefined,
 *   cloneValue?: (value: unknown) => unknown,
 *   literalContext?: JitFieldDescriptor
 * ) => Record<string, unknown>} ArgumentFactory
 * @typedef {(
 *   rootCtx: object,
 *   descriptorId: number,
 *   source: Record<string, unknown>,
 *   path: (string | number)[] | undefined,
 *   argumentFactory: ArgumentFactory | undefined
 * ) => unknown} ResolveDefaultInvocation
 * @typedef {(
 *   rootCtx: object,
 *   descriptorId: number,
 *   source: Record<string, unknown>,
 *   path: (string | number)[] | undefined
 * ) => unknown} ReadDefaultInScope
 * @typedef {(variableValues: Record<string, unknown> | undefined) => object | undefined} StartExecution
 * @typedef {(rootCtx: object, descriptorId: number, error: unknown) => void} RecordResolverError
 * @typedef {(
 *   rootCtx: object,
 *   descriptorId: number,
 *   resolver: import('graphql').GraphQLFieldResolver<unknown, unknown>,
 *   self: unknown,
 *   source: unknown,
 *   args: Record<string, unknown>,
 *   contextValue: unknown,
 *   info: import('graphql').GraphQLResolveInfo
 * ) => unknown} ResolveField
 * @typedef {(
 *   resolver: import('graphql').GraphQLFieldResolver<unknown, unknown>
 * ) => import('graphql').GraphQLFieldResolver<unknown, unknown>} UnwrapResolver
 * @typedef {(
 *   resolver: import('graphql').GraphQLFieldResolver<unknown, unknown>
 * ) => import('graphql').GraphQLFieldResolver<unknown, unknown>} WrapResolver
 * @typedef {{
 *   createFieldMetadata: CreateFieldMetadata,
 *   readDefaultInScope: ReadDefaultInScope,
 *   recordResolverError: RecordResolverError,
 *   resolveDefaultInvocation: ResolveDefaultInvocation,
 *   resolveField: ResolveField,
 *   startExecution: StartExecution,
 *   unwrapResolver: UnwrapResolver,
 *   wrapResolver: WrapResolver
 * }} GraphqlJitRuntimeOptions
 * @typedef {{
 *   bindField: (
 *     execution: JitExecution,
 *     id: number,
 *     handlerPath: RuntimePath,
 *     pathFromHandler: (string | number)[]
 *   ) => number,
 *   fullPath: typeof fullPath,
 *   compileResolverCall: (
 *     context: JitCompilationContext,
 *     resolverCall: string,
 *     resolverName: string,
 *     descriptorId: number | string | undefined
 *   ) => string,
 *   compileDefaultField: (
 *     context: ConfiguredJitCompilationContext,
 *     responsePath: unknown,
 *     parentType: import('graphql').GraphQLCompositeType,
 *     field: {
 *       name: string,
 *       type: import('graphql').GraphQLOutputType,
 *       args: import('graphql').GraphQLArgument[]
 *     },
 *     fieldNodes: [import('graphql').FieldNode, ...import('graphql').FieldNode[]],
 *     originPaths: string[],
 *     args: CompiledArguments,
 *     stringifyArguments: StringifyArguments,
 *     compiledField: string
 *   ) => string,
 *   finalizeCompilation: (
 *     context: JitCompilationContext & { ddTracePlan: BuildingJitPlan }
 *   ) => JitPlan,
 *   registerField: (
 *     context: ConfiguredJitCompilationContext,
 *     responsePath: unknown,
 *     input: DescriptorInput
 *   ) => number | string | undefined,
 *   readDefaultInScope: ReadDefaultInScope,
 *   recordResolverError: RecordResolverError,
 *   resolveDefaultInvocation: ResolveDefaultInvocation,
 *   resolveField: ResolveField,
 *   startExecution: StartExecution
 * }} GraphqlJitRuntime
 */

/**
 * @param {GraphqlJitRuntimeOptions} options
 * @returns {{
 *   configureCompilationContext: (message: { result?: JitCompilationContext }) => void,
 *   runtime: GraphqlJitRuntime
 * }}
 */
function createGraphqlJitRuntime ({
  createFieldMetadata,
  readDefaultInScope,
  recordResolverError,
  resolveDefaultInvocation,
  resolveField,
  startExecution,
  unwrapResolver,
  wrapResolver,
}) {
  const runtime = {
    bindField: bindField.bind(undefined, createFieldMetadata),
    compileDefaultField,
    compileResolverCall,
    finalizeCompilation,
    fullPath,
    recordResolverError,
    registerField,
    readDefaultInScope,
    resolveDefaultInvocation,
    resolveField,
    startExecution,
  }

  /**
   * @param {{ result?: JitCompilationContext }} message
   */
  function configureCompilationContext ({ result: context }) {
    if (!context) return

    context.ddTraceDefaultResolvers = true
    context.ddTraceRuntime = runtime
    context.ddTracePlan = {
      fields: [],
      fieldsByPath: new Map(),
    }
  }

  /**
   * @param {ConfiguredJitCompilationContext} context
   * @param {unknown} responsePath
   * @param {DescriptorInput} input
   * @returns {number | string | undefined}
   */
  function registerField (context, responsePath, input) {
    const [fieldNode] = input.fieldNodes
    const compilerPath = analyzeCompilerPath(responsePath)
    /* istanbul ignore next: a future graphql-jit version may change its private response-path shape. */
    if (compilerPath === undefined) return

    const descriptor = createDescriptor(context, compilerPath, input, fieldNode, createFieldMetadata)
    return compileDescriptorId(context, descriptor.id, compilerPath.runtimePath)
  }

  /**
   * @param {JitCompilationContext} context
   * @param {string} resolverCall
   * @param {string} resolverName
   * @param {number | string | undefined} descriptorId
   */
  function compileResolverCall (context, resolverCall, resolverName, descriptorId) {
    const openParenthesis = resolverCall.indexOf('(')
    const resolver = resolverCall.slice(0, openParenthesis)
    if (descriptorId === undefined) {
      context.resolvers[resolverName] = wrapResolver(context.resolvers[resolverName])
      return resolverCall
    }
    context.resolvers[resolverName] = unwrapResolver(context.resolvers[resolverName])

    const args = resolverCall.slice(openParenthesis + 1, -1)
    return `__context.ddTrace !== undefined &&
      (!__context.ddTrace.depthDisabled ||
        __context.ddTrace.hasIastSub ||
        __context.ddTrace.hasResolverSub)
      ? __context.ddTrace.jitRuntime.resolveField(
        __context.ddTrace,
        ${descriptorId},
        ${resolver},
        __context.resolvers,
        ${args}
      )
      : ${resolverCall}`
  }

  /**
   * @param {ConfiguredJitCompilationContext} context
   * @param {unknown} responsePath
   * @param {import('graphql').GraphQLCompositeType} parentType
   * @param {{
   *   name: string,
   *   type: import('graphql').GraphQLOutputType,
   *   args: import('graphql').GraphQLArgument[]
   * }} field
   * @param {[import('graphql').FieldNode, ...import('graphql').FieldNode[]]} fieldNodes
   * @param {string[]} originPaths
   * @param {CompiledArguments} args
   * @param {StringifyArguments} stringifyArguments
   * @param {string} compiledField
   */
  function compileDefaultField (
    context,
    responsePath,
    parentType,
    field,
    fieldNodes,
    originPaths,
    args,
    stringifyArguments,
    compiledField
  ) {
    const parentPath = originPaths.join('.')
    const sourcePath = `${parentPath}.${field.name}`
    const sourceIndex = compiledField.indexOf(sourcePath)
    /* istanbul ignore next: a future compiler may stop emitting the source path in its completion expression. */
    if (sourceIndex === -1) return compiledField

    const compilerPath = analyzeCompilerPath(responsePath)
    /* istanbul ignore next: a future graphql-jit version may change its private response-path shape. */
    if (compilerPath === undefined) return compiledField

    const descriptor = createDescriptor(context, compilerPath, {
      arguments: field.args,
      fieldName: field.name,
      fieldNodes,
      returnType: field.type,
      parentType,
    }, fieldNodes[0], createFieldMetadata)
    descriptor.staticArguments = args.values
    descriptor.hasArgumentVariables = args.missing.length !== 0
    const argumentFactory = compileArgumentFactory(context, descriptor, args.missing, stringifyArguments)
    const id = compileDescriptorId(context, descriptor.id, compilerPath.runtimePath)
    const runtimePath = typeof id === 'number'
      ? compilerPath.runtimePath
      : `__context.ddTrace.jitRuntime.fullPath(__path, ${compilerPath.runtimePath})`
    const first = typeof id === 'number'
      ? `__context.ddTrace.jitTraceFirst && __context.ddTrace.jitFields[${id}] === undefined`
      : '__context.ddTrace.jitTraceFirst'

    const shouldTrace = '__context.ddTrace !== undefined && ' +
      `(__context.ddTrace.jitTraceAll || (${first}))`
    const resolveDefault = '__context.ddTrace.jitRuntime.resolveDefaultInvocation(' +
      `__context.ddTrace, ${id}, ${parentPath}, ` +
      `__context.ddTrace.config.collapse ? undefined : ${runtimePath}, ${argumentFactory})`
    const readDefaultInScope = '__context.ddTrace.jitRuntime.readDefaultInScope(' +
      `__context.ddTrace, ${id}, ${parentPath}, ` +
      `__context.ddTrace.config.collapse ? undefined : ${runtimePath})`
    const collapsedRead = '(__context.ddTrace !== undefined && __context.ddTrace.jitTraceFirst' +
      ` ? ${readDefaultInScope} : ${sourcePath})`
    const tracedRead = `(${shouldTrace} ? ${resolveDefault} : ${collapsedRead})`
    const remainingRead = '(__context.ddTrace !== undefined && ' +
      '(__context.ddTrace.jitTraceAll || __context.ddTrace.jitTraceFirst)' +
      ` ? ${readDefaultInScope} : ${sourcePath})`

    return compiledField.slice(0, sourceIndex) + tracedRead +
      compiledField.slice(sourceIndex + sourcePath.length).replaceAll(sourcePath, remainingRead)
  }

  return { configureCompilationContext, runtime }
}

/**
 * Shared abstract handlers only know the path from the handler to the field at compile time.
 * Keep their cache key intact and bind the descriptor to the caller at execution time.
 * @param {ConfiguredJitCompilationContext} context
 * @param {number} id
 * @param {string} pathFromHandler
 */
function compileDescriptorId (context, id, pathFromHandler) {
  if (context.runtimePathVar !== '__path' || !context.usesRuntimePath) return id
  context.usesRuntimePath.value = true
  return `__context.ddTrace.jitRuntime.bindField(__context.ddTrace, ${id}, __path, ${pathFromHandler})`
}

/**
 * @param {RuntimePath | undefined} handlerPath
 * @param {(string | number)[]} pathFromHandler
 */
function fullPath (handlerPath, pathFromHandler) {
  const path = []
  for (let node = handlerPath; node; node = node.prev) path.push(node.key)
  return [...path.reverse(), ...pathFromHandler]
}

/**
 * Binds a field read inside a shared handler to the descriptor for its concrete parent field.
 *
 * Example: `{ search { ... on Book { author { name } } } }`, where `search` returns an interface.
 * Reading `name` inside the shared handler for `... on Book`:
 * - `handlerPath`: this invocation's response path node, `search -> 0` (the list index).
 * - `pathFromHandler`: `['author', 'name']`, from the handler to the field.
 * - parent field: `author`, found in `parentFieldsByPath` under `'author'`. Its id becomes the
 *   `parentId` of the bound `name` descriptor, so the span nests under this `author` span.
 *   For `author` itself the parent is `search`, the scope's `parentFieldId`.
 *
 * Runs for every field read inside a shared handler, so the common case is two lookups: the handler
 * invocation by its response path node, then the descriptor already bound for its parent field.
 * @param {CreateFieldMetadata} createFieldMetadata
 * @param {JitExecution} execution
 * @param {number} id
 * @param {RuntimePath} handlerPath
 * @param {(string | number)[]} pathFromHandler
 */
function bindField (createFieldMetadata, execution, id, handlerPath, pathFromHandler) {
  // Compiled queries can execute concurrently. Only extend the execution's own copy.
  if (!execution.jitBindings) {
    execution.jitPlan = { ...execution.jitPlan, fields: [...execution.jitPlan.fields] }
    execution.jitBindings = { boundFieldsByParentField: new Map(), scopesByHandlerPath: new Map() }
  }
  const { fields } = execution.jitPlan
  const scope = execution.jitBindings.scopesByHandlerPath.get(handlerPath) ?? openScope(execution, handlerPath)
  const template = fields[id]
  let bound = scope.boundFields.get(id)
  if (bound === undefined) {
    bound = fields.length
    const path = fullPath(handlerPath, pathFromHandler)
    const segments = path.map(collapseListIndex)
    const collapsedPath = segments.join('.')
    // The parent is the field enclosing this one, so drop the field's own key and any list indexes before it.
    const parentLength = trimTrailingListIndexes(pathFromHandler, pathFromHandler.length - 1)
    const parentId = parentLength === 0
      ? scope.parentFieldId // the handler's own parent field
      : scope.parentFieldsByPath?.get(collapseListIndexes(pathFromHandler, parentLength))
    fields.push({
      ...template,
      ...createFieldMetadata(template.parentTypeName, template.fieldName, template.returnType, collapsedPath),
      id: bound,
      parentId,
      collapsedPath,
      collapsedPathSegments: segments,
      pathDepth: path.length,
      selectionDepth: segments.filter(key => key !== '*').length,
    })
    scope.boundFields.set(id, bound)
  }
  if (template.fieldNode.selectionSet) {
    scope.parentFieldsByPath ??= new Map()
    scope.parentFieldsByPath.set(collapseListIndexes(pathFromHandler, pathFromHandler.length), bound)
  }
  return bound
}

/**
 * graphql-jit passes every shared handler invocation a fresh response path node that links back to
 * the invocation it was called from. The node identifies the concrete parent field even when several
 * types share one collapsed path, and every invocation with the same parent field binds the same
 * descriptors.
 * @param {JitExecution} execution
 * @param {RuntimePath} handlerPath
 * @returns {JitScope}
 */
function openScope (execution, handlerPath) {
  const { boundFieldsByParentField, scopesByHandlerPath } = execution.jitBindings

  // Walk up to the nearest invocation that already has a scope.
  let enclosingNode = handlerPath
  let enclosingScope
  while (enclosingNode && enclosingScope === undefined) {
    enclosingScope = scopesByHandlerPath.get(enclosingNode)
    if (enclosingScope === undefined) enclosingNode = enclosingNode.prev
  }

  // The path from that invocation (or the query root) down to this handler's parent field.
  const path = []
  for (let node = handlerPath; node !== enclosingNode; node = node.prev) path.push(node.key)
  path.reverse()
  const parentPath = collapseListIndexes(path, trimTrailingListIndexes(path, path.length))
  // Only a handler called from the query itself has a parent field outside every shared handler.
  const parentFieldId = enclosingScope
    ? enclosingScope.parentFieldsByPath?.get(parentPath)
    : execution.jitPlan.parents?.get(parentPath)

  let boundFields = boundFieldsByParentField.get(parentFieldId)
  if (boundFields === undefined) {
    boundFields = new Map()
    boundFieldsByParentField.set(parentFieldId, boundFields)
  }
  const scope = { parentFieldId, boundFields, parentFieldsByPath: undefined }
  scopesByHandlerPath.set(handlerPath, scope)
  return scope
}

/**
 * Shortens `length` past any list indexes just before it, so it ends at a field name.
 * @param {(string | number)[]} path
 * @param {number} length
 */
function trimTrailingListIndexes (path, length) {
  while (typeof path[length - 1] === 'number') length--
  return length
}

/**
 * Joins the first `length` keys with dots, writing list indexes as `*`.
 * @param {(string | number)[]} path
 * @param {number} length
 */
function collapseListIndexes (path, length) {
  let collapsed = ''
  for (let i = 0; i < length; i++) {
    if (i > 0) collapsed += '.'
    collapsed += collapseListIndex(path[i])
  }
  return collapsed
}

/** @param {string | number} key */
function collapseListIndex (key) {
  return typeof key === 'number' ? '*' : key
}

/**
 * @param {JitCompilationContext & { ddTracePlan: BuildingJitPlan }} context
 * @returns {JitPlan}
 */
function finalizeCompilation (context) {
  const plan = context.ddTracePlan

  if (plan.parents) {
    for (const field of plan.fieldsByPath.values()) {
      if (field.fieldNode.selectionSet) plan.parents.set(field.collapsedPath, field.id)
    }
  }
  for (const field of plan.fields) {
    if (field.parentPathKey !== undefined) {
      field.parentId = plan.fieldsByPath.get(field.parentPathKey)?.id
      field.parentPathKey = undefined
    }
  }
  return { fields: plan.fields, parents: plan.parents }
}

/**
 * @param {ConfiguredJitCompilationContext} context
 * @param {CompilerPathAnalysis} compilerPath
 * @param {DescriptorInput} input
 * @param {import('graphql').FieldNode} fieldNode
 * @param {CreateFieldMetadata} createFieldMetadata
 * @returns {JitFieldDescriptor}
 */
function createDescriptor (context, compilerPath, input, fieldNode, createFieldMetadata) {
  const plan = context.ddTracePlan

  const parentTypeName = input.parentType.name
  const { baseTypeName, resource, tags } = createFieldMetadata(
    parentTypeName,
    input.fieldName,
    input.returnType,
    compilerPath.collapsedPath
  )
  const descriptor = {
    id: plan.fields.length,
    baseTypeName,
    collapsedPath: compilerPath.collapsedPath,
    collapsedPathSegments: compilerPath.collapsedPathSegments,
    fieldName: input.fieldName,
    fieldNode,
    fieldNodes: input.fieldNodes,
    hasArgumentVariables: undefined,
    literals: undefined,
    parentId: undefined,
    parentPathKey: compilerPath.parentPathKey,
    parentTypeName,
    pathDepth: compilerPath.pathDepth,
    resource,
    returnType: input.returnType,
    selectionDepth: compilerPath.selectionDepth,
    staticArguments: undefined,
    tags,
  }

  plan.fields.push(descriptor)
  if (context.runtimePathVar === '__path' && context.usesRuntimePath) {
    plan.parents ??= new Map()
  } else {
    plan.fieldsByPath.set(compilerPath.pathKey, descriptor)
  }
  return descriptor
}

/**
 * @param {ConfiguredJitCompilationContext} context
 * @param {JitFieldDescriptor} descriptor
 * @param {CompiledArguments['missing']} missing
 * @param {StringifyArguments} stringifyArguments
 */
function compileArgumentFactory (context, descriptor, missing, stringifyArguments) {
  let literalIndex = 0
  const argumentSource = stringifyArguments(descriptor.staticArguments, hoist)
  if (missing.length === 0 && argumentSource === '{}') return 'undefined'

  const name = `ddTraceArguments${descriptor.id}`
  const hasLiterals = descriptor.literals !== undefined
  const parameters = hasLiterals ? 'variableValues, cloneValue, __context' : 'variableValues, cloneValue'
  let source = `function ${name} (${parameters}) {\n  const args = `
  source += hasLiterals
    ? `cloneValue === undefined ? ${argumentSource} : cloneValue(${argumentSource})\n`
    : `${argumentSource}\n`
  const pathsByVariable = new Map()

  for (const { path, valueNode } of missing) {
    const variableName = valueNode.name.value
    let paths = pathsByVariable.get(variableName)
    if (paths === undefined) {
      paths = []
      pathsByVariable.set(variableName, paths)
    }
    paths.push(path)
  }

  let variableIndex = 0
  for (const [variableName, paths] of pathsByVariable) {
    const variableSource = `ddTraceVariable${variableIndex++}`
    const quotedName = quoteString(variableName)
    source += `  if (variableValues !== undefined && Object.hasOwn(variableValues, ${quotedName})) {
    const ${variableSource} = cloneValue === undefined
      ? variableValues[${quotedName}]
      : cloneValue(variableValues[${quotedName}])
`
    for (const path of paths) {
      source += `    ${compileArgumentPath(path)} = ${variableSource}\n`
    }
    source += '  }\n'
  }

  source += '  return args\n}\n'
  context.hoistedFunctions.push(source)
  return name

  /** @param {unknown} value */
  function hoist (value) {
    const name = `literal${literalIndex++}`
    descriptor.literals ??= {}
    descriptor.literals[name] = value
    return name
  }
}

/**
 * @param {ArgumentPath} path
 */
function compileArgumentPath (path) {
  let source = 'args'
  for (let current = path; current !== undefined; current = current.prev) {
    source += `[${quoteString(current.key)}]`
  }
  return source
}

/**
 * @param {string} value
 */
function quoteString (value) {
  const json = JSON.stringify(value)
  const content = json.slice(1, -1)
    .replaceAll("'", String.raw`\'`)
    .replaceAll(String.raw`\"`, '"')
  return `'${content}'`
}

/**
 * @param {unknown} path
 * @returns {CompilerPathAnalysis | undefined}
 */
function analyzeCompilerPath (path) {
  const segments = []
  let current = path
  while (current !== undefined) {
    /* istanbul ignore next: only a future graphql-jit path representation can exercise this fallback. */
    if (current === null || typeof current !== 'object') return

    const key = Reflect.get(current, 'key')
    const type = Reflect.get(current, 'type')
    /* istanbul ignore next: only a future graphql-jit path segment can exercise this fallback. */
    if (typeof key !== 'string' || (type !== 'literal' && type !== 'meta' && type !== 'variable')) return

    segments.push({ key, type })
    current = Reflect.get(current, 'prev')
  }

  const collapsedPathSegments = []
  let lastLiteralPathKey
  let parentPathKey
  let pathDepth = 0
  let pathKey = ''
  let runtimePath = '['
  let selectionDepth = 0
  for (let index = segments.length - 1; index >= 0; index--) {
    const { key, type } = segments[index]
    pathKey += `${type}:${key}/`
    if (type === 'meta') continue

    if (pathDepth !== 0) {
      runtimePath += ', '
    }

    if (type === 'literal') {
      collapsedPathSegments.push(key)
      parentPathKey = lastLiteralPathKey
      lastLiteralPathKey = pathKey
      runtimePath += `'${key}'`
      selectionDepth++
    } else {
      collapsedPathSegments.push('*')
      runtimePath += key
    }
    pathDepth++
  }
  runtimePath += ']'

  return {
    collapsedPath: collapsedPathSegments.join('.'),
    collapsedPathSegments,
    parentPathKey,
    pathDepth,
    pathKey,
    runtimePath,
    selectionDepth,
  }
}

module.exports = createGraphqlJitRuntime
