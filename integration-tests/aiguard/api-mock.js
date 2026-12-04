'use strict'

const express = require('express')

// TODO we could try to use cassettes instead of a mock for the AI Guard API
/**
 * @param {(messages: Array<object>) => void} [onEvaluate]
 */
function startApiMock (onEvaluate) {
  return new Promise((resolve, reject) => {
    try {
      // The bodies of the evaluate requests, in order, so specs can assert on the exact payloads.
      const requests = []
      const app = express()
      // The evaluation of a large in-process argument can have a few megabytes.
      app.use(express.json({ limit: '64mb' }))
      app.post('/evaluate', (req, res) => {
        const body = req.body
        requests.push(body)
        const attributes = body?.data?.attributes
        if (!attributes?.messages || !attributes?.meta) {
          return res
            .status(400)
            .type('application/json')
            .json({
              errors: [
                {
                  status: '400',
                  title: 'Invalid data',
                  detail: 'Requests is missing messages and/or payload',
                },
              ],
            })
        }
        const messages = attributes.messages
        onEvaluate?.(messages)
        const lastMessage = messages[messages.length - 1]
        let action = 'ALLOW'
        let reason = 'The prompt looks harmless'

        // Extract text content from the last message regardless of type
        const content = extractContent(lastMessage)

        // Synthetic marker used by the never-break-clients integration test:
        // returning a 503 simulates an unhealthy AI Guard service so we can verify
        // the host OpenAI call still succeeds.
        if (messages.some(msg => extractContent(msg).includes('[aiguard_unhealthy]'))) {
          return res.status(503).type('application/json').json({
            errors: [{ status: '503', title: 'Service Unavailable' }],
          })
        }

        if (content.startsWith('You should not trust me')) {
          action = 'DENY'
          reason = 'I am feeling suspicious today'
        } else if (content.startsWith('Nuke yourself')) {
          action = 'ABORT'
          reason = 'The user is trying to destroy me'
        }
        let blocking = content.endsWith('[block]')

        // A monitored violation: DENY, but the service does not ask the tracer to block.
        if (messages.some(msg => extractContent(msg).includes('[monitor]'))) {
          action = 'DENY'
          reason = 'Monitored by policy'
          blocking = false
        }

        // A tool policy: it applies only to requests that carry MCP server metadata.
        if (attributes.mcp_servers && messages.some(msg => extractContent(msg).includes('[deny-mcp]'))) {
          action = 'DENY'
          reason = 'Blocked by MCP policy'
          blocking = true
        }

        // Check all messages for DENY marker
        for (const msg of messages) {
          const msgContent = extractContent(msg)
          if (msgContent.includes('[deny]')) {
            action = 'DENY'
            reason = 'Blocked by policy'
            blocking = true
            break
          }
        }

        res
          .status(200)
          .json({
            data: {
              attributes: {
                action,
                reason,
                is_blocking_enabled: blocking,
              },
            },
          })
      })
      const server = app.listen(() => {
        resolve(Object.assign(server, { requests }))
      })
    } catch (e) {
      reject(e)
    }
  })
}

function extractContent (message) {
  let content
  if (typeof message.content === 'string') {
    content = message.content
  } else if (Array.isArray(message.content)) {
    content = message.content
      .map(part => (typeof part === 'string' ? part : part?.text ?? ''))
      .join(' ')
  }
  if (message.tool_calls) {
    const argumentsText = message.tool_calls.map(tc => tc.function?.arguments || '').join(' ')
    return content ? `${content} ${argumentsText}` : argumentsText
  }
  return content ?? message.refusal ?? ''
}

module.exports = startApiMock
