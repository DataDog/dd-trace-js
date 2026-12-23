'use strict'

const LLMObsPlugin = require('../base')
const {
  PROMPT_TRACKING_INSTRUMENTATION_METHOD,
  PROMPT_MULTIMODAL,
  INSTRUMENTATION_METHOD_AUTO,
} = require('../../constants/tags')
const { audioMimeTypeFromFormat, formatAudioPart } = require('../../audio-utils')
const { safeJsonParse } = require('../../util')
const {
  AUDIO_MIME_TYPES,
  DECISION_PROVIDER,
  DECISION_PROVIDER_TAG,
  IMAGE_FALLBACK,
  INPUT_TYPE_IMAGE,
} = require('./constants')
const {
  extractChatTemplateFromInstructions,
  normalizePromptVariables,
  extractTextFromContentItem,
  extractContentParts,
  hasMultimodalInputs,
  getModelProviderAndClient,
  getServerToolUsageMetrics,
  getHostedToolMessage,
  HOSTED_TOOL_NAMES,
} = require('./utils')

const allowedParamKeys = new Set([
  'max_output_tokens',
  'temperature',
  'stream',
  'reasoning',
])

function isIterable (obj) {
  if (obj == null) {
    return false
  }
  return typeof obj[Symbol.iterator] === 'function'
}

// Flattens multimodal chat input messages (array `content`) into readable text plus structured
// `audioParts`, leaving plain-string messages untouched. Model-agnostic: keys off message
// structure, so it works for any audio-capable chat model (gpt-audio*, gpt-4o-audio-preview, ...).
function flattenChatInputMessages (messages) {
  if (!Array.isArray(messages)) return messages

  return messages.map(message => {
    if (!Array.isArray(message?.content)) return message

    const { content, audioParts } = extractContentParts(message.content)
    const flattenedMessage = { ...message, content }
    if (audioParts.length) flattenedMessage.audioParts = audioParts
    return flattenedMessage
  })
}

class OpenAiLLMObsPlugin extends LLMObsPlugin {
  static id = 'openai'
  static integration = 'openai'
  static prefix = 'tracing:apm:openai:request'

  getLLMObsSpanRegisterOptions (ctx) {
    const resource = ctx.methodName
    const methodName = gateResource(normalizeOpenAIResourceName(resource))
    if (!methodName) return // we will not trace all openai methods for llmobs

    const inputs = ctx.args[0] // completion, chat completion, embeddings, and responses take one argument
    const operation = getOperation(methodName)
    const kind = operation === 'embedding' ? 'embedding' : 'llm'

    const { modelProvider, client } = this._getModelProviderAndClient(ctx.basePath)

    const name = `${client}.${methodName}`

    return {
      modelProvider,
      modelName: inputs.model,
      kind,
      name,
    }
  }

  /**
   * @override
   */
  getGenAiApmEndTags (ctx) {
    const response = ctx.result?.data

    return {
      // the response model is the resolved one, e.g. the dated version behind an alias
      modelName: response?.model,
      metrics: response && this._extractMetrics(response),
    }
  }

  setLLMObsTags (ctx) {
    const span = ctx.currentStore?.span
    const resource = ctx.methodName
    const methodName = gateResource(normalizeOpenAIResourceName(resource))
    if (!methodName) return // we will not trace all openai methods for llmobs

    const inputs = ctx.args[0] // completion, chat completion, and embeddings take one argument
    const response = ctx.result?.data // no result if error, or if a stream ended before any response arrived
    const error = !!span.context().getTag('error') || response == null

    const operation = getOperation(methodName)

    if (operation === 'completion') {
      this._tagCompletion(span, inputs, response, error)
    } else if (operation === 'chat') {
      this._tagChatCompletion(span, inputs, response, error, ctx.chunks !== undefined)
    } else if (operation === 'embedding') {
      this._tagEmbedding(span, inputs, response, error)
    } else if (operation === 'response') {
      this.#tagResponse(span, inputs, response, error)
    } else if (operation === 'decision') {
      this.#tagDecision(span, inputs, response, error)
    }

    if (!error) {
      const metrics = this._extractMetrics(response)
      this._tagger.tagMetrics(span, metrics)

      const responseModel = response.model
      if (responseModel) {
        // override the model name with the response model (more accurate)
        this._tagger.tagModelName(span, responseModel)
      }
    }
  }

  _getModelProviderAndClient (baseUrl = '') {
    return getModelProviderAndClient(baseUrl)
  }

  _extractMetrics (response) {
    const metrics = {}
    const tokenUsage = response.usage

    if (tokenUsage) {
      // Responses API uses input_tokens, Chat/Completions use prompt_tokens
      const inputTokens = tokenUsage.input_tokens ?? tokenUsage.prompt_tokens ?? 0
      if (inputTokens !== undefined) metrics.inputTokens = inputTokens

      // Responses API uses output_tokens, Chat/Completions use completion_tokens
      const outputTokens = tokenUsage.output_tokens ?? tokenUsage.completion_tokens ?? 0
      if (outputTokens !== undefined) metrics.outputTokens = outputTokens

      const totalTokens = tokenUsage.total_tokens || (inputTokens + outputTokens)
      if (totalTokens !== undefined) metrics.totalTokens = totalTokens

      // Cache tokens - Responses API uses input_tokens_details, Chat/Completions use prompt_tokens_details
      // For Responses API, always include cache tokens (even if 0)
      // For Chat API, only include if > 0
      if (tokenUsage.input_tokens_details) {
        // Responses API - always include
        const cacheReadTokens = tokenUsage.input_tokens_details.cached_tokens
        if (Number.isFinite(cacheReadTokens)) metrics.cacheReadTokens = cacheReadTokens
        const cacheWriteTokens = tokenUsage.input_tokens_details.cache_write_tokens
        if (Number.isFinite(cacheWriteTokens)) metrics.cacheWriteTokens = cacheWriteTokens
        // Cache writes are billed at a different rate per TTL
        const cacheWriteDetails = tokenUsage.input_tokens_details.cache_write_tokens_details
        if (Number.isFinite(cacheWriteDetails?.ttl_30m_tokens)) {
          metrics.cacheWrite30mTokens = cacheWriteDetails.ttl_30m_tokens
        }
        if (Number.isFinite(cacheWriteDetails?.ttl_12h_tokens)) {
          metrics.cacheWrite12hTokens = cacheWriteDetails.ttl_12h_tokens
        }
      } else if (tokenUsage.prompt_tokens_details) {
        // Chat/Completions API - only include if > 0
        const cacheReadTokens = tokenUsage.prompt_tokens_details.cached_tokens
        if (Number.isFinite(cacheReadTokens)) {
          metrics.cacheReadTokens = cacheReadTokens
        }
        const cacheWriteTokens = tokenUsage.prompt_tokens_details.cache_write_tokens
        if (Number.isFinite(cacheWriteTokens)) metrics.cacheWriteTokens = cacheWriteTokens
      }
      // Reasoning tokens - Responses API returns `output_tokens_details`, `completion_tokens_details`
      const reasoningOutputObject = tokenUsage.output_tokens_details ?? tokenUsage.completion_tokens_details
      const reasoningOutputTokens = reasoningOutputObject?.reasoning_tokens ?? 0
      if (Number.isFinite(reasoningOutputTokens)) metrics.reasoningOutputTokens = reasoningOutputTokens
    }

    Object.assign(metrics, getServerToolUsageMetrics(response))

    return metrics
  }

  _tagEmbedding (span, inputs, response, error) {
    const { model, ...parameters } = inputs

    const metadata = {
      encoding_format: parameters.encoding_format || 'float',
    }
    if (inputs.dimensions) metadata.dimensions = inputs.dimensions
    this._tagger.tagMetadata(span, metadata)

    let embeddingInputs = inputs.input
    if (!Array.isArray(embeddingInputs)) embeddingInputs = [embeddingInputs]
    const embeddingInput = embeddingInputs.map(input => ({ text: input }))

    if (error) {
      this._tagger.tagEmbeddingIO(span, embeddingInput)
      return
    }

    const float = Array.isArray(response.data[0].embedding)
    let embeddingOutput
    if (float) {
      const embeddingDim = response.data[0].embedding.length
      embeddingOutput = `[${response.data.length} embedding(s) returned with size ${embeddingDim}]`
    } else {
      embeddingOutput = `[${response.data.length} embedding(s) returned]`
    }

    this._tagger.tagEmbeddingIO(span, embeddingInput, embeddingOutput)
  }

  _tagCompletion (span, inputs, response, error) {
    let { prompt, model, ...parameters } = inputs
    if (!Array.isArray(prompt)) prompt = [prompt]

    const completionInput = prompt.map(p => ({ content: p }))

    const completionOutput = error ? [{ content: '' }] : response.choices.map(choice => ({ content: choice.text }))

    this._tagger.tagLLMIO(span, completionInput, completionOutput)
    this._tagger.tagMetadata(span, parameters)
  }

  _tagChatCompletion (span, inputs, response, error, streamed) {
    const { messages, model, ...parameters } = inputs

    const metadata = {}
    for (const key of Object.keys(parameters)) {
      if (key !== 'tools' && key !== 'functions') {
        metadata[key] = parameters[key]
      }
    }

    this._tagger.tagMetadata(span, metadata)

    const inputMessages = flattenChatInputMessages(messages)

    if (error) {
      this._tagger.tagLLMIO(span, inputMessages, [{ content: '' }])
      return
    }

    const outputMessages = []
    const { choices } = response
    if (!isIterable(choices)) {
      this._tagger.tagLLMIO(span, inputMessages, [{ content: '' }])
      return
    }

    // Output audio (non-streamed) is returned in the requested format; chat-completions
    const outputAudioFormat = inputs.audio?.format

    for (const choice of choices) {
      const providerMessage = choice?.message
      const message = (streamed ? isUsableStreamMessage(providerMessage) : providerMessage)
        ? providerMessage
        : choice?.delta
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue

      let content = message.content || ''
      const role = message.role

      const audio = message.audio
      let audioParts
      if (audio) {
        if (audio.data) {
          audioParts = [formatAudioPart(audio.data, audioMimeTypeFromFormat(outputAudioFormat, AUDIO_MIME_TYPES))]
        }
        // gpt-audio* / gpt-4o-audio-preview return null content; surface the transcript as text.
        if (!content) content = audio.transcript || ''
      }

      const outputMessage = { content, role }
      if (audioParts) outputMessage.audioParts = audioParts

      if (message.function_call) {
        outputMessage.toolCalls = [{
          name: message.function_call.name,
          arguments: safeJsonParse(message.function_call.arguments),
        }]
      } else if (Array.isArray(message.tool_calls)) {
        const toolCallsInfo = []
        for (const toolCall of message.tool_calls) {
          if (!toolCall?.function) continue
          toolCallsInfo.push({
            arguments: safeJsonParse(toolCall.function.arguments),
            name: toolCall.function.name,
            toolId: toolCall.id,
            type: toolCall.type,
          })
        }
        if (toolCallsInfo.length) outputMessage.toolCalls = toolCallsInfo
      }

      outputMessages.push(outputMessage)
    }

    this._tagger.tagLLMIO(span, inputMessages, outputMessages)
  }

  #tagResponse (span, inputs, response, error) {
    // Tag metadata - use allowlist approach for request parameters

    const { model, ...parameters } = inputs
    let input = inputs.input

    // Create input messages
    const inputMessages = []

    // Add system message if instructions exist
    if (inputs.instructions) {
      inputMessages.push({ role: 'system', content: inputs.instructions })
    }

    // For reusable prompts, use response.instructions if no explicit input is provided
    if (!input && inputs.prompt && response?.instructions) {
      input = response.instructions
    }

    // Handle input - can be string or array of mixed messages
    if (Array.isArray(input)) {
      for (const item of input) {
        if (item.type === 'message') {
          // Handle instruction messages (from response.instructions for reusable prompts)
          const role = item.role
          if (!role) continue

          let content = ''
          if (Array.isArray(item.content)) {
            const textParts = item.content
              .map(extractTextFromContentItem)
              .filter(Boolean)
            content = textParts.join('')
          } else if (typeof item.content === 'string') {
            content = item.content
          }

          if (content) {
            inputMessages.push({ role, content })
          }
        } else if (item.type === 'function_call') {
          inputMessages.push({
            role: 'assistant',
            toolCalls: [{
              toolId: item.call_id,
              name: item.name,
              arguments: safeJsonParse(item.arguments, {}),
              type: item.type,
            }],
          })
        } else if (item.type === 'function_call_output') {
          // Function output: convert to user message with tool_results
          inputMessages.push({
            role: 'user',
            toolResults: [{
              toolId: item.call_id,
              result: item.output,
              name: item.name || '',
              type: item.type,
            }],
          })
        } else if (Object.hasOwn(HOSTED_TOOL_NAMES, item.type)) {
          inputMessages.push(getHostedToolMessage(item))
        } else if (item.role && item.content) {
          // Regular message
          inputMessages.push({ role: item.role, content: item.content })
        }
      }
    } else {
      // Simple string input
      inputMessages.push({ role: 'user', content: input })
    }

    const inputMetadata = {}
    for (const key of Object.keys(parameters)) {
      if (allowedParamKeys.has(key)) {
        inputMetadata[key] = parameters[key]
      }
    }

    this._tagger.tagMetadata(span, inputMetadata)

    if (error) {
      this._tagger.tagLLMIO(span, inputMessages, [{ content: '' }])
      return
    }

    // Create output messages
    const outputMessages = []

    // Handle output - can be string (streaming) or array of message objects (non-streaming)
    if (typeof response.output === 'string') {
      // Simple text output (streaming)
      outputMessages.push({ role: 'assistant', content: response.output })
    } else if (Array.isArray(response.output)) {
      // Array output - process all items to extract reasoning, messages, and tool calls
      // Non-streaming: array of items (messages, function_calls, or reasoning)
      for (const item of response.output) {
        // Handle reasoning type (reasoning responses)
        if (item.type === 'reasoning') {
          outputMessages.push({
            role: 'reasoning',
            content: JSON.stringify({
              summary: item.summary ?? [],
              encrypted_content: item.encrypted_content ?? null,
              id: item.id ?? '',
            }),
          })
        } else if (item.type === 'function_call') {
          // Handle function_call type (responses API tool calls)
          outputMessages.push({
            role: 'assistant',
            toolCalls: [{
              toolId: item.call_id,
              name: item.name,
              arguments: safeJsonParse(item.arguments, {}),
              type: item.type,
            }],
          })
        } else if (Object.hasOwn(HOSTED_TOOL_NAMES, item.type)) {
          outputMessages.push(getHostedToolMessage(item))
        } else {
          // Handle regular message objects
          const outputMsg = { role: item.role || 'assistant', content: '' }

          // Extract content from message
          if (Array.isArray(item.content)) {
            // Content is array of content parts
            // For responses API, text content has type 'output_text', not 'text'
            const textParts = item.content
              .filter(c => c.type === 'output_text')
              .map(c => c.text)
            outputMsg.content = textParts.join('')
          } else if (typeof item.content === 'string') {
            outputMsg.content = item.content
          }

          // Extract tool calls if present in message.tool_calls
          if (Array.isArray(item.tool_calls)) {
            outputMsg.toolCalls = item.tool_calls.map(tc => ({
              toolId: tc.id,
              name: tc.function?.name || tc.name,
              arguments: safeJsonParse(tc.function?.arguments || tc.arguments, {}),
              type: tc.type || 'function_call',
            }))
          }

          outputMessages.push(outputMsg)
        }
      }
    } else if (response.output_text) {
      // Fallback: use output_text if available (for simple non-streaming responses without reasoning/tools)
      outputMessages.push({ role: 'assistant', content: response.output_text })
    } else {
      // No output
      outputMessages.push({ role: 'assistant', content: '' })
    }

    this._tagger.tagLLMIO(span, inputMessages, outputMessages)

    // Handle prompt tracking for reusable prompts
    if (inputs.prompt && response?.prompt) {
      const { id, version } = response.prompt // ResponsePrompt
      if (id && version) {
        const normalizedVariables = normalizePromptVariables(inputs.prompt.variables)
        const chatTemplate = extractChatTemplateFromInstructions(response.instructions, normalizedVariables)
        this._tagger.tagPrompt(span, {
          id,
          version,
          variables: normalizedVariables,
          template: chatTemplate,
        }, true)
        const tags = { [PROMPT_TRACKING_INSTRUMENTATION_METHOD]: INSTRUMENTATION_METHOD_AUTO }
        if (hasMultimodalInputs(inputs.prompt.variables)) {
          tags[PROMPT_MULTIMODAL] = 'true'
        }
        this._tagger.tagSpanTags(span, tags)
      }
    }

    const outputMetadata = {}

    // Add fields from response object (convert numbers to floats)
    if (response.temperature !== undefined) outputMetadata.temperature = Number(response.temperature)
    if (response.top_p !== undefined) outputMetadata.top_p = Number(response.top_p)
    if (response.tool_choice !== undefined) outputMetadata.tool_choice = response.tool_choice
    if (response.truncation !== undefined) outputMetadata.truncation = response.truncation
    if (response.text !== undefined) outputMetadata.text = response.text

    this._tagger.tagMetadata(span, outputMetadata) // update the metadata with the output metadata
  }

  #tagDecision (span, inputs, response, error) {
    this._tagger.tagSpanTags(span, { [DECISION_PROVIDER_TAG]: DECISION_PROVIDER })

    const { input, questions } = inputs

    const inputMessages = typeof input === 'string'
      ? [{ role: 'user', content: input }]
      : (Array.isArray(input) ? input : []).map(message => ({
          role: message.role ?? 'user',
          content: decisionMessageContent(message.content),
        }))

    if (Array.isArray(questions)) {
      this._tagger.tagMetadata(span, { questions })
    }

    if (error) {
      this._tagger.tagLLMIO(span, inputMessages, [{ content: '' }])
      return
    }

    this._tagger.tagLLMIO(span, inputMessages, [
      { role: 'assistant', content: JSON.stringify(response.answers ?? []) },
    ])
  }
}

function isUsableStreamMessage (message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false

  const { role, content, tool_calls: tools, function_call: functionCall, audio } = message
  if (role != null && typeof role !== 'string') return false
  if (content != null && typeof content !== 'string') return false
  if (tools != null && !Array.isArray(tools)) return false

  return Boolean(role || content || tools?.length || functionCall || audio)
}

// TODO: this will be moved to the APM integration
function normalizeOpenAIResourceName (resource) {
  switch (resource) {
    // completions
    case 'completions.create':
      return 'createCompletion'

    // chat completions
    case 'chat.completions.create':
      return 'createChatCompletion'

    // embeddings
    case 'embeddings.create':
      return 'createEmbedding'

    // responses
    case 'responses.create':
      return 'createResponse'

    // decisions
    case 'decisions.create':
      return 'createDecision'

    default:
      return resource
  }
}

// Decision images must be inline data URLs, so they are replaced with a marker instead of copied onto the span
function decisionMessageContent (content) {
  if (!Array.isArray(content)) return content ?? ''

  return content
    .map(part => (part?.type === INPUT_TYPE_IMAGE ? IMAGE_FALLBACK : part?.text ?? ''))
    .filter(Boolean)
    .join('\n')
}

function gateResource (resource) {
  return ['createCompletion', 'createChatCompletion', 'createEmbedding', 'createResponse', 'createDecision']
    .includes(resource)
    ? resource
    : undefined
}

function getOperation (resource) {
  switch (resource) {
    case 'createCompletion':
      return 'completion'
    case 'createChatCompletion':
      return 'chat'
    case 'createEmbedding':
      return 'embedding'
    case 'createResponse':
      return 'response'
    case 'createDecision':
      return 'decision'
    default:
      // should never happen
      return 'unknown'
  }
}

module.exports = OpenAiLLMObsPlugin
