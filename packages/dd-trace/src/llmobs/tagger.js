'use strict'

const log = require('../log')
const Sampler = require('../sampler')
const { formatKnuthRate } = require('../util')
const { SPAN_TYPE } = require('../../../../ext/tags')
const {
  MODEL_NAME,
  MODEL_PROVIDER,
  SESSION_ID,
  EXPERIMENT_TAGS,
  SESSION_ID_TRACE_DEFAULT_KEY,
  ML_APP,
  SPAN_KIND,
  EXPERIMENT_EXPECTED_OUTPUT,
  EXPERIMENT_INPUT,
  EXPERIMENT_OUTPUT,
  INPUT_VALUE,
  OUTPUT_DOCUMENTS,
  INPUT_DOCUMENTS,
  OUTPUT_VALUE,
  METADATA,
  COST_TAGS,
  AGENT_MANIFEST,
  AGENT_VERSION,
  METRICS,
  TOOL_DEFINITIONS,
  INTENT,
  PARENT_ID_KEY,
  INPUT_MESSAGES,
  OUTPUT_MESSAGES,
  TAGS,
  NAME,
  PARENT_AGENT_NAME,
  PARENT_AGENT_SPAN_ID,
  PARENT_AGENT_VERSION,
  PROPAGATED_PARENT_ID_KEY,
  PROPAGATED_PARENT_AGENT_ID_KEY,
  PROPAGATED_PARENT_AGENT_NAME_KEY,
  ROOT_PARENT_ID,
  METRIC_KEY_ALIASES,
  INTEGRATION,
  DECORATOR,
  PROPAGATED_ML_APP_KEY,
  PROPAGATED_SESSION_ID_KEY,
  DEFAULT_PROMPT_NAME,
  INTERNAL_CONTEXT_VARIABLE_KEYS,
  INTERNAL_QUERY_VARIABLE_KEYS,
  INPUT_PROMPT,
  ROUTING_API_KEY,
  ROUTING_SITE,
  PROMPT_TRACKING_INSTRUMENTATION_METHOD,
  INSTRUMENTATION_METHOD_ANNOTATED,
  SAMPLE_RATE,
  SAMPLING_DECISION,
  SAMPLING_DECISION_SAMPLED,
  SAMPLING_DECISION_DROPPED,
  PROPAGATED_SAMPLE_RATE_KEY,
  PROPAGATED_SAMPLING_DECISION_KEY,
  TRACE_ID,
} = require('./constants/tags')
const { buildAgentDeclaration } = require('./agent-manifest')
const { storage } = require('./storage')
const {
  findGenAIAncestorSpanId,
  resolveAgentAttribution,
  validateCostTags,
  writeBridgeTags,
  validateToolDefinitions,
  generateLlmObsTraceId,
  getPropagatedLlmObsTraceId,
  getPropagatedValue,
} = require('./util')

// global registry of LLMObs spans
// maps LLMObs spans to their annotations
const registry = new WeakMap()

class LLMObsTagger {
  /** @type {import('../config/config-base')} */
  #config

  /** @type {import('../sampler') | null} */
  #sampler = null

  constructor (config, softFail = false) {
    this.#config = config

    this.softFail = softFail
  }

  /**
   * The sampler reads its rate from `config.llmobs.DD_LLMOBS_SAMPLE_RATE`, which can change
   * at runtime (e.g. via remote config). Rebuild the sampler whenever the rate
   * changes so decisions reflect the current config, while reusing the existing
   * sampler when it hasn't.
   *
   * @returns {import('../sampler')}
   */
  #getSampler () {
    const rate = this.#config.llmobs?.DD_LLMOBS_SAMPLE_RATE ?? 1
    if (this.#sampler === null || rate !== this.#sampler.rate()) {
      this.#sampler = new Sampler(rate)
    }
    return this.#sampler
  }

  static get tagMap () {
    return registry
  }

  static getSpanKind (span) {
    return registry.get(span)?.[SPAN_KIND]
  }

  registerLLMObsSpan (span, {
    modelName,
    modelProvider,
    sessionId,
    mlApp,
    parent,
    kind,
    name,
    integration,
    agentVersion,
    _decorator,
    _experimentTags,
  } = {}) {
    // Do not register it in the map if it does not have an LLMObs span kind.
    if (!this.#config.llmobs.DD_LLMOBS_ENABLED || !kind) return

    const traceTags = span.context()._trace.tags

    const spanMlApp =
      mlApp ||
      registry.get(parent)?.[ML_APP] ||
      getPropagatedValue(traceTags, PROPAGATED_ML_APP_KEY) ||
      this.#config.llmobs.DD_LLMOBS_ML_APP ||
      this.#config.service // this should always have a default

    if (!spanMlApp) {
      throw new Error(
        '[LLMObs] Cannot start an LLMObs span without an mlApp configured.' +
        'Ensure this configuration is set before running your application.'
      )
    }

    this._register(span)

    const llmobsTraceId =
      registry.get(parent)?.[TRACE_ID] ??
      getPropagatedLlmObsTraceId(traceTags) ??
      generateLlmObsTraceId(span._startTime)
    this._setTag(span, TRACE_ID, llmobsTraceId)

    // When the registering span sits below an OTel `gen_ai.*` ancestor, use
    // that ancestor as the parent_id fallback and suppress the bridge
    // parent_id tag so the indexer doesn't invert the trace.
    const genAIAncestorSpanId = findGenAIAncestorSpanId(span)

    writeBridgeTags(span, { includeParentId: genAIAncestorSpanId === null, llmobsTraceId })

    this._setTag(span, ML_APP, spanMlApp)

    if (name) this._setTag(span, NAME, name)

    this._setTag(span, SPAN_KIND, kind)
    if (modelName) this.tagModelName(span, modelName)
    if (modelProvider) this._setTag(span, MODEL_PROVIDER, modelProvider)

    sessionId ||= registry.get(parent)?.[SESSION_ID] ||
      traceTags[SESSION_ID_TRACE_DEFAULT_KEY] ||
      getPropagatedValue(traceTags, PROPAGATED_SESSION_ID_KEY)
    if (sessionId) this._setTag(span, SESSION_ID, sessionId)
    if (integration) this._setTag(span, INTEGRATION, integration)
    if (_decorator) this._setTag(span, DECORATOR, _decorator)

    const parentId =
      parent?.context().toSpanId() ??
      getPropagatedValue(traceTags, PROPAGATED_PARENT_ID_KEY) ??
      genAIAncestorSpanId ??
      ROOT_PARENT_ID
    this._setTag(span, PARENT_ID_KEY, parentId)

    this.#tagSamplingDecision(span, parent)
    this.#tagAgentAttribution(span, parent)

    // apply annotation context
    const annotationContext = storage.getStore()?.annotationContext

    // apply annotation context tags
    const tags = annotationContext?.tags
    if (tags) this.tagSpanTags(span, tags)

    // Experiment context flows down the span tree, matching Python, which carries it on the span context.
    // It stays out of annotationContext and is applied after its tags, so a user's nested
    // annotationContext({ tags }) can neither replace it nor reassign the span to another run.
    const experimentTags = _experimentTags ?? registry.get(parent)?.[EXPERIMENT_TAGS]
    if (experimentTags) {
      this._setTag(span, EXPERIMENT_TAGS, experimentTags)
      this.tagSpanTags(span, experimentTags)
    }

    // apply after tags so only keys present at span start are accepted.
    if (annotationContext?.costTags != null) {
      this.tagCostTags(span, annotationContext.costTags, 'annotation_context')
    }

    const agentDeclarations = /** @type {import('./agent-manifest').AgentDeclaration[] | undefined} */ (
      storage.getStore()?.agentDeclarations
    )
    if (agentDeclarations) this.#applyAgentDeclarations(span, agentDeclarations)
    // The span's own version wins over the enclosing contexts.
    if (agentVersion) this._setTag(span, AGENT_VERSION, agentVersion)

    // apply annotation context name
    const annotationContextName = annotationContext?.name
    if (annotationContextName) this._setTag(span, NAME, annotationContextName)

    // apply annotation context prompt
    const annotationContextPrompt = annotationContext?.prompt
    if (annotationContextPrompt) this.tagPrompt(span, annotationContextPrompt)

    const routing = storage.getStore()?.routingContext
    if (routing) {
      this._setTag(span, ROUTING_API_KEY, routing.apiKey)
      if (routing.site) {
        this._setTag(span, ROUTING_SITE, routing.site)
      }
    }
  }

  /**
   * Applies the agents declared by the enclosing annotation contexts, outermost first, to every span in the block.
   * Both are emitted only if the span is an agent when it finishes, since some integrations promote a span to an
   * agent after registration.
   *
   * @param {import('../opentracing/span')} span
   * @param {import('./agent-manifest').AgentDeclaration[]} declarations
   */
  #applyAgentDeclarations (span, declarations) {
    for (const declaration of declarations) {
      if (declaration.version) this._setTag(span, AGENT_VERSION, declaration.version)
      if (declaration.manifest) this.#tagAgentManifestFields(span, declaration.manifest)
    }
  }

  /**
   * Tags the agent a caller declared on an agent span, merged onto what earlier annotations declared.
   *
   * @param {import('../opentracing/span')} span
   * @param {unknown} agent
   */
  tagAgent (span, agent) {
    const declaration = buildAgentDeclaration(agent)
    if (!declaration) return
    if (declaration.version) this._setTag(span, AGENT_VERSION, declaration.version)
    if (declaration.manifest) this.#tagAgentManifestFields(span, declaration.manifest)
  }

  /**
   * @param {import('../opentracing/span')} span
   * @param {import('./agent-manifest').AgentManifestFields} manifest
   */
  #tagAgentManifestFields (span, manifest) {
    // A shallow update, matching dd-trace-py: each declaration is already validated, so a later field replaces an
    // earlier one whole (`model_settings` included) and an unset or invalid one leaves it in place. Declarations are
    // never mutated, so the first one is stored without a copy.
    const existing = registry.get(span)?.[AGENT_MANIFEST]
    this._setTag(span, AGENT_MANIFEST, existing ? { ...existing, ...manifest } : manifest)
  }

  #tagSamplingDecision (span, parent) {
    const traceTags = span.context()._trace.tags
    const parentTags = registry.get(parent)

    let sampleRate, samplingDecision
    if (parentTags) {
      // Local LLMObs parent: inherit its decision.
      sampleRate = parentTags[SAMPLE_RATE]
      samplingDecision = parentTags[SAMPLING_DECISION]
    } else if (getPropagatedValue(traceTags, PROPAGATED_PARENT_ID_KEY)) {
      // Distributed LLMObs parent: inherit whatever was propagated. This may be
      // absent if the upstream service predates sampling propagation, in which
      // case we make no decision here rather than starting a divergent one.
      sampleRate = getPropagatedValue(traceTags, PROPAGATED_SAMPLE_RATE_KEY)
      samplingDecision = getPropagatedValue(traceTags, PROPAGATED_SAMPLING_DECISION_KEY)
    } else {
      // Root span: make the trace's one sampling decision.
      const sampler = this.#getSampler()
      sampleRate = formatKnuthRate(sampler.rate())
      samplingDecision = sampler.isSampled(span) ? SAMPLING_DECISION_SAMPLED : SAMPLING_DECISION_DROPPED
    }

    if (sampleRate != null) this._setTag(span, SAMPLE_RATE, sampleRate)
    if (samplingDecision != null) this._setTag(span, SAMPLING_DECISION, samplingDecision)
  }

  /**
   * Store the nearest agent ancestor on the span so it can be surfaced as
   * `meta.agent_attribution` at finish, along with that agent's version, which the agent panel reads
   * off each span to attribute its spend. Resolved once here, at registration, so downstream children
   * inherit it with a single lookup rather than walking the ancestor chain.
   *
   * @param {import('../opentracing/span')} span
   * @param {import('../opentracing/span')} [parent] the LLMObs parent span, if any
   */
  // TODO: spans whose kind changes after registration (e.g. claude-agent-sdk tools promoted to
  // sub-agents) will not retroactively update already-finished children's attribution. Follow up.
  #tagAgentAttribution (span, parent) {
    let name, spanId, version
    if (registry.has(parent)) {
      // Local LLMObs parent: attribute to it if it is an agent, else inherit its resolution.
      ({ name, spanId, version } = resolveAgentAttribution(registry.get(parent), parent))
    } else {
      const traceTags = span.context()._trace.tags
      if (getPropagatedValue(traceTags, PROPAGATED_PARENT_ID_KEY)) {
        // Distributed LLMObs parent: inherit the nearest agent propagated from upstream. The
        // name may be absent when the upstream hop ran an older SDK or its name was not
        // wire-safe; the id-only case is expected and the backend resolves the name by span id.
        name = getPropagatedValue(traceTags, PROPAGATED_PARENT_AGENT_NAME_KEY)
        spanId = getPropagatedValue(traceTags, PROPAGATED_PARENT_AGENT_ID_KEY)
      }
    }

    if (name != null) this._setTag(span, PARENT_AGENT_NAME, name)
    if (spanId != null) this._setTag(span, PARENT_AGENT_SPAN_ID, spanId)
    if (version) this._setTag(span, PARENT_AGENT_VERSION, version)
  }

  // TODO: similarly for the following `tag` methods,
  // how can we transition from a span weakmap to core API functionality
  tagLLMIO (span, inputData, outputData) {
    this.#tagMessages(span, inputData, INPUT_MESSAGES)
    this.#tagMessages(span, outputData, OUTPUT_MESSAGES)
  }

  tagEmbeddingIO (span, inputData, outputData) {
    this.#tagDocuments(span, inputData, INPUT_DOCUMENTS)
    this.#tagText(span, outputData, OUTPUT_VALUE)
  }

  tagRetrievalIO (span, inputData, outputData) {
    this.#tagText(span, inputData, INPUT_VALUE)
    this.#tagDocuments(span, outputData, OUTPUT_DOCUMENTS)
  }

  /**
   * Tags arbitrary JSON-compatible experiment input and output without converting structured values to text.
   *
   * @param {import('../opentracing/span')} span
   * @param {unknown} inputData
   * @param {unknown} outputData
   */
  tagExperimentIO (span, inputData, outputData) {
    this.#tagExperimentValue(span, inputData, EXPERIMENT_INPUT, 'input')
    this.#tagExperimentValue(span, outputData, EXPERIMENT_OUTPUT, 'output')
  }

  /**
   * Stores the expected output for an experiment span.
   *
   * @param {import('../opentracing/span')} span
   * @param {unknown} expectedOutput
   */
  tagExperimentExpectedOutput (span, expectedOutput) {
    this.#tagExperimentValue(span, expectedOutput, EXPERIMENT_EXPECTED_OUTPUT, 'expected output')
  }

  tagTextIO (span, inputData, outputData) {
    this.#tagText(span, inputData, INPUT_VALUE)
    this.#tagText(span, outputData, OUTPUT_VALUE)
  }

  tagToolDefinitions (span, toolDefinitions) {
    const validatedToolDefinitions = validateToolDefinitions(toolDefinitions)

    if (validatedToolDefinitions.length > 0) {
      this._setTag(span, TOOL_DEFINITIONS, validatedToolDefinitions)
    } else {
      this.#handleFailure('Tool definitions must be a non-empty array.', 'invalid_tool_definitions')
    }
  }

  /**
   * @param {import('../opentracing/span')} span
   * @param {string} intent
   */
  tagIntent (span, intent) {
    this._setTag(span, INTENT, intent)
  }

  /**
   * @param {import('../opentracing/span')} span
   * @returns {string | undefined}
   */
  getSessionId (span) {
    return registry.get(span)?.[SESSION_ID]
  }

  /**
   * @param {import('../opentracing/span')} span
   * @param {string} sessionId
   */
  tagSessionId (span, sessionId) {
    this._setTag(span, SESSION_ID, sessionId)
  }

  tagMetadata (span, metadata) {
    const existingMetadata = registry.get(span)?.[METADATA]
    if (existingMetadata) {
      Object.assign(existingMetadata, metadata)
    } else {
      this._setTag(span, METADATA, metadata)
    }
  }

  tagMetrics (span, metrics) {
    const filterdMetrics = {}
    for (const [key, value] of Object.entries(metrics)) {
      // processing these specifically for our metrics ingestion
      const processedKey = METRIC_KEY_ALIASES[key] ?? key

      if (typeof value === 'number') {
        filterdMetrics[processedKey] = value
      } else {
        this.#handleFailure(`Value for metric '${key}' must be a number, instead got ${value}`, 'invalid_metrics')
      }
    }

    const existingMetrics = registry.get(span)?.[METRICS]
    if (existingMetrics) {
      Object.assign(existingMetrics, filterdMetrics)
    } else {
      this._setTag(span, METRICS, filterdMetrics)
    }
  }

  tagSpanTags (span, tags) {
    const currentTags = registry.get(span)?.[TAGS]
    if (currentTags) {
      Object.assign(currentTags, tags)
    } else {
      // Copied so a later annotation cannot write into a caller's object shared by an annotation context. The copy
      // reads caller getters and Proxy traps during span registration, so it must not throw into the application.
      let copy
      try {
        copy = { ...tags }
      } catch {
        log.warn('Dropping span tags that could not be read.')
        return
      }
      this._setTag(span, TAGS, copy)
    }
  }

  /**
   * Validates and tags cost tag keys on an LLMObs span. Cost tag references are validated against
   * the span's already-applied tags, which are read from the registry.
   * @param {import('../opentracing/span')} span
   * @param {unknown} costTags Raw user-provided cost tags; validated here.
   * @param {'annotate' | 'annotation_context'} source
   */
  tagCostTags (span, costTags, source) {
    const spanTags = registry.get(span)?.[TAGS] || {}
    const validatedCostTags = validateCostTags(span, costTags, source, spanTags)
    if (!validatedCostTags.length) return

    // Might consider switching to a `Set` if per-span cost tag cardinality grows large enough that
    // this `.includes`/`.push` merge becomes a hot spot
    const currentCostTags = registry.get(span)?.[COST_TAGS]
    if (currentCostTags) {
      for (const costTag of validatedCostTags) {
        if (!currentCostTags.includes(costTag)) {
          currentCostTags.push(costTag)
        }
      }
    } else {
      this._setTag(span, COST_TAGS, validatedCostTags)
    }
  }

  /**
   * Tags a prompt on an LLMObs span.
   * @param {import('../opentracing/span')} span
   * @param {string | Record<string, unknown>} prompt
   * @param {boolean?} strictValidation
   *   whether to validate the prompt against the strict schema, used for auto-instrumentation
   */
  tagPrompt (span, prompt, strictValidation = false) {
    const spanKind = registry.get(span)?.[SPAN_KIND]
    if (spanKind !== 'llm') {
      log.warn('Dropping prompt on non-LLM span kind, annotating prompts is only supported for LLM span kinds.')
      return
    }

    if (!prompt || typeof prompt !== 'object') {
      this.#handleFailure('Prompt must be an object.', 'invalid_prompt')
      return
    }

    const mlApp = registry.get(span)?.[ML_APP] // this should be defined at this point
    const {
      id,
      version,
      tags,
      variables,
      template,
      contextVariables,
      queryVariables,
      promptUuid,
      promptVersionUuid,
    } = prompt

    if (strictValidation) {
      if (id == null) {
        this.#handleFailure('Prompt ID is required.', 'invalid_prompt')
        return
      }

      if (template == null) {
        this.#handleFailure('Prompt template is required.', 'invalid_prompt')
        return
      }
    }

    const currentPrompt = registry.get(span)?.[INPUT_PROMPT]
    const replacesPrompt = id != null || version != null || template != null
    const finalPromptId = id ?? `${mlApp}_${DEFAULT_PROMPT_NAME}`
    const finalCtxVariablesKeys = contextVariables ?? ['context']
    const finalQueryVariablesKeys = queryVariables ?? ['question']

    // validate prompt id
    if (typeof finalPromptId !== 'string') {
      this.#handleFailure('Prompt ID must be a string.', 'invalid_prompt')
      return
    }

    // validate prompt context variables keys
    if (Array.isArray(finalCtxVariablesKeys)) {
      for (const key of finalCtxVariablesKeys) {
        if (typeof key !== 'string') {
          this.#handleFailure('Prompt context variables keys must be an array of strings.', 'invalid_prompt')
          return
        }
      }
    } else if (finalCtxVariablesKeys) {
      this.#handleFailure('Prompt context variables keys must be an array.', 'invalid_prompt')
      return
    }

    // validate prompt query variables keys
    if (Array.isArray(finalQueryVariablesKeys)) {
      for (const key of finalQueryVariablesKeys) {
        if (typeof key !== 'string') {
          this.#handleFailure('Prompt query variables keys must be an array of strings.', 'invalid_prompt')
          return
        }
      }
    } else if (finalQueryVariablesKeys) {
      this.#handleFailure('Prompt query variables keys must be an array.', 'invalid_prompt')
      return
    }

    // validate prompt version
    if (version && typeof version !== 'string') {
      this.#handleFailure('Prompt version must be a string.', 'invalid_prompt')
      return
    }

    if (promptUuid != null && typeof promptUuid !== 'string') {
      this.#handleFailure('Prompt UUID must be a string.', 'invalid_prompt')
      return
    }

    if (promptVersionUuid != null && typeof promptVersionUuid !== 'string') {
      this.#handleFailure('Prompt version UUID must be a string.', 'invalid_prompt')
      return
    }

    // validate prompt tags
    if (tags && (typeof tags !== 'object' || tags instanceof Map)) {
      this.#handleFailure('Prompt tags must be an non-Map object.', 'invalid_prompt')
      return
    } else if (tags) {
      for (const [key, value] of Object.entries(tags)) {
        if (typeof key !== 'string' || typeof value !== 'string') {
          this.#handleFailure('Prompt tags must be an object of string key-value pairs.', 'invalid_prompt')
          return
        }
      }
    }

    // validate prompt template is either string or list of messages
    if (template && !(typeof template === 'string' || Array.isArray(template))) {
      this.#handleFailure('Prompt template must be a string or an array of messages.', 'invalid_prompt')
      return
    }

    if (Array.isArray(template)) {
      for (const item of template) {
        const valid = item?.type === 'placeholder'
          ? typeof item.name === 'string'
          : typeof item?.role === 'string' && typeof item?.content === 'string'
        if (!valid) {
          this.#handleFailure(
            'Prompt chat template must contain messages or message placeholders.', 'invalid_prompt'
          )
          return
        }
      }
    }

    // validate variables are a string-string mapping
    if (variables && (typeof variables !== 'object' || variables instanceof Map)) {
      this.#handleFailure('Prompt variables must be an non-Map object.', 'invalid_prompt')
      return
    } else if (variables) {
      for (const [key, value] of Object.entries(variables)) {
        if (typeof key !== 'string' || typeof value !== 'string') {
          this.#handleFailure('Prompt variables must be an object of string key-value pairs.', 'invalid_prompt')
          return
        }
      }
    }

    let finalTemplate, finalChatTemplate
    if (typeof template === 'string') {
      finalTemplate = template
    } else if (Array.isArray(template)) {
      finalChatTemplate = template.map(item => item.type === 'placeholder'
        ? { type: 'placeholder', name: item.name }
        : { role: item.role, content: item.content })
    }

    const validatedPrompt = {}
    if (finalPromptId && (!currentPrompt || replacesPrompt)) validatedPrompt.id = finalPromptId
    if (version) validatedPrompt.version = version
    if (promptUuid) validatedPrompt.prompt_uuid = promptUuid
    if (promptVersionUuid) validatedPrompt.prompt_version_uuid = promptVersionUuid
    if (variables) validatedPrompt.variables = variables
    if (finalTemplate) validatedPrompt.template = finalTemplate
    if (finalChatTemplate?.length) validatedPrompt.chat_template = finalChatTemplate
    if (tags) validatedPrompt.tags = tags
    if (finalCtxVariablesKeys && (!currentPrompt || replacesPrompt || contextVariables != null)) {
      validatedPrompt[INTERNAL_CONTEXT_VARIABLE_KEYS] = finalCtxVariablesKeys
    }
    if (finalQueryVariablesKeys && (!currentPrompt || replacesPrompt || queryVariables != null)) {
      validatedPrompt[INTERNAL_QUERY_VARIABLE_KEYS] = finalQueryVariablesKeys
    }

    if (currentPrompt) {
      if (replacesPrompt) {
        if (promptUuid == null) currentPrompt.prompt_uuid = undefined
        if (promptVersionUuid == null) currentPrompt.prompt_version_uuid = undefined
      }
      Object.assign(currentPrompt, validatedPrompt)
    } else {
      this._setTag(span, INPUT_PROMPT, validatedPrompt)
    }

    this.tagSpanTags(span, { [PROMPT_TRACKING_INSTRUMENTATION_METHOD]: INSTRUMENTATION_METHOD_ANNOTATED })
  }

  changeKind (span, newKind) {
    this._setTag(span, SPAN_KIND, newKind)
  }

  tagModelName (span, modelName) {
    this._setTag(span, MODEL_NAME, modelName)
  }

  setName (span, name) {
    this._setTag(span, NAME, name)
  }

  #tagText (span, data, key) {
    if (data) {
      if (typeof data === 'string') {
        this._setTag(span, key, data)
      } else {
        try {
          this._setTag(span, key, JSON.stringify(data))
        } catch {
          const type = key === INPUT_VALUE ? 'input' : 'output'
          this.#handleFailure(`Failed to parse ${type} value, must be JSON serializable.`, 'invalid_io_text')
        }
      }
    }
  }

  /**
   * Validates and stores one free-form experiment I/O value.
   *
   * @param {import('../opentracing/span')} span
   * @param {unknown} data
   * @param {string} key
   * @param {string} type
   */
  #tagExperimentValue (span, data, key, type) {
    if (data === undefined) return

    try {
      if (JSON.stringify(data) !== undefined) {
        this._setTag(span, key, data)
        return
      }
    } catch {}

    this.#handleFailure(`Failed to parse ${type} value, must be JSON serializable.`, 'invalid_io_text')
  }

  #tagDocuments (span, data, key) {
    if (!data) {
      return
    }

    if (!Array.isArray(data)) {
      data = [data]
    }

    const documents = []
    for (const document of data) {
      if (typeof document === 'string') {
        documents.push({ text: document })
        continue
      }

      if (document == null || typeof document !== 'object') {
        this.#handleFailure('Documents must be a string, object, or list of objects.', 'invalid_embedding_io')
        continue
      }

      const { text, name, id, score } = document

      const valid = typeof text === 'string'
      if (!valid) {
        this.#handleFailure('Document text must be a string.', 'invalid_embedding_io')
      }

      const documentObj = { text }

      const condition1 = this.#tagConditionalString(name, 'Document name', documentObj, 'name')
      const condition2 = this.#tagConditionalString(id, 'Document ID', documentObj, 'id')
      const condition3 = this.#tagConditionalNumber(score, 'Document score', documentObj, 'score')

      if (valid && condition1 && condition2 && condition3) {
        documents.push(documentObj)
      }
    }

    if (documents.length) {
      this._setTag(span, key, documents)
    }
  }

  #filterToolCalls (toolCalls) {
    if (!Array.isArray(toolCalls)) {
      toolCalls = [toolCalls]
    }

    const filteredToolCalls = []
    for (const toolCall of toolCalls) {
      if (typeof toolCall !== 'object') {
        this.#handleFailure('Tool call must be an object.', 'invalid_io_messages')
        continue
      }

      const { name, arguments: args, toolId, type } = toolCall
      const toolCallObj = {}

      const condition1 = this.#tagConditionalString(name, 'Tool name', toolCallObj, 'name')
      const condition2 = this.#tagConditionalObject(args, 'Tool arguments', toolCallObj, 'arguments')
      const condition3 = this.#tagConditionalString(toolId, 'Tool ID', toolCallObj, 'tool_id')
      const condition4 = this.#tagConditionalString(type, 'Tool type', toolCallObj, 'type')

      if (condition1 && condition2 && condition3 && condition4) {
        filteredToolCalls.push(toolCallObj)
      }
    }
    return filteredToolCalls
  }

  #filterToolResults (toolResults) {
    if (!Array.isArray(toolResults)) {
      toolResults = [toolResults]
    }

    const filteredToolResults = []
    for (const toolResult of toolResults) {
      if (typeof toolResult !== 'object') {
        this.#handleFailure('Tool result must be an object.', 'invalid_io_messages')
        continue
      }

      const { result, toolId, name = '', type } = toolResult
      const toolResultObj = {}

      const condition1 = this.#tagConditionalString(result, 'Tool result', toolResultObj, 'result')
      const condition2 = this.#tagConditionalString(toolId, 'Tool ID', toolResultObj, 'tool_id')
      // name can be empty string, so always include it
      if (typeof name === 'string') {
        toolResultObj.name = name
      } else {
        this.#handleFailure(`[LLMObs] Expected tool result name to be a string, instead got "${typeof name}"`)
      }
      const condition3 = this.#tagConditionalString(type, 'Tool type', toolResultObj, 'type')

      if (condition1 && condition2 && condition3) {
        filteredToolResults.push(toolResultObj)
      }
    }
    return filteredToolResults
  }

  // Validates audio segments on a message and emits the snake_case wire shape
  // `{ mime_type, content | attachment_key }`. Mirrors dd-trace-py's
  // `_extract_audio_part`: a part requires `mimeType` and exactly one of
  // `content` (inline base64) or `attachmentKey` (backend-offloaded).
  #filterAudioParts (audioParts) {
    if (!Array.isArray(audioParts)) {
      audioParts = [audioParts]
    }

    const filteredAudioParts = []
    for (const audioPart of audioParts) {
      if (audioPart == null || typeof audioPart !== 'object') {
        this.#handleFailure('Audio part must be an object.', 'invalid_io_messages')
        continue
      }

      const { mimeType, content, attachmentKey } = audioPart

      if (typeof mimeType !== 'string' || !mimeType) {
        this.#handleFailure('Audio part mimeType must be a non-empty string.', 'invalid_io_messages')
        continue
      }

      if (content == null && attachmentKey == null) {
        this.#handleFailure("Audio part must have either 'content' or 'attachmentKey'.", 'invalid_io_messages')
        continue
      }

      if (content != null && attachmentKey != null) {
        this.#handleFailure(
          "Audio part must have only one of 'content' or 'attachmentKey', not both.", 'invalid_io_messages'
        )
        continue
      }

      const audioPartObj = { mime_type: mimeType }

      // Exactly one of content / attachmentKey is set here (guarded above). Validate its type
      // explicitly so the failure carries the `invalid_io_messages` tag for telemetry, instead
      // of routing through `#tagConditionalString` which omits it.
      if (content == null) {
        if (typeof attachmentKey !== 'string') {
          this.#handleFailure('Audio part attachmentKey must be a string.', 'invalid_io_messages')
          continue
        }
        audioPartObj.attachment_key = attachmentKey
      } else {
        if (typeof content !== 'string') {
          this.#handleFailure('Audio part content must be a base64-encoded string.', 'invalid_io_messages')
          continue
        }
        audioPartObj.content = content
      }

      filteredAudioParts.push(audioPartObj)
    }
    return filteredAudioParts
  }

  // Image counterpart of #filterAudioParts, with the same wire shape and validation.
  #filterImageParts (imageParts) {
    if (!Array.isArray(imageParts)) {
      imageParts = [imageParts]
    }

    const filteredImageParts = []
    for (const imagePart of imageParts) {
      if (imagePart == null || typeof imagePart !== 'object') {
        this.#handleFailure('Image part must be an object.', 'invalid_io_messages')
        continue
      }

      const { mimeType, content, attachmentKey } = imagePart

      if (typeof mimeType !== 'string' || !mimeType) {
        this.#handleFailure('Image part mimeType must be a non-empty string.', 'invalid_io_messages')
        continue
      }

      if (content == null && attachmentKey == null) {
        this.#handleFailure("Image part must have either 'content' or 'attachmentKey'.", 'invalid_io_messages')
        continue
      }

      if (content != null && attachmentKey != null) {
        this.#handleFailure(
          "Image part must have only one of 'content' or 'attachmentKey', not both.", 'invalid_io_messages'
        )
        continue
      }

      const imagePartObj = { mime_type: mimeType }

      if (content == null) {
        if (typeof attachmentKey !== 'string') {
          this.#handleFailure('Image part attachmentKey must be a string.', 'invalid_io_messages')
          continue
        }
        imagePartObj.attachment_key = attachmentKey
      } else {
        if (typeof content !== 'string') {
          this.#handleFailure('Image part content must be a base64-encoded string.', 'invalid_io_messages')
          continue
        }
        imagePartObj.content = content
      }

      filteredImageParts.push(imagePartObj)
    }
    return filteredImageParts
  }

  #tagMessages (span, data, key) {
    if (!data) {
      return
    }
    if (!Array.isArray(data)) {
      data = [data]
    }

    const messages = []

    for (const message of data) {
      if (typeof message === 'string') {
        messages.push({ content: message, role: '' })
        continue
      }
      if (message == null || typeof message !== 'object') {
        this.#handleFailure('Messages must be a string, object, or list of objects', 'invalid_io_messages')
        continue
      }

      const {
        role = '',
        content,
        toolCalls,
        toolResults,
        toolId,
        audioParts,
        imageParts,
      } = message
      const messageObj = {}

      let condition = this.#tagConditionalString(role, 'Message role', messageObj, 'role')

      if (
        content == null &&
        toolCalls == null &&
        toolResults == null
      ) {
        messageObj.content = ''
      }

      if (content != null) {
        condition = this.#tagConditionalString(content, 'Message content', messageObj, 'content') && condition
      }

      if (toolCalls != null) {
        const filteredToolCalls = this.#filterToolCalls(toolCalls)

        if (filteredToolCalls.length) {
          messageObj.tool_calls = filteredToolCalls
        }
      }

      if (toolResults != null) {
        const filteredToolResults = this.#filterToolResults(toolResults)

        if (filteredToolResults.length) {
          messageObj.tool_results = filteredToolResults
        }
      }

      if (audioParts != null) {
        const filteredAudioParts = this.#filterAudioParts(audioParts)

        if (filteredAudioParts.length) {
          messageObj.audio_parts = filteredAudioParts
        }
      }

      if (imageParts != null) {
        const filteredImageParts = this.#filterImageParts(imageParts)

        if (filteredImageParts.length) {
          messageObj.image_parts = filteredImageParts
        }
      }

      if (toolId) {
        if (role === 'tool') {
          condition = this.#tagConditionalString(toolId, 'Tool ID', messageObj, 'tool_id') && condition
        } else {
          log.warn('Tool ID for tool message not associated with a "tool" role, instead got "%s"', role)
        }
      }

      if (condition) {
        messages.push(messageObj)
      }
    }

    if (messages.length) {
      this._setTag(span, key, messages)
    }
  }

  #tagConditionalString (data, type, carrier, key) {
    if (data == null) return true
    if (typeof data !== 'string') {
      this.#handleFailure(`"${type}" must be a string.`)
      return false
    }
    carrier[key] = data
    return true
  }

  #tagConditionalNumber (data, type, carrier, key) {
    if (data == null) return true
    if (typeof data !== 'number') {
      this.#handleFailure(`"${type}" must be a number.`)
      return false
    }
    carrier[key] = data
    return true
  }

  #tagConditionalObject (data, type, carrier, key) {
    if (data == null) return true
    if (typeof data !== 'object') {
      this.#handleFailure(`"${type}" must be an object.`)
      return false
    }
    carrier[key] = data
    return true
  }

  // any public-facing LLMObs APIs using this tagger should not soft fail
  // auto-instrumentation should soft fail
  #handleFailure (msg, errorTag) {
    if (this.softFail) {
      log.warn(msg)
    } else {
      const err = new Error(msg)
      if (errorTag) {
        Object.defineProperty(err, 'ddErrorTag', { get () { return errorTag } })
      }
      throw err
    }
  }

  _register (span) {
    if (!this.#config.llmobs.DD_LLMOBS_ENABLED) return
    if (registry.has(span)) {
      this.#handleFailure(`LLMObs Span "${span._name}" already registered.`)
      return
    }

    span.setTag(SPAN_TYPE, 'llm')

    registry.set(span, {})
  }

  _setTag (span, key, value) {
    if (!this.#config.llmobs.DD_LLMOBS_ENABLED) return
    if (!registry.has(span)) {
      this.#handleFailure(`Span "${span._name}" must be an LLMObs generated span.`)
      return
    }

    const tagsCarrier = registry.get(span)
    tagsCarrier[key] = value

    // The first session set in a trace becomes the trace-level default, stored on the trace-shared
    // tags so later spans (incl. those under a session-less parent) inherit it in-process.
    // Established here, the single choke point for session writes, so sessions post-populated by
    // integrations after span start also seed it. First-writer wins, so an explicit session still
    // overrides locally. Cross-service injection is handled centrally in `handleLLMObsInjection`.
    if (key === SESSION_ID && value) {
      const traceTags = span.context()._trace.tags
      if (traceTags[SESSION_ID_TRACE_DEFAULT_KEY] === undefined) {
        traceTags[SESSION_ID_TRACE_DEFAULT_KEY] = value
      }
    }
  }
}

module.exports = LLMObsTagger
