import tracer from 'dd-trace'
import { setTimeout } from 'node:timers/promises'

import { withDatadog } from 'dd-trace/cloudflare'
import { createOpenAI } from '@ai-sdk/openai'
import { generateText } from 'ai'
import { Hono } from 'hono'

const app = new Hono()

app.use(async function middleware (context, next) {
  await next()
})

app.get('/users/:id', async context => {
  const response = await fetch(`${context.env.UPSTREAM_URL}/users/${context.req.param('id')}`)
  const user = await response.json()

  return tracer.trace('greet', async () => {
    await setTimeout(1)
    return context.text(`Hello ${user.name}`)
  })
})

app.get('/chat', async context => {
  const { default: OpenAI } = await import('openai')
  const openai = new OpenAI({ apiKey: 'test', baseURL: context.env.UPSTREAM_URL })
  const { choices } = await openai.chat.completions.create({
    messages: [{ content: 'Hi', role: 'user' }],
    model: 'gpt-4o',
  })
  return context.text(choices[0].message.content)
})

app.get('/generate', async context => {
  const openai = createOpenAI({ apiKey: 'test', baseURL: context.env.UPSTREAM_URL })
  const { text } = await generateText({ model: openai.chat('gpt-4o'), prompt: 'Hi' })
  return context.text(text)
})

app.get('/stream', context => tracer.trace('stream', (span, done) => {
  context.executionCtx.waitUntil(tracer.trace('background', async span => {
    await setTimeout(200)
    span.setTag('completed', 'yes')
  }))

  // Never ends, and neither does its span.
  return new Response(new ReadableStream({
    async pull (controller) {
      await setTimeout(10)
      controller.enqueue(new Uint8Array(1))
    },
  }))
}))

app.get('/error', () => {
  throw new Error('boom')
})

export default withDatadog(app)
