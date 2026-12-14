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
 * @typedef {{
 *   descriptor: JitFieldDescriptor,
 *   parentPath: string,
 *   parentIndexes: number,
 *   prefixLength: number
 * }} FieldShape
 * @typedef {{ fields: JitFieldDescriptor[], parents?: Map<string, number>, shapes?: FieldShape[] }} JitPlan
 * @typedef {{ key: string | number, prev?: RuntimePath }} RuntimePath
 * @typedef {Record<string | number, number>} BindingPath
 * @typedef {{
 *   prefix: RuntimePath,
 *   shape: FieldShape,
 *   parent?: BindingPath,
 *   parentId?: number,
 *   path?: BindingPath,
 *   bound?: number,
 *   ids: Map<number | undefined, number>
 * }} FieldBindings
 * @typedef {{
 *   jitPlan: JitPlan,
 *   jitBindings?: { fields: FieldBindings[], paths: Map<string, BindingPath> }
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
 *   bindField: (root: JitExecution, id: number, prefix: RuntimePath, suffix?: (string | number)[]) => number,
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
    // The first read binds the field. Later reads can reuse it unless a list inside
    // this handler varies the suffix independently of the handler's prefix.
    const binding = `__context.ddTrace.jitBindings.fields[${descriptor.id}]`
    const readId = typeof id === 'number' || descriptor.collapsedPathSegments.includes('*')
      ? id
      : `${binding}.prefix === __path ? ${binding}.bound : ${id}`
    const readDefaultInScope = '__context.ddTrace.jitRuntime.readDefaultInScope(' +
      `__context.ddTrace, ${readId}, ${parentPath}, ` +
      `__context.ddTrace.config.collapse ? undefined : ${runtimePath})`
    const collapsedRead = typeof id === 'number'
      ? `(__context.ddTrace !== undefined && __context.ddTrace.jitTraceFirst ? ${readDefaultInScope} : ${sourcePath})`
      : sourcePath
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
 * Shared abstract handlers only know the suffix of the response path at compile time.
 * Keep their cache key intact and bind the descriptor to the caller at execution time.
 * @param {ConfiguredJitCompilationContext} context
 * @param {number} id
 * @param {string} suffix
 */
function compileDescriptorId (context, id, suffix) {
  if (context.runtimePathVar !== '__path' || !context.usesRuntimePath) return id
  context.usesRuntimePath.value = true
  const dynamicSuffix = context.ddTracePlan.fields[id].collapsedPathSegments.includes('*') ? `, ${suffix}` : ''
  return `__context.ddTrace.jitRuntime.bindField(__context.ddTrace, ${id}, __path${dynamicSuffix})`
}

/**
 * @param {RuntimePath | undefined} prefix
 * @param {(string | number)[]} suffix
 */
function fullPath (prefix, suffix) {
  const path = []
  for (let node = prefix; node; node = node.prev) path.push(node.key)
  path.reverse()
  for (const key of suffix) path.push(key)
  return path
}

/**
 * @param {CreateFieldMetadata} createFieldMetadata
 * @param {JitExecution} root
 * @param {number} id
 * @param {RuntimePath} prefix
 * @param {(string | number)[]} [suffix]
 */
function bindField (createFieldMetadata, root, id, prefix, suffix) {
  let binding = root.jitBindings?.fields[id]
  if (!suffix && binding?.prefix === prefix) return binding.bound
  let key = binding && listKey(binding.shape, prefix, suffix)
  if (key === undefined) {
    binding = bindPath(createFieldMetadata, root, id, prefix)
    key = listKey(binding.shape, prefix, suffix)
  }
  let parentId = binding.parentId
  if (binding.parent) {
    // A list field owns every item. Ignore its own indexes, but preserve outer ones.
    const { parentIndexes } = binding.shape
    parentId = binding.parent[parentIndexes ? listKey(binding.shape, prefix, suffix, parentIndexes) : key]
  }
  if (binding.bound === undefined || binding.parentId !== parentId) {
    binding.bound = descriptorForParent(root.jitPlan.fields, binding, parentId)
    binding.parentId = parentId
  }
  binding.prefix = prefix
  if (binding.path) binding.path[key] = binding.bound
  return binding.bound
}

/**
 * @param {JitFieldDescriptor[]} fields
 * @param {FieldBindings} binding
 * @param {number | undefined} parentId
 */
function descriptorForParent (fields, { ids, shape }, parentId) {
  const cached = ids.get(parentId)
  if (cached !== undefined) return cached
  const id = fields.length
  fields.push({ ...shape.descriptor, id, parentId })
  ids.set(parentId, id)
  return id
}

/**
 * Match the caller's response names and collect indexes from inner to outer.
 * Use a numeric key for a single list, '' for no list and undefined for a different alias.
 * @param {FieldShape} shape
 * @param {RuntimePath} current
 * @param {(string | number)[]} [suffix]
 * @param {number} [skip]
 */
function listKey (shape, current, suffix, skip = 0) {
  const segments = shape.descriptor.collapsedPathSegments
  let offset = shape.prefixLength
  let index
  if (suffix) {
    for (let i = suffix.length - 1; i >= 0; i--) {
      const key = suffix[i]
      if (typeof key === 'number' && skip-- <= 0) index = index === undefined ? key : `${index}.${key}`
    }
  }
  while (current) {
    const { key } = current
    if (typeof key === 'number') {
      if (segments[--offset] !== '*') return
      if (skip-- <= 0) index = index === undefined ? key : `${index}.${key}`
    } else if (segments[--offset] !== key) return
    current = current.prev
  }
  if (offset === 0) return index ?? ''
}

/**
 * Only cache query metadata. Never retain the caller's linked path, concrete
 * indexes, parent bindings or span state in the shared plan.
 * @param {CreateFieldMetadata} createFieldMetadata
 * @param {JitFieldDescriptor} template
 * @param {RuntimePath} prefix
 * @returns {FieldShape}
 */
function createShape (createFieldMetadata, template, prefix) {
  const segments = fullPath(prefix, template.collapsedPathSegments).map(collapseIndex)
  const collapsedPath = segments.join('.')
  let parentIndexes = 0
  while (segments[segments.length - 2 - parentIndexes] === '*') parentIndexes++
  return {
    descriptor: {
      ...template,
      ...createFieldMetadata(template.parentTypeName, template.fieldName, template.returnType, collapsedPath),
      collapsedPath,
      collapsedPathSegments: segments,
      pathDepth: segments.length,
      selectionDepth: segments.filter(key => key !== '*').length,
    },
    parentPath: segments.slice(0, -1 - parentIndexes).join('.'),
    parentIndexes,
    prefixLength: segments.length - template.pathDepth,
  }
}

/**
 * @param {CreateFieldMetadata} createFieldMetadata
 * @param {JitExecution} root
 * @param {number} id
 * @param {RuntimePath} prefix
 * @returns {FieldBindings}
 */
function bindPath (createFieldMetadata, root, id, prefix) {
  // Compiled queries can execute concurrently. Only extend the execution's own copy.
  if (!root.jitBindings) {
    root.jitPlan = { ...root.jitPlan, fields: [...root.jitPlan.fields] }
    root.jitBindings = { fields: [], paths: new Map() }
  }
  const { fields, parents, shapes } = root.jitPlan
  const bindings = root.jitBindings
  const template = fields[id]
  // Aliases may share a handler. Reuse its path records only while the response names match.
  let shape = shapes[id]
  if (!shape || listKey(shape, prefix) === undefined) {
    shape = createShape(createFieldMetadata, template, prefix)
    shapes[id] = shape
  }
  const { parentPath, descriptor: { collapsedPath, pathDepth, selectionDepth } } = shape
  let path
  if (template.fieldNode.selectionSet) {
    path = bindings.paths.get(collapsedPath) ?? (pathDepth - selectionDepth === 1 ? [] : Object.create(null))
    bindings.paths.set(collapsedPath, path)
  }
  const binding = {
    prefix,
    shape,
    parent: bindings.paths.get(parentPath),
    parentId: parents?.get(parentPath),
    path,
    ids: bindings.fields[id]?.ids ?? new Map(),
    bound: undefined,
  }
  bindings.fields[id] = binding
  return binding
}

/** @param {string | number} key */
function collapseIndex (key) {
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
  return { fields: plan.fields, parents: plan.parents, shapes: plan.parents ? [] : undefined }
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
