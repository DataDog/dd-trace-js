'use strict'

const assert = require('node:assert')
const { describe, it, beforeEach, before, after } = require('mocha')

const semifies = require('semifies')
const { useEnv } = require('../../../../../../integration-tests/helpers')
const iastFilter = require('../../../../src/appsec/iast/taint-tracking/filter')
const { withVersions } = require('../../../setup/mocha')

const {
  assertLlmObsSpanEvent,
  MOCK_NOT_NULLISH,
  MOCK_NUMBER,
  MOCK_STRING,
  useLlmObs,
} = require('../../util')

const isDdTrace = iastFilter.isDdTrace

describe('integrations', () => {
  let langchainOpenai
  let langchainAnthropic
  let langchainCohere

  let langchainMessages
  let langchainOutputParsers
  let langchainPrompts
  let langchainRunnables
  let tool
  let MemoryVectorStore

  let llmobs

  let langchainAnthropicVersion

  useEnv({
    OPENAI_API_KEY: '<not-a-real-key>',
    ANTHROPIC_API_KEY: '<not-a-real-key>',
    COHERE_API_KEY: '<not-a-real-key>',
  })

  function getLangChainOpenAiClient (type = 'llm', options = {}) {
    Object.assign(options, {
      configuration: {
        baseURL: 'http://127.0.0.1:9126/vcr/openai',
      },
    })

    if (type === 'llm') {
      return new langchainOpenai.OpenAI(options)
    }

    if (type === 'chat') {
      return new langchainOpenai.ChatOpenAI(options)
    }

    if (type === 'embedding') {
      return new langchainOpenai.OpenAIEmbeddings(options)
    }

    throw new Error(`Invalid type: ${type}`)
  }

  // OpenAI retired every legacy completions model, so `llm` calls run against a canned completions response instead of
  // a cassette.
  function getLangChainOpenAiLlm (options, { text, usage }) {
    const fetch = async () => new Response(JSON.stringify({
      id: 'cmpl-test',
      object: 'text_completion',
      created: 1,
      model: options.model,
      choices: [{ text, index: 0, logprobs: null, finish_reason: 'stop' }],
      usage,
    }), { headers: { 'content-type': 'application/json' } })

    return new langchainOpenai.OpenAI({ ...options, configuration: { fetch } })
  }

  function getLangChainAnthropicClient (type = 'chat', options = {}) {
    Object.assign(options, {
      clientOptions: {
        baseURL: 'http://127.0.0.1:9126/vcr/anthropic',
      },
    })

    if (type === 'chat') {
      return new langchainAnthropic.ChatAnthropic(options)
    }

    throw new Error(`Invalid type: ${type}`)
  }

  // When a provider's own integration is enabled alongside LangChain, the
  // LangChain model span is demoted to a `workflow` wrapper and the provider
  // emits the single `llm` span. This avoids two llm spans (and double-counted
  // tokens/cost) for one underlying call, while keeping the provider's
  // cache-aware token accounting.
  describe('@langchain/cohere', () => {
    const { getEvents } = useLlmObs({ plugin: 'langchain' })

    withVersions('langchain', '@langchain/cohere', (version) => {
      beforeEach(() => {
        langchainCohere = require(`../../../../../../versions/@langchain/cohere@${version}`).get()
      })

      it('submits an llm span for a cohere call', async function () {
        if (version === '0.1.0') this.skip() // cannot patch client to mock response on lower versions

        const cohere = new langchainCohere.Cohere({
          model: 'command',
          client: {
            generate () {
              return {
                generations: [
                  {
                    text: 'hello world!',
                  },
                ],
                meta: {
                  billed_units: {
                    input_tokens: 8,
                    output_tokens: 12,
                  },
                },
              }
            },
          },
        })

        await cohere.invoke('Hello!')

        const { apmSpans, llmobsSpans } = await getEvents()
        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          modelName: 'command',
          modelProvider: 'cohere',
          name: 'langchain.llms.cohere.Cohere',
          inputMessages: [{ content: 'Hello!', role: '' }],
          outputMessages: [{ content: 'hello world!', role: '' }],
          metadata: MOCK_NOT_NULLISH,
          // @langchain/cohere does not provide token usage in the response
          metrics: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          tags: { ml_app: 'test', integration: 'langchain' },
        })
      })
    })
  })

  describe('langchain', () => {
    const { getEvents } = useLlmObs({ plugin: 'langchain' })

    withVersions('langchain', 'langchain', (version) => {
      beforeEach(() => {
        langchainOpenai = require(`../../../../../../versions/langchain@${version}`).get('@langchain/openai')
      })

      it('submits an llm span for an openai llm call', async () => {
        const llm = new langchainOpenai.OpenAI({
          model: 'gpt-3.5-turbo-instruct',
          configuration: {
            fetch: async () => new Response(JSON.stringify({
              id: 'cmpl-test',
              object: 'text_completion',
              created: 1,
              model: 'gpt-3.5-turbo-instruct',
              choices: [{ text: '\n\n4', index: 0, logprobs: null, finish_reason: 'stop' }],
              usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
            }), { headers: { 'content-type': 'application/json' } }),
          },
        })

        await llm.invoke('What is 2 + 2?')

        const { apmSpans, llmobsSpans } = await getEvents()

        assertLlmObsSpanEvent(llmobsSpans[0], {
          span: apmSpans[0],
          spanKind: 'llm',
          modelName: 'gpt-3.5-turbo-instruct',
          modelProvider: 'openai',
          name: 'langchain.llms.openai.OpenAI',
          inputMessages: [{ content: 'What is 2 + 2?', role: '' }],
          outputMessages: [{ content: '\n\n4', role: '' }],
          metadata: MOCK_NOT_NULLISH,
          metrics: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
          tags: { ml_app: 'test', integration: 'langchain' },
        })
      })
    })
  })

  describe('langchain with a provider integration also enabled', () => {
    const { getEvents } = useLlmObs({ plugin: ['langchain', 'anthropic'] })

    withVersions('langchain', '@langchain/anthropic', (version) => {
      beforeEach(() => {
        langchainAnthropic = require(`../../../../../../versions/@langchain/anthropic@${version}`).get()
        langchainAnthropicVersion = require(`../../../../../../versions/@langchain/anthropic@${version}`).version()
      })

      it('emits one llm span from the provider and demotes the langchain span to workflow', async () => {
        const usingNewerAnthropic = semifies(langchainAnthropicVersion, '>=1.3.22')
        const modelName = usingNewerAnthropic ? 'claude-haiku-4-5-20251001' : 'claude-3-5-sonnet-20241022'

        const chatModel = getLangChainAnthropicClient('chat', { modelName })
        await chatModel.invoke('Hello!')

        const { llmobsSpans } = await getEvents(2)

        const workflowSpan = llmobsSpans.find(span => span.name === 'langchain.chat_models.anthropic.ChatAnthropic')
        const llmSpan = llmobsSpans.find(span => span.name === 'anthropic.request')

        assert.ok(workflowSpan, 'expected a langchain ChatAnthropic span')
        assert.ok(llmSpan, 'expected an anthropic.request span')

        // exactly one llm-kind span for the single underlying call
        const llmSpans = llmobsSpans.filter(span => span.meta['span.kind'] === 'llm')
        assert.equal(llmSpans.length, 1, 'expected exactly one llm span')

        // the langchain span is demoted to a workflow wrapper...
        assert.equal(workflowSpan.meta['span.kind'], 'workflow')
        assert.ok(workflowSpan.tags.includes('integration:langchain'))

        // ...and the provider emits the single llm span, nested under it
        assert.equal(llmSpan.meta['span.kind'], 'llm')
        assert.equal(llmSpan.meta.model_provider, 'anthropic')
        assert.ok(llmSpan.tags.includes('integration:anthropic'))
        assert.equal(llmSpan.parent_id, workflowSpan.span_id)
      })
    })
  })

  describe('langchain with llmobs disabled', () => {
    const { assertNoLlmObsSpans } = useLlmObs({
      plugin: 'langchain',
      pluginConfig: { llmobs: false },
    })

    withVersions('langchain', ['@langchain/core'], (version) => {
      let disabledTool

      beforeEach(() => {
        disabledTool = require(`../../../../../../versions/@langchain/core@${version}`)
          .get('@langchain/core/tools')
          .tool
      })

      it('does not create an LLMObs span for a tool invocation', async function () {
        if (!disabledTool) this.skip()

        const add = disabledTool(
          ({ a, b }) => a + b,
          {
            name: 'add',
            description: 'A tool that adds two numbers',
            schema: {
              a: { type: 'number' },
              b: { type: 'number' },
            },
          }
        )

        const result = await add.invoke({ a: 1, b: 2 })
        assert.equal(result, 3)

        await assertNoLlmObsSpans()
      })
    })
  })

  for (const providerEnabled of [true, false]) {
    const providerState = providerEnabled ? 'enabled' : 'disabled'
    describe(`langchain structured output with OpenAI tracing ${providerState}`, () => {
      const { getEvents } = useLlmObs({ plugin: 'langchain', tracerConfigOptions: {} })

      before(() => {
        require('../../../../../..').use('openai', { enabled: providerEnabled })
      })

      withVersions('langchain', ['langchain', '@langchain/classic'], (version, moduleName) => {
        for (const type of ['json_object', 'json_schema']) {
          for (const streaming of [false, true]) {
            it(`emits one llm span for ${type} with streaming=${streaming}`, async () => {
              const { ChatOpenAI } = require(`../../../../../../versions/${moduleName}@${version}`)
                .get('@langchain/openai')
              const responseFormat = type === 'json_object'
                ? { type }
                : {
                    type,
                    json_schema: {
                      name: 'answer',
                      strict: true,
                      schema: {
                        type: 'object',
                        properties: { answer: { type: 'string' } },
                        required: ['answer'],
                        additionalProperties: false,
                      },
                    },
                  }
              const chatModel = new ChatOpenAI({
                modelName: 'gpt-4o-mini',
                streaming,
                configuration: {
                  fetch: async (url, options) => {
                    assert.deepStrictEqual(JSON.parse(options.body).response_format, responseFormat)
                    const response = {
                      id: 'chatcmpl-structured',
                      object: 'chat.completion',
                      created: 1,
                      model: 'gpt-4o-mini',
                      choices: [{
                        index: 0,
                        finish_reason: 'stop',
                        message: { role: 'assistant', content: '{"answer":"hello"}' },
                      }],
                      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
                    }
                    if (!streaming) {
                      return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } })
                    }
                    const chunks = [
                      {
                        ...response,
                        object: 'chat.completion.chunk',
                        usage: null,
                        choices: [{
                          index: 0,
                          finish_reason: null,
                          delta: response.choices[0].message,
                        }],
                      },
                      {
                        ...response,
                        object: 'chat.completion.chunk',
                        usage: null,
                        choices: [{ index: 0, finish_reason: 'stop', delta: {} }],
                      },
                      { ...response, object: 'chat.completion.chunk', choices: [] },
                    ]
                    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
                      'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
                  },
                },
              })

              const result = await chatModel.invoke('Return a JSON answer', { response_format: responseFormat })
              assert.strictEqual(result.content, '{"answer":"hello"}')
              const { llmobsSpans } = await getEvents(providerEnabled ? 2 : 1)
              const modelSpans = llmobsSpans.filter(span => span.meta['span.kind'] === 'llm')
              assert.strictEqual(modelSpans.length, 1)
              // Usage on streamed generations varies between LangChain versions.
              if (!streaming || providerEnabled) {
                assert.strictEqual(modelSpans[0].metrics.input_tokens, 7)
                assert.strictEqual(modelSpans[0].metrics.output_tokens, 3)
              }
              const langchainSpan = llmobsSpans.find(span => span.tags.includes('integration:langchain'))
              if (providerEnabled) {
                assert.ok(modelSpans[0].tags.includes('integration:openai'))
                assert.strictEqual(langchainSpan.meta['span.kind'], 'workflow')
                assert.strictEqual(langchainSpan.metrics.input_tokens, undefined)
                assert.strictEqual(langchainSpan.metrics.output_tokens, undefined)
                assert.strictEqual(modelSpans[0].parent_id, langchainSpan.span_id)
              } else {
                assert.strictEqual(langchainSpan, modelSpans[0])
              }
            })
          }
        }

        it('preserves provider errors without promoting a workflow to llm', async () => {
          const { ChatOpenAI } = require(`../../../../../../versions/${moduleName}@${version}`).get('@langchain/openai')
          const chatModel = new ChatOpenAI({
            modelName: 'gpt-4o-mini',
            maxRetries: 0,
            configuration: {
              fetch: async () => new Response(JSON.stringify({
                error: { message: 'structured output failed', type: 'invalid_request_error' },
              }), { status: 400, headers: { 'content-type': 'application/json' } }),
            },
          })
          await assert.rejects(
            chatModel.invoke('Return a JSON answer', { response_format: { type: 'json_object' } }),
            /structured output failed/
          )
          const { llmobsSpans } = await getEvents(providerEnabled ? 2 : 1)
          assert.strictEqual(llmobsSpans.filter(span => span.meta['span.kind'] === 'llm').length, 1)
          const langchainSpan = llmobsSpans.find(span => span.tags.includes('integration:langchain'))
          assert.strictEqual(langchainSpan.meta['span.kind'], providerEnabled ? 'workflow' : 'llm')
          assert.ok(llmobsSpans.every(span => span.status === 'error'))
        })
      })
    })
  }

  describe('langchain', () => {
    const { getEvents } = useLlmObs({ plugin: 'langchain' })

    before(async () => {
      iastFilter.isDdTrace = file => {
        if (file.includes('dd-trace-js/versions/')) {
          return false
        }
        return isDdTrace(file)
      }

      llmobs = require('../../../../../..').llmobs
    })

    after(() => {
      iastFilter.isDdTrace = isDdTrace
    })

    withVersions('langchain', ['@langchain/core'], (version, _, realVersion) => {
      describe('langchain', () => {
        beforeEach(() => {
          langchainOpenai = require(`../../../../../../versions/langchain@${version}`)
            .get('@langchain/openai')
          langchainAnthropic = require(`../../../../../../versions/@langchain/anthropic@${version}`).get()

          langchainAnthropicVersion = require(`../../../../../../versions/@langchain/anthropic@${version}`).version()

          // need to specify specific import in `get(...)`
          langchainMessages = require(`../../../../../../versions/@langchain/core@${version}`)
            .get('@langchain/core/messages')
          langchainOutputParsers = require(`../../../../../../versions/@langchain/core@${version}`)
            .get('@langchain/core/output_parsers')
          langchainPrompts = require(`../../../../../../versions/@langchain/core@${version}`)
            .get('@langchain/core/prompts')
          langchainRunnables = require(`../../../../../../versions/@langchain/core@${version}`)
            .get('@langchain/core/runnables')

          tool = require(`../../../../../../versions/@langchain/core@${version}`)
            .get('@langchain/core/tools')
            .tool

          if (semifies(realVersion, '>=1.0')) {
            MemoryVectorStore = require('../../../../../../versions/@langchain/classic@1')
              .get('@langchain/classic/vectorstores/memory')
              .MemoryVectorStore
          } else {
            MemoryVectorStore = require(`../../../../../../versions/langchain@${version}`)
              .get('langchain/vectorstores/memory')
              .MemoryVectorStore
          }
        })

        describe('llm', () => {
          it('does not tag output if there is an error', async () => {
            const llm = new langchainOpenai.OpenAI({ model: 'text-embedding-3-small', maxRetries: 0 })

            try {
              await llm.invoke('Hello!')
            } catch {}

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'llm',
              modelName: 'text-embedding-3-small',
              modelProvider: 'openai',
              name: 'langchain.llms.openai.OpenAI',
              inputMessages: [{ content: 'Hello!', role: '' }],
              outputMessages: [{ content: '', role: '' }],
              metadata: MOCK_NOT_NULLISH,
              tags: { ml_app: 'test', integration: 'langchain' },
              error: {
                type: 'Error',
                message: MOCK_STRING,
                stack: MOCK_NOT_NULLISH,
              },
            })
          })
        })

        describe('chat model', () => {
          it('submits an llm span for an openai chat model call', async () => {
            const chat = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })

            const result = await chat.invoke('What is 2 + 2?')

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'What is 2 + 2?', role: 'user' }],
              outputMessages: [{ content: result.content, role: 'assistant' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: MOCK_NUMBER, output_tokens: MOCK_NUMBER, total_tokens: MOCK_NUMBER },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('does not tag output if there is an error', async () => {
            const chat = new langchainOpenai.ChatOpenAI({ model: 'gpt-3.5-turbo-instruct', maxRetries: 0 })

            try {
              await chat.invoke('Hello!')
            } catch {}

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'llm',
              modelName: 'gpt-3.5-turbo-instruct',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'Hello!', role: 'user' }],
              outputMessages: [{ content: '', role: '' }],
              metadata: MOCK_NOT_NULLISH,
              tags: { ml_app: 'test', integration: 'langchain' },
              error: {
                type: 'Error',
                message: MOCK_STRING,
                stack: MOCK_NOT_NULLISH,
              },
            })
          })

          it('submits an llm span for an anthropic chat model call', async () => {
            const usingNewerAnthropic = semifies(langchainAnthropicVersion, '>=1.3.22')
            const modelName = usingNewerAnthropic ? 'claude-haiku-4-5-20251001' : 'claude-3-5-sonnet-20241022'

            const chatModel = getLangChainAnthropicClient('chat', { modelName })

            await chatModel.invoke('Hello!')

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'llm',
              modelName,
              modelProvider: 'anthropic',
              name: 'langchain.chat_models.anthropic.ChatAnthropic',
              inputMessages: [{ content: 'Hello!', role: 'user' }],
              outputMessages: [{ content: 'Hi there! How can I help you today?', role: 'assistant' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: 9, output_tokens: 13, total_tokens: 22 },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('submits an llm span with tool calls', async () => {
            const tools = [
              {
                type: 'function',
                function: {
                  name: 'extract_fictional_info',
                  description: 'Get the fictional information from the body of the input text',
                  parameters: {
                    type: 'object',
                    properties: {
                      name: { type: 'string', description: 'Name of the character' },
                      origin: { type: 'string', description: 'Where they live' },
                    },
                  },
                },
              },
            ]

            const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
            const modelWithTools = model.bindTools(tools)

            await modelWithTools.invoke('My name is SpongeBob and I live in Bikini Bottom.')

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'My name is SpongeBob and I live in Bikini Bottom.', role: 'user' }],
              outputMessages: [{
                content: '',
                role: 'assistant',
                tool_calls: [{
                  arguments: {
                    name: 'SpongeBob',
                    origin: 'Bikini Bottom',
                  },
                  name: 'extract_fictional_info',
                }],
              }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: MOCK_NUMBER, output_tokens: MOCK_NUMBER, total_tokens: MOCK_NUMBER },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })
        })

        describe('embedding', () => {
          it('submits an embedding span for an `embedQuery` call', async () => {
            const embeddings = getLangChainOpenAiClient('embedding')

            await embeddings.embedQuery('Hello, world!')

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'embedding',
              modelName: 'text-embedding-ada-002',
              modelProvider: 'openai',
              name: 'langchain.embeddings.openai.OpenAIEmbeddings',
              inputDocuments: [{ text: 'Hello, world!' }],
              outputValue: '[1 embedding(s) returned with size 1536]',
              metadata: MOCK_NOT_NULLISH,
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('does not tag output if there is an error', async () => {
            const embeddings = getLangChainOpenAiClient('embedding', { model: 'gpt-3.5-turbo-instruct' })

            try {
              await embeddings.embedQuery('Hello, world!')
            } catch {}

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'embedding',
              modelName: 'gpt-3.5-turbo-instruct',
              modelProvider: 'openai',
              name: 'langchain.embeddings.openai.OpenAIEmbeddings',
              inputDocuments: [{ text: 'Hello, world!' }],
              metadata: MOCK_NOT_NULLISH,
              tags: { ml_app: 'test', integration: 'langchain' },
              error: {
                type: 'Error',
                message: MOCK_STRING,
                stack: MOCK_NOT_NULLISH,
              },
            })
          })

          it('submits an embedding span for an `embedDocuments` call', async () => {
            const embeddings = getLangChainOpenAiClient('embedding')

            await embeddings.embedDocuments(['Hello, world!', 'Goodbye, world!'])

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'embedding',
              modelName: 'text-embedding-ada-002',
              modelProvider: 'openai',
              name: 'langchain.embeddings.openai.OpenAIEmbeddings',
              inputDocuments: [{ text: 'Hello, world!' }, { text: 'Goodbye, world!' }],
              outputValue: '[2 embedding(s) returned with size 1536]',
              metadata: MOCK_NOT_NULLISH,
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })
        })

        describe('chain', () => {
          it('submits a workflow and llm spans for a simple chain call', async () => {
            const prompt = langchainPrompts.ChatPromptTemplate.fromMessages([
              ['system', 'You are a world class technical documentation writer'],
              ['user', '{input}'],
            ])

            const expectedOutput = '\n\nSystem: LangSmith is a top-of-the-line software that caters to the needs ' +
            'of technical writers like you. It offers a user-friendly interface, advanced formatting tools, and ' +
            'collaboration features to help you create high-quality technical documents with ease. With LangSmith, ' +
            'you can produce professional-looking manuals, guides, and tutorials that will impress even the most ' +
            'discerning clients. Its robust features and intuitive design make it the go-to tool for ' +
            'technical writers all over the world.'

            const llm = getLangChainOpenAiLlm(
              { model: 'gpt-3.5-turbo-instruct' },
              { text: expectedOutput, usage: { prompt_tokens: 21, completion_tokens: 94, total_tokens: 115 } }
            )

            const chain = prompt.pipe(llm)

            await chain.invoke({ input: 'Can you tell me about LangSmith?' })

            const { apmSpans, llmobsSpans } = await getEvents(2)

            const workflowSpan = apmSpans[0]
            const llmSpan = apmSpans[1]

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: workflowSpan,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({ input: 'Can you tell me about LangSmith?' }),
              outputValue: expectedOutput,
              tags: { ml_app: 'test', integration: 'langchain' },
            })

            assertLlmObsSpanEvent(llmobsSpans[1], {
              span: llmSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'llm',
              modelName: 'gpt-3.5-turbo-instruct',
              modelProvider: 'openai',
              name: 'langchain.llms.openai.OpenAI',
              inputMessages: [{
                content: 'System: You are a world class technical documentation writer\n' +
                'Human: Can you tell me about LangSmith?',
                role: '',
              }],
              outputMessages: [{ content: expectedOutput, role: '' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: 21, output_tokens: 94, total_tokens: 115 },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('does not tag output if there is an error', async () => {
            const llm = getLangChainOpenAiClient('llm', { model: 'text-embedding-3-small', maxRetries: 0 })
            const parser = new langchainOutputParsers.StringOutputParser()
            const chain = llm.pipe(parser)

            try {
              await chain.invoke('Hello!')
            } catch {}

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: 'Hello!',
              tags: { ml_app: 'test', integration: 'langchain' },
              error: {
                type: 'Error',
                message: MOCK_STRING,
                stack: MOCK_NOT_NULLISH,
              },
            })
          })

          it('submits workflow and llm spans for a nested chain', async () => {
            const firstPrompt = langchainPrompts.ChatPromptTemplate.fromTemplate('what is the city {person} is from?')
            const secondPrompt = langchainPrompts.ChatPromptTemplate.fromTemplate(
              'what country is the city {city} in? respond in {language}'
            )

            const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
            const parser = new langchainOutputParsers.StringOutputParser()

            const firstChain = firstPrompt.pipe(model).pipe(parser)
            const secondChain = secondPrompt.pipe(model).pipe(parser)

            const completeChain = langchainRunnables.RunnableSequence.from([
              {
                city: firstChain,
                language: input => input.language,
              },
              secondChain,
            ])

            const result = await llmobs.annotationContext({ tags: { foo: 'bar' } }, () => {
              return completeChain.invoke({ person: 'Abraham Lincoln', language: 'Spanish' })
            })
            assert.ok(result)

            const { apmSpans, llmobsSpans } = await getEvents(5)

            const topLevelWorkflow = apmSpans[0]
            const firstSubWorkflow = apmSpans[1]
            const firstLLM = apmSpans[2]
            const secondSubWorkflow = apmSpans[3]
            const secondLLM = apmSpans[4]

            // The recorded completions differ per client version. The final text comes from the chain's return value;
            // the intermediate text is only reachable through the first llm span.
            const firstOutput = llmobsSpans[2].meta.output.messages[0].content
            const expectedOutput = result

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: topLevelWorkflow,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({ person: 'Abraham Lincoln', language: 'Spanish' }),
              outputValue: expectedOutput,
              tags: { ml_app: 'test', integration: 'langchain', foo: 'bar' },
            })

            assertLlmObsSpanEvent(llmobsSpans[1], {
              span: firstSubWorkflow,
              parentId: topLevelWorkflow.span_id,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({ person: 'Abraham Lincoln', language: 'Spanish' }),
              outputValue: firstOutput,
              tags: { ml_app: 'test', integration: 'langchain', foo: 'bar' },
            })

            assertLlmObsSpanEvent(llmobsSpans[2], {
              span: firstLLM,
              parentId: firstSubWorkflow.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [
                { content: 'what is the city Abraham Lincoln is from?', role: 'user' },
              ],
              outputMessages: [{
                content: firstOutput,
                role: 'assistant',
              }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: MOCK_NUMBER, output_tokens: MOCK_NUMBER, total_tokens: MOCK_NUMBER },
              tags: { ml_app: 'test', integration: 'langchain', foo: 'bar' },
            })

            assertLlmObsSpanEvent(llmobsSpans[3], {
              span: secondSubWorkflow,
              parentId: topLevelWorkflow.span_id,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({
                language: 'Spanish',
                city: firstOutput,
              }),
              outputValue: expectedOutput,
              tags: { ml_app: 'test', integration: 'langchain', foo: 'bar' },
            })

            assertLlmObsSpanEvent(llmobsSpans[4], {
              span: secondLLM,
              parentId: secondSubWorkflow.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [
                {
                  content: `what country is the city ${firstOutput} in? respond in Spanish`,
                  role: 'user',
                },
              ],
              outputMessages: [{ content: expectedOutput, role: 'assistant' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: MOCK_NUMBER, output_tokens: MOCK_NUMBER, total_tokens: MOCK_NUMBER },
              tags: { ml_app: 'test', integration: 'langchain', foo: 'bar' },
            })
          })

          // TODO(sabrenner): this test seems flaky with VCR, will need to investigate
          // when it doesn't flake, it does pass, it's just a test infra problem
          it.skip('submits workflow and llm spans for a batched chain', async () => {
            const prompt = langchainPrompts.ChatPromptTemplate.fromTemplate(
              'Tell me a joke about {topic}'
            )
            const parser = new langchainOutputParsers.StringOutputParser()
            const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })

            const chain = langchainRunnables.RunnableSequence.from([
              {
                topic: new langchainRunnables.RunnablePassthrough(),
              },
              prompt,
              model,
              parser,
            ])

            await chain.batch(['chickens', 'dogs'])

            const { apmSpans, llmobsSpans } = await getEvents(3)

            const workflowSpan = apmSpans[0]
            const firstLLMSpan = apmSpans[1]
            const secondLLMSpan = apmSpans[2]

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: workflowSpan,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify(['chickens', 'dogs']),
              outputValue: JSON.stringify([
                "Why don't chickens use Facebook?\n\nBecause they already know what everyone's clucking about!",
                'Why did the scarecrow adopt a dog?\n\nBecause he needed a "barking" buddy!']
              ),
              tags: { ml_app: 'test', integration: 'langchain' },
            })

            assertLlmObsSpanEvent(llmobsSpans[1], {
              span: firstLLMSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'Tell me a joke about chickens', role: 'user' }],
              outputMessages: [{
                content: "Why don't chickens use Facebook?\n\nBecause " +
                "they already know what everyone's clucking about!",
                role: 'assistant',
              }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: 13, output_tokens: 18, total_tokens: 31 },
              tags: { ml_app: 'test', integration: 'langchain' },
            })

            assertLlmObsSpanEvent(llmobsSpans[2], {
              span: secondLLMSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'Tell me a joke about dogs', role: 'user' }],
              outputMessages: [{
                content: 'Why did the scarecrow adopt a dog?\n\nBecause he needed a "barking" buddy!',
                role: 'assistant',
              }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: 13, output_tokens: 19, total_tokens: 32 },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('submits a workflow and llm spans for different schema IO', async () => {
            const prompt = langchainPrompts.ChatPromptTemplate.fromMessages([
              ['system', 'You are an assistant who is good at {ability}. Respond in 20 words or fewer'],
              new langchainPrompts.MessagesPlaceholder('history'),
              ['human', '{input}'],
            ])

            const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
            const chain = prompt.pipe(model)

            const result = await chain.invoke({
              ability: 'world capitals',
              history: [
                new langchainMessages.HumanMessage('Can you be my science teacher instead?'),
                new langchainMessages.AIMessage('Yes'),
              ],
              input: 'What is the powerhouse of the cell?',
            })

            const { apmSpans, llmobsSpans } = await getEvents(2)

            const workflowSpan = apmSpans[0]
            const llmSpan = apmSpans[1]
            // The recorded completion differs per client version, so the expected text is the chain's return value.
            const output = result.content

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: workflowSpan,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({
                ability: 'world capitals',
                history: [
                  {
                    content: 'Can you be my science teacher instead?',
                    role: 'user',
                  },
                  {
                    content: 'Yes',
                    role: 'assistant',
                  },
                ],
                input: 'What is the powerhouse of the cell?',
              }),
              // takes the form of an AIMessage struct since there is no output parser
              outputValue: JSON.stringify({
                content: output,
                role: 'assistant',
              }),
              tags: { ml_app: 'test', integration: 'langchain' },
            })

            assertLlmObsSpanEvent(llmobsSpans[1], {
              span: llmSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4.1',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [
                {
                  content: 'You are an assistant who is good at world capitals. Respond in 20 words or fewer',
                  role: 'system',
                },
                {
                  content: 'Can you be my science teacher instead?',
                  role: 'user',
                },
                {
                  content: 'Yes',
                  role: 'assistant',
                },
                {
                  content: 'What is the powerhouse of the cell?',
                  role: 'user',
                },
              ],
              outputMessages: [{ content: output, role: 'assistant' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: MOCK_NUMBER, output_tokens: MOCK_NUMBER, total_tokens: MOCK_NUMBER },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('traces a manually-instrumented step', async () => {
            let lengthFunction = (input = { foo: '' }) => {
              llmobs.annotate({ inputData: input }) // so we don't try and tag `config` with auto-annotation
              return {
                length: input.foo.length.toString(),
              }
            }
            lengthFunction = llmobs.wrap({ kind: 'task' }, lengthFunction)

            const model = getLangChainOpenAiClient('chat', { model: 'gpt-4o' })

            const prompt = langchainPrompts.ChatPromptTemplate.fromTemplate('What is {length} squared?')

            const chain = langchainRunnables.RunnableLambda.from(lengthFunction)
              .pipe(prompt)
              .pipe(model)
              .pipe(new langchainOutputParsers.StringOutputParser())

            await chain.invoke({ foo: 'bar' })

            const { apmSpans, llmobsSpans } = await getEvents(3)

            const workflowSpan = apmSpans[0]
            const taskSpan = apmSpans[1]
            const llmSpan = apmSpans[2]

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: workflowSpan,
              spanKind: 'workflow',
              name: 'langchain_core.runnables.RunnableSequence',
              inputValue: JSON.stringify({ foo: 'bar' }),
              outputValue: '3 squared is 9.',
              tags: { ml_app: 'test', integration: 'langchain' },
            })

            assertLlmObsSpanEvent(llmobsSpans[1], {
              span: taskSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'task',
              name: 'lengthFunction',
              inputValue: JSON.stringify({ foo: 'bar' }),
              outputValue: JSON.stringify({ length: '3' }),
              tags: { ml_app: 'test' },
            })

            assertLlmObsSpanEvent(llmobsSpans[2], {
              span: llmSpan,
              parentId: workflowSpan.span_id,
              spanKind: 'llm',
              modelName: 'gpt-4o',
              modelProvider: 'openai',
              name: 'langchain.chat_models.openai.ChatOpenAI',
              inputMessages: [{ content: 'What is 3 squared?', role: 'user' }],
              outputMessages: [{ content: '3 squared is 9.', role: 'assistant' }],
              metadata: MOCK_NOT_NULLISH,
              metrics: { input_tokens: 13, output_tokens: 6, total_tokens: 19 },
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })
        })

        describe('tools', () => {
          it('submits a tool call span', async function () {
            if (!tool) this.skip()

            const add = tool(
              ({ a, b }) => a + b,
              {
                name: 'add',
                description: 'A tool that adds two numbers',
                schema: {
                  a: { type: 'number' },
                  b: { type: 'number' },
                },
              }
            )

            const result = await add.invoke({ a: 1, b: 2 })
            assert.equal(result, 3)

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'tool',
              name: 'add',
              inputValue: JSON.stringify({ a: 1, b: 2 }),
              outputValue: JSON.stringify(3),
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('submits a tool call with an error', async function () {
            if (!tool) this.skip()

            const add = tool(
              ({ a, b }) => {
                throw new Error('This is a test error')
              },
              {
                name: 'add',
                description: 'A tool that adds two numbers',
                schema: {
                  a: { type: 'number' },
                  b: { type: 'number' },
                },
              }
            )

            try {
              await add.invoke({ a: 1, b: 2 })
              assert.fail('Expected an error to be thrown')
            } catch {}

            const { apmSpans, llmobsSpans } = await getEvents()
            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'tool',
              name: 'add',
              inputValue: JSON.stringify({ a: 1, b: 2 }),
              tags: { ml_app: 'test', integration: 'langchain' },
              error: {
                type: 'Error',
                message: 'This is a test error',
                stack: MOCK_NOT_NULLISH,
              },
            })
          })
        })

        describe('vectorstores', () => {
          let vectorstore

          beforeEach(async () => {
            const embeddings = getLangChainOpenAiClient('embedding')
            vectorstore = new MemoryVectorStore(embeddings)

            const document = {
              pageContent: 'The powerhouse of the cell is the mitochondria',
              metadata: { source: 'https://example.com' },
            }

            await vectorstore.addDocuments([document])

            // simple assert that the embedding span was created
            // calling `getEvents` will also reset the traces promise for the upcoming tests
            const events = await getEvents()
            const embeddingSpanEvent = events.llmobsSpans[0]
            assert.ok(embeddingSpanEvent)
          })

          it('submits a retrieval span with a child embedding span for similaritySearch', async () => {
            await vectorstore.similaritySearch('Biology')

            const { apmSpans, llmobsSpans } = await getEvents(2)

            // first call was for the embedding span in the beforeEach
            const retrievalSpanEvent = llmobsSpans[0]
            const embeddingSpanEvent = llmobsSpans[1]

            assert.equal(embeddingSpanEvent.meta['span.kind'], 'embedding')
            assert.equal(embeddingSpanEvent.parent_id, retrievalSpanEvent.span_id)

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'retrieval',
              name: 'langchain.vectorstores.memory.MemoryVectorStore',
              inputValue: 'Biology',
              outputDocuments: [{
                text: 'The powerhouse of the cell is the mitochondria',
                name: 'https://example.com',
              }],
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })

          it('submits a retrieval span with a child embedding span for similaritySearchWithScore', async () => {
            await vectorstore.similaritySearchWithScore('Biology')

            const { apmSpans, llmobsSpans } = await getEvents(2)

            // first call was for the embedding span in the beforeEach
            const retrievalSpanEvent = llmobsSpans[0]
            const embeddingSpanEvent = llmobsSpans[1]

            assert.equal(embeddingSpanEvent.meta['span.kind'], 'embedding')
            assert.equal(embeddingSpanEvent.parent_id, retrievalSpanEvent.span_id)

            assertLlmObsSpanEvent(llmobsSpans[0], {
              span: apmSpans[0],
              spanKind: 'retrieval',
              name: 'langchain.vectorstores.memory.MemoryVectorStore',
              inputValue: 'Biology',
              outputDocuments: [{
                text: 'The powerhouse of the cell is the mitochondria',
                name: 'https://example.com',
                score: 0.7882083567178202,
              }],
              tags: { ml_app: 'test', integration: 'langchain' },
            })
          })
        })
      })
    })
  })
})
