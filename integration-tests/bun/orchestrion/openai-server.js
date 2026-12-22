'use strict'

const { once } = require('node:events')
const http = require('node:http')

async function startOpenAIServer () {
  const server = http.createServer((req, res) => {
    req.resume()
    req.once('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        id: 'chatcmpl-bun',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  }).listen(0, '127.0.0.1')

  await once(server, 'listening')
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
  return { baseURL: `http://127.0.0.1:${port}/v1`, server }
}

module.exports = startOpenAIServer
