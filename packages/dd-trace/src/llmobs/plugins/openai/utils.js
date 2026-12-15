'use strict'

const { audioMimeTypeFromFormat, formatAudioPart } = require('../../audio-utils')
const { AUDIO_FALLBACK } = require('../../constants/audio')
const { UNKNOWN_MODEL_PROVIDER } = require('../../constants/tags')
const {
  INPUT_TYPE_IMAGE,
  INPUT_TYPE_FILE,
  IMAGE_FALLBACK,
  FILE_FALLBACK,
  AUDIO_MIME_TYPES,
} = require('./constants')

const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g

/**
 * Extracts chat templates from OpenAI response instructions by replacing variable values with placeholders.
 *
 * Performs reverse templating: reconstructs the template by replacing actual values with {{variable_name}}.
 * For images/files: uses {{variable_name}} when values are available, falls back to [image]/[file] when stripped.
 *
 * @param {Array<object>} instructions - From Response.instructions (array of ResponseInputMessageItem)
 * @param {Record<string, string>} variables - Normalized variables (output of normalizePromptVariables)
 * @returns {Array<{role: string, content: string}>} Chat template with placeholders
 */
function extractChatTemplateFromInstructions (instructions, variables) {
  if (!Array.isArray(instructions) || !variables) return []

  const chatTemplate = []

  // Build map of values to placeholders - exclude fallback markers so they remain as-is
  const valueToPlaceholder = {}
  for (const [varName, varValue] of Object.entries(variables)) {
    // Exclude fallback markers - they should remain as [image]/[file] in the template
    if (varValue && varValue !== IMAGE_FALLBACK && varValue !== FILE_FALLBACK) {
      valueToPlaceholder[varValue] = `{{${varName}}}`
    }
  }

  // Sort values by length (longest first) to handle overlapping values correctly
  const sortedValues = Object.keys(valueToPlaceholder).sort((a, b) => b.length - a.length)

  for (const instruction of instructions) {
    const role = instruction.role
    if (!role) continue

    const contentItems = instruction.content
    if (!Array.isArray(contentItems)) continue

    // Extract text from all content items (uses actual values for images/files when available)
    const textParts = contentItems
      .map(extractTextFromContentItem)
      .filter(Boolean)

    if (textParts.length === 0) continue

    // Combine text and replace variable values with placeholders (longest first)
    let fullText = textParts.join('')
    for (const valueStr of sortedValues) {
      const placeholder = valueToPlaceholder[valueStr]
      const escapedValue = valueStr.replaceAll(REGEX_SPECIAL_CHARS, String.raw`\$&`)
      fullText = fullText.replaceAll(new RegExp(escapedValue, 'g'), placeholder)
    }

    chatTemplate.push({ role, content: fullText })
  }

  return chatTemplate
}

/**
 * Extracts text content from a content item, using actual image_url/file_id values when available.
 *
 * Used for both input messages and chat template extraction. Falls back to [image]/[file] markers
 * when the actual values are stripped (e.g., by OpenAI's default URL stripping behavior).
 *
 * @param {object} contentItem - Content item from Response.instructions[].content (ResponseInputContentItem)
 * @returns {string|null} Text content, URL/file reference, or [image]/[file] fallback marker
 */
function extractTextFromContentItem (contentItem) {
  if (!contentItem) return null

  if (contentItem.text) {
    return contentItem.text
  }

  // For image/file items, extract the actual reference value
  if (contentItem.type === INPUT_TYPE_IMAGE) {
    return contentItem.image_url || contentItem.file_id || IMAGE_FALLBACK
  }

  if (contentItem.type === INPUT_TYPE_FILE) {
    return contentItem.file_id || contentItem.file_url || contentItem.filename || FILE_FALLBACK
  }

  return null
}

/**
 * Normalizes prompt variables by extracting meaningful values from OpenAI SDK response objects.
 *
 * Converts ResponseInputText, ResponseInputImage, and ResponseInputFile objects to simple string values.
 *
 * @param {Record<string, string | object>} variables - From ResponsePrompt.variables
 * @returns {Record<string, string>} Normalized variables with simple string values
 */
function normalizePromptVariables (variables) {
  if (!variables) return {}

  return Object.fromEntries(
    Object.entries(variables).map(([key, value]) => [
      key,
      extractTextFromContentItem(value) ?? String(value ?? ''),
    ])
  )
}

function hasMultimodalInputs (variables) {
  if (!variables) return false
  return Object.values(variables).some(value =>
    value?.type === INPUT_TYPE_IMAGE || value?.type === INPUT_TYPE_FILE
  )
}

/**
 * Flattens an array of OpenAI chat message content parts into readable text plus structured audio.
 *
 * Text parts are concatenated (newline-joined),
 * images collapse to an `[image]` marker, and `input_audio` parts with data are captured as audio
 * parts (rendered as a player). The `[audio]` marker is only emitted as a fallback when an audio
 * part carries no data.
 *
 * @param {Array<object>} parts - Array of content parts from a chat message `content`
 * @returns {{ content: string, audioParts: Array<{ mimeType: string, content: string }> }}
 */
function extractContentParts (parts) {
  let content = ''
  let hasContent = false
  const audioParts = []

  for (const part of parts) {
    const partType = part?.type ?? ''
    let extracted
    if (partType === 'text') {
      extracted = part.text ?? ''
    } else if (partType === 'image_url') {
      extracted = IMAGE_FALLBACK
    } else if (partType === 'input_audio') {
      const inputAudio = part.input_audio ?? {}
      const data = inputAudio.data
      if (data) {
        // Audio is captured as a structured audio part (rendered as a player), so no text marker
        // is needed. Only fall back to "[audio]" when there's no audio to capture.
        audioParts.push(formatAudioPart(data, audioMimeTypeFromFormat(inputAudio.format, AUDIO_MIME_TYPES)))
      } else {
        extracted = AUDIO_FALLBACK
      }
    } else {
      extracted = `[${partType}]`
    }

    if (extracted === undefined) continue
    if (hasContent) content += '\n'
    content += extracted
    hasContent = true
  }

  return { content, audioParts }
}

/**
 * Maps an OpenAI-compatible base URL to a model provider string. Covers
 * OpenAI, Azure OpenAI, and DeepSeek; falls back to UNKNOWN_MODEL_PROVIDER
 * for unrecognised hosts (e.g. local proxies or custom deployments).
 *
 * Shared with the openai-agents integration since both consume the same
 * client baseURL convention.
 *
 * @param {string} baseUrl
 */
function getOpenAIModelProvider (baseUrl = '') {
  if (baseUrl.includes('azure')) return 'azure_openai'
  if (baseUrl.includes('deepseek')) return 'deepseek'
  if (baseUrl.includes('openai')) return 'openai'
  return UNKNOWN_MODEL_PROVIDER
}

/**
 * Pair an OpenAI-compatible base URL's model provider with the client label used in span names.
 *
 * @param {string} [baseUrl]
 * @returns {{ modelProvider: string, client: string }}
 */
function getModelProviderAndClient (baseUrl = '') {
  const modelProvider = getOpenAIModelProvider(baseUrl)
  if (modelProvider === 'azure_openai') return { modelProvider, client: 'AzureOpenAI' }
  if (modelProvider === 'deepseek') return { modelProvider, client: 'DeepSeek' }
  return { modelProvider, client: 'OpenAI' }
}

/**
 * Count the billable server-side tool calls in an OpenAI Responses response.
 *
 * Web searches are read from the undocumented `tool_usage.web_search.num_requests` when present, otherwise
 * counted from completed `web_search_call` items whose action is `search` (`open_page` / `find_in_page` steps are
 * not billed). File searches have no usage counter, so each completed `file_search_call` item counts once.
 * Zero counts are omitted.
 *
 * @param {Record<string, unknown>} [response] - Any OpenAI response; only Responses API fields are read
 * @returns {{ webSearchCount?: number, storageSearchCount?: number }}
 */
function getServerToolUsageMetrics (response) {
  const metrics = {}
  const reportedWebSearches = response?.tool_usage?.web_search?.num_requests
  const hasReportedWebSearches = typeof reportedWebSearches === 'number'
  if (hasReportedWebSearches && reportedWebSearches > 0) metrics.webSearchCount = reportedWebSearches

  const output = response?.output
  if (!Array.isArray(output)) return metrics

  for (const item of output) {
    if (item?.status !== 'completed') continue

    if (item.type === 'web_search_call') {
      if (hasReportedWebSearches) continue
      // Items without an action (older payloads) are assumed to be searches.
      const actionType = item.action?.type
      if (actionType !== undefined && actionType !== 'search') continue
      metrics.webSearchCount = (metrics.webSearchCount ?? 0) + 1
    } else if (item.type === 'file_search_call') {
      metrics.storageSearchCount = (metrics.storageSearchCount ?? 0) + 1
    }
  }

  return metrics
}

const HOSTED_TOOL_NAMES = {
  web_search_call: 'web_search',
  file_search_call: 'file_search',
  code_interpreter_call: 'code_interpreter',
}
// Allowlist: SDK objects can carry extra fields, so new provider fields must not reach the span unreviewed.
const WEB_SEARCH_ACTION_KEYS = ['type', 'query', 'queries', 'url', 'pattern']
// Code interpreter stdout can be MBs and is replayed as input on later turns; an oversized event drops all I/O.
const HOSTED_TOOL_LOGS_MAX_CHARS = 4096

/**
 * Copy the listed keys whose value passes `keep`, so empty or missing fields stay off the span (dd-trace-py parity).
 *
 * @param {Record<string, unknown> | undefined} object
 * @param {string[]} keys
 * @param {(value: unknown) => boolean} keep
 * @returns {Record<string, unknown>}
 */
function pickKeys (object, keys, keep) {
  /** @type {Record<string, unknown>} */
  const picked = {}
  for (const key of keys) {
    const value = object?.[key]
    if (keep(value)) picked[key] = value
  }
  return picked
}

/** @param {unknown} value */
const isPresent = value => value !== undefined && value !== null

/**
 * Convert an OpenAI Responses item for a provider-hosted tool (web search, file search, code interpreter)
 * into one message carrying both the tool call and its result, since the provider runs the tool inside
 * the model call and no client-side tool span will ever exist for it.
 *
 * @param {Record<string, unknown>} item - A Responses API input or output item whose type is a key of HOSTED_TOOL_NAMES
 * @returns {Record<string, unknown>}
 */
function getHostedToolMessage (item) {
  const name = HOSTED_TOOL_NAMES[item.type]

  let args
  const result = { status: item.status }
  if (name === 'web_search') {
    const action = /** @type {{ sources?: Array<Record<string, unknown>> } & Record<string, unknown>} */ (
      item.action ?? {}
    )
    args = pickKeys(action, WEB_SEARCH_ACTION_KEYS, isPresent)
    if (Array.isArray(action.sources) && action.sources.length > 0) {
      result.sources = action.sources.map(source => pickKeys(source, ['url', 'title'], Boolean))
    }
  } else if (name === 'file_search') {
    args = { queries: item.queries ?? [] }
    // File contents (`text`) are left out; ids, names and scores identify what was retrieved.
    if (Array.isArray(item.results) && item.results.length > 0) {
      result.results = item.results.map(r => pickKeys(r, ['file_id', 'filename', 'score'], isPresent))
    }
  } else {
    args = pickKeys(item, ['code', 'container_id'], Boolean)
    if (Array.isArray(item.outputs) && item.outputs.length > 0) {
      result.outputs = item.outputs.map(output => (
        output?.type === 'logs' ? String(output.logs ?? '').slice(0, HOSTED_TOOL_LOGS_MAX_CHARS) : IMAGE_FALLBACK
      ))
    }
  }

  return {
    role: 'assistant',
    content: '',
    toolCalls: [{ name, arguments: args, toolId: item.id, type: item.type }],
    toolResults: [{ name, result: JSON.stringify(result), toolId: item.id, type: 'tool_result' }],
  }
}

module.exports = {
  extractChatTemplateFromInstructions,
  normalizePromptVariables,
  extractTextFromContentItem,
  extractContentParts,
  hasMultimodalInputs,
  getModelProviderAndClient,
  getOpenAIModelProvider,
  getServerToolUsageMetrics,
  getHostedToolMessage,
  HOSTED_TOOL_NAMES,
}
