'use strict'

const assert = require('node:assert')
const { inspect } = require('node:util')
const { describe, it, beforeEach } = require('mocha')
const semifies = require('semifies')

const { withVersions } = require('../../../setup/mocha')

const {
  useLlmObs,
  assertLlmObsSpanEvent,
  assertPromptTracking,
  MOCK_STRING,
  MOCK_NUMBER,
} = require('../../util')

// Resolved model names as returned by the recorded cassettes (response.model).
const MODEL_AUDIO = 'gpt-audio-mini-2025-12-15'
const MODEL_IMAGE = 'gpt-4o-2024-08-06'

// Deterministic real WAV bytes for a short mono 16-bit sine tone, so the audio-input cassette is
// reproducible and the API accepts it as genuine audio.
function makeWavClip ({ seconds = 0.4, freq = 440, rate = 16000 } = {}) {
  const numSamples = Math.floor(seconds * rate)
  const buf = Buffer.alloc(44 + numSamples * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + numSamples * 2, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(numSamples * 2, 40)
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(Math.round(32767 * 0.3 * Math.sin((2 * Math.PI * freq * i) / rate)), 44 + i * 2)
  }
  return buf
}

describe('integrations', () => {
  let openai
  let azureOpenai
  let deepseekOpenai

  describe('openai', () => {
    const { getEvents } = useLlmObs({ plugin: 'openai' })

    withVersions('openai', 'openai', '>=4', (version, _, resolvedVersion) => {
      const moduleRequirePath = `../../../../../../versions/openai@${version}`
      let realVersion

      beforeEach(() => {
        const requiredModule = require(moduleRequirePath)
        const module = requiredModule.get()
        realVersion = requiredModule.version()

        const OpenAI = module

        openai = new OpenAI({
          apiKey: process.env.OPENAI_API_KEY ?? 'test',
          baseURL: 'http://127.0.0.1:9126/vcr/openai',
        })

        const AzureOpenAI = OpenAI.AzureOpenAI ?? OpenAI
        if (OpenAI.AzureOpenAI) {
          azureOpenai = new AzureOpenAI({
            endpoint: 'http://127.0.0.1:9126/vcr/azure-openai',
            apiKey: 'test',
            apiVersion: '2024-05-01-preview',
          })
        } else {
          azureOpenai = new OpenAI({
            baseURL: 'http://127.0.0.1:9126/vcr/azure-openai',
            apiKey: 'test',
            apiVersion: '2024-05-01-preview',
          })
        }

        deepseekOpenai = new OpenAI({
          baseURL: 'http://127.0.0.1:9126/vcr/deepseek',
          apiKey: process.env.DEEPSEEK_API_KEY ?? 'test',
        })
      })

      it('submits a completion span', async () => {
        await openai.completions.create({
          model: 'gpt-3.5-turbo-instruct',
          prompt: 'Hello, OpenAI!',
          max_tokens: 100,
          temperature: 0.5,
          n: 1,
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createCompletion',
          inputMessages: [
            { content: 'Hello, OpenAI!', role: '' },
          ],
          outputMessages: [
            { content: MOCK_STRING, role: '' },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            reasoning_output_tokens: 0,
          },
          modelName: 'gpt-3.5-turbo-instruct:20230824-v2',
          modelProvider: 'openai',
          metadata: {
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: false,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a chat completion span', async () => {
        await openai.chat.completions.create({
          model: 'gpt-3.5-turbo',
          messages: [
            {
              role: 'system',
              content: 'You are a helpful assistant.',
            },
            {
              role: 'user',
              content: 'Hello, OpenAI!',
            },
          ],
          temperature: 0.5,
          stream: false,
          max_tokens: 100,
          n: 1,
          user: 'dd-trace-test',
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          inputMessages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'Hello, OpenAI!' },
          ],
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
          modelName: 'gpt-3.5-turbo-0125',
          modelProvider: 'openai',
          metadata: {
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: false,
            user: 'dd-trace-test',
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits an embedding span', async () => {
        await openai.embeddings.create({
          model: 'text-embedding-ada-002',
          input: 'hello world',
          encoding_format: 'base64',
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'embedding',
          name: 'OpenAI.createEmbedding',
          inputDocuments: [
            { text: 'hello world' },
          ],
          outputValue: '[1 embedding(s) returned]',
          metrics: {
            input_tokens: MOCK_NUMBER, output_tokens: 0, total_tokens: MOCK_NUMBER, reasoning_output_tokens: 0,
          },
          modelName: 'text-embedding-ada-002-v2',
          modelProvider: 'openai',
          metadata: { encoding_format: 'base64' },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a chat completion span with tools', async function () {
        if (semifies(realVersion, '<=4.16.0')) {
          this.skip()
        }

        await openai.chat.completions.create({
          model: 'gpt-3.5-turbo',
          messages: [{ role: 'user', content: 'What is the weather in New York City?' }],
          tools: [{
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get the weather in a given city',
              parameters: {
                type: 'object',
                properties: {
                  city: { type: 'string', description: 'The city to get the weather for' },
                },
              },
            },
          }],
          tool_choice: 'auto',
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          modelName: 'gpt-3.5-turbo-0125',
          modelProvider: 'openai',
          inputMessages: [{ role: 'user', content: 'What is the weather in New York City?' }],
          outputMessages: [{
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                name: 'get_weather',
                arguments: {
                  city: 'New York City',
                },
                tool_id: MOCK_STRING,
                type: 'function',
              },
            ],
          }],
          metadata: { tool_choice: 'auto', stream: false },
          tags: { ml_app: 'test', integration: 'openai' },
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
        })
      })

      it('submits a chat completion span with audio input', async () => {
        const audioB64 = makeWavClip().toString('base64')

        await openai.chat.completions.create({
          model: 'gpt-audio-mini',
          modalities: ['text'],
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What do you hear?' },
                { type: 'input_audio', input_audio: { data: audioB64, format: 'wav' } },
              ],
            },
          ],
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          modelName: MODEL_AUDIO,
          modelProvider: 'openai',
          inputMessages: [
            {
              role: 'user',
              content: 'What do you hear?',
              audio_parts: [{ mime_type: 'audio/wav', content: audioB64 }],
            },
          ],
          outputMessages: [{ role: 'assistant', content: MOCK_STRING }],
          metadata: { modalities: ['text'] },
          tags: { ml_app: 'test', integration: 'openai' },
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
        })
      })

      it('submits a chat completion span with audio output', async () => {
        await openai.chat.completions.create({
          model: 'gpt-audio-mini',
          modalities: ['text', 'audio'],
          audio: { voice: 'alloy', format: 'mp3' },
          messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          modelName: MODEL_AUDIO,
          modelProvider: 'openai',
          inputMessages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
          // Audio output: audio bytes captured as an audio_part, transcript surfaced as content.
          outputMessages: [
            {
              role: 'assistant',
              content: MOCK_STRING,
              audio_parts: [{ mime_type: 'audio/mpeg', content: MOCK_STRING }],
            },
          ],
          metadata: { modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'mp3' } },
          tags: { ml_app: 'test', integration: 'openai' },
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
        })
      })

      it('submits a chat completion span with multimodal image input', async () => {
        await openai.chat.completions.create({
          model: 'gpt-4o',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What is in this image?' },
                {
                  type: 'image_url',
                  image_url: {
                    url: 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png',
                  },
                },
              ],
            },
          ],
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          modelName: MODEL_IMAGE,
          modelProvider: 'openai',
          inputMessages: [{ role: 'user', content: 'What is in this image?\n[image]' }],
          outputMessages: [{ role: 'assistant', content: MOCK_STRING }],
          metadata: {},
          tags: { ml_app: 'test', integration: 'openai' },
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
        })
      })

      // Synthetic case: a real audio response always includes audio data, so this cassette
      // (openai_chat_completions_post_797109e5.json) is hand-authored to return an `audio` object
      // with an empty `data` field, exercising the transcript-only fallback.
      it('submits a chat completion span with audio output that has no data (transcript only)', async () => {
        await openai.chat.completions.create({
          model: 'gpt-audio',
          modalities: ['text', 'audio'],
          audio: { voice: 'alloy', format: 'wav' },
          messages: [{ role: 'user', content: 'Say hi' }],
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          modelName: 'gpt-audio-2025-08-28',
          modelProvider: 'openai',
          inputMessages: [{ role: 'user', content: 'Say hi' }],
          // No data on the audio object: no audio_parts emitted, transcript surfaced as content.
          outputMessages: [{ role: 'assistant', content: 'Hi there!' }],
          metadata: { modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'wav' } },
          tags: { ml_app: 'test', integration: 'openai' },
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
          },
        })
      })

      describe('stream', function () {
        const model = 'gpt-4o-mini'

        function chatChunk (delta, finishReason = null) {
          return {
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          }
        }

        function requestChatStream (chunks) {
          const sse = chunks.map(part => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n'
          const { constructor: OpenAI } = openai
          const client = new OpenAI({
            apiKey: 'test',
            fetch: async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
          })

          return client.chat.completions.create({
            model: 'test-model-alias',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: true,
          })
        }

        async function readChunks (stream) {
          const chunks = []
          for await (const chunk of stream) {
            chunks.push(chunk)
          }
          return chunks
        }

        beforeEach(function () {
          if (semifies(realVersion, '<=4.1.0')) {
            this.skip()
          }
        })

        // Older SDKs can use the mutated flag to decode their already-dispatched response.
        if (semifies(resolvedVersion, '>=7.80.0')) {
          it('tags the response when the caller reuses the request options after dispatch', async () => {
            const request = { model, messages: [{ role: 'user', content: 'Hi' }], stream: false }
            const { constructor: OpenAI } = openai
            const message = { role: 'assistant', content: 'Hello' }
            const client = new OpenAI({
              apiKey: 'test',
              fetch: async (_url, options) => {
                assert.strictEqual(JSON.parse(options.body).stream, false)
                request.stream = true
                return new Response(JSON.stringify({
                  model,
                  choices: [{ index: 0, message, finish_reason: 'stop' }],
                }), { headers: { 'content-type': 'application/json' } })
              },
            })

            const response = await client.chat.completions.create(request)
            assert.deepStrictEqual(response.choices[0].message, message)
            const { llmobsSpans } = await getEvents()
            assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [message])
          })
        }

        it('aggregates a chat stream once when the request is awaited twice', async () => {
          const request = requestChatStream([
            chatChunk({ role: 'assistant', content: 'Hello' }),
            chatChunk({ content: ' world' }, 'stop'),
          ])
          const [stream, { data }] = await Promise.all([request, request.withResponse()])
          assert.strictEqual(data, stream)
          await readChunks(stream)

          const { apmSpans, llmobsSpans } = await getEvents()
          assert.strictEqual(apmSpans.filter(span => span.name === 'openai.request').length, 1)
          assert.strictEqual(llmobsSpans.length, 1)
          assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [{ role: 'assistant', content: 'Hello world' }])
        })

        it('preserves chat chunks buffered for the slower tee branch', async () => {
          const chunks = [
            chatChunk({
              role: 'assistant',
              content: 'Hello',
              tool_calls: [{
                index: 2, id: 'call_other', type: 'function', function: { name: 'other', arguments: '{}' },
              }, {
                index: 0, id: '', type: 'function',
              }],
            }),
            chatChunk({ tool_calls: [{ index: 0, id: 'call_test', function: { name: '', arguments: '{' } }] }),
            chatChunk({ tool_calls: [{ index: 0, function: { arguments: { toString: 'invalid' } } }] }),
            chatChunk({ tool_calls: [{ index: '0', function: { name: 'ignore', arguments: '{}' } }] }),
            chatChunk({
              content: ' world',
              tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '}' } }],
            }, 'tool_calls'),
          ]
          const stream = await requestChatStream(chunks)
          const [fast, slow] = stream.tee()
          const fastChunks = await readChunks(fast)
          const slowChunks = await readChunks(slow)

          const { llmobsSpans } = await getEvents()
          assert.deepStrictEqual(fastChunks, chunks)
          assert.deepStrictEqual(slowChunks, chunks)
          assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [{
            role: 'assistant',
            content: 'Hello world',
            tool_calls: [
              { name: 'lookup', arguments: {}, type: 'function', tool_id: 'call_test' },
              { name: 'other', arguments: {}, type: 'function', tool_id: 'call_other' },
            ],
          }])
        })

        it('passes through opaque chat stream records and still finishes the span', async () => {
          const chunks = [{ type: 'ping' }, chatChunk({ role: 'assistant', content: 'Hello' }, 'stop')]
          const stream = await requestChatStream(chunks)
          assert.deepStrictEqual(await readChunks(stream), chunks)

          const { llmobsSpans } = await getEvents()
          assert.strictEqual(llmobsSpans[0].meta.model_name, model)
          assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [{ role: 'assistant', content: 'Hello' }])
        })

        it('records token usage from a chat stream with no choices', async () => {
          const usage = { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 }
          const chunks = [{ type: 'ping' }, { ...chatChunk({}), choices: [], usage }]
          const stream = await requestChatStream(chunks)
          assert.deepStrictEqual(await readChunks(stream), chunks)

          const { llmobsSpans } = await getEvents()
          assert.strictEqual(llmobsSpans[0].metrics.input_tokens, 7)
          assert.strictEqual(llmobsSpans[0].metrics.output_tokens, 0)
          assert.strictEqual(llmobsSpans[0].metrics.total_tokens, 7)
        })

        it('keeps token usage from an opaque stream record', async () => {
          const usage = {
            prompt_tokens: 7,
            completion_tokens: 3,
            total_tokens: 10,
            prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: { toString: 'invalid' } },
          }
          const chunks = [
            { choices: [], usage },
            { usage: {} },
            { usage: { total_tokens: null } },
            { usage: { prompt_tokens: { toString: 'invalid' }, completion_tokens: 1 } },
            chatChunk({ role: 'assistant', content: 'Hello' }, 'stop'),
          ]
          const stream = await requestChatStream(chunks)
          assert.deepStrictEqual(await readChunks(stream), chunks)

          const { llmobsSpans } = await getEvents()
          assert.strictEqual(llmobsSpans[0].metrics.total_tokens, 10)
          assert.strictEqual(llmobsSpans[0].metrics.cache_read_input_tokens, 2)
          assert.strictEqual(llmobsSpans[0].metrics.cache_write_input_tokens, undefined)
          assert.strictEqual(llmobsSpans[0].meta.model_name, model)
        })

        it('aggregates valid sparse chat choices without coercing malformed data', async () => {
          const first = chatChunk({ role: 'assistant', content: 'Hello' })
          const withoutDelta = chatChunk(false)
          withoutDelta.model = { toString: 'invalid' }
          withoutDelta.choices[0].message = { tool_calls: {} }
          const malformed = chatChunk({ content: { toString: 'invalid' } })
          const last = {
            ...first,
            choices: [
              { index: 'length', delta: { content: 'ignore' }, finish_reason: null },
              { index: 1_000_000_000, delta: { role: 'assistant', content: 'Far' }, finish_reason: 'stop' },
              { index: 1_000_000_001, message: { role: 'assistant', content: 'Fallback' }, finish_reason: null },
            ],
          }
          const terminal = {
            ...first,
            choices: [{ index: 1_000_000_001, delta: { audio: { expires_at: 123 } }, finish_reason: 'stop' }],
          }
          const chunks = [
            { ...first, model: 'empty-record-model', choices: [] }, withoutDelta, first, malformed, last, terminal,
          ]
          const stream = await requestChatStream(chunks)
          assert.deepStrictEqual(await readChunks(stream), chunks)

          const { apmSpans, llmobsSpans } = await getEvents()
          assert.strictEqual(apmSpans[0].meta['openai.response.model'], model)
          assert.strictEqual(llmobsSpans[0].meta.model_name, model)
          assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [
            { role: 'assistant', content: 'Hello' },
            { role: 'assistant', content: 'Far' },
            { role: 'assistant', content: 'Fallback' },
          ])
        })

        it('passes through custom or malformed chat tool fragments and still finishes the span', async () => {
          const chunks = [
            chatChunk({
              role: 'assistant',
              content: 'Hello',
              tool_calls: [
                { index: 0, id: 'call_custom', type: 'custom', custom: { name: 'lookup', input: 'Pa' } },
                null,
                { index: 1, id: 'call_partial', type: 'function', function: { name: 'partial' } },
              ],
            }),
            chatChunk({ tool_calls: [{ index: 0, custom: { input: 'ris' } }] }, 'tool_calls'),
          ]
          const stream = await requestChatStream(chunks)
          assert.deepStrictEqual(await readChunks(stream), chunks)
          const { llmobsSpans } = await getEvents()
          assert.deepStrictEqual(llmobsSpans[0].meta.output.messages, [{
            role: 'assistant',
            content: 'Hello',
            tool_calls: [{ name: 'partial', type: 'function', tool_id: 'call_partial' }],
          }])
        })

        it('submits a streamed completion span', async () => {
          const stream = await openai.completions.create({
            model: 'gpt-3.5-turbo-instruct',
            prompt: 'Hello, OpenAI!',
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: true,
            stream_options: {
              include_usage: true,
            },
          })

          for await (const part of stream) {
            assert.ok(part, 'Expected part to be truthy')
            // last chunk will have no choices, but a usage block instead
            if (part.choices.length > 0) {
              assert.ok(part.choices[0].text != null, 'Expected chunk delta to be truthy')
            } else {
              assert.ok(part.usage, 'Expected usage to be truthy')
            }
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createCompletion',
            inputMessages: [
              { content: 'Hello, OpenAI!', role: '' },
            ],
            outputMessages: [
              { content: '\n\nHello! How can I assist you?', role: '' },
            ],
            metrics: {
              input_tokens: MOCK_NUMBER,
              output_tokens: MOCK_NUMBER,
              total_tokens: MOCK_NUMBER,
              reasoning_output_tokens: 0,
            },
            modelName: 'gpt-3.5-turbo-instruct:20230824-v2',
            modelProvider: 'openai',
            metadata: {
              max_tokens: 100,
              temperature: 0.5,
              n: 1,
              stream: true,
              stream_options: { include_usage: true },
            },
            tags: { ml_app: 'test', integration: 'openai' },
          })
        })

        it('submits a streamed chat completion span', async () => {
          const stream = await openai.chat.completions.create({
            model: 'gpt-3.5-turbo',
            messages: [
              {
                role: 'system',
                content: 'You are a helpful assistant.',
              },
              {
                role: 'user',
                content: 'Hello, OpenAI!',
              },
            ],
            temperature: 0.5,
            stream: true,
            max_tokens: 100,
            n: 1,
            user: 'dd-trace-test',
            stream_options: {
              include_usage: true,
            },
          })

          for await (const part of stream) {
            assert.ok(part, 'Expected part to be truthy')
            // last chunk will have no choices, but a usage block instead
            if (part.choices.length > 0) {
              assert.ok(part.choices[0].delta != null, 'Expected chunk delta to be truthy')
            } else {
              assert.ok(part.usage, 'Expected usage to be truthy')
            }
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createChatCompletion',
            inputMessages: [
              { role: 'system', content: 'You are a helpful assistant.' },
              { role: 'user', content: 'Hello, OpenAI!' },
            ],
            outputMessages: [
              { role: 'assistant', content: 'Hello! How can I assist you today?' },
            ],
            metrics: {
              cache_read_input_tokens: 0,
              reasoning_output_tokens: 0,
              input_tokens: MOCK_NUMBER,
              output_tokens: MOCK_NUMBER,
              total_tokens: MOCK_NUMBER,
            },
            modelName: 'gpt-3.5-turbo-0125',
            modelProvider: 'openai',
            metadata: {
              max_tokens: 100,
              temperature: 0.5,
              n: 1,
              stream: true,
              user: 'dd-trace-test',
              stream_options: { include_usage: true },
            },
            tags: { ml_app: 'test', integration: 'openai' },
          })
        })

        it('submits a chat completion span with tools stream', async function () {
          if (semifies(realVersion, '<=4.16.0')) {
            this.skip()
          }

          const stream = await openai.chat.completions.create({
            model: 'gpt-3.5-turbo',
            messages: [{ role: 'user', content: 'What is the weather in New York City?' }],
            tools: [{
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Get the weather in a given city',
                parameters: {
                  type: 'object',
                  properties: {
                    city: { type: 'string', description: 'The city to get the weather for' },
                  },
                },
              },
            }],
            tool_choice: 'auto',
            stream: true,
            stream_options: {
              include_usage: true,
            },
          })

          for await (const part of stream) {
            assert.ok(part, 'Expected part to be truthy')
            // last chunk will have no choices, but a usage block instead
            if (part.choices.length > 0) {
              assert.ok(part.choices[0].delta != null, 'Expected chunk delta to be truthy')
            } else {
              assert.ok(part.usage, 'Expected usage to be truthy')
            }
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createChatCompletion',
            modelName: 'gpt-3.5-turbo-0125',
            modelProvider: 'openai',
            inputMessages: [{ role: 'user', content: 'What is the weather in New York City?' }],
            outputMessages: [{
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  name: 'get_weather',
                  arguments: { city: 'New York City' },
                  type: 'function',
                  tool_id: MOCK_STRING,
                },
              ],
            }],
            metadata: {
              tool_choice: 'auto',
              stream: true,
              stream_options: { include_usage: true },
            },
            tags: { ml_app: 'test', integration: 'openai' },
            metrics: {
              cache_read_input_tokens: 0,
              reasoning_output_tokens: 0,
              input_tokens: MOCK_NUMBER,
              output_tokens: MOCK_NUMBER,
              total_tokens: MOCK_NUMBER,
            },
          })
        })
      })

      it('submits a completion span with an error', async () => {
        let error

        try {
          await openai.completions.create({
            model: 'gpt-3.5-turbo', // incorrect model
            prompt: 'Hello, OpenAI!',
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: false,
          })
        } catch (e) {
          error = e
        }

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createCompletion',
          inputMessages: [{ content: 'Hello, OpenAI!', role: '' }],
          outputMessages: [{ content: '', role: '' }],
          modelName: 'gpt-3.5-turbo',
          modelProvider: 'openai',
          metadata: { max_tokens: 100, temperature: 0.5, n: 1, stream: false },
          tags: { ml_app: 'test', integration: 'openai' },
          error: {
            type: 'Error',
            message: error.message,
            stack: error.stack,
          },
        })
      })

      it('submits a chat completion span with an error', async () => {
        let error

        try {
          await openai.chat.completions.create({
            model: 'gpt-3.5-turbo-instruct', // incorrect model
            messages: [
              {
                role: 'system',
                content: 'You are a helpful assistant.',
              },
              {
                role: 'user',
                content: 'Hello, OpenAI!',
              },
            ],
            temperature: 0.5,
            stream: false,
            max_tokens: 100,
            n: 1,
            user: 'dd-trace-test',
          })
        } catch (e) {
          error = e
        }

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          inputMessages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'Hello, OpenAI!' },
          ],
          outputMessages: [{ content: '', role: '' }],
          modelName: 'gpt-3.5-turbo-instruct',
          modelProvider: 'openai',
          metadata: { max_tokens: 100, temperature: 0.5, n: 1, stream: false, user: 'dd-trace-test' },
          tags: { ml_app: 'test', integration: 'openai' },
          error: {
            type: 'Error',
            message: error.message,
            stack: error.stack,
          },
        })
      })

      it('submits an AzureOpenAI completion', async () => {
        try {
          await azureOpenai.chat.completions.create({
            model: 'gpt-4.1',
            messages: [
              {
                role: 'system',
                content: 'You are a helpful assistant.',
              },
              {
                role: 'user',
                content: 'Hello, OpenAI!',
              },
            ],
            temperature: 0.5,
            stream: false,
            max_tokens: 100,
            n: 1,
            user: 'dd-trace-test',
          })
        } catch {
          // expected error
        }

        const { llmobsSpans } = await getEvents()

        assert.equal(llmobsSpans[0].name, 'AzureOpenAI.createChatCompletion', 'Span event name does not match')
        assert.equal(llmobsSpans[0].meta.model_provider, 'azure_openai', 'Model provider does not match')
      })

      it('submits an DeepSeek completion', async () => {
        await deepseekOpenai.chat.completions.create({
          model: 'deepseek-chat',
          messages: [
            {
              role: 'system',
              content: 'You are a helpful assistant.',
            },
            {
              role: 'user',
              content: 'Hello, OpenAI!',
            },
          ],
          temperature: 0.5,
          stream: false,
          max_tokens: 100,
          n: 1,
          user: 'dd-trace-test',
        })

        const { llmobsSpans } = await getEvents()

        assert.equal(llmobsSpans[0].name, 'DeepSeek.createChatCompletion', 'Span event name does not match')
        assert.equal(llmobsSpans[0].meta.model_provider, 'deepseek', 'Model provider does not match')
      })

      it('sets model_provider to unknown for unrecognized base URLs', async () => {
        const OpenAI = require(moduleRequirePath).get()
        const customClient = new OpenAI({
          apiKey: 'test',
          baseURL: 'http://localhost:8000',
          maxRetries: 0, // the endpoint is dead on purpose; skip the multi-second retry backoff
        })

        try {
          await customClient.chat.completions.create({
            model: 'gpt-3.5-turbo',
            messages: [
              { role: 'user', content: 'Hello, OpenAI!' },
            ],
            temperature: 0.5,
            max_tokens: 100,
          })
        } catch {
          // expected error — no server is running
        }

        const { llmobsSpans } = await getEvents()

        assert.equal(llmobsSpans[0].meta.model_provider, 'unknown', 'Model provider does not match')
      })

      it('submits a chat completion span with cached token metrics', async () => {
        const baseMessages = [{ role: 'system', content: 'You are an expert software engineer '.repeat(200) }]

        await openai.chat.completions.create({
          model: 'gpt-4o',
          messages: baseMessages.concat(
            [
              {
                role: 'user',
                content: 'What are the best practices for API design?',
              },
            ]
          ),
          temperature: 0.5,
          stream: false,
          max_tokens: 100,
          n: 1,
          user: 'dd-trace-test',
        })

        let events = await getEvents()

        assertLlmObsSpanEvent(events.llmobsSpans[0], {
          span: events.apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          inputMessages: baseMessages.concat(
            [
              {
                role: 'user',
                content: 'What are the best practices for API design?',
              },
            ]
          ),
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
            input_tokens: 1221,
            output_tokens: 100,
            total_tokens: 1321,
          },
          modelName: 'gpt-4o-2024-08-06',
          modelProvider: 'openai',
          metadata: {
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: false,
            user: 'dd-trace-test',
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })

        await openai.chat.completions.create({
          model: 'gpt-4o',
          messages: baseMessages.concat([{ role: 'user', content: 'How should I structure my database schema?' }]),
          temperature: 0.5,
          stream: false,
          max_tokens: 100,
          n: 1,
          user: 'dd-trace-test',
        })

        events = await getEvents()

        assertLlmObsSpanEvent(events.llmobsSpans[0], {
          span: events.apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createChatCompletion',
          inputMessages: baseMessages.concat(
            [
              {
                role: 'user',
                content: 'How should I structure my database schema?',
              },
            ]
          ),
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: 1220,
            output_tokens: 100,
            total_tokens: 1320,
            cache_read_input_tokens: 1152,
            reasoning_output_tokens: 0,
          },
          modelName: 'gpt-4o-2024-08-06',
          modelProvider: 'openai',
          metadata: {
            max_tokens: 100,
            temperature: 0.5,
            n: 1,
            stream: false,
            user: 'dd-trace-test',
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a response span', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        await openai.responses.create({
          model: 'gpt-4o-mini',
          input: 'What is the capital of France?',
          max_output_tokens: 100,
          temperature: 0.5,
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'What is the capital of France?' },
          ],
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
          },
          modelName: 'gpt-4o-mini-2024-07-18',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 100,
            temperature: 0.5,
            top_p: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: false,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a response span with cache write token metrics split by ttl', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        const instructions = 'You are a meticulous API design reviewer '.repeat(200)

        await openai.responses.create({
          model: 'gpt-5.6-sol',
          instructions,
          input: 'What are the best practices for API design?',
          max_output_tokens: 100,
          prompt_cache_options: { ttl: '12h' },
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'system', content: instructions },
            { role: 'user', content: 'What are the best practices for API design?' },
          ],
          outputMessages: [
            { role: 'reasoning', content: MOCK_STRING },
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: 1420,
            output_tokens: 100,
            total_tokens: 1520,
            cache_read_input_tokens: 0,
            cache_write_input_tokens: 1417,
            ephemeral_30m_input_tokens: 0,
            ephemeral_12h_input_tokens: 1417,
            reasoning_output_tokens: 76,
          },
          modelName: 'gpt-5.6-sol',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 100,
            temperature: 1,
            top_p: 0.98,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a response.parse span', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        await openai.responses.parse({
          model: 'gpt-4o-mini',
          input: 'What is the capital of France?',
          max_output_tokens: 100,
          temperature: 0.5,
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'What is the capital of France?' },
          ],
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
          },
          modelName: 'gpt-4o-mini-2024-07-18',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 100,
            temperature: 0.5,
            top_p: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: false,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a streamed response span', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        const stream = await openai.responses.create({
          model: 'gpt-4o-mini',
          input: 'Stream this please',
          max_output_tokens: 50,
          temperature: 0,
          stream: true,
        })

        for await (const part of stream) {
          assert.ok(Object.hasOwn(part, 'type'), `Available keys: ${inspect(Object.keys(part))}`)
        }

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'Stream this please' },
          ],
          outputMessages: [
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: 0,
            reasoning_output_tokens: 0,
          },
          modelName: 'gpt-4o-mini-2024-07-18',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 50,
            temperature: 0,
            top_p: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: true,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('keeps submitting response spans after a streamed response is aborted', async function () {
        // openai v4 uses node-fetch, which still delivers already-buffered chunks after an abort
        if (semifies(realVersion, '<5.0.0')) {
          this.skip()
        }

        const request = {
          model: 'gpt-4o-mini',
          input: 'Stream this please',
          max_output_tokens: 50,
          temperature: 0,
          stream: true,
        }

        // Abort before reading: the SDK ends the stream quietly without delivering any chunk
        const controller = new AbortController()
        const abortedStream = await openai.responses.create(request, { signal: controller.signal })
        controller.abort()
        for await (const part of abortedStream) {
          assert.fail(`unexpected chunk after abort: ${inspect(part)}`)
        }

        const stream = await openai.responses.create(request)
        for await (const part of stream) {
          assert.ok(Object.hasOwn(part, 'type'), `Available keys: ${inspect(Object.keys(part))}`)
        }

        const { llmobsSpans } = await getEvents(2)
        const [abortedSpan, nextSpan] = llmobsSpans

        assert.deepStrictEqual(abortedSpan.meta.input.messages, [{ role: 'user', content: 'Stream this please' }])
        assert.deepStrictEqual(abortedSpan.meta.output.messages, [{ content: '', role: '' }])
        assert.strictEqual(nextSpan.meta.output.messages[0].role, 'assistant')
        assert.ok(nextSpan.meta.output.messages[0].content)
      })

      // The cassettes below were recorded through the testagent, then truncated before `response.completed`.
      // The testagent buffers the full upstream response while recording, so a stream that ends early (as when the
      // caller aborts mid-stream) cannot be recorded directly.
      describe('streamed response that ends early', function () {
        beforeEach(function () {
          if (semifies(realVersion, '<4.87.0')) {
            this.skip()
          }
        })

        // openai_responses_post_0ad13443.json is truncated after `response.in_progress`
        it('submits the input with an empty output when no output was streamed', async () => {
          const stream = await openai.responses.create({
            model: 'gpt-4o-mini',
            input: 'Say hello in one sentence',
            stream: true,
          })
          for await (const part of stream) {
            assert.ok(Object.hasOwn(part, 'type'), `Available keys: ${inspect(Object.keys(part))}`)
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createResponse',
            inputMessages: [{ role: 'user', content: 'Say hello in one sentence' }],
            modelName: 'gpt-4o-mini-2024-07-18',
            modelProvider: 'openai',
            metadata: {
              stream: true,
              temperature: 1,
              top_p: 1,
              tool_choice: 'auto',
              truncation: 'disabled',
              text: { format: { type: 'text' }, verbosity: 'medium' },
            },
            tags: { ml_app: 'test', integration: 'openai' },
          })
          assert.strictEqual(llmobsSpans[0].meta.output?.messages, undefined)
        })

        // openai_responses_post_45a20fff.json is truncated after the third text delta
        it('submits the text streamed before the stream ended', async () => {
          const stream = await openai.responses.create({
            model: 'gpt-4o-mini',
            input: 'Write a haiku about the ocean',
            stream: true,
          })
          const parts = []
          for await (const part of stream) {
            parts.push(part)
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createResponse',
            inputMessages: [{ role: 'user', content: 'Write a haiku about the ocean' }],
            outputMessages: [{ role: 'assistant', content: 'Waves whisper' }],
            modelName: 'gpt-4o-mini-2024-07-18',
            modelProvider: 'openai',
            metadata: {
              stream: true,
              temperature: 1,
              top_p: 1,
              tool_choice: 'auto',
              truncation: 'disabled',
              text: { format: { type: 'text' }, verbosity: 'medium' },
            },
            tags: { ml_app: 'test', integration: 'openai' },
          })

          // the chunks delivered to the application are left untouched
          const addedItem = parts.find(part => part.type === 'response.output_item.added').item
          assert.deepStrictEqual(addedItem.content, [])
        })

        // openai_responses_post_c17a3c24.json is truncated after the second tool call's arguments, before it is done
        it('submits completed items and the tool call streamed before the stream ended', async () => {
          const stream = await openai.responses.create({
            model: 'gpt-4o-mini',
            input: 'What is the weather in Paris and Tokyo?',
            tools: [{
              type: 'function',
              name: 'get_weather',
              description: 'Get the current weather for a city',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            }],
            stream: true,
          })
          const parts = []
          for await (const part of stream) {
            parts.push(part)
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createResponse',
            inputMessages: [{ role: 'user', content: 'What is the weather in Paris and Tokyo?' }],
            outputMessages: [
              {
                role: 'assistant',
                tool_calls: [{
                  tool_id: MOCK_STRING,
                  name: 'get_weather',
                  arguments: { city: 'Paris' },
                  type: 'function_call',
                }],
              },
              {
                role: 'assistant',
                tool_calls: [{
                  tool_id: MOCK_STRING,
                  name: 'get_weather',
                  arguments: { city: 'Tokyo' },
                  type: 'function_call',
                }],
              },
            ],
            modelName: 'gpt-4o-mini-2024-07-18',
            modelProvider: 'openai',
            metadata: {
              stream: true,
              temperature: 1,
              top_p: 1,
              tool_choice: 'auto',
              truncation: 'disabled',
              text: { format: { type: 'text' }, verbosity: 'medium' },
            },
            tags: { ml_app: 'test', integration: 'openai' },
          })

          // the chunks delivered to the application are left untouched
          const toolCallItem = parts.find(part => part.item?.type === 'function_call').item
          assert.strictEqual(toolCallItem.arguments, '')
        })
      })

      describe('decisions', function () {
        const input = 'I was charged twice for my subscription this month.'
        const questions = [
          {
            type: 'choice',
            name: 'department',
            instructions: 'Which team should handle this request?',
            choices: [{ value: 'billing' }, { value: 'technical' }, { value: 'sales' }],
          },
          {
            type: 'score',
            name: 'severity',
            instructions: 'How severe is the issue?',
            levels: [{ label: 'Minor' }, { label: 'Workaround available' }, { label: 'Blocking' }],
          },
          { type: 'predicate', name: 'needs_refund', instructions: 'Is the customer asking for a refund?' },
        ]

        beforeEach(function () {
          if (semifies(realVersion, '<7.30.0')) {
            this.skip()
          }
        })

        it('submits a decision span', async function () {
          const decision = await openai.decisions.create({ model: 'gpt-6-luna', input, questions })

          const { apmSpans, llmobsSpans } = await getEvents()
          const answers = JSON.parse(llmobsSpans[0].meta.output.messages[0].content)
          assert.deepStrictEqual(answers.map(answer => answer.name), ['department', 'severity', 'needs_refund'])

          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createDecision',
            inputMessages: [{ role: 'user', content: input }],
            outputMessages: [{ role: 'assistant', content: JSON.stringify(decision.answers) }],
            metrics: {
              input_tokens: MOCK_NUMBER,
              output_tokens: 0,
              total_tokens: MOCK_NUMBER,
              cache_read_input_tokens: 0,
              cache_write_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
            modelName: 'gpt-6-luna',
            modelProvider: 'openai',
            metadata: { questions },
            tags: { ml_app: 'test', integration: 'openai', decision_provider: 'openai' },
          })
        })

        it('submits a decision span with image input', async function () {
          const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEU' +
            'lEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII='
          await openai.decisions.create({
            model: 'gpt-6-luna',
            input: [{
              role: 'user',
              content: [
                { type: 'input_text', text: 'Classify this image.' },
                { type: 'input_image', image_url: image },
              ],
            }],
            questions: [{
              type: 'choice',
              name: 'color',
              instructions: 'What is the dominant color of the image?',
              choices: [{ value: 'red' }, { value: 'green' }, { value: 'blue' }],
            }],
          })

          const { llmobsSpans } = await getEvents()
          assert.deepStrictEqual(llmobsSpans[0].meta.input.messages, [
            { role: 'user', content: 'Classify this image.\n[image]' },
          ])
        })

        it('submits a decision span with an error', async function () {
          let error
          try {
            await openai.decisions.create({ model: 'not-a-decision-model', input, questions })
          } catch (e) {
            error = e
          }

          const { apmSpans, llmobsSpans } = await getEvents()
          assertLlmObsSpanEvent(llmobsSpans[0], {
            span: apmSpans[0],
            spanKind: 'llm',
            name: 'OpenAI.createDecision',
            inputMessages: [{ role: 'user', content: input }],
            outputMessages: [{ content: '', role: '' }],
            modelName: 'not-a-decision-model',
            modelProvider: 'openai',
            metadata: { questions },
            tags: { ml_app: 'test', integration: 'openai', decision_provider: 'openai' },
            error: {
              type: MOCK_STRING,
              message: error.message,
              stack: error.stack,
            },
          })
        })
      })

      describe('prompts', function () {
        beforeEach(function () {
          if (semifies(realVersion, '<4.87.0')) {
            this.skip()
          }
        })

        it('submits a response span with prompt tracking - overlapping values', async function () {
          await openai.responses.create({
            prompt: {
              id: 'pmpt_6911a8b8f7648197b39bd62127a696910d4a05830d5ba1e6',
              version: '1',
              variables: { phrase: 'cat in the hat', word: 'cat' },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_6911a8b8f7648197b39bd62127a696910d4a05830d5ba1e6',
            version: '1',
            variables: { phrase: 'cat in the hat', word: 'cat' },
            chat_template: [
              { role: 'user', content: 'I saw a {{phrase}} and another {{word}}' },
            ],
          }, [
            { role: 'user', content: 'I saw a cat in the hat and another cat' },
          ])
        })

        it('submits a response span with prompt tracking - partial word match', async function () {
          await openai.responses.create({
            prompt: {
              id: 'pmpt_6911a954c8988190a82b11560faa47cd0d6629899573dd8f',
              version: '2',
              variables: { word: 'test' },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_6911a954c8988190a82b11560faa47cd0d6629899573dd8f',
            version: '2',
            variables: { word: 'test' },
            chat_template: [
              { role: 'developer', content: 'Reply with "OK".' },
              { role: 'user', content: 'This is a {{word}} for {{word}}ing the {{word}}er' },
            ],
          }, [
            { role: 'developer', content: 'Reply with "OK".' },
            { role: 'user', content: 'This is a test for testing the tester' },
          ])
        })

        it('submits a response span with prompt tracking - special characters', async function () {
          await openai.responses.create({
            prompt: {
              id: 'pmpt_6911a99a3eec81959d5f2e408a2654380b2b15731a51f191',
              version: '2',
              variables: { price: '$99.99', item: 'groceries' },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_6911a99a3eec81959d5f2e408a2654380b2b15731a51f191',
            version: '2',
            variables: { price: '$99.99', item: 'groceries' },
            chat_template: [
              { role: 'user', content: 'The price of {{item}} is {{price}}.' },
            ],
          }, [
            { role: 'user', content: 'The price of groceries is $99.99.' },
          ])
        })

        it('submits a response span with prompt tracking - empty values', async function () {
          await openai.responses.create({
            prompt: {
              id: 'pmpt_6911a8b8f7648197b39bd62127a696910d4a05830d5ba1e6',
              version: '1',
              variables: { phrase: 'cat in the hat', word: '' },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_6911a8b8f7648197b39bd62127a696910d4a05830d5ba1e6',
            version: '1',
            variables: { phrase: 'cat in the hat', word: '' },
            chat_template: [
              { role: 'user', content: 'I saw a {{phrase}} and another ' },
            ],
          }, [
            { role: 'user', content: 'I saw a cat in the hat and another ' },
          ])
        })

        it('submits a response span with prompt tracking - mixed input types (url stripped)', async function () {
          await openai.responses.create({
            prompt: {
              id: 'pmpt_69201db75c4c81959c01ea6987ab023c070192cd2843dec0',
              version: '2',
              variables: {
                user_message: { type: 'input_text', text: 'Analyze these images and document' },
                user_image_1: { type: 'input_image', image_url: 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png', detail: 'auto' },
                user_file: { type: 'input_file', file_url: 'https://www.berkshirehathaway.com/letters/2024ltr.pdf' },
                user_image_2: { type: 'input_image', file_id: 'file-BCuhT1HQ24kmtsuuzF1mh2', detail: 'auto' },
              },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_69201db75c4c81959c01ea6987ab023c070192cd2843dec0',
            version: '2',
            variables: {
              user_message: 'Analyze these images and document',
              user_image_1: 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png',
              user_file: 'https://www.berkshirehathaway.com/letters/2024ltr.pdf',
              user_image_2: 'file-BCuhT1HQ24kmtsuuzF1mh2',
            },
            chat_template: [
              {
                role: 'user',
                content: 'Analyze the following content from the user:\n\n' +
                  'Text message: {{user_message}}\n' +
                  'Image reference 1: [image]\n' +
                  'Document reference: {{user_file}}\n' +
                  'Image reference 2: {{user_image_2}}\n\n' +
                  'Please provide a comprehensive analysis.',
              },
            ],
          }, [
            {
              role: 'user',
              content: 'Analyze the following content from the user:\n\n' +
                'Text message: Analyze these images and document\n' +
                'Image reference 1: [image]\n' +
                'Document reference: https://www.berkshirehathaway.com/letters/2024ltr.pdf\n' +
                'Image reference 2: file-BCuhT1HQ24kmtsuuzF1mh2\n\n' +
                'Please provide a comprehensive analysis.',
            },
          ], { promptMultimodal: true })
        })

        it('submits a response span with prompt tracking - mixed input types (url preserved)', async function () {
          await openai.responses.create({
            include: ['message.input_image.image_url'],
            prompt: {
              id: 'pmpt_69201db75c4c81959c01ea6987ab023c070192cd2843dec0',
              version: '2',
              variables: {
                user_message: { type: 'input_text', text: 'Analyze these images and document' },
                user_image_1: { type: 'input_image', image_url: 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png', detail: 'auto' },
                user_file: { type: 'input_file', file_url: 'https://www.berkshirehathaway.com/letters/2024ltr.pdf' },
                user_image_2: { type: 'input_image', file_id: 'file-BCuhT1HQ24kmtsuuzF1mh2', detail: 'auto' },
              },
            },
          })

          const { llmobsSpans } = await getEvents()

          assertPromptTracking(llmobsSpans[0], {
            id: 'pmpt_69201db75c4c81959c01ea6987ab023c070192cd2843dec0',
            version: '2',
            variables: {
              user_message: 'Analyze these images and document',
              user_image_1: 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png',
              user_file: 'https://www.berkshirehathaway.com/letters/2024ltr.pdf',
              user_image_2: 'file-BCuhT1HQ24kmtsuuzF1mh2',
            },
            chat_template: [
              {
                role: 'user',
                content: 'Analyze the following content from the user:\n\n' +
                  'Text message: {{user_message}}\n' +
                  'Image reference 1: {{user_image_1}}\n' +
                  'Document reference: {{user_file}}\n' +
                  'Image reference 2: {{user_image_2}}\n\n' +
                  'Please provide a comprehensive analysis.',
              },
            ],
          }, [
            {
              role: 'user',
              content: 'Analyze the following content from the user:\n\n' +
                'Text message: Analyze these images and document\n' +
                'Image reference 1: https://raw.githubusercontent.com/github/explore/main/topics/python/python.png\n' +
                'Document reference: https://www.berkshirehathaway.com/letters/2024ltr.pdf\n' +
                'Image reference 2: file-BCuhT1HQ24kmtsuuzF1mh2\n\n' +
                'Please provide a comprehensive analysis.',
            },
          ], { promptMultimodal: true })
        })
      })

      it('submits a response span with reasoning tokens', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        await openai.responses.create({
          model: 'gpt-5-mini',
          input: 'Solve this step by step: What is 15 * 24?',
          max_output_tokens: 500,
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'Solve this step by step: What is 15 * 24?' },
          ],
          outputMessages: [
            { role: 'reasoning', content: MOCK_STRING },
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: MOCK_NUMBER,
            reasoning_output_tokens: 128,
          },
          modelName: 'gpt-5-mini-2025-08-07',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 500,
            top_p: 1,
            temperature: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: false,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      // The hosted search is recorded as a tool call and its result (status only: the cassettes don't request sources).
      const WEB_SEARCH_OUTPUT_MESSAGE = {
        role: 'assistant',
        content: '',
        tool_calls: [{
          name: 'web_search',
          arguments: { type: 'search', queries: [MOCK_STRING], query: MOCK_STRING },
          tool_id: MOCK_STRING,
          type: 'web_search_call',
        }],
        tool_results: [{
          name: 'web_search',
          result: '{"status":"completed"}',
          tool_id: MOCK_STRING,
          type: 'tool_result',
        }],
      }

      it('submits a response span with web search tool usage', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        await openai.responses.create({
          model: 'gpt-4.1-mini',
          input: 'What was a positive news story from today? Answer in one sentence.',
          tools: [{ type: 'web_search' }],
          max_output_tokens: 200,
          stream: false,
        })

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'What was a positive news story from today? Answer in one sentence.' },
          ],
          outputMessages: [
            WEB_SEARCH_OUTPUT_MESSAGE,
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: 0,
            cache_write_input_tokens: 0,
            reasoning_output_tokens: 0,
            web_search_count: 1,
          },
          modelName: 'gpt-4.1-mini-2025-04-14',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 200,
            temperature: 1,
            top_p: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: false,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })

      it('submits a streamed response span with web search tool usage', async function () {
        if (semifies(realVersion, '<4.87.0')) {
          this.skip()
        }

        const stream = await openai.responses.create({
          model: 'gpt-4.1-mini',
          input: 'What was a positive news story from today? Answer in one sentence, streamed.',
          tools: [{ type: 'web_search' }],
          max_output_tokens: 200,
          stream: true,
        })

        for await (const part of stream) {
          assert.ok(Object.hasOwn(part, 'type'), `Available keys: ${inspect(Object.keys(part))}`)
        }

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          name: 'OpenAI.createResponse',
          inputMessages: [
            { role: 'user', content: 'What was a positive news story from today? Answer in one sentence, streamed.' },
          ],
          outputMessages: [
            WEB_SEARCH_OUTPUT_MESSAGE,
            { role: 'assistant', content: MOCK_STRING },
          ],
          metrics: {
            input_tokens: MOCK_NUMBER,
            output_tokens: MOCK_NUMBER,
            total_tokens: MOCK_NUMBER,
            cache_read_input_tokens: 0,
            cache_write_input_tokens: 0,
            reasoning_output_tokens: 0,
            web_search_count: 1,
          },
          modelName: 'gpt-4.1-mini-2025-04-14',
          modelProvider: 'openai',
          metadata: {
            max_output_tokens: 200,
            temperature: 1,
            top_p: 1,
            tool_choice: 'auto',
            truncation: 'disabled',
            text: { format: { type: 'text' }, verbosity: 'medium' },
            stream: true,
          },
          tags: { ml_app: 'test', integration: 'openai' },
        })
      })
    })
  })
})
