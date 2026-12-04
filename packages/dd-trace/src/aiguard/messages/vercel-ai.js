'use strict'

const { stringifyIfNeeded } = require('./utils')

/**
 * @typedef {object} VercelPart A part of a language model prompt message or of a model result.
 * @property {string} type
 * @property {string} [text]
 * @property {string} [mediaType]
 * @property {URL|string|Uint8Array|{type: 'url', url: URL}|{type: 'data', data: string|Uint8Array}} [data]
 * @property {string} [toolCallId]
 * @property {string} [toolName]
 * @property {unknown} [args]
 * @property {unknown} [input]
 * @property {unknown} [result]
 * @property {unknown} [output]
 */

/**
 * Converts a language model file part with an image mediaType to an AI Guard style image_url content part.
 *
 * @param {VercelPart} part
 * @returns {{type: 'image_url', image_url: {url: string}}|void}
 */
function convertFilePartToImageUrl (part) {
  const { mediaType } = part
  let { data } = part

  // LanguageModelV4 tags file data; earlier provider contracts pass it directly.
  const tagged = /** @type {{type?: string, url?: URL, data?: string|Uint8Array}|undefined} */ (data)
  if (tagged?.type === 'url') data = tagged.url
  else if (tagged?.type === 'data') data = tagged.data

  if (data instanceof URL) {
    return { type: 'image_url', image_url: { url: data.toString() } }
  }

  if (typeof data === 'string') {
    if (data.startsWith('http') || data.startsWith('data:')) {
      return { type: 'image_url', image_url: { url: data } }
    }
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } }
  }

  if (data instanceof Uint8Array) {
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${Buffer.from(data).toString('base64')}` } }
  }
}

/**
 * Converts a language model prompt to the AI Guard style message format.
 *
 * @param {Array<{role: string, content: string|Array<VercelPart>}>} prompt
 * @returns {Array<{role: string, content?: string|null|void|Array<{type: string}>, tool_calls?: Array,
 *   tool_call_id?: string}>}
 */
function convertVercelPromptToMessages (prompt) {
  if (!Array.isArray(prompt)) return []

  const messages = []
  for (const msg of prompt) {
    switch (msg.role) {
      case 'system':
        messages.push({ role: 'system', content: typeof msg.content === 'string' ? msg.content : '' })
        break

      case 'user': {
        if (!Array.isArray(msg.content)) break

        /** @type {Array<{type: string, text?: string, image_url?: {url: string}}>} */
        const contentParts = []
        for (const part of msg.content) {
          if (part.type === 'text') {
            contentParts.push({ type: 'text', text: part.text })
          } else if (part.type === 'file' && (part.mediaType === 'image' || part.mediaType?.startsWith('image/'))) {
            const converted = convertFilePartToImageUrl(part)
            if (converted) contentParts.push(converted)
          }
        }

        if (contentParts.length === 0) break

        const hasImages = contentParts.some(p => p.type === 'image_url')
        if (hasImages) {
          messages.push({ role: 'user', content: contentParts })
        } else {
          let content = ''
          let isFirstPart = true
          for (const part of contentParts) {
            if (!isFirstPart) content += '\n'
            content += part.text
            isFirstPart = false
          }
          messages.push({ role: 'user', content })
        }
        break
      }

      case 'assistant': {
        let text
        const toolCalls = []
        if (!Array.isArray(msg.content)) break

        for (const part of msg.content) {
          if (part.type === 'text') {
            text = text === undefined ? part.text : `${text}\n${part.text}`
          } else if (part.type === 'tool-call') {
            toolCalls.push({
              id: part.toolCallId,
              function: {
                name: part.toolName,
                arguments: stringifyIfNeeded(part.args ?? part.input),
              },
            })
          }
        }

        if (toolCalls.length > 0) {
          const message = { role: 'assistant', tool_calls: toolCalls }
          if (text !== undefined) message.content = text
          messages.push(message)
        } else if (text !== undefined) {
          messages.push({ role: 'assistant', content: text })
        }
        break
      }

      case 'tool': {
        if (!Array.isArray(msg.content)) break

        for (const part of msg.content) {
          if (part.type === 'tool-result') {
            messages.push({
              role: 'tool',
              tool_call_id: part.toolCallId,
              content: stringifyIfNeeded(part.result ?? part.output),
            })
          }
        }
        break
      }
    }
  }
  return messages
}

/**
 * Converts LLM output tool calls to AI Guard style message format.
 *
 * @param {Array<object>} inputMessages - The input messages already in AI Guard style format
 * @param {Array<VercelPart>} toolCalls
 * @returns {Array<object>}
 */
function buildToolCallOutputMessages (inputMessages, toolCalls) {
  return [
    ...inputMessages,
    {
      role: 'assistant',
      tool_calls: toolCalls.map(tc => ({
        id: tc.toolCallId,
        function: {
          name: tc.toolName,
          arguments: stringifyIfNeeded(tc.args ?? tc.input),
        },
      })),
    },
  ]
}

/**
 * Builds OpenAI-style output messages for the assistant's text response.
 *
 * @param {Array<object>} inputMessages - The input messages already in AI Guard style format
 * @param {string} text - The assistant's text response
 * @returns {Array<object>}
 */
function buildTextOutputMessages (inputMessages, text) {
  return [
    ...inputMessages,
    { role: 'assistant', content: text },
  ]
}

/**
 * Parses a Vercel AI content array and dispatches to the appropriate output message builder.
 * Returns `[]` when no assistant tool calls or text content were extractable.
 *
 * @param {Array<object>} inputMessages - The input messages already in AI Guard style format
 * @param {Array<VercelPart>} content - Vercel AI content array from doGenerate/doStream result
 * @returns {Array<object>}
 */
function buildOutputMessages (inputMessages, content) {
  const toolCalls = content.filter(c => c.type === 'tool-call')
  let text = ''
  let isFirstTextPart = true
  for (const part of content) {
    if (part.type !== 'text') continue
    if (!isFirstTextPart) text += '\n'
    text += part.text
    isFirstTextPart = false
  }
  if (toolCalls.length) {
    const messages = buildToolCallOutputMessages(inputMessages, toolCalls)
    if (text) messages.at(-1).content = text
    return messages
  }
  if (text) return buildTextOutputMessages(inputMessages, text)
  return []
}

/**
 * Converts Vercel stream chunks into the content shape a doGenerate result carries.
 *
 * @param {Array<object>} chunks
 * @returns {Array<object>}
 */
function getStreamedContent (chunks) {
  const toolCalls = []
  let text = ''

  for (const chunk of chunks) {
    if (chunk?.type === 'tool-call') {
      toolCalls.push(chunk)
    } else if (chunk?.type === 'text-delta') {
      // AI SDK 6 renamed `textDelta` to `delta`; both shapes are supported. Coalesced with `??`
      // because a missing delta must contribute nothing, not "undefined".
      text += chunk.delta ?? chunk.textDelta ?? ''
    }
  }

  return text ? [{ type: 'text', text }, ...toolCalls] : toolCalls
}

module.exports = {
  getStreamedContent,
  convertVercelPromptToMessages,
  convertFilePartToImageUrl,
  buildToolCallOutputMessages,
  buildTextOutputMessages,
  buildOutputMessages,
}
