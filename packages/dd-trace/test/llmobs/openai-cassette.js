'use strict'

// These recordings contain one JSON payload per SSE data line.
function readChatChunks (cassette) {
  return cassette.response.body.split('\n')
    .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map(line => JSON.parse(line.slice(6)))
}

function chatStreamResponse (chunks, done = true) {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')
  return new Response(done ? body + 'data: [DONE]\n\n' : body, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

module.exports = { readChatChunks, chatStreamResponse }
