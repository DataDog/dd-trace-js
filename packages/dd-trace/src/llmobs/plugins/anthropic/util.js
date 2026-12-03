'use strict'

/**
 * @typedef {{type: 'text', text: string}} TextBlock
 * @typedef {{type: 'image'}} ImageBlock
 * @typedef {{type: 'thinking', thinking: string, signature?: string}} ThinkingBlock
 * @typedef {{
 *  type: 'tool_use', text: string, name: string, id: string, input: string | Record<string, unknown>
 * }} ToolUseBlock
 * @typedef {{
 *  type: 'tool_result',
 *  tool_use_id: string,
 *  content: string | Array<{type: string, text?: string, url?: string, title?: string}> | Record<string, unknown>
 * }} ToolResultBlock
 *
 * @typedef {{
 *   content: string,
 *   role: string,
 *   toolCalls?: Array<{
 *     name: string,
 *     arguments: string | Record<string, unknown>,
 *     toolId: string,
 *     type: string
 *   }>,
 *   toolResults?: Array<{
 *     result: string,
 *     toolId: string,
 *     type: 'tool_result'
 *   }>
 * }} AnthropicLlmObsMessage
 */

// Server tool output (fetched pages, stdout, viewed files) is replayed on every later turn; an oversized span
// event drops all input and output.
const TOOL_RESULT_TEXT_MAX_CHARS = 4096
// Code execution results carry these as free text: stdout/stderr, and `content` for a text editor file view.
const CAPPED_TEXT_KEYS = new Set(['stdout', 'stderr', 'content'])
// A text editor view of these file types may carry the file itself; any other view is capped like text.
/** @type {Set<unknown>} */
const BINARY_VIEW_FILE_TYPES = new Set(['image', 'pdf'])

/**
 * Keep what identifies a fetched page; a PDF or other binary source is replaced by a marker.
 *
 * @param {{ url?: string, retrieved_at?: string, content?: { title?: string, source?: { type?: string,
 *   media_type?: string, data?: unknown } } }} content - A `web_fetch_result` object
 * @returns {Record<string, string>}
 */
function summarizeWebFetch (content) {
  const summary = {}
  if (content.url) summary.url = content.url
  if (content.retrieved_at) summary.retrieved_at = content.retrieved_at
  const document = content.content ?? {}
  if (document.title) summary.title = document.title
  const source = document.source
  if (source && typeof source === 'object') {
    if (source.type === 'text') {
      summary.text = String(source.data ?? '').slice(0, TOOL_RESULT_TEXT_MAX_CHARS)
    } else {
      summary.document = `[document omitted: ${source.media_type ?? 'unknown'}]`
    }
  }
  return summary
}

/**
 * Bound an object tool result, such as a code execution, bash or text editor result: drop `encrypted_*` payloads,
 * cap free-text fields, cap str_replace `lines`, and replace an image or PDF file view with a marker.
 *
 * @param {Record<string, unknown>} content
 * @returns {Record<string, unknown>}
 */
function boundToolResultObject (content) {
  /** @type {Record<string, unknown>} */
  const bounded = {}
  for (const [key, value] of Object.entries(content)) {
    if (key.startsWith('encrypted_')) continue
    if (key === 'content' && content.type === 'text_editor_code_execution_view_result' &&
      BINARY_VIEW_FILE_TYPES.has(content.file_type)) {
      bounded.content = `[document omitted: ${content.file_type ?? 'unknown'}]`
    } else if (CAPPED_TEXT_KEYS.has(key) && typeof value === 'string') {
      bounded[key] = value.slice(0, TOOL_RESULT_TEXT_MAX_CHARS)
    } else if (key === 'lines' && Array.isArray(value)) {
      bounded.lines = capLines(value)
    } else {
      bounded[key] = value
    }
  }
  return bounded
}

/**
 * Keep whole lines, in order, while their combined length stays within the cap.
 *
 * @param {unknown[]} lines
 * @returns {unknown[]}
 */
function capLines (lines) {
  const kept = []
  let remaining = TOOL_RESULT_TEXT_MAX_CHARS
  for (const line of lines) {
    if (remaining <= 0) break
    const text = String(line)
    // Cut the line that crosses the budget rather than dropping it, so one huge line is not recorded as no lines.
    kept.push(text.length > remaining ? text.slice(0, remaining) : line)
    remaining -= text.length
  }
  return kept
}

/**
 * Formats tool result into LLM Observability compatible contents
 * @param {ToolResultBlock['content']} content
 */
function formatAnthropicToolResultContent (content) {
  if (typeof content === 'string') {
    return content
  } else if (Array.isArray(content) && content.some(block => block?.type === 'web_search_result')) {
    // Search results carry no `text`; keep what identifies each page, never the `encrypted_content` payload.
    const sources = content.filter(block => block?.type === 'web_search_result')
    return JSON.stringify({
      sources: sources.map(({ url, title }) => (title ? { url, title } : { url })),
    })
  } else if (Array.isArray(content)) {
    let formattedContent = ''
    for (const toolResultBlock of content) {
      let part
      if (toolResultBlock.text) {
        part = toolResultBlock.text
      } else if (toolResultBlock.type === 'image') {
        part = '([IMAGE DETECTED])'
      }
      if (part === undefined) continue
      if (formattedContent) formattedContent += ','
      formattedContent += part
    }

    return formattedContent
  } else if (content && typeof content === 'object') {
    return JSON.stringify(
      content.type === 'web_fetch_result' ? summarizeWebFetch(content) : boundToolResultObject(content)
    )
  }
  return JSON.stringify(content)
}

/**
 * Normalizes and formats a message into LLM Observability compatible contents.
 * Can be spread into a list of other messages.
 *
 * @param {AnthropicLlmObsMessage[]} messages
 * @param {{ role: string, content: string | Array<TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock> }} message
 */
function appendMessage (messages, { role, content }) {
  if (typeof content === 'string') {
    messages.push({ content, role })
    return
  }

  for (const block of content) {
    if (block.type === 'text') {
      messages.push({ content: block.text, role })
    } else if (block.type === 'image') {
      messages.push({ content: '([IMAGE DETECTED])', role })
    } else if (block.type === 'thinking') {
      messages.push({ content: block.thinking ?? '', role: 'reasoning' })
    } else if (block.type?.includes('tool_use')) {
      // Also `server_tool_use` / `mcp_tool_use`, which share the `tool_use` shape.
      const { text, name, id, type } = block
      let input = block.input
      if (typeof input === 'string') {
        input = JSON.parse(input)
      }

      const toolCall = {
        name,
        arguments: input,
        toolId: id,
        type,
      }

      messages.push({ content: text ?? '', role, toolCalls: [toolCall] })
    } else if (block.type?.includes('tool_result')) {
      const { content } = block
      const formattedContent = formatAnthropicToolResultContent(content)
      const toolResult = {
        result: formattedContent,
        toolId: block.tool_use_id,
        type: 'tool_result',
      }

      messages.push({ content: '', role, toolResults: [toolResult] })
    } else {
      messages.push({ content: JSON.stringify(block), role })
    }
  }
}

module.exports = {
  appendMessage,
  formatAnthropicToolResultContent,
}
